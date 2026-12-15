#!/usr/bin/env node
'use strict'
// MC-LIFECYCLE-INTEGRATION-2006 ② — 프로젝트 세션에 붙이는 이벤트 어댑터(후보, 기본 비활성).
// 세션 범위 훅(`claude --settings <파일>`)으로만 붙인다. 전역·프로젝트 설정은 건드리지 않고, 이 파일은 설정을 쓰지 않는다(`settings` 는 표준출력만).
// hook : MAIA_LIFECYCLE_ADAPTER=1 이고 MAIA_LIFECYCLE_EVENTS_DIR(절대 경로)가 있을 때만 이벤트 1건을 배타 기록. 그 밖엔 아무것도 하지 않는다.
//        표준출력 없음·항상 exit 0 — 턴을 막거나 바꾸지 않는다. 기록 = 메타데이터만(사건 종류·세션·시각·해시·라벨/표지에서 뽑은 ID). 프롬프트 원문·오류 문구·도구 인자 미저장.
//   received(UserPromptSubmit) · tool-ok(PostToolUse) · permission-wait(Notification permission_prompt) · turn-end(Stop) · failure(StopFailure)
//   · resume(SessionStart resume/clear/compact) · start(SessionStart startup) · subagent-end(SubagentStop)
// state: 이벤트 + 트랜스크립트(+영수증·큐 기록)를 읽기 전용으로 접어 항목 상태를 낸다. 아무것도 쓰지 않는다.
//   완료 = 그 작업 범위의 산출물 근거(MAIA-TASK-END <작업> <커밋> + 연결된 턴 종료 + 커밋 실재 — lifecycle.completionOf) 와 어댑터 종료 기록(turn-end)이 둘 다 맞을 때만.
//   커밋만·턴 종료만으로는 완료가 아니다. 일반 질문·업무 구분 불가 = 미확인(unconfirmed).
//   출처(직접 로컬/직접 RC/워렌/채널)는 확인 근거가 있을 때만: 트랜스크립트에 같은 해시의 입력이 실재 + (영수증 일치 | mc-queue 채널 기록 + 큐 발송 기록 nonce 일치). 그 밖 = unconfirmed.
// 이 어댑터와 state 는 발송 권한이 없다(승인·L2·대표님 우선 관문 불변).
// MC-LIFECYCLE-WIRE-2035: 기존 세션 장착(프로젝트 settings.local.json 가역 병합, lifecycle-install.cjs)용 보강.
//   범위 관문: MAIA_LIFECYCLE_SCOPE_NAME 이 있으면 훅 프로세스의 조상 중 세션 등록(~/.claude/sessions/<pid>.json)이 그 이름·cwd·interactive·procStart 일치인
//   프로세스가 있을 때만 기록한다(같은 폴더의 다른 세션 = 무시). 등록 sessionId 와 입력 session_id 일치 여부는 진단값으로만 남긴다(/clear 직후 등록 갱신 지연).
//   종료 줄 안내: MAIA_LIFECYCLE_REMIND=1 이고 라벨 배정([워렌 배정] [ID], 채널 표지 아님)일 때만 UserPromptSubmit additionalContext 1건 출력.
//     대표님이 표지를 타이핑하지 않는다 — 모델이 마지막 줄에 `MAIA-TASK-END <ID> <커밋40|none>` 을 쓴다. 안내문에는 완성된 표지 문자열이 들어가지 않는다.
//   커밋 없는 작업: `MAIA-TASK-END <ID> none` + 연결된 턴 종료(wake-auto.endEvidence) + 어댑터 종료 기록 + 실제 도구 성공 = completed-no-commit(커밋 완료와 다른 상태, 다음 연결 승인 근거 아님).
const fs = require('fs')
const os = require('os')
const path = require('path')
const crypto = require('crypto')
const LC = require('./lifecycle.cjs')

const ENABLE_ENV = 'MAIA_LIFECYCLE_ADAPTER'
const DIR_ENV = 'MAIA_LIFECYCLE_EVENTS_DIR'
const SCHEMA = 'maia.lifecycle.event.v1'
const SID_RE = /^[A-Za-z0-9-]{1,64}$/
const DUP_MS = 2000
const ORDER_TOL_MS = 2000
const isObj = (x) => !!x && typeof x === 'object' && !Array.isArray(x)
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex')
const ts = (x) => (typeof x === 'string' ? Date.parse(x) : NaN)
const LIMIT_RE = /rate_limit|usage_limit|quota|billing|prompt_too_long|context_length|max_tokens/i
const SCOPE_NAME_ENV = 'MAIA_LIFECYCLE_SCOPE_NAME'
const SCOPE_CWD_ENV = 'MAIA_LIFECYCLE_SCOPE_CWD'
const REG_DIR_ENV = 'MAIA_LIFECYCLE_REG_DIR'
const REMIND_ENV = 'MAIA_LIFECYCLE_REMIND'
const INSTALL_ID_ENV = 'MAIA_LIFECYCLE_INSTALL_ID'
const ANCESTOR_MAX = 6

