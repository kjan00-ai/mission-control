#!/usr/bin/env node
'use strict'
// MC-LIFECYCLE-1946 — 작업 수명주기 영속 대조기(후보, 관측 전용).
// 대상: 직접 지시(로컬/RC)·자동 배정(워렌 입력·mc-queue 채널) 모두. 프로젝트·세션/세대·작업 ID·turn(prompt) ID 로 항목을 식별하고
//   접수 → 실제 모델 시작 → 실제 도구 시작 → 턴 종료 → 산출물(MAIA-TASK-END 커밋)·L2 → 다음 승인 작업 배정 → 실제 착수 를 근거로 대조해 영속한다.
// 원칙:
//   - 관측만 한다. 발송·승인·연결 생성·재시도·프로세스 기동 없음. 추적 증거는 어떤 발송의 근거도 아니다(기존 승인·대표님 우선·L2 관문 그대로).
//   - 원문 미저장: 기록에는 ID·시각·사유 코드·해시(sha256)·불리언만 남는다. 프롬프트·응답·도구 인자는 저장·출력하지 않는다.
//   - 일반 질문(라벨 없는 입력)·서브에이전트/백그라운드 종료(task-notification·사이드체인)는 업무 완료로 세지 않는다.
//   - 직접 출처를 증명할 수 없으면 unknown(자동/직접 구분은 메타데이터 영수증이 있어야 한다 — 트랜스크립트만으로는 같은 'typed' 다).
//   - 재시작 안전: 매 tick 은 원천(트랜스크립트·큐 기록)에서 처음부터 다시 판정하고, 사건 ID = sha(항목 키·단계·근거 uuid) 로 중복 기록을 막는다.
//   - 감지기 건강은 감지기 밖에서 본다: heartbeat.json·checkpoint.json 을 읽는 read-only `status`(감지기를 돌리지 않음).
// 하지 않는 것: 전역 설정·훅 등록·상시 서비스·네트워크·GitHub. CLI 는 MAIA_LIFECYCLE_ENABLE=1 일 때만 tick/watch 가 쓴다(status 는 언제나 읽기 전용).
const fs = require('fs')
const os = require('os')
const path = require('path')
const crypto = require('crypto')

const SCHEMA = 'maia.lifecycle.v1'
const RECEIPT_SCHEMA = 'maia.lifecycle.receipt.v1'
const ENABLE_ENV = 'MAIA_LIFECYCLE_ENABLE'
const LABEL = '[워렌 배정]'
const ID_RE = /^[A-Za-z0-9._:-]{1,80}$/
const SID_RE = /^[A-Za-z0-9-]{1,64}$/
const COMMIT_RE = /^[0-9a-f]{40}$/
const HEX64 = /^[0-9a-f]{64}$/
const LIMITS = Object.freeze({
  MAX_TRANSCRIPT: 256 * 1024 * 1024,
  ORDER_TOL_MS: 2000, // 같은 턴 안 기록 시각 역전 허용(하네스 부착물이 ms 단위로 앞선다)
  STALE_MS: 30 * 60 * 1000, // 끝나지 않은 항목이 이 시간 넘게 새 기록 없음 + 세션 생존 불명/꺼짐 = stale
  RECEIPT_MISSING_MS: 10 * 60 * 1000, // 영수증 발송 뒤 이 시간 안에 접수 기록이 없으면 누락
  START_WINDOW_MS: 15 * 60 * 1000, // 다음 작업 발송 뒤 착수 기록이 없으면 발송 후 시작 없음
  HEARTBEAT_MAX_MS: 5 * 60 * 1000, // status: 하트비트가 이보다 오래되면 감지기 정지로 본다
  LAG_TOL_MS: 2 * 60 * 1000, // status: 체크포인트 뒤에 파일이 자란 채로 이 시간이 지나면 뒤처짐
  HEAD_BYTES: 4096,
  MAX_RECEIPT_BYTES: 2048,
})
const isObj = (x) => !!x && typeof x === 'object' && !Array.isArray(x)
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex')
const ts = (x) => (typeof x === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(x) ? Date.parse(x) : NaN)
const iso = (ms) => (Number.isFinite(ms) ? new Date(ms).toISOString() : null)

