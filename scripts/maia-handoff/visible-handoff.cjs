#!/usr/bin/env node
// MC-HANDOFF-0326 — 사슬 작업을 "지정된 가시 세션"(VS Code 의 MC_DESKTOP 등)에 1건씩 인계하는 한 걸음(step). 후보 파일 — unit·pin 등재·활성화 없음.
// chain-timer.fire 가 계획 점검(standing-batch.check) 뒤에 부른다. 한 번 호출 = 최대 1건 인계(발송) 또는 기존 인계의 시작 증거 대조.
//
// 지키는 것:
//   1) 공유 잠금: 예약 → 상태 판정 → 최종 선택 → 선점(claim)까지 live-runner 의 tick.lock 안에서 한다. 일반 tick 도 같은 잠금 안에서 고르므로 두 경로가 같은 작업을 동시에 가져갈 수 없다.
//      추가로 계획의 작업 ID 를 reserved/<id>.json 으로 예약한다 — 일반 tick 은 예약된 요청을 읽지도, 기록하지도 않는다(live-runner.isReserved).
//   2) 디스크에 미처리로 남는다: 완료 감지 뒤 다음 작업 배정 전에 워렌(L2 영수증)·이 프로세스·가시 세션 연결이 사라지면 다음 작업은 claim 없이(fresh) 예약 상태로 남는다.
//      다음 발화가 같은 규칙으로 다시 본다. 일반 tick 이 가로채지 않는다.
//   3) 인계 완료 = 같은 작업 ID 의 실제 Claude 시작 증거: 지정 세션 트랜스크립트에서 (a) 이 작업 ID·이번 nonce 의 인계 표지가 정확히 한 줄 든 사용자 입력 1건
//      (b) 그 뒤 같은 세션의 첫 모델 텍스트 출력이 이 작업 ID 를 담거나 `MAIA-ACK <작업 ID>` 와 정확히 같음. 이것이 durable 로 기록(starts/)되기 전에는 인계 완료가 아니다.
//      발송했다는 사실(sent/)은 인계 완료가 아니다.
//   4) 시작 불명확이면 재발송하지 않는다: claim 이 있으면 어떤 경우에도 다시 보내지 않고 트랜스크립트 기록과 대조한다. 확인되면 시작 기록, 시간 창(START_WINDOW_MS)이 지나도
//      확인되지 않으면 보류 기록(holds/)을 남기고 멈춘다(해제는 대표님).
//   5) 대표님 우선: 발송 직전에 대표님 활동 게이트(주입 포트)를 두 번 본다. 불가·판정 불가 = 발송 0.
//   6) L2: 계획 정책이 require-l2 면 선행 완료에 대한 워렌 PASS 영수증 포트가 ok 일 때만 다음 작업을 보낸다. offline-low-risk-no-change 면 생략.
//   7) 실제 발송 어댑터는 지정된 가시 세션만: 어댑터 kind 는 'visible-session' 이어야 하고(headless 는 거부), 대상은 대표님이 둔 고정 파일(handoff-target.json)의
//      경로(route)·세션 ID 와 정확히 같아야 하며, 그 세션의 트랜스크립트가 같은 이름(custom-title/agent-name)·같은 작업 폴더임이 읽기로 확인돼야 한다.
//      ★ 운영 기본 어댑터(PRODUCTION_ADAPTER)는 "검증 가능한 발송 연결 없음"으로 언제나 막힌다 — 타이머 프로세스가 열려 있는 VS Code 세션에
//        입력을 넣고 그것을 검증할 공식 경로가 지금 없다. 따라서 운영에서는 발송 0 이고 작업은 예약된 채 미처리로 남는다.
// 하지 않는 것: Claude 기동(headless 포함)·프로세스 실행·셸·네트워크·GitHub·배포·다른 프로젝트·승인/요청/계획 생성·재시도 루프·폴링·완료 판정 자체(주입 포트).
'use strict'
const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const L = require('./live-runner.cjs')
const A = require('./autopilot.cjs')
const B = require('./handoff-bus.cjs')
const AL = require('./assign-label.cjs')