// ---------------- 범위 관문(posix /proc): 훅의 조상 프로세스 = 이름·cwd 가 맞는 살아있는 대화형 세션 ----------------
function procPorts(procDir) {
  const pd = procDir || '/proc'
  const stat = (pid) => { try { const s = fs.readFileSync(path.join(pd, String(pid), 'stat'), 'utf8'); return s.slice(s.lastIndexOf(')') + 2).split(' ') } catch (e) { return null } }
  return { ppidOf: (pid) => { const f = stat(pid); const n = f ? parseInt(f[1], 10) : NaN; return Number.isInteger(n) && n > 0 ? n : null }, procStart: (pid) => { const f = stat(pid); return f ? f[19] || null : null } }
}
function readReg(regDir, pid) {
  const f = path.join(regDir, pid + '.json')
  try { const st = fs.lstatSync(f); if (!st.isFile() || st.size > 65536) return null; const j = JSON.parse(fs.readFileSync(f, 'utf8')); return isObj(j) ? j : null } catch (e) { return null }
}
// 반환: { ok:true, pid, reg_session_match } | { ok:false, reason }
function scopeOf(env, sid, ports) {
  const name = env[SCOPE_NAME_ENV]; if (!name) return { ok: true, unscoped: true } // 세션 범위 --settings 장착(기존 방식) = 관문 없음
  const cwd = env[SCOPE_CWD_ENV]; const reg = env[REG_DIR_ENV] || path.join(os.homedir(), '.claude', 'sessions')
  if (typeof cwd !== 'string' || !path.isAbsolute(cwd) || !path.isAbsolute(reg)) return { ok: false, reason: 'scope-config' }
  let pid = ports.selfPid
  for (let i = 0; i < ANCESTOR_MAX; i++) {
    pid = ports.ppidOf(pid); if (!pid || pid === 1) break
    const j = readReg(reg, pid); if (!j) continue
    if (j.pid !== pid || j.kind !== 'interactive' || j.name !== name || j.cwd !== cwd) return { ok: false, reason: 'scope-other-session' }
    const ps = ports.procStart(pid); if (!ps || String(j.procStart) !== ps) return { ok: false, reason: 'scope-not-live' }
    return { ok: true, pid, reg_session_match: j.sessionId === sid }
  }
  return { ok: false, reason: 'scope-no-session' }
}
// 라벨 배정의 종료 줄 안내(채널 표지·일반 질문 제외). 완성된 표지 문자열은 넣지 않는다(입력 쪽 표지 = endEvidence 거부 대상).
function remindFor(ev) {
  if (!ev || ev.event !== 'received' || !ev.label_task_id || ev.handoff_task_id) return null
  const id = ev.label_task_id
  return { hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: `MAIA 수명주기 기록(${id}): 이 배정을 끝내는 마지막 응답의 마지막 줄 하나를 "MAIA-TASK-END ${id}" 뒤에 공백 하나와 이번 작업 커밋 40자(커밋이 없는 작업이면 none)를 붙여 쓰세요. 완료 근거 기록용이며 승인·발송·다음 작업 착수 권한이 아닙니다.` } }
}

