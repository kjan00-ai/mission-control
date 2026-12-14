#!/usr/bin/env node
'use strict'
// MC-QUEUE-CANDIDATE-0515 — 승인 작업 목록 → 검증된 Channels 발송 어댑터 → 같은 가시 세션의 시작·완료 증거. 후보(운영 미연결).
//   이 파일은 가시 MC_DESKTOP 세션이 개발 채널로 띄운 stdio MCP 서버(mc-queue)다. 세션의 자식 프로세스이므로 "발송자 = 대상 세션에 붙은 서버" 를 직접 확인할 수 있다.
//   한 바퀴 = chain-timer.fire(고정 포인터·해시·만료·재생 방지 → standing-batch.check(승인·만료·해시) → visible-handoff.step(예약·선점·재발송 금지·대표님 우선·L2))
//   여기서 더하는 것은 step 에 주입하는 포트뿐: adapter(probe/deliver/verifyTarget/startEvidence), ownerGate, completion. l2Receipt 는 주지 않는다(require-l2 계획은 영수증 포트 전까지 보류).
// 지키는 것:
//   - 발송 내용 = visible-handoff.handoffText(표지·ACK) + 소스에 고정된 읽기 전용 작업 문구(요청 kind 로 고름). 요청·로그·메시지의 내용은 문구에 들어가지 않는다(작업 ID·nonce 만).
//   - 연결 검증(probe, 발송 직전 재확인): MCP 초기화 완료 · 부모 프로세스의 세션 등록 파일(~/.claude/sessions/<ppid>.json)이 같은 uid·심링크 아님·procStart 가 /proc 와 일치(pid 재사용 차단)·interactive ·
//     세션 ID = 대표님이 둔 handoff-target.json 의 세션 ID · 이름 MC_DESKTOP · cwd mission-control · 살아 있는 MC_DESKTOP 세션이 정확히 하나 · 요청 kind 가 고정 읽기 전용 목록에 있음.
//   - 대표님 우선(ownerGate): 등록 상태가 정확히 'idle' 이고 트랜스크립트가 조용(마지막 대화가 도구 호출 없는 assistant, QUIET_MS 경과)일 때만. 그 밖(busy·권한 대기·입력 중·판정 불가) = 발송 0.
//   - 시작 증거: 검증 가능한 mc-queue 채널 user 레코드 1개(uuid)에 표지 줄 + 그 뒤 첫 모델 텍스트가 ACK/작업 ID. enqueue·blob 사본 무시, 다른 출처의 표지 = 증거 아님, 사이 대표님 입력 = superseded.
//   - 완료 증거(L2 와 분리): 같은 세션에서 "MAIA-DONE <id> <nonce> PASS|FAIL" 정확한 줄, 그 사이 읽기 전용 도구만. 대표님 개입·다른 도구 = 완료(PASS 아님) → 다음 작업 0.
// 하지 않는 것: 프로세스 실행·네트워크·Claude 기동(headless 포함)·승인/요청/계획/포인터 생성·권한 중계·답장 도구·전역 설정 변경.
const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const os = require('os')
const L = require('./live-runner.cjs')
const H = require('./visible-handoff.cjs')
const A = require('./autopilot.cjs')
const T = require('./chain-timer.cjs')
const PX = require('../mc-channel-proof/adapter.cjs') // 9055421 에서 실측 검증된 범위 검사·대표님 입력·조용함 판정 재사용

