// node --test scripts/maia-handoff/visible-handoff.test.cjs — MC-HANDOFF-0326. 임시 폴더·합성 트랜스크립트·주입 어댑터만.
// 실제 Claude(headless 포함)·실제 세션 입력·운영 폴더·systemd·GitHub 없음. live-runner.tick·autopilot.launch 는 계수기로 바꿔 끼워 끝까지 0 임을 확인한다.
'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs'); const os = require('os'); const path = require('path')
const L = require('./live-runner.cjs')
const A = require('./autopilot.cjs')
const B = require('./handoff-bus.cjs')
const H = require('./visible-handoff.cjs')

const SRC = path.join(__dirname, 'visible-handoff.cjs')
const TMP = []
const forbidden = { tick: 0, launch: 0 }
const realTick = L.tick; const realLaunch = A.launch
L.tick = async () => { forbidden.tick++; return { status: 'held', reason: 'test-forbidden' } }
A.launch = async () => { forbidden.launch++; return { fail: 'test-forbidden', trace: [] } }
test.after(() => {
  L.tick = realTick; A.launch = realLaunch
  for (const d of TMP) fs.rmSync(d, { recursive: true, force: true })
  assert.equal(forbidden.tick, 0, '일반 tick 이 불렸다'); assert.equal(forbidden.launch, 0, 'Claude 기동이 불렸다')
})
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'maia-vh-')); TMP.push(d); return fs.realpathSync(d) }
const NOW = Date.parse('2026-12-14T12:00:00Z')
const SID = '11111111-2222-4333-8444-555555555555'
const CWD = H.ROUTES.MC_DESKTOP.cwd
const J1 = 'MC-LIVE-20261214T120000-aaaaaa'
const J2 = 'MC-LIVE-20261214T120000-bbbbbb'
const PLAN_SHA = 'a'.repeat(64)

function ctx(opt) {
  opt = opt || {}
  const c = { base: tmp(), tx: tmp(), t: NOW, delivered: [], probes: 0, ownerCalls: 0, l2calls: [], completionCalls: 0, done: {}, ownerBusy: false, ownerBusyOnCall: null, l2ok: true, autoReceive: true, autoAck: true }
  c.now = () => c.t
  c.advance = (ms) => { c.t += ms }
  c.p = H.hpaths(c.base)
  c.txf = path.join(c.tx, SID + '.jsonl')
  c.append = (e) => fs.appendFileSync(c.txf, JSON.stringify(e) + '\n')
  c.user = (content) => c.append({ type: 'user', sessionId: SID, cwd: CWD, timestamp: B.utcNow(c.t), message: { role: 'user', content } })
  c.assistant = (text) => c.append({ type: 'assistant', sessionId: SID, cwd: CWD, timestamp: B.utcNow(c.t), message: { role: 'assistant', content: [{ type: 'text', text }] } })
  c.append({ type: 'custom-title', customTitle: opt.title || 'MC_DESKTOP', sessionId: SID })
  c.append({ type: 'user', sessionId: SID, cwd: opt.cwd || CWD, timestamp: B.utcNow(NOW - 3600e3), message: { role: 'user', content: '이전 대화' } })
  c.writeTarget = (obj, mode) => { fs.writeFileSync(c.p.target, JSON.stringify(obj), { mode: 0o600 }); if (mode) fs.chmodSync(c.p.target, mode) }
  if (!opt.noTarget) c.writeTarget({ route: 'MC_DESKTOP', schema: H.TARGET_SCHEMA, session_id: SID })
  c.adapter = {
    kind: 'visible-session',
    probe: async ({ target }) => { c.probes++; return { ok: true, verified: true, route: target.route, session_id: target.session_id } },
    deliver: async (a) => { c.delivered.push(a); if (c.onDeliver) await c.onDeliver(a); if (c.autoReceive) c.user(a.text); if (c.autoAck) c.assistant(H.ackOf(a.request_id)); return { ok: true } },
  }
  c.deps = {
    adapter: c.adapter,
    ownerGate: async () => { c.ownerCalls++; if (c.ownerBusyOnCall === c.ownerCalls) c.ownerBusy = true; return c.ownerBusy ? { ok: false, reason: 'owner-prompting' } : { ok: true } },
    completion: async ({ request_id }) => { c.completionCalls++; return c.done[request_id] || { done: false } },
    l2Receipt: async (a) => { c.l2calls.push(a); return c.l2ok ? { ok: true } : { ok: false } },
  }
  c.plan = { plan_sha: PLAN_SHA, policy: opt.policy || H.POLICY_OFFLINE, jobs: [{ seq: 1, request_id: J1 }, { seq: 2, request_id: J2 }] }
  c.step = (extra) => H.step({ base: c.base, plan: c.plan, now: c.now, transcriptsDir: c.tx, deps: c.deps, ...(extra || {}) })
  c.has = (dir, id) => fs.existsSync(path.join(dir, id + '.json'))
  c.rec = (dir, id) => JSON.parse(fs.readFileSync(path.join(dir, id + '.json'), 'utf8'))
  // 작업이 "디스크에 미처리로 남아 있다" = 예약만 있고 인계·일반 tick 기록이 하나도 없다
  c.untouched = (id) => { assert.ok(c.has(c.p.reserved, id), 'reserved ' + id); for (const d of [c.p.hclaims, c.p.hsent, c.p.hstarts, c.p.hholds, c.p.claims, c.p.outcomes]) assert.equal(c.has(d, id), false, d + ' ' + id) }
  return c
}
// 시작·완료까지 한 작업을 끝낸다(J1): sent → handed-off → done
async function finishJ1(c) {
  assert.equal((await c.step()).status, 'sent')
  assert.equal((await c.step()).status, 'handed-off')
  c.done[J1] = { done: true, verdict: 'PASS' }
}

