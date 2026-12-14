// MC-REAL-WATCH-1657 / MC-INTEGRATE-1703 — 호출자가 직접 띄운 "명시 추적 대상 Claude CLI 세션 1개"의 완료 관측기(관측만, 후보 파일).
// 하는 일: 그 세션의 구조화 스트림(system/init → assistant → result)과 프로세스 종료를 1순위로 읽어 "현재 작업 완료/취소/실패/대표님 새 프롬프트로 대체"를 구분해 보고한다.
// 안 하는 일: 프로세스 기동·종료·셸·네트워크·환경변수·파일 쓰기·전역 훅·서비스·상시 큐·다음 작업 발진·워렌 깨우기. 이 관측기는 워렌을 깨우지 않는다(출력의 wakes_warren 은 항상 false).
//
// 관측(status)과 발진 허가(dispatch_eligible)는 분리된다. status 는 "무슨 일이 관측됐나", dispatch_eligible 은 "이 관측만으로 다음 작업을 보내도 되는 근거가 되나"이다.
//   dispatch_eligible=true 의 필요충분 조건(전부 독립): ① source=stream ② 진짜 result(success, is_error 아님) ③ 확인된 종료 코드 0(close 관측 + code===0 + signal 없음)
//     ④ 설정된 ack 와 정확히 같은 "첫 텍스트 출력"(blank 는 건너뜀, result.result 문자열이 있으면 그것도 같아야 함) ⑤ 호출자가 넘긴 binding(taskId/promptId/sessionId)이 설정과 정확히 일치.
//   트랜스크립트 폴백의 end_turn 은 관측일 뿐이다 — dispatch_eligible 은 항상 false(사유 transcript-observation-only).
//   close 미관측·result 없음·종료 코드 불명은 'observed-unconfirmed'/'ended-without-result'/'timeout' 등 비완료 상태이며 절대 'completed' 가 아니다.
// 대표님 직접 활동 우선: 스트림에 대표님 새 프롬프트(user 이벤트)가 끼면 superseded-by-owner, 중단 표지면 cancelled — 이후 result 가 와도 완료로 세지 않는다.
// 시간 제어: 스트림 경로는 관측당 "취소 가능한 감시 타이머 1개"만 쓴다(deps.sleep 1회 호출, 끝나면 cancel). 이벤트마다 sleep 을 새로 만들지 않고, 시계(now)로 만료를 추정하지 않는다.
//   동기 이터러블(배열)은 타이머와 경주하지 않고 그대로 소비한다. 비동기 소스만 감시 타이머와 경주한다(값이 먼저 도착하면 값이 이긴다).
//   시험은 sleep 이 수동으로만 풀리는 가짜 시계를 쓴다 — "sleep 호출 즉시 시계가 앞서고 즉시 풀리는" 가짜는 비동기 소스에서 시간이 이미 흐른 것으로 해석된다(의도된 의미).
// 폴백(스트림이 없을 때만): 지정 루트 아래 고정 파일명 `<세션UUID>.jsonl` 하나를 2초 간격으로 읽기 전용 확인. 아래 4가지가 독립적으로 모두 맞을 때만 인정 — 맞지 않으면 닫힘(unattributable).
//   ① 작업 프롬프트 마커(taskId+신선한 promptId+invocationId, 정확히 한 줄) ② 정확한 세션 ID(모든 항목) ③ 정확한 scope(cwd) ④ 호출 시작 이후의 신선한 타임스탬프.
// 트랜스크립트의 문장·명령·도구 인자는 마커 비교 외에 해석·보관·출력하지 않는다(지시로 취급하지 않는다). 출력에는 ID·상태·사유 코드·시각·불리언만 있다(원문 없음).
// 비영속: 상태 파일 없음. 같은 invocationId 는 프로세스 안에서 한 번만 관측한다(중복 방지).
'use strict'
const fs = require('fs')
const path = require('path')

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const TASK_RE = /^[A-Za-z0-9._-]{1,64}$/
const ID_RE = /^[A-Za-z0-9._-]{8,64}$/
const DEFAULT_MAX_MS = 120 * 1000
const HARD_MAX_MS = 600 * 1000
const POLL_MS = 2000
const MAX_BYTES = 2 * 1024 * 1024
const MAX_EVENTS = 500
const SKEW_MS = 60 * 1000
const TIMEOUT = Symbol('timeout')

