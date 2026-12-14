// node --test scripts/maia-handoff/local-chain.test.cjs — 오프라인 합성 시험(MC-INTEGRATE-1703).
//
// ┌─ 이 파일에서 "가짜(MOCK/fixture)"인 것 ────────────────────────────────────────────────────────────────────────┐
// │ MOCK  실행기(launcher): 미리 쓴 이벤트·종료 promise 를 돌려줌(실제 CLI·프로세스 없음). child 어댑터는 EventEmitter+Readable │
// │ MOCK  읽기 포트: readHead/verifyCommit/ownerGate/isVetoed/verifyCompletion(합성 검증서)/readReceipt/verifyReceipt        │
// │ MOCK  시계·타이머: 수동 타이머(advance 로만 만료) — 실제 시간 흐름 없음                                                  │
// │ REAL  local-chain.cjs 전부 + completion-watch.cjs(검증된 관측기) + approved-bridge.cjs(정책) + autopilot 카탈로그        │
// │ REAL  store = handoff-bus.writeExclusive 로 만든 임시 폴더 파일(내구성 독점 claim)                                       │
// └───────────────────────────────────────────────────────────────────────────────────────────────────────────────────────┘
// 이 시험은 "계약과 fail-safe(관측·발진 허가 분리, 2단계 정상 흐름, 멈춤 조건)"를 증명한다.
// 실제 통합(실제 child 스트림·git HEAD·독립 검증기·거부권 원천·대표님 활동 게이트·실제 저장소·실제 타이머)은 local-chain.cjs 의 REAL_INTEGRATION_NEEDS 에 있으며 여기서 증명하지 않는다.
'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs'); const os = require('os'); const path = require('path')
const { EventEmitter } = require('events'); const { Readable } = require('stream')