const TARGET_SCHEMA = 'maia.handoff-target.v1'
const TARGET_FIELDS = ['route', 'schema', 'session_id']
const ROUTES = Object.freeze({ MC_DESKTOP: Object.freeze({ project: 'MC', cwd: '/home/bestconsulting/mission-control' }) })
const POLICY_OFFLINE = 'offline-low-risk-no-change'
const POLICY_L2 = 'require-l2'
const MAX_JOBS = 2
const LIMITS = Object.freeze({ START_WINDOW_MS: 15 * 60 * 1000, CLOCK_TOL_MS: 5 * 1000, MAX_TRANSCRIPT_BYTES: 64 * 1024 * 1024, MAX_TARGET_BYTES: 512, MAX_REC_BYTES: 4096 })
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const HEX64 = /^[0-9a-f]{64}$/
const NONCE_RE = /^[0-9a-f]{12}$/

// 운영 기본 어댑터: 검증 가능한 가시 세션 발송 연결이 없다 → 언제나 막힘(발송 0). 바꾸려면 코드 변경 + 대표님 승인.
const PRODUCTION_ADAPTER = Object.freeze({
  kind: 'visible-session',
  probe: async () => ({ ok: false, reason: 'no-verifiable-delivery-channel' }),
  deliver: async () => ({ ok: false, reason: 'no-verifiable-delivery-channel' }),
})

const hpaths = (base) => {
  const p = L.paths(base); const h = path.join(base, 'handoff')
  return { ...p, hclaims: path.join(h, 'claims'), hsent: path.join(h, 'sent'), hstarts: path.join(h, 'starts'), hholds: path.join(h, 'holds'), target: path.join(base, 'handoff-target.json') }
}
const marker = (id, nonce) => `MAIA-HANDOFF ${id} ${nonce}`
const ackOf = (id) => `MAIA-ACK ${id}`
// 가시 세션에 보낼 고정 문구(작업 내용은 요청 ID 로만 가리킨다 — 임의 프롬프트 없음)
// 첫 줄 = 워렌 배정 출처 표시(assign-label, 별도 줄 — 표지 줄 일치 판정 불변). 승인·서명·표지와 무관.
const handoffText = (id, nonce) => AL.withAssignLabel(`${marker(id, nonce)}\n사전 승인된 MC 사슬 작업 ${id} 를 인계합니다. 첫 출력은 정확히 "${ackOf(id)}" 한 줄로 시작하세요.`, id)
const isObj = (x) => !!x && typeof x === 'object' && !Array.isArray(x)
const keysAre = (x, list) => isObj(x) && Object.keys(x).sort().join() === list.slice().sort().join()
const uid = () => (typeof process.getuid === 'function' ? process.getuid() : -1)

// 정규 파일 읽기(O_NOFOLLOW·크기 상한). trusted 면 같은 소유자·그룹/기타 쓰기 금지도 요구. { missing } / { raw } / { err }
function readFileSafe(file, max, trusted) {
  let fd = null
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW)
    const s = fs.fstatSync(fd)
    if (!s.isFile() || s.size > max) return { err: true }
    if (trusted && (s.uid !== uid() || (s.mode & 0o022) !== 0)) return { err: true }
    return { raw: fs.readFileSync(fd, 'utf8') }
  } catch (e) { return e.code === 'ENOENT' ? { missing: true } : { err: true } } finally { if (fd != null) try { fs.closeSync(fd) } catch (e) {} }
}
// 인계 기록 1건: undefined(없음) / 객체 / null(읽기·형식 오류 = 판정 불가)
function readRec(file) {
  const r = readFileSafe(file, LIMITS.MAX_REC_BYTES, false)
  if (r.missing) return undefined
  if (r.err) return null
  try { const j = JSON.parse(r.raw); return isObj(j) ? j : null } catch (e) { return null }
}

