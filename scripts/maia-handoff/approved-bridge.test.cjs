// node --test scripts/maia-handoff/approved-bridge.test.cjs — 오프라인 합성 시험(MC-APPROVED-BRIDGE-1638).
//
// ┌─ 이 파일에서 "가짜(MOCK)"인 것 ───────────────────────────────────────────────────────────────────────────┐
// │ MOCK  완료 입력(검증된 완료의 합성 객체)      MOCK  워렌 L2 영수증(합성 객체 + 합성 verifyReceipt)          │
// │ MOCK  verifyCommit(항상 true/false 토글)       MOCK  ownerGate(토글·호출 횟수로 흐름 제어)                    │
// │ MOCK  launcher(실제 프로세스 없음. 미리 쓴 이벤트 배열을 돌려줌)  MOCK  시계(고정 NOW)                         │
// │ REAL  store = handoff-bus.writeExclusive 로 만든 임시 폴더 파일(내구성 claim 시뮬레이션, 새 브리지 = 타이머 재시작)│
// │ REAL  approved-bridge.cjs 의 정책 로직 전부 + autopilot.judgeOutput/specSha/CATALOG 재사용                    │
// │ MOCK  (MC-BRIDGE-POLICY-1648 시험만) verifyCompletion·isVetoed — 합성 OFFLINE 검증서와 토글. 영수증은 만들지 않는다 │
// └──────────────────────────────────────────────────────────────────────────────────────────────────────────────┘
// 구현되지 않은 운영 어댑터(실제 완료 관측·깨우기, 영수증 읽기·검증, 실제 git 커밋 확인, live-guard 연결, 실제 기동, 타이머·승인 사슬·pin 등재)는
// approved-bridge.cjs 의 UNIMPLEMENTED_PRODUCTION_ADAPTERS 에 목록으로만 있고 여기서 시험하지 않는다.
'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs'); const os = require('os'); const path = require('path')

// 시험 중 프로세스 생성이 한 번이라도 일어나면 즉시 터지게 한다(어댑터·재사용 모듈보다 먼저 패치해야 그쪽이 쥔 참조도 막힌다).
const cp = require('child_process')
const CP_ORIG = {}
for (const k of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork']) { CP_ORIG[k] = cp[k]; cp[k] = () => { throw new Error('process-creation-forbidden-in-offline-test:' + k) } }
const Bridge = require('./approved-bridge.cjs')
const A = require('./autopilot.cjs')
const B = require('./handoff-bus.cjs')

const TMP = []
test.after(() => { for (const k of Object.keys(CP_ORIG)) cp[k] = CP_ORIG[k]; for (const d of TMP) fs.rmSync(d, { recursive: true, force: true }) })

const NOW = Date.parse('2026-12-14T07:00:00Z')
const iso = (ms) => new Date(ms).toISOString().slice(0, 19) + 'Z'
const S1 = '11111111-1111-4111-8111-111111111111'; const S2 = '22222222-2222-4222-8222-222222222222'; const S3 = '33333333-3333-4333-8333-333333333333'
const OTHER = '99999999-9999-4999-8999-999999999999'
const SPEC = 'mc-noop-ack-v1'
const mkLink = (p, s, sess) => ({ pred_task_id: p, succ_task_id: s, succ_session_id: sess, succ_spec_id: SPEC, succ_spec_sha: A.specSha(SPEC) })
const CHAIN = { schema: 'maia.approved-chain.v1', project: 'MC', chain_id: 'MC-CHAIN-SYN-1', links: [mkLink('MC-T0', 'MC-T1', S1), mkLink('MC-T1', 'MC-T2', S2)] }
const CHAIN_SHA = Bridge.sha(CHAIN)
const clone = (o) => JSON.parse(JSON.stringify(o))

// ---- 합성 입력 ----
const COMMIT = 'a'.repeat(40); const EVID = 'e'.repeat(64)
const mkCompletion = (task, session, over) => ({ project: 'MC', task_id: task, session_id: session, commit: COMMIT, completed_at: iso(NOW - 120000), evidence_sha: EVID, ...(over || {}) })
function mkReceipt(c, over) {
  const link = CHAIN.links.find((l) => l.pred_task_id === c.task_id)
  const r = { schema: 'maia.l2-receipt.v1', verdict: 'PASS', reviewer: 'warren', author: 'claude', independent: true, project: 'MC', predecessor_task_id: c.task_id, commit: c.commit,
    completion_sha: Bridge.completionSha(c), chain_sha: CHAIN_SHA, successor_task_id: link ? link.succ_task_id : 'MC-NONE', issued_at: iso(NOW - 60000), valid_until: iso(NOW + 600000), ...(over || {}) }
  r.receipt_sha = Bridge.receiptSha(r) // 재봉인: 시험하려는 필드만 다르고 해시는 맞다
  return r
}
const initEv = (sid, tools) => ({ type: 'system', subtype: 'init', session_id: sid, tools: tools || [], cwd: '/synthetic' })
const asstEv = (sid, text) => ({ type: 'assistant', session_id: sid, message: { content: [{ type: 'text', text }] } })
const thinkEv = (sid) => ({ type: 'assistant', session_id: sid, message: { content: [{ type: 'thinking', thinking: 'x' }] } })
const happy = (s) => [initEv(s.session_id), asstEv(s.session_id, 'MAIA-ACK ' + s.task_id)]

// 내구성 claim 저장소 시뮬레이션(실제 writeExclusive). 같은 폴더를 쓰는 새 브리지 = 타이머 재시작.
function fileStore(dir) {
  const f = (k) => path.join(dir, k + '.json')
  return { claim: (k, rec) => B.writeExclusive(f(k), rec), read: (k) => { try { return JSON.parse(fs.readFileSync(f(k), 'utf8')) } catch (e) { return undefined } }, put: (k, rec) => B.writeExclusive(f(k), rec) }
}
function rig() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'maia-ab-')); TMP.push(dir)
  const r = { dir, calls: [], aborts: 0, now: NOW, owner: () => ({ ok: true }), verify: () => ({ ok: true, verifier: 'MOCK-warren-l2-verifier' }), commitOk: true, events: happy, receipts: new Map(), chain: CHAIN, chainSha: CHAIN_SHA }
  r.launcher = { start: async (spec) => { r.calls.push(spec); return { events: r.events(spec), abort: () => { r.aborts++ } } } }
  r.bridge = (extra) => Bridge.createBridge({ chain: r.chain, chainSha: r.chainSha, now: () => r.now, ownerGate: () => r.owner(), readReceipt: async (q) => r.receipts.get(q.predecessor_task_id + '|' + q.completion_sha) || null,
    verifyReceipt: async (rc) => r.verify(rc), verifyCommit: async () => r.commitOk, store: fileStore(dir), launcher: r.launcher, ...(extra || {}) })
  r.give = (c, over) => { const rc = mkReceipt(c, over); r.receipts.set(c.task_id + '|' + Bridge.completionSha(c), rc); return rc }
  r.claims = (prefix) => fs.readdirSync(dir).filter((n) => n.startsWith(prefix))
  return r
}
const none = (r, res, status, reason) => { assert.equal(res.status, status); if (reason) assert.equal(res.reason, reason); assert.equal(r.calls.length, 0, 'no launch') }