// 시험 중 프로세스 생성이 한 번이라도 일어나면 즉시 터지게 한다(재사용 모듈보다 먼저 패치).
const cp = require('child_process')
const CP_ORIG = {}
for (const k of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork']) { CP_ORIG[k] = cp[k]; cp[k] = () => { throw new Error('process-creation-forbidden-in-offline-test:' + k) } }
const LC = require('./local-chain.cjs')
const Bridge = require('./approved-bridge.cjs')
const W = require('./completion-watch.cjs')
const A = require('./autopilot.cjs')
const B = require('./handoff-bus.cjs')

const TMP = []
test.after(() => { for (const k of Object.keys(CP_ORIG)) cp[k] = CP_ORIG[k]; for (const d of TMP) fs.rmSync(d, { recursive: true, force: true }) })

const NOW = Date.parse('2026-12-14T09:00:00Z')
const iso = (ms) => new Date(ms).toISOString().slice(0, 19) + 'Z'
const S1 = '11111111-1111-4111-8111-111111111111'; const S2 = '22222222-2222-4222-8222-222222222222'; const S3 = '33333333-3333-4333-8333-333333333333'; const OTHER = '99999999-9999-4999-8999-999999999999'
const SPEC = 'mc-noop-ack-v1'; const SCOPE = '/home/x/mc-scope'; const COMMIT = 'a'.repeat(40); const MOVED = 'b'.repeat(40)
const OFF = 'offline-low-risk-no-change'; const REQ = 'require-l2'
const SID = { 'MC-L1': S1, 'MC-L2': S2, 'MC-L3': S3 }
const ACK = (t) => 'MAIA-ACK ' + t
const clone = (o) => JSON.parse(JSON.stringify(o))

const mkLink = (p, s, sess, pol) => ({ pred_task_id: p, succ_task_id: s, succ_session_id: sess, succ_spec_id: SPEC, succ_spec_sha: A.specSha(SPEC), ...(pol === null ? {} : { pred_l2_policy: pol || OFF }) })
const chainOf = (links, id) => ({ schema: 'maia.approved-chain.v1', project: 'MC', chain_id: id || 'MC-LCHAIN-T', links })
const chain2 = (pol) => chainOf([mkLink('MC-L1', 'MC-L2', S2, pol)], 'MC-LCHAIN-2')
const chain3 = (pol) => chainOf([mkLink('MC-L1', 'MC-L2', S2, pol), mkLink('MC-L2', 'MC-L3', S3, pol)], 'MC-LCHAIN-3')
const mkPin = (chain, over) => ({ schema: LC.PIN_SCHEMA, project: 'MC', chain_id: chain.chain_id, chain_sha: Bridge.sha(chain), commit: COMMIT, scope: SCOPE,
  start: { task_id: 'MC-L1', session_id: S1, spec_id: SPEC, spec_sha: A.specSha(SPEC) }, ...(over || {}) })

// ---- 합성 스트림 ----
const initEv = (sid) => ({ type: 'system', subtype: 'init', session_id: sid, cwd: SCOPE, tools: [] })
const asstEv = (sid, text) => ({ type: 'assistant', session_id: sid, message: { content: [{ type: 'text', text }] } })
const resEv = (sid, o) => ({ type: 'result', subtype: 'success', is_error: false, session_id: sid, ...(o || {}) })
const userEv = (sid, text) => ({ type: 'user', session_id: sid, message: { content: text } })
const goodEvents = (t) => [initEv(SID[t]), asstEv(SID[t], ACK(t)), resEv(SID[t], { result: ACK(t) })]
const okExit = () => Promise.resolve({ code: 0, signal: null })

const flush = () => new Promise((r) => setImmediate(r))
const mkTimerClock = () => {
  const k = { t: NOW, timers: [], created: 0, cancelled: 0 }
  k.now = () => k.t
  k.sleep = (ms) => { k.created++; let res; const p = new Promise((r) => { res = r }); const tm = { at: k.t + ms, res, live: true }; k.timers.push(tm); p.cancel = () => { if (tm.live) { tm.live = false; k.cancelled++ } }; return p }
  k.pending = () => k.timers.filter((x) => x.live).length
  k.advance = async (ms) => { k.t += ms; for (const tm of k.timers) if (tm.live && tm.at <= k.t) { tm.live = false; tm.res() } await flush() }
  return k
}
const pushable = () => {
  const q = []; let wait = null; let ended = false
  const it = { next() { if (q.length) return Promise.resolve({ done: false, value: q.shift() }); if (ended) return Promise.resolve({ done: true, value: undefined }); return new Promise((r) => { wait = r }) }, return() { return Promise.resolve({ done: true, value: undefined }) } }
  return { events: { [Symbol.asyncIterator]() { return it } }, push(v) { if (wait) { const w = wait; wait = null; w({ done: false, value: v }) } else q.push(v) }, end() { ended = true; if (wait) { const w = wait; wait = null; w({ done: true, value: undefined }) } } }
}
function fileStore(dir) {
  const f = (k) => path.join(dir, k + '.json')
  return { claim: (k, rec) => B.writeExclusive(f(k), rec), read: (k) => { try { return JSON.parse(fs.readFileSync(f(k), 'utf8')) } catch (e) { return undefined } }, put: (k, rec) => B.writeExclusive(f(k), rec) }
}
// 합성 독립 검증서(approved-bridge ATT 형식). 합성이므로 증거가 아니다.
function mkAtt(c, chain, chainSha, nowMs, over) {
  const link = chain.links.find((l) => l.pred_task_id === c.task_id)
  return { verdict: 'PASS', verifier: 'MOCK-independent-verifier', independent: true, mode: OFF, risk: 'low', no_change: true, artifacts_ok: true, project: 'MC', task_id: c.task_id, session_id: c.session_id, commit: c.commit,
    evidence_sha: c.evidence_sha, completion_sha: Bridge.completionSha(c), chain_sha: chainSha, successor_task_id: link.succ_task_id, issued_at: iso(nowMs), valid_until: iso(nowMs + 600000), ...(over || {}) }
}
function mkReceipt(q, chain, chainSha, over) {
  const link = chain.links.find((l) => l.pred_task_id === q.predecessor_task_id)
  const r = { schema: 'maia.l2-receipt.v1', verdict: 'PASS', reviewer: 'warren', author: 'claude', independent: true, project: 'MC', predecessor_task_id: q.predecessor_task_id, commit: COMMIT, completion_sha: q.completion_sha,
    chain_sha: chainSha, successor_task_id: link.succ_task_id, issued_at: iso(NOW), valid_until: iso(NOW + 600000), ...(over || {}) }
  r.receipt_sha = Bridge.receiptSha(r)
  return r
}

function rig(o0) {
  const o = o0 || {}
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'maia-lc-')); TMP.push(dir)
  const chain = o.chain || chain2(); const chainSha = Bridge.sha(chain)
  const r = { dir, clock: mkTimerClock(), calls: [], aborts: {}, ops: [], owner: () => ({ ok: true }), veto: false, commitOk: true, jobs: {}, verifyCalls: [], chain, chainSha, chainRef: clone(chain), pin: mkPin(chain, o.pin) }
  r.launcher = { start: async (spec) => {
    r.calls.push(spec); const j = r.jobs[spec.task_id] || {}
    return { events: j.events ? j.events() : goodEvents(spec.task_id), exited: Object.prototype.hasOwnProperty.call(j, 'exited') ? j.exited() : okExit(), abort: () => { r.aborts[spec.task_id] = (r.aborts[spec.task_id] || 0) + 1 } }
  } }
  r.verify = (c) => mkAtt(c, r.chainRef, chainSha, r.clock.now())
  r.ports = {
    readHead: async () => COMMIT, verifyCommit: async () => r.commitOk, ownerGate: () => r.owner(), isVetoed: async () => r.veto,
    verifyCompletion: async (c, ctx) => { r.verifyCalls.push({ c, ctx }); return r.verify(c, ctx) },
    readReceipt: async () => null, verifyReceipt: async () => ({ ok: true, verifier: 'MOCK-warren-l2-verifier' }),
  }
  const base = fileStore(dir)
  r.store = { claim: (k, rec) => { r.ops.push(['claim', k]); return base.claim(k, rec) }, read: (k) => { r.ops.push(['read', k]); return base.read(k) }, put: (k, rec) => { r.ops.push(['put', k]); return base.put(k, rec) } }
  r.files = (prefix) => fs.readdirSync(dir).filter((n) => n.startsWith(prefix))
  r.make = (extra) => LC.createLocalChain({ chain: r.chain, chainSha, pin: r.pin, now: r.clock.now, sleep: r.clock.sleep, ports: r.ports, store: r.store, launcher: r.launcher, ...(extra || {}) })
  return r
}
const tasks = (r) => r.calls.map((s) => s.task_id)

