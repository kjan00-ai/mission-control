'use strict'
// MAIA-A4 관리기 해제 판정(release.cjs) 시험 — 사양 v0.7 §2.5A-G·I "해제" 항목. 임시 폴더만.
const test = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const LG = require('./ledger.cjs')
const R = require('./release.cjs')

const SID = 'sess-1'; const ID = 'MC-DOC-20261217T010000-abcdef'; const MK = 'MAIA-DOC-HANDOFF ' + ID + ' n1'
const iso = (ms) => new Date(ms).toISOString()
function world() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'rel-')); const clock = { t: Date.parse('2026-12-17T01:00:00Z') }
  const ledger = LG.openLedger(path.join(d, 'ledger'), { now: () => clock.t }); const ex = path.join(d, 'ex'); fs.mkdirSync(path.join(ex, 'reports'), { recursive: true })
  assert.ok(ledger.reserve({ task_id: ID, delegation_id: 'D-MC-TEST-01', sub_key_fpr: 'b'.repeat(64), signal_id: 'SIG-1', return_comment_id: 'C1', subject_kind: 'mc-doc-one-v1', subject_id: 'S1', max_tasks: 20, max_tasks_per_day: 10 }).ok)
  assert.ok(ledger.issue(ID, 'a'.repeat(64), iso(clock.t + 3600e3)).ok)
  const f = ledger.fire(ID, 'SIG-1', { approval_sha: 'a'.repeat(64), session_id: SID, req_nonce: 'f'.repeat(32), permit_id: 'P-1', not_after: iso(clock.t + 120e3) }); assert.ok(f.ok, f.reason)
  const w = { d, clock, ledger, ex, tx: [], alive: true, chGone: null, outClear: null, permit: 'unknown', pubs: 0 }
  let n = 0; const ts = () => iso(clock.t + (n++))
  w.user = (text) => w.tx.push({ type: 'user', sessionId: SID, uuid: 'u' + n, timestamp: ts(), message: { content: text } })
  w.tool = () => w.tx.push({ type: 'assistant', sessionId: SID, uuid: 'a' + n, timestamp: ts(), message: { content: [{ type: 'tool_use', name: 'Read' }] } })
  w.end = (uuid) => w.tx.push({ type: 'system', subtype: 'stop_hook_summary', sessionId: SID, uuid: uuid || 'e' + n, timestamp: ts() })
  w.report = (event, detail, permitId) => fs.writeFileSync(path.join(ex, 'reports', ID + '-' + event + '.json'), JSON.stringify({ task_id: ID, permit_id: permitId === undefined ? 'P-1' : permitId, event, detail: detail || '', at: iso(clock.t) }))
  w.deps = () => ({ exDir: ex, now: () => clock.t, transcript: () => (w.tx === null ? { err: 'x' } : { entries: w.tx }), sessionAlive: () => w.alive, channelGone: () => w.chGone,
    marker: () => MK, outputClear: () => w.outClear, permitFile: () => w.permit, publish: () => { w.pubs++; return { ok: true } } })
  w.tick = () => R.releaseTick(ledger, w.deps())
  w.task = () => ledger.snapshot().st.tasks.get(ID)
  w.done = (endUuid) => { assert.ok(ledger.delivered(ID).ok); assert.ok(ledger.started(ID).ok); assert.ok(ledger.done(ID, endUuid).ok) }
  return w
}
const only = (r) => { assert.strictEqual(r.results.length, 1); return r.results[0] }