// 훅 입력 → 메타데이터 이벤트 | null(무시). 원문은 여기서 해시·ID 추출에만 쓰고 버린다.
function eventOf(p, nowMs) {
  if (!isObj(p) || !SID_RE.test(p.session_id || '')) return null
  const base = { schema: SCHEMA, session_id: p.session_id, hook_event: String(p.hook_event_name || '').slice(0, 32), at: new Date(nowMs).toISOString() }
  switch (p.hook_event_name) {
    case 'UserPromptSubmit': {
      const text = typeof p.prompt === 'string' ? p.prompt : ''
      const c = LC.classifyPrompt({ type: 'user', message: { content: text } }) || { kind: 'none' } // 출처(origin) 없음 → 라벨·표지 모양만
      const hm = /^MAIA-HANDOFF ([A-Za-z0-9._:-]{1,80}) ([A-Za-z0-9._-]{8,128})$/m.exec(text)
      return { ...base, event: 'received', prompt_sha: sha(text), label_task_id: c.kind === 'assignment' ? c.task_id : null, handoff_task_id: hm ? hm[1] : null, handoff_nonce: hm ? hm[2] : null }
    }
    case 'PostToolUse': return { ...base, event: 'tool-ok' }
    case 'Notification': return p.notification_type === 'permission_prompt' ? { ...base, event: 'permission-wait' } : null
    case 'Stop': return { ...base, event: 'turn-end', continuation: p.stop_hook_active === true }
    case 'StopFailure': {
      const raw = isObj(p.error) ? p.error.type : p.error
      const code = typeof raw === 'string' && /^[A-Za-z_]{1,40}$/.test(raw) ? raw : 'unknown'
      return { ...base, event: 'failure', error_code: code, limit: LIMIT_RE.test(code) }
    }
    case 'SessionStart': { const src = ['startup', 'resume', 'clear', 'compact'].includes(p.source) ? p.source : 'unknown'; return { ...base, event: src === 'startup' ? 'start' : 'resume', source: src } }
    case 'SubagentStop': return { ...base, event: 'subagent-end' }
    default: return null
  }
}
function record(dir, ev) {
  const d = path.join(dir, ev.session_id); fs.mkdirSync(d, { recursive: true, mode: 0o700 })
  const name = `${String(Date.parse(ev.at)).padStart(14, '0')}-${process.hrtime.bigint().toString().slice(-9)}-${crypto.randomBytes(3).toString('hex')}.json`
  const fd = fs.openSync(path.join(d, name), 'wx', 0o600)
  try { fs.writeSync(fd, JSON.stringify(ev) + '\n'); fs.fsyncSync(fd) } finally { fs.closeSync(fd) }
  return name
}
function hookMain(env, stdinRaw, nowMs, ports) {
  if (env[ENABLE_ENV] !== '1') return { wrote: false, reason: 'disabled' }
  const dir = env[DIR_ENV]; if (typeof dir !== 'string' || !path.isAbsolute(dir)) return { wrote: false, reason: 'events-dir' }
  let p = null; try { p = JSON.parse(String(stdinRaw).slice(0, 1 << 20)) } catch (e) { return { wrote: false, reason: 'input' } }
  const ev = eventOf(p, nowMs); if (!ev) return { wrote: false, reason: 'ignored' }
  const sc = scopeOf(env, ev.session_id, ports || { selfPid: process.pid, ...procPorts() }); if (!sc.ok) return { wrote: false, reason: sc.reason }
  if (!sc.unscoped) ev.reg_session_match = sc.reg_session_match
  if (typeof env[INSTALL_ID_ENV] === 'string' && /^[0-9a-f]{16}$/.test(env[INSTALL_ID_ENV])) ev.install_id = env[INSTALL_ID_ENV]
  const file = record(dir, ev)
  return { wrote: true, file, ...(env[REMIND_ENV] === '1' ? { output: remindFor(ev) } : {}) }
}