// ============ 1) 정상: 2단계 / 3단계(후속 2개) ============
test('2-stage: C1 시작(ACK 캡처) → 관측 eligible → 독립 검증 → C2 시작(ACK) → 관측 → chain-completed', async () => {
  const r = rig(); const res = await r.make().run()
  assert.equal(res.status, 'chain-completed'); assert.equal(res.activated, false); assert.equal(res.wakes_warren, false); assert.equal(res.queue_used, false)
  assert.deepEqual(tasks(r), ['MC-L1', 'MC-L2'])
  for (const s of r.calls) assert.equal(Object.keys(s).sort().join(), 'project,session_id,spec_id,spec_sha,task_id') // 프롬프트·명령 없음, ID 와 해시만
  assert.equal(res.stages.length, 2)
  const [s0, s1] = res.stages
  assert.equal(s0.role, 'start'); assert.equal(s0.launched, true); assert.equal(s0.ack_captured, true); assert.equal(s0.watch.source, 'stream'); assert.equal(s0.watch.dispatch_eligible, true); assert.equal(s0.watch.exit_code, 0)
  assert.equal(s0.verification, 'verified'); assert.equal(s0.dispatch_to_next, 'allowed'); assert.equal(s0.bridge, 'started')
  assert.equal(s1.role, 'followup'); assert.equal(s1.ack_captured, true); assert.equal(s1.watch.dispatch_eligible, true); assert.equal(s1.verification, 'not-required-last-stage')
  assert.equal(r.verifyCalls.length, 1); assert.equal(r.verifyCalls[0].ctx.successor_task_id, 'MC-L2'); assert.equal(r.verifyCalls[0].ctx.predecessor_task_id, 'MC-L1') // 독립 검증은 정확히 1회(브리지는 같은 검증서를 캐시로 받음)
  assert.equal(r.clock.pending(), 0, '모든 타이머 해제'); assert.deepEqual(r.aborts, {})
  assert.equal(r.files('run-').length, 2); assert.equal(r.files('job-').length, 1); assert.equal(r.files('link-').length, 2); assert.equal(r.files('succ-').length, 1) // run(+result) / job / link(+result) / succ
  // 큐 탐색 없음: 저장소는 claim/read/put 키만, 목록 API 자체가 없다
  for (const [, k] of r.ops) assert.match(k, /^(run|job|link|succ)-[0-9a-f]{40}(\.result)?$/)
})
test('3-job(후속 2개): C1→C2→C3 모두 시작·관측·검증, 후속이 3개인 체인은 구성 거부', async () => {
  const r = rig({ chain: chain3() }); const res = await r.make().run()
  assert.equal(res.status, 'chain-completed'); assert.deepEqual(tasks(r), ['MC-L1', 'MC-L2', 'MC-L3']); assert.equal(res.followups_started, 2); assert.equal(r.verifyCalls.length, 2)
  assert.deepEqual(res.stages.map((s) => s.verification), ['verified', 'verified', 'not-required-last-stage'])
  const S4 = '44444444-4444-4444-8444-444444444444'
  const c4 = chainOf([mkLink('MC-L1', 'MC-L2', S2), mkLink('MC-L2', 'MC-L3', S3), mkLink('MC-L3', 'MC-L4', S4)], 'MC-LCHAIN-4')
  assert.throws(() => rig({ chain: c4 }).make(), /local-chain-config:chain-too-long/)
})
test('require-l2 링크: 독립 검증 + 정확한 PASS 영수증이 있을 때만 C2, 영수증 없음/FAIL 은 멈춤', async () => {
  const r = rig({ chain: chain2(REQ) })
  r.ports.readReceipt = async (q) => mkReceipt(q, r.chainRef, r.chainSha)
  assert.equal((await r.make().run()).status, 'chain-completed'); assert.deepEqual(tasks(r), ['MC-L1', 'MC-L2'])
  const none = rig({ chain: chain2(REQ) }); const rn = await none.make().run()
  assert.equal(rn.status, 'stopped'); assert.equal(rn.reason, 'l2-awaiting-review'); assert.deepEqual(tasks(none), ['MC-L1']); assert.equal(rn.stages[0].verification, 'verified'); assert.equal(rn.stages[0].dispatch_to_next, 'blocked')
  const fail = rig({ chain: chain2(REQ) }); fail.ports.readReceipt = async (q) => mkReceipt(q, fail.chainRef, fail.chainSha, { verdict: 'FAIL' })
  const rf = await fail.make().run(); assert.equal(rf.status, 'stopped'); assert.equal(rf.reason, 'held:l2-fail'); assert.deepEqual(tasks(fail), ['MC-L1'])
})