// ============ 1) 정상: 두 단계 end-to-end (완료 → L2 PASS → 후속 → 진짜 첫 출력) ============
test('end-to-end 2 steps: T0 done → T1 starts; T1 done → T2 starts; chain end idles; replays are blocked', async () => {
  const r = rig(); const b = r.bridge()
  const c0 = mkCompletion('MC-T0', 'owner-session-0'); r.give(c0)
  const s1 = await b.step(c0)
  assert.equal(s1.status, 'started'); assert.equal(s1.task_id, 'MC-T1'); assert.equal(s1.session_id, S1); assert.equal(s1.output_kind, 'ack-exact'); assert.equal(s1.result_recorded, true)
  assert.equal(r.calls.length, 1)
  assert.deepEqual(Object.keys(r.calls[0]).sort(), ['project', 'session_id', 'spec_id', 'spec_sha', 'task_id']) // 프롬프트·명령 없음, ID 와 해시만
  assert.equal(r.calls[0].task_id, 'MC-T1'); assert.equal(r.calls[0].session_id, S1)
  // 2단계: T1 이 "자기 세션 S1" 에서 완료 → 새 L2 영수증 → T2
  const c1 = mkCompletion('MC-T1', S1); r.give(c1)
  const s2 = await b.step(c1)
  assert.equal(s2.status, 'started'); assert.equal(s2.task_id, 'MC-T2'); assert.equal(s2.session_id, S2); assert.equal(s2.predecessor_task_id, 'MC-T1')
  assert.equal(r.calls.length, 2)
  // 체인 끝: 기본 다음 작업으로 넘어가지 않는다
  const c2 = mkCompletion('MC-T2', S2); r.give(c2)
  assert.deepEqual(await b.step(c2), { status: 'idle', reason: 'chain-end' }); assert.equal(r.calls.length, 2)
  // 같은 입력 재생 + 타이머 재시작(새 브리지) = 재시작 없음
  const again = await b.step(c0); assert.equal(again.status, 'already-claimed'); assert.equal(again.outcome, 'started')
  const restarted = r.bridge(); const again2 = await restarted.step(c1); assert.equal(again2.status, 'already-claimed'); assert.equal(again2.outcome, 'started')
  assert.equal(r.calls.length, 2)
  assert.equal(r.aborts, 0)
})