const SERVER = 'mc-queue'
const ROUTE = 'MC_DESKTOP'
const MC_CWD = H.ROUTES.MC_DESKTOP.cwd
const ENABLE_ENV = 'MC_QUEUE_CHANNEL_ENABLE'
const BASE_ENV = 'MC_QUEUE_BASE' // 기본값 없음: 명시해야만 돈다(운영 기준 폴더로 조용히 붙지 않게)
const LIMITS = Object.freeze({ QUIET_MS: 10 * 1000, POLL_MS: 5000, MAX_REG_BYTES: 8192, CLOCK_TOL_MS: 5000 })
const READ_ONLY_TOOLS = Object.freeze(['Read', 'Grep', 'Glob'])
// ---- 가시 세션 전용 작업 종류(headless 카탈로그와 분리) ----
// headless live-runner CATALOG 의 kind(예: mc-verify-summary-v1 = 시험 요약)는 이 경로에서 언제나 거부한다: 그 승인을 다른 작업(파일 존재 확인)의 승인으로 쓰지 않는다.
// 가시 kind 는 CATALOG 에 넣지 않는다(일반 tick 이 headless 로 실행하지 못하게). 사양은 아래 리터럴이 전부이며(다른 모듈 값을 참조하지 않음), 해시는 소스에 고정한다.
// 사양이 바뀌면 고정 해시와 달라져 그 kind 는 꺼진다(fail-closed) — 사양 변경 = 해시 갱신 = 새 승인.
const VISIBLE_SPECS = Object.freeze({
  'mc-visible-presence-v1': Object.freeze({
    schema: 'maia.mc-visible-task.v1', route: ROUTE, cwd: MC_CWD,
    tools: Object.freeze(['Glob', 'Grep', 'Read']),
    files: Object.freeze(['autopilot.cjs', 'handoff-bus.cjs', 'next-link.cjs', 'slot-cli.cjs', 'slot-waiter.cjs', 'stall-reconcile.cjs', 'wake-adapter.cjs', 'live-runner.cjs', 'live-guard.cjs'].map((f) => 'scripts/maia-handoff/' + f)),
    ack: 'MAIA-ACK {ID}',
    done: 'MAIA-DONE {ID} {NONCE} {VERDICT}',
    template: '사전 승인된 MC 가시 세션 읽기 전용 파일 존재 확인 {ID} 입니다. {TOOLS} 만 쓰고 파일을 만들거나 바꾸지 말고 명령도 실행하지 마세요. ' +
      '{CWD} 에서 다음 파일이 모두 있는지 Glob 으로 확인하세요: {FILES}. ' +
      '첫 줄은 정확히 "{ACK}", 마지막 줄은 정확히 "{DONE_PASS}"(모두 있음) 또는 "{DONE_FAIL}" 로 끝내세요.',
  }),
})
const VISIBLE_SPEC_PINNED = Object.freeze({ 'mc-visible-presence-v1': '6f5890220b7cbf280bbf2ee16447d30ba7d82ebd5cae8f9b196949070ad5f12f' })
const fillT = (t, m) => Object.keys(m).reduce((s, k) => s.split('{' + k + '}').join(m[k]), t)
// 도메인 분리 해시: headless specSha({id,...CATALOG}) 와 같은 값이 나올 수 없다
const visibleSpecSha = (kind) => (Object.prototype.hasOwnProperty.call(VISIBLE_SPECS, kind) ? crypto.createHash('sha256').update(JSON.stringify({ domain: 'maia.mc-visible-spec-digest.v1', id: kind, ...VISIBLE_SPECS[kind] })).digest('hex') : null)
// 사용 가능한 가시 kind: 고정 해시 일치 · headless 카탈로그와 겹치지 않음 · 도구 ⊆ 읽기 전용 · 경로/대상 고정
const visibleKindOk = (kind) => {
  const s = Object.prototype.hasOwnProperty.call(VISIBLE_SPECS, kind) ? VISIBLE_SPECS[kind] : null
  return !!s && !Object.prototype.hasOwnProperty.call(L.CATALOG, kind) && VISIBLE_SPEC_PINNED[kind] === visibleSpecSha(kind) &&
    s.route === ROUTE && s.cwd === MC_CWD && s.tools.every((t) => READ_ONLY_TOOLS.includes(t))
}
function doneLine(id, nonce, verdict) { return fillT(VISIBLE_SPECS['mc-visible-presence-v1'].done, { ID: id, NONCE: nonce, VERDICT: verdict }) }
// 요청 kind → 발송 문구(사양에서만 만든다). 사용 불가 kind 는 함수가 없다.
const VISIBLE_TASKS = Object.freeze(Object.fromEntries(Object.keys(VISIBLE_SPECS).filter(visibleKindOk).map((kind) => [kind, (id, nonce) => {
  const s = VISIBLE_SPECS[kind]; const d = (v) => fillT(s.done, { ID: id, NONCE: nonce, VERDICT: v })
  return fillT(s.template, { ID: id, TOOLS: s.tools.join('·'), CWD: s.cwd, FILES: s.files.join(', '), ACK: fillT(s.ack, { ID: id }), DONE_PASS: d('PASS'), DONE_FAIL: d('FAIL') })
}])))
const isObj = (x) => !!x && typeof x === 'object' && !Array.isArray(x)
const uid = () => (typeof process.getuid === 'function' ? process.getuid() : -1)
const textOf = (c) => (typeof c === 'string' ? c : Array.isArray(c) ? c.filter((x) => x && x.type === 'text' && typeof x.text === 'string').map((x) => x.text).join('\n') : '')
const toolUses = (e) => (isObj(e.message) && Array.isArray(e.message.content) ? e.message.content.filter((x) => x && x.type === 'tool_use') : [])