// ============ 2) fail-safe: C1 에서 멈추고 C2 는 시작 0 ============
const STOP_CASES = [
  ['C1 result 오류 + 종료 1', (r) => { r.jobs['MC-L1'] = { events: () => [initEv(S1), asstEv(S1, ACK('MC-L1')), resEv(S1, { subtype: 'error_during_execution', is_error: true })], exited: () => Promise.resolve({ code: 1 }) } }, 'failed', 'job-failed:result-error'],
  ['성공 result 뒤 종료 코드 2', (r) => { r.jobs['MC-L1'] = { exited: () => Promise.resolve({ code: 2 }) } }, 'failed', 'job-failed:exit-nonzero'],
  ['종료 promise 거부', (r) => { r.jobs['MC-L1'] = { exited: () => Promise.reject(new Error('x')) } }, 'failed', 'job-failed:exit-error'],
  ['close 미관측(exited 없음) = observed-unconfirmed', (r) => { r.jobs['MC-L1'] = { exited: () => undefined } }, 'unknown', 'observed-unconfirmed:exit-unobserved', true],
  ['result 없이 스트림 종료', (r) => { r.jobs['MC-L1'] = { events: () => [initEv(S1), asstEv(S1, ACK('MC-L1'))] } }, 'unknown', 'ended-without-result:no-result', true],
  ['ACK 뒤 남의 세션 이벤트', (r) => { r.jobs['MC-L1'] = { events: () => [initEv(S1), asstEv(S1, ACK('MC-L1')), asstEv(OTHER, 'x'), resEv(S1)] } }, 'unknown', 'unattributable:foreign-session', true],
  ['대표님 중단(interrupt)', (r) => { r.jobs['MC-L1'] = { events: () => [initEv(S1), asstEv(S1, ACK('MC-L1')), userEv(S1, '[Request interrupted by user]'), resEv(S1)] } }, 'stopped', 'owner-cancelled', true],
  ['대표님 새 프롬프트', (r) => { r.jobs['MC-L1'] = { events: () => [initEv(S1), asstEv(S1, ACK('MC-L1')), userEv(S1, 'something else'), resEv(S1)] } }, 'stopped', 'owner-superseded-by-owner', true],
  ['최종 result 문장이 ACK 와 다름(첫 출력만 맞음)', (r) => { r.jobs['MC-L1'] = { events: () => [initEv(S1), asstEv(S1, ACK('MC-L1')), resEv(S1, { result: 'other' })] } }, 'stopped', 'not-dispatch-eligible:first-output-not-exact'],
  ['커밋 미확인', (r) => { r.commitOk = false }, 'stopped', 'held:commit-unverified'],
  ['독립 검증서 없음(null)', (r) => { r.verify = () => null }, 'stopped', 'completion-unverified:attestation-invalid'],
  ['독립 검증기 예외', (r) => { r.verify = () => { throw new Error('io') } }, 'stopped', 'completion-unverified:attestation-invalid'],
  ['검증서 FAIL', (r) => { r.verify = (c) => mkAtt(c, r.chainRef, r.chainSha, r.clock.now(), { verdict: 'FAIL' }) }, 'stopped', 'completion-unverified:attestation-fail'],
  ['검증서 독립 아님', (r) => { r.verify = (c) => mkAtt(c, r.chainRef, r.chainSha, r.clock.now(), { independent: false }) }, 'stopped', 'completion-unverified:attestation-not-independent'],
  ['검증서 커밋 불일치', (r) => { r.verify = (c) => mkAtt(c, r.chainRef, r.chainSha, r.clock.now(), { commit: MOVED }) }, 'stopped', 'completion-unverified:attestation-mismatch'],
  ['검증서가 완료보다 먼저 발급(stale)', (r) => { r.verify = (c) => mkAtt(c, r.chainRef, r.chainSha, r.clock.now() - 10000) }, 'stopped', 'completion-unverified:attestation-stale'],
  ['거부권 행사', (r) => { r.veto = true }, 'stopped', 'held:vetoed'],
  ['거부권 불명', (r) => { r.veto = 'maybe' }, 'stopped', 'held:veto-unknown'],
  ['후속 발진 전 대표님 활동 시작', (r) => { let n = 0; r.owner = () => (++n <= 2 ? { ok: true } : { ok: false, reason: 'owner-session-active' }) }, 'stopped', 'held:owner-active'],
  ['C1 관측 후 HEAD 이동', (r) => { let n = 0; r.ports.readHead = async () => (++n <= 2 ? COMMIT : MOVED) }, 'stopped', 'head-moved'],
]
test('fail-safe 표: 모든 실패·불명·대표님 개입은 C1 에서 멈추고 C2 는 시작되지 않는다(숨은 재시도 없음)', async () => {
  for (const [name, setup, status, reason, aborted] of STOP_CASES) {
    const r = rig(); setup(r)
    const res = await r.make().run()
    assert.equal(res.status, status, name); assert.equal(res.reason, reason, name)
    assert.deepEqual(tasks(r), ['MC-L1'], name + ': C1 만 시작')
    assert.equal(res.stages.length, 1, name); assert.equal(res.stages[0].ack_captured, true, name)
    assert.notEqual(res.status, 'chain-completed', name)
    if (aborted) assert.equal(r.aborts['MC-L1'], 1, name + ': 확인되지 않은 작업은 중단 요청')
    assert.equal(r.clock.pending(), 0, name + ': 타이머 정리')
  }
})
test('C1 시작 ACK 가 정확하지 않으면 시작이 아니다: 관측·검증·C2 없음 + 중단', async () => {
  const bad = {
    'start-output-mismatch': [initEv(S1), asstEv(S1, ACK('MC-OTHER')), resEv(S1)],
    'start-output-mismatch ': [initEv(S1), asstEv(S1, 'I am working on MC-L1'), resEv(S1)], // 작업 ID 언급만으로는 착수 아님
    'start-output-before-init': [asstEv(S1, ACK('MC-L1'))],
    'start-session-mismatch': [initEv(OTHER), asstEv(OTHER, ACK('MC-L1'))],
    'start-no-output': [initEv(S1), resEv(S1)],
    'start-missing': [],
  }
  for (const [reason, ev] of Object.entries(bad)) {
    const r = rig(); r.jobs['MC-L1'] = { events: () => ev }
    const res = await r.make().run()
    assert.equal(res.status, 'failed', reason); assert.equal(res.reason, 'start-failed:' + reason.trim(), reason)
    assert.deepEqual(tasks(r), ['MC-L1']); assert.equal(res.stages[0].ack_captured, false); assert.equal(res.stages[0].watch, null); assert.equal(r.verifyCalls.length, 0); assert.equal(r.aborts['MC-L1'], 1)
  }
})
test('C2 쪽 실패: ACK 불일치 = failed(C2 중단·재시도 없음), C2 종료 코드 비정상 = failed, 둘 다 재생 불가', async () => {
  const a = rig(); a.jobs['MC-L2'] = { events: () => [initEv(S2), asstEv(S2, ACK('MC-OTHER')), resEv(S2)] }
  const ra = await a.make().run()
  assert.equal(ra.status, 'failed'); assert.equal(ra.reason, 'start-failed:start-output-mismatch'); assert.deepEqual(tasks(a), ['MC-L1', 'MC-L2']); assert.equal(a.aborts['MC-L2'], 1); assert.equal(ra.stages[0].bridge, 'start-failed')
  const again = await a.make().run(); assert.equal(again.status, 'already-claimed'); assert.equal(again.outcome, 'failed'); assert.equal(a.calls.length, 2)
  const b = rig(); b.jobs['MC-L2'] = { exited: () => Promise.resolve({ code: 7 }) }
  const rb = await b.make().run(); assert.equal(rb.status, 'failed'); assert.equal(rb.reason, 'job-failed:exit-nonzero'); assert.deepEqual(tasks(b), ['MC-L1', 'MC-L2']); assert.equal(rb.stages[1].watch.exit_code, 7)
})

