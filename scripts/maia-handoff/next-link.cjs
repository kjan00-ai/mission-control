#!/usr/bin/env node
// 검증된 완료 → 미리 등록된 다음 작업 ID 를 "1회만" 연결하는 로컬 실행 준비·수신 기록 (런북 §10).
// 재사용: handoff-bus 의 승인 기록(recordApproval/readApproval, mock- 근거·test 영역), 인계함 dispatch(독점 1회 생성),
//         writeExclusive(원자적 독점 생성), estimateContextPct(60% 규칙) / slot-waiter 의 checkSlot(완료 검증).
// 하지 않는 것: 다음 작업을 실제로 보내거나 실행하지 않는다(발송·착수는 워렌이 직접 검증해 수행하고, 여기엔 수신 기록만 남긴다).
//   임의 프롬프트·명령을 받지 않는다 — 등록·기록에는 ID 와 해시 대상 값만 있고 자유 문장 필드가 없다. 이 파일은 프로세스를 띄우지 않는다.
// 범위: MC·AIV, test 영역(mock 운반)만. 운영(live) 승인 채널은 미정이라 거부한다. 쓰기 명령은 MAIA_NEXT_LINK_ENABLE=1 일 때만.
'use strict'
const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const B = require('./handoff-bus.cjs')
const S = require('./slot-waiter.cjs')

const AREA = 'test' // mock 운반만. live 는 승인 채널 결정 전까지 거부
const PROJECTS = Object.freeze(['MC', 'AIV'])
const ENABLE_ENV = 'MAIA_NEXT_LINK_ENABLE'
const LINK_TTL_MS = 15 * 60 * 1000 // 완료 게시 뒤 15분이 지나면 연결하지 않는다(오래된 완료로 다음 작업을 열지 않음)
const REG_FIELDS = ['after_slot_id', 'approval_ref', 'commit', 'next_task_id', 'project', 'registered_at', 'route', 'schema', 'session_id']
const MOCK_REF = /^mock-[a-z0-9-]{1,40}$/
// 발송·착수 근거: mock(수동 시험) 또는 run-(autopilot.cjs 가 실제 Claude 기동에서 만든 결정적 근거 ID). 승인 근거는 여전히 mock 만.
const SEND_REF = /^(mock-[a-z0-9-]{1,40}|run-[0-9a-f]{16})$/

const dirs = (root, project) => {
  const base = path.join(B.areaDir(root, AREA, project), 'next')
  return { reg: path.join(base, 'reg'), bySlot: path.join(base, 'reg-by-slot'), byAfter: path.join(base, 'link-by-after'), receipts: path.join(base, 'receipts') }
}
const readJson = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')) } catch (e) { return e.code === 'ENOENT' ? undefined : null } } // undefined=없음, null=손상
const linkIdOf = (project, nextTaskId, afterEventId) => B.eventIdOf(project, 'DISPATCH', [nextTaskId, afterEventId]) // dispatch() 와 같은 ID
function receiptPaths(root, project, linkId) {
  if (!new RegExp('^' + project + '-DISPATCH-[0-9a-f]{16}$').test(linkId || '')) throw new Error('link-id') // 경로에 쓰이므로 형식 고정
  const d = dirs(root, project).receipts
  return { received: path.join(d, linkId + '.received.json'), sent: path.join(d, linkId + '.sent.json'), started: path.join(d, linkId + '.started.json'), dispatch: path.join(B.dispatchDir(root, AREA, B.ROUTES[project]), linkId + '.json') }
}
function guardProject(project) { if (!PROJECTS.includes(project)) throw new Error('project-not-allowed') }

