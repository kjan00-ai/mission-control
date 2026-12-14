// MC-INTEGRATE-1703 — 유한·이식 가능한 로컬 체인 컨트롤러(후보 파일, 의존성 주입 전용).
// 검증된 관측기(completion-watch)와 기존 approved-bridge 위에 얹힌 얇은 조정층이다. 새 프로세스 기동기·OS 서비스·타이머 배선·상태/큐 파일 접근이 없다.
// 모든 외부 접점(시계·타이머·저장소·실행기·읽기 포트)은 deps 로 주입된다. 이 파일은 파일·프로세스·네트워크·환경변수·셸·GitHub·배포를 건드리지 않는다.
//
// 하는 일(고정·유한):
//   · 사전 승인된 MC 체인 하나 "전체"(시작 작업 C1 + 후속 최대 2개)를 task/spec/commit/scope 에 핀(pin)으로 못 박고, 그 안의 작업만 시작한다. 큐 탐색·다음 작업 추측 폴백 없음.
//   · 시작은 같은 작업·같은 세션의 "진짜 첫 출력이 고정 ACK 와 정확히 같음"(approved-bridge.observeStart)을 실제 스트림에서 잡을 때만 시작으로 인정한다.
//   · C(k) 성공 = 관측기의 dispatch_eligible(진짜 result + 첫 출력 정확 ACK + 확인된 종료 코드 0 + binding 일치) AND 독립 검증된 완료(검증서) AND(체인이 정확히 명시한 L2 정책) 일 때만
//     C(k+1) 발진을 approved-bridge.step 에 맡긴다. 실패·불명(close 없음·result 없음·종료 코드 불명·타임아웃·귀속 불가)은 즉시 멈춘다. 숨은 재시도 없음.
//   · 관측(watch)과 발진 허가(bridge/정책)는 분리된다. 트랜스크립트 end_turn 은 관측일 뿐이라 이 컨트롤러는 그것만으로 발진하지 않는다(스트림 + 종료 코드 필수).
//   · 대표님 직접 활동·취소가 이긴다: ownerGate 불가/취소 신호/관측 취소 = 멈춤. 시작 전·후속 발진 전에 매번 확인한다.
//   · 내구성 claim 은 독점 생성(store.claim): 실행 1회(run) + 시작 작업(job) + 후속 링크(bridge 가 link/succ). 같은 pin 은 다시 실행되지 않는다(재생·재시작 = already-claimed).
//   · 읽기 포트는 구성 시점에 함수 참조를 복사해 얼린다(이후 ports 객체를 바꿔도 영향 없음). 체인·pin 도 깊은 복사 후 동결.
//   · 감시는 실행 전체에 취소 가능한 타이머 1개(deadline) + 관측당 1개(watch). 시계 추정 없음.
//
// 안 하는 일: 활성화(activated 는 항상 false), 임의 프롬프트·권한 설정·도구(카탈로그의 무변경·도구 없음 spec 만 허용), 워렌 깨우기(wakes_warren 항상 false), 다른 프로젝트.
//
// 실제 통합이 필요한 것은 REAL_INTEGRATION_NEEDS 에 목록으로만 있다 — 시험은 전부 합성(fixture)이며 실제 CLI·git·저장소·검증기를 쓰지 않는다.
'use strict'
const path = require('path')
const { StringDecoder } = require('string_decoder')
const Bridge = require('./approved-bridge.cjs')
const W = require('./completion-watch.cjs')
const A = require('./autopilot.cjs')
const B = require('./handoff-bus.cjs')

const PROJECT = 'MC'
const PIN_SCHEMA = 'maia.local-chain.pin.v1'
const CLAIM_SCHEMA = 'maia.local-chain.claim.v1'
const MAX_FOLLOWUPS = 2 // 고정 상한: 시작 작업 1 + 후속 최대 2
const MAX_DEADLINE_MS = 10 * 60 * 1000
const DEFAULT_DEADLINE_MS = 5 * 60 * 1000
const DEFAULT_STAGE_MS = 2 * 60 * 1000
const MAX_LINE_CHARS = 1024 * 1024
const MAX_STREAM_CHARS = 4 * 1024 * 1024
const MAX_BUFFERED_EVENTS = 1000
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const CANCELLED = Symbol('cancelled')

