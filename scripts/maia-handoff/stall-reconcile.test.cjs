// node --test --test-concurrency=1 --test-name-pattern=<이름> scripts/maia-handoff/stall-reconcile.test.cjs
// 합성 저장소·임시 폴더·합성 트랜스크립트·합성 /proc 만. 실제 슬롯·세션·프로세스·발송 없음. 시험은 하나씩 순차로 돌린다.
'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs'); const os = require('os'); const path = require('path')
const { spawnSync } = require('child_process')
const B = require('./handoff-bus.cjs')
const S = require('./slot-waiter.cjs')
const N = require('./next-link.cjs')
const X = require('./stall-reconcile.cjs')

const TMP = []
test.after(() => { for (const d of TMP) fs.rmSync(d, { recursive: true, force: true }) })
const tmp = (p) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), p)); TMP.push(d); return d }
const g = (d, ...a) => spawnSync('git', ['-C', d, ...a], { encoding: 'utf8' })
function repo() {
  const d = tmp('maia-sr-repo-'); fs.writeFileSync(path.join(d, 'f'), d); g(d, 'init', '-q'); g(d, 'add', 'f'); g(d, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '-m', 'c')
  return { dir: d, sha: g(d, 'rev-parse', 'HEAD').stdout.trim() }
}
const R = repo()
const VERIFY = (c) => B.verifyCommit(R.dir, c)
const SID = '84c4f4a8-0000-4000-8000-0000000000a1'
const T0 = Date.parse('2026-12-13T06:00:00Z')
const iso = (ms) => new Date(ms).toISOString()
const PID = 43210
let n = 0
const SECRET = 'SECRET-TRANSCRIPT-BODY-zq81' // 원문이 출력에 새지 않는지 보는 표지