test('정상(L2 불필요 정책): 발송 ≠ 인계 완료 — 시작 증거 기록 뒤에만 handed-off, 완료 감지 뒤에만 다음 작업, 각 1회 발송', async () => {
  const c = ctx()
  const r1 = await c.step(); assert.equal(r1.status, 'sent'); assert.equal(r1.request_id, J1); assert.equal(c.delivered.length, 1)
  assert.equal(c.has(c.p.hstarts, J1), false, '발송만으로 시작 기록이 생기면 안 된다')
  assert.equal(c.delivered[0].text.split('\n')[0], `[워렌 배정] ${J1}`) // MC-ASSIGN-LABEL-1559: 첫 줄 = 출처 표시
  assert.equal(c.delivered[0].text.split('\n')[1], H.marker(J1, c.rec(c.p.hclaims, J1).nonce))
  c.untouched(J2)
  const r2 = await c.step(); assert.equal(r2.status, 'handed-off'); assert.equal(r2.start_kind, 'ack-exact')
  const st = c.rec(c.p.hstarts, J1); assert.equal(st.session_id, SID); assert.equal(st.sent_recorded, true)
  assert.equal((await c.step()).reason, 'awaiting-completion'); c.untouched(J2)
  c.done[J1] = { done: true, verdict: 'PASS' }
  const r4 = await c.step(); assert.equal(r4.status, 'sent'); assert.equal(r4.request_id, J2)
  assert.equal(c.l2calls.length, 0, 'offline 정책은 L2 포트를 부르지 않는다')
  assert.equal((await c.step()).status, 'handed-off')
  c.done[J2] = { done: true, verdict: 'PASS' }
  const r6 = await c.step(); assert.equal(r6.status, 'completed')
  assert.deepEqual(c.delivered.map((d) => d.request_id), [J1, J2])
  assert.equal(fs.existsSync(c.p.lock), false, '잠금 해제')
})

