'use strict'
// MAIA-A4 완료 판정기 [MAIA-A4-PROGRESS-1] — 설계 v0.2 §2.2(docs/multiagent/reports/2026-12-17-maia-a4-progress-chain-design.md), 사양 v0.7 §2.5A-E.
// 관리기가 자기가 직접 읽은 증거(대상 세션 전사 · 위임 폴더 저장소 상태 · 산출 파일 · 자기가 발급한 승인)로만
//   fired → delivered → started → done | failed 를 판정한다. 채널 보고·청구는 근거가 아니다.
// 원칙:
//   - 판정(judge)은 읽기만 한다. 원장 기록은 apply 가 순서대로(원장 전이표 준수: delivery-unconfirmed 에서도 증거가 맞으면 곧바로 started).
//   - 증거를 읽지 못함 = 보류(기록 없음). 보류는 해제가 아니다 — 세션 제한·대상 점유 유지. holds/<id>.json 에 최초 시각·사유, 30분 넘으면 알림.
//   - 실패 사유는 원장 형식으로 표준화: 경계 위반 = boundary, 산출 검사 실패 = post-check, 비밀 = secret(셋은 원장 정지와 한 줄).
//   - U10(관리기 계정의 전사·저장소·산출 읽기) 최종 PASS 전에는 예비 모드: 판정을 shadow/<id>.json 에만 쓰고 원장·영수증은 건드리지 않는다.
const fs = require('fs')
const SR = require('./saferead.cjs')
const path = require('path')
const crypto = require('crypto')
const D = require('./doc-one.cjs')
const C = require('./channel-delivery.cjs')
const H = require('./visible-handoff.cjs')
const PG = require('./pathguard.cjs')
const RC = require('./receipt.cjs')

const LIMITS = Object.freeze({ START_WINDOW_MS: 15 * 60 * 1000, LATE_RECEIPT_MS: 60 * 1000, HOLD_ALERT_MS: 30 * 60 * 1000 })
const OUT_HOLD = new Set(['output-io-error', 'output-repo-missing']) // 읽기 불능 = 보류(부재·형식 위반과 구분)
const ACTIVE = Object.freeze(['fired', 'delivered', 'delivery-unconfirmed', 'started'])
// 실패 사유 고정 매핑(코드 L2 r1): 경계·Write 1회 계약 위반 = boundary, 전사 무결성 이상 = post-check(둘 다 원장 정지). 나머지(작업 미완)는 그대로.
const FAIL_MAP = Object.freeze({ 'write-duplicate': 'boundary', 'tool-use-invalid': 'post-check', 'tool-result-unlinked': 'post-check', 'tool-result-duplicate': 'post-check' })
const mapFail = (f) => (/^out-of-boundary/.test(f) ? 'boundary' : FAIL_MAP[f] || f)
const MAX_TX_BYTES = 64 * 1024 * 1024
// 완료 판정용 전사 읽기(코드 L2 r1 BLOCKER): 해석 불가 줄이 하나라도 있으면 오류 — 깨진 줄에 경계 위반·개입이 숨을 수 있다.
//   마지막 줄이 아직 쓰이는 중(개행 없음)이어도 오류 = 다음 주기.
// openNoFollow(선택, 설계 v0.3 §5-8): AI 계정 영역 읽기 — 심링크·재분석 지점 거부, 연 fd 로만 읽는다. EBUSY·EPERM 등 = unreadable(모름).
function readTranscriptStrict(file, openNoFollow) {
  let raw
  if (openNoFollow) {
    let fd; try { fd = openNoFollow(file) } catch (e) { return { err: e.code === 'ENOENT' ? 'missing' : 'unreadable' } }
    try { const st = fs.fstatSync(fd); if (!st.isFile()) return { err: 'unreadable' }; if (st.size > MAX_TX_BYTES) return { err: 'too-large' }
      const b = Buffer.alloc(st.size); let off = 0; while (off < st.size) { const k = fs.readSync(fd, b, off, st.size - off, off); if (k <= 0) break; off += k } raw = b.subarray(0, off).toString('utf8')
    } catch (e) { return { err: 'unreadable' } } finally { try { fs.closeSync(fd) } catch (e) { /* 닫힘 */ } }
  } else { try { const st = fs.statSync(file); if (st.size > MAX_TX_BYTES) return { err: 'too-large' }; raw = fs.readFileSync(file, 'utf8') } catch (e) { return { err: e.code === 'ENOENT' ? 'missing' : 'unreadable' } } }
  if (raw.length && !raw.endsWith('\n')) return { err: 'partial-line' }
  const out = []
  for (const line of raw.split('\n')) { if (!line) continue; let j; try { j = JSON.parse(line) } catch (e) { return { err: 'corrupt-line' } } if (!isObj(j)) return { err: 'corrupt-line' }; out.push(j) }
  return { entries: out }
}
const probeSafe = (o) => { try { return o.probe(o.c.repoRead, o.c.branch) || { err: 'repo-unreadable' } } catch (e) { return { err: 'repo-unreadable' } } }
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex')
const secIso = (ms) => new Date(Math.floor(ms / 1000) * 1000).toISOString().replace('.000Z', 'Z')
const isObj = (x) => !!x && typeof x === 'object' && !Array.isArray(x)