// ============ 2) 영수증 부정 사례: 전부 시작 0 ============
test('receipt missing (default policy = L2 required) → completed-awaiting-review, no launch; unreadable → held', async () => {
  const r = rig(); const c = mkCompletion('MC-T0', 'owner-session-0')
  const miss = await r.bridge().step(c)
  none(r, miss, 'completed-awaiting-review', 'receipt-missing'); assert.equal(miss.completion_observed, true); assert.equal(miss.launched, false); assert.equal(miss.l2_policy, 'require-l2')
  const b = r.bridge({ readReceipt: async () => { throw new Error('io') } })
  none(r, await b.step(c), 'held', 'receipt-unreadable')
})
test('L2 FAIL (even if correctly sealed) and non-PASS verdicts → no launch', async () => {
  for (const [verdict, reason] of [['FAIL', 'l2-fail'], ['PASS-WITH-NOTES', 'receipt-invalid'], ['pass', 'receipt-invalid'], ['', 'receipt-invalid']]) {
    const r = rig(); const c = mkCompletion('MC-T0', 'owner-session-0'); r.give(c, { verdict })
    none(r, await r.bridge().step(c), 'held', reason)
  }
})
test('receipt bound to wrong predecessor / commit / completion digest / chain / successor / project → mismatch, no launch (no default-next fallback)', async () => {
  const cases = { predecessor_task_id: 'MC-T9', commit: 'b'.repeat(40), completion_sha: 'c'.repeat(64), chain_sha: 'd'.repeat(64), successor_task_id: 'MC-T2', project: 'AIV' }
  for (const [field, val] of Object.entries(cases)) {
    const r = rig(); const c = mkCompletion('MC-T0', 'owner-session-0'); r.give(c, { [field]: val })
    const res = await r.bridge().step(c)
    none(r, res, 'held', 'receipt-mismatch'); assert.equal(res.field, field)
  }
})
test('completion differs from the one reviewed (different evidence digest) → receipt not found/mismatch, no launch', async () => {
  const r = rig(); const reviewed = mkCompletion('MC-T0', 'owner-session-0'); r.give(reviewed)
  const swapped = mkCompletion('MC-T0', 'owner-session-0', { evidence_sha: 'f'.repeat(64) })
  none(r, await r.bridge().step(swapped), 'completed-awaiting-review', 'receipt-missing') // 영수증은 원래 완료 해시로만 조회된다
  r.receipts.set('MC-T0|' + Bridge.completionSha(swapped), r.receipts.get('MC-T0|' + Bridge.completionSha(reviewed))) // 강제로 엉뚱한 영수증을 끼워도
  const res = await r.bridge().step(swapped); none(r, res, 'held', 'receipt-mismatch'); assert.equal(res.field, 'completion_sha')
})
test('tampered receipt (field changed without resealing) → receipt-tampered', async () => {
  const r = rig(); const c = mkCompletion('MC-T0', 'owner-session-0'); const rc = r.give(c); rc.issued_at = iso(NOW - 59000)
  none(r, await r.bridge().step(c), 'held', 'receipt-tampered')
  const r2 = rig(); const rc2 = r2.give(c); rc2.verdict = 'PASS'; rc2.author = 'someone-else' // 해시 불일치
  none(r2, await r2.bridge().step(c), 'held', 'receipt-tampered')
})
test('unknown / missing receipt fields → receipt-invalid', async () => {
  const r = rig(); const c = mkCompletion('MC-T0', 'owner-session-0'); const rc = r.give(c); rc.extra = 'x'; rc.receipt_sha = Bridge.receiptSha(rc)
  none(r, await r.bridge().step(c), 'held', 'receipt-invalid')
  const r2 = rig(); const rc2 = r2.give(c); delete rc2.author
  none(r2, await r2.bridge().step(c), 'held', 'receipt-invalid')
})
test('not independent (reviewer/author/flag) → receipt-not-independent', async () => {
  for (const over of [{ reviewer: 'claude' }, { author: 'warren' }, { independent: false }, { independent: 'true' }, { author: '' }]) {
    const r = rig(); const c = mkCompletion('MC-T0', 'owner-session-0'); r.give(c, over)
    none(r, await r.bridge().step(c), 'held', 'receipt-not-independent')
  }
})
test('stale / expired / future / over-long receipts and stale completion → held', async () => {
  const c = mkCompletion('MC-T0', 'owner-session-0')
  const cases = [
    ['receipt-stale', { issued_at: iso(NOW - 180000) }], // 완료(NOW-120s)보다 먼저 발급
    ['receipt-expired', { valid_until: iso(NOW - 1000) }],
    ['receipt-future', { issued_at: iso(NOW + 120000) }],
    ['receipt-invalid', { valid_until: iso(NOW + 2 * 3600e3) }], // 유효 구간 상한 초과
    ['receipt-invalid', { issued_at: '2026-12-14 07:00:00' }],
  ]
  for (const [reason, over] of cases) { const r = rig(); r.give(c, over); none(r, await r.bridge().step(c), 'held', reason) }
  const r = rig(); const old = mkCompletion('MC-T0', 'owner-session-0', { completed_at: iso(NOW - 31 * 60000) }); r.give(old, { issued_at: iso(NOW - 30 * 60000) })
  none(r, await r.bridge().step(old), 'held', 'completion-stale')
  const r2 = rig(); const fut = mkCompletion('MC-T0', 'owner-session-0', { completed_at: iso(NOW + 5 * 60000) }); r2.give(fut)
  none(r2, await r2.bridge().step(fut), 'held', 'completion-future')
})
test('independent verifier says no / throws / lacks verifier id → receipt-unverified', async () => {
  for (const verify of [() => ({ ok: false }), () => { throw new Error('x') }, () => ({ ok: true }), () => true, () => null]) {
    const r = rig(); const c = mkCompletion('MC-T0', 'owner-session-0'); r.give(c); r.verify = verify
    none(r, await r.bridge().step(c), 'held', 'receipt-unverified')
  }
})
test('commit not verified (false / throws / truthy-non-true) → held', async () => {
  const c = mkCompletion('MC-T0', 'owner-session-0')
  const r = rig(); r.give(c); r.commitOk = false; none(r, await r.bridge().step(c), 'held', 'commit-unverified')
  const r2 = rig(); r2.give(c); none(r2, await r2.bridge({ verifyCommit: async () => { throw new Error('x') } }).step(c), 'held', 'commit-unverified')
  const r3 = rig(); r3.give(c); none(r3, await r3.bridge({ verifyCommit: async () => 'yes' }).step(c), 'held', 'commit-unverified')
})
test('completion shape / scope / chain membership / session binding', async () => {
  const r = rig()
  none(r, await r.bridge().step(null), 'held', 'completion-invalid')
  none(r, await r.bridge().step({ ...mkCompletion('MC-T0', 'owner-session-0'), extra: 1 }), 'held', 'completion-invalid')
  none(r, await r.bridge().step(mkCompletion('MC-T0', 'owner-session-0', { commit: 'zz' })), 'held', 'completion-invalid')
  none(r, await r.bridge().step(mkCompletion('MC-T0', 'owner-session-0', { project: 'AIV' })), 'held', 'completion-scope')
  none(r, await r.bridge().step(mkCompletion('MC-T9', 'owner-session-0')), 'held', 'completion-not-in-chain')
  const c1 = mkCompletion('MC-T1', OTHER); r.give(c1) // T1 의 완료가 T1 에 고정된 세션 S1 이 아닌 곳에서 왔다
  none(r, await r.bridge().step(c1), 'held', 'completion-session-mismatch')
})

// ============ 3) 대표님 직접 활동 ============
test('owner active/unknown → held with NO claim consumed; once owner clears the same completion proceeds', async () => {
  const r = rig(); const c = mkCompletion('MC-T0', 'owner-session-0'); r.give(c)
  for (const own of [() => ({ ok: false, reason: 'owner-in-progress' }), () => { throw new Error('x') }, () => ({}), () => ({ ok: 'true' }), () => null]) {
    r.owner = own; const res = await r.bridge().step(c)
    none(r, res, 'held', 'owner-active'); assert.ok(res.owner_reason)
  }
  assert.deepEqual(fs.readdirSync(r.dir), []) // claim 흔적 없음
  r.owner = () => ({ ok: true }); assert.equal((await r.bridge().step(c)).status, 'started'); assert.equal(r.calls.length, 1)
})
test('owner becomes active between claim and start → stopped, no launch, claim kept so no replay later', async () => {
  const r = rig(); const c = mkCompletion('MC-T0', 'owner-session-0'); r.give(c)
  let n = 0; r.owner = () => (++n === 1 ? { ok: true } : { ok: false, reason: 'owner-in-progress' })
  const res = await r.bridge().step(c); assert.equal(res.status, 'stopped'); assert.equal(res.reason, 'owner-active'); assert.equal(r.calls.length, 0)
  r.owner = () => ({ ok: true }) // 대표님이 닫은 뒤에도 같은 완료는 되살리지 않는다
  const later = await r.bridge().step(c); assert.equal(later.status, 'already-claimed'); assert.equal(later.outcome, 'stopped-before-start'); assert.equal(r.calls.length, 0)
})

