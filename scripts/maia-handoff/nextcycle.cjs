'use strict'
// MAIA-A4 다음 순환 연결 [MAIA-A4-NEXTCYCLE-1] — 사양 §4 U24(로컬 예비). 관리기 쪽.
// 원장 done + 접수된 WSL 인계 청구(§3.1, ledger handoff-received) → handoff-bus TASK_COMPLETED 이벤트 1건 = 다음 신호.
// 수동 청구·표지 보충 없이 순환이 이어지게 하는 연결부다. 게시(MAIA-WAKE)는 기존 wake-sender 가 이 이벤트를 읽어 한다.
// 원칙:
//   - 근거는 두 곳이 모두 맞을 때만: 원장 작업 상태 done(관리기 기록) + 원장에 접수 기록된 청구(해시 일치) + 청구 세션 = 원장 발사 세션 + 커밋이 저장소에 있음.
//   - 작업당 신호 1개: 변환 잠금 아래에서, 이벤트를 쓰기 전에 작업별 표지(<stateDir>/marks/<task_id>.json = 이벤트 ID)를 배타 생성한다.
//     표지가 이미 있으면 그 이벤트 ID 와 같을 때만 쓴다(표지 뒤·이벤트 앞 종료의 복구). 다르면 거부 → 커밋이 다른 두 청구·동시 실행에서도 중복 신호 0.
//   - 같은 작업의 청구가 여럿이면 검증(접수·done·세션·커밋)과 표지 대조를 통과한 첫 청구만 쓴다(앞 청구가 불량·불일치라고 뒤의 정상 청구가 막히지 않게).
//   - 읽기 실패·형식 불일치는 건너뛰고 사유를 돌려준다(이벤트를 만들지 않는 쪽으로만 실패).
const fs = require('fs')
const path = require('path')
const B = require('./handoff-bus.cjs')
const SR = require('./saferead.cjs')
const I = require('./inbox.cjs')
const LF = require('./lockfile.cjs')
const RC = require('./receipt.cjs')
const DC = require('./doccommit.cjs')

// 접수 폴더(수신함 자체 + done/)의 청구 파일을 읽어 해석. 이름 = <handoff_id>.json
function readClaims(inbox, openNoFollow) {
  const out = []; const bad = []
  for (const dir of [inbox, I.inboxPaths(inbox).done]) {
    let ns = []; try { ns = fs.readdirSync(dir) } catch (e) { continue }
    for (const n of ns.filter((x) => x.endsWith('.json')).sort()) {
      const rb = SR.readBounded(path.join(dir, n), I.LIMITS.MAX_BYTES, openNoFollow); if (rb.raw === undefined) { bad.push({ file: n, reason: 'read' }); continue } const raw = rb.raw // AI 영역: 심링크 거부·크기 상한(v0.3 코드 L2 r1)
      const d = I.decodeClaim(raw, n.slice(0, -5)); if (!d.claim) { bad.push({ file: n, reason: d.reason }); continue }
      out.push(d.claim)
    }
  }
  return { claims: out, bad }
}