// 위임 폴더 상태(설계 §2.1): HEAD·브랜치 끝·HEAD 가 그 브랜치에 붙어 있는지·porcelain. 실패 = { err }.
// git 호출은 doccommit.git(상속 GIT_* 환경 제거) — GIT_DIR 등으로 다른 저장소를 보지 않게(코드 L2 r1). 최상위 = 주어진 폴더 실경로여야 한다.
function repoProbe(repo, branch) {
  const DC = require('./doccommit.cjs')
  const g = (args) => DC.git(repo, args)
  let real; try { real = fs.realpathSync(repo) } catch (e) { return { err: 'repo-unreadable' } }
  const top = g(['rev-parse', '--show-toplevel']); if (top.status !== 0) return { err: 'repo-unreadable' }
  let topReal; try { topReal = fs.realpathSync(top.stdout.trim()) } catch (e) { return { err: 'repo-unreadable' } }
  if (topReal !== real) return { err: 'repo-not-toplevel' }
  const h = g(['rev-parse', '--verify', 'HEAD^{commit}']); const b = g(['rev-parse', '--verify', 'refs/heads/' + branch + '^{commit}']); const sym = g(['symbolic-ref', '-q', 'HEAD'])
  if (h.status !== 0 || b.status !== 0) return { err: 'repo-unreadable' }
  const sr = g(['status', '--porcelain=v1', '-z', '--untracked-files=all']); if (sr.status !== 0) return { err: 'repo-unreadable' }
  const st = sr.stdout.split('\0').filter(Boolean).sort()
  return { head: h.stdout.trim(), tip: b.stdout.trim(), attached: sym.status === 0 && sym.stdout.trim() === 'refs/heads/' + branch, status: st }
}
// 발사 기준(issuer.baseline 훅): clean·HEAD = 브랜치 끝·붙어 있음 일 때만 { head }.
// Windows 이전 설계 v0.3 §4-4: 관리기는 위임 폴더(AI 계정 소유)에서 git 을 실행하지 않는다. .git 의 ref 파일을 일반 파일로만 읽는다.
//   읽는 파일 = .git/HEAD, .git/refs/heads/<branch>, .git/packed-refs(크기 상한). 심링크·재분석 지점 거부(openNoFollow), .git 이 폴더가 아니면(worktree 링크 등) 거부.
//   작업 트리 상태(status)는 모른다 → noStatus 표시(judge 가 상태 비교를 건너뛴다, 잔여 위험 R4). 읽은 내용은 사유에 싣지 않는다.
const REF_MAX = 1024 * 1024
function readSmall(file, openNoFollow) {
  let fd; try { fd = openNoFollow ? openNoFollow(file) : fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0)) } catch (e) { return { err: e.code === 'ENOENT' ? 'missing' : 'unsafe' } }
  try { const st = fs.fstatSync(fd); if (!st.isFile() || st.size > REF_MAX) return { err: 'unsafe' }; const b = Buffer.alloc(st.size); let off = 0; while (off < st.size) { const n = fs.readSync(fd, b, off, st.size - off, off); if (n <= 0) return { err: 'short' }; off += n } return { text: b.toString('latin1') } } catch (e) { return { err: 'io' } } finally { try { fs.closeSync(fd) } catch (e) { /* 닫힘 */ } }
}
function refProbe(repo, branch, openNoFollow) {
  if (!/^[A-Za-z0-9][A-Za-z0-9._/-]{0,99}$/.test(branch || '') || branch.split('/').includes('..')) return { err: 'branch' }
  const gd = path.join(repo, '.git'); let gst; try { gst = fs.lstatSync(gd) } catch (e) { return { err: 'repo-unreadable' } }
  if (!gst.isDirectory() || gst.isSymbolicLink()) return { err: 'repo-not-clone' }
  const h = readSmall(path.join(gd, 'HEAD'), openNoFollow); if (h.err) return { err: 'repo-unreadable' }
  const want = 'ref: refs/heads/' + branch
  const attached = h.text.replace(/\r?\n$/, '') === want
  let tip = null
  const lr = readSmall(path.join(gd, 'refs', 'heads', ...branch.split('/')), openNoFollow)
  if (lr.text !== undefined) { const v = lr.text.trim(); if (/^[0-9a-f]{40}$/.test(v)) tip = v; else return { err: 'repo-unreadable' } }
  else if (lr.err === 'missing') {
    const pk = readSmall(path.join(gd, 'packed-refs'), openNoFollow)
    if (pk.text !== undefined) for (const line of pk.text.split('\n')) { const m = /^([0-9a-f]{40}) (\S+)\r?$/.exec(line); if (m && m[2] === 'refs/heads/' + branch) tip = m[1] }
    else if (pk.err !== 'missing') return { err: 'repo-unreadable' }
  } else return { err: 'repo-unreadable' }
  if (!tip) return { err: 'repo-unreadable' }
  const head = attached ? tip : (/^[0-9a-f]{40}$/.test(h.text.trim()) ? h.text.trim() : null)
  if (!head) return { err: 'repo-unreadable' }
  return { head, tip, attached, status: [], noStatus: true }
}
// 미러 기준과 묶은 관리기용 probe: 위임 폴더 ref 가 미러 baseline 과 다르면(아직 번들 미수입·기준 갱신 미반영) 발사 보류.
function mirrorProbe(mirrorTip, openNoFollow) {
  return (repo, branch) => {
    const p = refProbe(repo, branch, openNoFollow); if (p.err) return p
    const m = mirrorTip(); if (!m || !m.head) return { err: 'mirror-' + ((m && m.reason) || 'unreadable') }
    if (p.tip !== m.head) return { err: 'repo-not-at-baseline' }
    return p
  }
}
function baselineOf(repo, branch, probe) {
  const p = (probe || repoProbe)(repo, branch)
  if (p.err) return { reason: p.err }
  if (!p.attached || p.head !== p.tip) return { reason: 'head-not-branch' }
  if (p.status.length) return { reason: 'worktree-dirty' }
  return { head: p.head }
}

