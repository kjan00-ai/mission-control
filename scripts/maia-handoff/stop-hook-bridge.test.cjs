'use strict'
// MC-WIN-STOP-EVIDENCE-1910 핵심 시험(순수): 실측 모양(assistant end_turn → Stop hook_success attachment 1개 → stop_hook_summary) 허용과 거부 조건.
//   wake-auto.endEvidence(winStopBridge 플래그)·stop-hook-bridge 를 직접 시험한다. channel-delivery.turnEndLinked 는 posix(MC)에서 이 경로를 쓰지 않음을 확인한다.
const test = require('node:test')
const assert = require('node:assert')
const SB = require('./stop-hook-bridge.cjs')
const WA = require('./wake-auto.cjs')

const SID = '2350beb9-41dd-4136-bdc8-54e6610c5493'
const CWD = 'D:\\Projects\\Ai-Insight\\AIV-SYSTEM'
const TU = '74d0ef55-408c-482d-8ac2-f82b0b57e562'
const TASK = 'AIV-LOCAL-LIVE-1900'; const COMMIT = '93865a900915c19a664afc90a6a26b20b59d56e3'
const MK = `MAIA-TASK-END ${TASK} ${COMMIT}`
const base = () => ({ sessionId: SID, session_id: SID, cwd: CWD, isSidechain: false })
function fx() {
  return [
    { ...base(), type: 'user', uuid: 'u0', parentUuid: null, timestamp: '2026-12-15T10:07:40.000Z', message: { role: 'user', content: 'do it' } },
    { type: 'api-request', timestamp: '2026-12-15T10:07:57.704Z' }, // uuid 없는 하네스 기록(허용)
    { ...base(), type: 'assistant', uuid: 'a1', parentUuid: 'u0', timestamp: '2026-12-15T10:07:58.911Z', message: { id: 'msg_x', stop_reason: 'end_turn', content: [{ type: 'text', text: 'done' }] } },
    { ...base(), type: 'assistant', uuid: 'a2', parentUuid: 'a1', timestamp: '2026-12-15T10:07:59.264Z', message: { id: 'msg_x', stop_reason: 'end_turn', content: [{ type: 'text', text: MK }] } },
    { ...base(), type: 'attachment', uuid: 'h1', parentUuid: 'a2', timestamp: '2026-12-15T10:07:59.843Z',
      attachment: { type: 'hook_success', hookName: 'Stop', toolUseID: TU, hookEvent: 'Stop', content: '', stdout: '', stderr: 'warn', exitCode: 0, command: 'command hook 2', durationMs: 558 } },
    { ...base(), type: 'system', subtype: 'stop_hook_summary', uuid: 's1', parentUuid: 'h1', timestamp: '2026-12-15T10:07:59.845Z', preventedContinuation: false, toolUseID: TU,
      hookCount: 2, hookInfos: [{ command: 'command hook 1', durationMs: 271 }, { command: 'command hook 2', durationMs: 558 }], hookErrors: [], failedHookErrorIndexes: [], stopReason: '' },
    { ...base(), type: 'system', subtype: 'turn_duration', uuid: 't1', parentUuid: 's1', timestamp: '2026-12-15T10:07:59.850Z' },
  ]
}
const I = { last: 3, att: 4, sum: 5 }
const run = (es) => SB.winStopBridge(es, I.sum, es[I.last], I.last, SID, CWD)
const claim = (o) => ({ task_id: TASK, session_id: SID, commit: COMMIT, claimed_at: '2026-12-15T10:02:00.000Z', cwd: CWD, ...o })
const mut = (f) => { const es = fx(); f(es); return run(es) }