// ============ 4) false start 0: init 과 진짜 첫 출력의 구분 ============
const FAILS = {
  'init-only': [(s) => [initEv(s.session_id)], 'start-no-output'],
  'init-then-result': [(s) => [initEv(s.session_id), { type: 'result', subtype: 'success', session_id: s.session_id }], 'start-no-output'],
  'no-events': [() => [], 'start-missing'],
  'not-iterable': [() => null, 'start-missing'],
  'output-before-init': [(s) => [asstEv(s.session_id, 'MAIA-ACK ' + s.task_id), initEv(s.session_id)], 'start-output-before-init'],
  'init-foreign-session': [() => [initEv(OTHER)], 'start-session-mismatch'],
  'event-before-init-foreign': [(s) => [asstEv(OTHER, 'MAIA-ACK ' + s.task_id), initEv(s.session_id)], 'start-session-mismatch'],
  'tools-mismatch': [(s) => [initEv(s.session_id, ['Bash']), asstEv(s.session_id, 'MAIA-ACK ' + s.task_id)], 'start-tools-mismatch'],
  'wrong-task-ack': [(s) => [initEv(s.session_id), asstEv(s.session_id, 'MAIA-ACK MC-OTHER')], 'start-output-mismatch'],
  'task-id-mention-only': [(s) => [initEv(s.session_id), asstEv(s.session_id, 'working on ' + s.task_id)], 'start-output-mismatch'],
  'ack-plus-extra': [(s) => [initEv(s.session_id), asstEv(s.session_id, 'MAIA-ACK ' + s.task_id + ' extra')], 'start-output-mismatch'],
  'output-foreign-session-after-init': [(s) => [initEv(s.session_id), asstEv(OTHER, 'MAIA-ACK ' + s.task_id)], 'start-foreign-session'],
  'output-without-session-id': [(s) => [initEv(s.session_id), { type: 'assistant', message: { content: [{ type: 'text', text: 'MAIA-ACK ' + s.task_id }] } }], 'start-session-mismatch'],
  'textless-then-end': [(s) => [initEv(s.session_id), thinkEv(s.session_id)], 'start-no-output'],
  'event-flood': [(s) => [initEv(s.session_id), ...Array.from({ length: 300 }, () => thinkEv(s.session_id))], 'start-no-output'],
}
for (const [name, [events, reason]] of Object.entries(FAILS)) {
  test(`no false start: ${name} → start-failed(${reason}), aborted, claim kept, no replay after restart`, async () => {
    const r = rig(); const c = mkCompletion('MC-T0', 'owner-session-0'); r.give(c); r.events = events
    const res = await r.bridge().step(c)
    assert.equal(res.status, 'start-failed'); assert.equal(res.reason, reason); assert.equal(res.recovery, 'do-not-resend')
    assert.equal(r.calls.length, 1); assert.equal(r.aborts, 1)
    r.events = happy // 이후 launcher 가 정상이 되어도(재시작·재시도) 같은 완료로 다시 보내지 않는다
    const again = await r.bridge().step(c); assert.equal(again.status, 'already-claimed'); assert.equal(again.outcome, 'failed'); assert.equal(r.calls.length, 1)
  })
}
test('launcher.start throws → start-failed(launch-error), no replay', async () => {
  const r = rig(); const c = mkCompletion('MC-T0', 'owner-session-0'); r.give(c)
  const b = r.bridge({ launcher: { start: async () => { r.calls.push({}); throw new Error('boom') } } })
  const res = await b.step(c); assert.equal(res.status, 'start-failed'); assert.equal(res.reason, 'launch-error')
  assert.equal((await r.bridge().step(c)).status, 'already-claimed'); assert.equal(r.calls.length, 1)
})
test('async event stream works; only the genuine first output counts and the stream is not drained further', async () => {
  const r = rig(); const c = mkCompletion('MC-T0', 'owner-session-0'); r.give(c); let after = 0
  r.events = (s) => (async function* () { yield initEv(s.session_id); yield thinkEv(s.session_id); yield asstEv(s.session_id, 'MAIA-ACK ' + s.task_id); after++; yield asstEv(OTHER, 'late foreign') })()
  const res = await r.bridge().step(c); assert.equal(res.status, 'started'); assert.equal(after, 0)
})

// ============ 5) 재생·동시성·후속 단일성 ============
test('concurrent duplicate step() calls start the successor exactly once', async () => {
  const r = rig(); const b = r.bridge(); const c = mkCompletion('MC-T0', 'owner-session-0'); r.give(c)
  const res = await Promise.all([b.step(c), b.step(c), r.bridge().step(c)])
  assert.deepEqual(res.map((x) => x.status).sort(), ['already-claimed', 'already-claimed', 'started']); assert.equal(r.calls.length, 1)
})
test('a different completion of the same predecessor cannot start the same successor twice', async () => {
  const r = rig(); const b = r.bridge(); const c = mkCompletion('MC-T0', 'owner-session-0'); r.give(c); assert.equal((await b.step(c)).status, 'started')
  const c2 = mkCompletion('MC-T0', 'owner-session-0', { completed_at: iso(NOW - 90000) }); r.give(c2, { issued_at: iso(NOW - 30000) })
  const res = await r.bridge().step(c2); assert.equal(res.status, 'held'); assert.equal(res.reason, 'successor-already-claimed'); assert.equal(r.calls.length, 1)
})
test('claim storage errors fail closed', async () => {
  const r = rig(); const c = mkCompletion('MC-T0', 'owner-session-0'); r.give(c)
  const st = { claim: () => { throw new Error('disk') }, read: () => undefined, put: () => true }
  none(r, await r.bridge({ store: st }).step(c), 'held', 'claim-error')
  const st2 = { claim: (() => { let n = 0; return () => (++n === 1 ? true : (() => { throw new Error('disk') })()) })(), read: () => undefined, put: () => true }
  none(r, await r.bridge({ store: st2 }).step(c), 'held', 'claim-error')
})
test('result write failure after a genuine start still reports started (claim already blocks replay)', async () => {
  const r = rig(); const c = mkCompletion('MC-T0', 'owner-session-0'); r.give(c)
  const base = fileStore(r.dir); const st = { ...base, put: () => { throw new Error('disk') } }
  const res = await r.bridge({ store: st }).step(c); assert.equal(res.status, 'started'); assert.equal(res.result_recorded, false)
  const again = await r.bridge().step(c); assert.equal(again.status, 'already-claimed'); assert.equal(again.outcome, 'unconfirmed'); assert.equal(r.calls.length, 1)
})