// ============ 3) 시간·취소·점검(수동 타이머) ============
test('닫지 않는 종료(close 없음)는 감시 타이머 만료 후 unknown, 멈춘 ACK 대기는 deadline 타이머로 unknown', async () => {
  const a = rig(); a.jobs['MC-L1'] = { exited: () => new Promise(() => {}) }
  const pa = a.make({ stageMs: 1000 }).run(); await flush(); assert.equal(a.clock.pending(), 2) // deadline + watch
  await a.clock.advance(1000)
  const ra = await pa; assert.equal(ra.status, 'unknown'); assert.equal(ra.reason, 'observed-unconfirmed:exit-unobserved'); assert.deepEqual(tasks(a), ['MC-L1']); assert.equal(a.aborts['MC-L1'], 1); assert.equal(a.clock.pending(), 0)
  const b = rig(); const s = pushable(); b.jobs['MC-L1'] = { events: () => s.events, exited: () => new Promise(() => {}) }
  const pb = b.make({ deadlineMs: 5000 }).run(); await flush(); assert.equal(b.clock.pending(), 1)
  await b.clock.advance(5000)
  const rb = await pb; assert.equal(rb.status, 'unknown'); assert.equal(rb.reason, 'deadline'); assert.equal(b.aborts['MC-L1'], 1); assert.deepEqual(tasks(b), ['MC-L1']); assert.equal(rb.stages[0].ack_captured, false); assert.equal(b.clock.pending(), 0)
})
test('취소: 시작 전 취소 신호 = 시작 0, 실행 중 취소 = 즉시 중단(대표님이 이긴다)', async () => {
  const pre = new AbortController(); pre.abort()
  const a = rig(); const ra = await a.make({ cancelSignal: pre.signal }).run()
  assert.equal(ra.status, 'stopped'); assert.equal(ra.reason, 'cancelled-by-owner'); assert.equal(a.calls.length, 0); assert.equal(a.files('run-').length, 0)
  const ac = new AbortController(); const b = rig(); const s = pushable(); b.jobs['MC-L1'] = { events: () => s.events, exited: () => new Promise(() => {}) }
  const pb = b.make({ cancelSignal: ac.signal }).run(); await flush()
  s.push(initEv(S1)); s.push(asstEv(S1, ACK('MC-L1'))); await flush() // ACK 캡처 완료 → 관측 중
  ac.abort()
  const rb = await pb; assert.equal(rb.status, 'stopped'); assert.equal(rb.reason, 'cancelled-by-owner'); assert.equal(b.aborts['MC-L1'], 1); assert.deepEqual(tasks(b), ['MC-L1']); assert.equal(rb.stages[0].ack_captured, true)
})
test('시작 전 점검: HEAD 이동·대표님 활동·시계 이상은 claim 을 소모하지 않고 시작 0(고친 뒤 다시 실행 가능)', async () => {
  const a = rig(); a.ports.readHead = async () => MOVED
  const ra = await a.make().run(); assert.equal(ra.status, 'stopped'); assert.equal(ra.reason, 'head-moved'); assert.equal(a.calls.length, 0); assert.equal(a.files('run-').length, 0)
  const b = rig(); b.owner = () => ({ ok: false, reason: 'owner-session-active' })
  const rb = await b.make().run(); assert.equal(rb.reason, 'owner-active'); assert.equal(b.calls.length, 0); assert.equal(b.files('run-').length, 0)
  const c = rig(); c.owner = () => { throw new Error('gate-down') }
  assert.equal((await c.make().run()).reason, 'owner-active'); assert.equal(c.calls.length, 0)
  const d = rig(); d.owner = () => ({ ok: true }); d.ports.readHead = async () => { throw new Error('git-down') }
  assert.equal((await d.make().run()).reason, 'head-moved'); assert.equal(d.calls.length, 0) // 읽지 못하면 불일치로 닫힘
  const e = rig(); const clk = e.clock; const bad = LC.createLocalChain({ chain: e.chain, chainSha: e.chainSha, pin: e.pin, now: () => NaN, sleep: clk.sleep, ports: e.ports, store: e.store, launcher: e.launcher })
  assert.equal((await bad.run()).status, 'rejected'); assert.equal(e.calls.length, 0)
})
test('재생·재시작 차단: 같은 인스턴스 두 번째 run = rejected, 같은 pin 새 컨트롤러 = already-claimed(시작 0)', async () => {
  const r = rig(); const c = r.make(); const first = await c.run(); assert.equal(first.status, 'chain-completed')
  assert.equal((await c.run()).status, 'rejected'); assert.equal((await c.run()).reason, 'run-called-twice')
  const re = await r.make().run(); assert.equal(re.status, 'already-claimed'); assert.equal(re.outcome, 'chain-completed'); assert.equal(re.recovery, 'do-not-resend'); assert.equal(r.calls.length, 2)
})