const seen = new Set() // 프로세스 메모리 안에서만(비영속)
const isObj = (o) => !!o && typeof o === 'object' && !Array.isArray(o)
const isThenable = (x) => !!x && (typeof x === 'object' || typeof x === 'function') && typeof x.then === 'function'
const iso = (ms) => new Date(ms).toISOString()
const absNorm = (p) => typeof p === 'string' && path.isAbsolute(p) && path.normalize(p) === p && (p === '/' || !p.endsWith('/'))
const promptMarker = (c) => 'MAIA-PROMPT ' + c.taskId + ' ' + c.promptId + ' ' + c.invocationId

// 기본 타이머: 취소 가능(cancel 로 실제 타이머 해제). 시험·주입용 sleep 은 같은 모양(then + 선택적 cancel)이면 된다.
const defaultSleep = (ms) => {
  let t = null
  const p = new Promise((res) => { t = setTimeout(res, ms); if (t && typeof t.unref === 'function') t.unref() })
  p.cancel = () => { if (t) clearTimeout(t) }
  return p
}

// 취소 가능한 감시 타이머 1개. p 는 만료되면 TIMEOUT 으로 풀리고, cancel() 뒤에는 영원히 풀리지 않는다. sleep 이 던지거나 거부되면 만료로 본다(닫힘).
function watchdog(sleep, ms) {
  let live = true; let s = null
  const p = new Promise((res) => {
    const fire = () => { if (live) res(TIMEOUT) }
    try { s = sleep(ms); Promise.resolve(s).then(fire, fire) } catch (e) { fire() }
  })
  return { p, cancel() { live = false; try { if (s && typeof s.cancel === 'function') s.cancel() } catch (e) { /* 정리 실패는 무시 */ } } }
}

function validateConfig(c) {
  if (!isObj(c)) return 'config'
  if (typeof c.taskId !== 'string' || !TASK_RE.test(c.taskId)) return 'taskId'
  if (typeof c.promptId !== 'string' || !ID_RE.test(c.promptId)) return 'promptId'
  if (typeof c.invocationId !== 'string' || !ID_RE.test(c.invocationId)) return 'invocationId'
  if (typeof c.sessionId !== 'string' || !UUID_RE.test(c.sessionId)) return 'sessionId'
  if (!absNorm(c.scope)) return 'scope'
  if (c.transcriptRoot != null && !absNorm(c.transcriptRoot)) return 'transcriptRoot'
  if (c.maxMs != null && !(Number.isInteger(c.maxMs) && c.maxMs >= 1 && c.maxMs <= HARD_MAX_MS)) return 'maxMs'
  if (c.toolsCount != null && !(Number.isInteger(c.toolsCount) && c.toolsCount >= 0)) return 'toolsCount'
  if (c.ack != null && !(typeof c.ack === 'string' && c.ack.length >= 1 && c.ack.length <= 200 && c.ack === c.ack.trim() && !/[\r\n]/.test(c.ack))) return 'ack'
  return null
}

// ---- 트랜스크립트 보조(읽기 전용) ----
const userText = (e) => {
  const c = e && e.message && e.message.content
  if (typeof c === 'string') return c
  return Array.isArray(c) ? c.filter((x) => x && x.type === 'text' && typeof x.text === 'string').map((x) => x.text).join('\n') : ''
}
const hasToolResult = (e) => { const c = e && e.message && e.message.content; return Array.isArray(c) && c.some((x) => x && x.type === 'tool_result') }
const hasText = (m) => !!m && Array.isArray(m.content) && m.content.some((x) => x && x.type === 'text' && typeof x.text === 'string' && x.text.length > 0)
const textOf = (m) => (m && Array.isArray(m.content) ? m.content.filter((x) => x && x.type === 'text' && typeof x.text === 'string').map((x) => x.text).join('') : '')

// 고정 파일명·루트 가드: <root>/<sessionId>.jsonl 외에는 열지 않는다. 심볼릭 링크·비정규 파일·과대 파일·루트 밖 실경로 거부.
function safeRead(c, f) {
  const file = path.join(c.transcriptRoot, c.sessionId + '.jsonl')
  if (path.dirname(file) !== c.transcriptRoot) return { err: 'path-escape' }
  let st; try { st = f.lstatSync(file) } catch (e) { return { missing: true } }
  if (!st.isFile() || st.isSymbolicLink()) return { err: 'not-regular-file' }
  if (st.size > MAX_BYTES) return { err: 'too-large' }
  let rr; let rf; try { rr = f.realpathSync(c.transcriptRoot); rf = f.realpathSync(file) } catch (e) { return { err: 'realpath-failed' } }
  if (path.dirname(rf) !== rr) return { err: 'path-escape' }
  try { return { text: f.readFileSync(file, 'utf8') } } catch (e) { return { err: 'read-failed' } }
}

