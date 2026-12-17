'use strict'
// MAIA-A4 관리기 본체(manager.cjs, 9단계) 표적 변이. 실행: node scripts/maia-handoff/mutation/mutate-manager.cjs scripts/maia-handoff
// 기대값(2026-12-17): 검출 29/29.
// 방식: 사본 → 한 곳 치환 → manager.test.cjs → 실패면 검출. 대조군(무변이 사본)이 실패하면 중단.
const fs = require('fs'), path = require('path'), os = require('os'), { spawnSync } = require('child_process')
const SRC = path.resolve(process.argv[2]); const F = 'manager.cjs'
const M = [
  ['자기 검증 생략', "if (!self.ok) { out.push", "if (false) { out.push"],
  ['원장 issue 실패 무시', "if (!is.ok) { out.push({ task_id: t.id, status: 'refused', reason: is.reason }); continue }", ""],
  ['선행 결합 검사 제거', "if (!pre || pre.state !== 'done' || !pre.end_uuid || pre.session_id !== ev.session_id)", "if (false)"],
  ['선행 세션 대조 제거', " || pre.session_id !== ev.session_id)", ")"],
  ['종류 대조 제거', "if (t.subject.split('\\u0000')[0] !== sp.kind)", "if (false)"],
  ['허가 있음 건너뜀 제거', "if (fs.existsSync(path.join(P.permits, id + '.json'))) { handledReq.add(key); continue }", ""],
  ['처리한 요청 재처리', "if (handledReq.has(key)) continue", ""],
  ['알림 반복 억제 제거', "if (inflight.has(key) || (seen[key] && t - seen[key] < LIMITS.ALERT_REPEAT_MS)) return", "if (inflight.has(key)) return"],
  ['위임서 없어도 발급 단계', "    if (dv) {\n      results.push(step('candidates'", "    if (true) {\n      results.push(step('candidates'"],
  ['전송 없음 가드 제거', "if (!deps.transport) return { skipped: 'no-transport' }", ""],
  ['재발행 판정 무시', "if (due.act !== 'issue') continue", "if (due.act === 'expire') continue"],
  ['위임 범위 검사 제거', "if (dv.d.project !== c.project || !dv.d.kinds.includes(sp.kind)) return { ok: false, reason: 'delegation-scope' }", ""],
  ['승인 세션 = 신호 세션 아님', "session_id: ev.session_id, signal_id: t.signal_id", "session_id: 'SESS-Z', signal_id: t.signal_id"],
  ['만료 임박 알림 제거', "else if (Date.parse(dv.d.expires_at) - now() < LIMITS.D_EXPIRY_WARN_MS)", "else if (false)"],
  ['정지 알림 제거', "if (sv.halted) al.raise", "if (false) al.raise"],
  ['단계 예외 전파', "catch (e) { return { step: name, error:", "catch (e) { throw e; return { step: name, error:"],
  ['승인 파일 있음 검사 제거', "if (fs.existsSync(f)) { out.push({ task_id: t.id, status: 'hold', reason: 'approval-file-exists' }); continue }", ""],
  ['r1 위임서 대조 제거', "if (t.delegation_id !== dv.d.delegation_id || t.sub_key_fpr !== dv.d.sub_key_fpr)", "if (false)"],
  ['r1 발급 10분 창 제거', "if (!(now() - t.at <= LIMITS.ISSUE_WINDOW_MS))", "if (false)"],
  ['r1 발급 창 경계 < ', "if (!(now() - t.at <= LIMITS.ISSUE_WINDOW_MS))", "if (!(now() - t.at < LIMITS.ISSUE_WINDOW_MS))"],
  ['r1 상한을 이름 앞자르기로(옛 방식)', "if (worked >= LIMITS.MAX_REQ_SCAN) break", "if (names.indexOf(n) >= LIMITS.MAX_REQ_SCAN) break"],
  ['r1 모든 거부를 처리 완료로', "if (r.ok || r.fired || REQ_PERMANENT.has(r.reason)) handledReq.add(key)", "handledReq.add(key)"],
  ['r1 영구 거부도 재처리', "if (r.ok || r.fired || REQ_PERMANENT.has(r.reason)) handledReq.add(key)", "if (r.ok || r.fired) handledReq.add(key)"],
  ['r1 텔레그램 비2xx 성공 처리', "resolve(res.statusCode >= 200 && res.statusCode < 300)", "resolve(true)"],
  ['r1 텔레그램 오류 성공 처리', "req.on('error', () => resolve(false))", "req.on('error', () => resolve(true))"],
  ['r1 전송 실패도 억제 기록', "r.then((ok) => { if (ok === true) { seen[key] = now(); persist() } }", "r.then((ok) => { { seen[key] = now(); persist() } }"],
  ['r2 승인 읽기 오류를 영구로', "if (e.code !== 'ENOENT') unreadable = true", "unreadable = false"],
  ['r2 억제 기록 병합 제거', "for (const [k, v] of Object.entries(seen)) if (!(cur[k] >= v)) cur[k] = v", "cur = { ...seen }"],
  ['r2 서명 시각 재호출', "buildApproval(c, t, ev, pre, dv, T, nonce)", "buildApproval(c, t, ev, pre, dv, now(), nonce)"],
]
const run = (dir) => spawnSync(process.execPath, ['--test', 'manager.test.cjs'], { cwd: dir, timeout: 300000 })
const copy = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'mutmgr-')); const w = path.join(d, 'maia-handoff'); fs.cpSync(SRC, w, { recursive: true, filter: (x) => !x.includes(path.sep + 'mutation') })
  const sib = path.join(SRC, '..', 'mc-channel-proof'); if (fs.existsSync(sib)) fs.cpSync(sib, path.join(d, 'mc-channel-proof'), { recursive: true }) // doc-one 이 형제 폴더를 읽는다
  return w }
const ctl = run(copy()); if (ctl.status !== 0) { console.error('대조군 실패 — 중단'); process.exit(2) }
let k = 0
for (const [name, a, b] of M) {
  const w = copy(); const p = path.join(w, F); const s = fs.readFileSync(p, 'utf8')
  if (s.split(a).length !== 2) { console.log('NOAPPLY', name); continue }
  fs.writeFileSync(p, s.replace(a, b)); const r = run(w); const kill = r.status !== 0 && !r.error; k += kill; console.log(kill ? 'KILLED' : 'SURVIVED', name)
}
console.log(`${k}/${M.length}`)