// 합성 트랜스크립트: 지시(사람) → 도구 → 끝난 턴(완료). tail 로 꼬리를 바꾼다.
function transcript(dir, o) {
  o = o || {}
  const rec = (type, message, ts) => JSON.stringify({ type, message, timestamp: iso(ts), sessionId: SID, uuid: 'u' + (++n) })
  const usage = { input_tokens: 10, cache_read_input_tokens: o.usedTokens || 1000, cache_creation_input_tokens: 0, output_tokens: 10 }
  const lines = [
    rec('user', { role: 'user', content: '[MC-SLOT] 지시 ' + SECRET }, T0 - 60000),
    rec('assistant', { role: 'assistant', content: [{ type: 'tool_use' }], stop_reason: 'tool_use', usage }, T0 - 50000),
    rec('user', { role: 'user', content: [{ type: 'tool_result' }] }, T0 - 40000),
    ...(o.killed ? [rec('assistant', { role: 'assistant', content: [{ type: 'tool_use' }], stop_reason: 'tool_use', usage }, T0 + 20000)] // 도구 실행 중(또는 강제 종료 137 상당)
      : [rec('assistant', { role: 'assistant', content: [{ type: 'text', text: '완료 ' + SECRET }], stop_reason: 'end_turn', usage }, o.endAt || T0 + 12000)]),
    ...(o.inProgress ? [rec('user', { role: 'user', content: [{ type: 'tool_result' }] }, T0 + 21000)] : []), // 도구 결과 뒤 응답 전
    ...(o.userAfter ? [rec('user', { role: 'user', content: '대표님 직접 지시 ' + SECRET }, T0 + 30000), rec('assistant', { role: 'assistant', content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', usage }, T0 + 31000)] : []),
  ]
  fs.writeFileSync(path.join(dir, SID + '.jsonl'), lines.join('\n') + '\n')
}
// 합성 /proc: alive 면 <pid>/cmdline 에 세션 ID
function proc(alive) {
  const d = tmp('maia-sr-proc-')
  if (alive) { fs.mkdirSync(path.join(d, String(PID))); fs.writeFileSync(path.join(d, String(PID), 'cmdline'), ['node', 'claude', '--resume', SID].join('\0')) }
  return d
}
function fixture(o) {
  o = o || {}
  const slotRoot = tmp('maia-mc-'); const root = tmp('maia-sr-root-'); const tdir = tmp('maia-sr-tx-')
  const slot = `MC-SLOT-20261213-sr${String(++n).padStart(2, '0')}`
  assert.equal(S.armSlot(slotRoot, slot, { project: 'MC', taskId: 'T-WORK', approvalRef: 'mock-owner', windowSec: 150, armedAtMs: T0, sessionId: SID, commit: R.sha, repo: R.dir }).status, 'armed')
  const ev = B.promoteCompletion({ project: 'MC', session_id: SID, task_id: 'T-WORK', synthetic: false, commit: R.sha, evidence: ['tests 1 of 1'], at: B.utcNow(T0 + 9000) }, R.dir).event
  if (o.publish) assert.equal(S.publishToSlot(slotRoot, slot, ev, T0 + 10000).status, 'published')
  assert.equal(N.register({ root, project: 'MC', nextTaskId: 'T-NEXT-1', afterSlotId: slot, sessionId: SID, commit: R.sha, approvalRef: 'mock-warren-next', nowMs: T0 - 30000 }).status, 'registered')
  transcript(tdir, o.tx)
  return { slotRoot, root, tdir, slot, ev }
}
const run = (f, over) => X.reconcile({ project: 'MC', slotRoot: f.slotRoot, slotId: f.slot, taskId: 'T-WORK', sessionId: SID, repo: R.dir, verifyCommit: VERIFY,
  transcriptsDir: f.tdir, windowTokens: 100000, root: f.root, nowMs: T0 + 60000, ...(over || {}) })
const live = (procRoot) => ({ pid: PID, procRoot, marker: SID })
// 읽기 전용 증명: 대조 전후로 모든 관련 폴더의 파일 목록·크기·수정 시각이 같아야 한다
function snap(...dirs) {
  const out = []
  const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else { const s = fs.statSync(p); out.push(p + ':' + s.size + ':' + s.mtimeMs) } } }
  for (const d of dirs) if (fs.existsSync(d)) walk(d)
  return out.sort().join('\n')
}
const noLeak = (r) => { const t = JSON.stringify(r); assert.ok(!t.includes(SECRET), 'transcript 원문 누출'); assert.ok(!t.includes(os.tmpdir()), '경로 누출') }

test('정상 종료: 실행 중이면 running·후보 없음 → 완료 게시 후 completed·승인된 다음 작업 후보, 쓰기 0', () => {
  const f = fixture({ publish: false })
  transcript(f.tdir, { killed: true, inProgress: true }) // 실행 중: 도구 결과 뒤 응답 전
  const p = proc(true); const before = snap(f.slotRoot, f.root, f.tdir, p)
  const r1 = run(f, { liveness: live(p), nowMs: T0 + 30000 })
  assert.equal(r1.state, 'running'); assert.equal(r1.reason, 'turn-in-progress'); assert.equal(r1.candidate, null); assert.equal(r1.evidence.liveness, 'alive')
  assert.equal(snap(f.slotRoot, f.root, f.tdir, p), before)
  transcript(f.tdir) // 턴 종료 후 완료 게시(시험이 쓰는 것, 대조기는 쓰지 않음)
  assert.equal(S.publishToSlot(f.slotRoot, f.slot, f.ev, T0 + 40000).status, 'published')
  const off = proc(false); const before2 = snap(f.slotRoot, f.root, f.tdir, off)
  const r2 = run(f, { liveness: live(off) })
  assert.equal(r2.state, 'completed'); assert.equal(r2.reason, 'completion-verified')
  assert.deepEqual(r2.candidate, { next_task_id: 'T-NEXT-1', approval_ref: 'mock-warren-next', after_slot_id: f.slot, basis: f.ev.event_id })
  assert.equal(r2.hold, undefined)
  assert.equal(snap(f.slotRoot, f.root, f.tdir, off), before2); noLeak(r1); noLeak(r2)
})

test('exit137 상당: 도구 실행 중 프로세스 꺼짐·완료 없음 → failed-interrupted(killed-mid-turn)·후보, 관측 불가면 마감·3분 지나도 unknown(성공 아님)', () => {
  const f = fixture({ publish: false, tx: { killed: true } })
  const off = proc(false); const before = snap(f.slotRoot, f.root, f.tdir, off)
  const r = run(f, { liveness: live(off) })
  assert.equal(r.state, 'failed-interrupted'); assert.equal(r.reason, 'killed-mid-turn')
  assert.equal(r.evidence.liveness, 'off'); assert.equal(r.evidence.last_state, 'tool-or-permission-wait'); assert.equal(r.evidence.completion.status, 'none')
  assert.equal(r.candidate.next_task_id, 'T-NEXT-1'); assert.equal(r.candidate.basis, 'killed-mid-turn')
  // 생존을 관측할 수 없으면: 마감(150초) + 3분이 지나도 완료로 세지 않는다
  for (const lv of [null, { pid: PID, procRoot: path.join(off, 'missing'), marker: SID }]) {
    const u = run(f, { liveness: lv, nowMs: T0 + 150000 + 180000 + 1000 })
    assert.equal(u.state, 'unknown'); assert.equal(u.reason, 'window-passed-liveness-unobservable'); assert.equal(u.candidate, null)
    assert.equal(u.evidence.liveness, 'unobservable'); noLeak(u)
  }
  // pid 가 다른 프로세스로 재사용됐으면(세션 표지 없음) 꺼짐으로 단정하지 않는다
  const reused = proc(false); fs.mkdirSync(path.join(reused, String(PID))); fs.writeFileSync(path.join(reused, String(PID), 'cmdline'), 'bash\0-c\0other')
  assert.equal(run(f, { liveness: live(reused) }).state, 'unknown')
  // pid 폴더를 권한 때문에 볼 수 없으면(EACCES) 꺼짐이 아니라 관측 불가
  const denied = proc(true); fs.chmodSync(denied, 0o600)
  try { assert.equal(X.probeLiveness(live(denied)), 'unobservable'); assert.equal(run(f, { liveness: live(denied) }).state, 'unknown') } finally { fs.chmodSync(denied, 0o700) }
  assert.equal(snap(f.slotRoot, f.root, f.tdir, off), before); noLeak(r)
})

test('callback 유실: 완료 알림이 오지 않아도 검증된 완료 기록으로 completed, 생존 관측 불가여도 같음; 다른 세션·작업 요청은 unknown', () => {
  const f = fixture({ publish: true })
  const before = snap(f.slotRoot, f.root, f.tdir)
  const r = run(f, { liveness: null }) // 알림·콜백 입력 자체가 없다. 근거는 슬롯 기록뿐
  assert.equal(r.state, 'completed'); assert.equal(r.evidence.liveness, 'unobservable'); assert.equal(r.evidence.completion.status, 'verified')
  assert.equal(r.candidate.next_task_id, 'T-NEXT-1')
  assert.equal(run(f, { liveness: null, sessionId: '84c4f4a8-0000-4000-8000-0000000000ff' }).reason, 'target-mismatch')
  assert.equal(run(f, { liveness: null, taskId: 'T-OTHER' }).reason, 'target-mismatch')
  // 다른 저장소로 검증하면 완료로 세지 않는다
  assert.notEqual(run(f, { liveness: null, repo: '/nonexistent-repo' }).state, 'completed')
  assert.equal(snap(f.slotRoot, f.root, f.tdir), before); noLeak(r)
})

test('직접 사용자 작업 우선: 완료·중단 뒤 사람 지시가 있으면 상태만 보고·후보 없음(hold user-directed), 60% 이상도 후보 없음', () => {
  const f = fixture({ publish: true, tx: { userAfter: true } })
  const off = proc(false); const before = snap(f.slotRoot, f.root, f.tdir, off)
  const r = run(f, { liveness: live(off) })
  assert.equal(r.state, 'completed'); assert.equal(r.candidate, null); assert.equal(r.hold, 'user-directed')
  const k = fixture({ publish: false, tx: { killed: true, userAfter: true } })
  const rk = run(k, { liveness: live(off) })
  assert.equal(rk.state, 'failed-interrupted'); assert.equal(rk.candidate, null); assert.equal(rk.hold, 'user-directed')
  const h = fixture({ publish: false, tx: { killed: true, usedTokens: 70000 } })
  const rh = run(h, { liveness: live(off) })
  assert.equal(rh.state, 'failed-interrupted'); assert.equal(rh.candidate, null); assert.equal(rh.hold, 'context-60')
  assert.equal(snap(f.slotRoot, f.root, f.tdir, off), before); noLeak(r); noLeak(rk)
  // CLI 기본 꺼짐: 스위치 없으면 아무것도 읽지 않고 disabled
  const env = { ...process.env }; delete env[X.ENABLE_ENV]
  const c = spawnSync(process.execPath, [path.join(__dirname, 'stall-reconcile.cjs'), '--project', 'MC'], { encoding: 'utf8', env })
  assert.equal(c.status, 2); assert.equal(JSON.parse(c.stdout).status, 'disabled')
  const md = spawnSync(process.execPath, [path.join(__dirname, 'stall-reconcile.cjs'), '--project', 'MD'], { encoding: 'utf8', env: { ...env, [X.ENABLE_ENV]: '1' } })
  assert.equal(JSON.parse(md.stdout).reason, 'project-not-allowed')
})

const AFTER = T0 + 150000 + 1000 // 마감(150초) 후

test('idle-gap: 완료 기록 없이 바인딩된 턴 종료 + 프로세스 생존 → 마감 전 unknown, 마감 후 needs-reconcile(후보·재전송 없음)', () => {
  const f = fixture({ publish: false }) // 트랜스크립트: arm(T0) 이후 T0+12s 에 end_turn
  const p = proc(true); const off = proc(false); const before = snap(f.slotRoot, f.root, f.tdir, p, off)
  const r0 = run(f, { liveness: live(p), nowMs: T0 + 30000 })
  assert.equal(r0.state, 'unknown'); assert.equal(r0.reason, 'turn-ended-awaiting-record'); assert.equal(r0.candidate, null)
  assert.equal(r0.evidence.turn_bound, true)
  const r1 = run(f, { liveness: live(p), nowMs: AFTER })
  assert.equal(r1.state, 'needs-reconcile'); assert.equal(r1.reason, 'turn-ended-no-completion')
  assert.equal(r1.candidate, null); assert.equal(r1.action, 'manual-reconcile-no-auto-resend')
  // 관측 불가·꺼짐이어도 같다(꺼지면 마감 전이라도 기록이 올 수 없다)
  assert.equal(run(f, { liveness: null, nowMs: AFTER }).state, 'needs-reconcile')
  assert.equal(run(f, { liveness: live(off), nowMs: T0 + 30000 }).state, 'needs-reconcile')
  // arm 이전에 끝난 턴(이 지시를 처리하지 않음): 바인딩 아님 → 마감 전 보류, 마감 후 needs-reconcile(no-turn-since-arm)
  const u = fixture({ publish: false, tx: { endAt: T0 - 10000 } })
  const u0 = run(u, { liveness: live(p), nowMs: T0 + 30000 })
  assert.equal(u0.state, 'unknown'); assert.equal(u0.evidence.turn_bound, false)
  const u1 = run(u, { liveness: live(p), nowMs: AFTER })
  assert.equal(u1.state, 'needs-reconcile'); assert.equal(u1.reason, 'no-turn-since-arm'); assert.equal(u1.candidate, null)
  assert.equal(snap(f.slotRoot, f.root, f.tdir, p, off), before); noLeak(r1); noLeak(u1)
})

test('무신호: 완료 기록·트랜스크립트·생존 근거가 모두 없으면 마감+3분 뒤에도 unknown, 살아 있어도 상태를 못 읽으면 running 아님', () => {
  const f = fixture({ publish: false })
  fs.renameSync(path.join(f.tdir, SID + '.jsonl'), path.join(f.tdir, SID + '.moved')) // 트랜스크립트 없음(시험 폴더 안에서만)
  const p = proc(true); const before = snap(f.slotRoot, f.root, f.tdir, p)
  const r = run(f, { liveness: null, nowMs: T0 + 150000 + 180000 + 1000 })
  assert.equal(r.state, 'unknown'); assert.equal(r.reason, 'window-passed-liveness-unobservable'); assert.equal(r.candidate, null)
  assert.equal(r.evidence.last_state, 'unreadable'); assert.equal(r.evidence.completion.status, 'none')
  const a = run(f, { liveness: live(p), nowMs: AFTER })
  assert.equal(a.state, 'unknown'); assert.equal(a.reason, 'alive-state-unreadable'); assert.equal(a.candidate, null)
  assert.equal(snap(f.slotRoot, f.root, f.tdir, p), before); noLeak(r); noLeak(a)
})

test('활성 작업 보호: 살아 있고 진행 중·도구/권한 대기·대표님 직접 지시면 마감 후에도 running(후보 없음)', () => {
  const p = proc(true)
  const cases = [[{ killed: true }, 'tool-or-permission-wait'], [{ killed: true, inProgress: true }, 'turn-in-progress'], [{ userAfter: true }, 'user-directed']]
  for (const [tx, why] of cases) {
    const f = fixture({ publish: false, tx }); const before = snap(f.slotRoot, f.root, f.tdir, p)
    const r = run(f, { liveness: live(p), nowMs: AFTER })
    assert.equal(r.state, 'running', why); assert.equal(r.reason, why); assert.equal(r.candidate, null); assert.equal(r.action, undefined)
    assert.equal(snap(f.slotRoot, f.root, f.tdir, p), before); noLeak(r)
  }
})
