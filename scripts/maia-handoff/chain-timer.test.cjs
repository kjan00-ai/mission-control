// node --test scripts/maia-handoff/chain-timer.test.cjs — MC-CHAIN-TIMER 후보. 임시 폴더·주입한 check/run 만. 실제 Claude·운영 pin·운영 승인·systemd·WSL·GitHub 없음.
// 모든 시험에서 live-runner.tick·autopilot.launch 를 계수기로 바꿔 끼워, 이 진입점이 일반 tick·Claude 기동을 한 번도 부르지 않음을 끝까지 확인한다.
'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs'); const os = require('os'); const path = require('path')
const { spawnSync } = require('child_process')
const L = require('./live-runner.cjs')
const A = require('./autopilot.cjs')
const G = require('./live-guard.cjs')
const B = require('./handoff-bus.cjs')
const T = require('./chain-timer.cjs')

const SRC = path.join(__dirname, 'chain-timer.cjs')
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
const tmp = (p) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), p || 'maia-ct-')); TMP.push(d); return fs.realpathSync(d) }
const NOW = Date.parse('2026-12-14T12:00:00Z')
const iso = (ms) => B.utcNow(ms)
const PLAN = 'a'.repeat(64)
const ptr = (over) => ({ schema: T.POINTER_SCHEMA, project: 'MC', plan_sha: PLAN, created_at: iso(NOW - 60e3), expires_at: iso(NOW + 3600e3), ...(over || {}) })
function place(base, obj, opt) {
  const o = opt || {}
  const raw = typeof obj === 'string' ? obj : JSON.stringify(obj)
  const f = T.files(base)
  if (!o.noPointer) fs.writeFileSync(f.pointer, raw, { mode: 0o600 })
  if (!o.noPin) fs.writeFileSync(f.pointerPin, (o.pin != null ? o.pin : G.sha(raw)) + '\n', { mode: 0o600 })
  return G.sha(raw)
}
const okCheck = (over) => ({ status: 'ok', plan_sha: PLAN, policy: 'offline-low-risk-no-change', jobs: [], valid_until: iso(NOW + 2 * 3600e3), ...(over || {}) })
function spy(o) {
  o = o || {}
  const s = { check: 0, run: 0, checkArgs: [], runArgs: [] }
  s.deps = {
    check: async (a) => { s.check++; s.checkArgs.push(a); if (o.onCheck) o.onCheck(a); return o.check === undefined ? okCheck() : o.check },
    run: async (a) => { s.run++; s.runArgs.push(a); if (o.onRun) return o.onRun(a); return o.run === undefined ? { status: 'completed', reason: 'all-jobs-done', dispatched: 2 } : o.run },
  }
  return s
}
const fire = (base, s, extra) => T.fire({ enabled: true, base, now: () => NOW, deps: s.deps, ...(extra || {}) })
const noCalls = (r, s) => { assert.deepEqual(r.calls, { check: 0, run: 0 }); assert.equal(s.check, 0); assert.equal(s.run, 0) }

test('꺼짐: enabled 아니면 잠금·호출 0', async () => {
  const base = tmp(); place(base, ptr()); const s = spy()
  const r = await T.fire({ base, now: () => NOW, deps: s.deps })
  assert.equal(r.status, 'disabled'); noCalls(r, s); assert.equal(fs.existsSync(T.files(base).lock), false)
})

test('포인터 없음: idle·호출 0·잠금 파일도 만들지 않음 (기준 폴더 없음 포함)', async () => {
  const base = tmp(); const s = spy()
  const r = await fire(base, s); assert.equal(r.status, 'idle'); assert.equal(r.reason, 'no-chain-pointer'); noCalls(r, s)
  assert.equal(fs.existsSync(T.files(base).lock), false)
  const gone = path.join(base, 'nope'); const r2 = await fire(gone, s); assert.equal(r2.status, 'idle'); noCalls(r2, s); assert.equal(fs.existsSync(gone), false)
})

test('불완전 포인터: 한쪽만 있으면 held·호출 0', async () => {
  for (const opt of [{ noPin: true }, { noPointer: true }]) {
    const base = tmp(); place(base, ptr(), opt); const s = spy()
    const r = await fire(base, s); assert.equal(r.status, 'held'); assert.equal(r.reason, 'pointer-incomplete'); noCalls(r, s)
  }
})