// ---- 1) 등록 (워렌, 별도 승인 범위 안에서 미리) ----
// 다음 작업 ID 는 승인 기록(task 이름공간)과 등록 파일로 남는다. 한 슬롯엔 다음 작업 하나, 한 다음 작업은 한 번만 등록.
function register(o) {
  guardProject(o.project)
  if (!B.RE.task.test(o.nextTaskId || '') || !S.SLOT_RE.test(o.afterSlotId || '') || S.slotProject(o.afterSlotId) !== o.project) return { status: 'rejected', reason: 'ids' }
  if (!B.RE.session.test(o.sessionId || '') || !B.RE.commit.test(o.commit || '') || !MOCK_REF.test(o.approvalRef || '')) return { status: 'rejected', reason: 'binding' }
  const d = dirs(o.root, o.project)
  const rec = { schema: B.SCHEMA + '.next-reg', project: o.project, route: B.ROUTES[o.project], next_task_id: o.nextTaskId, after_slot_id: o.afterSlotId, session_id: o.sessionId, commit: o.commit, approval_ref: o.approvalRef, registered_at: B.utcNow(o.nowMs) }
  if (!B.writeExclusive(path.join(d.bySlot, o.afterSlotId + '.json'), { next_task_id: o.nextTaskId })) {
    const cur = readJson(path.join(d.bySlot, o.afterSlotId + '.json'))
    return cur && cur.next_task_id === o.nextTaskId ? { status: 'exists' } : { status: 'rejected', reason: 'slot-already-registered' }
  }
  if (!B.writeExclusive(path.join(d.reg, o.nextTaskId + '.json'), rec)) return { status: 'rejected', reason: 'next-already-registered' }
  const ap = B.recordApproval(o.root, AREA, o.project, 'task', o.nextTaskId, 'approved', o.approvalRef, o.nowMs)
  if (ap.status !== 'written' && ap.status !== 'exists') return { status: 'rejected', reason: 'approval-' + (ap.reason || ap.status) }
  return { status: 'registered', next_task_id: o.nextTaskId, after_slot_id: o.afterSlotId, route: rec.route }
}
function readReg(root, project, nextTaskId) {
  const r = readJson(path.join(dirs(root, project).reg, nextTaskId + '.json'))
  if (r === undefined) return { err: 'not-registered' }
  if (r === null || Object.keys(r).sort().join() !== REG_FIELDS.join() || r.schema !== B.SCHEMA + '.next-reg' || r.project !== project || r.route !== B.ROUTES[project] ||
      r.next_task_id !== nextTaskId || !S.SLOT_RE.test(r.after_slot_id) || S.slotProject(r.after_slot_id) !== project || !B.RE.session.test(r.session_id) ||
      !B.RE.commit.test(r.commit) || !MOCK_REF.test(r.approval_ref) || isNaN(Date.parse(r.registered_at))) return { err: 'registration-invalid' }
  const bySlot = readJson(path.join(dirs(root, project).bySlot, r.after_slot_id + '.json'))
  if (!bySlot || bySlot.next_task_id !== nextTaskId) return { err: 'registration-invalid' }
  return { reg: r }
}

// ---- 세션 상태 확인 (읽기 근거가 없으면 fail closed) ----
// 근거 = 그 프로젝트의 Claude 트랜스크립트 폴더에서 실제로 읽은 기록. 다음이면 추가 지시하지 않는다(이유만):
//   읽지 못함·형식 불명 / 더 최신 세션 존재 / 완료 이후 사람의 직접 지시 / 턴 진행 중 / 도구 대기(권한 불명) / 컨텍스트 60% 이상 또는 불명.
const isToolResult = (m) => Array.isArray(m.content) && m.content.some((x) => x && x.type === 'tool_result')
const isHumanText = (r) => r.type === 'user' && r.message && !r.isMeta && !isToolResult(r.message) &&
  (typeof r.message.content === 'string' || (Array.isArray(r.message.content) && r.message.content.some((x) => x && x.type === 'text')))