// 줄 배열 → { s: 'pending'|상태, r: 사유, completion_ts?, first_output_ts? }. 마커 이후의 항목만 판정한다.
function analyzeTranscript(lines, c, nowMs) {
  const marker = promptMarker(c)
  const entries = []
  for (const ln of lines) { if (!ln) continue; try { const j = JSON.parse(ln); if (isObj(j)) entries.push(j) } catch (e) { /* 쓰는 중인 마지막 줄 등은 무시 */ } }
  let mIdx = -1
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i]
    if (e.sessionId != null && e.sessionId !== c.sessionId) return { s: 'unattributable', r: 'foreign-session' }
    if (e.cwd != null && e.cwd !== c.scope) return { s: 'unattributable', r: 'scope-mismatch' }
    if (e.type === 'user' && !hasToolResult(e) && userText(e).split('\n').some((l) => l.trim() === marker)) {
      if (mIdx !== -1) return { s: 'unattributable', r: 'duplicate-marker' }
      mIdx = i
    }
  }
  if (mIdx < 0) return { s: 'pending', r: 'marker-not-found' }
  const mts = Date.parse(entries[mIdx].timestamp)
  if (!Number.isFinite(mts) || mts < c.startedAtMs - SKEW_MS || mts > nowMs + SKEW_MS) return { s: 'unattributable', r: 'marker-not-fresh' }
  let last = null; let firstOut = null
  for (let j = mIdx + 1; j < entries.length; j++) {
    const e = entries[j]
    if (e.isMeta === true || e.isSidechain === true) continue
    if (e.type === 'user') {
      if (hasToolResult(e)) continue
      return /^\[Request interrupted by user/.test(userText(e).trim()) ? { s: 'cancelled', r: 'owner-interrupt' } : { s: 'superseded-by-owner', r: 'newer-owner-prompt' }
    }
    if (e.type === 'assistant' && isObj(e.message)) {
      last = e
      if (firstOut == null && hasText(e.message) && Number.isFinite(Date.parse(e.timestamp))) firstOut = Date.parse(e.timestamp)
    }
  }
  if (last && last.message.stop_reason === 'end_turn' && Number.isFinite(Date.parse(last.timestamp))) return { s: 'completed', r: 'end-turn', completion_ts: Date.parse(last.timestamp), first_output_ts: firstOut }
  return { s: 'pending', r: 'in-flight', first_output_ts: firstOut }
}