test('무효 포인터: 해시 불일치·해시 형식·필드·스키마·프로젝트·계획 해시·JSON → held·호출 0', async () => {
  const cases = [
    [ptr(), { pin: 'b'.repeat(64) }, 'pointer-pin-mismatch'],
    [ptr(), { pin: 'XYZ' }, 'pointer-pin-invalid'],
    [ptr(), { pin: 'A'.repeat(64) }, 'pointer-pin-invalid'],
    [{ ...ptr(), extra: 1 }, {}, 'pointer-invalid'],
    [ptr({ schema: 'maia.chain-pointer.v0' }), {}, 'pointer-invalid'],
    [ptr({ project: 'BC' }), {}, 'pointer-invalid'],
    [ptr({ plan_sha: 'A'.repeat(64) }), {}, 'pointer-invalid'],
    ['{not json', {}, 'pointer-invalid'],
  ]
  for (const [obj, opt, why] of cases) {
    const base = tmp(); place(base, obj, opt); const s = spy()
    const r = await fire(base, s); assert.equal(r.status, 'held', why); assert.equal(r.reason, why); noCalls(r, s)
  }
})

test('오래된/시간 이상 포인터: 만료·미래 생성·TTL 초과·역전·밀리초 형식 → held·호출 0', async () => {
  const cases = [
    [ptr({ created_at: iso(NOW - 7200e3), expires_at: iso(NOW - 1e3) }), 'pointer-expired'],
    [ptr({ expires_at: iso(NOW) }), 'pointer-expired'],
    [ptr({ created_at: iso(NOW + 10 * 60e3), expires_at: iso(NOW + 3600e3) }), 'pointer-time'],
    [ptr({ created_at: iso(NOW - 60e3), expires_at: iso(NOW + 25 * 3600e3) }), 'pointer-time'],
    [ptr({ created_at: iso(NOW + 60e3), expires_at: iso(NOW - 60e3) }), 'pointer-time'],
    [ptr({ expires_at: new Date(NOW + 3600e3).toISOString() }), 'pointer-time'],
  ]
  for (const [obj, why] of cases) {
    const base = tmp(); place(base, obj); const s = spy()
    const r = await fire(base, s); assert.equal(r.status, 'held'); assert.equal(r.reason, why); noCalls(r, s)
  }
})

test('신뢰 불가: 심볼릭 링크 포인터·그룹 쓰기 가능 파일·그룹 쓰기 가능 기준 폴더 → held·호출 0', async () => {
  { const base = tmp(); const other = tmp(); const raw = JSON.stringify(ptr()); fs.writeFileSync(path.join(other, 'p.json'), raw, { mode: 0o600 })
    fs.symlinkSync(path.join(other, 'p.json'), T.files(base).pointer); fs.writeFileSync(T.files(base).pointerPin, G.sha(raw) + '\n', { mode: 0o600 })
    const s = spy(); const r = await fire(base, s); assert.equal(r.reason, 'pointer-untrusted'); noCalls(r, s) }
  { const base = tmp(); place(base, ptr()); fs.chmodSync(T.files(base).pointer, 0o620)
    const s = spy(); const r = await fire(base, s); assert.equal(r.reason, 'pointer-untrusted'); noCalls(r, s) }
  { const base = tmp(); place(base, ptr()); fs.chmodSync(T.files(base).pointerPin, 0o602)
    const s = spy(); const r = await fire(base, s); assert.equal(r.reason, 'pointer-untrusted'); noCalls(r, s) }
  { const base = tmp(); place(base, ptr()); fs.chmodSync(base, 0o770)
    const s = spy(); const r = await fire(base, s); assert.equal(r.reason, 'pointer-dir-untrusted'); noCalls(r, s); fs.chmodSync(base, 0o700) }
})

test('정지 표지(KILL·HALT·FAIL-HOLD)면 check 조차 부르지 않는다', async () => {
  for (const [name, why] of [['KILL', 'kill-switch'], ['HALT', 'halted'], ['FAIL-HOLD', 'verified-fail-hold']]) {
    const base = tmp(); place(base, ptr()); fs.writeFileSync(path.join(base, name), '{}'); const s = spy()
    const r = await fire(base, s); assert.equal(r.status, 'held'); assert.equal(r.reason, why); noCalls(r, s)
  }
})