// ============ 6) 고정 체인(pin) ============
test('chain pin: sha mismatch, ambiguous successor, non-linear, bad spec, scope, extra fields are rejected at construction', () => {
  const r = rig(); const mk = (chain, chainSha) => () => r.bridge({ chain, chainSha })
  const renamed = clone(CHAIN); renamed.chain_id = 'MC-CHAIN-OTHER'
  assert.throws(mk(renamed, CHAIN_SHA), /bridge-config:chain-sha-mismatch/)
  assert.throws(mk(CHAIN, 'z'.repeat(64)), /bridge-config:chain-sha-mismatch/)
  const amb = clone(CHAIN); amb.links.push(mkLink('MC-T0', 'MC-T3', S3))
  assert.throws(mk(amb, Bridge.sha(amb)), /bridge-config:chain-ambiguous-successor/)
  const amb2 = clone(CHAIN); amb2.links.push(mkLink('MC-T5', 'MC-T1', S3))
  assert.throws(mk(amb2, Bridge.sha(amb2)), /bridge-config:chain-ambiguous-successor/)
  const cyc = clone(CHAIN); cyc.links = [mkLink('MC-T0', 'MC-T1', S1), mkLink('MC-T1', 'MC-T0', S2)]
  assert.throws(mk(cyc, Bridge.sha(cyc)), /bridge-config:chain-not-linear/)
  const fork = clone(CHAIN); fork.links = [mkLink('MC-T0', 'MC-T1', S1), mkLink('MC-T8', 'MC-T9', S3)]
  assert.throws(mk(fork, Bridge.sha(fork)), /bridge-config:chain-not-linear/)
  const badSha = clone(CHAIN); badSha.links[0].succ_spec_sha = 'e'.repeat(64)
  assert.throws(mk(badSha, Bridge.sha(badSha)), /bridge-config:chain-spec/)
  const badSpec = clone(CHAIN); badSpec.links[0].succ_spec_id = 'constructor'
  assert.throws(mk(badSpec, Bridge.sha(badSpec)), /bridge-config:chain-spec/)
  const other = clone(CHAIN); other.project = 'AIV'
  assert.throws(mk(other, Bridge.sha(other)), /bridge-config:chain-scope/)
  const extra = clone(CHAIN); extra.links[0].prompt = 'do anything'
  assert.throws(mk(extra, Bridge.sha(extra)), /bridge-config:chain-invalid/)
  const sess = clone(CHAIN); sess.links[0].succ_session_id = 'not-a-uuid'
  assert.throws(mk(sess, Bridge.sha(sess)), /bridge-config:chain-invalid/)
  const empty = clone(CHAIN); empty.links = []
  assert.throws(mk(empty, Bridge.sha(empty)), /bridge-config:chain-invalid/)
})
test('missing dependencies fail at construction (fail closed)', () => {
  const r = rig()
  for (const k of ['readReceipt', 'verifyReceipt', 'verifyCommit', 'ownerGate', 'now']) assert.throws(() => r.bridge({ [k]: undefined }), new RegExp('bridge-config:dep-' + k))
  assert.throws(() => r.bridge({ store: undefined }), /bridge-config:store/); assert.throws(() => r.bridge({ launcher: {} }), /bridge-config:launcher/)
})
test('chain is copied and frozen at construction: later edits to the caller object change nothing', async () => {
  const r = rig(); const mine = clone(CHAIN); r.chain = mine; const b = r.bridge()
  mine.links[0].succ_task_id = 'MC-EVIL'; mine.links[0].succ_session_id = OTHER
  const c = mkCompletion('MC-T0', 'owner-session-0'); r.give(c)
  const res = await b.step(c); assert.equal(res.status, 'started'); assert.equal(res.task_id, 'MC-T1'); assert.equal(r.calls[0].session_id, S1)
})
test('unusable clock fails closed', async () => {
  const r = rig(); const c = mkCompletion('MC-T0', 'owner-session-0'); r.give(c)
  none(r, await r.bridge({ now: () => NaN }).step(c), 'held', 'clock-invalid'); none(r, await r.bridge({ now: () => { throw new Error('x') } }).step(c), 'held', 'clock-invalid')
})