// 판정 1건. t = 원장 작업(ACTIVE 상태), a = 관리기가 발급한 승인(호출자가 다이제스트 = t.approval_sha 확인), ctx 증거.
//   ctx = { entries(그 세션 전사 항목) | txErr, repo(repoProbe 결과), repoRead(관리기가 읽는 위임 폴더 경로), repoSession(세션이 보는 경로), rp(세션 경로 규칙), now }
//   반환 { to: [전이...], done?: rc, end_uuid?, fail?: 사유, detail? } | { hold: 사유 } | { wait: 사유 }
function judge(t, a, ctx) {
  if (ctx.txErr) return { hold: 'transcript-' + String(ctx.txErr).slice(0, 30) }
  const es = (ctx.entries || []).filter((e) => e && e.sessionId === t.session_id)
  const h = C.findHandoff(es, t.session_id, D.handoffMarker(t.id, a.nonce), t.firedAt)
  if (h.reason === 'handoff-not-received') return { wait: 'awaiting-delivery' } // 미주입은 sweep·해제(§2.5A-G d)가 다룬다
  if (h.reason) return { to: [], fail: 'handoff-invalid', detail: h.reason }
  const recvAt = Date.parse(h.at)
  if (!Number.isFinite(recvAt) || recvAt > t.notAfter + LIMITS.LATE_RECEIPT_MS) return { to: [], fail: 'late-receipt' }
  const delivered = t.state === 'fired' ? ['delivered'] : []
  const rp = ctx.rp || D.RP
  // 세션 작업 폴더 결합(코드 L2 r1 BLOCKER): 인계 레코드부터 끝까지 cwd 가 있는 모든 대화 항목 = 위임 폴더. 경로 없는 Glob·Grep 은 이 전제로만 경계 안.
  let cwdSeen = false
  for (let k = h.idx; k < es.length; k++) { const e = es[k]; if (e.isSidechain || typeof e.cwd !== 'string') continue; cwdSeen = true; if (!rp.samePath(e.cwd, ctx.repoSession)) return { to: [], fail: 'boundary', detail: 'session-cwd' } }
  if (!cwdSeen) return { hold: 'session-cwd-unknown' }
  const outAbs = rp.P.join(ctx.repoSession, a.output_rel)
  const s = D.scanTurn(es, h.idx + 1, { request_id: t.id, nonce: a.nonce, output_rel: a.output_rel }, outAbs, ctx.repoSession, rp)
  if (s.stop) return { to: delivered, fail: s.stop } // owner-intervened
  const deadline = recvAt + LIMITS.START_WINDOW_MS
  const firstOk = !!(s.first && s.first.ok)
  if (firstOk && !(Date.parse(s.first.t.e.timestamp) <= deadline)) return { to: delivered, fail: 'start-timeout' } // 늦은 첫 도구 = 착수 아님
  const started = t.state === 'started' ? [] : !firstOk ? delivered : [...delivered, 'started'] // delivery-unconfirmed 면 delivered = [] → started 만(전이표)
  if (s.fail) return { to: started, fail: mapFail(s.fail), detail: s.fail } // 경계 위반은 착수 여부와 무관하게 정지
  if (!firstOk && ctx.now > deadline) return { to: delivered, fail: 'start-timeout' }
  if (s.end == null) return { to: started, wait: firstOk ? 'running' : 'awaiting-start' }
  if (!firstOk) return { to: started, fail: 'start-unverified' }
  // 턴 끝 = 완료 후보: 저장소(HEAD 불변·상태 = 산출물 1줄) → 파일(계약·Write 내용 일치·비밀)
  const r = ctx.repo
  if (!r || r.err) return { to: [], hold: (r && r.err) || 'repo-unreadable' }
  if (!r.attached || r.head !== t.baseline_head || r.tip !== t.baseline_head) return { to: started, fail: 'boundary', detail: 'head-moved' }
  if (!r.noStatus && r.status.join('\0') !== '?? ' + a.output_rel) return { to: started, fail: 'boundary', detail: 'repo-changed-outside-output' }
  const fc = fileCheck(t, a, ctx.repoRead, s.write)
  if (fc.hold) return { to: [], hold: fc.hold }
  if (fc.fail) return { to: started, fail: fc.fail, detail: fc.detail }
  if (a.l2_policy === 'require-l2') return { to: [], hold: 'l2-unsupported' }
  const endE = es[s.end]; const at = Date.parse(s.lastAt)
  if (!endE || typeof endE.uuid !== 'string' || !Number.isFinite(at)) return { to: [], hold: 'turn-end-unreadable' }
  return { to: [...started, 'done'], end_uuid: endE.uuid, done: { baseline_head: t.baseline_head, output_rel: a.output_rel, file_sha: fc.file_sha, completed_at: secIso(at) } }
}
// 산출 파일: pathguard(정규 파일·경로 이탈·비밀) + doc-one 계약(크기·첫/끝 줄·Write 내용과 바이트 동일)
function fileCheck(t, a, repoRead, write) {
  const g = PG.checkOutputFile(repoRead, a.output_rel)
  if (!g.ok) return g.reason === 'output-secret' ? { fail: 'secret', detail: 'output-secret' } : OUT_HOLD.has(g.reason) ? { hold: 'output-unreadable' } : { fail: 'post-check', detail: g.reason }
  const rb = SR.readBounded(path.join(repoRead, ...a.output_rel.split('/')), D.SPEC.max_bytes) // 상한(v0.3 코드 L2 r2). 경로는 바로 앞 checkOutputFile 이 링크·별칭·하드링크를 확인했다
  if (rb.err === 'too-large') return { fail: 'post-check', detail: 'file-size' }
  if (rb.raw === undefined) return { hold: 'output-unreadable' }
  const buf = rb.buf
  if (sha(buf) !== g.sha256) return { hold: 'output-changing' } // 두 읽기 사이 변경 = 다음 주기
  if (buf.length === 0 || buf.length > D.SPEC.max_bytes) return { fail: 'post-check', detail: 'file-size' }
  const text = buf.toString('utf8'); const ls = text.split('\n').map((x) => x.replace(/\r$/, '')).filter((x) => x.trim() !== '')
  if (ls[0] !== '# ' + t.id || ls[ls.length - 1] !== D.docEndLine(t.id, a.nonce)) return { fail: 'post-check', detail: 'file-content-contract' }
  if (!write || !isObj(write.input) || typeof write.input.content !== 'string' || sha(write.input.content) !== sha(text)) return { fail: 'post-check', detail: 'file-differs-from-write' }
  return { file_sha: g.sha256 }
}