// 실제 운영 통합이 따로 필요한 것(이 파일·시험은 계약과 fail-safe 만 증명한다).
const REAL_INTEGRATION_NEEDS = Object.freeze([
  'launcher: 실제 검토된 Claude CLI 기동기가 "이미 만들어진 child 스트림"(fromChildStream) 또는 A.launch 기록(fromLaunchRecord)을 돌려주는 얇은 래퍼 — 이 파일은 기동하지 않는다',
  'fromLaunchRecord 는 종료 후 요약 기록에서 합성한 이벤트다(실시간 ACK 캡처 아님). 실제 증거 등급은 fromChildStream 이 더 강하다',
  'ports.readHead / verifyCommit: 실제 git HEAD 읽기·커밋 확인(읽기 전용 검토 포트)',
  'ports.verifyCompletion: 실제 독립 검증기(작성자와 다른 주체)가 만든 검증서(ATT 형식). 합성 검증서는 증거가 아니다',
  'ports.isVetoed: 실제 거부권 원천',
  'ports.ownerGate: 실제 대표님 활동 게이트 연결(연동은 소유자 파일 쪽 별도 작업)',
  'ports.readReceipt / verifyReceipt: require-l2 링크가 있을 때 실제 워렌 L2 영수증 읽기·검증',
  'store: 활성 큐·pin 과 분리된 안전한 내구성 claim 저장소(독점 생성) — 실제 폴더 선정은 별도 승인',
  'sleep: 실제 취소 가능 타이머(W.timerSleep) 주입',
  'chain/pin 승인: 대표님 승인 기록에 해당하는 pin·체인 sha 의 실제 등재(활성화는 별개 승인)',
])

const isObj = (o) => !!o && typeof o === 'object' && !Array.isArray(o)
const keysOf = (o) => Object.keys(o).sort().join()
const clone = (o) => JSON.parse(JSON.stringify(o))
const deepFreeze = (o) => { if (o && typeof o === 'object' && !Object.isFrozen(o)) { Object.freeze(o); for (const k of Object.keys(o)) deepFreeze(o[k]) } return o }
const fill = (t, task) => t.split('{TASK}').join(task)
const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k)

const PIN_KEYS = ['chain_id', 'chain_sha', 'commit', 'project', 'schema', 'scope', 'start'].join()
const START_KEYS = ['session_id', 'spec_id', 'spec_sha', 'task_id'].join()
const SPEC_KEYS = ['project', 'session_id', 'spec_id', 'spec_sha', 'task_id'].join()

// ---- 체인 순서 · pin 검증(전부 닫힘) ----
function linearLinks(chain) {
  const byPred = new Map(chain.links.map((l) => [l.pred_task_id, l]))
  const succs = new Set(chain.links.map((l) => l.succ_task_id))
  const root = chain.links.find((l) => !succs.has(l.pred_task_id))
  const order = []; let cur = root
  while (cur) { order.push(cur); cur = byPred.get(cur.succ_task_id) }
  return order
}
function validatePin(pin, chain, chainSha) {
  if (!isObj(pin) || keysOf(pin) !== PIN_KEYS) return 'pin-invalid'
  if (pin.schema !== PIN_SCHEMA || pin.project !== PROJECT) return 'pin-scope'
  const cv = Bridge.validateChain(chain); if (cv) return cv
  if (chain.links.length > MAX_FOLLOWUPS) return 'chain-too-long'
  if (typeof chainSha !== 'string' || !B.RE.sha.test(chainSha) || Bridge.sha(chain) !== chainSha || pin.chain_sha !== chainSha) return 'chain-sha-mismatch'
  if (pin.chain_id !== chain.chain_id) return 'chain-id-mismatch'
  if (typeof pin.commit !== 'string' || !B.RE.commit.test(pin.commit)) return 'pin-commit'
  if (typeof pin.scope !== 'string' || !path.isAbsolute(pin.scope) || path.normalize(pin.scope) !== pin.scope || (pin.scope !== '/' && pin.scope.endsWith('/'))) return 'pin-scope-path'
  const s = pin.start
  if (!isObj(s) || keysOf(s) !== START_KEYS) return 'pin-start-invalid'
  if (typeof s.task_id !== 'string' || !B.RE.task.test(s.task_id) || typeof s.session_id !== 'string' || !UUID_RE.test(s.session_id)) return 'pin-start-invalid'
  if (typeof s.spec_id !== 'string' || !has(A.CATALOG, s.spec_id) || A.CATALOG[s.spec_id].project !== PROJECT || s.spec_sha !== A.specSha(s.spec_id)) return 'pin-start-spec'
  const order = linearLinks(chain)
  if (order[0].pred_task_id !== s.task_id) return 'pin-start-not-chain-root'
  if (order.some((l) => l.succ_session_id === s.session_id)) return 'pin-session-reuse'
  for (const l of order) if (!has(l, 'pred_l2_policy')) return 'link-policy-implicit' // L2 정책은 체인(sha 로 고정)에 정확히 명시되어야 한다
  for (const id of [s.spec_id, ...order.map((l) => l.succ_spec_id)]) { const sp = A.CATALOG[id]; if (!sp || sp.noop !== true || sp.tools !== '') return 'spec-not-tool-free' }
  return null
}