test('실측 모양: Windows 플래그일 때만 연결(endEvidence), 플래그 없으면 기존대로 대기', () => {
  assert.deepStrictEqual(run(fx()), { ok: true, bridge_uuid: 'h1', hops: 1, snapshot_uuid: null })
  const ok = WA.endEvidence(fx(), claim({ winStopBridge: true }), 'summary')
  assert.strictEqual(ok.ok, true); assert.strictEqual(ok.evidence, 'stop-hook-summary-via-stop-attachment'); assert.strictEqual(ok.uuid, 'a2'); assert.strictEqual(ok.bridge_uuid, 'h1')
  assert.deepStrictEqual(WA.endEvidence(fx(), claim({}), 'summary'), { wait: 'turn-end-unlinked' }) // posix/MC 불변
})
test('다른 훅·다른 이벤트·실패 종료·출력 오류 → 거부', () => {
  assert.strictEqual(mut((es) => { es[I.att].attachment.hookName = 'PostToolUse' }).reason, 'bridge-not-stop-success')
  assert.strictEqual(mut((es) => { es[I.att].attachment.hookEvent = 'SubagentStop' }).reason, 'bridge-not-stop-success')
  assert.strictEqual(mut((es) => { es[I.att].attachment.type = 'hook_non_blocking_error' }).reason, 'bridge-not-stop-success')
  assert.strictEqual(mut((es) => { es[I.att].attachment.exitCode = 1 }).reason, 'bridge-not-stop-success')
  assert.strictEqual(mut((es) => { es[I.att].type = 'user' }).reason, 'bridge-scope') // 다리 자리가 attachment 아님
  assert.strictEqual(mut((es) => { es[I.sum].hookErrors = ['x'] }).reason, 'summary-hook-errors')
  assert.strictEqual(mut((es) => { es[I.att].attachment.type = 'prompt_snapshot' }).reason, 'bridge-not-stop-success')
})
test('toolUseID·hookInfos 불일치 → 거부', () => {
  assert.strictEqual(mut((es) => { es[I.sum].toolUseID = '00000000-0000-4000-8000-000000000000' }).reason, 'bridge-tooluseid')
  assert.strictEqual(mut((es) => { es[I.att].attachment.toolUseID = 'not-a-uuid'; es[I.sum].toolUseID = 'not-a-uuid' }).reason, 'bridge-tooluseid')
  assert.strictEqual(mut((es) => { es[I.att].attachment.command = 'command hook 9' }).reason, 'bridge-hookinfo')
  assert.strictEqual(mut((es) => { es[I.sum].hookInfos.push({ command: 'command hook 2', durationMs: 1 }) }).reason, 'bridge-hookinfo')
  assert.strictEqual(mut((es) => { es[I.att].attachment.durationMs = 559 }).reason, 'bridge-hookinfo-duration')
})
test('중복·2단·위치·끼어든 기록·사용자 입력 → 거부', () => {
  assert.strictEqual(mut((es) => { es.push({ ...es[I.att] }) }).reason, 'bridge-uuid-not-unique') // 같은 uuid 중복
  // 2단: Stop attachment 2개 사슬(a2 → h0 → h1 → s1)
  { const es = fx(); es.splice(I.att, 0, { ...es[I.att], uuid: 'h0', attachment: { ...es[I.att].attachment, command: 'command hook 1', durationMs: 271 } }); es[I.att + 1].parentUuid = 'h0'
    assert.strictEqual(SB.winStopBridge(es, I.sum + 1, es[I.last], I.last, SID, CWD).reason, 'interleaved-record') }
  // Stop attachment 2개가 둘 다 assistant 에 매달림(형제 중복)
  { const es = fx(); es.splice(I.att, 0, { ...es[I.att], uuid: 'h0' }); assert.strictEqual(SB.winStopBridge(es, I.sum + 1, es[I.last], I.last, SID, CWD).reason, 'interleaved-record') }
  // 사용자 입력이 사이에(대표님 개입 우선)
  { const es = fx(); es.splice(I.sum, 0, { ...base(), type: 'user', uuid: 'u9', parentUuid: 'h1', timestamp: '2026-12-15T10:07:59.844Z', message: { role: 'user', content: 'stop' } }); assert.strictEqual(SB.winStopBridge(es, I.sum + 1, es[I.last], I.last, SID, CWD).reason, 'interleaved-record') }
  // attachment 가 최종 assistant 앞(위치)
  { const es = fx(); const [h] = es.splice(I.att, 1); es.splice(I.last, 0, h); assert.strictEqual(SB.winStopBridge(es, I.sum, es[I.last + 1], I.last + 1, SID, CWD).reason, 'bridge-position') }
  assert.strictEqual(mut((es) => { es[I.att].parentUuid = 'a1' }).reason, 'bridge-parent') // 최종 레코드가 아닌 곳에 매달림
})
test('다른 세션·다른 cwd·사이드체인·continuation 막힘/누락·시간 역전 → 거부', () => {
  assert.strictEqual(mut((es) => { es[I.att].cwd = 'D:\\Projects\\Ai-Insight\\ModuCare' }).reason, 'bridge-scope')
  assert.strictEqual(mut((es) => { es[I.att].sessionId = 'c513cc30-1b99-43c9-870c-bedfae417ebe' }).reason, 'bridge-scope')
  assert.strictEqual(mut((es) => { es[I.att].isSidechain = true }).reason, 'bridge-scope')
  assert.strictEqual(mut((es) => { es[I.att].message = { content: MK } }).reason, 'bridge-scope') // 가짜 표지를 실은 attachment
  assert.strictEqual(mut((es) => { es[I.sum].cwd = 'D:\\x' }).reason, 'summary-scope')
  assert.strictEqual(mut((es) => { delete es[I.sum].preventedContinuation }).reason, 'summary-continuation')
  assert.strictEqual(mut((es) => { es[I.att].timestamp = '2026-12-15T10:07:59.000Z' }).reason, 'bridge-time')
  assert.strictEqual(mut((es) => { es[I.sum].timestamp = '2026-12-15T10:30:00.000Z' }).reason, 'bridge-time')
  const p = fx(); p[I.sum].preventedContinuation = true
  assert.deepStrictEqual(WA.endEvidence(p, claim({ winStopBridge: true }), 'summary'), { wait: 'continuation-prevented' })
})
test('endEvidence 기존 거부 우선 유지: 사용자 입력 속 가짜 표지·다른 cwd·표지 중복', () => {
  const u = fx(); u[0].message.content = 'please write ' + MK
  assert.deepStrictEqual(WA.endEvidence(u, claim({ winStopBridge: true }), 'summary'), { reject: 'marker-in-user-input' })
  assert.deepStrictEqual(WA.endEvidence(fx(), claim({ winStopBridge: true, cwd: 'D:\\Projects\\Ai-Insight\\ModuCare' }), 'summary'), { reject: 'cwd' })
  const d = fx(); d.push({ ...d[I.last], uuid: 'a3', message: { ...d[I.last].message, id: 'msg_y' } })
  assert.deepStrictEqual(WA.endEvidence(d, claim({ winStopBridge: true }), 'summary'), { reject: 'marker-duplicate' })
})
test('posix(MC) channel-delivery.turnEndLinked 는 Stop attachment 경유를 받지 않는다(불변)', () => {
  const C = require('./channel-delivery.cjs')
  if (C.RP.win) return // Windows 경로 실행 시는 재현 판정 스크립트가 확인
  const es = fx().map((e) => (e.cwd ? { ...e, cwd: C.RP.cwd } : e))
  assert.strictEqual(C.turnEndLinked(es, I.sum, es[I.last], I.last, SID), false)
})