// ---- 대상(지정 가시 세션) ----
function readTarget(p) {
  const r = readFileSafe(p.target, LIMITS.MAX_TARGET_BYTES, true)
  if (r.missing) return { err: 'target-missing' }
  if (r.err) return { err: 'target-untrusted' }
  let j = null; try { j = JSON.parse(r.raw) } catch (e) {}
  if (!keysAre(j, TARGET_FIELDS) || j.schema !== TARGET_SCHEMA || !ROUTES[j.route] || !UUID_RE.test(j.session_id)) return { err: 'target-invalid' }
  return { target: { route: j.route, session_id: j.session_id } }
}
// 트랜스크립트(읽기 전용): 줄마다 JSON, 해석 불가 줄은 건너뜀. 원문은 마커 비교 외에 해석·보관·출력하지 않는다.
function readTranscript(file) {
  const r = readFileSafe(file, LIMITS.MAX_TRANSCRIPT_BYTES, false)
  if (r.missing) return { err: 'transcript-missing' }
  if (r.err) return { err: 'transcript-unreadable' }
  const out = []
  for (const line of r.raw.split('\n')) { if (!line) continue; try { const j = JSON.parse(line); if (isObj(j)) out.push(j) } catch (e) {} }
  return { entries: out }
}
const txFile = (o, t) => path.join(o.transcriptsDir || A.transcriptsDirFor(ROUTES[t.route].cwd), t.session_id + '.jsonl')
// 지정 세션 확인: 그 세션 ID 의 트랜스크립트가 있고, 마지막 이름(custom-title / agent-name)이 route 와 같고, 대화 항목의 cwd 가 route 의 고정 작업 폴더와 같다.
function verifyTarget(entries, t) {
  let name = null; let cwdOk = false; let cwdBad = false
  for (const e of entries) {
    if (e.sessionId !== t.session_id) continue
    if (e.type === 'custom-title' && typeof e.customTitle === 'string') name = e.customTitle
    else if (e.type === 'agent-name' && typeof e.agentName === 'string') name = e.agentName
    if ((e.type === 'user' || e.type === 'assistant') && typeof e.cwd === 'string') { if (e.cwd === ROUTES[t.route].cwd) cwdOk = true; else cwdBad = true }
  }
  if (name !== t.route) return 'target-name-mismatch'
  if (!cwdOk || cwdBad) return 'target-cwd-mismatch'
  return null
}
const textOfContent = (c) => (typeof c === 'string' ? c : Array.isArray(c) ? c.filter((x) => x && x.type === 'text' && typeof x.text === 'string').map((x) => x.text).join('\n') : '')
const isPrompt = (e) => e.type === 'user' && !e.isMeta && !e.isSidechain && isObj(e.message) && (typeof e.message.content === 'string' || (Array.isArray(e.message.content) && e.message.content.some((x) => x && x.type === 'text')))
// 시작 증거: 인계 표지 줄이 정확히 한 번 든 사용자 입력(sinceMs 이후) → 같은 세션의 첫 모델 텍스트가 같은 작업 ID / 정확한 ACK.
// 그 사이 대표님 새 입력이 끼면 시작 아님(superseded). 반환 { found, kind, user_at, assistant_at } / { reason }
function startEvidence(entries, t, id, nonce, sinceMs) {
  const mk = marker(id, nonce)
  const ts = (e) => Date.parse(e.timestamp)
  const hits = []
  entries.forEach((e, i) => {
    if (e.sessionId !== t.session_id || !isPrompt(e) || e.cwd !== ROUTES[t.route].cwd) return
    const lines = textOfContent(e.message.content).split('\n').map((l) => l.trim())
    if (lines.filter((l) => l === mk).length === 1 && Number.isFinite(ts(e)) && ts(e) >= sinceMs - LIMITS.CLOCK_TOL_MS) hits.push(i)
  })
  if (hits.length === 0) return { reason: 'handoff-not-received' }
  if (hits.length > 1) return { reason: 'handoff-marker-duplicate' }
  const i0 = hits[0]
  for (let j = i0 + 1; j < entries.length; j++) {
    const e = entries[j]
    if (e.sessionId !== t.session_id || e.isSidechain) continue
    if (isPrompt(e)) return { reason: 'superseded-before-start' }
    if (e.type !== 'assistant' || !isObj(e.message)) continue
    const v = A.judgeOutput(textOfContent(e.message.content), id, ackOf(id))
    if (v == null) continue // 텍스트 없는 출력(생각·도구 호출) = 아직 판단 불가
    if (v === 'ack-exact' || v === 'task-id') return { found: true, kind: v, user_at: entries[i0].timestamp, assistant_at: e.timestamp }
    return { reason: 'start-output-mismatch' }
  }
  return { reason: 'start-not-observed' }
}