// ---- 재생 가능한 tee: 브리지가 첫 출력을 읽고 반환해도 원본 스트림을 닫지 않고, 관측기가 처음부터 다시 읽는다 ----
function tee(events) {
  if (events == null || (typeof events[Symbol.asyncIterator] !== 'function' && typeof events[Symbol.iterator] !== 'function')) return null
  let it; try { it = typeof events[Symbol.asyncIterator] === 'function' ? events[Symbol.asyncIterator]() : events[Symbol.iterator]() } catch (e) { return null }
  const buf = []; let ended = false; let failed = false; let busy = null
  const pullOne = async () => {
    try {
      if (buf.length >= MAX_BUFFERED_EVENTS) { failed = true; ended = true; return }
      const r = await it.next()
      if (!r || r.done) ended = true; else buf.push(r.value)
    } catch (e) { failed = true; ended = true }
  }
  const pull = async (i) => {
    while (buf.length <= i && !ended) {
      if (!busy) busy = pullOne().then(() => { busy = null })
      await busy
    }
  }
  const reader = () => ({
    [Symbol.asyncIterator]() {
      let i = 0
      return {
        async next() { await pull(i); if (i < buf.length) return { done: false, value: buf[i++] }; if (failed) throw new Error('stream-error'); return { done: true, value: undefined } },
        async return() { return { done: true, value: undefined } }, // 읽기 쪽 조기 종료는 원본을 닫지 않는다
      }
    },
  })
  const close = () => { try { const r = typeof it.return === 'function' ? it.return() : null; if (r && typeof r.catch === 'function') r.catch(() => {}) } catch (e) { /* 정리 실패는 무시 */ } }
  return { reader, close }
}