test('정상: check 1회 → run 1회, 정확한 계획 해시·enabled 는 덮어쓸 수 없음, 종결 표시·잠금 해제', async () => {
  const base = tmp(); const psha = place(base, ptr()); const s = spy()
  const r = await fire(base, s, { batchOptions: { expectedPlanSha: 'c'.repeat(64), enabled: false, marker: 1 } })
  assert.equal(r.status, 'completed'); assert.deepEqual(r.calls, { check: 1, run: 1 }); assert.equal(r.consumed, true); assert.equal(r.dispatched, 2)
  assert.equal(s.checkArgs[0].expectedPlanSha, PLAN); assert.equal(s.runArgs[0].expectedPlanSha, PLAN); assert.equal(s.runArgs[0].enabled, true); assert.equal(s.runArgs[0].marker, 1)
  const m = JSON.parse(fs.readFileSync(path.join(T.files(base).runs, psha + '.json'), 'utf8'))
  assert.equal(m.plan_sha, PLAN); assert.equal(m.batch_status, 'completed')
  assert.equal(fs.existsSync(T.files(base).lock), false)
})

test('재생: 끝난 포인터는 다시 부르지 않는다(같은 바이트로 다시 둬도), 새 포인터는 상한 없이 진행', async () => {
  const base = tmp(); place(base, ptr()); const s = spy()
  assert.equal((await fire(base, s)).status, 'completed')
  const r2 = await fire(base, s); assert.equal(r2.status, 'idle'); assert.equal(r2.reason, 'pointer-consumed'); assert.deepEqual(r2.calls, { check: 0, run: 0 })
  fs.rmSync(T.files(base).pointer); fs.rmSync(T.files(base).pointerPin); place(base, ptr())
  const r3 = await fire(base, s); assert.equal(r3.reason, 'pointer-consumed'); assert.equal(s.run, 1)
  for (let i = 1; i <= 4; i++) { // 이 진입점은 횟수 상한을 더하지 않는다(대표님이 새로 둔 포인터마다 1회)
    fs.rmSync(T.files(base).pointer); fs.rmSync(T.files(base).pointerPin); place(base, ptr({ created_at: iso(NOW - 60e3 - i * 1000) }))
    assert.equal((await fire(base, s)).status, 'completed')
  }
  assert.equal(s.run, 5); assert.equal(fs.readdirSync(T.files(base).runs).length, 5)
})

test('already-complete·stopped 도 종결 표시 → 이후 호출 0', async () => {
  for (const st of ['already-complete', 'stopped']) {
    const base = tmp(); place(base, ptr()); const s = spy({ run: { status: st, reason: 'x', dispatched: 0 } })
    const r = await fire(base, s); assert.equal(r.status, st); assert.equal(r.consumed, true)
    const r2 = await fire(base, s); assert.equal(r2.reason, 'pointer-consumed'); assert.equal(s.run, 1); assert.equal(s.check, 1)
  }
})

test('held(대표님 활동 등)는 종결 표시 안 함 → 다음 발화가 같은 정확 선택 경로로 이어 간다', async () => {
  const base = tmp(); place(base, ptr()); let n = 0
  const s = spy({ onRun: () => (++n === 1 ? { status: 'held', reason: 'tick-held:owner-active', dispatched: 1 } : { status: 'completed', reason: 'all-jobs-done', dispatched: 1 }) })
  const r1 = await fire(base, s); assert.equal(r1.status, 'held'); assert.match(r1.reason, /^batch-held:/)
  assert.equal(fs.existsSync(T.files(base).runs), false)
  const r2 = await fire(base, s); assert.equal(r2.status, 'completed'); assert.equal(s.run, 2)
})

