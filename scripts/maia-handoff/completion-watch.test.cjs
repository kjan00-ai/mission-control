// node --test scripts/maia-handoff/completion-watch.test.cjs — 오프라인 합성 시험(MC-REAL-WATCH-1657).
// MOCK: 스트림 이벤트 배열·프로세스 종료 promise·시계·sleep.  REAL: completion-watch.cjs 전부 + 임시 폴더의 실제 파일(트랜스크립트 폴백, 심볼릭 링크 거부 포함).
// 이 시험은 실제 CLI 를 띄우지 않는다(프로세스 생성 시 즉시 실패하도록 막아 둠). 실제 두 세션 실증은 이 파일 밑 주석의 절차를 따른다.
//
// 단일 안전 실증 절차(이 파일이 하지 않는 것 — 이미 승인된 별도 pilot 호출자가 수행):
//  1) pilot 호출자가 도구 없는 MC 세션 A 를 기동(고유 UUID·invocationId·promptId, 프롬프트에 watch.marker 한 줄 포함)하고, 그 stdout 이벤트 스트림과 종료 promise 를 createWatch(...).observe({events, exited}) 에 넘긴다.
//  2) 관측 결과 status==='completed'(스트림 result=success + 종료코드 0)인 것을 확인한 뒤에만, 같은 pilot 호출자가 이미 승인된 후속 세션 B(도구 없음, 새 UUID)를 기동하고 B 의 스트림도 별도 watch 로 관측한다.
//  3) gapMs(A결과, B결과) 로 A 완료 관측 시각 → B 첫 출력 시각 지연을 잰다. 측정 불가면 사유 코드만 기록(추정·보정 없음). 이 관측기는 워렌을 깨우지 않으며, 깨우기는 별개 승인 대상이다.
'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs'); const os = require('os'); const path = require('path')