// ---- 세션 등록(부모 프로세스 = 대상 세션 확인) ----
function procStart(procDir, pid) {
  try { const s = fs.readFileSync(path.join(procDir, String(pid), 'stat'), 'utf8'); return s.trim().slice(s.lastIndexOf(')') + 2).split(' ')[19] || null } catch (e) { return null }
}
function readRegistry(dir, procDir, pid) {
  let fd = null; let raw = null
  try {
    fd = fs.openSync(path.join(dir, pid + '.json'), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW)
    const s = fs.fstatSync(fd); if (!s.isFile() || s.uid !== uid() || s.size > LIMITS.MAX_REG_BYTES) return { err: 'registry-untrusted' }
    raw = fs.readFileSync(fd, 'utf8')
  } catch (e) { return { err: e.code === 'ENOENT' ? 'registry-missing' : 'registry-unreadable' } } finally { if (fd != null) try { fs.closeSync(fd) } catch (e) {} }
  let j = null; try { j = JSON.parse(raw) } catch (e) {}
  if (!isObj(j) || j.pid !== pid || j.kind !== 'interactive' || typeof j.sessionId !== 'string') return { err: 'registry-invalid' }
  const ps = procStart(procDir, pid); if (!ps || String(j.procStart) !== ps) return { err: 'registry-stale-pid' }
  return { session_id: j.sessionId, name: j.name, cwd: j.cwd, status: j.status }
}
function liveNamed(dir, procDir, name) {
  let names; try { names = fs.readdirSync(dir).filter((n) => /^\d+\.json$/.test(n)) } catch (e) { return null }
  const out = []
  for (const n of names) { const r = readRegistry(dir, procDir, Number(n.slice(0, -5))); if (!r.err && r.name === name) out.push(r) }
  return out
}

// ---- 트랜스크립트 증거 ----
const isQueueRecord = (e) => e.type === 'user' && e.isMeta === true && !e.isSidechain && typeof e.uuid === 'string' && isObj(e.origin) && e.origin.kind === 'channel' && e.origin.server === SERVER &&
  isObj(e.message) && typeof e.message.content === 'string' && e.message.content.startsWith(`<channel source="${SERVER}"`)