// ============ 6b) MC-BRIDGE-POLICY-1648: 관측된 완료 ↔ 다음 발진 정책(L2 필수 / 명시된 OFFLINE 생략) ============
const OFF = 'offline-low-risk-no-change'
const mkPLink = (p, s, sess, policy) => ({ ...mkLink(p, s, sess), ...(policy ? { pred_l2_policy: policy } : {}) })
// P0 → P1: 이 선행 작업(P0)만 OFFLINE 생략이 명시됨. P1 → P2: 정책 필드 없음(기본 = L2 필수).
const PCHAIN = { schema: 'maia.approved-chain.v1', project: 'MC', chain_id: 'MC-CHAIN-POL-1', links: [mkPLink('MC-P0', 'MC-P1', S1, OFF), mkPLink('MC-P1', 'MC-P2', S2)] }
function mkReceiptFor(chain, c, over) {
  const link = chain.links.find((l) => l.pred_task_id === c.task_id)
  const r = { schema: 'maia.l2-receipt.v1', verdict: 'PASS', reviewer: 'warren', author: 'claude', independent: true, project: 'MC', predecessor_task_id: c.task_id, commit: c.commit,
    completion_sha: Bridge.completionSha(c), chain_sha: Bridge.sha(chain), successor_task_id: link ? link.succ_task_id : 'MC-NONE', issued_at: iso(NOW - 60000), valid_until: iso(NOW + 600000), ...(over || {}) }
  r.receipt_sha = Bridge.receiptSha(r)
  return r
}
function mkAtt(chain, c, over) { // MOCK 독립 OFFLINE 검증서(정확히 이 완료에 결속)
  const link = chain.links.find((l) => l.pred_task_id === c.task_id)
  return { verdict: 'PASS', verifier: 'MOCK-offline-completion-verifier', independent: true, mode: OFF, risk: 'low', no_change: true, artifacts_ok: true, project: 'MC', task_id: c.task_id,
    session_id: c.session_id, commit: c.commit, evidence_sha: c.evidence_sha, completion_sha: Bridge.completionSha(c), chain_sha: Bridge.sha(chain), successor_task_id: link ? link.succ_task_id : 'MC-NONE',
    issued_at: iso(NOW - 60000), valid_until: iso(NOW + 600000), ...(over || {}) }
}
function prig(chain) {
  const r = rig(); r.chain = chain; r.chainSha = Bridge.sha(chain)
  r.vetoed = false; r.attCalls = []; r.readCalls = 0; r.verifyCalls = 0
  r.attest = (c) => mkAtt(chain, c)
  r.verify = () => { r.verifyCalls++; return { ok: true, verifier: 'MOCK-warren-l2-verifier' } }
  const base = r.bridge
  r.bridge = (extra) => base({ verifyCompletion: async (c) => { r.attCalls.push(c.task_id); return r.attest(c) }, isVetoed: async () => r.vetoed,
    readReceipt: async (q) => { r.readCalls++; return r.receipts.get(q.predecessor_task_id + '|' + q.completion_sha) || null }, ...(extra || {}) })
  r.give = (c, over) => { const rc = mkReceiptFor(chain, c, over); r.receipts.set(c.task_id + '|' + Bridge.completionSha(c), rc); return rc }
  return r
}
// 정지(held): 시작 0·claim 소모 0(저장소 비어 있음).
const heldClean = async (r, c, reason, field, label) => {
  const res = await r.bridge().step(c)
  assert.equal(res.status, 'held', label); assert.equal(res.reason, reason, label); if (field) assert.equal(res.field, field, label)
  assert.equal(r.calls.length, 0, label); assert.deepEqual(fs.readdirSync(r.dir), [], label)
  return res
}

test('POLICY-1648 two tasks, distinct policy: P0 (explicit OFFLINE) skips L2 with no fake receipt; P1 (default) only completes-awaiting-review until a real L2 PASS', async () => {
  const r = prig(PCHAIN); const b = r.bridge()
  const c0 = mkCompletion('MC-P0', 'owner-session-0')
  const s1 = await b.step(c0) // 영수증을 주지 않았다
  assert.equal(s1.status, 'started'); assert.equal(s1.task_id, 'MC-P1'); assert.equal(s1.l2, 'skipped-offline-policy'); assert.equal(s1.l2_policy, OFF)
  assert.equal(r.receipts.size, 0); assert.equal(r.verifyCalls, 0) // 가짜 PASS 를 만들지도, 영수증 검증기를 돌리지도 않았다
  assert.equal(r.readCalls, 1) // 단, 기존 영수증(FAIL 등) 부재는 실제로 조회했다
  assert.deepEqual(r.attCalls, ['MC-P0'])
  const claimName = r.claims('link-').find((n) => !n.endsWith('.result.json'))
  const rec = JSON.parse(fs.readFileSync(path.join(r.dir, claimName), 'utf8'))
  assert.equal(rec.l2, 'skipped-offline-policy'); assert.equal(rec.l2_policy, OFF); assert.equal(rec.receipt_sha, null); assert.ok(/^[0-9a-f]{64}$/.test(rec.attestation_sha))
  // P1 은 자기 세션 S1 에서 완료. 같은 브리지·같은 verifyCompletion 이 얼마든지 "통과"를 줄 수 있지만 P1 의 정책은 기본값이다.
  const c1 = mkCompletion('MC-P1', S1)
  const wait = await b.step(c1)
  assert.equal(wait.status, 'completed-awaiting-review'); assert.equal(wait.reason, 'receipt-missing'); assert.equal(wait.launched, false); assert.equal(wait.completion_observed, true); assert.equal(wait.l2_policy, 'require-l2')
  assert.equal(r.calls.length, 1); assert.deepEqual(r.attCalls, ['MC-P0']) // P1 에는 검증서를 아예 묻지 않았다
  assert.equal(r.receipts.size, 0); assert.equal(r.verifyCalls, 0)
  assert.equal(r.claims('link-').filter((n) => !n.endsWith('.result.json')).length, 1) // 대기는 claim 을 소모하지 않는다
  // 진짜 워렌 L2 PASS 가 도착하면 그때 진행
  r.give(c1); const s2 = await b.step(c1)
  assert.equal(s2.status, 'started'); assert.equal(s2.task_id, 'MC-P2'); assert.equal(s2.l2, 'receipt-pass'); assert.equal(s2.l2_policy, 'require-l2'); assert.equal(r.verifyCalls, 1); assert.equal(r.calls.length, 2)
})

test('POLICY-1648 default / missing / explicit require-l2 never skip even if an attestation would pass; policy is pinned by the chain sha', async () => {
  const noPol = clone(PCHAIN); delete noPol.links[0].pred_l2_policy
  const explicit = clone(PCHAIN); explicit.links[0].pred_l2_policy = 'require-l2'
  assert.notEqual(Bridge.sha(PCHAIN), Bridge.sha(noPol)); assert.notEqual(Bridge.sha(noPol), Bridge.sha(explicit))
  for (const chain of [noPol, explicit]) {
    const r = prig(chain); const c0 = mkCompletion('MC-P0', 'owner-session-0')
    const res = await r.bridge().step(c0)
    assert.equal(res.status, 'completed-awaiting-review'); assert.equal(res.l2_policy, 'require-l2'); assert.equal(r.calls.length, 0); assert.deepEqual(r.attCalls, []); assert.deepEqual(fs.readdirSync(r.dir), [])
  }
  // 정책을 바꾼 체인(sha 가 다름)에는 이전 체인에 결속된 영수증이 통하지 않는다.
  const r = prig(PCHAIN); const c0 = mkCompletion('MC-P0', 'owner-session-0')
  r.receipts.set('MC-P0|' + Bridge.completionSha(c0), mkReceiptFor(noPol, c0))
  await heldClean(r, c0, 'receipt-mismatch', 'chain_sha'); assert.deepEqual(r.attCalls, [])
})