// settled(선택): 확인 대상 세션의 "선행 사슬"에서 이미 끝난 자기 실행 세션의 종료 지문 { [sessionId]: { sha256, size } } — autopilot 이 기동 프로세스가 끝난 직후 남긴 기록.
// "더 최신" 순위는 파일 수정 시각(벽시계)이라, WSL 시계가 뒤로 뛰거나 같은 시각이 찍히면 먼저 끝난 선행 세션이 확인 대상보다 '더 최신'으로 보인다(MC Dec14 chain 오판).
// 그런 세션은 지문과 현재 내용이 바이트 단위로 같을 때만 순위 비교에서 뺀다. 끝난 뒤 한 바이트라도 바뀌었거나(사람의 재개 등) 지문이 없거나 형식이 틀리면 그대로 더 최신 후보(fail closed).
// 확인 대상 세션 자신은 절대 빠지지 않고(내용 판정은 아래 그대로), 지문에 없는 다른 세션(대표님 세션 등)도 그대로 비교된다.
const FP_RE = /^[0-9a-f]{64}$/
function settledUnchanged(settled, dir, name) {
  if (!settled || typeof settled !== 'object') return false
  const sid = name.slice(0, -'.jsonl'.length)
  if (!Object.prototype.hasOwnProperty.call(settled, sid)) return false
  const fp = settled[sid]
  if (!fp || typeof fp !== 'object' || !FP_RE.test(fp.sha256 || '') || !Number.isInteger(fp.size) || fp.size < 0) return false
  let buf; try { buf = fs.readFileSync(path.join(dir, name)) } catch (e) { return false }
  return buf.length === fp.size && crypto.createHash('sha256').update(buf).digest('hex') === fp.sha256
}
function sessionGate(transcriptsDir, sessionId, sinceMs, windowTokens, settled) {
  const hold = (reason, extra) => ({ ok: false, reason, ...(extra || {}) })
  if (typeof transcriptsDir !== 'string' || !path.isAbsolute(transcriptsDir) || !B.RE.session.test(sessionId || '')) return hold('session-unreadable')
  let names; try { names = fs.readdirSync(transcriptsDir).filter((n) => n.endsWith('.jsonl')) } catch (e) { return hold('session-unreadable') }
  const file = sessionId + '.jsonl'
  if (!names.includes(file)) return hold('session-unreadable')
  let newest = null; let newestM = -1
  for (const n of names) {
    let m; try { m = fs.statSync(path.join(transcriptsDir, n)).mtimeMs } catch (e) { return hold('session-unreadable') }
    if (n !== file && settledUnchanged(settled, transcriptsDir, n)) continue // 이미 끝나고 그 뒤 바뀌지 않은 자기 선행 세션: 시각 순위에서 제외
    if (m > newestM) { newestM = m; newest = n }
  }
  if (newest !== file) return hold('newer-session', { newer: newest.replace(/\.jsonl$/, '') })
  let text; try { text = fs.readFileSync(path.join(transcriptsDir, file), 'utf8') } catch (e) { return hold('session-unreadable') }
  const conv = []
  for (const line of text.split('\n')) {
    if (!line.trim()) continue
    let r; try { r = JSON.parse(line) } catch (e) { continue } // 마지막 줄이 쓰는 중일 수 있다: 버리고, 아래 판정은 읽힌 기록만으로
    if (r.sessionId != null && r.sessionId !== sessionId) return hold('session-mismatch')
    if ((r.type === 'user' || r.type === 'assistant') && r.message && !r.isSidechain) conv.push(r)
  }
  if (!conv.length) return hold('session-unreadable')
  for (const r of conv) {
    if (!isHumanText(r)) continue
    const t = Date.parse(r.timestamp); if (isNaN(t)) return hold('session-unreadable')
    if (t > sinceMs) return hold('user-directed') // 완료 이후 사람이 직접 지시함 → 그 지시가 우선, 자동 연결 안 함
  }
  const last = conv[conv.length - 1]
  const la = Date.parse(last.timestamp); const at = isNaN(la) ? {} : { last_at: la } // 마지막 기록 시각(턴 종료가 어느 지시에 묶였는지 판정용)
  if (last.type === 'user') return hold('session-in-progress', at)
  const stop = last.message.stop_reason
  if (stop === 'tool_use') return hold('permission-unknown', at) // 도구 실행·권한 대기를 구분할 근거가 없다
  if (stop !== 'end_turn') return hold('state-unknown', at)
  const pct = B.estimateContextPct(text, windowTokens)
  if (pct == null) return hold('context-unknown', at)
  if (pct >= B.CONTEXT_RESET_PCT) return hold('context-60', { used_pct: pct, ...at })
  return { ok: true, used_pct: pct, ...at }
}