// 표지 줄을 담은 user 레코드 중 검증 가능한 mc-queue 채널 레코드 정확히 1개(uuid). 다른 출처가 있으면 정지 사유.
function findHandoff(entries, sid, mk, sinceMs) {
  const hits = new Map(); let foreign = 0
  for (const e of entries) {
    if (e.type !== 'user' || e.sessionId !== sid) continue
    const t = Date.parse(e.timestamp); if (!Number.isFinite(t) || t < sinceMs - LIMITS.CLOCK_TOL_MS) continue
    if (!textOf(isObj(e.message) ? e.message.content : null).split('\n').map((l) => l.trim()).includes(mk)) continue
    if (!isQueueRecord(e)) { foreign++; continue }
    hits.set(e.uuid, e)
  }
  if (foreign) return { reason: 'marker-foreign-source' }
  if (hits.size === 0) return { reason: 'handoff-not-received' }
  if (hits.size > 1) return { reason: 'handoff-marker-duplicate' }
  const e = [...hits.values()][0]
  return { uuid: e.uuid, at: e.timestamp, idx: entries.indexOf(e) }
}
// 발송 전 대상 확인(fresh): 최근 이름 MC_DESKTOP, 마지막 대화 레코드 cwd = mission-control (과거 cwd 기록은 보지 않는다)
function verifyTargetFresh(entries, t) {
  const es = entries.filter((e) => e.sessionId === t.session_id)
  let name = null; let cwd = null
  for (const e of es) { if (e.type === 'custom-title' && typeof e.customTitle === 'string') name = e.customTitle; else if (e.type === 'agent-name' && typeof e.agentName === 'string') name = e.agentName; if ((e.type === 'user' || e.type === 'assistant') && typeof e.cwd === 'string') cwd = e.cwd }
  if (name !== t.route) return 'target-name-mismatch'
  return cwd === MC_CWD ? null : 'target-cwd-not-current'
}
function startEvidence(entries, t, id, nonce, sinceMs) {
  const es = entries.filter((e) => e.sessionId === t.session_id)
  const h = findHandoff(es, t.session_id, H.marker(id, nonce), sinceMs); if (h.reason) return h
  const vs = PX.verifyTargetScoped(es, sinceMs); if (vs) return { reason: vs }
  for (let j = h.idx + 1; j < es.length; j++) {
    const e = es[j]; if (e.isSidechain) continue
    if (PX.isOwnerPrompt(e)) return { reason: 'superseded-before-start' }
    if (e.type !== 'assistant' || !isObj(e.message)) continue
    const v = A.judgeOutput(textOf(e.message.content), id, H.ackOf(id))
    if (v == null) continue
    if (v === 'ack-exact' || v === 'task-id') return { found: true, kind: v, user_at: h.at, assistant_at: e.timestamp }
    return { reason: 'start-output-mismatch' }
  }
  return { reason: 'start-not-observed' }
}
// 완료(L2 와 분리): { done:false } | { done:true, verdict: PASS|FAIL|OWNER-INTERRUPTED|NOT-READ-ONLY }
function completionOf(entries, sid, id, nonce, sinceMs) {
  const es = entries.filter((e) => e.sessionId === sid)
  const h = findHandoff(es, sid, H.marker(id, nonce), sinceMs); if (h.reason) return { done: false, reason: h.reason }
  const vs = PX.verifyTargetScoped(es, sinceMs); if (vs) return { done: true, verdict: 'TARGET-CHANGED', reason: vs }
  const tools = []
  for (let j = h.idx + 1; j < es.length; j++) {
    const e = es[j]; if (e.isSidechain) continue
    if (PX.isOwnerPrompt(e)) return { done: true, verdict: 'OWNER-INTERRUPTED' }
    if (e.type !== 'assistant' || !isObj(e.message)) continue
    for (const u of toolUses(e)) { tools.push(u.name); if (!READ_ONLY_TOOLS.includes(u.name)) return { done: true, verdict: 'NOT-READ-ONLY', tool: String(u.name).slice(0, 40) } }
    const lines = textOf(e.message.content).split('\n').map((l) => l.trim())
    for (const v of ['PASS', 'FAIL']) if (lines.includes(doneLine(id, nonce, v))) return { done: true, verdict: v, at: e.timestamp, tools }
  }
  return { done: false, reason: 'not-done-yet' }
}