test('시작 증거 없음: 재발송 0 — 시간 창 안에서는 대기, 지나면 보류 기록, 이후에도 재발송·완료 판정 0', async () => {
  for (const [name, after, why] of [
    ['응답 없음', () => {}, 'start-not-observed'],
    ['다른 작업 ACK', (c) => c.assistant('MAIA-ACK MC-LIVE-20261214T120000-cccccc'), 'start-output-mismatch'],
    ['대표님 새 입력이 먼저', (c) => { c.user('대표님 새 질문'); c.assistant(H.ackOf(J1)) }, 'superseded-before-start'],
    ['인계 표지 미수신', null, 'handoff-not-received'],
  ]) {
    const c = ctx(); c.autoAck = false; if (after === null) c.autoReceive = false
    assert.equal((await c.step()).status, 'sent', name)
    if (after) after(c)
    const w = await c.step(); assert.equal(w.status, 'held'); assert.equal(w.reason, 'awaiting-start:' + why, name)
    c.advance(H.LIMITS.START_WINDOW_MS + 1000)
    const h = await c.step(); assert.equal(h.reason, 'start-unconfirmed-hold', name); assert.equal(c.rec(c.p.hholds, J1).detail, why)
    const h2 = await c.step(); assert.equal(h2.status, 'held', name)
    assert.equal(c.delivered.length, 1, name + ': 재발송 0'); assert.equal(c.has(c.p.hstarts, J1), false); assert.equal(c.completionCalls, 0, name + ': 시작 전 완료 판정 0')
    c.untouched(J2)
  }
})

test('발송 후 증거 저장 전 재시작: 재발송 0 — 기록(트랜스크립트)과 대조해 시작이면 인계 완료, 아니면 보류', async () => {
  const failSent = { write: (f, rec) => { if (f.includes(path.sep + 'sent' + path.sep)) throw new Error('crash'); return B.writeExclusive(f, rec) } }
  { // (a) 발송 뒤 sent 기록 전에 죽음 → 재시작 → 트랜스크립트에 시작 증거 있음
    const c = ctx()
    const r = await c.step({ durFs: failSent }); assert.equal(r.reason, 'sent-unrecorded'); assert.equal(c.delivered.length, 1)
    const r2 = await c.step(); assert.equal(r2.status, 'handed-off'); assert.equal(c.rec(c.p.hstarts, J1).sent_recorded, false)
    assert.equal(c.delivered.length, 1)
  }
  { // (b) 같은 중단, 시작 증거 없음 → 대기 → 시간 창 뒤 보류, 재발송 0
    const c = ctx(); c.autoAck = false
    await c.step({ durFs: failSent })
    assert.match((await c.step()).reason, /^awaiting-start:/)
    c.advance(H.LIMITS.START_WINDOW_MS + 1000)
    assert.equal((await c.step()).reason, 'start-unconfirmed-hold'); assert.equal(c.delivered.length, 1)
  }
  { // (c) 선점(claim)만 남기고 발송 전에 죽음(발송 여부 불명) → 재발송 0, 기록 대조로 보류
    const c = ctx(); fs.mkdirSync(c.p.hclaims, { recursive: true })
    for (const j of c.plan.jobs) H.reserve(c.p, j.request_id, PLAN_SHA, NOW)
    fs.writeFileSync(path.join(c.p.hclaims, J1 + '.json'), JSON.stringify({ request_id: J1, plan_sha: PLAN_SHA, route: 'MC_DESKTOP', session_id: SID, nonce: '0123456789ab', at: B.utcNow(NOW) }))
    assert.equal((await c.step()).reason, 'awaiting-start:handoff-not-received')
    c.advance(H.LIMITS.START_WINDOW_MS + 1000)
    assert.equal((await c.step()).reason, 'start-unconfirmed-hold'); assert.equal(c.delivered.length, 0)
  }
  { // (d) 시작 기록 쓰기 실패 → 다음 발화가 다시 대조해 기록(발송 0 추가)
    const c = ctx()
    const failStart = { write: (f, rec) => { if (f.includes(path.sep + 'starts' + path.sep)) throw new Error('crash'); return B.writeExclusive(f, rec) } }
    assert.equal((await c.step()).status, 'sent')
    assert.equal((await c.step({ durFs: failStart })).reason, 'start-unrecorded')
    assert.equal((await c.step()).status, 'handed-off'); assert.equal(c.delivered.length, 1)
  }
})