// ---- 2) 준비 (로컬): 완료 수신 기록 → 검사 → 인계함 1회 생성 ----
// o: root, project, nextTaskId, slotRoot, verifyCommit, repo, transcriptsDir, windowTokens, nowMs
function prepare(o) {
  guardProject(o.project)
  const hold = (reason, extra) => ({ status: 'held', reason, ...(extra || {}) })
  const rr = readReg(o.root, o.project, o.nextTaskId); if (rr.err) return hold(rr.err)
  const reg = rr.reg
  const ap = B.readApproval(o.root, AREA, o.project, 'task', o.nextTaskId)
  if (!ap) return hold('approval-pending')
  if (ap.status === 'vetoed') return { status: 'stopped', reason: 'vetoed' }
  if (ap.status !== 'approved') return hold('approval-invalid')
  // 완료 검증: Stop·만료·실패·위조·교차 저장소는 checkSlot 이 거부(verified 만 통과)
  const c = S.checkSlot(o.slotRoot, reg.after_slot_id, o.nowMs, o.verifyCommit, { repo: o.repo })
  if (!c) return hold('completion-missing')
  if (c.status !== 'verified') return hold('completion-' + c.reason)
  if (c.project !== o.project || c.route !== B.ROUTES[o.project]) return hold('completion-project-mismatch')
  if (c.session_id !== reg.session_id) return hold('completion-session-mismatch')
  if (c.commit !== reg.commit) return hold('completion-commit-mismatch')
  const pubMs = Date.parse(c.published_at)
  if (Date.parse(reg.registered_at) > pubMs) return hold('registered-after-completion') // "미리" 등록된 것만(재생 차단)
  const linkId = linkIdOf(o.project, o.nextTaskId, c.event_id)
  const rp = receiptPaths(o.root, o.project, linkId)
  // 이미 준비·발송된 연결: 상태만 돌려준다(재준비·재발송 없음)
  const st = linkState(o.root, o.project, linkId); if (st.state !== 'none' && st.state !== 'received') return { status: 'already-' + st.state, link_id: linkId, route: B.ROUTES[o.project] }
  if (o.nowMs > pubMs + LINK_TTL_MS) return hold('link-expired')
  // 한 완료 = 한 다음 작업(동시·재생 차단). 같은 연결의 재시도는 통과(멱등).
  const byAfter = path.join(dirs(o.root, o.project).byAfter, c.event_id + '.json')
  if (!B.writeExclusive(byAfter, { next_task_id: o.nextTaskId, link_id: linkId })) {
    const cur = readJson(byAfter); if (!cur || cur.next_task_id !== o.nextTaskId) return hold('completion-already-linked')
  }
  // 수신 기록(멱등): 검증된 완료를 이 연결이 받았다는 사실만. 이후 세션 상태로 보류돼도 남는다.
  B.writeExclusive(rp.received, { schema: B.SCHEMA + '.next-received', link_id: linkId, project: o.project, after_event_id: c.event_id, after_slot_id: reg.after_slot_id, session_id: c.session_id, commit: c.commit, at: B.utcNow(o.nowMs) })
  const g = sessionGate(o.transcriptsDir, reg.session_id, Date.parse(c.event_at), o.windowTokens, o.settledSessions)
  if (!g.ok) return hold(g.reason, { link_id: linkId, received: true, ...(g.used_pct != null ? { used_pct: g.used_pct } : {}), ...(g.newer ? { newer: g.newer } : {}) })
  const dr = B.dispatch(o.root, AREA, { project: o.project, next_task_id: o.nextTaskId, after_event_id: c.event_id, synthetic: true }, o.nowMs) // 인계함 = 준비
  if (dr.id !== linkId) throw new Error('link-id-drift')
  return { status: dr.created ? 'prepared' : 'already-prepared', link_id: linkId, route: dr.route, next_task_id: o.nextTaskId, after_event_id: c.event_id, used_pct: g.used_pct }
}