// ---- 관측기 ----
// cfg: { taskId, promptId(작업마다 새로), invocationId(기동마다 새로), sessionId(UUID), scope(절대경로=기대 cwd), ack?(정확한 첫 출력), transcriptRoot?(폴백 전용), maxMs?, toolsCount?, startedAtMs? }
// deps(시험용 주입): { now(), sleep(ms)(선택적 .cancel), fs }
function createWatch(cfg, deps) {
  const bad = validateConfig(cfg); if (bad) throw new Error('watch-config:' + bad)
  const d = Object.assign({ now: () => Date.now(), sleep: defaultSleep, fs }, deps || {})
  const t0 = d.now(); if (!Number.isFinite(t0)) throw new Error('watch-config:clock')
  const c = Object.freeze(Object.assign({}, cfg, { maxMs: cfg.maxMs == null ? DEFAULT_MAX_MS : cfg.maxMs, startedAtMs: Number.isFinite(cfg.startedAtMs) ? cfg.startedAtMs : t0 }))
  const dup = seen.has(c.invocationId); seen.add(c.invocationId)
  let used = false
  const deadline = c.startedAtMs + c.maxMs
  const marker = promptMarker(c)

  // 발진 허가는 관측과 독립인 별도 판정이다(첫 번째로 막는 이유 하나를 코드로 돌려준다. null = 허가).
  const dispatchBlock = (r) => {
    if (r.source === 'transcript') return 'transcript-observation-only'
    if (r.status !== 'completed') return 'not-completed'
    if (r.source !== 'stream') return 'no-stream'
    if (r.result_success !== true) return 'no-result-success'
    if (!(r.exit_observed === true && r.exit_code === 0)) return 'exit-unverified'
    if (c.ack == null) return 'ack-not-configured'
    if (r.first_output_exact !== true) return 'first-output-not-exact'
    if (r.bound !== true) return 'binding-missing'
    return null
  }

  const out = (status, source, extra) => {
    const t = d.now()
    const r = Object.assign({ status, source, wakes_warren: false, task_id: c.taskId, prompt_id: c.promptId, invocation_id: c.invocationId, session_id: c.sessionId,
      started_at: iso(c.startedAtMs), observed_at: iso(t), elapsed_ms: t - c.startedAtMs, first_output_at: null, first_output_exact: false, result_success: false, bound: false,
      exit_observed: false, exit_code: null }, extra || {})
    r.completes_task = status === 'completed' && source === 'stream'
    r.dispatch_block = dispatchBlock(r)
    r.dispatch_eligible = r.dispatch_block === null
    return r
  }

  async function runStream(events, exited, bound) {
    const S = 'stream'
    const x = { firstAt: null, exact: false, resultOk: false }
    let ex = null
    // 종료 관측은 이벤트 소비 전에 먼저 구독한다(close 가 스트림 종료보다 먼저 와도 놓치지 않는다).
    const exP = isThenable(exited) ? Promise.resolve(exited).then((v) => { ex = isObj(v) ? v : {} }, () => { ex = { error: true } }) : null
    const X = (status, extra) => out(status, S, Object.assign({ first_output_at: x.firstAt, first_output_exact: x.exact, result_success: x.resultOk, bound,
      exit_observed: ex != null, exit_code: ex && Number.isInteger(ex.code) ? ex.code : null }, extra || {}))
    let it
    try { it = typeof events[Symbol.asyncIterator] === 'function' ? events[Symbol.asyncIterator]() : events[Symbol.iterator]() } catch (e) { return X('unattributable', { reason: 'stream-invalid' }) }
    const remain = Math.min(c.maxMs, Math.max(deadline - d.now(), 0))
    if (remain <= 0) return X('timeout', { reason: 'max-time' })
    const wd = watchdog(d.sleep, remain) // 관측당 단 하나. finally 에서 반드시 취소한다.
    const settleExit = async () => { if (exP && ex == null) await Promise.race([exP, wd.p]) }
    let init = false; let n = 0; let firstSeen = false
    try {
      for (;;) {
        let nx
        try {
          const r = it.next()
          nx = isThenable(r) ? await Promise.race([r, wd.p]) : r // 값이 먼저(앞 순서) — 동기 값은 경주하지 않는다
        } catch (e) { return X('unattributable', { reason: 'stream-error' }) }
        if (nx === TIMEOUT) return X('timeout', { reason: 'max-time' })
        if (!isObj(nx)) return X('unattributable', { reason: 'stream-invalid' })
        if (nx.done) { await settleExit(); return X('ended-without-result', { reason: init ? 'no-result' : 'no-init' }) }
        const j = nx.value
        if (!isObj(j)) continue
        if (++n > MAX_EVENTS) return X('unattributable', { reason: 'too-many-events' })
        if (j.session_id != null && j.session_id !== c.sessionId) return X('unattributable', { reason: 'foreign-session' })
        if (j.type === 'system' && j.subtype === 'init') {
          if (init) continue
          if (j.session_id !== c.sessionId) return X('unattributable', { reason: 'init-session' })
          if (j.cwd !== c.scope) return X('unattributable', { reason: 'scope-mismatch' }) // cwd 가 없어도 닫힘(범위 증명 불가)
          if (c.toolsCount != null && (!Array.isArray(j.tools) || j.tools.length !== c.toolsCount)) return X('unattributable', { reason: 'tools-mismatch' })
          init = true; continue
        }
        if (j.type === 'user') { // 대표님 직접 활동이 이긴다(도구 결과·우리 자신의 프롬프트 마커 줄은 제외)
          if (!init || hasToolResult(j)) continue
          const ut = userText(j).trim()
          if (ut.split('\n').some((l) => l.trim() === marker)) continue
          return /^\[Request interrupted by user/.test(ut) ? X('cancelled', { reason: 'owner-interrupt' }) : X('superseded-by-owner', { reason: 'newer-owner-prompt' })
        }
        if (j.type === 'assistant' || j.type === 'result') {
          if (!init) return X('unattributable', { reason: j.type === 'result' ? 'result-before-init' : 'output-before-init' })
          if (j.session_id !== c.sessionId) return X('unattributable', { reason: 'event-session-missing' })
          if (j.type === 'assistant') {
            const txt = textOf(j.message).trim()
            if (!firstSeen && txt) { firstSeen = true; x.firstAt = iso(d.now()); x.exact = c.ack != null && txt === c.ack } // 첫 텍스트 출력만 본다(blank 는 건너뜀)
            continue
          }
          const kind = String(j.subtype || '') + ' ' + String(j.terminal_reason || '')
          let status = /interrupt|abort|cancel/i.test(kind) ? 'cancelled' : (j.subtype === 'success' && j.is_error !== true ? 'completed' : 'failed')
          let reason = status === 'completed' ? 'result-success' : status === 'cancelled' ? 'result-cancelled' : 'result-error'
          x.resultOk = status === 'completed'
          if (c.ack != null && typeof j.result === 'string' && j.result.trim() !== c.ack) x.exact = false // 최종 결과 문장도 ack 와 달라지면 정확한 출력이 아니다
          await settleExit()
          if (status === 'completed') { // 성공 result 라도 종료가 확인되지 않거나 비정상이면 완료로 세지 않는다
            if (ex == null) { status = 'observed-unconfirmed'; reason = 'exit-unobserved' }
            else if (ex.error) { status = 'failed'; reason = 'exit-error' }
            else if (ex.code !== 0 || (ex.signal != null && ex.signal !== '')) { status = 'failed'; reason = 'exit-nonzero' }
          }
          return X(status, { reason })
        }
      }
    } finally {
      wd.cancel()
      try { if (typeof it.return === 'function') { const rr = it.return(); if (rr && typeof rr.catch === 'function') rr.catch(() => {}) } } catch (e) { /* 정리 실패는 무시 */ }
    }
  }

  async function runTranscript() {
    const S = 'transcript'; let last = 'marker-not-found'
    for (;;) {
      const left = deadline - d.now()
      if (left <= 0) return last === 'in-flight' ? out('timeout', S, { reason: 'max-time' }) : out('unattributable', S, { reason: last === 'no-file' ? 'no-file' : 'marker-not-found' })
      const rd = safeRead(c, d.fs)
      if (rd.err) return out('unattributable', S, { reason: rd.err })
      if (rd.missing) last = 'no-file'
      else {
        const a = analyzeTranscript(rd.text.split('\n'), c, d.now())
        if (a.s !== 'pending') {
          return out(a.s, S, { reason: a.r, ...(a.completion_ts != null ? { completion_at: iso(a.completion_ts) } : {}), first_output_at: a.first_output_ts != null ? iso(a.first_output_ts) : null })
        }
        last = a.r
      }
      await d.sleep(Math.min(POLL_MS, left))
    }
  }

  // observe({ events, exited, binding }): events 가 있으면 스트림만(1순위·단독). 없고 transcriptRoot 가 있을 때만 폴백(관측 전용).
  // binding = { taskId, promptId, sessionId } — 이 스트림이 정확히 이 작업·세션·프롬프트의 것임을 호출자가 선언. 설정과 하나라도 다르면 닫힘. 없으면 관측은 되지만 발진 허가는 없다.
  async function observe(src) {
    if (dup || used) return out('duplicate-suppressed', 'none', { reason: dup ? 'invocation-already-observed' : 'observe-called-twice' })
    used = true
    const s = src || {}
    let bound = false
    if (s.binding != null) {
      const b = s.binding
      if (!isObj(b) || b.taskId !== c.taskId || b.promptId !== c.promptId || b.sessionId !== c.sessionId) return out('unattributable', s.events != null ? 'stream' : 'none', { reason: 'binding-mismatch' })
      bound = true
    }
    if (s.events != null) {
      if (typeof s.events[Symbol.asyncIterator] !== 'function' && typeof s.events[Symbol.iterator] !== 'function') return out('unattributable', 'stream', { reason: 'stream-invalid' })
      return runStream(s.events, s.exited, bound)
    }
    if (c.transcriptRoot) return runTranscript()
    return out('unattributable', 'none', { reason: 'no-source' })
  }
  return { observe, marker: promptMarker(c) }
}

// 실증 계측: 선행 작업 완료 관측 시각 → 후속 세션 첫 출력 시각. 측정 불가는 사유와 함께 닫힌다(추정·보정 없음).
function gapMs(prior, succ) {
  if (!isObj(prior) || !isObj(succ)) return { measured: false, reason: 'input-invalid' }
  if (prior.status !== 'completed') return { measured: false, reason: 'prior-not-completed' }
  if (typeof succ.first_output_at !== 'string' || !Number.isFinite(Date.parse(succ.first_output_at))) return { measured: false, reason: 'successor-no-first-output' }
  if (prior.session_id === succ.session_id || prior.task_id === succ.task_id) return { measured: false, reason: 'not-two-sessions' }
  const gap = Date.parse(succ.first_output_at) - Date.parse(prior.observed_at)
  if (!(gap >= 0)) return { measured: false, reason: 'successor-before-prior' }
  return { measured: true, prior_observed_at: prior.observed_at, successor_first_output_at: succ.first_output_at, gap_ms: gap }
}

module.exports = { createWatch, promptMarker, gapMs, analyzeTranscript, validateConfig, watchdog, TIMEOUT, timerSleep: defaultSleep, POLL_MS, DEFAULT_MAX_MS, HARD_MAX_MS }