// ---------------- 기록 분류(원문은 판정에만 쓰고 버린다) ----------------
const textOf = (c) => (typeof c === 'string' ? c : Array.isArray(c) ? c.filter((x) => x && x.type === 'text' && typeof x.text === 'string').map((x) => x.text).join('\n') : '')
const contentOf = (e) => (isObj(e.message) ? e.message.content : null)
const hasToolResult = (e) => Array.isArray(contentOf(e)) && contentOf(e).some((x) => x && x.type === 'tool_result')
const toolUses = (e) => (Array.isArray(contentOf(e)) ? contentOf(e).filter((x) => x && x.type === 'tool_use' && typeof x.id === 'string') : [])
const isInterrupt = (e) => e.type === 'user' && (typeof e.interruptedMessageId === 'string' || /^\[Request interrupted by user/.test(textOf(contentOf(e)).trim()))
const isApiError = (e) => e.type === 'assistant' && (e.isApiErrorMessage === true || (isObj(e.message) && e.message.model === '<synthetic>' && typeof e.error === 'string'))
const LIMIT_RE = /rate_limit|usage_limit|quota|billing|prompt_too_long|context_length|max_tokens_exceeded/i
const isLimitError = (e) => LIMIT_RE.test(String(e.error || '')) || LIMIT_RE.test(String(e.apiError || '')) || (isObj(e.message) && e.message.stop_reason === 'max_tokens')
// 권한 거부(자동 모드 분류기·사용자 거부): 마지막 도구 결과가 오류이며 거부 형태. 원문은 검사만 하고 남기지 않는다.
const DENY_RE = /permission (?:to use|denied)|was (?:denied|blocked|rejected)|user (?:rejected|denied|doesn't want)|denied by|blocked by (?:the )?(?:auto mode|hook|policy)/i
const toolResults = (e) => (Array.isArray(contentOf(e)) ? contentOf(e).filter((x) => x && x.type === 'tool_result') : [])
const trText = (r) => (typeof r.content === 'string' ? r.content : textOf(r.content))

// 입력(프롬프트) 분류. 반환 { kind, task_id, nonce, provenance_hint } | null(프롬프트 아님)
//   queue-handoff : mc-queue 채널 + `MAIA-HANDOFF <id> <nonce>` 정확한 한 줄
//   assignment    : 첫 줄 `[워렌 배정] <ID>` 또는 `[워렌 배정] [<ID>]` (출처 표시일 뿐 — 자동/직접 판정 근거 아님)
//   notification  : 백그라운드·서브에이전트 완료 알림(task-notification) — 업무 완료 아님
//   channel-other : 그 밖 채널 입력(출처 불명)
//   unlabeled     : 라벨 없는 사람 입력(일반 질문·직접 대화) — 작업 ID 에 묶지 않는다
function classifyPrompt(e) {
  if (e.type !== 'user' || e.isSidechain === true || hasToolResult(e) || isInterrupt(e) || e.isCompactSummary === true) return null
  const o = isObj(e.origin) ? e.origin : {}
  const txt = textOf(contentOf(e)); if (!txt.trim()) return null
  if (e.isMeta === true && o.kind !== 'channel') return null // 하네스 메타(명령 출력 등)
  if (o.kind === 'task-notification' || e.promptSource === 'system' && o.kind !== 'channel') return { kind: 'notification' }
  const lines = txt.split('\n').map((x) => x.trim())
  if (o.kind === 'channel') {
    const inner = lines.map((l) => l.replace(/^<channel[^>]*>/, '').replace(/<\/channel>$/, '').trim())
    const hs = inner.map((l) => /^MAIA-HANDOFF ([A-Za-z0-9._:-]{1,80}) ([A-Za-z0-9._-]{8,128})$/.exec(l)).filter(Boolean)
    if (o.server === 'mc-queue' && hs.length === 1) return { kind: 'queue-handoff', task_id: hs[0][1], nonce: hs[0][2], channel: 'mc-queue' }
    return { kind: 'channel-other', channel: typeof o.server === 'string' ? o.server.slice(0, 32) : 'unknown' }
  }
  const first = lines.find((l) => l) || ''
  if (first.startsWith(LABEL)) {
    const m = /^\[워렌 배정\] \[?([A-Za-z0-9._:-]{1,80}?)\]?(?:\s|$)/.exec(first)
    if (m && ID_RE.test(m[1])) return { kind: 'assignment', task_id: m[1] }
    return { kind: 'assignment-malformed' }
  }
  return { kind: 'unlabeled' }
}

// ---------------- 턴 판정 ----------------
// turn = 프롬프트 1건부터 다음 프롬프트 전까지(본선). 반환 단계 근거(uuid·시각)와 끝 상태.
function judgeTurn(recs) {
  const p = recs[0]; const t0 = ts(p.timestamp)
  const r = { prompt_uuid: p.uuid, model_start: null, tool_start: null, end: null, order_inverted: false, subagent_events: 0 }
  const uses = new Map(); let lastA = -1; let lastSig = -1
  recs.forEach((e, i) => {
    if (i === 0) return
    const t = ts(e.timestamp)
    if (Number.isFinite(t) && Number.isFinite(t0) && t < t0 - LIMITS.ORDER_TOL_MS && e.uuid) r.order_inverted = true
    if (e.type === 'assistant' && !isApiError(e)) {
      if (!r.model_start) r.model_start = { uuid: e.uuid, at: iso(t) }
      for (const u of toolUses(e)) uses.set(u.id, { at: t, uuid: e.uuid })
      lastA = i; lastSig = i
    } else if (e.type === 'assistant') { lastA = i; lastSig = i }
    else if (e.type === 'user' && hasToolResult(e)) {
      for (const x of toolResults(e)) if (uses.has(x.tool_use_id) && x.is_error !== true && !r.tool_start) r.tool_start = { uuid: uses.get(x.tool_use_id).uuid, result_uuid: e.uuid, at: iso(t) }
      lastSig = i
    } else if (isInterrupt(e)) lastSig = i
    else if (e.type === 'attachment' && isObj(e.attachment) && e.attachment.type === 'queued_command' && isObj(e.attachment.origin) && e.attachment.origin.kind === 'task-notification') r.subagent_events++
  })
  const L = lastSig >= 0 ? recs[lastSig] : null
  const after = (i, pred) => recs.slice(i + 1).some(pred)
  const ended = (i) => after(i, (x) => x.type === 'system' && (x.subtype === 'turn_duration' || x.subtype === 'stop_hook_summary'))
  if (!L) r.end = { state: 'received-not-started' }
  else if (isInterrupt(L)) r.end = { state: 'interrupted', uuid: L.uuid, at: iso(ts(L.timestamp)) }
  else if (isApiError(L)) r.end = { state: isLimitError(L) ? 'limit' : 'error', code: String(L.error || L.apiError || 'unknown').slice(0, 40), uuid: L.uuid, at: iso(ts(L.timestamp)) }
  else if (L.type === 'user') { // 도구 결과 뒤 응답 전
    const res = toolResults(L); const den = res.some((x) => x.is_error === true && DENY_RE.test(trText(x)))
    r.end = den ? { state: 'permission-denied', uuid: L.uuid, at: iso(ts(L.timestamp)) } : { state: 'in-progress', uuid: L.uuid }
  } else {
    const m = L.message || {}
    const pending = toolUses(L).filter((u) => !recs.slice(lastSig + 1).some((x) => toolResults(x).some((y) => y.tool_use_id === u.id)))
    if (pending.length) r.end = { state: 'tool-or-permission-wait', uuid: L.uuid } // 실행 중과 권한 대기는 기록으로 구분 불가
    else if (m.stop_reason === 'end_turn' || m.stop_reason === 'stop_sequence') r.end = ended(lastSig) ? { state: 'turn-ended', uuid: L.uuid, at: iso(ts(L.timestamp)) } : { state: 'turn-ending', uuid: L.uuid, at: iso(ts(L.timestamp)) }
    else if (m.stop_reason === 'max_tokens') r.end = { state: 'limit', code: 'max_tokens', uuid: L.uuid }
    else r.end = { state: 'in-progress', uuid: L.uuid }
  }
  return r
}

// ---------------- 세션 파생: 트랜스크립트 1개 → 항목들 ----------------
// o: { project, cwd, winStopBridge, endEvidence(entries, claim, mode), verifyCommit(commit) }
function deriveSession(entries, sid, o) {
  const main = entries.filter((e) => isObj(e) && e.sessionId === sid && e.isSidechain !== true)
  const side = entries.filter((e) => isObj(e) && e.sessionId === sid && e.isSidechain === true).length
  const gen = { derived_from: null, via: null, continued_in: null }
  for (const e of entries) {
    if (e.type === 'derived-from' && Array.isArray(e.sessions) && isObj(e.sessions[0])) { gen.derived_from = SID_RE.test(e.sessions[0].id || '') ? e.sessions[0].id : null; gen.via = String(e.sessions[0].via || '').slice(0, 16) }
    if (e.type === 'continued-in' && SID_RE.test(e.continuedInSessionId || '')) gen.continued_in = e.continuedInSessionId
  }
  const rc = main.some((e) => e.type === 'system' && e.subtype === 'bridge_status')
  // 프롬프트 경계
  const marks = []; main.forEach((e, i) => { const c = classifyPrompt(e); if (c) marks.push({ i, c }) })
  const turns = marks.map((m, k) => ({ ...m, recs: main.slice(m.i, k + 1 < marks.length ? marks[k + 1].i : main.length) }))
  // 항목 = 배정 프롬프트(assignment·queue-handoff) 부터 다음 배정 프롬프트 전까지. 사이 일반 입력·알림 턴은 그 항목의 후속 턴(대표님 개입 표시)
  const items = []; const general = []
  let cur = null
  for (const t of turns) {
    const isAssign = t.c.kind === 'assignment' || t.c.kind === 'queue-handoff'
    const p = t.recs[0]
    if (isAssign) {
      cur = { project: o.project, session_id: sid, generation: gen, task_id: t.c.task_id, kind: t.c.kind, nonce: t.c.nonce || null,
        prompt_uuid: p.uuid, prompt_id: typeof p.promptId === 'string' ? p.promptId : null, turn_position: isObj(p.turnPosition) ? { prompt: p.turnPosition.promptIndex, turn: p.turnPosition.turnIndex } : null,
        prompt_source: typeof p.promptSource === 'string' ? p.promptSource : null, origin_kind: isObj(p.origin) ? p.origin.kind || null : null,
        prompt_sha: sha(textOf(contentOf(p))), received_at: iso(ts(p.timestamp)), rc_enabled: rc, turns: [], interjections: 0, notifications: 0, spanStart: t.i, spanEnd: null }
      items.push(cur)
    } else if (cur && (t.c.kind === 'unlabeled' || t.c.kind === 'channel-other' || t.c.kind === 'assignment-malformed')) cur.interjections++
    else if (cur && t.c.kind === 'notification') cur.notifications++
    if (!isAssign && t.c.kind !== 'notification') general.push({ session_id: sid, prompt_uuid: p.uuid, kind: t.c.kind, received_at: iso(ts(p.timestamp)), end: judgeTurn(t.recs).end.state })
    if (cur) { cur.turns.push(judgeTurn(t.recs)); cur.spanEnd = t.i + t.recs.length }
  }
  for (const it of items) {
    const span = main.slice(it.spanStart, it.spanEnd)
    const first = it.turns[0]; const last = it.turns[it.turns.length - 1]
    it.model_start = first.model_start; it.tool_start = it.turns.map((x) => x.tool_start).find(Boolean) || null
    it.last_turn = last.end; it.order_inverted = it.turns.some((x) => x.order_inverted)
    it.subagent_events = it.turns.reduce((a, x) => a + x.subagent_events, 0) + 0
    it.last_activity_at = iso(Math.max(...span.map((e) => ts(e.timestamp)).filter(Number.isFinite)))
    it.completion = completionOf(span, it, o)
    it.span_uuids = span.map((e) => e.uuid).filter((u) => typeof u === 'string')
    delete it.turns; delete it.spanStart; delete it.spanEnd
  }
  return { session_id: sid, generation: gen, rc_enabled: rc, items, general, sidechain_records: side }
}

// 완료: 항목 범위 안 최종 end_turn 의 마지막 줄 `MAIA-TASK-END <task> <commit>` + 연결된 턴 종료(wake-auto.endEvidence 재사용) + 커밋 실재.
function completionOf(span, it, o) {
  const pre = `MAIA-TASK-END ${it.task_id} `; const commits = new Set()
  for (const e of span) {
    if (e.type !== 'assistant' || isApiError(e)) continue
    const ls = textOf(contentOf(e)).split('\n').map((x) => x.trim()).filter(Boolean); const l = ls[ls.length - 1] || ''
    if (l.startsWith(pre) && COMMIT_RE.test(l.slice(pre.length))) commits.add(l.slice(pre.length))
  }
  if (!commits.size) return { state: 'none' }
  if (commits.size > 1) return { state: 'ambiguous' }
  const commit = [...commits][0]
  let ev; try { ev = o.endEvidence(span, { task_id: it.task_id, session_id: it.session_id, commit, claimed_at: it.received_at, cwd: o.cwd, winStopBridge: o.winStopBridge === true }, 'summary') } catch (e) { ev = { wait: 'end-evidence-error' } }
  if (ev.reject) return { state: 'rejected', reason: ev.reject, commit }
  if (ev.wait) return { state: 'marker-unlinked', reason: ev.wait, commit }
  const art = o.verifyCommit ? (o.verifyCommit(commit) ? 'commit-verified' : 'commit-unknown') : 'commit-unchecked'
  return { state: 'completed', commit, at: ev.at, end_uuid: ev.uuid, end_evidence: ev.evidence, artifact: art }
}

// ---------------- 외부 근거(읽기 전용): 영수증·큐 기록·L2·다음 연결 ----------------
function readSmallJson(file, max) {
  try { const st = fs.lstatSync(file); if (!st.isFile() || st.size > (max || 8192)) return { err: 'untrusted' }; const j = JSON.parse(fs.readFileSync(file, 'utf8')); return isObj(j) ? { rec: j } : { err: 'invalid' } } catch (e) { return e.code === 'ENOENT' ? { missing: true } : { err: 'unreadable' } }
}
// 영수증(배정 출처 메타데이터): 발송자(워렌·대표님 도구)가 원문 없이 남긴 { schema, task_id, session_id, mode:auto|direct, transport:local|rc|channel, prompt_sha, sent_at }
function readReceipts(dir) {
  const out = []; if (!dir) return out
  let names = []; try { names = fs.readdirSync(dir).filter((n) => /^[A-Za-z0-9._:-]{1,120}\.json$/.test(n)).sort() } catch (e) { return out }
  for (const n of names) {
    const r = readSmallJson(path.join(dir, n), LIMITS.MAX_RECEIPT_BYTES); if (!r.rec) { out.push({ file: n, invalid: r.err || 'invalid' }); continue }
    const x = r.rec
    const ok = x.schema === RECEIPT_SCHEMA && ID_RE.test(x.task_id || '') && SID_RE.test(x.session_id || '') && ['auto', 'direct'].includes(x.mode) && ['local', 'rc', 'channel'].includes(x.transport) && HEX64.test(x.prompt_sha || '') && Number.isFinite(ts(x.sent_at))
    out.push(ok ? { file: n, task_id: x.task_id, session_id: x.session_id, mode: x.mode, transport: x.transport, prompt_sha: x.prompt_sha, sent_at: x.sent_at } : { file: n, invalid: 'schema' })
  }
  return out
}
function provenanceOf(it, receipts, queue) {
  const mine = receipts.filter((r) => !r.invalid && r.task_id === it.task_id && r.session_id === it.session_id)
  const exact = mine.filter((r) => r.prompt_sha === it.prompt_sha)
  if (exact.length > 1) return { provenance: 'unknown', transport: 'unknown', reason: 'receipt-duplicate' }
  if (exact.length === 1) {
    const r = exact[0]
    if (ts(r.sent_at) > ts(it.received_at) + LIMITS.ORDER_TOL_MS) return { provenance: 'unknown', transport: 'unknown', reason: 'receipt-after-receive' } // 순서 역전
    if (it.kind === 'queue-handoff' && r.transport !== 'channel') return { provenance: 'unknown', transport: 'unknown', reason: 'receipt-transport-mismatch' }
    return { provenance: r.mode, transport: r.transport, reason: 'receipt' }
  }
  if (mine.length) return { provenance: 'unknown', transport: 'unknown', reason: 'receipt-prompt-mismatch' }
  if (it.kind === 'queue-handoff' && queue) {
    const s = readSmallJson(path.join(queue.hsent, it.task_id + '.json'))
    if (s.rec && s.rec.nonce === it.nonce) return { provenance: 'auto', transport: 'channel', reason: 'queue-sent-record' }
    return { provenance: 'unknown', transport: 'channel', reason: s.rec ? 'queue-nonce-mismatch' : 'queue-sent-missing' }
  }
  return { provenance: 'unknown', transport: 'unknown', reason: 'no-receipt' }
}
function queuePaths(base) {
  if (!base) return null
  const h = path.join(base, 'handoff'); const v = path.join(base, 'visible'); const a = path.join(v, 'auto')
  return { hsent: path.join(h, 'sent'), hstarts: path.join(h, 'starts'), hholds: path.join(h, 'holds'), hclaims: path.join(h, 'claims'), completions: path.join(v, 'completions'), fired: path.join(a, 'fired'), stops: path.join(a, 'stops'), toolStarts: path.join(a, 'tool-starts') }
}
// L2: 큐 항목 = 채널 완료 원장(verdict). 직접 항목 = l2Dir/<task>.json 메타데이터(서명 없는 정보 — 관문 아님). 기존 L2 관문(서명 영수증)은 건드리지 않는다.
function l2Of(it, q, l2Dir, readCompletion) {
  if (it.kind === 'queue-handoff' && q) {
    let c; try { c = readCompletion ? readCompletion(it.task_id) : readSmallJson(path.join(q.completions, it.task_id + '.json')) } catch (e) { c = { err: 'unreadable' } }
    if (c.missing) return { state: it.completion.state === 'completed' ? 'pending' : 'not-yet' }
    if (!c.rec) return { state: 'invalid', reason: String(c.err || 'invalid').slice(0, 40) }
    const ev = isObj(c.rec.evidence) ? c.rec.evidence : {}
    return { state: c.rec.verdict === 'PASS' ? 'pass' : 'fail', verdict: String(c.rec.verdict).slice(0, 24), source: 'completion-ledger', done_at: typeof c.rec.done_at === 'string' ? c.rec.done_at : null, turn_end_uuid: typeof ev.turn_end_uuid === 'string' ? ev.turn_end_uuid : null, turn_end_in_span: typeof ev.turn_end_uuid === 'string' ? it.span_uuids.includes(ev.turn_end_uuid) : null }
  }
  if (l2Dir) {
    const r = readSmallJson(path.join(l2Dir, it.task_id + '.json'))
    if (r.rec && ['PASS', 'FAIL', 'BLOCKER'].includes(r.rec.verdict)) return { state: r.rec.verdict === 'PASS' ? 'recorded-pass' : 'recorded-fail', source: 'l2-metadata-unsigned' }
    if (r.rec || r.err) return { state: 'invalid' }
  }
  return { state: it.completion.state === 'completed' ? 'not-recorded' : 'not-yet' }
}
// 다음 승인 작업: 서명 연결(links/<successor>.json). MC-LIFECYCLE-INTEGRATION-2006: 기존 서명 검증(local-auto.readLink: 신뢰키·서명·기간·project/route)을 통과한 연결만 승인이다.
//   검증 포트 없음(CLI 신뢰키 미설정) = next-link-unverified(승인 아님). 변조·만료·다른 키·다른 경로 = next-link-invalid.
//   검증된 연결이라도 이 항목과 교차(다른 선행 ID·다른 세션·선행 종류 불일치)면 next-link-cross(승인 아님).
function nextOf(it, o, nowMs) {
  if (it.completion.state !== 'completed') return { state: 'not-applicable' }
  if (!o.linksDir) return { state: 'unknown', reason: 'links-not-configured' }
  let names; try { names = fs.readdirSync(o.linksDir).filter((n) => n.endsWith('.json')).sort() } catch (e) { return { state: 'unknown', reason: 'links-unreadable' } }
  const hits = []
  for (const n of names) {
    const r = readSmallJson(path.join(o.linksDir, n), 4096); if (!r.rec || r.rec.predecessor_task_id !== it.task_id) continue
    hits.push(n)
  }
  if (!hits.length) return { state: 'no-next-approved' }
  if (hits.length > 1) return { state: 'next-ambiguous', count: hits.length }
  const n = hits[0]; const claimed = n.slice(0, -5)
  if (typeof o.verifyLink !== 'function') return { state: 'next-link-unverified', successor: claimed, reason: String(o.verifyLinkErr || 'no-verifier').slice(0, 40) }
  let v; try { v = o.verifyLink(n, nowMs) } catch (e) { v = { reason: 'verify-error' } }
  if (!v || !isObj(v.link)) return { state: 'next-link-invalid', successor: claimed, reason: String((v && v.reason) || 'invalid').slice(0, 40) }
  const k = v.link
  if (k.predecessor_task_id !== it.task_id || k.successor_request_id !== claimed) return { state: 'next-link-cross', successor: claimed, reason: 'link-target' }
  if (k.session_id !== it.session_id) return { state: 'next-link-cross', successor: claimed, reason: 'link-session' }
  const pk = k.predecessor_kind || 'turn-end' // v1 = turn-end
  if ((pk === 'channel-pass') !== (it.kind === 'queue-handoff' && it.completion.end_evidence === 'completion-ledger')) return { state: 'next-link-cross', successor: claimed, reason: 'link-predecessor-kind' }
  const q = queuePaths(o.base); const out = { successor: k.successor_request_id, link_verified: true }
  if (!q) return { state: 'next-approved', ...out, dispatch: 'unknown' }
  const at = (d) => { const r = readSmallJson(path.join(d, out.successor + '.json')); return r.rec ? (typeof r.rec.at === 'string' ? r.rec.at : 'present') : r.missing ? null : 'unreadable' }
  const stop = at(q.stops); const hold = at(q.hholds); const sent = at(q.hsent); const start = at(q.hstarts) || at(q.toolStarts); const fired = at(q.fired)
  if ([stop, hold, sent, start, fired].includes('unreadable')) return { state: 'unknown', ...out, reason: 'queue-unreadable' }
  if (start) return { state: 'next-started', ...out, started_at: start, dispatched_at: sent }
  if (stop) return { state: 'next-stopped', ...out, at: stop }
  if (hold) return { state: 'next-held', ...out, at: hold }
  if (sent) return nowMs - ts(sent) > LIMITS.START_WINDOW_MS ? { state: 'dispatched-not-started', ...out, dispatched_at: sent } : { state: 'dispatched-awaiting-start', ...out, dispatched_at: sent }
  if (fired) return { state: 'fired-not-sent', ...out, fired_at: fired }
  return { state: 'next-approved-not-dispatched', ...out }
}
// 기존 서명 검증 재사용: { verify(name, nowMs) } | { err }. 신뢰키 경로·지문·승인 폴더 규칙은 channel-delivery.loadTrust·approvalDirErr 그대로.
function makeLinkVerifier(f) {
  const C = require('./channel-delivery.cjs'); const LA = require('./local-auto.cjs')
  if (!f || typeof f.approvalDir !== 'string') return { err: 'approval-dir-missing' }
  const dir = LA.linksDir(f.approvalDir)
  const de = C.approvalDirErr(dir, f.base); if (de) return { err: de }
  const tr = C.loadTrust(f.trustKey, f.trustFpr, f.base, f.approvalDir); if (tr.err) return { err: tr.err }
  return { linksDir: dir, verify: (name, nowMs) => LA.readLink(dir, name, tr.trust, nowMs) }
}

// ---------------- 단계 요약(우선순위 고정) ----------------
function phaseOf(it, nowMs, liveness) {
  const c = it.completion.state; const e = it.last_turn.state
  if (c === 'completed') {
    const l2 = it.l2.state; const n = it.next.state
    if (['fail', 'recorded-fail', 'invalid'].includes(l2)) return 'verify-failed'
    if (n === 'next-started') return 'next-started'
    if (['dispatched-not-started', 'dispatched-awaiting-start', 'fired-not-sent', 'next-stopped', 'next-held', 'next-approved-not-dispatched', 'next-approved', 'no-next-approved', 'next-ambiguous', 'next-link-invalid', 'next-link-unverified', 'next-link-cross'].includes(n)) return n
    return 'completed'
  }
  if (c === 'rejected' || c === 'ambiguous' || c === 'ledger-turn-mismatch') return 'completion-' + c
  if (['interrupted', 'error', 'limit', 'permission-denied'].includes(e)) return e
  const quiet = nowMs - ts(it.last_activity_at) > LIMITS.STALE_MS
  if (['tool-or-permission-wait', 'in-progress', 'received-not-started', 'turn-ending'].includes(e)) {
    if (liveness === 'off') return 'interrupted-session-off'
    if (quiet && liveness !== 'alive') return 'stale'
    return e === 'received-not-started' ? 'received' : e
  }
  if (e === 'turn-ended') return c === 'marker-unlinked' ? 'turn-ended-unlinked-marker' : 'turn-ended-no-completion' // 턴이 끝났다고 업무 완료가 아니다
  return 'unknown'
}

// ---------------- 영속(원자적 쓰기) ----------------
function atomicWrite(file, obj) {
  const tmp = `${file}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`
  const fd = fs.openSync(tmp, 'wx', 0o600)
  try { fs.writeSync(fd, JSON.stringify(obj) + '\n'); fs.fsyncSync(fd) } finally { fs.closeSync(fd) }
  fs.renameSync(tmp, file)
}
const sdir = (o, n) => path.join(o.stateDir, n)
function ensure(o) { for (const n of ['items', 'sessions']) fs.mkdirSync(sdir(o, n), { recursive: true, mode: 0o700 }) }
const itemKey = (it) => `${it.project}|${it.session_id}|${it.prompt_uuid}`
const itemFile = (o, key) => path.join(sdir(o, 'items'), sha(key).slice(0, 32) + '.json')
function acquireLock(o) {
  const f = sdir(o, 'lifecycle.lock')
  for (let i = 0; i < 2; i++) {
    try { const fd = fs.openSync(f, 'wx', 0o600); fs.writeSync(fd, JSON.stringify({ pid: process.pid, start: procStart(process.pid) })); fs.closeSync(fd); return () => { try { fs.unlinkSync(f) } catch (e) {} } } catch (e) { if (e.code !== 'EEXIST') throw e }
    let h = null; try { h = JSON.parse(fs.readFileSync(f, 'utf8')) } catch (e) {}
    if (h && Number.isInteger(h.pid) && pidAlive(h.pid) && (h.start == null || procStart(h.pid) === String(h.start))) return null
    try { fs.renameSync(f, `${f}.stale-${process.pid}-${crypto.randomBytes(4).toString('hex')}`) } catch (e) {}
  }
  return null
}
function pidAlive(pid) { try { process.kill(pid, 0); return true } catch (e) { return e.code === 'EPERM' } }
function procStart(pid) { try { const s = fs.readFileSync(`/proc/${pid}/stat`, 'utf8'); return s.slice(s.lastIndexOf(')') + 2).split(' ')[19] || null } catch (e) { return null } }

// 파일 정체성: 장치·inode·크기·머리 해시·체크포인트 크기까지의 꼬리 해시(잘림·교체·재작성 판별)
function fileIdentity(file, prevSize) {
  const st = fs.statSync(file); if (!st.isFile() || st.size > LIMITS.MAX_TRANSCRIPT) throw new Error('transcript-untrusted')
  const fd = fs.openSync(file, 'r')
  try {
    const rd = (pos, n) => { const b = Buffer.alloc(Math.max(0, n)); const k = fs.readSync(fd, b, 0, b.length, pos); return b.subarray(0, k) }
    const head = rd(0, Math.min(st.size, LIMITS.HEAD_BYTES))
    let prefixTail = null
    if (Number.isInteger(prevSize) && prevSize > 0 && prevSize <= st.size) { const n = Math.min(prevSize, LIMITS.HEAD_BYTES); prefixTail = sha(rd(prevSize - n, n)) }
    const endTail = sha(rd(Math.max(0, st.size - LIMITS.HEAD_BYTES), Math.min(st.size, LIMITS.HEAD_BYTES)))
    const lastByte = st.size ? rd(st.size - 1, 1)[0] : 0x0a
    return { dev: st.dev, ino: st.ino, size: st.size, mtime_ms: Math.floor(st.mtimeMs), head_sha: sha(head), tail_sha: endTail, prefix_tail_sha: prefixTail, partial_tail: lastByte !== 0x0a }
  } finally { fs.closeSync(fd) }
}
function readEntries(file) {
  const out = []
  const raw = fs.readFileSync(file, 'utf8'); const lines = raw.split('\n'); if (!raw.endsWith('\n')) lines.pop() // 쓰는 중인 마지막 조각 제외
  for (const l of lines) { if (!l) continue; try { const e = JSON.parse(l); if (isObj(e)) out.push(e) } catch (e) {} }
  return out
}
// 파일 변화 판정: new / grew / same / truncated / replaced / rewritten
function fileChange(prev, cur) {
  if (!prev) return 'new'
  if (prev.dev !== cur.dev || prev.ino !== cur.ino) return 'replaced'
  if (cur.size < prev.size) return 'truncated'
  if (prev.head_sha !== cur.head_sha && prev.size >= LIMITS.HEAD_BYTES) return 'rewritten'
  if (prev.end_tail_sha && cur.prefix_tail_sha && prev.end_tail_sha !== cur.prefix_tail_sha) return 'rewritten'
  return cur.size === prev.size ? 'same' : 'grew'
}

// 세션 생존: ~/.claude/sessions/<pid>.json 의 sessionId → pid·procStart 일치 = alive, 등록 없음 = off(확인된 꺼짐 아님 → 'not-registered'), 판정 불가 = unobservable
function livenessOf(regDir, sid, probe) {
  if (!regDir) return { state: 'unobservable' }
  let names; try { names = fs.readdirSync(regDir).filter((n) => /^\d+\.json$/.test(n)) } catch (e) { return { state: 'unobservable' } }
  for (const n of names) {
    const r = readSmallJson(path.join(regDir, n), 16384); if (!r.rec || r.rec.sessionId !== sid) continue
    const ps = (probe || procStart)(r.rec.pid)
    if (ps && String(r.rec.procStart) === String(ps)) return { state: 'alive', proc_gen: `${r.rec.pid}:${ps}` }
    return { state: 'off', proc_gen: `${r.rec.pid}:${r.rec.procStart}` }
  }
  return { state: 'not-registered' }
}

// MC-LIFECYCLE-INTEGRATION-2006: Windows 경로 생존. 검증된 검사만 재사용한다 —
//   등록 파일(sessionId 정확히 1개·route cwd) → route-profile.winProcEvidence(pidDomain=win32:<host>·FILETIME procStart·pid 생존·세션 파이프)
//   → CIM Win32_Process(pid 의 이름·생성 시각) 를 tools-win channel-procs-win.sameStart(procStart ↔ CIM 생성 시각)로 대조.
//   alive = 셋 다 통과. off = CIM 이 그 pid 를 못 찾음 또는 같은 pid 가 다른 시각에 생성됨(재사용 = 원래 세션은 꺼짐). 그 밖 = unknown(사유).
// w: { route, regEntries:[{pid, ...registry json}], procDir(주입 가능), cimOf(pid)→[{pid,name,ft}]|null, sameStart }
function winLivenessOf(w, sid) {
  const unk = (reason) => ({ state: 'unknown', reason })
  if (!w || typeof w.sameStart !== 'function') return unk('win-tools-missing')
  let RP; try { RP = require('./route-profile.cjs').make(w.route, 'win32') } catch (e) { return unk('route-invalid') }
  const regs = (w.regEntries || []).filter((j) => isObj(j) && j.sessionId === sid)
  if (!regs.length) return unk('not-registered')
  if (regs.length > 1) return unk('registry-ambiguous')
  const j = regs[0]
  if (!Number.isInteger(j.pid) || j.pid <= 0) return unk('registry-pid')
  if (!RP.samePath(j.cwd, RP.cwd)) return unk('registry-cwd')
  let procs; try { procs = w.cimOf(j.pid) } catch (e) { procs = null }
  if (!Array.isArray(procs)) return unk('cim-unavailable')
  const ps = procs.filter((p) => isObj(p) && Number(p.pid) === j.pid)
  if (ps.length > 1) return unk('cim-ambiguous')
  if (!ps.length) return { state: 'off', reason: 'cim-pid-absent', proc_gen: `${j.pid}:${j.procStart}` }
  const p = ps[0]
  if (!w.sameStart(j.procStart, p.ft)) return { state: 'off', reason: 'pid-reused', proc_gen: `${j.pid}:${j.procStart}` }
  if (!/^claude(\.exe)?$/i.test(String(p.name || ''))) return unk('cim-name')
  const ev = RP.winProcEvidence(w.procDir, j.pid, j)
  if (!ev.ok) return unk('evidence-' + String(ev.reason || 'failed').slice(0, 30))
  return { state: 'alive', proc_gen: `${j.pid}:${j.procStart}` }
}
// 실제 Windows 호스트용 포트(읽기 전용): 등록 파일 목록·CIM 1건 조회. 비 Windows 호스트 = null(→ unknown).
function winHostPorts(route, regDir, toolsDir) {
  if (process.platform !== 'win32') return null
  let X; try { X = require(path.join(toolsDir, 'channel-procs-win.cjs')) } catch (e) { return { route, sameStart: null } }
  const regEntries = []
  try { for (const n of fs.readdirSync(regDir).filter((x) => /^\d+\.json$/.test(x))) { const r = readSmallJson(path.join(regDir, n), 16384); if (r.rec) regEntries.push(r.rec) } } catch (e) {}
  const cimOf = (pid) => {
    const ps = `Get-CimInstance Win32_Process -Filter "ProcessId=${Number(pid)}" | ForEach-Object { [pscustomobject]@{ pid=$_.ProcessId; ppid=$_.ParentProcessId; name=$_.Name; ft=[string]$_.CreationDate.ToFileTimeUtc() } } | ConvertTo-Json -Compress`
    const r = require('child_process').spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { encoding: 'utf8', windowsHide: true, timeout: 30000 })
    if (r.status !== 0) return null
    const t = (r.stdout || '').trim(); if (!t) return []
    try { const j = JSON.parse(t); return Array.isArray(j) ? j : [j] } catch (e) { return null }
  }
  return { route, regEntries, procDir: require('./route-profile.cjs').PIPE_DIR, cimOf, sameStart: X.sameStart }
}

// ---------------- tick: 한 번 대조 → 영속 ----------------
// o: { stateDir, txDir, sessions:[sid], project, cwd, winStopBridge, base, linksDir, receiptsDir, l2Dir, regDir, endEvidence, verifyCommit, verifyLink, readCompletion, procProbe }
function tick(o, nowMs) {
  ensure(o)
  const release = acquireLock(o)
  if (!release) return { status: 'busy' }
  const hbFile = sdir(o, 'heartbeat.json'); const cpFile = sdir(o, 'checkpoint.json')
  const prevHb = readSmallJson(hbFile, 8192).rec || {}
  const seq = (Number.isInteger(prevHb.tick_seq) ? prevHb.tick_seq : 0) + 1
  const started = Date.now()
  atomicWrite(hbFile, { schema: SCHEMA + '.heartbeat', pid: process.pid, host: os.hostname(), tick_seq: seq, state: 'running', at: iso(nowMs), last_ok_at: prevHb.last_ok_at || null })
  const out = { status: 'ok', tick_seq: seq, files: {}, items: [], general: 0, events: [], issues: [] }
  try {
    const cp = readSmallJson(cpFile, 1 << 20).rec || { files: {} }
    const ncp = { schema: SCHEMA + '.checkpoint', tick_seq: seq, at: iso(nowMs), files: {} }
    const receipts = readReceipts(o.receiptsDir); const q = queuePaths(o.base)
    const seenPrompt = new Map() // prompt uuid → 첫 세션(복제 기록 중복 제거)
    const all = []
    for (const sid of o.sessions) {
      if (!SID_RE.test(sid)) { out.issues.push({ session_id: String(sid).slice(0, 64), issue: 'session-id-invalid' }); continue }
      const file = path.join(o.txDir, sid + '.jsonl'); const prev = isObj(cp.files) ? cp.files[sid] : null
      let idn; try { idn = fileIdentity(file, prev ? prev.size : null) } catch (e) {
        out.files[sid] = { change: e.code === 'ENOENT' ? 'missing' : 'unreadable' }
        if (prev) { ncp.files[sid] = prev; out.issues.push({ session_id: sid, issue: e.code === 'ENOENT' ? 'transcript-missing' : 'transcript-unreadable' }) }
        continue
      }
      const ch = fileChange(prev, idn)
      if (['truncated', 'replaced', 'rewritten'].includes(ch)) out.issues.push({ session_id: sid, issue: 'transcript-' + ch })
      const live = o.win ? winLivenessOf(o.win, sid) : livenessOf(o.regDir, sid, o.procProbe)
      if (prev && prev.proc_gen && live.proc_gen && prev.proc_gen !== live.proc_gen) out.issues.push({ session_id: sid, issue: 'session-restarted' })
      const d = deriveSession(readEntries(file), sid, o)
      ncp.files[sid] = { dev: idn.dev, ino: idn.ino, size: idn.size, mtime_ms: idn.mtime_ms, head_sha: idn.head_sha, end_tail_sha: idn.tail_sha, partial_tail: idn.partial_tail, proc_gen: live.proc_gen || (prev && prev.proc_gen) || null, change: ch, items: d.items.length, at: iso(nowMs) }
      out.files[sid] = { change: ch, liveness: live.state, items: d.items.length, partial_tail: idn.partial_tail, generation: d.generation }
      out.general += d.general.length
      for (const it of d.items) {
        if (seenPrompt.has(it.prompt_uuid)) { out.issues.push({ session_id: sid, issue: 'duplicate-record', prompt_uuid: it.prompt_uuid }); continue }
        seenPrompt.set(it.prompt_uuid, sid); it.liveness = live.state; all.push(it)
      }
    }
    // 같은 작업 ID 가 여러 번 접수 = 중복 배정(가장 이른 것 외 duplicate). 접수 시각 순서와 파일 순서가 다르면 순서 역전.
    const byTask = new Map(); for (const it of all) { const a = byTask.get(it.task_id) || []; a.push(it); byTask.set(it.task_id, a) }
    // 앞선 접수가 중단·오류·한도·권한 거부로 끝났으면 뒤 접수는 재지시(resend) — 중복이 아니다. 앞선 것이 진행 중·완료면 중복.
    const TERMINAL_FAIL = ['interrupted', 'error', 'limit', 'permission-denied']
    for (const [, a] of byTask) if (a.length > 1) a.sort((x, y) => ts(x.received_at) - ts(y.received_at)).forEach((it, k) => {
      if (k === 0) { it.duplicate = 'first-of-' + a.length; return }
      const p = a[k - 1]; it.duplicate = TERMINAL_FAIL.includes(p.last_turn.state) && p.completion.state !== 'completed' ? 'resend-after-' + p.last_turn.state : 'duplicate-' + (k + 1) + '-of-' + a.length
    })
    for (const sid of o.sessions) { const a = all.filter((x) => x.session_id === sid); for (let k = 1; k < a.length; k++) if (ts(a[k].received_at) < ts(a[k - 1].received_at) - LIMITS.ORDER_TOL_MS) a[k].order_inverted = true }
    for (const it of all) {
      const pv = provenanceOf(it, receipts, q); it.provenance = pv.provenance; it.transport = pv.transport; it.provenance_reason = pv.reason
      it.l2 = l2Of(it, q, o.l2Dir, o.readCompletion)
      // 큐 채널 작업의 완료 근거 = 채널 완료 원장(PASS, 그 턴 종료 uuid 가 이 항목 범위에 있을 때). 표지 없는 큐 작업도 여기서만 완료.
      if (it.kind === 'queue-handoff' && it.completion.state === 'none' && it.l2.state === 'pass') it.completion = it.l2.turn_end_in_span === false ? { state: 'ledger-turn-mismatch' } : { state: 'completed', at: it.l2.done_at || null, end_evidence: 'completion-ledger', artifact: 'ledger-pass', end_uuid: it.l2.turn_end_uuid || '' }
      it.next = nextOf(it, o, nowMs)
      it.phase = phaseOf(it, nowMs, it.liveness)
      if (it.duplicate && it.duplicate.startsWith('duplicate-')) it.phase = 'duplicate'
      if (it.order_inverted && !['completed', 'next-started'].includes(it.phase)) it.flags = ['order-inverted']
      persistItem(o, it, nowMs, out)
    }
    // 영수증 누락: 발송 영수증은 있는데 접수 기록이 없다(추적 세션 안에서)
    for (const r of receipts) {
      if (r.invalid) { out.issues.push({ issue: 'receipt-invalid', file: r.file }); continue }
      if (!o.sessions.includes(r.session_id)) continue
      const got = all.some((it) => it.task_id === r.task_id && it.session_id === r.session_id && it.prompt_sha === r.prompt_sha)
      if (!got) out.issues.push({ issue: nowMs - ts(r.sent_at) > LIMITS.RECEIPT_MISSING_MS ? 'dispatched-not-received' : 'dispatched-awaiting-receive', task_id: r.task_id, session_id: r.session_id })
    }
    // 잘림·교체로 사라진 항목: 이전에 영속한 항목이 이번 원천에 없으면 표시만(삭제하지 않음)
    const live = new Set(all.map(itemKey))
    for (const n of fs.readdirSync(sdir(o, 'items')).filter((x) => x.endsWith('.json'))) {
      const r = readSmallJson(path.join(sdir(o, 'items'), n), 1 << 20); if (!r.rec || !o.sessions.includes(r.rec.session_id) || live.has(r.rec.key)) continue
      if (!r.rec.source_lost) { r.rec.source_lost = iso(nowMs); appendEvent(o, r.rec, 'source-lost', 'source-lost:' + r.rec.key, nowMs, out); atomicWrite(path.join(sdir(o, 'items'), n), r.rec) }
      out.issues.push({ issue: 'item-source-lost', task_id: r.rec.task_id, session_id: r.rec.session_id })
    }
    atomicWrite(cpFile, ncp)
    out.items = all.map(summary)
    atomicWrite(hbFile, { schema: SCHEMA + '.heartbeat', pid: process.pid, host: os.hostname(), tick_seq: seq, state: 'ok', at: iso(nowMs), last_ok_at: iso(nowMs), duration_ms: Date.now() - started, items: all.length, issues: out.issues.length })
    return out
  } catch (e) {
    try { atomicWrite(hbFile, { schema: SCHEMA + '.heartbeat', pid: process.pid, host: os.hostname(), tick_seq: seq, state: 'error', error: String(e && e.code || e && e.message || e).slice(0, 60), at: iso(nowMs), last_ok_at: prevHb.last_ok_at || null }) } catch (e2) {}
    return { status: 'error', error: String(e && e.message || e).slice(0, 80), tick_seq: seq }
  } finally { release() }
}
const summary = (it) => ({ key: itemKey(it), project: it.project, task_id: it.task_id, session_id: it.session_id, prompt_uuid: it.prompt_uuid, prompt_id: it.prompt_id, kind: it.kind, provenance: it.provenance, transport: it.transport, provenance_reason: it.provenance_reason,
  received_at: it.received_at, model_start_at: it.model_start ? it.model_start.at : null, tool_start_at: it.tool_start ? it.tool_start.at : null, last_turn: it.last_turn.state, completion: it.completion.state, commit: it.completion.commit || null, artifact: it.completion.artifact || null,
  l2: it.l2.state, next: it.next.state, successor: it.next.successor || null, phase: it.phase, duplicate: it.duplicate || null, flags: it.flags || [], interjections: it.interjections, notifications: it.notifications, subagent_events: it.subagent_events, liveness: it.liveness, generation: it.generation })
// 단계 전이 사건: ID = sha(키·단계·근거). 같은 ID 는 다시 쓰지 않는다(재시작·재판정 중복 방지)
function appendEvent(o, rec, phase, basis, nowMs, out) {
  const id = sha(`${rec.key}|${phase}|${basis}`).slice(0, 32)
  rec.event_ids = rec.event_ids || []; if (rec.event_ids.includes(id)) return false
  rec.event_ids.push(id)
  fs.appendFileSync(sdir(o, 'events.jsonl'), JSON.stringify({ event_id: id, key: rec.key, task_id: rec.task_id, session_id: rec.session_id, phase, at: iso(nowMs) }) + '\n', { mode: 0o600 })
  out.events.push({ event_id: id, task_id: rec.task_id, phase })
  return true
}
const RANK = ['received', 'in-progress', 'tool-or-permission-wait', 'turn-ending', 'turn-ended-no-completion', 'turn-ended-unlinked-marker', 'completed', 'no-next-approved', 'next-approved-not-dispatched', 'fired-not-sent', 'dispatched-awaiting-start', 'dispatched-not-started', 'next-started']
function persistItem(o, it, nowMs, out) {
  const s = summary(it); const f = itemFile(o, s.key)
  const prev = readSmallJson(f, 1 << 20).rec
  const rec = { schema: SCHEMA + '.item', ...s, first_seen_at: prev ? prev.first_seen_at : iso(nowMs), updated_at: prev && prev.phase === s.phase ? prev.updated_at : iso(nowMs), history: prev ? prev.history : [], event_ids: prev ? prev.event_ids : [], source_lost: null }
  // 되돌아감(예: 완료 → 미완료) = 원천이 바뀐 것. 숨기지 않고 표시한다
  if (prev && RANK.indexOf(prev.phase) > RANK.indexOf(s.phase) && RANK.indexOf(s.phase) >= 0) { rec.flags = [...new Set([...(rec.flags || []), 'phase-regressed'])]; out.issues.push({ issue: 'phase-regressed', task_id: s.task_id, from: prev.phase, to: s.phase }) }
  const basis = [s.phase, s.prompt_uuid, it.completion.end_uuid || '', it.last_turn.uuid || '', s.next, s.successor || ''].join(':')
  if (appendEvent(o, rec, s.phase, basis, nowMs, out)) rec.history = [...rec.history, { phase: s.phase, at: iso(nowMs) }].slice(-50)
  atomicWrite(f, rec)
}

// ---------------- status: 감지기 밖에서 읽기 전용 건강 판정 ----------------
// 감지기를 돌리지 않는다. 하트비트·체크포인트·트랜스크립트 stat 만 본다. 반환 health:
//   ok / never-ran / heartbeat-stale(감지기 정지) / last-tick-error / tick-stuck(running 인 채 오래됨) / behind(파일이 자랐는데 처리 안 됨) / transcript-changed-unseen(잘림·교체 미처리) / unreadable
function status(o, nowMs) {
  const hb = readSmallJson(sdir(o, 'heartbeat.json'), 8192); const cp = readSmallJson(sdir(o, 'checkpoint.json'), 1 << 20)
  const res = { health: 'ok', reasons: [], heartbeat: null, files: {}, phases: {} }
  if (hb.missing) { res.health = 'never-ran'; return res }
  if (!hb.rec) { res.health = 'unreadable'; return res }
  const h = hb.rec; res.heartbeat = { tick_seq: h.tick_seq, state: h.state, at: h.at, last_ok_at: h.last_ok_at, age_ms: nowMs - ts(h.at) }
  const bad = (r) => res.reasons.push(r)
  if (h.state === 'error') bad('last-tick-error')
  if (h.state === 'running' && nowMs - ts(h.at) > LIMITS.HEARTBEAT_MAX_MS) bad('tick-stuck')
  else if (!(nowMs - ts(h.at) <= (o.maxAgeMs || LIMITS.HEARTBEAT_MAX_MS))) bad('heartbeat-stale')
  const files = cp.rec && isObj(cp.rec.files) ? cp.rec.files : {}
  for (const sid of o.sessions || Object.keys(files)) {
    const c = files[sid]; let st = null
    try { st = fs.statSync(path.join(o.txDir, sid + '.jsonl')) } catch (e) { res.files[sid] = { state: c ? 'transcript-missing' : 'untracked' }; continue }
    if (!c) { res.files[sid] = { state: 'untracked' }; bad('untracked-session'); continue }
    let s = 'current'
    if (st.ino !== c.ino || st.dev !== c.dev || st.size < c.size) s = 'changed-unseen'
    else if (st.size > c.size && nowMs - Math.floor(st.mtimeMs) > LIMITS.LAG_TOL_MS) s = 'behind'
    else if (st.size > c.size) s = 'catching-up'
    res.files[sid] = { state: s, checkpoint_size: c.size, size: st.size }
    if (s === 'changed-unseen') bad('transcript-changed-unseen'); if (s === 'behind') bad('behind')
  }
  try { for (const n of fs.readdirSync(sdir(o, 'items'))) { const r = readSmallJson(path.join(sdir(o, 'items'), n), 1 << 20); if (r.rec) res.phases[r.rec.phase] = (res.phases[r.rec.phase] || 0) + 1 } } catch (e) {}
  if (res.reasons.length) res.health = res.reasons[0]
  return res
}

// 영수증 생성(발송자 쪽 보조, 원문 미저장): stdin 의 실제 보낸 문구로 sha 만 계산해 남긴다. 발송은 하지 않는다.
function makeReceipt(f, text, nowMs) {
  if (!ID_RE.test(f.task || '') || !SID_RE.test(f.session || '') || !['auto', 'direct'].includes(f.mode) || !['local', 'rc', 'channel'].includes(f.transport)) return { error: 'args' }
  return { schema: RECEIPT_SCHEMA, task_id: f.task, session_id: f.session, mode: f.mode, transport: f.transport, prompt_sha: sha(text), sent_at: iso(nowMs) }
}

module.exports = { makeLinkVerifier, winLivenessOf, winHostPorts, SCHEMA, RECEIPT_SCHEMA, ENABLE_ENV, LIMITS, classifyPrompt, judgeTurn, deriveSession, completionOf, provenanceOf, readReceipts, queuePaths, l2Of, nextOf, phaseOf, fileIdentity, fileChange, livenessOf, tick, status, makeReceipt, itemKey }

// ---------------- CLI ----------------
// tick   : MAIA_LIFECYCLE_ENABLE=1 node lifecycle.cjs tick --state-dir D --tx-dir D --session SID [--session SID2] [--project MC] [--cwd C] [--win-stop-bridge]
//          [--base QUEUE_BASE] [--links-dir D] [--receipts-dir D] [--l2-dir D] [--reg-dir D] [--repo R ...]
// watch  : 같은 인수 + --interval-ms N (보이는 터미널 전용, Ctrl+C 로 종료. 상시 서비스 아님)
// status : node lifecycle.cjs status --state-dir D --tx-dir D [--session SID] [--max-age-ms N]   (읽기 전용·감지기 밖. 종료 0=ok, 3=비정상, 2=사용법)
// receipt: node lifecycle.cjs receipt --task T --session SID --mode auto|direct --transport local|rc|channel < 보낸문구   (영수증 JSON 을 표준출력으로만)
if (require.main === module) {
  const a = process.argv.slice(2); const cmd = a[0]
  const opt = (k) => { const i = a.indexOf(k); return i > 0 ? a[i + 1] : undefined }
  const opts = (k) => a.flatMap((x, i) => (x === k ? [a[i + 1]] : []))
  const abs = (p) => (typeof p === 'string' && path.isAbsolute(p) ? p : undefined)
  const print = (x, code) => { process.stdout.write(JSON.stringify(x) + '\n'); process.exitCode = code }
  const build = () => {
    const W = require('./wake-auto.cjs'); const B = require('./handoff-bus.cjs')
    const repos = opts('--repo').map(abs).filter(Boolean)
    const C = require('./channel-delivery.cjs')
    const ap = abs(opt('--approval-dir')); let vf = null
    if (ap) vf = makeLinkVerifier({ approvalDir: ap, base: abs(opt('--base')), trustKey: abs(opt('--trust-key')) || process.env[C.TRUST_KEY_ENV], trustFpr: opt('--trust-fpr') || process.env[C.TRUST_FPR_ENV] })
    const winRoute = opt('--win-route')
    const win = winRoute ? (winHostPorts(winRoute, abs(opt('--reg-dir')) || path.join(os.homedir(), '.claude', 'sessions'), abs(opt('--win-tools')) || '') || { route: winRoute, sameStart: null }) : null
    return { win, verifyLink: vf && vf.verify ? vf.verify : undefined, verifyLinkErr: vf ? vf.err : 'approval-dir-not-set', stateDir: abs(opt('--state-dir')), txDir: abs(opt('--tx-dir')), sessions: opts('--session'), project: opt('--project') || 'MC', cwd: opt('--cwd') || W.MC_CWD, winStopBridge: a.includes('--win-stop-bridge'),
      base: abs(opt('--base')), linksDir: ap ? path.join(ap, 'links') : abs(opt('--links-dir')), receiptsDir: abs(opt('--receipts-dir')), l2Dir: abs(opt('--l2-dir')), regDir: abs(opt('--reg-dir')) || path.join(os.homedir(), '.claude', 'sessions'),
      readCompletion: abs(opt('--base')) ? (id) => require('./channel-delivery.cjs').readCompletion(abs(opt('--base')), id) : undefined,
      endEvidence: W.endEvidence, verifyCommit: repos.length ? (c) => repos.some((r) => B.verifyCommit(r, c)) : null }
  }
  if (cmd === 'status') {
    const o = { stateDir: abs(opt('--state-dir')), txDir: abs(opt('--tx-dir')), sessions: opts('--session').length ? opts('--session') : null, maxAgeMs: Number(opt('--max-age-ms')) || undefined }
    if (!o.stateDir || !o.txDir) print({ status: 'usage' }, 2)
    else { const r = status(o, Date.now()); print(r, r.health === 'ok' ? 0 : 3) }
  } else if (cmd === 'receipt') {
    let text = ''; try { text = fs.readFileSync(0, 'utf8') } catch (e) {}
    const r = makeReceipt({ task: opt('--task'), session: opt('--session'), mode: opt('--mode'), transport: opt('--transport') }, text, Date.now())
    print(r, r.error ? 2 : 0)
  } else if (cmd === 'tick' || cmd === 'watch') {
    if (process.env[ENABLE_ENV] !== '1') print({ status: 'disabled', reason: ENABLE_ENV + '!=1' }, 2)
    else {
      const o = build()
      if (!o.stateDir || !o.txDir || !o.sessions.length) print({ status: 'usage' }, 2)
      else if (cmd === 'tick') { const r = tick(o, Date.now()); print(r, r.status === 'ok' ? 0 : 4) }
      else {
        const iv = Math.max(5000, Number(opt('--interval-ms')) || 20000)
        const once = () => { const r = tick(o, Date.now()); process.stdout.write(new Date().toISOString() + ' ' + JSON.stringify({ status: r.status, tick_seq: r.tick_seq, items: (r.items || []).map((x) => [x.task_id, x.phase]), issues: r.issues }) + '\n') }
        process.stdout.write('lifecycle watch — Ctrl+C 로 종료\n'); once(); setInterval(once, iv)
      }
    }
  } else print({ status: 'usage', usage: 'tick|watch|status|receipt' }, 2)
}