test('POLICY-1648 construction: unknown policy values and missing skip dependencies fail closed', () => {
  const r = prig(PCHAIN)
  for (const v of ['skip', 'OFFLINE', 'offline', '', null, 1, true, { mode: OFF }]) {
    const c = clone(PCHAIN); c.links[0].pred_l2_policy = v
    assert.throws(() => r.bridge({ chain: c, chainSha: Bridge.sha(c) }), /bridge-config:chain-policy/, 'policy=' + JSON.stringify(v))
  }
  assert.throws(() => r.bridge({ verifyCompletion: undefined }), /bridge-config:dep-verifyCompletion/)
  assert.throws(() => r.bridge({ isVetoed: undefined }), /bridge-config:dep-isVetoed/)
  const noPol = clone(PCHAIN); delete noPol.links[0].pred_l2_policy // 생략 링크가 없으면 두 의존성은 필요 없다(기존 체인 호환)
  assert.doesNotThrow(() => r.bridge({ chain: noPol, chainSha: Bridge.sha(noPol), verifyCompletion: undefined, isVetoed: undefined }))
})

test('POLICY-1648 skip is refused for every bad attestation (verified FAIL / unsafe shape / not independent / wrong mode / artifacts / old / expired / future)', async () => {
  const c0 = mkCompletion('MC-P0', 'owner-session-0')
  const CASES = [
    ['attestation-fail', { verdict: 'FAIL' }], ['attestation-invalid', { verdict: 'pass' }], ['attestation-invalid', { verdict: '' }],
    ['attestation-not-independent', { independent: false }], ['attestation-not-independent', { independent: 'true' }], ['attestation-not-independent', { verifier: '' }],
    ['attestation-policy', { mode: 'offline-high-risk' }], ['attestation-policy', { risk: 'high' }], ['attestation-policy', { no_change: false }], ['attestation-policy', { no_change: 'true' }],
    ['attestation-artifacts', { artifacts_ok: false }], ['attestation-artifacts', { artifacts_ok: 'yes' }],
    ['attestation-stale', { issued_at: iso(NOW - 180000) }], // 완료보다 먼저 발급된 오래된 기록
    ['attestation-expired', { valid_until: iso(NOW - 1000) }],
    ['attestation-future', { issued_at: iso(NOW + 120000), valid_until: iso(NOW + 300000) }],
    ['attestation-invalid', { valid_until: iso(NOW + 2 * 3600e3) }], ['attestation-invalid', { issued_at: '2026-12-14 07:00:00' }],
  ]
  for (const [reason, over] of CASES) { const r = prig(PCHAIN); r.attest = (c) => mkAtt(PCHAIN, c, over); await heldClean(r, c0, reason, null, reason + ' ' + JSON.stringify(over)); assert.equal(r.verifyCalls, 0) }
  // 정확한 결속: 하나라도 다른 완료/체인/후속의 검증서면 거부
  const WRONG = { project: 'AIV', task_id: 'MC-P9', session_id: OTHER, commit: 'b'.repeat(40), evidence_sha: 'f'.repeat(64), completion_sha: 'c'.repeat(64), chain_sha: 'd'.repeat(64), successor_task_id: 'MC-P2' }
  for (const [field, val] of Object.entries(WRONG)) { const r = prig(PCHAIN); r.attest = (c) => mkAtt(PCHAIN, c, { [field]: val }); await heldClean(r, c0, 'attestation-mismatch', field, field) }
  // 미지의 필드·누락 필드
  const r1 = prig(PCHAIN); r1.attest = (c) => ({ ...mkAtt(PCHAIN, c), extra: 'x' }); await heldClean(r1, c0, 'attestation-invalid')
  const r2 = prig(PCHAIN); r2.attest = (c) => { const a = mkAtt(PCHAIN, c); delete a.artifacts_ok; return a }; await heldClean(r2, c0, 'attestation-invalid')
  // 검증서를 못 얻음(예외·null·객체 아님)
  for (const att of [() => { throw new Error('x') }, () => null, () => undefined, () => true, () => 'PASS', () => []]) { const r = prig(PCHAIN); r.attest = att; await heldClean(r, c0, 'completion-unverified') }
})

test('POLICY-1648 veto blocks both policies; unknown veto state blocks too', async () => {
  const c0 = mkCompletion('MC-P0', 'owner-session-0')
  const r = prig(PCHAIN); r.vetoed = true
  await heldClean(r, c0, 'vetoed'); assert.deepEqual(r.attCalls, []); assert.equal(r.readCalls, 0)
  for (const veto of [() => { throw new Error('x') }, () => undefined, () => null, () => 'false', () => 0]) { const q = prig(PCHAIN); await heldClean({ ...q, bridge: (e) => q.bridge({ isVetoed: async () => veto(), ...(e || {}) }) }, c0, 'veto-unknown') }
  // L2 경로(P1)에서도: 유효한 PASS 영수증이 있어도 거부권이 우선
  const q = prig(PCHAIN); q.vetoed = true; const c1 = mkCompletion('MC-P1', S1); q.give(c1)
  await heldClean(q, c1, 'vetoed'); assert.equal(q.verifyCalls, 0)
})