const cp = require('child_process')
const CP_ORIG = {}
for (const k of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork']) { CP_ORIG[k] = cp[k]; cp[k] = () => { throw new Error('process-creation-forbidden:' + k) } }
const W = require('./completion-watch.cjs')

const TMP = []
test.after(() => { for (const k of Object.keys(CP_ORIG)) cp[k] = CP_ORIG[k]; for (const d of TMP) fs.rmSync(d, { recursive: true, force: true }) })

const NOW = Date.parse('2026-12-14T08:00:00Z')
const iso = (ms) => new Date(ms).toISOString()
const SID = '11111111-1111-4111-8111-111111111111'
const OTHER = '22222222-2222-4222-8222-222222222222'
const SCOPE = '/home/x/mc-scope'
let seq = 0
const mkClock = () => { const k = { t: NOW, sleeps: [] }; k.now = () => k.t; k.sleep = (ms) => { k.sleeps.push(ms); k.t += ms; return Promise.resolve() }; return k }
const mk = (over, clock) => { const k = clock || mkClock(); const cfg = { taskId: 'MC-T1', promptId: 'prompt-0001', invocationId: 'inv-' + String(++seq).padStart(5, '0'), sessionId: SID, scope: SCOPE, ...(over || {}) }; return { k, cfg, w: W.createWatch(cfg, { now: k.now, sleep: k.sleep }) } }
const init = (o) => ({ type: 'system', subtype: 'init', session_id: SID, cwd: SCOPE, tools: [], ...(o || {}) })
const asst = (text, sid) => ({ type: 'assistant', session_id: sid || SID, message: { content: [{ type: 'text', text }] } })
const res = (o) => ({ type: 'result', subtype: 'success', is_error: false, session_id: SID, ...(o || {}) })

test('stream: init→출력→result(success)+종료 0 = completed, 첫 출력 시각·원문 비노출·wakes_warren=false', async () => {
  const { w } = mk({ toolsCount: 0 })
  const r = await w.observe({ events: [init(), asst('SECRET-TEXT'), res()], exited: Promise.resolve({ code: 0 }) })
  assert.equal(r.status, 'completed'); assert.equal(r.source, 'stream'); assert.equal(r.completes_task, true); assert.equal(r.wakes_warren, false)
  assert.equal(r.exit_observed, true); assert.equal(r.exit_code, 0); assert.ok(r.first_output_at); assert.ok(r.observed_at); assert.ok(r.started_at)
  assert.ok(!JSON.stringify(r).includes('SECRET-TEXT'))
})

test('stream: 취소·오류·성공 뒤 비정상 종료·끝났는데 result 없음은 완료가 아니고, 종료 미관측은 정직하게 표기', async () => {
  const cases = [
    [[init(), res({ subtype: 'error_during_execution', is_error: true })], Promise.resolve({ code: 1 }), 'failed'],
    [[init(), res({ subtype: 'interrupted' })], Promise.resolve({ code: 130 }), 'cancelled'],
    [[init(), asst('x'), res()], Promise.resolve({ code: 2 }), 'failed'],
    [[init(), asst('x')], Promise.resolve({ code: 0 }), 'ended-without-result'],
  ]
  for (const [ev, ex, want] of cases) { const { w } = mk(); assert.equal((await w.observe({ events: ev, exited: ex })).status, want, want) }
  // MC-INTEGRATE-1703: result 는 왔지만 close(종료 코드)를 관측하지 못했다 = 완료가 아니라 observed-unconfirmed(이전에는 completed 로 단정 — 더 엄격한 계약으로 반전).
  const { w } = mk(); const r = await w.observe({ events: [init(), res()] })
  assert.equal(r.status, 'observed-unconfirmed'); assert.equal(r.reason, 'exit-unobserved'); assert.equal(r.exit_observed, false); assert.equal(r.completes_task, false); assert.equal(r.dispatch_eligible, false)
})

test('stream: 귀속 불가는 전부 닫힘(남의 세션·init 전 출력·cwd/도구 불일치·세션 없는 result)', async () => {
  const cases = {
    'foreign-session': [init(), asst('x', OTHER), res()],
    'result-before-init': [res(), init()],
    'output-before-init': [asst('x'), init()],
    'scope-mismatch': [init({ cwd: '/elsewhere' }), res()],
    'tools-mismatch': [init({ tools: ['Bash'] }), res()],
    'event-session-missing': [init(), { type: 'result', subtype: 'success' }],
  }
  for (const [reason, ev] of Object.entries(cases)) { const { w } = mk({ toolsCount: 0 }); const r = await w.observe({ events: ev }); assert.equal(r.status, 'unattributable', reason); assert.equal(r.reason, reason) }
})

test('stream: 멈춘 스트림은 max time 에서 timeout, 같은 관측기·같은 invocationId 의 중복 관측은 억제', async () => {
  const { w } = mk({ maxMs: 5000 })
  const hang = { [Symbol.asyncIterator]() { return { next: () => new Promise(() => {}) } } }
  assert.equal((await w.observe({ events: hang })).status, 'timeout')
  assert.equal((await w.observe({ events: [init(), res()] })).status, 'duplicate-suppressed')
  const a = mk()
  const b = W.createWatch({ ...a.cfg }, { now: a.k.now, sleep: a.k.sleep }) // 같은 invocationId 의 두 번째 관측기
  const touched = { [Symbol.iterator]() { throw new Error('must-not-read') } }
  assert.equal((await b.observe({ events: touched })).status, 'duplicate-suppressed')
})

test('설정 가드: 잘못된 ID·상대경로·상한 초과는 생성 단계에서 거부', () => {
  const base = { taskId: 'MC-T1', promptId: 'prompt-0001', invocationId: 'inv-bad-01', sessionId: SID, scope: SCOPE }
  for (const o of [{ sessionId: 'nope' }, { scope: 'rel/path' }, { scope: '/a/../b' }, { maxMs: 600001 }, { promptId: 'x' }, { transcriptRoot: 'rel' }]) {
    assert.throws(() => W.createWatch({ ...base, ...o }), /watch-config:/)
  }
})

// ---- 트랜스크립트 폴백(실제 임시 파일). 기본 시계 = 시작 후 3초(maxMs 7초 안) ----
const mkRoot = () => { const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cw-'))); TMP.push(d); return d }
const ent = (type, content, ts, o) => ({ type, sessionId: SID, cwd: SCOPE, timestamp: iso(ts), message: type === 'assistant' ? { role: 'assistant', content: [{ type: 'text', text: content }], stop_reason: (o && o.stop) || 'end_turn' } : { role: 'user', content } })
const put = (root, entries, name) => fs.writeFileSync(path.join(root, name || SID + '.jsonl'), entries.map((e) => JSON.stringify(e)).join('\n') + '\n')
const tr = async (entries, clockOffset) => {
  const root = mkRoot(); const k = mkClock(); k.t = NOW + (clockOffset == null ? 3000 : clockOffset)
  const { w } = mk({ transcriptRoot: root, startedAtMs: NOW, maxMs: 7000 }, k)
  put(root, entries(w.marker)); return { r: await w.observe({}), k }
}

test('transcript: 마커 결속된 end_turn = completed, 문장 비노출', async () => {
  const { r } = await tr((m) => [ent('user', m + '\nSECRET-TEXT', NOW + 1000), ent('assistant', 'SECRET-TEXT', NOW + 2500)])
  assert.equal(r.status, 'completed'); assert.equal(r.source, 'transcript'); assert.equal(r.first_output_at, iso(NOW + 2500)); assert.equal(r.completion_at, iso(NOW + 2500)); assert.equal(r.wakes_warren, false)
  assert.ok(!JSON.stringify(r).includes('SECRET-TEXT'))
})

test('transcript: 더 새로운 대표님 프롬프트=superseded, 중단=cancelled, 진행 중=timeout(폴링 간격 ≤2s)', async () => {
  const sup = await tr((m) => [ent('user', m, NOW + 1000), ent('assistant', 'a', NOW + 2000), ent('user', 'do something else', NOW + 2500)])
  assert.equal(sup.r.status, 'superseded-by-owner')
  const can = await tr((m) => [ent('user', m, NOW + 1000), ent('user', '[Request interrupted by user]', NOW + 2000)])
  assert.equal(can.r.status, 'cancelled')
  const inf = await tr((m) => [ent('user', m, NOW + 1000), ent('assistant', 'a', NOW + 2000, { stop: 'tool_use' })], 0)
  assert.equal(inf.r.status, 'timeout'); assert.ok(inf.k.sleeps.length >= 2 && inf.k.sleeps.every((ms) => ms <= W.POLL_MS))
})

test('transcript: 마커 없음·오래된 마커·남의 세션·다른 scope·중복 마커는 닫힘', async () => {
  const none = await tr(() => [ent('user', 'hello', NOW + 1000), ent('assistant', 'a', NOW + 2000)], 0)
  assert.equal(none.r.status, 'unattributable'); assert.equal(none.r.reason, 'marker-not-found')
  const old = await tr((m) => [ent('user', m, NOW - 3600000), ent('assistant', 'a', NOW + 2000)])
  assert.equal(old.r.reason, 'marker-not-fresh')
  const foreign = await tr((m) => [ent('user', m, NOW + 1000), { ...ent('assistant', 'a', NOW + 2000), sessionId: OTHER }])
  assert.equal(foreign.r.reason, 'foreign-session')
  const scope = await tr((m) => [{ ...ent('user', m, NOW + 1000), cwd: '/elsewhere' }, ent('assistant', 'a', NOW + 2000)])
  assert.equal(scope.r.reason, 'scope-mismatch')
  const twice = await tr((m) => [ent('user', m, NOW + 1000), ent('user', m, NOW + 1500), ent('assistant', 'a', NOW + 2000)])
  assert.equal(twice.r.reason, 'duplicate-marker')
})

test('transcript: 심볼릭 링크 거부·파일 없음·소스 없음', async () => {
  const root = mkRoot(); const outside = mkRoot(); put(outside, [ent('user', 'x', NOW)], 'real.jsonl')
  fs.symlinkSync(path.join(outside, 'real.jsonl'), path.join(root, SID + '.jsonl'))
  const k = mkClock(); k.t = NOW + 1000
  const a = mk({ transcriptRoot: root, startedAtMs: NOW, maxMs: 7000 }, k)
  const r1 = await a.w.observe({}); assert.equal(r1.status, 'unattributable'); assert.equal(r1.reason, 'not-regular-file')
  const b = mk({ transcriptRoot: mkRoot(), startedAtMs: NOW, maxMs: 4000 }, mkClock())
  assert.equal((await b.w.observe({})).reason, 'no-file')
  const n = mk(); assert.equal((await n.w.observe({})).reason, 'no-source')
})

test('gapMs: 선행 completed + 후속 첫 출력만 측정, 아니면 사유와 함께 미측정', () => {
  const prior = { status: 'completed', session_id: SID, task_id: 'MC-T1', observed_at: iso(NOW) }
  const succ = { status: 'completed', session_id: OTHER, task_id: 'MC-T2', first_output_at: iso(NOW + 4200) }
  assert.deepEqual(W.gapMs(prior, succ), { measured: true, prior_observed_at: iso(NOW), successor_first_output_at: iso(NOW + 4200), gap_ms: 4200 })
  assert.equal(W.gapMs({ ...prior, status: 'cancelled' }, succ).reason, 'prior-not-completed')
  assert.equal(W.gapMs(prior, { ...succ, first_output_at: null }).reason, 'successor-no-first-output')
  assert.equal(W.gapMs(prior, { ...succ, first_output_at: iso(NOW - 1) }).reason, 'successor-before-prior')
  assert.equal(W.gapMs(prior, { ...succ, session_id: SID, task_id: 'MC-T1' }).reason, 'not-two-sessions')
})

// ============ MC-INTEGRATE-1703: 결정적 시간 제어 + 관측/발진 허가 분리 ============
// 수동 타이머: sleep 은 advance 로만 풀린다(시간이 흐르지 않으면 만료 없음). cancel 된 타이머는 풀리지 않는다.
const flush = () => new Promise((r) => setImmediate(r))
const mkTimerClock = () => {
  const k = { t: NOW, timers: [], created: 0, cancelled: 0 }
  k.now = () => k.t
  k.sleep = (ms) => { k.created++; let res; const p = new Promise((r) => { res = r }); const tm = { at: k.t + ms, res, live: true }; k.timers.push(tm); p.cancel = () => { if (tm.live) { tm.live = false; k.cancelled++ } }; return p }
  k.pending = () => k.timers.filter((x) => x.live).length
  k.advance = async (ms) => { k.t += ms; for (const tm of k.timers) if (tm.live && tm.at <= k.t) { tm.live = false; tm.res() } await flush() }
  return k
}
const pushable = () => { // 비동기 소스: push 로만 값이 도착한다
  const q = []; let wait = null; let ended = false
  const it = { next() { if (q.length) return Promise.resolve({ done: false, value: q.shift() }); if (ended) return Promise.resolve({ done: true, value: undefined }); return new Promise((r) => { wait = r }) }, return() { return Promise.resolve({ done: true, value: undefined }) } }
  return { events: { [Symbol.asyncIterator]() { return it } }, push(v) { if (wait) { const w = wait; wait = null; w({ done: false, value: v }) } else q.push(v) }, end() { ended = true; if (wait) { const w = wait; wait = null; w({ done: true, value: undefined }) } } }
}
const ACK = 'MAIA-ACK MC-T1'
const mkb = (over) => {
  const k = mkTimerClock()
  const cfg = { taskId: 'MC-T1', promptId: 'prompt-0001', invocationId: 'inv-' + String(++seq).padStart(5, '0'), sessionId: SID, scope: SCOPE, toolsCount: 0, ack: ACK, ...(over || {}) }
  return { k, cfg, w: W.createWatch(cfg, { now: k.now, sleep: k.sleep }), bind: { taskId: cfg.taskId, promptId: cfg.promptId, sessionId: cfg.sessionId } }
}
const good = () => [init(), asst(ACK), res({ result: ACK })]
const runB = async (ev, exited, over, noBind) => { const t = mkb(over); return t.w.observe({ events: ev, exited, ...(noBind ? {} : { binding: t.bind }) }) }
const ok0 = () => Promise.resolve({ code: 0 })

test('watchdog: 비동기 스트림에서 값이 먼저 오면 타이머는 단 1개만 만들어지고 끝나면 취소된다(completed + 발진 허가)', async () => {
  const { k, w, bind } = mkb(); const s = pushable()
  const p = w.observe({ events: s.events, exited: ok0(), binding: bind })
  await flush(); assert.equal(k.created, 1); assert.equal(k.pending(), 1)
  for (const e of good()) s.push(e)
  const r = await p
  assert.equal(r.status, 'completed'); assert.equal(r.completes_task, true); assert.equal(r.dispatch_eligible, true); assert.equal(r.dispatch_block, null); assert.equal(r.first_output_exact, true); assert.equal(r.bound, true)
  assert.equal(k.created, 1); assert.equal(k.cancelled, 1); assert.equal(k.pending(), 0)
})

test('watchdog: 멈춘 비동기 스트림은 시간이 흘러야만 timeout(그 전에는 만료 없음), 타이머는 1개', async () => {
  const { k, w } = mkb({ maxMs: 5000 }); const s = pushable()
  const p = w.observe({ events: s.events }); let settled = false; p.then(() => { settled = true })
  await flush(); assert.equal(k.pending(), 1)
  await k.advance(4999); assert.equal(settled, false)
  await k.advance(1)
  const r = await p
  assert.equal(r.status, 'timeout'); assert.equal(r.reason, 'max-time'); assert.equal(r.dispatch_eligible, false); assert.equal(k.created, 1); assert.equal(k.pending(), 0)
})

test('dispatch_eligible: 진짜 result + 첫 출력 정확 ACK + 종료 코드 0 확인 + binding 일치가 모두 있어야만 true', async () => {
  const yes = await runB(good(), ok0()); assert.equal(yes.dispatch_eligible, true)
  const blank = await runB([init(), asst('  '), asst(ACK), res()], ok0()); assert.equal(blank.dispatch_eligible, true) // blank 출력은 첫 출력으로 세지 않는다
  const cases = [
    ['binding-missing', await runB(good(), ok0(), null, true), 'completed'],
    ['ack-not-configured', await runB(good(), ok0(), { ack: undefined }), 'completed'],
    ['first-output-not-exact', await runB([init(), asst('MAIA-ACK MC-OTHER'), res()], ok0()), 'completed'],
    ['first-output-not-exact', await runB([init(), asst('hello'), asst(ACK), res()], ok0()), 'completed'], // 첫 텍스트가 ACK 가 아니면 뒤에 ACK 가 와도 불허
    ['first-output-not-exact', await runB([init(), asst(ACK), res({ result: 'something else' })], ok0()), 'completed'],
    ['not-completed', await runB(good(), undefined), 'observed-unconfirmed'],
    ['not-completed', await runB(good(), Promise.resolve({ code: 1 })), 'failed'],
    ['not-completed', await runB(good(), Promise.resolve({ code: null, signal: 'SIGTERM' })), 'failed'],
    ['not-completed', await runB(good(), Promise.resolve({})), 'failed'],
    ['not-completed', await runB(good(), Promise.reject(new Error('x'))), 'failed'],
    ['not-completed', await runB([init(), asst(ACK)], ok0()), 'ended-without-result'],
  ]
  for (const [block, r, status] of cases) { assert.equal(r.status, status, block + '/' + status); assert.equal(r.dispatch_eligible, false, block); assert.equal(r.dispatch_block, block, status) }
  assert.equal((await runB(good(), Promise.reject(new Error('x')))).reason, 'exit-error')
})

test('종료(close)가 끝내 오지 않으면 감시 타이머 만료 후 observed-unconfirmed(절대 completed 아님)', async () => {
  const t = mkb({ maxMs: 3000 })
  const p = t.w.observe({ events: good(), exited: new Promise(() => {}), binding: t.bind })
  await flush(); assert.equal(t.k.pending(), 1)
  await t.k.advance(3000)
  const r = await p
  assert.equal(r.status, 'observed-unconfirmed'); assert.equal(r.reason, 'exit-unobserved'); assert.equal(r.exit_observed, false); assert.equal(r.completes_task, false); assert.equal(r.dispatch_eligible, false)
})

test('binding 불일치는 스트림을 읽기 전에 닫힘, 대표님 직접 프롬프트·중단은 이후 result 보다 우선', async () => {
  const t = mkb(); const touched = { [Symbol.iterator]() { throw new Error('must-not-read') } }
  const r = await t.w.observe({ events: touched, binding: { ...t.bind, taskId: 'MC-OTHER' } })
  assert.equal(r.status, 'unattributable'); assert.equal(r.reason, 'binding-mismatch'); assert.equal(r.dispatch_eligible, false)
  const user = (text) => ({ type: 'user', session_id: SID, message: { content: text } })
  const sup = await runB([init(), asst(ACK), user('do something else'), res({ result: ACK })], ok0()); assert.equal(sup.status, 'superseded-by-owner'); assert.equal(sup.dispatch_eligible, false)
  const can = await runB([init(), user('[Request interrupted by user]'), res({ result: ACK })], ok0()); assert.equal(can.status, 'cancelled')
  const tool = { type: 'user', session_id: SID, message: { content: [{ type: 'tool_result', content: 'x' }] } }
  assert.equal((await runB([init(), asst(ACK), tool, res({ result: ACK })], ok0())).status, 'completed') // 도구 결과 user 이벤트는 대표님 활동이 아니다
})

test('transcript end_turn 은 관측일 뿐: completed 로 보고되어도 completes_task=false · dispatch_eligible=false', async () => {
  const { r } = await tr((m) => [ent('user', m, NOW + 1000), ent('assistant', ACK, NOW + 2500)])
  assert.equal(r.status, 'completed'); assert.equal(r.source, 'transcript'); assert.equal(r.completes_task, false); assert.equal(r.dispatch_eligible, false); assert.equal(r.dispatch_block, 'transcript-observation-only')
})

test('설정 가드: ack 는 한 줄·공백 없는 비어 있지 않은 문자열만', () => {
  const base = { taskId: 'MC-T1', promptId: 'prompt-0001', invocationId: 'inv-ack-001', sessionId: SID, scope: SCOPE }
  for (const ack of ['', ' x', 'x ', 'a\nb', 5]) assert.throws(() => W.createWatch({ ...base, ack }), /watch-config:ack/)
})

test('정적 가드: 관측기 소스에 프로세스·셸·네트워크·환경변수·쓰기 API 가 없다', () => {
  const src = fs.readFileSync(path.join(__dirname, 'completion-watch.cjs'), 'utf8')
  for (const re of [/child_process/, /\bspawn|\bexec\w*\(/, /require\(['"](net|http|https|dgram|tls|worker_threads)['"]\)/, /process\.env/, /writeFile|appendFile|unlink|rename|mkdir|createWriteStream|rmSync|copyFile/]) assert.ok(!re.test(src), String(re))
})