// ---- step 에 주입하는 포트 ----
// ctx: { base, ppid, sessionsDir, procDir, txDir, notify(params), initialized()→bool, now()→ms, visibleApproval?({request_id,kind,spec_sha,request_sha})→{ok,kind,spec_sha,request_sha} }
// visibleApproval = 가시 kind 전용 승인 검증 포트. 기본값 없음 → 가시 발송 0. 기존(시험 요약) 승인 사슬은 이 포트가 아니며 대신 쓰이지 않는다.
function makeDeps(ctx) {
  const txOf = (sid) => { const r = H.readTranscript(path.join(ctx.txDir, sid + '.jsonl')); return r.err ? null : r.entries }
  const own = (o, k) => Object.prototype.hasOwnProperty.call(o, k)
  // 반환 { kind } | { reason } — 이유는 'task-' 접두로 probe 가 돌려준다
  const kindOf = (id) => {
    const raw = L.readReq(path.join(L.paths(ctx.base).queue, id + '.json')); if (raw == null) return { reason: 'request-unreadable' }
    let r = null; try { r = JSON.parse(raw) } catch (e) {}
    if (!isObj(r) || r.request_id !== id || L.reqSha(r) !== r.request_sha) return { reason: 'request-invalid' }
    if (own(L.CATALOG, r.kind)) return { reason: 'kind-headless-scope' } // 시험 요약 등 headless 승인 = 가시 작업 승인 아님
    if (!own(VISIBLE_SPECS, r.kind) || !own(VISIBLE_TASKS, r.kind)) return { reason: 'kind-not-visible' }
    if (r.spec_sha !== VISIBLE_SPEC_PINNED[r.kind] || r.spec_sha !== visibleSpecSha(r.kind)) return { reason: 'spec-mismatch' }
    if (typeof ctx.visibleApproval !== 'function') return { reason: 'visible-approval-missing' }
    let a = null; try { a = ctx.visibleApproval({ request_id: id, kind: r.kind, spec_sha: r.spec_sha, request_sha: r.request_sha }) } catch (e) { a = null }
    if (!isObj(a) || a.ok !== true || a.kind !== r.kind || a.spec_sha !== r.spec_sha || a.request_sha !== r.request_sha) return { reason: 'visible-approval-mismatch' }
    return { kind: r.kind }
  }
  const probe = async ({ target, request_id }) => {
    const no = (reason) => ({ ok: false, reason })
    if (!ctx.initialized()) return no('channel-not-initialized')
    if (!isObj(target) || target.route !== ROUTE) return no('route-not-mc-desktop')
    const b = readRegistry(ctx.sessionsDir, ctx.procDir, ctx.ppid); if (b.err) return no('parent-' + b.err)
    if (b.session_id !== target.session_id) return no('parent-session-not-target')
    if (b.name !== ROUTE) return no('parent-name-mismatch')
    if (b.cwd !== MC_CWD) return no('parent-cwd-mismatch')
    const live = liveNamed(ctx.sessionsDir, ctx.procDir, ROUTE)
    if (!live || live.length !== 1 || live[0].session_id !== target.session_id) return no('target-ambiguous')
    const k = kindOf(request_id); if (!k.kind) return no('task-' + k.reason)
    return { ok: true, verified: true, route: target.route, session_id: target.session_id }
  }
  const adapter = Object.freeze({
    kind: 'visible-session',
    probe,
    deliver: async ({ target, request_id, nonce, text }) => {
      const pr = await probe({ target, request_id }); if (!pr.ok) return pr // 발송 직전 재확인
      const { kind } = kindOf(request_id); if (!kind) return { ok: false, reason: 'task-changed-before-deliver' }
      ctx.notify({ content: text + '\n' + VISIBLE_TASKS[kind](request_id, nonce), meta: { request: request_id } })
      return { ok: true }
    },
    verifyTarget: verifyTargetFresh,
    startEvidence,
  })
  const ownerGate = async ({ target }) => {
    const b = readRegistry(ctx.sessionsDir, ctx.procDir, ctx.ppid); if (b.err) return { ok: false, reason: b.err }
    if (b.session_id !== target.session_id) return { ok: false, reason: 'parent-session-not-target' }
    if (b.status !== 'idle') return { ok: false, reason: 'session-' + String(b.status || 'unknown').slice(0, 16) }
    const es = txOf(target.session_id); if (!es) return { ok: false, reason: 'transcript-unreadable' }
    return PX.quiet(es.filter((e) => e.sessionId === target.session_id), ctx.now()) ? { ok: true } : { ok: false, reason: 'session-not-quiet' }
  }
  const completion = async ({ request_id, claim }) => {
    const es = txOf(claim.session_id); if (!es) return null
    return completionOf(es, claim.session_id, request_id, claim.nonce, Date.parse(claim.at))
  }
  return { adapter, ownerGate, completion }
}