test('(a) 표지 + done + 완료 턴 끝(end_uuid)이 마지막 = 곧바로 해제·재게시, done 은 대상 점유 유지', () => {
  const w = world(); w.user(MK); w.tool(); w.end('E-DONE'); w.done('E-DONE')
  const r = w.tick(); assert.deepStrictEqual([only(r).act, only(r).reason, r.published], ['session', 'turn-end', true])
  const t = w.task(); assert.deepStrictEqual([t.sessionReleased, !!t.subjectReleased, t.state], [true, false, 'done'])
  assert.strictEqual(w.tick().results.length, 0) // 다시 훑을 것 없음
})
test('(a) 종결 전에는 옛 턴 끝으로 해제되지 않음 · 진행 중인 턴(마지막이 도구)도 해제 안 됨', () => {
  const w = world(); w.user(MK); w.end()
  assert.deepStrictEqual([only(w.tick()).act, only(w.tick()).reason], ['hold', 'not-terminal']) // 턴 끝은 있으나 작업 미종결
  w.done(); w.tool(); assert.deepStrictEqual([only(w.tick()).act, only(w.tick()).reason], ['hold', 'turn-active'])
  w.end(); assert.strictEqual(only(w.tick()).act, 'session')
})
test('(a) 표지 앞의 턴 끝만 있으면 유휴 아님', () => {
  const w = world(); w.end(); w.user(MK); assert.ok(w.ledger.fail(ID, 'start-timeout').ok)
  assert.deepStrictEqual([only(w.tick()).act, only(w.tick()).reason], ['hold', 'turn-active']) // 마지막 항목 = 표지(사용자 줄)
  const w2 = world(); w2.user(MK); w2.end(); w2.tx.reverse(); assert.ok(w2.ledger.fail(ID, 'start-timeout').ok)
  assert.strictEqual(only(w2.tick()).reason, 'turn-active')
})
test('(b) 표지 없음 + inject-failed + 유휴(fired 이후 턴 끝) = failed{inject-ended} 로 닫고 해제', () => {
  const w = world(); w.report('consumed'); w.report('inject-failed', 'delivery-failed'); w.end()
  const r = only(w.tick()); assert.deepStrictEqual([r.act, r.reason], ['session', 'inject-ended'])
  const t = w.task(); assert.deepStrictEqual([t.state, t.reason, t.sessionReleased], ['failed', 'inject-ended', true])
})
test('(b) 시한 초과(stopped·delivery-unconfirmed)는 진행 불명 = (c)까지 유지, 세션 소멸이면 해제', () => {
  const w = world(); w.report('consumed'); w.report('stopped', 'delivery-unconfirmed'); w.end(); w.chGone = true
  assert.deepStrictEqual([only(w.tick()).act, only(w.tick()).reason], ['hold', 'inject-in-flight-unknown'])
  w.alive = false; const r = only(w.tick()); assert.deepStrictEqual([r.act, r.reason], ['session', 'session-gone']); assert.strictEqual(w.task().state, 'fired') // (c)는 상태와 무관
})
test('(b) consumed 만 있고 채널 프로세스가 살아 있으면 보류, 사라지면 해제 · fired 이전 턴 끝은 유휴 아님', () => {
  const w = world(); w.report('consumed'); w.tx.push({ type: 'system', subtype: 'stop_hook_summary', sessionId: SID, uuid: 'old', timestamp: iso(w.clock.t - 60e3) })
  w.chGone = false; assert.strictEqual(only(w.tick()).reason, 'inject-not-ended')
  w.chGone = true; assert.strictEqual(only(w.tick()).reason, 'turn-end-before-fire')
  w.end(); assert.strictEqual(only(w.tick()).act, 'session')
})
test('(b) injected 보고인데 전사에 표지 없음 = 어긋남 보류', () => {
  const w = world(); w.report('consumed'); w.report('injected'); w.end(); w.chGone = true
  assert.strictEqual(only(w.tick()).reason, 'injected-without-marker')
})
test('(d) 미주입: not_after 전에는 안 됨 · ACL 미확인 허가 부재(unknown)로는 안 됨 · 확인된 부재 = failed{not-injected}+세션·대상 해제', () => {
  const w = world(); w.permit = 'absent'; assert.strictEqual(only(w.tick()).reason, 'no-consumption-evidence') // 시한 전
  w.clock.t += 121e3; w.permit = 'unknown'; assert.strictEqual(only(w.tick()).reason, 'no-consumption-evidence')
  w.permit = 'absent'; const r = only(w.tick()); assert.deepStrictEqual([r.act, r.reason, r.subject], ['not-injected', 'permit-unpublished', 'released'])
  const t = w.task(); assert.deepStrictEqual([t.state, t.reason, t.sessionReleased, t.subjectReleased], ['failed', 'not-injected', true, true])
})
test('(d) 채널 not-consumed 보고(허가 검증 전 만료 = permit_id 빈 값 포함) · 소비 보고가 있거나 전사에 표지가 있으면 (d) 불가', () => {
  const w = world(); w.clock.t += 121e3; w.report('not-consumed', 'permit-expired', ''); assert.strictEqual(only(w.tick()).reason, 'channel-not-consumed')
  const w2 = world(); w2.clock.t += 121e3; w2.report('not-consumed', 'permit-expired', ''); w2.report('consumed'); assert.notStrictEqual(only(w2.tick()).act, 'not-injected')
  const w5 = world(); w5.clock.t += 121e3; w5.permit = 'absent'; w5.report('injected'); assert.notStrictEqual(only(w5.tick()).act, 'not-injected')
  const w3 = world(); w3.clock.t += 121e3; w3.permit = 'absent'; w3.user(MK); assert.strictEqual(only(w3.tick()).reason, 'not-terminal')
  const w4 = world(); w4.clock.t += 121e3; w4.permit = 'absent'; w4.tx = null; assert.strictEqual(only(w4.tick()).reason, 'transcript-unreadable') // 표지 없음을 말할 수 없음
})
test('다른 허가의 보고·형식 틀린 보고는 무시', () => {
  const w = world(); w.report('inject-failed', '', 'P-OTHER'); w.report('consumed', '', 'P-OTHER'); w.end(); w.chGone = true
  assert.strictEqual(only(w.tick()).reason, 'no-consumption-evidence')
})
test('대상 점유: 실패 + 세션 해제 뒤 산출 경로가 비었을 때만 subject-released, 있으면·불명이면 유지', () => {
  const w = world(); w.user(MK); w.end(); assert.ok(w.ledger.fail(ID, 'start-timeout').ok)
  assert.strictEqual(only(w.tick()).act, 'session'); assert.strictEqual(w.task().subjectReleased, undefined)
  w.outClear = null; assert.strictEqual(only(w.tick()).reason, 'output-unknown')
  w.outClear = false; assert.strictEqual(only(w.tick()).reason, 'output-present')
  w.outClear = true; assert.strictEqual(only(w.tick()).act, 'subject'); assert.strictEqual(w.task().subjectReleased, true)
  assert.strictEqual(w.tick().results.length, 0)
})
test('대표님 입력만으로는 해제되지 않음: 사용자 줄이 마지막이면 유휴 아님, 증거 읽기 예외 = 보류', () => {
  const w = world(); w.user(MK); w.done(); w.user('해제해'); assert.strictEqual(only(w.tick()).reason, 'turn-active')
  const w2 = world(); w2.user(MK); w2.end(); w2.done(); const d = w2.deps(); d.transcript = () => { throw new Error('x') }; d.sessionAlive = () => { throw new Error('x') }
  assert.strictEqual(only(R.releaseTick(w2.ledger, d)).reason, 'transcript-unreadable')
})
test('다른 세션의 턴 끝은 유휴로 치지 않음', () => {
  const w = world(); w.user(MK); w.done(); w.tool(); w.tx.push({ type: 'system', subtype: 'stop_hook_summary', sessionId: 'other', uuid: 'x', timestamp: iso(w.clock.t + 99) })
  assert.strictEqual(only(w.tick()).reason, 'turn-active')
})
test('훅이 턴을 이어 붙인 요약(preventedContinuation)은 턴 끝이 아님', () => {
  const w = world(); w.user(MK); w.done(); w.tx.push({ type: 'system', subtype: 'stop_hook_summary', sessionId: SID, uuid: 'p', timestamp: iso(w.clock.t + 5), preventedContinuation: true })
  assert.strictEqual(only(w.tick()).reason, 'turn-active')
})