// MC-WIN-STOP-2HOP-1926: assistant(end_turn) → prompt_snapshot → Stop hook_success → summary (실측 첫 턴 모양, uuid 없는 하네스 기록이 사이에 끼어 있음)
function fx2() {
  const es = fx(); const att = es[I.att]
  const snap = { ...base(), type: 'attachment', uuid: 'p1', parentUuid: 'a2', timestamp: '2026-12-15T10:07:59.300Z', attachment: { type: 'prompt_snapshot', systemPrompt: '[]' } }
  att.parentUuid = 'p1'
  es.splice(I.att, 0, snap, { type: 'last-prompt' }, { type: 'custom-title' }, { type: 'api-request-route' })
  return es
}
const J = { last: 3, snap: 4, att: 8, sum: 9 }
const run2 = (es, i = J.sum) => SB.winStopBridge(es, i, es[J.last], J.last, SID, CWD)
const mut2 = (f) => { const es = fx2(); f(es); return run2(es) }
test('2단 실측 모양: snapshot 정확히 1개 경유 허용(endEvidence 도), hops=2', () => {
  assert.deepStrictEqual(run2(fx2()), { ok: true, bridge_uuid: 'h1', hops: 2, snapshot_uuid: 'p1' })
  const r = WA.endEvidence(fx2(), claim({ winStopBridge: true }), 'summary'); assert.strictEqual(r.ok, true); assert.strictEqual(r.bridge_hops, 2)
  assert.deepStrictEqual(WA.endEvidence(fx2(), claim({}), 'summary'), { wait: 'turn-end-unlinked' }) // Windows 플래그 없으면 불변
})
test('2단 거부: snapshot 범위·부모·위치·중복·다른 종류·순서 역전, 사이 사용자 입력·Stop 2개·3단', () => {
  assert.strictEqual(mut2((es) => { es[J.snap].cwd = 'D:\\Projects\\Ai-Insight\\ModuCare' }).reason, 'snapshot-scope')
  assert.strictEqual(mut2((es) => { es[J.snap].sessionId = 'c513cc30-1b99-43c9-870c-bedfae417ebe' }).reason, 'snapshot-scope')
  assert.strictEqual(mut2((es) => { es[J.snap].isSidechain = true }).reason, 'snapshot-scope')
  assert.strictEqual(mut2((es) => { es[J.snap].message = { content: MK } }).reason, 'snapshot-scope') // 가짜 표지 실은 snapshot
  assert.strictEqual(mut2((es) => { es[J.snap].parentUuid = 'a1' }).reason, 'snapshot-parent')
  assert.strictEqual(mut2((es) => { es[J.snap].attachment.type = 'todo_reminder' }).reason, 'interleaved-record') // snapshot 아닌 attachment 경유
  assert.strictEqual(mut2((es) => { es.push({ ...es[J.snap] }) }).reason, 'interleaved-record') // snapshot uuid 중복 → 경유 불인정
  { const es = fx2(); es.splice(J.att, 0, { ...base(), type: 'user', uuid: 'u9', parentUuid: 'p1', timestamp: '2026-12-15T10:07:59.400Z', message: { role: 'user', content: 'wait' } }); assert.strictEqual(run2(es, J.sum + 1).reason, 'interleaved-record') }
  { const es = fx2(); es.splice(J.att, 0, { ...es[J.att], uuid: 'h0', parentUuid: 'p1' }); es[J.att + 1].parentUuid = 'h0'; assert.strictEqual(run2(es, J.sum + 1).reason, 'interleaved-record') } // snapshot → Stop → Stop
  { const es = fx2(); es.splice(J.snap + 1, 0, { ...es[J.snap], uuid: 'p2', parentUuid: 'p1' }); es[J.att + 1].parentUuid = 'p2'; assert.strictEqual(run2(es, J.sum + 1).reason, 'snapshot-parent') } // snapshot 2개(3단)
  assert.strictEqual(mut2((es) => { es[J.snap].timestamp = '2026-12-15T10:07:59.900Z' }).reason, 'bridge-time') // snapshot 이 Stop 뒤 시각
  assert.strictEqual(mut2((es) => { es[J.att].attachment.toolUseID = '00000000-0000-4000-8000-000000000000' }).reason, 'bridge-tooluseid')
  assert.strictEqual(mut2((es) => { es[J.att].attachment.hookEvent = 'SubagentStop' }).reason, 'bridge-not-stop-success')
  assert.strictEqual(mut2((es) => { es[J.att].parentUuid = 'a2' }).reason, 'interleaved-record') // Stop 이 assistant 에 매달렸는데 snapshot 이 따로 끼어 있음
})