test('POLICY-1648 an existing receipt is never a basis to skip: FAIL / older / expired / mismatched / tampered / unreadable / unverified block even with a passing attestation', async () => {
  const c0 = mkCompletion('MC-P0', 'owner-session-0')
  const CASES = [
    ['l2-fail', { verdict: 'FAIL' }], ['receipt-stale', { issued_at: iso(NOW - 180000) }], ['receipt-expired', { valid_until: iso(NOW - 1000) }], ['receipt-future', { issued_at: iso(NOW + 120000) }],
    ['receipt-mismatch', { commit: 'b'.repeat(40) }], ['receipt-not-independent', { reviewer: 'claude' }], ['receipt-invalid', { verdict: 'PASS-WITH-NOTES' }],
  ]
  for (const [reason, over] of CASES) { const r = prig(PCHAIN); r.give(c0, over); await heldClean(r, c0, reason, null, reason); assert.deepEqual(r.attCalls, [], reason) }
  const t = prig(PCHAIN); const rc = t.give(c0); rc.issued_at = iso(NOW - 59000) // 봉인 후 변경
  await heldClean(t, c0, 'receipt-tampered'); assert.deepEqual(t.attCalls, [])
  const u = prig(PCHAIN); await heldClean({ ...u, bridge: (e) => u.bridge({ readReceipt: async () => { throw new Error('io') }, ...(e || {}) }) }, c0, 'receipt-unreadable'); assert.deepEqual(u.attCalls, [])
  const v = prig(PCHAIN); v.give(c0); v.verify = () => ({ ok: false }); await heldClean(v, c0, 'receipt-unverified'); assert.deepEqual(v.attCalls, [])
  // 유효한 PASS 영수증이 있으면 정책과 무관하게 그 영수증으로 진행한다(생략 아님).
  const w = prig(PCHAIN); w.give(c0); const ok = await w.bridge().step(c0)
  assert.equal(ok.status, 'started'); assert.equal(ok.l2, 'receipt-pass'); assert.equal(w.verifyCalls, 1); assert.deepEqual(w.attCalls, [])
})

test('POLICY-1648 observation gates run before policy: unverified commit / stale / unsafe / wrong-session completions never reach a skip', async () => {
  const c0 = mkCompletion('MC-P0', 'owner-session-0')
  const a = prig(PCHAIN); a.commitOk = false; await heldClean(a, c0, 'commit-unverified'); assert.deepEqual(a.attCalls, [])
  const b = prig(PCHAIN); await heldClean(b, mkCompletion('MC-P0', 'owner-session-0', { completed_at: iso(NOW - 31 * 60000) }), 'completion-stale'); assert.deepEqual(b.attCalls, [])
  const c = prig(PCHAIN); await heldClean(c, { ...c0, extra: 1 }, 'completion-invalid'); await heldClean(c, mkCompletion('MC-P0', 'owner-session-0', { commit: 'zz' }), 'completion-invalid'); assert.deepEqual(c.attCalls, [])
  const d = prig(PCHAIN); await heldClean(d, mkCompletion('MC-P1', OTHER), 'completion-session-mismatch'); assert.deepEqual(d.attCalls, [])
  const e = prig(PCHAIN); await heldClean(e, mkCompletion('MC-P0', 'owner-session-0', { completed_at: iso(NOW + 5 * 60000) }), 'completion-future'); assert.deepEqual(e.attCalls, [])
})

test('POLICY-1648 skip path keeps the owner gate, the durable claim and the single-successor guarantee', async () => {
  const c0 = mkCompletion('MC-P0', 'owner-session-0')
  const r = prig(PCHAIN); r.owner = () => ({ ok: false, reason: 'owner-in-progress' })
  await heldClean(r, c0, 'owner-active') // claim 소모 없음
  r.owner = () => ({ ok: true }); assert.equal((await r.bridge().step(c0)).status, 'started'); assert.equal(r.calls.length, 1)
  const again = await r.bridge().step(c0); assert.equal(again.status, 'already-claimed'); assert.equal(again.outcome, 'started'); assert.equal(r.calls.length, 1) // 재시작·재생 금지
  const older = mkCompletion('MC-P0', 'owner-session-0', { completed_at: iso(NOW - 90000) }) // 같은 선행 작업의 다른(오래된) 완료 기록
  const res = await r.bridge().step(older); assert.equal(res.status, 'held'); assert.equal(res.reason, 'successor-already-claimed'); assert.equal(r.calls.length, 1)
})

test('POLICY-1648 real completion/wake adapter is documented as still absent', () => {
  const list = Bridge.UNIMPLEMENTED_PRODUCTION_ADAPTERS
  assert.ok(list.some((x) => /completion\/wake adapter/.test(x)), 'completion/wake adapter listed')
  assert.ok(list.some((x) => /^verifyCompletion/.test(x)) && list.some((x) => /^isVetoed/.test(x)))
  assert.ok(Object.isFrozen(list))
})

// ============ 7) 경계: 프로세스·네트워크·파일·환경 없음, 재사용 API 는 순수한 것만 ============
test('bridge source has no process creation, network, fs, env, wall-clock; reuses only pure APIs', () => {
  const src = fs.readFileSync(path.join(__dirname, 'approved-bridge.cjs'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '')
  const reqs = [...src.matchAll(/require\(\s*['"]([^'"]+)['"]\s*\)/g)].map((m) => m[1]).sort()
  assert.deepEqual(reqs, ['./autopilot.cjs', './handoff-bus.cjs', 'crypto'])
  assert.doesNotMatch(src, /child_process|\b(spawn|spawnSync|exec|execSync|execFile|execFileSync|fork)\s*\(|\bfetch\s*\(|process\.env|process\.argv|Date\.now|new Date\(\s*\)|\bsetTimeout\b|\bsetInterval\b|require\.main/)
  assert.doesNotMatch(src, /\bfs\./)
  const used = (re) => [...new Set([...src.matchAll(re)].map((m) => m[1]))].sort()
  assert.deepEqual(used(/\bA\.([A-Za-z_]+)/g), ['CATALOG', 'judgeOutput', 'specSha'])
  assert.deepEqual(used(/\bB\.([A-Za-z_]+)/g), ['RE', 'utcNow'])
})
test('adapter contract exposes what is NOT implemented for production', () => {
  assert.ok(Array.isArray(Bridge.UNIMPLEMENTED_PRODUCTION_ADAPTERS) && Bridge.UNIMPLEMENTED_PRODUCTION_ADAPTERS.length >= 8)
  assert.ok(Object.isFrozen(Bridge.UNIMPLEMENTED_PRODUCTION_ADAPTERS))
})