test('완료 직후 재시작·워렌 부재: 다음 작업은 claim 없이 예약된 채 디스크에 미처리로 남고, 재시작 후 정확히 1회 인계', async () => {
  { // 워렌(L2 영수증) 부재: require-l2 + 포트 없음/거부/예외
    const c = ctx({ policy: H.POLICY_L2 }); await finishJ1(c)
    const noPort = { ...c.deps }; delete noPort.l2Receipt
    assert.equal((await c.step({ deps: noPort })).reason, 'l2-port-missing'); c.untouched(J2)
    c.l2ok = false; assert.equal((await c.step()).reason, 'awaiting-l2'); c.untouched(J2)
    c.deps.l2Receipt = async () => { throw new Error('warren gone') }; assert.equal((await c.step()).reason, 'awaiting-l2'); c.untouched(J2)
    c.deps.l2Receipt = async (a) => { c.l2calls.push(a); return { ok: true } }
    const r = await c.step(); assert.equal(r.status, 'sent'); assert.equal(r.request_id, J2)
    assert.deepEqual(c.delivered.map((d) => d.request_id), [J1, J2])
  }
  { // 완료 감지 직후 프로세스가 죽음(어댑터 확인 중 예외로 모사) → J2 미처리 → 재시작 → 1회
    const c = ctx(); await finishJ1(c)
    const realProbe = c.adapter.probe; c.adapter.probe = async () => { throw new Error('process died') }
    assert.match((await c.step()).reason, /^adapter-unverified:/); c.untouched(J2)
    c.adapter.probe = realProbe
    assert.equal((await c.step()).status, 'sent'); assert.equal((await c.step()).status, 'handed-off')
    assert.deepEqual(c.delivered.map((d) => d.request_id), [J1, J2])
  }
})

test('L2 필요/불필요: require-l2 는 둘째 작업에만 영수증 확인(첫 작업은 부르지 않음), 정확한 선행·후행 ID 전달', async () => {
  const c = ctx({ policy: H.POLICY_L2 }); await finishJ1(c)
  assert.equal(c.l2calls.length, 0)
  assert.equal((await c.step()).status, 'sent')
  assert.deepEqual(c.l2calls, [{ plan_sha: PLAN_SHA, predecessor_id: J1, successor_id: J2 }])
  const d = ctx(); await finishJ1(d); assert.equal((await d.step()).status, 'sent'); assert.equal(d.l2calls.length, 0)
})

test('완료 판정: 포트 없음·예외·PASS 아님 → 다음 작업 0 (FAIL 은 stopped)', async () => {
  { const c = ctx(); await c.step(); await c.step(); const d = { ...c.deps }; delete d.completion
    assert.equal((await c.step({ deps: d })).reason, 'completion-port-missing'); c.untouched(J2) }
  { const c = ctx(); await c.step(); await c.step(); c.deps.completion = async () => { throw new Error('x') }
    assert.equal((await c.step()).reason, 'completion-unknown'); c.untouched(J2) }
  { const c = ctx(); await c.step(); await c.step(); c.done[J1] = { done: true, verdict: 'FAIL' }
    const r = await c.step(); assert.equal(r.status, 'stopped'); assert.equal(r.reason, 'completed-not-pass'); c.untouched(J2) }
})

test('대표님 우선: 활동 중·발송 직전 활동 시작·게이트 포트 없음 → 선점·발송 0', async () => {
  { const c = ctx(); c.ownerBusy = true; const r = await c.step(); assert.equal(r.reason, 'owner-active:owner-prompting'); c.untouched(J1); assert.equal(c.delivered.length, 0) }
  { const c = ctx(); c.ownerBusyOnCall = 2; const r = await c.step(); assert.equal(r.reason, 'owner-active:owner-prompting'); assert.equal(c.probes, 1); c.untouched(J1); assert.equal(c.delivered.length, 0) }
  { const c = ctx(); const d = { ...c.deps }; delete d.ownerGate; assert.equal((await c.step({ deps: d })).reason, 'owner-gate-port-missing'); c.untouched(J1) }
})