test('check 실패·계획 불일치·포인터가 계획보다 오래 유효·check 예외 → run 0', async () => {
  const cases = [
    [{ check: { status: 'held', reason: 'plan-pin-mismatch' } }, 'check-plan-pin-mismatch'],
    [{ check: null }, 'check-failed'],
    [{ check: okCheck({ plan_sha: 'b'.repeat(64) }) }, 'check-plan-mismatch'],
    [{ check: okCheck({ valid_until: iso(NOW + 1800e3) }) }, 'pointer-outlives-plan'],
    [{ check: okCheck({ valid_until: 'garbage' }) }, 'pointer-outlives-plan'],
  ]
  for (const [o, why] of cases) {
    const base = tmp(); place(base, ptr()); const s = spy(o)
    const r = await fire(base, s); assert.equal(r.status, 'held'); assert.equal(r.reason, why); assert.equal(s.check, 1); assert.equal(s.run, 0)
  }
  const base = tmp(); place(base, ptr()); const s = spy(); s.deps.check = async () => { throw new Error('boom') }
  const r = await fire(base, s); assert.equal(r.reason, 'check-failed'); assert.equal(s.run, 0)
})

test('check 와 run 사이 포인터 교체·정지 표지 생성 → run 0', async () => {
  { const base = tmp(); place(base, ptr()); const s = spy({ onCheck: () => { place(base, ptr({ created_at: iso(NOW - 120e3) })) } })
    const r = await fire(base, s); assert.equal(r.reason, 'pointer-changed'); assert.equal(s.run, 0) }
  { const base = tmp(); place(base, ptr()); const s = spy({ onCheck: () => { fs.rmSync(T.files(base).pointerPin) } })
    const r = await fire(base, s); assert.equal(r.reason, 'pointer-changed'); assert.equal(s.run, 0) }
  { const base = tmp(); place(base, ptr()); const s = spy({ onCheck: () => { fs.writeFileSync(path.join(base, 'KILL'), '{}') } })
    const r = await fire(base, s); assert.equal(r.reason, 'stop-marker-before-run'); assert.equal(s.run, 0) }
})

test('동시성: 잠금이 살아 있으면 호출 0, 병렬 발화는 하나만 run', async () => {
  { const base = tmp(); place(base, ptr()); const lk = A.acquireLock(T.files(base).lock); assert.equal(lk.ok, true)
    const s = spy(); const r = await fire(base, s); assert.equal(r.reason, 'concurrent-chain-timer'); noCalls(r, s)
    A.releaseLock(T.files(base).lock, lk.me) }
  { const base = tmp(); place(base, ptr()); let release; const gateP = new Promise((res) => { release = res })
    const s = spy({ onRun: async () => { await gateP; return { status: 'completed', reason: 'all-jobs-done', dispatched: 2 } } })
    const p1 = fire(base, s)
    await new Promise((res) => setImmediate(res)); await new Promise((res) => setImmediate(res))
    const r2 = await fire(base, s); assert.equal(r2.reason, 'concurrent-chain-timer'); assert.deepEqual(r2.calls, { check: 0, run: 0 })
    release(); const r1 = await p1; assert.equal(r1.status, 'completed'); assert.equal(s.run, 1); assert.equal(s.check, 1)
    assert.equal(fs.existsSync(T.files(base).lock), false) }
})

test('run 예외·형식 오류 → stopped 종결(재시도 루프 없음)', async () => {
  const base = tmp(); place(base, ptr()); const s = spy(); s.deps.run = async () => { s.run++; throw new Error('x') }
  const r = await fire(base, s); assert.equal(r.status, 'stopped'); assert.equal(r.reason, 'run-error'); assert.equal(r.consumed, true)
  const base2 = tmp(); place(base2, ptr()); const s2 = spy({ run: 'nope' })
  const r2 = await fire(base2, s2); assert.equal(r2.status, 'stopped'); assert.equal(r2.reason, 'run-result-invalid')
})

test('주입 없음(실제 standing-batch.check): 범위 밖 호스트면 held, run·tick 0', async () => {
  const base = tmp(); place(base, ptr()); let ran = 0
  const r = await T.fire({ enabled: true, base, now: () => NOW, deps: { run: async () => { ran++; return { status: 'completed' } } }, batchOptions: { base, hostname: 'not-the-prod-host' } })
  assert.equal(r.status, 'held'); assert.equal(r.reason, 'check-host-not-allowed'); assert.equal(r.calls.check, 1); assert.equal(ran, 0)
})