// ---- 3) 발송 기록 · 4) 착수 확인 (워렌이 직접 검증·수행한 뒤 남기는 수신 기록) ----
// 발송 기록은 "보내기 직전"에 독점 생성한다. 착수 확인 없이 발송 기록만 있으면 = 미확인 발송 → 절대 재발송하지 않는다.
function markSent(o) {
  guardProject(o.project)
  if (!SEND_REF.test(o.sendRef || '')) return { status: 'rejected', reason: 'send-ref' }
  const rp = receiptPaths(o.root, o.project, o.linkId)
  if (!fs.existsSync(rp.dispatch)) return { status: 'rejected', reason: 'not-prepared' }
  return B.writeExclusive(rp.sent, { link_id: o.linkId, send_ref: o.sendRef, at: B.utcNow(o.nowMs) }) ? { status: 'sent-recorded', link_id: o.linkId } : { status: 'already-sent', link_id: o.linkId } // 두 번째 = 재발송 금지 신호
}
function confirmStart(o) {
  guardProject(o.project)
  if (!SEND_REF.test(o.startRef || '')) return { status: 'rejected', reason: 'start-ref' }
  const rp = receiptPaths(o.root, o.project, o.linkId)
  if (!fs.existsSync(rp.sent)) return { status: 'rejected', reason: 'not-sent' }
  const disp = readJson(rp.dispatch)
  if (!disp || disp.task_id !== o.startedTaskId) return { status: 'rejected', reason: 'started-task-mismatch' } // 착수 근거의 작업 ID 가 연결된 다음 작업이어야
  return B.writeExclusive(rp.started, { link_id: o.linkId, task_id: o.startedTaskId, start_ref: o.startRef, at: B.utcNow(o.nowMs) }) ? { status: 'start-confirmed', link_id: o.linkId } : { status: 'already-confirmed', link_id: o.linkId }
}
// 상태(읽기 전용): none → received → prepared → sent-unconfirmed → started
function linkState(root, project, linkId) {
  guardProject(project)
  const rp = receiptPaths(root, project, linkId); const has = (f) => fs.existsSync(f)
  const state = has(rp.started) ? 'started' : has(rp.sent) ? 'sent-unconfirmed' : has(rp.dispatch) ? 'prepared' : has(rp.received) ? 'received' : 'none'
  const rule = state === 'sent-unconfirmed' ? 'do-not-resend: 실제 착수 여부를 사람이 확인한 뒤 confirm-start 또는 대표님 판단' : null
  return { state, link_id: linkId, recovery: rule }
}

// 읽기 전용: 그 슬롯 뒤에 미리 등록·승인된 다음 작업 후보(ID 와 근거 ID 만). 쓰기 없음.
function registeredNextFor(root, project, afterSlotId) {
  guardProject(project)
  if (!S.SLOT_RE.test(afterSlotId || '') || S.slotProject(afterSlotId) !== project) return { err: 'ids' }
  const bySlot = readJson(path.join(dirs(root, project).bySlot, afterSlotId + '.json'))
  if (bySlot === undefined) return { err: 'not-registered' }
  if (!bySlot || !B.RE.task.test(bySlot.next_task_id || '')) return { err: 'registration-invalid' }
  const rr = readReg(root, project, bySlot.next_task_id); if (rr.err) return { err: rr.err }
  const ap = B.readApproval(root, AREA, project, 'task', bySlot.next_task_id)
  if (!ap) return { err: 'approval-pending' }
  if (ap.status !== 'approved') return { err: ap.status === 'vetoed' ? 'vetoed' : 'approval-invalid' }
  return { next_task_id: rr.reg.next_task_id, approval_ref: rr.reg.approval_ref, registered_at: rr.reg.registered_at }
}