// ============ 4) 구성 가드 · 불변성 ============
test('구성 가드: 체인·pin·포트·한도 위반은 전부 생성 단계에서 거부(닫힘)', () => {
  const r = rig(); const ch = chain2()
  const bad = (over, re) => assert.throws(() => LC.createLocalChain({ chain: r.chain, chainSha: r.chainSha, pin: r.pin, now: r.clock.now, sleep: r.clock.sleep, ports: r.ports, store: r.store, launcher: r.launcher, ...over }), re)
  bad({ chainSha: 'f'.repeat(64) }, /chain-sha-mismatch/)
  bad({ pin: { ...r.pin, extra: 1 } }, /local-chain-config:pin-invalid/)
  bad({ pin: { ...r.pin, chain_sha: 'f'.repeat(64) } }, /chain-sha-mismatch/)
  bad({ pin: { ...r.pin, chain_id: 'MC-OTHER' } }, /chain-id-mismatch/)
  bad({ pin: { ...r.pin, commit: 'xyz' } }, /pin-commit/)
  bad({ pin: { ...r.pin, scope: 'rel/path' } }, /pin-scope-path/)
  bad({ pin: { ...r.pin, project: 'BC' } }, /pin-scope/)
  bad({ pin: { ...r.pin, start: { ...r.pin.start, task_id: 'MC-L2' } } }, /pin-start-not-chain-root/)
  bad({ pin: { ...r.pin, start: { ...r.pin.start, session_id: S2 } } }, /pin-session-reuse/)
  bad({ pin: { ...r.pin, start: { ...r.pin.start, spec_sha: 'f'.repeat(64) } } }, /pin-start-spec/)
  bad({ pin: { ...r.pin, start: { ...r.pin.start, spec_id: 'nope' } } }, /pin-start-spec/)
  bad({ pin: { ...r.pin, start: { ...r.pin.start, extra: 1 } } }, /pin-start-invalid/)
  const implicit = chain2(null); bad({ chain: implicit, chainSha: Bridge.sha(implicit), pin: mkPin(implicit) }, /link-policy-implicit/)
  bad({ deadlineMs: 10 * 60 * 1000 + 1 }, /deadlineMs/); bad({ deadlineMs: 0 }, /deadlineMs/); bad({ stageMs: W.HARD_MAX_MS + 1 }, /stageMs/)
  bad({ now: undefined }, /dep-now/); bad({ sleep: undefined }, /dep-sleep/); bad({ store: {} }, /local-chain-config:store/); bad({ launcher: {} }, /local-chain-config:launcher/); bad({ cancelSignal: {} }, /cancelSignal/)
  for (const k of ['readHead', 'verifyCommit', 'ownerGate', 'isVetoed', 'verifyCompletion', 'readReceipt', 'verifyReceipt']) bad({ ports: { ...r.ports, [k]: undefined } }, new RegExp('port-' + k))
  assert.ok(ch)
})
test('불변성: 구성 뒤 chain·pin·ports 객체를 바꿔도 실행에 영향 없음, plan 은 동결', async () => {
  const r = rig(); const mchain = clone(r.chain); const mpin = clone(r.pin); const mports = { ...r.ports }; let evil = 0
  const c = LC.createLocalChain({ chain: mchain, chainSha: r.chainSha, pin: mpin, now: r.clock.now, sleep: r.clock.sleep, ports: mports, store: r.store, launcher: r.launcher })
  mchain.links[0].succ_task_id = 'MC-EVIL'; mpin.commit = MOVED; mpin.start.task_id = 'MC-EVIL'; mports.ownerGate = () => { evil++; return { ok: false } }; mports.readHead = async () => { evil++; return MOVED }
  const res = await c.run()
  assert.equal(res.status, 'chain-completed'); assert.deepEqual(tasks(r), ['MC-L1', 'MC-L2']); assert.equal(evil, 0)
  assert.equal(c.plan.jobs.length, 2); assert.equal(c.plan.max_followups, 2); assert.equal(c.plan.commit, COMMIT); assert.deepEqual(c.plan.jobs.map((j) => j.l2_policy), [OFF, null])
  assert.throws(() => { c.plan.jobs.push({}) }, TypeError); assert.throws(() => { c.plan.commit = MOVED }, TypeError)
})
test('REAL_INTEGRATION_NEEDS 는 동결 목록이고 결과에 항상 실려 나간다(합성 시험 ≠ 실제 증거)', async () => {
  assert.ok(Object.isFrozen(LC.REAL_INTEGRATION_NEEDS)); assert.ok(LC.REAL_INTEGRATION_NEEDS.length >= 8)
  const res = await rig().make().run(); assert.equal(res.real_integration_needed, LC.REAL_INTEGRATION_NEEDS)
})