test('정적: 일반 tick·승인 생성·셸 실행 경로가 소스에 없다', () => {
  const src = fs.readFileSync(SRC, 'utf8').split('\n').filter((l) => !/^\s*\/\//.test(l)).join('\n')
  assert.doesNotMatch(src, /\.tick\s*\(/); assert.doesNotMatch(src, /\b(approve|revoke|pin)\s*\(/); assert.doesNotMatch(src, /child_process|spawn|exec(Sync|File)?\s*\(/)
  assert.doesNotMatch(src, /process\.env\[(?!ENABLE_ENV\])/) // 환경변수로 경로·해시를 받지 않는다
})

test('CLI: 꺼짐=2, 사용법=2, 켜도 포인터 없는 HOME 이면 idle=0', () => {
  const home = tmp()
  const run = (args, env) => spawnSync(process.execPath, [SRC, ...args], { env: { PATH: process.env.PATH, HOME: home, ...(env || {}) }, encoding: 'utf8' })
  const a = run(['fire']); assert.equal(a.status, 2); assert.equal(JSON.parse(a.stdout).status, 'disabled')
  const b = run(['fire', 'x'], { [T.ENABLE_ENV]: '1' }); assert.equal(b.status, 2)
  const c = run(['fire'], { [T.ENABLE_ENV]: '1' }); assert.equal(c.status, 0); const j = JSON.parse(c.stdout); assert.equal(j.status, 'idle'); assert.deepEqual(j.calls, { check: 0, run: 0 })
})

test('기본 실행기 = 가시 인계 step(MC-HANDOFF-0326): 운영 어댑터는 검증 가능한 연결이 없어 발송 0 — 계획 작업은 예약돼 미처리로 남고 포인터는 소비되지 않는다', async () => {
  const H = require('./visible-handoff.cjs')
  const J1 = 'MC-LIVE-20261214T120000-aaaaaa'; const J2 = 'MC-LIVE-20261214T120000-bbbbbb'; const SID = '11111111-2222-4333-8444-555555555555'
  const base = tmp(); const tx = tmp(); place(base, ptr())
  const check = async () => okCheck({ jobs: [{ seq: 1, request_id: J1, state: 'fresh' }, { seq: 2, request_id: J2, state: 'fresh' }] })
  const r1 = await T.fire({ enabled: true, base, now: () => NOW, deps: { check }, batchOptions: { transcriptsDir: tx } })
  assert.equal(r1.status, 'held'); assert.equal(r1.reason, 'batch-held:target-missing'); assert.deepEqual(r1.calls, { check: 1, run: 1 })
  fs.writeFileSync(path.join(base, 'handoff-target.json'), JSON.stringify({ route: 'MC_DESKTOP', schema: H.TARGET_SCHEMA, session_id: SID }), { mode: 0o600 })
  fs.writeFileSync(path.join(tx, SID + '.jsonl'), [{ type: 'custom-title', customTitle: 'MC_DESKTOP', sessionId: SID }, { type: 'user', sessionId: SID, cwd: H.ROUTES.MC_DESKTOP.cwd, timestamp: iso(NOW - 60e3), message: { content: 'x' } }].map((e) => JSON.stringify(e)).join('\n') + '\n')
  const r2 = await T.fire({ enabled: true, base, now: () => NOW, deps: { check }, batchOptions: { transcriptsDir: tx } })
  assert.equal(r2.status, 'held'); assert.equal(r2.reason, 'batch-held:adapter-unverified:no-verifiable-delivery-channel')
  for (const id of [J1, J2]) { assert.ok(fs.existsSync(path.join(base, 'reserved', id + '.json'))); for (const d of ['handoff/claims', 'handoff/sent', 'claims', 'outcomes']) assert.equal(fs.existsSync(path.join(base, d, id + '.json')), false) }
  assert.equal(fs.existsSync(T.files(base).runs), false)
  // batchOptions 로 기준 폴더·계획을 바꿀 수 없다
  const other = tmp(); const r3 = await T.fire({ enabled: true, base, now: () => NOW, deps: { check }, batchOptions: { transcriptsDir: tx, base: other, plan: { plan_sha: 'b'.repeat(64) } } })
  assert.equal(r3.reason, 'batch-held:adapter-unverified:no-verifiable-delivery-channel'); assert.equal(fs.existsSync(path.join(other, 'reserved')), false)
})