// ---- 어댑터(실행기 쪽에서 쓰는 순수 변환기 — 기동하지 않는다) ----
// fromChildStream(child): 호출자가 이미 만든 자식 프로세스 객체({ stdout: 비동기 이터러블(청크), on(event, fn), kill?(sig) })를 { events, exited, abort } 로 바꾼다.
//   stdout 줄 단위 JSON(NDJSON)만 파싱, 줄·총량 상한, JSON 아닌 줄은 건너뜀. exited 는 'close' 의 (code, signal) — 어댑터는 반드시 스트림을 읽기 전에(자식 생성 직후 동기적으로) 만들어야 close 를 놓치지 않는다.
function fromChildStream(child) {
  if (!child || !child.stdout || typeof child.stdout[Symbol.asyncIterator] !== 'function' || typeof child.on !== 'function') throw new Error('child-stream:invalid')
  const exited = new Promise((resolve) => {
    child.on('close', (code, signal) => resolve({ code: Number.isInteger(code) ? code : null, signal: signal || null }))
    child.on('error', () => resolve({ error: true }))
  })
  async function* gen() {
    const dec = new StringDecoder('utf8')
    let buf = ''; let total = 0
    for await (const chunk of child.stdout) {
      const s = typeof chunk === 'string' ? chunk : Buffer.isBuffer(chunk) ? dec.write(chunk) : null
      if (s == null) throw new Error('child-stream:chunk')
      total += s.length; if (total > MAX_STREAM_CHARS) throw new Error('child-stream:too-large')
      buf += s
      let i
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1)
        if (line.length > MAX_LINE_CHARS) throw new Error('child-stream:line-too-long')
        if (!line.trim()) continue
        let j; try { j = JSON.parse(line) } catch (e) { continue }
        yield j
      }
      if (buf.length > MAX_LINE_CHARS) throw new Error('child-stream:line-too-long')
    }
    const tail = buf + dec.end()
    if (tail.trim()) { let j = null; try { j = JSON.parse(tail) } catch (e) { j = null } if (j !== null) yield j }
  }
  return { events: gen(), exited, abort: () => { try { if (typeof child.kill === 'function') child.kill('SIGTERM') } catch (e) { /* 중단 실패는 무시 */ } }, provenance: 'child-stream' }
}
// fromLaunchRecord(recordPromise, o): A.launch 가 돌려주는 종료 후 요약 기록 → 합성 이벤트. 기록이 보증한 것(init 세션·도구 수, ACK 정확 출력, result 의 세션·ACK 일치, 종료 코드)만 이벤트로 만들고
//   나머지는 만들지 않는다(자연스럽게 비완료로 닫힘). 실시간 스트림이 아니므로 증거 등급이 낮다(REAL_INTEGRATION_NEEDS 참조). o = { sessionId, scope, ack, toolsCount, abort? }.
function fromLaunchRecord(recordPromise, o) {
  if (!isObj(o) || typeof o.sessionId !== 'string' || typeof o.scope !== 'string' || typeof o.ack !== 'string' || !Number.isInteger(o.toolsCount) || o.toolsCount < 0) throw new Error('launch-record:invalid-options')
  let rec = null
  const settled = Promise.resolve(recordPromise).then((r) => { rec = isObj(r) ? r : null }, () => { rec = null })
  async function* gen() {
    await settled
    const r = rec
    if (!r || !isObj(r.init) || r.init.session_id !== o.sessionId || r.init.tools_count !== o.toolsCount) return
    yield { type: 'system', subtype: 'init', session_id: o.sessionId, cwd: o.scope, tools: new Array(o.toolsCount).fill('tool') }
    if (!isObj(r.output) || r.output.kind !== 'ack-exact') return
    yield { type: 'assistant', session_id: o.sessionId, message: { content: [{ type: 'text', text: o.ack }] } }
    if (!isObj(r.result) || r.fail) return
    yield { type: 'result', subtype: String(r.result.subtype || ''), is_error: r.result.is_error === true, session_id: r.result.session_ok === true ? o.sessionId : undefined, result: r.result.ack_ok === true ? o.ack : '(ack-mismatch)' }
  }
  const exited = settled.then(() => (rec && Number.isInteger(rec.exit_code) ? { code: rec.exit_code } : { error: true }))
  return { events: gen(), exited, abort: typeof o.abort === 'function' ? o.abort : undefined, provenance: 'launch-record' }
}