// ---------------- state: 이벤트 → 항목 상태(읽기 전용) ----------------
function readEvents(dir, sid) {
  const out = []; let names = []
  try { names = fs.readdirSync(path.join(dir, sid)).filter((n) => /^\d{14}-\d+-[0-9a-f]{6}\.json$/.test(n)).sort() } catch (e) { return { events: out, err: e.code === 'ENOENT' ? null : 'events-unreadable' } }
  for (const n of names) {
    let e = null; try { const st = fs.lstatSync(path.join(dir, sid, n)); if (st.isFile() && st.size < 4096) e = JSON.parse(fs.readFileSync(path.join(dir, sid, n), 'utf8')) } catch (x) { e = null }
    if (isObj(e) && e.schema === SCHEMA && e.session_id === sid && Number.isFinite(ts(e.at))) out.push({ ...e, file: n }); else out.push({ invalid: true, file: n })
  }
  return { events: out }
}
// 트랜스크립트 입력 기록: 해시 → 출처 메타데이터(origin.kind·채널 서버·promptSource). 원문은 해시 계산에만.
function txPrompts(entries, sid) {
  const m = new Map()
  for (const e of entries) {
    if (!isObj(e) || e.sessionId !== sid || e.isSidechain === true || e.type !== 'user') continue
    const c = e.message && e.message.content; const text = typeof c === 'string' ? c : Array.isArray(c) ? c.filter((x) => x && x.type === 'text' && typeof x.text === 'string').map((x) => x.text).join('\n') : ''
    if (!text || (Array.isArray(c) && c.some((x) => x && x.type === 'tool_result'))) continue
    const h = sha(text); const a = m.get(h) || []
    a.push({ uuid: e.uuid, origin_kind: isObj(e.origin) ? e.origin.kind || null : null, server: isObj(e.origin) ? e.origin.server || null : null, prompt_source: e.promptSource || null }); m.set(h, a)
  }
  return m
}
function sourceOf(it, txMap, receipts, q) {
  const tx = txMap.get(it.prompt_sha) || []
  if (tx.length !== 1) return { source: 'unconfirmed', reason: tx.length ? 'transcript-prompt-ambiguous' : 'not-in-transcript' }
  const t = tx[0]
  if (it.handoff_task_id) {
    if (t.origin_kind !== 'channel' || t.server !== 'mc-queue') return { source: 'unconfirmed', reason: 'handoff-not-from-channel' }
    if (!q) return { source: 'unconfirmed', reason: 'queue-not-configured' }
    let s = null; try { s = JSON.parse(fs.readFileSync(path.join(q.hsent, it.task_id + '.json'), 'utf8')) } catch (e) { s = null }
    return isObj(s) && s.nonce === it.handoff_nonce ? { source: 'channel', reason: 'queue-sent-record' } : { source: 'unconfirmed', reason: 'queue-sent-mismatch' }
  }
  const hits = receipts.filter((r) => !r.invalid && r.task_id === it.task_id && r.session_id === it.session_id && r.prompt_sha === it.prompt_sha)
  if (hits.length !== 1) return { source: 'unconfirmed', reason: hits.length ? 'receipt-duplicate' : 'no-receipt' }
  const r = hits[0]
  if (ts(r.sent_at) > ts(it.received_at) + ORDER_TOL_MS) return { source: 'unconfirmed', reason: 'receipt-after-receive' }
  if (t.origin_kind !== 'human') return { source: 'unconfirmed', reason: 'receipt-origin-mismatch' }
  if (r.transport === 'channel') return { source: 'unconfirmed', reason: 'receipt-transport-mismatch' }
  return { source: r.mode === 'auto' ? 'warren' : r.transport === 'rc' ? 'direct-rc' : 'direct-local', transport: r.transport, reason: 'receipt' }
}
// o: { eventsDir, txDir, sessions?, receiptsDir, base, cwd, project, winStopBridge, endEvidence, verifyCommit, nowMs }
function foldEvents(o) {
  let sids = o.sessions
  if (!sids) { try { sids = fs.readdirSync(o.eventsDir).filter((n) => SID_RE.test(n)).sort() } catch (e) { return { status: 'error', reason: 'events-dir-unreadable' } } }
  const receipts = LC.readReceipts(o.receiptsDir); const q = LC.queuePaths(o.base)
  const out = { status: 'ok', items: [], unconfirmed: [], issues: [] }
  for (const sid of sids) {
    const { events, err } = readEvents(o.eventsDir, sid); if (err) { out.issues.push({ session_id: sid, issue: err }); continue }
    let entries = []; let txOk = true
    try { const f = path.join(o.txDir, sid + '.jsonl'); const raw = fs.readFileSync(f, 'utf8'); for (const l of raw.split('\n')) { if (!l) continue; try { const e = JSON.parse(l); if (isObj(e)) entries.push(e) } catch (x) {} } } catch (e) { txOk = false; out.issues.push({ session_id: sid, issue: 'transcript-unreadable' }) }
    const txMap = txPrompts(entries, sid)
    const derived = txOk ? LC.deriveSession(entries, sid, { project: o.project || 'MC', cwd: o.cwd, winStopBridge: o.winStopBridge, endEvidence: o.endEvidence, verifyCommit: o.verifyCommit }) : { items: [] }
    let cur = null; let anyRecv = false; let prevAt = -Infinity; const items = []; const seenRecv = []
    for (const e of events) {
      if (e.invalid) { out.issues.push({ session_id: sid, issue: 'event-invalid', file: e.file }); continue }
      const t = ts(e.at)
      if (t < prevAt - ORDER_TOL_MS) out.issues.push({ session_id: sid, issue: 'event-order-inverted', file: e.file })
      prevAt = Math.max(prevAt, t)
      if (e.event === 'received') {
        if (seenRecv.some((x) => x.sha === e.prompt_sha && Math.abs(x.t - t) <= DUP_MS)) { out.issues.push({ session_id: sid, issue: 'event-duplicate', file: e.file }); continue }
        seenRecv.push({ sha: e.prompt_sha, t }); anyRecv = true
        const task = e.handoff_task_id || e.label_task_id
        if (!task) { out.unconfirmed.push({ session_id: sid, received_at: e.at, reason: 'not-a-task' }); if (cur) cur.interjections++; continue } // 일반 질문·업무 구분 불가
        cur = { session_id: sid, task_id: task, prompt_sha: e.prompt_sha, handoff_task_id: e.handoff_task_id, handoff_nonce: e.handoff_nonce, received_at: e.at, tool_ok_at: null, end_at: null, failure: null, pending: null, resumed: false, subagent_ends: 0, interjections: 0 }
        items.push(cur); continue
      }
      if (e.event === 'start' || e.event === 'resume') { if (cur && !cur.end_at && !cur.failure) cur.resumed = e.source || true; continue }
      // 어떤 접수도 없는데 종료·도구·실패가 먼저 = 순서 역전(시계 역행) 또는 접수 누락
      if (!anyRecv && ['tool-ok', 'turn-end', 'failure', 'permission-wait'].includes(e.event)) { out.issues.push({ session_id: sid, issue: 'event-before-receive', event: e.event, file: e.file }); continue }
      if (!cur) continue
      if (e.event === 'tool-ok') { if (!cur.tool_ok_at) cur.tool_ok_at = e.at; cur.pending = null }
      else if (e.event === 'permission-wait') cur.pending = 'permission-wait'
      else if (e.event === 'turn-end') { cur.end_at = e.at; cur.pending = null; cur.failure = null; cur.resumed = false }
      else if (e.event === 'failure') cur.failure = e.limit ? 'limit' : 'error'
      else if (e.event === 'subagent-end') cur.subagent_ends++ // 서브에이전트 종료 ≠ 업무 종료
    }
    // 이벤트 누락: 트랜스크립트에는 배정 입력이 있는데 received 이벤트가 없다(어댑터가 꺼졌거나 놓침)
    for (const d of derived.items) if (!items.some((it) => it.prompt_sha === d.prompt_sha)) out.issues.push({ session_id: sid, issue: 'received-event-missing', task_id: d.task_id })
    for (const it of items) {
      const src = sourceOf(it, txMap, receipts, q)
      const ti = derived.items.filter((d) => d.prompt_sha === it.prompt_sha && d.task_id === it.task_id)
      let art = ti.length === 1 ? ti[0].completion : { state: ti.length ? 'ambiguous' : 'unlinked' }
      // 커밋 없는 작업: 같은 범위의 최종 줄 `MAIA-TASK-END <작업> none` + 연결된 턴 종료(endEvidence 재사용, 입력 쪽 표지·중복은 거부)
      if (ti.length === 1 && ti[0].kind === 'assignment' && art.state === 'none' && o.endEvidence) {
        const ids = new Set(ti[0].span_uuids || []); const span = entries.filter((e) => ids.has(e.uuid))
        let ev; try { ev = o.endEvidence(span, { task_id: it.task_id, session_id: sid, commit: 'none', claimed_at: it.received_at, cwd: o.cwd, winStopBridge: o.winStopBridge === true }, 'summary') } catch (x) { ev = { wait: 'end-evidence-error' } }
        if (ev.ok) art = { state: 'completed', artifact: 'no-commit-declared', at: ev.at }
        else if (ev.reject) art = { state: 'rejected', reason: ev.reject }
      }
      // 큐 작업 산출물 = 채널 완료 원장 PASS(그 턴 종료 uuid 가 항목 범위 안). lifecycle.l2Of 재사용
      if (ti.length === 1 && ti[0].kind === 'queue-handoff' && art.state === 'none' && q) {
        const l2 = LC.l2Of(ti[0], q, null, o.readCompletion)
        if (l2.state === 'pass') art = l2.turn_end_in_span === false ? { state: 'ledger-turn-mismatch' } : { state: 'completed', artifact: 'ledger-pass', at: l2.done_at }
      }
      let state
      if (it.failure) state = it.failure
      else if (!it.end_at) state = it.pending || (it.resumed ? 'interrupted-resumed' : it.tool_ok_at ? 'running' : 'received')
      else if (art.state === 'completed') {
        if (art.artifact === 'no-commit-declared') state = !it.tool_ok_at ? 'no-commit-without-tool' : Number.isFinite(ts(art.at)) && ts(it.end_at) + ORDER_TOL_MS < ts(art.at) ? 'awaiting-end-record' : 'completed-no-commit'
        else if (art.artifact !== 'commit-verified' && art.artifact !== 'ledger-pass') state = 'artifact-unverified'
        else if (Number.isFinite(ts(art.at)) && ts(it.end_at) + ORDER_TOL_MS < ts(art.at)) state = 'awaiting-end-record' // 종료 기록이 산출물보다 앞섬 = 이 산출물의 종료가 아님
        else state = 'completed'
      } else if (art.state === 'none') state = 'turn-ended-no-artifact'
      else state = 'artifact-' + art.state
      if (!it.end_at && art.state === 'completed') state = 'artifact-without-end-record'
      out.items.push({ session_id: it.session_id, task_id: it.task_id, prompt_sha: it.prompt_sha, received_at: it.received_at, tool_ok_at: it.tool_ok_at, end_at: it.end_at, state, artifact: art.state, commit: art.commit || null, source: src.source, source_reason: src.reason, transport: src.transport || null, subagent_ends: it.subagent_ends, interjections: it.interjections })
    }
  }
  return out
}