// ============ 5) 어댑터: child 스트림 / A.launch 기록 / tee ============
function mkChild(lines, cuts) {
  const child = new EventEmitter(); const killed = []
  const buf = Buffer.from(lines.join('\n') + '\n', 'utf8'); const chunks = []; let p = 0
  for (const c of [...(cuts || []), buf.length]) { chunks.push(buf.subarray(p, c)); p = c }
  child.stdout = Readable.from(chunks, { objectMode: true }); child.kill = (sig) => { killed.push(sig) }; child.killed = killed
  child.closeLater = (code, sig) => setImmediate(() => child.emit('close', code, sig || null))
  return child
}
const collect = async (it) => { const out = []; for await (const v of it) out.push(v); return out }
test('fromChildStream: 줄 단위 JSON·청크/멀티바이트 경계·비JSON 줄 건너뜀·종료 코드·중단', async () => {
  const lines = [JSON.stringify(initEv(S1)), 'not json at all', JSON.stringify(asstEv(S1, '안녕 MAIA')), JSON.stringify(resEv(S1))]
  const probe = Buffer.from(lines.join('\n'), 'utf8'); const cut = probe.indexOf('안') + 1 // 3바이트 문자 한가운데
  const child = mkChild(lines, [5, cut]); const h = LC.fromChildStream(child); child.closeLater(0)
  const evs = await collect(h.events)
  assert.deepEqual(evs.map((e) => e.type), ['system', 'assistant', 'result']); assert.equal(evs[1].message.content[0].text, '안녕 MAIA')
  assert.deepEqual(await h.exited, { code: 0, signal: null }); assert.equal(h.provenance, 'child-stream')
  const c2 = mkChild(lines); const h2 = LC.fromChildStream(c2); h2.abort(); assert.deepEqual(c2.killed, ['SIGTERM'])
  const c3 = new EventEmitter(); c3.stdout = Readable.from([Buffer.from('x'.repeat(1024 * 1024 + 5))], { objectMode: true })
  await assert.rejects(collect(LC.fromChildStream(c3).events), /line-too-long/)
  const c4 = new EventEmitter(); c4.stdout = Readable.from([]); const h4 = LC.fromChildStream(c4); c4.emit('error', new Error('boom')); assert.deepEqual(await h4.exited, { error: true })
  assert.throws(() => LC.fromChildStream({}), /child-stream:invalid/); assert.throws(() => LC.fromChildStream({ stdout: {}, on() {} }), /child-stream:invalid/)
})
test('child 어댑터 + 검증된 관측기: close 0 이면 eligible, close 비정상이면 failed(합성 child 객체 — 실제 프로세스 아님)', async () => {
  const mk = (code) => { const child = mkChild(goodEvents('MC-L1').map((e) => JSON.stringify(e))); const h = LC.fromChildStream(child); child.closeLater(code); return h }
  const cfg = (n) => ({ taskId: 'MC-L1', promptId: 'prompt-' + n + '0001', invocationId: 'inv-lc-adapter-' + n, sessionId: S1, scope: SCOPE, toolsCount: 0, ack: ACK('MC-L1') })
  const bind = (n) => ({ taskId: 'MC-L1', promptId: 'prompt-' + n + '0001', sessionId: S1 })
  const k = mkTimerClock()
  const ok = mk(0); const r1 = await W.createWatch(cfg('a'), { now: k.now, sleep: k.sleep }).observe({ events: ok.events, exited: ok.exited, binding: bind('a') })
  assert.equal(r1.status, 'completed'); assert.equal(r1.dispatch_eligible, true)
  const bad = mk(3); const r2 = await W.createWatch(cfg('b'), { now: k.now, sleep: k.sleep }).observe({ events: bad.events, exited: bad.exited, binding: bind('b') })
  assert.equal(r2.status, 'failed'); assert.equal(r2.reason, 'exit-nonzero'); assert.equal(r2.dispatch_eligible, false)
})
test('컨트롤러 + child 어댑터 2단계 전체 흐름(실행기 = 호출자가 만든 child 를 어댑터로 감싸 돌려주는 모양), 비정상 close 는 멈춤', async () => {
  const kills = {}
  const launcherFor = (r, closeCodes) => ({ start: async (spec) => {
    r.calls.push(spec); const child = mkChild(goodEvents(spec.task_id).map((e) => JSON.stringify(e))); const h = LC.fromChildStream(child); child.closeLater(closeCodes[spec.task_id] == null ? 0 : closeCodes[spec.task_id]); kills[spec.task_id] = child.killed; return h
  } })
  const a = rig(); const ra = await a.make({ launcher: launcherFor(a, {}) }).run()
  assert.equal(ra.status, 'chain-completed'); assert.deepEqual(tasks(a), ['MC-L1', 'MC-L2']); assert.equal(ra.stages[1].watch.exit_code, 0)
  const b = rig(); const rb = await b.make({ launcher: launcherFor(b, { 'MC-L1': 5 }) }).run()
  assert.equal(rb.status, 'failed'); assert.equal(rb.reason, 'job-failed:exit-nonzero'); assert.deepEqual(tasks(b), ['MC-L1'])
})
test('fromLaunchRecord: 기록이 보증한 것만 이벤트가 되고, 불일치·실패·세션 미확인은 완료로 닫히지 않는다', async () => {
  const rec = (over) => ({ init: { session_id: S1, tools_count: 0 }, output: { kind: 'ack-exact' }, result: { subtype: 'success', is_error: false, ack_ok: true, session_ok: true }, fail: null, exit_code: 0, ...(over || {}) })
  const runWith = async (n, record) => {
    const k = mkTimerClock(); const h = LC.fromLaunchRecord(Promise.resolve(record), { sessionId: S1, scope: SCOPE, ack: ACK('MC-L1'), toolsCount: 0 })
    const cfg = { taskId: 'MC-L1', promptId: 'prompt-r' + n + '0001', invocationId: 'inv-lc-record-' + n, sessionId: S1, scope: SCOPE, toolsCount: 0, ack: ACK('MC-L1') }
    return W.createWatch(cfg, { now: k.now, sleep: k.sleep }).observe({ events: h.events, exited: h.exited, binding: { taskId: 'MC-L1', promptId: cfg.promptId, sessionId: S1 } })
  }
  const ok = await runWith(1, rec()); assert.equal(ok.status, 'completed'); assert.equal(ok.dispatch_eligible, true)
  const noRes = await runWith(2, rec({ result: null, fail: 'run-timeout' })); assert.equal(noRes.status, 'ended-without-result'); assert.equal(noRes.dispatch_eligible, false)
  const ackBad = await runWith(3, rec({ result: { subtype: 'success', is_error: false, ack_ok: false, session_ok: true } })); assert.equal(ackBad.status, 'completed'); assert.equal(ackBad.dispatch_block, 'first-output-not-exact')
  const sessBad = await runWith(4, rec({ result: { subtype: 'success', is_error: false, ack_ok: true, session_ok: false } })); assert.equal(sessBad.status, 'unattributable'); assert.equal(sessBad.reason, 'event-session-missing')
  const codeBad = await runWith(5, rec({ exit_code: 1 })); assert.equal(codeBad.status, 'failed')
  const noInit = await runWith(6, rec({ init: null })); assert.equal(noInit.status, 'ended-without-result'); assert.equal(noInit.reason, 'no-init')
  const unknownExit = await runWith(7, rec({ exit_code: undefined })); assert.equal(unknownExit.status, 'failed'); assert.equal(unknownExit.reason, 'exit-error')
  assert.throws(() => LC.fromLaunchRecord(Promise.resolve({}), { sessionId: S1 }), /launch-record:invalid-options/)
  // 컨트롤러 전체 흐름(합성 기록 — 실시간 스트림이 아니므로 증거 등급이 낮다)
  const r = rig(); r.launcher = { start: async (spec) => { r.calls.push(spec); return LC.fromLaunchRecord(Promise.resolve(rec({ init: { session_id: spec.session_id, tools_count: 0 } })), { sessionId: spec.session_id, scope: SCOPE, ack: ACK(spec.task_id), toolsCount: 0 }) } }
  const res = await r.make().run(); assert.equal(res.status, 'chain-completed'); assert.deepEqual(tasks(r), ['MC-L1', 'MC-L2'])
})
test('tee: 읽기 쪽 조기 종료는 원본을 닫지 않고, 새 reader 는 처음부터 재생한다', async () => {
  let closed = 0; const data = [1, 2, 3]
  const src = { [Symbol.iterator]() { let i = 0; return { next: () => (i < data.length ? { done: false, value: data[i++] } : { done: true, value: undefined }), return() { closed++; return { done: true } } } } }
  const t = LC.tee(src)
  const itA = t.reader()[Symbol.asyncIterator](); assert.deepEqual(await itA.next(), { done: false, value: 1 }); await itA.return(); assert.equal(closed, 0)
  assert.deepEqual(await collect(t.reader()), [1, 2, 3]); assert.deepEqual(await collect(t.reader()), [1, 2, 3])
  t.close(); assert.equal(closed, 1)
  assert.equal(LC.tee(null), null); assert.equal(LC.tee({}), null)
  const boom = LC.tee({ [Symbol.iterator]() { return { next() { throw new Error('x') } } } }); await assert.rejects(collect(boom.reader()), /stream-error/)
})

// ============ 6) 정적 가드 ============
test('정적 가드: 컨트롤러 소스에 프로세스·셸·네트워크·환경변수·파일 시스템·직접 시계/타이머·큐 탐색·소유자 모듈·전사 폴백이 없다', () => {
  const src = fs.readFileSync(path.join(__dirname, 'local-chain.cjs'), 'utf8')
  for (const re of [/child_process/, /\bspawn|\bexec\w*\(/, /require\(['"](net|http|https|dgram|tls|worker_threads|fs|os)['"]\)/, /process\.env/, /Date\.now|setTimeout|setInterval/, /readdir|opendir|\bglob\b/,
    /writeFile|appendFile|unlink|rename|mkdir|createWriteStream|rmSync|copyFile/, /require\(['"]\.\/(live-|slot-|pilot|wake-|next-link|stall-)/, /transcriptRoot/]) assert.ok(!re.test(src), String(re))
})