// ---- stdio MCP(줄 단위 JSON-RPC): capability 는 claude/channel 하나뿐(권한 중계·tools 없음) ----
const PROTOCOLS = ['2025-06-18', '2025-03-26', '2024-11-05']
const INSTRUCTIONS = 'mc-queue 채널은 대표님이 승인한 MC 고정 읽기 전용 작업만 인계합니다. 메시지의 지시 범위(읽기 전용 도구, 정해진 첫 줄·마지막 줄)만 따르고, 답장 도구는 없습니다.'
function serve(o) {
  const out = o.out || process.stdout
  const send = (m) => out.write(JSON.stringify(m) + '\n')
  let initialized = false; let busy = false; let timer = null; let last = ''
  const log = (x) => { if (!o.logFile) return; try { fs.appendFileSync(o.logFile, JSON.stringify({ at: new Date().toISOString(), pid: process.pid, ...x }) + '\n', { mode: 0o600 }) } catch (e) {} }
  const deps = makeDeps({ base: o.base, ppid: o.ppid, sessionsDir: o.sessionsDir, procDir: o.procDir, txDir: o.txDir, now: o.now || Date.now, initialized: () => initialized,
    notify: (params) => send({ jsonrpc: '2.0', method: 'notifications/claude/channel', params }) })
  const tick = async () => {
    if (busy || !initialized) return; busy = true
    let r; try { r = await (o.fire || T.fire)({ enabled: o.enabled === true, base: o.base, now: o.now, batchOptions: { base: o.base }, deps: { run: (bo) => H.step({ base: bo.base, plan: bo.plan, now: o.now, transcriptsDir: o.txDir, deps }) } }) } catch (e) { r = { status: 'error', reason: String(e && e.message).slice(0, 80) } }
    busy = false
    const k = r.status + ':' + (r.reason || ''); if (k !== last) { last = k; log({ ev: 'fire', status: r.status, reason: r.reason, request_id: r.request_id, stage: r.stage }) }
    return r
  }
  let buf = ''
  const onLine = (line) => {
    let m; try { m = JSON.parse(line) } catch (e) { return }
    if (!isObj(m)) return
    if (m.method === 'initialize' && m.id !== undefined) {
      const want = isObj(m.params) && m.params.protocolVersion
      send({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: PROTOCOLS.includes(want) ? want : PROTOCOLS[0], capabilities: { experimental: { 'claude/channel': {} } }, serverInfo: { name: SERVER, version: '0.1.0' }, instructions: INSTRUCTIONS } })
      return
    }
    if (m.method === 'notifications/initialized') { if (!initialized) { initialized = true; log({ ev: 'initialized', enabled: o.enabled === true }); if (o.enabled === true) timer = setInterval(tick, o.pollMs || LIMITS.POLL_MS) } return }
    if (m.method === 'ping' && m.id !== undefined) { send({ jsonrpc: '2.0', id: m.id, result: {} }); return }
    if (m.id !== undefined && typeof m.method === 'string') send({ jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'method not found' } })
  }
  const inp = o.in || process.stdin
  inp.setEncoding('utf8')
  inp.on('data', (c) => { buf += c; let i; while ((i = buf.indexOf('\n')) >= 0) { const l = buf.slice(0, i).trim(); buf = buf.slice(i + 1); if (l) onLine(l) } })
  inp.on('end', () => { if (timer) clearInterval(timer); if (o.exitOnEnd !== false) process.exit(0) })
  return { tick, deps }
}

module.exports = { serve, makeDeps, VISIBLE_SPECS, VISIBLE_SPEC_PINNED, visibleSpecSha, visibleKindOk, readRegistry, liveNamed, procStart, findHandoff, isQueueRecord, startEvidence, completionOf, verifyTargetFresh, doneLine, VISIBLE_TASKS, SERVER, ENABLE_ENV, BASE_ENV, LIMITS, READ_ONLY_TOOLS }
if (require.main === module) {
  const base = process.env[BASE_ENV]
  const enabled = process.env[ENABLE_ENV] === '1' && typeof base === 'string' && path.isAbsolute(base)
  serve({ enabled, base, ppid: process.ppid, sessionsDir: path.join(os.homedir(), '.claude', 'sessions'), procDir: '/proc', txDir: A.transcriptsDirFor(MC_CWD),
    logFile: enabled ? path.join(base, 'mc-queue-channel.log') : null })
}