// ---- 계획(standing-batch.check 결과) 형식 ----
function planOk(plan) {
  if (!isObj(plan) || typeof plan.plan_sha !== 'string' || !HEX64.test(plan.plan_sha)) return false
  if (plan.policy !== POLICY_OFFLINE && plan.policy !== POLICY_L2) return false
  if (!Array.isArray(plan.jobs) || plan.jobs.length < 1 || plan.jobs.length > MAX_JOBS) return false
  const ids = new Set()
  return plan.jobs.every((j, i) => isObj(j) && j.seq === i + 1 && L.REQ_RE.test(j.request_id) && !ids.has(j.request_id) && ids.add(j.request_id))
}
// 예약(잠금 안): 없으면 만들고, 있으면 같은 계획의 것인지 확인. 다른 계획의 예약 = 정지.
function reserve(p, id, planSha, nowMs, hf) {
  const f = path.join(p.reserved, id + '.json')
  const cur = readRec(f)
  if (cur === null) return 'reservation-unreadable'
  if (cur) return cur.plan_sha === planSha && cur.request_id === id ? null : 'reserved-by-other-plan'
  const r = L.createDurable(f, { request_id: id, plan_sha: planSha, at: B.utcNow(nowMs) }, hf)
  if (!r.ok) return 'reservation-unwritable'
  const back = readRec(f)
  return back && back.plan_sha === planSha ? null : 'reserved-by-other-plan'
}