module.exports = { AREA, PROJECTS, ENABLE_ENV, LINK_TTL_MS, register, prepare, markSent, confirmStart, linkState, sessionGate, linkIdOf, registeredNextFor, receiptPaths, readReg }

// ---- CLI: 쓰기(register·prepare·mark-sent·confirm-start)는 MAIA_NEXT_LINK_ENABLE=1, status 는 읽기 전용 ----
// node next-link.cjs register      --root <abs> --project MC|AIV --next <id> --after-slot <P-SLOT-..> --session <uuid> --commit <sha> --approval-ref <mock-..>
// node next-link.cjs prepare       --root <abs> --project MC|AIV --next <id> --slot-root <abs> [--repo <MC 저장소>] --transcripts-dir <abs> --window-tokens <n>
// node next-link.cjs mark-sent     --root <abs> --project MC|AIV --link <id> --send-ref <mock-..>
// node next-link.cjs confirm-start --root <abs> --project MC|AIV --link <id> --started-task <id> --start-ref <mock-..>
// node next-link.cjs status        --root <abs> --project MC|AIV --link <id>
if (require.main === module) {
  const C = require('./slot-cli.cjs')
  let res
  try {
    const a = C.parseArgs(process.argv.slice(2)); const cmd = a._[0]; const now = Date.now()
    if (!['register', 'prepare', 'mark-sent', 'confirm-start', 'status'].includes(cmd)) res = { status: 'usage', reason: 'command' }
    else if (cmd !== 'status' && process.env[ENABLE_ENV] !== '1') res = { status: 'disabled', reason: ENABLE_ENV + '!=1' }
    else if (typeof a.root !== 'string' || !path.isAbsolute(a.root)) res = { status: 'rejected', reason: 'root-not-absolute' }
    else if (!PROJECTS.includes(a.project)) res = { status: 'rejected', reason: 'project-not-allowed' }
    else if (cmd === 'register') res = register({ root: a.root, project: a.project, nextTaskId: a.next, afterSlotId: a['after-slot'], sessionId: a.session, commit: a.commit, approvalRef: a['approval-ref'], nowMs: now })
    else if (cmd === 'prepare') {
      const rr = C.resolveRepo(C.PROJECTS[a.project], a, process.env)
      if (rr.err) res = { status: 'held', reason: rr.err }
      else if (typeof a['slot-root'] !== 'string' || !path.isAbsolute(a['slot-root']) || !path.basename(a['slot-root']).startsWith(C.PROJECTS[a.project].rootPrefix)) res = { status: 'held', reason: 'slot-root' }
      else res = prepare({ root: a.root, project: a.project, nextTaskId: a.next, slotRoot: a['slot-root'], repo: rr.repo, verifyCommit: (c) => B.verifyCommit(rr.repo, c, rr.git), transcriptsDir: a['transcripts-dir'], windowTokens: Number(a['window-tokens']) || null, nowMs: now })
    } else if (cmd === 'mark-sent') res = markSent({ root: a.root, project: a.project, linkId: a.link, sendRef: a['send-ref'], nowMs: now })
    else if (cmd === 'confirm-start') res = confirmStart({ root: a.root, project: a.project, linkId: a.link, startedTaskId: a['started-task'], startRef: a['start-ref'], nowMs: now })
    else res = linkState(a.root, a.project, a.link)
  } catch (e) { res = { status: 'rejected', reason: 'error-' + String(e.message).slice(0, 40) } }
  console.log(JSON.stringify(res))
  // 0=성공·상태 조회, 2=꺼짐·사용법, 3=보류·이미 처리(재발송 금지 포함), 4=거부·오류
  process.exitCode = res.state || ['registered', 'prepared', 'sent-recorded', 'start-confirmed'].includes(res.status) ? 0
    : ['disabled', 'usage'].includes(res.status) ? 2 : res.status === 'held' || res.status === 'stopped' || /^already-|^exists$/.test(res.status) ? 3 : 4
}