// ================= 코드 L2 r1(Codex) 반영 =================
test('L2: stopped 는 주입 전 정지 사유(permit-expired)만 "주입 끝남" — 임의 사유는 진행 불명 보류', () => {
  const w = world(); w.report('consumed'); w.report('stopped', 'cross-check-unknown'); w.end(); w.chGone = false
  assert.strictEqual(only(w.tick()).reason, 'inject-in-flight-unknown')
  const w2 = world(); w2.report('consumed'); w2.report('stopped', 'permit-expired'); w2.end(); w2.chGone = false
  assert.deepStrictEqual([only(w2.tick()).act, w2.task().reason], ['session', 'inject-ended'])
})
test('L2: 표지를 모르면(읽기 예외·형식 틀림) 보류 — 표지 없음으로 보고 미주입 해제하지 않음', () => {
  const w = world(); w.clock.t += 121e3; w.report('not-consumed', 'permit-expired', ''); w.user(MK); w.tool()
  const d = w.deps(); d.marker = () => { throw new Error('x') }; assert.strictEqual(only(R.releaseTick(w.ledger, d)).reason, 'marker-unknown')
  d.marker = () => 'junk'; assert.strictEqual(only(R.releaseTick(w.ledger, d)).reason, 'marker-unknown')
  assert.strictEqual(w.task().sessionReleased, undefined)
})
test('L2: not-consumed 보고는 not_after 이후에 쓴 permit-expired 확인만 인정', () => {
  const w = world(); w.report('not-consumed', 'permit-expired', ''); w.clock.t += 121e3 // 보고 시각 = 만료 전
  assert.strictEqual(only(w.tick()).reason, 'no-consumption-evidence')
  w.report('not-consumed', 'whatever', ''); assert.strictEqual(only(w.tick()).reason, 'no-consumption-evidence')
  w.report('not-consumed', 'permit-expired', ''); assert.strictEqual(only(w.tick()).reason, 'channel-not-consumed')
})
test('L2: 보고 파일 읽기·파싱 오류는 부재가 아니라 불명 = 보류', () => {
  const w = world(); w.clock.t += 121e3; w.report('not-consumed', 'permit-expired', '')
  fs.mkdirSync(path.join(w.ex, 'reports', ID + '-consumed.json')) // 읽기 오류(EISDIR)
  assert.strictEqual(only(w.tick()).reason, 'reports-unreadable')
  fs.rmdirSync(path.join(w.ex, 'reports', ID + '-consumed.json')); fs.writeFileSync(path.join(w.ex, 'reports', ID + '-consumed.json'), '{')
  assert.strictEqual(only(w.tick()).reason, 'reports-unreadable')
})
test('L2: 해제 기록 뒤 게시 실패 → 다음 주기에 게시되지 않은 변경으로 재시도', () => {
  const w = world(); w.user(MK); w.end('E1'); w.done('E1'); let ok = false; let lastPubSeq = -1
  const d = w.deps(); d.publish = () => { if (!ok) return { ok: false }; lastPubSeq = w.ledger.stateView().ledger_seq; return { ok: true } }; d.pending = () => w.ledger.stateView().ledger_seq > lastPubSeq
  const r1 = R.releaseTick(w.ledger, d); assert.deepStrictEqual([r1.changed, r1.published], [true, false])
  ok = true; const r2 = R.releaseTick(w.ledger, d); assert.deepStrictEqual([r2.results.length, r2.changed, r2.published], [0, false, true])
  const r3 = R.releaseTick(w.ledger, d); assert.strictEqual(r3.published, null) // 남은 변경 없음 = 게시 안 함
})