// ---- 컨트롤러 ----
// deps: {
//   chain, chainSha, pin          — 승인된 체인(approved-bridge 형식, 후속 ≤2, 링크마다 pred_l2_policy 명시)·sha·pin(PIN_SCHEMA)
//   now()                         — 현재 ms(필수, Date 직접 호출 없음)
//   sleep(ms)                     — 취소 가능 타이머 주입(필수; 실제는 W.timerSleep, 시험은 수동 타이머)
//   ports: { readHead(), verifyCommit(c), ownerGate(), isVetoed(q), verifyCompletion(completion, ctx), readReceipt(q), verifyReceipt(r) } — 전부 필수, 구성 시점에 얼려 복사
//   store: { claim(key, rec)→bool(독점), read(key), put(key, rec)→bool(독점) }
//   launcher: { start({project,task_id,session_id,spec_id,spec_sha}) → { events, exited?, abort? } } — ID 만 받는다(프롬프트·명령 없음). fromChildStream/fromLaunchRecord 결과를 돌려주면 된다
//   deadlineMs?(≤10분) stageMs?(≤W.HARD_MAX_MS) cancelSignal?({aborted, addEventListener?})
// }
let instanceSeq = 0 // 관측기 invocationId 유일화(프로세스 안)
function createLocalChain(deps) {
  const d = deps || {}
  const need = (cond, code) => { if (!cond) throw new Error('local-chain-config:' + code) }
  need(isObj(d.ports), 'ports')
  const PORT_NAMES = ['readHead', 'verifyCommit', 'ownerGate', 'isVetoed', 'verifyCompletion', 'readReceipt', 'verifyReceipt']
  for (const k of PORT_NAMES) need(typeof d.ports[k] === 'function', 'port-' + k)
  need(typeof d.now === 'function', 'dep-now'); need(typeof d.sleep === 'function', 'dep-sleep')
  need(isObj(d.store) && ['claim', 'read', 'put'].every((k) => typeof d.store[k] === 'function'), 'store')
  need(isObj(d.launcher) && typeof d.launcher.start === 'function', 'launcher')
  const pe = validatePin(d.pin, d.chain, d.chainSha); need(!pe, pe)
  const deadlineMs = d.deadlineMs == null ? DEFAULT_DEADLINE_MS : d.deadlineMs
  const stageMs = d.stageMs == null ? DEFAULT_STAGE_MS : d.stageMs
  need(Number.isInteger(deadlineMs) && deadlineMs >= 1 && deadlineMs <= MAX_DEADLINE_MS, 'deadlineMs')
  need(Number.isInteger(stageMs) && stageMs >= 1 && stageMs <= W.HARD_MAX_MS, 'stageMs')
  need(d.cancelSignal == null || (typeof d.cancelSignal === 'object' && 'aborted' in d.cancelSignal), 'cancelSignal')

  // 구성 시점 스냅샷(이후 원본이 바뀌어도 영향 없음)
  const chain = deepFreeze(clone(d.chain)); const pin = deepFreeze(clone(d.pin)); const chainSha = d.chainSha
  const P = Object.freeze(Object.fromEntries(PORT_NAMES.map((k) => [k, d.ports[k].bind(d.ports)])))
  const store = Object.freeze({ claim: d.store.claim.bind(d.store), read: d.store.read.bind(d.store), put: d.store.put.bind(d.store) })
  const realStart = d.launcher.start.bind(d.launcher)
  const nowFn = d.now; const sleep = d.sleep; const cancelSignal = d.cancelSignal || null
  const isCancelled = () => !!(cancelSignal && cancelSignal.aborted)

  const order = linearLinks(chain)
  const jobs = [{ idx: 0, role: 'start', task_id: pin.start.task_id, session_id: pin.start.session_id, spec_id: pin.start.spec_id, spec_sha: pin.start.spec_sha, next: order[0] }]
  order.forEach((l, i) => jobs.push({ idx: i + 1, role: 'followup', task_id: l.succ_task_id, session_id: l.succ_session_id, spec_id: l.succ_spec_id, spec_sha: l.succ_spec_sha, next: order[i + 1] || null }))
  const jobByTask = new Map(jobs.map((j) => [j.task_id, j]))
  const ackOf = (j) => fill(A.CATALOG[j.spec_id].ack, j.task_id)
  const toolsOf = (j) => (A.CATALOG[j.spec_id].tools === '' ? 0 : A.CATALOG[j.spec_id].tools.split(',').length)
  const specOf = (j) => ({ project: PROJECT, task_id: j.task_id, session_id: j.session_id, spec_id: j.spec_id, spec_sha: j.spec_sha })
  const plan = deepFreeze({ chain_id: chain.chain_id, chain_sha: chainSha, commit: pin.commit, scope: pin.scope, max_followups: MAX_FOLLOWUPS, deadline_ms: deadlineMs, stage_ms: stageMs,
    jobs: jobs.map((j) => ({ idx: j.idx, role: j.role, task_id: j.task_id, session_id: j.session_id, spec_id: j.spec_id, spec_sha: j.spec_sha, l2_policy: j.next ? Bridge.policyOf(j.next) : null })) })

  let ran = false; let closed = false
  const handles = new Map(); const launching = new Set(); const attCache = new Map()
  const abortJob = (task) => { const hd = handles.get(task); if (!hd || hd.aborted) return; hd.aborted = true; try { if (typeof hd.h.abort === 'function') hd.h.abort() } catch (e) { /* 중단 실패는 무시 */ } hd.t.close() }
  const abortAll = () => { for (const task of handles.keys()) abortJob(task) }

  // pin 된 작업만 시작하는 실행기 래퍼(브리지·시작 작업 공용). 스펙이 pin 과 한 글자라도 다르면 시작하지 않는다.
  const wrappedLauncher = {
    start: async (spec) => {
      if (closed) throw new Error('run-closed')
      const job = isObj(spec) && keysOf(spec) === SPEC_KEYS ? jobByTask.get(spec.task_id) : null
      if (!job || spec.project !== PROJECT || spec.session_id !== job.session_id || spec.spec_id !== job.spec_id || spec.spec_sha !== job.spec_sha) throw new Error('spec-not-pinned')
      if (launching.has(job.task_id)) throw new Error('already-launched') // 같은 작업은 한 번만
      launching.add(job.task_id)
      const h = await realStart(clone(spec))
      if (isObj(h) && h.exited && typeof h.exited.then === 'function') h.exited.then(null, () => {}) // 관측기가 붙기 전 거부가 미처리 거부로 새지 않게(관측은 별도로 같은 promise 를 구독한다)
      const t = isObj(h) ? tee(h.events) : null
      if (closed || !t) { try { if (isObj(h) && typeof h.abort === 'function') h.abort() } catch (e) { /* 무시 */ } throw new Error(closed ? 'run-closed' : 'launcher-events-invalid') }
      handles.set(job.task_id, { h, t, aborted: false })
      return { events: t.reader(), abort: () => abortJob(job.task_id) }
    },
  }

  const bridge = Bridge.createBridge({
    chain, chainSha, now: () => nowFn(),
    ownerGate: async () => (isCancelled() ? { ok: false, reason: 'cancelled-by-owner' } : P.ownerGate()),
    readReceipt: (q) => P.readReceipt(clone(q)),
    verifyReceipt: (r) => P.verifyReceipt(r),
    verifyCommit: async (commit) => commit === pin.commit && (await P.readHead()) === pin.commit && (await P.verifyCommit(commit)) === true,
    verifyCompletion: async (c, ctx) => { const a = ctx && attCache.get(ctx.completion_sha); return a ? clone(a) : null }, // 컨트롤러가 이미 독립 검증한 바로 그 검증서(같은 완료 해시)만 되돌려 준다
    isVetoed: (q) => P.isVetoed(clone(q)),
    store, launcher: wrappedLauncher,
  })

  const pickWatch = (r) => ({ status: r.status, reason: r.reason == null ? null : r.reason, source: r.source, exit_observed: r.exit_observed, exit_code: r.exit_code, result_success: r.result_success,
    first_output_exact: r.first_output_exact, bound: r.bound, completes_task: r.completes_task, dispatch_eligible: r.dispatch_eligible, dispatch_block: r.dispatch_block })

  async function run() {
    const stages = []
    const repOf = (job) => { const r = { task_id: job.task_id, session_id: job.session_id, role: job.role, launched: false, ack_captured: false, watch: null, verification: 'n/a', dispatch_to_next: 'n/a', bridge: null }; stages.push(r); return r }
    const runKey = 'run-' + Bridge.sha({ k: 'run', chain_sha: chainSha, commit: pin.commit, start: pin.start }).slice(0, 40)
    let claimed = false
    let runWd = null; let cc = null
    const finish = async (status, reason, extra) => {
      if (runWd) runWd.cancel()
      if (cc) cc.off()
      closed = true
      if (claimed) { try { await store.put(runKey + '.result', { outcome: status, reason: String(reason).slice(0, 96), at: B.utcNow(nowFn()) }) } catch (e) { /* 결과 기록 실패는 무시: claim 이 재실행을 막는다 */ } }
      return Object.assign({ status, reason, stages, run_key: runKey, activated: false, wakes_warren: false, queue_used: false, chain_id: chain.chain_id, chain_sha: chainSha, commit: pin.commit,
        real_integration_needed: REAL_INTEGRATION_NEEDS }, extra || {})
    }
    if (ran) return { status: 'rejected', reason: 'run-called-twice', stages, activated: false, wakes_warren: false, queue_used: false, real_integration_needed: REAL_INTEGRATION_NEEDS }
    ran = true
    let t0; try { t0 = nowFn() } catch (e) { t0 = NaN }
    if (!Number.isFinite(t0)) return finish('rejected', 'clock-invalid')
    const deadlineAt = t0 + deadlineMs
    runWd = W.watchdog(sleep, deadlineMs) // 실행 전체에 취소 가능한 타이머 1개
    cc = (() => {
      if (!cancelSignal) return { p: new Promise(() => {}), off() {} }
      if (cancelSignal.aborted) return { p: Promise.resolve(CANCELLED), off() {} }
      let handler
      const p = new Promise((res) => { handler = () => res(CANCELLED); if (typeof cancelSignal.addEventListener === 'function') cancelSignal.addEventListener('abort', handler, { once: true }) })
      return { p, off() { try { if (typeof cancelSignal.removeEventListener === 'function') cancelSignal.removeEventListener('abort', handler) } catch (e) { /* 무시 */ } } }
    })()

    // 포트 호출: 예외·멈춤·취소가 모두 닫힌 결과로 돌아온다 → { v } | { stop } | { err }
    const port = async (fn, ...args) => {
      let r
      try { r = await Promise.race([Promise.resolve().then(() => fn(...args)), runWd.p, cc.p]) } catch (e) { return { err: true } }
      if (r === W.TIMEOUT) return { stop: 'deadline' }
      if (r === CANCELLED) return { stop: 'cancelled-by-owner' }
      return { v: r }
    }
    const stopRes = (s) => { abortAll(); return finish(s === 'deadline' ? 'unknown' : 'stopped', s) }
    // 시작·발진 전 공통 점검(읽기 전용): 취소 → HEAD 가 pin 과 같음 → 대표님 활동 없음
    const pre = async () => {
      if (isCancelled()) return 'cancelled-by-owner'
      const h = await port(P.readHead); if (h.stop) return h.stop; if (h.err || h.v !== pin.commit) return 'head-moved'
      const o = await port(P.ownerGate); if (o.stop) return o.stop; if (o.err || !isObj(o.v) || o.v.ok !== true) return 'owner-active'
      return null
    }

    const blocked = await pre(); if (blocked) return finish('stopped', blocked) // claim 소모 없음
    let mine
    try { mine = await store.claim(runKey, { schema: CLAIM_SCHEMA, project: PROJECT, chain_id: chain.chain_id, chain_sha: chainSha, commit: pin.commit, start_task_id: pin.start.task_id, deadline_ms: deadlineMs, claimed_at: B.utcNow(nowFn()) }) } catch (e) { return finish('stopped', 'claim-error') }
    if (mine !== true) {
      let prev; try { prev = await store.read(runKey + '.result') } catch (e) { prev = undefined }
      return finish('already-claimed', 'run-already-claimed', { outcome: prev && typeof prev.outcome === 'string' ? prev.outcome : 'unconfirmed', recovery: 'do-not-resend' })
    }
    claimed = true

    // ---- 시작 작업(C1) ----
    const job0 = jobs[0]; const rep0 = repOf(job0)
    const jobKey = 'job-' + Bridge.sha({ k: 'job', chain_sha: chainSha, task: job0.task_id }).slice(0, 40)
    let jm; try { jm = await store.claim(jobKey, { schema: CLAIM_SCHEMA, run_key: runKey, task_id: job0.task_id, at: B.utcNow(nowFn()) }) } catch (e) { jm = null }
    if (jm !== true) return finish('stopped', jm === false ? 'job-already-claimed' : 'claim-error')
    const blocked2 = await pre(); if (blocked2) return finish('stopped', blocked2) // 시작 직전 재확인(claim 은 남겨 재생 금지)

    const lr = await port(() => wrappedLauncher.start(specOf(job0)))
    if (lr.stop) return stopRes(lr.stop)
    if (lr.err) return finish('failed', 'launch-error')
    rep0.launched = true
    const ackObs = await port(() => Bridge.observeStart(handles.get(job0.task_id).t.reader(), { sessionId: job0.session_id, taskId: job0.task_id, ack: ackOf(job0), toolsCount: toolsOf(job0) }))
    if (ackObs.stop) return stopRes(ackObs.stop)
    if (ackObs.err || !isObj(ackObs.v) || ackObs.v.ok !== true) { abortJob(job0.task_id); return finish('failed', 'start-failed:' + (ackObs.v && ackObs.v.reason ? ackObs.v.reason : 'start-error')) }
    rep0.ack_captured = true

    // ---- 관측 → (독립 검증 → 브리지 정책) 반복. 후속은 최대 2개로 고정 ----
    for (let idx = 0; idx < jobs.length; idx++) {
      const job = jobs[idx]; const rep = stages[idx]; const hd = handles.get(job.task_id)
      const left = deadlineAt - nowFn(); const maxMs = Math.floor(Math.min(stageMs, left))
      if (!(maxMs >= 1)) return stopRes('deadline')
      const promptId = 'prm-' + Bridge.sha({ k: 'prompt', chain_sha: chainSha, task: job.task_id }).slice(0, 24)
      const invocationId = 'inv-' + Bridge.sha({ k: 'inv', chain_sha: chainSha, task: job.task_id, n: ++instanceSeq, t: nowFn() }).slice(0, 24)
      let watch
      try { watch = W.createWatch({ taskId: job.task_id, promptId, invocationId, sessionId: job.session_id, scope: pin.scope, toolsCount: toolsOf(job), ack: ackOf(job), maxMs }, { now: nowFn, sleep }) } catch (e) { abortJob(job.task_id); return finish('unknown', 'watch-config') }
      const wr = await port(() => watch.observe({ events: hd.t.reader(), exited: hd.h.exited, binding: { taskId: job.task_id, promptId, sessionId: job.session_id } }))
      if (wr.stop) return stopRes(wr.stop)
      if (wr.err || !isObj(wr.v)) { abortJob(job.task_id); return finish('unknown', 'watch-error') }
      const r = wr.v
      rep.watch = pickWatch(r)
      if (!(r.status === 'completed' && r.dispatch_eligible === true)) {
        if (r.status === 'failed') return finish('failed', 'job-failed:' + r.reason)
        if (r.status === 'cancelled' || r.status === 'superseded-by-owner') { abortJob(job.task_id); return finish('stopped', 'owner-' + r.status) }
        if (r.status === 'completed') return finish('stopped', 'not-dispatch-eligible:' + r.dispatch_block)
        abortJob(job.task_id); return finish('unknown', r.status + ':' + r.reason) // observed-unconfirmed·timeout·귀속 불가·결과 없음 등: 완료가 아니다
      }
      const hh = await port(P.readHead); if (hh.stop) return stopRes(hh.stop)
      if (hh.err || hh.v !== pin.commit) return finish('stopped', 'head-moved')
      if (!job.next) { // 마지막 작업: 이를 근거로 보낼 다음이 없다 → 관측 성공만으로 체인 완료
        rep.verification = 'not-required-last-stage'
        return finish('chain-completed', 'all-stages-observed', { followups_started: jobs.length - 1 })
      }

      const completion = { project: PROJECT, task_id: job.task_id, session_id: job.session_id, commit: pin.commit, completed_at: B.utcNow(Date.parse(r.observed_at)),
        evidence_sha: Bridge.sha({ kind: 'maia.local-chain.evidence.v1', chain_sha: chainSha, commit: pin.commit, observation: r }) }
      const csha = Bridge.completionSha(completion)
      const ctx = { project: PROJECT, predecessor_task_id: job.task_id, successor_task_id: job.next.succ_task_id, completion_sha: csha, chain_sha: chainSha }
      const vr = await port(P.verifyCompletion, clone(completion), clone(ctx))
      if (vr.stop) return stopRes(vr.stop)
      let att = null; try { att = JSON.parse(JSON.stringify(vr.v)) } catch (e) { att = null }
      let ar; try { ar = isObj(att) && !vr.err ? Bridge.validateAttestation(att, { completion, csha, link: job.next, chainSha, nowMs: nowFn() }) : { reason: 'attestation-invalid' } } catch (e) { ar = { reason: 'attestation-invalid' } }
      if (ar) { rep.verification = 'failed:' + ar.reason; rep.dispatch_to_next = 'blocked'; return finish('stopped', 'completion-unverified:' + ar.reason) }
      rep.verification = 'verified'; attCache.set(csha, att)

      const sr = await port(() => bridge.step(clone(completion)))
      if (sr.stop) return stopRes(sr.stop)
      const s = sr.v
      const nextJob = jobs[idx + 1]
      if (!sr.err && isObj(s) && s.status === 'started' && s.task_id === nextJob.task_id && s.session_id === nextJob.session_id && s.output_kind === 'ack-exact' && handles.has(nextJob.task_id)) {
        rep.dispatch_to_next = 'allowed'; rep.bridge = 'started'
        const nrep = repOf(nextJob); nrep.launched = true; nrep.ack_captured = true
        continue
      }
      rep.dispatch_to_next = 'blocked'; rep.bridge = isObj(s) ? String(s.status) : 'error'
      if (sr.err || !isObj(s)) return finish('unknown', 'step-error')
      if (s.status === 'start-failed') return finish('failed', 'start-failed:' + s.reason)
      if (s.status === 'completed-awaiting-review') return finish('stopped', 'l2-awaiting-review')
      if (s.status === 'already-claimed') return finish('stopped', 'successor-already-claimed')
      if (s.status === 'held' || s.status === 'stopped' || s.status === 'idle') return finish('stopped', s.status + ':' + String(s.reason).slice(0, 64))
      return finish('unknown', 'step-unexpected')
    }
    return finish('unknown', 'loop-exit') // 도달 불가(방어)
  }
  return { run, plan }
}

module.exports = { createLocalChain, validatePin, tee, fromChildStream, fromLaunchRecord, REAL_INTEGRATION_NEEDS, PIN_SCHEMA, MAX_FOLLOWUPS, MAX_DEADLINE_MS, DEFAULT_DEADLINE_MS, DEFAULT_STAGE_MS }