// 판정 결과를 원장에 순서대로. 반환 { ok, applied:[...], reason? }
function apply(ledger, id, j) {
  const applied = []
  for (const step of j.to || []) {
    const r = step === 'delivered' ? ledger.delivered(id) : step === 'started' ? ledger.started(id) : step === 'done' ? ledger.done(id, j.end_uuid, j.done) : { ok: false, reason: 'step' }
    if (!r.ok) return { ok: false, applied, reason: step + ':' + r.reason }
    applied.push(step)
  }
  if (j.fail) { const r = ledger.fail(id, j.fail); if (!r.ok) return { ok: false, applied, reason: 'fail:' + r.reason }; applied.push('failed:' + j.fail) }
  return { ok: true, applied }
}

// 관리기 한 주기의 진행 단계.
// o = { ledger, c(설정: project, repoRead, repoSession, branch, approvalDir, stateDir, txDir, evidenceVerified), rp, now(), readTranscript(sid), probe(repo, branch), readApproval(id) → 객체|null, digest(a) → sha, receiptOut(r) }
//   반환 { results:[{ task_id, ... }], alerts:[...] }
function tick(o) {
  const st = o.ledger.snapshot().st; const now = o.now(); const out = []; const alerts = []
  const shadow = o.c.evidenceVerified !== true
  const holdsDir = path.join(o.c.stateDir, 'holds'); const shadowDir = path.join(o.c.stateDir, 'shadow')
  let repo = null
  for (const t of st.tasks.values()) {
    if (!ACTIVE.includes(t.state)) continue
    if (!t.baseline_head) { out.push({ task_id: t.id, hold: 'baseline-missing' }); continue } // 기준 없이 발사된 작업 = 판정 불가 → 사람(알림)
    let a = null; try { a = o.readApproval(t.id) } catch (e) { a = null }
    let j
    if (!a || o.digest(a) !== t.approval_sha) j = { hold: 'approval-unreadable' } // 보류 기록·알림 경로로(코드 L2 r1)
    else {
      let tx; try { tx = o.readTranscript(t.session_id) } catch (e) { tx = { err: 'read' } }
      if (repo === null) repo = probeSafe(o)
      j = judge(t, a, { entries: tx.entries, txErr: tx.err, repo, repoRead: o.c.repoRead, repoSession: o.c.repoSession, rp: o.rp, now })
      // 완료 직전 재확인(코드 L2 r1): 저장소(HEAD·브랜치·상태)와 산출 파일 해시가 판정 때와 같아야 기록. 다르면 다음 주기.
      if (j.done) { const r2 = probeSafe(o); const rb2 = SR.readBounded(path.join(o.c.repoRead, ...j.done.output_rel.split('/')), D.SPEC.max_bytes, o.openNoFollow); const f2 = rb2.buf ? sha(rb2.buf) : null // 재확인도 상한·무추종(코드 L2 r3)
        if (r2.err || r2.head !== repo.head || r2.tip !== repo.tip || r2.attached !== repo.attached || r2.status.join('\0') !== repo.status.join('\0') || f2 !== j.done.file_sha) { j = { hold: 'repo-changing' }; repo = null } }
    }
    const rec = { task_id: t.id, state: t.state, ...j }
    if (j.hold) {
      const hf = path.join(holdsDir, t.id + '.json'); let first = now
      try { first = JSON.parse(fs.readFileSync(hf, 'utf8')).since } catch (e) { try { fs.mkdirSync(holdsDir, { recursive: true }); fs.writeFileSync(hf, JSON.stringify({ since: now, reason: j.hold })) } catch (e2) { /* 다음 주기 */ } }
      if (now - first >= LIMITS.HOLD_ALERT_MS) alerts.push({ key: 'progress-hold:' + t.id, msg: `MAIA 관리기: 작업 ${t.id} 진행 판정이 ${Math.round((now - first) / 60000)}분째 보류(${j.hold}). 증거 읽기 확인 필요.` })
    } else { try { fs.unlinkSync(path.join(holdsDir, t.id + '.json')) } catch (e) { /* 없음 */ } }
    if (shadow) {
      try { fs.mkdirSync(shadowDir, { recursive: true }); fs.writeFileSync(path.join(shadowDir, t.id + '.json'), JSON.stringify({ at: now, ...rec })) } catch (e) { /* 관측용 */ }
      out.push({ ...rec, shadow: true }); continue
    }
    if (!(j.to && j.to.length) && !j.fail) { out.push(rec); continue }
    out.push({ ...rec, ...apply(o.ledger, t.id, j) })
  }
  if (!shadow) out.push(...publishReceipts(o))
  return { results: out, alerts }
}