test('동시성: tick.lock(일반 tick 과 공유)이 잡혀 있으면 예약·선점·발송 0, 병렬 발화는 하나만 발송', async () => {
  { const c = ctx(); fs.mkdirSync(c.base, { recursive: true }); const lk = A.acquireLock(c.p.lock); assert.equal(lk.ok, true)
    const r = await c.step(); assert.equal(r.reason, 'concurrent-tick'); assert.equal(fs.existsSync(c.p.reserved), false); assert.equal(c.delivered.length, 0)
    A.releaseLock(c.p.lock, lk.me) }
  { const c = ctx(); let release; const gateP = new Promise((res) => { release = res }); c.onDeliver = () => gateP
    const p1 = c.step()
    for (let i = 0; i < 20 && c.delivered.length === 0; i++) await new Promise((res) => setImmediate(res))
    assert.equal(c.delivered.length, 1)
    const r2 = await c.step(); assert.equal(r2.reason, 'concurrent-tick')
    release(); assert.equal((await p1).status, 'sent'); assert.equal(c.delivered.length, 1) }
})

test('발송 어댑터: 운영 기본값은 검증 가능한 연결이 없어 막힘(발송 0·작업 미처리), headless·대상 불일치·검증 불가도 막힘', async () => {
  { const c = ctx(); const d = { ...c.deps }; delete d.adapter
    const r = await c.step({ deps: d }); assert.equal(r.reason, 'adapter-unverified:no-verifiable-delivery-channel'); c.untouched(J1); c.untouched(J2) }
  { const c = ctx(); c.deps.adapter = { ...c.adapter, kind: 'headless-cli' }; assert.equal((await c.step()).reason, 'adapter-not-visible-session'); c.untouched(J1) }
  { const c = ctx(); c.adapter.probe = async () => ({ ok: true, verified: true, route: 'MC_DESKTOP', session_id: '99999999-2222-4333-8444-555555555555' }); assert.match((await c.step()).reason, /^adapter-unverified:/); c.untouched(J1) }
  { const c = ctx(); c.adapter.probe = async () => ({ ok: true, route: 'MC_DESKTOP', session_id: SID }); assert.match((await c.step()).reason, /^adapter-unverified:/); c.untouched(J1) }
  { const c = ctx({ noTarget: true }); assert.equal((await c.step()).reason, 'target-missing'); c.untouched(J1) }
  { const c = ctx(); c.writeTarget({ route: 'AIV_DESKTOP', schema: H.TARGET_SCHEMA, session_id: SID }); assert.equal((await c.step()).reason, 'target-invalid') }
  { const c = ctx(); c.writeTarget({ route: 'MC_DESKTOP', schema: H.TARGET_SCHEMA, session_id: SID }, 0o620); assert.equal((await c.step()).reason, 'target-untrusted') }
  { const c = ctx({ title: 'OTHER' }); assert.equal((await c.step()).reason, 'target-name-mismatch'); c.untouched(J1) }
  { const c = ctx({ cwd: '/home/bestconsulting/elsewhere' }); assert.equal((await c.step()).reason, 'target-cwd-mismatch'); c.untouched(J1) }
  { const c = ctx(); fs.rmSync(c.txf); assert.equal((await c.step()).reason, 'target-transcript-missing'); c.untouched(J1) }
  { const c = ctx(); c.adapter.deliver = async (a) => { c.delivered.push(a); return { ok: false } }
    assert.equal((await c.step()).reason, 'delivery-unconfirmed-hold'); assert.equal((await c.step()).reason, 'awaiting-start:handoff-not-received'); assert.equal(c.delivered.length, 1) }
})