// 세션 범위 설정(표준출력만, 파일·전역 설정 안 씀). 사용: 출력을 파일로 저장한 뒤 `claude --settings <파일>`.
function settingsFor(eventsDir) {
  const cmd = `${ENABLE_ENV}=1 ${DIR_ENV}=${JSON.stringify(eventsDir)} node ${JSON.stringify(path.join(__dirname, 'lifecycle-adapter.cjs'))} hook`
  const h = [{ hooks: [{ type: 'command', command: cmd, timeout: 10 }] }]
  return { hooks: { UserPromptSubmit: h, PostToolUse: h, Notification: h, Stop: h, StopFailure: h, SessionStart: h, SubagentStop: h } }
}

module.exports = { ENABLE_ENV, DIR_ENV, SCOPE_NAME_ENV, SCOPE_CWD_ENV, REG_DIR_ENV, REMIND_ENV, INSTALL_ID_ENV, SCHEMA, eventOf, hookMain, scopeOf, procPorts, remindFor, readEvents, foldEvents, sourceOf, settingsFor }

if (require.main === module) {
  const a = process.argv.slice(2); const cmd = a[0]
  const opt = (k) => { const i = a.indexOf(k); return i > 0 ? a[i + 1] : undefined }
  const opts = (k) => a.flatMap((x, i) => (x === k ? [a[i + 1]] : []))
  const abs = (p) => (typeof p === 'string' && path.isAbsolute(p) ? p : undefined)
  if (cmd === 'hook') {
    let raw = ''; try { raw = fs.readFileSync(0, 'utf8') } catch (e) {}
    let r = null; try { r = hookMain(process.env, raw, Date.now()) } catch (e) {}
    if (r && r.output) { try { fs.writeSync(1, JSON.stringify(r.output)) } catch (e) {} } // 안내(REMIND=1·라벨 배정)일 때만 표준출력
    process.exit(0)
  } else if (cmd === 'state') {
    const W = require('./wake-auto.cjs'); const B = require('./handoff-bus.cjs')
    const repos = opts('--repo').map(abs).filter(Boolean)
    const o = { eventsDir: abs(opt('--events-dir')), txDir: abs(opt('--tx-dir')), sessions: opts('--session').length ? opts('--session') : null, receiptsDir: abs(opt('--receipts-dir')), base: abs(opt('--base')),
      cwd: opt('--cwd') || W.MC_CWD, project: opt('--project') || 'MC', winStopBridge: a.includes('--win-stop-bridge'), endEvidence: W.endEvidence, verifyCommit: repos.length ? (c) => repos.some((r) => B.verifyCommit(r, c)) : null }
    if (!o.eventsDir || !o.txDir) { process.stdout.write(JSON.stringify({ status: 'usage' }) + '\n'); process.exitCode = 2 }
    else { const r = foldEvents(o); process.stdout.write(JSON.stringify(r) + '\n'); process.exitCode = r.status === 'ok' ? 0 : 4 }
  } else if (cmd === 'settings') {
    const d = abs(opt('--events-dir'))
    if (!d) { process.stdout.write(JSON.stringify({ status: 'usage' }) + '\n'); process.exitCode = 2 } else process.stdout.write(JSON.stringify(settingsFor(d), null, 1) + '\n')
  } else { process.stdout.write(JSON.stringify({ status: 'usage', usage: 'hook|state|settings' }) + '\n'); process.exitCode = 2 }
}