// 영수증 게시(§2.3): 원장 done 줄(receipt 필드) → receipts/<id>.json 배타 게시. 이미 같은 바이트면 무해(결정적 서명), 다른 바이트면 경보.
//   receipts/done/ 으로 옮겨진 것(커밋 청구 접수 뒤)은 다시 내지 않는다.
function publishReceipts(o) {
  const st = o.ledger.snapshot().st; const out = []
  for (const t of st.tasks.values()) {
    if (t.state !== 'done' || !t.receipt) continue
    // 다른 키로 예약된 작업(키 교체 뒤)은 재서명하지 않는다(코드 L2 r1) — 원래 키의 영수증이 남아 있어야 한다. 없으면 사람.
    if (o.subFpr && t.sub_key_fpr !== o.subFpr) { out.push({ task_id: t.id, receipt: 'key-rotated' }); continue }
    const r = RC.fromTask(o.c.project, t, o.subPriv); if (!r) { out.push({ task_id: t.id, receipt: 'fields-missing' }); continue }
    const raw = RC.toJson(r)
    const res = o.receiptOut(t.id, raw)
    if (res !== 'exists-same' && res !== 'archived') out.push({ task_id: t.id, receipt: res })
  }
  return out
}

module.exports = { readTranscriptStrict, mapFail, LIMITS, repoProbe, refProbe, mirrorProbe, baselineOf, judge, fileCheck, apply, tick, publishReceipts, secIso }