test('예약·소비: 다른 계획의 예약·일반 tick 기록이 있으면 정지, 정지 표지면 잠금 전 정지', async () => {
  { const c = ctx(); H.reserve(c.p, J1, 'b'.repeat(64), NOW); assert.equal((await c.step()).reason, 'reserved-by-other-plan'); assert.equal(c.delivered.length, 0) }
  { const c = ctx(); fs.mkdirSync(c.p.claims, { recursive: true }); fs.writeFileSync(path.join(c.p.claims, J1 + '.json'), '{}'); assert.equal((await c.step()).reason, 'consumed-elsewhere'); assert.equal(c.delivered.length, 0) }
  { const c = ctx(); fs.writeFileSync(path.join(c.base, 'KILL'), ''); assert.equal((await c.step()).reason, 'kill-switch'); assert.equal(fs.existsSync(c.p.reserved), false) }
  { const c = ctx(); assert.equal((await c.step({ plan: { ...c.plan, jobs: [{ seq: 1, request_id: J1 }, { seq: 2, request_id: J1 }] } })).reason, 'plan-shape') }
})

test('startEvidence: 같은 세션·표지 한 줄·이후 시각·같은 작업 ID 출력만 인정(다른 세션·사이드체인·과거 표지·생각만 출력은 아님)', () => {
  const t = { route: 'MC_DESKTOP', session_id: SID }; const nonce = '0123456789ab'
  const u = (o) => ({ type: 'user', sessionId: SID, cwd: CWD, timestamp: B.utcNow(NOW), message: { role: 'user', content: H.handoffText(J1, nonce) }, ...o })
  const a = (text, o) => ({ type: 'assistant', sessionId: SID, cwd: CWD, timestamp: B.utcNow(NOW + 1000), message: { content: [{ type: 'text', text }] }, ...o })
  assert.equal(H.startEvidence([u(), a(H.ackOf(J1))], t, J1, nonce, NOW).kind, 'ack-exact')
  assert.equal(H.startEvidence([u(), { type: 'assistant', sessionId: SID, message: { content: [{ type: 'thinking', thinking: 'x' }] } }, a(`${J1} 작업 시작`)], t, J1, nonce, NOW).kind, 'task-id')
  assert.equal(H.startEvidence([u({ sessionId: '99999999-2222-4333-8444-555555555555' }), a(H.ackOf(J1))], t, J1, nonce, NOW).reason, 'handoff-not-received')
  assert.equal(H.startEvidence([u(), a(H.ackOf(J1), { isSidechain: true })], t, J1, nonce, NOW).reason, 'start-not-observed')
  assert.equal(H.startEvidence([u({ timestamp: B.utcNow(NOW - 60e3) }), a(H.ackOf(J1))], t, J1, nonce, NOW).reason, 'handoff-not-received')
  assert.equal(H.startEvidence([u(), u(), a(H.ackOf(J1))], t, J1, nonce, NOW).reason, 'handoff-marker-duplicate')
  assert.equal(H.startEvidence([u({ message: { content: H.handoffText(J1, 'ffffffffffff') } }), a(H.ackOf(J1))], t, J1, nonce, NOW).reason, 'handoff-not-received')
  assert.equal(H.startEvidence([u({ isMeta: true }), a(H.ackOf(J1))], t, J1, nonce, NOW).reason, 'handoff-not-received')
})

test('정적: Claude 기동·프로세스 실행·일반 tick·승인 생성·네트워크 경로가 소스에 없다', () => {
  const src = fs.readFileSync(SRC, 'utf8').split('\n').filter((l) => !/^\s*\/\//.test(l)).join('\n')
  assert.doesNotMatch(src, /child_process|spawn|exec(Sync|File)?\s*\(|\.launch\s*\(|\.tick\s*\(|claudeArgv|resolveClaude/)
  assert.doesNotMatch(src, /\b(approve|revoke|pin)\s*\(/); assert.doesNotMatch(src, /require\(['"](https?|net|dgram|tls)['"]\)/)
  assert.doesNotMatch(src, /process\.env/)
})