// o = { ledger, inbox, handoffRoot, area('live'|'test'), project, repoDir, synthetic(bool), stateDir(관리기 계정 폴더: 잠금·작업 표지) }
function convertDone(o) {
  fs.mkdirSync(path.join(o.stateDir, 'marks'), { recursive: true, mode: 0o700 })
  const release = LF.acquire(path.join(o.stateDir, 'nextcycle.lock')); if (!release) return { busy: true, written: [], duplicate: [], skipped: [] }
  try { return convertLocked(o) } finally { release() }
}
const markFile = (o, id) => path.join(o.stateDir, 'marks', id + '.json')
function readMark(o, id) { try { const j = JSON.parse(fs.readFileSync(markFile(o, id), 'utf8')); return j && typeof j.event_id === 'string' ? j.event_id : { bad: true } } catch (e) { return e.code === 'ENOENT' ? null : { bad: true } } }
function convertLocked(o) {
  const st = o.ledger.snapshot().st
  const { claims, bad } = readClaims(o.inbox, o.openNoFollow)
  const res = { written: [], duplicate: [], skipped: bad.map((b) => ({ ...b, reason: 'claim:' + b.reason })) }
  const skip = (c, reason) => res.skipped.push({ handoff_id: c.handoff_id, task_id: c.task_id, reason })
  const signaled = new Map() // task_id → 이미 있는 완료 이벤트 ID(표지 없이 만들어진 옛 이벤트 대비)
  for (const e of B.loadEvents(o.handoffRoot, o.area, o.project).events) if (e.kind === 'TASK_COMPLETED') signaled.set(e.task_id, e.event_id)
  const doneTask = new Set()
  for (const c of claims.sort((a, b) => (a.handoff_id < b.handoff_id ? -1 : 1))) {
    if (st.handoffs.get(c.handoff_id) !== c.sha256) { skip(c, 'not-received'); continue } // 원장 접수 기록과 같은 내용만
    const t = st.tasks.get(c.task_id); if (!t) { skip(c, 'task-unknown'); continue }
    if (t.state !== 'done') { skip(c, 'task-not-done:' + t.state); continue }
    if (c.session_id !== t.session_id) { skip(c, 'session-mismatch'); continue } // 발사한 세션의 완료만
    // 영수증 작업(doc-one, 설계 v0.2 §2.5): 청구 내용은 믿지 않는다 — 원장에서 다시 계산한 영수증 내용 해시·완료 시각과 같고,
    //   커밋이 "부모 = 발사 기준, 변경 = 산출 1개 추가, blob = 판정 때 파일 해시" 일 때만. 불일치 청구는 표지를 차지하지 않는다.
    if (t.receipt) {
      const f = RC.fieldsFromTask(o.project, t); if (!f || c.body_sha256 !== RC.contentSha(f)) { skip(c, 'receipt-mismatch'); continue }
      if (c.completed_at !== t.receipt.completed_at) { skip(c, 'completed-at-mismatch'); continue }
      const vc = DC.verifyDocCommit(o.repoDir, c.commit, { parent: t.receipt.baseline_head, output_rel: t.receipt.output_rel, file_sha: t.receipt.file_sha })
      if (!vc.ok) { skip(c, 'commit:' + vc.reason); continue }
    }
    if (doneTask.has(c.task_id)) { skip(c, 'task-multiple-claims'); continue }
    const p = B.promoteCompletion({ project: o.project, session_id: c.session_id, task_id: c.task_id, synthetic: !!o.synthetic, commit: c.commit, evidence: ['ledger-done', 'handoff-received'], at: c.completed_at }, o.repoDir)
    if (!p.ok) { skip(c, 'promote:' + p.reason); continue }
    const id = p.event.event_id; const prev = signaled.get(c.task_id)
    if (prev && prev !== id) { skip(c, 'task-already-signaled'); continue }
    const mk = readMark(o, c.task_id)
    if (mk && mk.bad) { skip(c, 'mark-unreadable'); continue } // 표지 손상 = 신호 여부 불명 → 사람
    if (mk && mk !== id) { skip(c, 'task-already-signaled'); continue }
    if (!mk) { try { LF.linkExclusive(markFile(o, c.task_id), { event_id: id, handoff_id: c.handoff_id }) } catch (e) { skip(c, e.code === 'EEXIST' ? 'mark-race' : 'mark-io'); continue } }
    doneTask.add(c.task_id) // 표지와 맞는(또는 표지를 새로 잡은) 청구만 이 작업을 차지한다 — 불일치 청구가 표지 주인 청구를 막지 않게(코드 L2 r2)
    const w = B.writeEvent(o.handoffRoot, o.area, p.event)
    if (w.status === 'written') { res.written.push({ task_id: c.task_id, signal_id: id }); signaled.set(c.task_id, id) }
    else if (w.status === 'duplicate') res.duplicate.push({ task_id: c.task_id, signal_id: id })
    else skip(c, 'event:' + w.status + (w.reason ? ':' + w.reason : ''))
  }
  return res
}

module.exports = { readClaims, convertDone }