// ---- 한 걸음 ----
// o: { base, plan:{plan_sha,policy,jobs:[{seq,request_id}]}, now?, transcriptsDir?(시험 전용), durFs?(시험 전용),
//      deps:{ adapter?, ownerGate(async ({target})→{ok}), completion(async ({request_id,claim,start})→{done,verdict}), l2Receipt?(async ({plan_sha,predecessor_id,successor_id})→{ok}) } }
// 반환 status: sent(발송됨·시작 대기) | handed-off(시작 증거 기록 = 인계 완료) | held | stopped | completed(모든 작업 완료 확인)
async function step(o) {
  o = o || {}
  const nowFn = o.now || Date.now
  const deps = o.deps || {}
  const p = hpaths(o.base || L.DEFAULT_BASE)
  const plan = o.plan
  const out = (status, reason, extra) => ({ status, reason, mode: 'visible-handoff', ...(extra || {}) })
  if (!planOk(plan)) return out('held', 'plan-shape')
  const adapter = deps.adapter || PRODUCTION_ADAPTER
  const sm = L.stopMarker(p, null); if (sm) return out('held', sm)
  if (!fs.existsSync(p.base)) return out('held', 'base-missing')
  const lk = (() => { try { return A.acquireLock(p.lock) } catch (e) { return { ok: false } } })()
  if (!lk.ok) return out('held', 'concurrent-tick')
  try {
    const sm0 = L.stopMarker(p, null); if (sm0) return out('held', sm0)
    for (const j of plan.jobs) { const e = reserve(p, j.request_id, plan.plan_sha, nowFn(), o.durFs); if (e) return out('held', e, { request_id: j.request_id }) }
    let t = null // 대상은 필요할 때 한 번 읽는다
    const needTarget = () => { if (t) return null; const r = readTarget(p); if (r.err) return r.err; t = r.target; return null }
    for (let i = 0; i < plan.jobs.length; i++) {
      const id = plan.jobs[i].request_id; const stage = i + 1
      const files = { claim: path.join(p.hclaims, id + '.json'), sent: path.join(p.hsent, id + '.json'), start: path.join(p.hstarts, id + '.json'), hold: path.join(p.hholds, id + '.json') }
      const claim = readRec(files.claim)
      if (claim === null) return out('held', 'handoff-state-unreadable', { stage, request_id: id })
      if (claim) {
        if (claim.request_id !== id || claim.plan_sha !== plan.plan_sha || !NONCE_RE.test(String(claim.nonce)) || !ROUTES[claim.route] || !UUID_RE.test(String(claim.session_id))) return out('held', 'handoff-claim-invalid', { stage, request_id: id })
        let start = readRec(files.start)
        if (start === null) return out('held', 'handoff-state-unreadable', { stage, request_id: id })
        if (!start) {
          // 인계 미완료(시작 증거 없음): 재발송 금지 — 기록(트랜스크립트)과 대조한다.
          const ct = { route: claim.route, session_id: claim.session_id }
          const tx = readTranscript(txFile(o, ct))
          const sev = typeof adapter.startEvidence === 'function' ? adapter.startEvidence : startEvidence // 어댑터가 자기 전달 경로의 증거 규칙을 줄 수 있다(Channels: 채널 레코드). 기본값 불변
          const ev = tx.err ? { reason: tx.err } : sev(tx.entries, ct, id, claim.nonce, Date.parse(claim.at))
          if (ev.found) {
            const rec = { request_id: id, nonce: claim.nonce, session_id: claim.session_id, route: claim.route, start_kind: ev.kind, user_at: ev.user_at, assistant_at: ev.assistant_at, sent_recorded: readRec(files.sent) != null, at: B.utcNow(nowFn()) }
            const w = L.createDurable(files.start, rec, o.durFs)
            if (!w.ok) return out('held', 'start-unrecorded', { stage, request_id: id })
            return out('handed-off', 'start-confirmed', { stage, request_id: id, start_kind: ev.kind })
          }
          const age = nowFn() - Date.parse(claim.at)
          if (Number.isFinite(age) && age < LIMITS.START_WINDOW_MS) return out('held', 'awaiting-start:' + ev.reason, { stage, request_id: id })
          const h = L.createDurable(files.hold, { request_id: id, reason: 'start-unconfirmed', detail: ev.reason, at: B.utcNow(nowFn()) }, o.durFs)
          return out('held', h.ok ? 'start-unconfirmed-hold' : 'start-unconfirmed-hold-unwritable', { stage, request_id: id, detail: ev.reason })
        }
        if (start.request_id !== id || start.nonce !== claim.nonce || start.session_id !== claim.session_id) return out('held', 'start-record-mismatch', { stage, request_id: id })
        // 시작 확인됨 → 완료 감지(주입 포트: 판정은 여기서 만들지 않는다)
        if (typeof deps.completion !== 'function') return out('held', 'completion-port-missing', { stage, request_id: id })
        let cp; try { cp = await deps.completion({ request_id: id, claim: { ...claim }, start: { ...start } }) } catch (e) { cp = null }
        if (!isObj(cp)) return out('held', 'completion-unknown', { stage, request_id: id })
        if (cp.done !== true) return out('held', 'awaiting-completion', { stage, request_id: id })
        if (cp.verdict !== 'PASS') return out('stopped', 'completed-not-pass', { stage, request_id: id })
        continue // 완료 감지 → 다음 작업(아래 fresh 경로). 여기서 프로세스가 사라져도 다음 작업은 claim 없이 예약 상태로 남는다.
      }
      // ---- fresh: 아직 인계하지 않은 작업 ----
      if (L.probe(path.join(p.claims, id + '.json')) !== false || L.probe(path.join(p.outcomes, id + '.json')) !== false) return out('held', 'consumed-elsewhere', { stage, request_id: id })
      if (L.probe(files.sent) !== false || L.probe(files.start) !== false || L.probe(files.hold) !== false) return out('held', 'handoff-orphan-record', { stage, request_id: id })
      if (i > 0 && plan.policy === POLICY_L2) {
        if (typeof deps.l2Receipt !== 'function') return out('held', 'l2-port-missing', { stage, request_id: id })
        let r; try { r = await deps.l2Receipt({ plan_sha: plan.plan_sha, predecessor_id: plan.jobs[i - 1].request_id, successor_id: id }) } catch (e) { r = null }
        if (!isObj(r) || r.ok !== true) return out('held', 'awaiting-l2', { stage, request_id: id })
      }
      const te = needTarget(); if (te) return out('held', te, { stage, request_id: id })
      if (adapter.kind !== 'visible-session' || typeof adapter.probe !== 'function' || typeof adapter.deliver !== 'function') return out('held', 'adapter-not-visible-session', { stage, request_id: id })
      const tx = readTranscript(txFile(o, t)); if (tx.err) return out('held', 'target-' + tx.err, { stage, request_id: id })
      const vt = (typeof adapter.verifyTarget === 'function' ? adapter.verifyTarget : verifyTarget)(tx.entries, t); if (vt) return out('held', vt, { stage, request_id: id })
      const owner = async () => { if (typeof deps.ownerGate !== 'function') return 'owner-gate-port-missing'; let g; try { g = await deps.ownerGate({ target: { ...t } }) } catch (e) { g = null }; return isObj(g) && g.ok === true ? null : 'owner-active:' + String((g && g.reason) || 'unknown').slice(0, 40) }
      let pr; try { pr = await adapter.probe({ target: { ...t }, request_id: id }) } catch (e) { pr = null }
      if (!isObj(pr) || pr.ok !== true || pr.verified !== true || pr.route !== t.route || pr.session_id !== t.session_id) return out('held', 'adapter-unverified:' + String((pr && pr.reason) || 'no-proof').slice(0, 48), { stage, request_id: id })
      const og = await owner(); if (og) return out('held', og, { stage, request_id: id })
      // 발송 직전(잠금 안): 대표님 우선·정지 표지·상태를 한 번 더 본다
      const og2 = await owner(); if (og2) return out('held', og2, { stage, request_id: id })
      const sm2 = L.stopMarker(p, null); if (sm2) return out('held', sm2, { stage, request_id: id })
      if (L.probe(files.claim) !== false || L.probe(path.join(p.claims, id + '.json')) !== false || L.probe(path.join(p.outcomes, id + '.json')) !== false) return out('held', 'consumed-elsewhere', { stage, request_id: id })
      // 선점(내구) — 이 기록이 생긴 뒤에는 어떤 경우에도 다시 보내지 않는다
      const nonce = crypto.randomBytes(6).toString('hex')
      const cl = L.createDurable(files.claim, { request_id: id, plan_sha: plan.plan_sha, route: t.route, session_id: t.session_id, nonce, at: B.utcNow(nowFn()) }, o.durFs)
      if (!cl.ok) return out('held', 'handoff-claim-unwritable', { stage, request_id: id })
      if (!cl.created) return out('held', 'do-not-resend', { stage, request_id: id })
      let dr; try { dr = await adapter.deliver({ target: { ...t }, request_id: id, nonce, text: handoffText(id, nonce) }) } catch (e) { dr = null }
      if (!isObj(dr) || dr.ok !== true) {
        const h = L.createDurable(files.hold, { request_id: id, reason: 'delivery-unconfirmed', at: B.utcNow(nowFn()) }, o.durFs)
        return out('held', h.ok ? 'delivery-unconfirmed-hold' : 'delivery-unconfirmed-hold-unwritable', { stage, request_id: id })
      }
      const sr = L.createDurable(files.sent, { request_id: id, nonce, at: B.utcNow(nowFn()) }, o.durFs)
      if (!sr.ok) return out('held', 'sent-unrecorded', { stage, request_id: id }) // 다음 발화가 기록과 대조(재발송 없음)
      return out('sent', 'awaiting-start', { stage, request_id: id })
    }
    return out('completed', 'all-jobs-complete')
  } finally { A.releaseLock(p.lock, lk.me) }
}

module.exports = { step, startEvidence, verifyTarget, readTarget, readTranscript, reserve, planOk, hpaths, marker, ackOf, handoffText, PRODUCTION_ADAPTER, ROUTES, TARGET_SCHEMA, LIMITS, POLICY_OFFLINE, POLICY_L2 }
