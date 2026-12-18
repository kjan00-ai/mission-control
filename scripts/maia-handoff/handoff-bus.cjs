#!/usr/bin/env node
// maia.handoff.v1 — MAIA 공통 작업 인계 계약 (MC 소유, BC·SF·MD·AIV·MC 공통).
// 목적: Claude가 멈춘 뒤 다음 지시까지의 빈 시간을 줄인다. 단, 아래 세 가지를 절대 섞지 않는다.
//   1) Stop/오류 신호(=턴이 끝났다는 사실)  2) 증거가 있는 실제 작업 완료  3) 승인된 다음 작업.
// 재사용: AIV 시범(maia.outbox.v1)의 원자적 쓰기·고정 키 중복방지·읽기/ACK 분리·운영 ACK 비활성,
//         c6-queue 의 "승인 대기 = 실행 안 함" 원칙, c3 relay 의 hold→resume 구조.
// 이 파일은 어떤 훅·전역 설정·다른 프로젝트에도 연결되어 있지 않다(시범). 외부 발신 없음.
'use strict'
const fs = require('fs')
const path = require('path')
const os = require('os')
const crypto = require('crypto')
const { spawnSync } = require('child_process')

const SCHEMA = 'maia.handoff.v1'
// 프로젝트 → 데스크톱 수신 경로(명시 라우팅). 이 표에 없는 프로젝트는 전부 거부.
const ROUTES = Object.freeze({ BC: 'BC_DESKTOP', SF: 'SF_DESKTOP', MD: 'MD_DESKTOP', AIV: 'AIV_DESKTOP', MC: 'MC_DESKTOP' })
const AREAS = ['live', 'test']
const KINDS = ['TURN_STARTED', 'STOP_SIGNAL', 'ERROR', 'TASK_COMPLETED', 'DECISION_REQUIRED', 'BLOCKED', 'NEXT_TASK', 'CONTEXT_CHECKPOINT']
const BASE_FIELDS = ['schema', 'event_id', 'project', 'route', 'session_id', 'task_id', 'kind', 'at', 'synthetic']
// 유형별 정확한 필드 집합(모르는 필드·빠진 필드 거부). 꼭 필요한 구조화 정보만.
const EXTRA = {
  TURN_STARTED: [], STOP_SIGNAL: [], ERROR: ['reason'],
  TASK_COMPLETED: ['commit', 'evidence'],
  DECISION_REQUIRED: ['decision_id'],
  BLOCKED: ['reason'],
  NEXT_TASK: ['next_task_id', 'after_event_id'],
  CONTEXT_CHECKPOINT: ['used_pct', 'doc_sha'],
}
const CONTEXT_RESET_PCT = 60
const LIVE_ACK_ENABLED = false // 운영 전달 근거 형식이 승인되기 전까지 운영 ACK 금지(AIV 시범과 동일 정책)

// ---------------- 검증 ----------------
const RE = {
  session: /^[A-Za-z0-9-]{1,64}$/,
  task: /^[A-Za-z0-9._-]{1,64}$/,
  commit: /^[0-9a-f]{40}$/,
  at: /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/,
  eventId: /^(BC|SF|MD|AIV|MC)-[A-Z_]+-[0-9a-f]{16}$/,
  sha: /^[0-9a-f]{64}$/,
}
// 민감·장문 차단(패턴 기반 — 보장 범위는 이 모양뿐). 짧은 상태 문장만 허용.
function unsafeText(s) {
  if (typeof s !== 'string' || !s.length || s.length > 120) return 'length'
  if (/[\u0000-\u001f\u007f`]/.test(s)) return 'control'
  if (/\d{8,}/.test(s)) return 'digits'
  if (/[A-Za-z0-9_\-+/=]{32,}/.test(s)) return 'token-like'
  if (/[^\s@]+@[^\s@]+\.[^\s@]+/.test(s)) return 'email'
  if (/(token|secret|password|api[_-]?key)\s*[=:]|authorization\s*:/i.test(s)) return 'credential'
  return null
}
function validAt(s) {
  if (!RE.at.test(s || '')) return false
  const d = new Date(s); return !isNaN(d) && d.toISOString().slice(0, 19) + 'Z' === s
}
function utcNow(ms) { return new Date(ms == null ? Date.now() : ms).toISOString().slice(0, 19) + 'Z' }

function validateEvent(ev, area) {
  if (!ev || typeof ev !== 'object' || Array.isArray(ev)) return 'not-object'
  if (ev.schema !== SCHEMA) return 'schema'
  if (!KINDS.includes(ev.kind)) return 'kind'
  const want = BASE_FIELDS.concat(EXTRA[ev.kind]).sort()
  const have = Object.keys(ev).sort()
  if (want.length !== have.length || want.some((k, i) => k !== have[i])) return 'fields'
  if (!ROUTES[ev.project]) return 'project'
  if (ev.route !== ROUTES[ev.project]) return 'route-mismatch'
  if (!RE.session.test(ev.session_id)) return 'session_id'
  if (!RE.task.test(ev.task_id)) return 'task_id'
  if (!validAt(ev.at)) return 'at'
  if (typeof ev.synthetic !== 'boolean') return 'synthetic'
  if (area && (area === 'test') !== ev.synthetic) return 'area-synthetic-mismatch'
  if (!RE.eventId.test(ev.event_id) || !ev.event_id.startsWith(ev.project + '-' + ev.kind + '-')) return 'event_id'
  switch (ev.kind) {
    case 'TASK_COMPLETED':
      if (!RE.commit.test(ev.commit || '')) return 'commit'
      if (!Array.isArray(ev.evidence) || ev.evidence.length < 1 || ev.evidence.length > 5) return 'evidence'
      if (ev.evidence.some(unsafeText)) return 'evidence-text'
      break
    case 'ERROR': case 'BLOCKED':
      if (unsafeText(ev.reason)) return 'reason'
      break
    case 'DECISION_REQUIRED':
      if (!RE.task.test(ev.decision_id || '')) return 'decision_id'
      break
    case 'NEXT_TASK':
      if (!RE.task.test(ev.next_task_id || '')) return 'next_task_id'
      if (!RE.eventId.test(ev.after_event_id || '')) return 'after_event_id'
      break
    case 'CONTEXT_CHECKPOINT':
      if (typeof ev.used_pct !== 'number' || ev.used_pct < 0 || ev.used_pct > 100) return 'used_pct'
      if (!RE.sha.test(ev.doc_sha || '')) return 'doc_sha'
      break
  }
  return null
}

// 고정 키: 같은 사실을 두 번 받으면 같은 ID → 중복으로 흡수(재전송·훅 중복 발화 대비).
function eventIdOf(project, kind, keyParts) {
  const h = crypto.createHash('sha256').update([project, kind].concat(keyParts.map(String)).join('|')).digest('hex').slice(0, 16)
  return `${project}-${kind}-${h}`
}
function makeEvent(f) {
  const ev = { schema: SCHEMA, project: f.project, route: ROUTES[f.project], session_id: f.session_id, task_id: f.task_id, kind: f.kind, at: f.at || utcNow(), synthetic: !!f.synthetic }
  for (const k of EXTRA[f.kind] || []) ev[k] = f[k]
  ev.event_id = eventIdOf(f.project, f.kind, [f.session_id, f.task_id].concat(f.key || []))
  return ev
}

// ---------------- 분류: Stop ≠ 완료 ----------------
// Claude Code 훅 입력 → 신호. Stop 은 "턴이 끝났다"일 뿐이며 절대 TASK_COMPLETED 를 만들지 않는다.
// 사용자 중단(ESC)에는 Stop 훅이 발화하지 않는다(공식 문서) → TURN_STARTED 후 무신호를 detectSilence 로 추정.
function classifyHook(payload, ctx) {
  if (!payload || typeof payload !== 'object') return null
  const base = { project: ctx.project, session_id: payload.session_id, task_id: ctx.task_id, synthetic: !!ctx.synthetic, at: ctx.at }
  // 턴 식별: 명시 키 > 훅 입력 > 사건 시각(초). 실제 훅 입력엔 턴 ID가 없어 CLI가 트랜스크립트 마지막 uuid 로 채운다.
  const turnKey = ctx.turn_key || payload.turn_key || base.at || utcNow()
  const ev = payload.hook_event_name
  if (ev === 'UserPromptSubmit') return makeEvent({ ...base, kind: 'TURN_STARTED', key: [turnKey] })
  if (ev === 'Stop') return makeEvent({ ...base, kind: 'STOP_SIGNAL', key: [turnKey] })
  // 오류 종료: 'StopFailure' 이벤트명은 이 환경에서 실발화 미검증 — 입력에 오류 표지가 있을 때만 ERROR.
  if (ev === 'StopFailure' || (ev === 'Stop' && payload.error)) return makeEvent({ ...base, kind: 'ERROR', reason: 'turn ended with error', key: [turnKey] })
  return null // SubagentStop 등은 인계 대상 아님
}

// 커밋이 실제 그 프로젝트 저장소에 있는지 독립 확인(읽기 전용).
function verifyCommit(repoDir, commit, gitBin) {
  if (!RE.commit.test(commit || '') || !repoDir) return false
  const env = {}; for (const [k, v] of Object.entries(process.env)) if (!/^GIT_/i.test(k)) env[k] = v // 상속 GIT_DIR 등이 -C 를 무력화하지 않게(v0.3 코드 L2 r1)
  const r = spawnSync(gitBin || 'git', ['-C', repoDir, 'cat-file', '-e', commit + '^{commit}'], { stdio: 'ignore', env })
  return r.status === 0
}
// 완료 승격: 근거(검증 결과 1~5) + 저장소에 존재하는 커밋이 모두 있어야만 TASK_COMPLETED.
function promoteCompletion(f, repoDir, gitBin) {
  if (!Array.isArray(f.evidence) || !f.evidence.length) return { ok: false, reason: 'no-evidence' }
  if (f.evidence.some(unsafeText)) return { ok: false, reason: 'evidence-text' }
  if (!verifyCommit(repoDir, f.commit, gitBin)) return { ok: false, reason: 'commit-not-in-repo' }
  return { ok: true, event: makeEvent({ ...f, kind: 'TASK_COMPLETED', key: [f.commit] }) }
}

// TURN_STARTED 이후 STOP/ERROR 없이 threshold 경과 → 중단 의심(사실이 아닌 추정, 기록하지 않음).
function detectSilence(events, nowMs, thresholdMs) {
  const bySession = {}
  for (const e of [...events].sort((a, b) => a.at.localeCompare(b.at) || (a.kind === 'TURN_STARTED' ? -1 : 0) - (b.kind === 'TURN_STARTED' ? -1 : 0))) {
    if (!['TURN_STARTED', 'STOP_SIGNAL', 'ERROR', 'TASK_COMPLETED'].includes(e.kind)) continue
    bySession[e.project + '/' + e.session_id] = e
  }
  return Object.entries(bySession)
    .filter(([, e]) => e.kind === 'TURN_STARTED' && nowMs - Date.parse(e.at) > thresholdMs)
    .map(([k, e]) => ({ key: k, project: e.project, session_id: e.session_id, task_id: e.task_id, state: 'INTERRUPTED_SUSPECTED', since: e.at }))
}

// ---------------- 저장소(파일) ----------------
function rootDir(root) { return root || process.env.MAIA_HANDOFF_ROOT || path.join(os.homedir(), '.maia', 'handoff') }
function areaDir(root, area, project) {
  if (!AREAS.includes(area)) throw new Error('area')
  if (!ROUTES[project]) throw new Error('project')
  return path.join(rootDir(root), area, project)
}
function noLinksUnder(root, p) {
  const base = path.resolve(rootDir(root))
  const rel = path.relative(base, path.resolve(p))
  if (rel.startsWith('..') || path.isAbsolute(rel)) throw new Error('outside-root')
  let cur = base
  for (const seg of rel.split(path.sep).filter(Boolean)) {
    cur = path.join(cur, seg)
    try { if (fs.lstatSync(cur).isSymbolicLink()) throw new Error('symlink') } catch (e) { if (e.message === 'symlink') throw e }
  }
}
// 원자적·비덮어쓰기 생성: 독점 임시파일 → fsync → 하드링크(있으면 실패) → 임시 삭제.
function writeExclusive(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = path.join(path.dirname(file), `.tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`)
  const fd = fs.openSync(tmp, 'wx', 0o600)
  try { fs.writeSync(fd, JSON.stringify(obj, null, 1)); fs.fsyncSync(fd) } finally { fs.closeSync(fd) }
  try { fs.linkSync(tmp, file); return true } catch (e) { if (e.code === 'EEXIST') return false; throw e } finally { fs.unlinkSync(tmp) }
}
function replaceAtomic(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 1), { mode: 0o600, flag: 'wx' }); fs.renameSync(tmp, file)
}
const sameContent = (a, b) => { const s = (o) => JSON.stringify({ ...o, at: undefined }); return s(a) === s(b) }

function writeEvent(root, area, ev) {
  const why = validateEvent(ev, area); if (why) return { status: 'rejected', reason: why }
  const dir = path.join(areaDir(root, area, ev.project), 'events'); noLinksUnder(root, dir)
  const file = path.join(dir, ev.event_id + '.json')
  if (writeExclusive(file, ev)) return { status: 'written', event_id: ev.event_id }
  let prev = null; try { prev = JSON.parse(fs.readFileSync(file, 'utf8')) } catch (e) {}
  return prev && sameContent(prev, ev) ? { status: 'duplicate', event_id: ev.event_id } : { status: 'conflict', event_id: ev.event_id }
}
const rejName = (n) => 'rejected-' + crypto.createHash('sha256').update(n).digest('hex').slice(0, 12)

function loadEvents(root, area, project) {
  const dir = path.join(areaDir(root, area, project), 'events'); noLinksUnder(root, dir)
  const out = { events: [], rejected: [] }
  let names = []; try { names = fs.readdirSync(dir).filter(n => n.endsWith('.json')).sort() } catch (e) { return out }
  for (const n of names) {
    try {
      const f = path.join(dir, n)
      if (fs.lstatSync(f).isSymbolicLink()) throw new Error('symlink')
      const ev = JSON.parse(fs.readFileSync(f, 'utf8'))
      const why = validateEvent(ev, area)
      if (why || ev.project !== project || n !== ev.event_id + '.json') throw new Error(why || 'misplaced')
      out.events.push(ev)
    } catch (e) { out.rejected.push(rejName(n)) } // 불량 파일은 그 파일만 제외, 이름 대신 해시만 보고
  }
  return out
}

// 소비자(워렌 등) 상태: 소비자·프로젝트·영역별. 읽기는 상태를 바꾸지 않는다.
function consumerFile(root, area, project, consumer) {
  if (!/^[a-z0-9-]{2,32}$/.test(consumer || '')) throw new Error('consumer')
  return path.join(areaDir(root, area, project), 'consumers', consumer + '.json')
}
function readConsumer(root, area, project, consumer) {
  const f = consumerFile(root, area, project, consumer)
  let s; try { s = JSON.parse(fs.readFileSync(f, 'utf8')) } catch (e) { if (e.code === 'ENOENT') return { acked: {} }; throw new Error('consumer-state-corrupt') }
  if (s.schema !== SCHEMA + '.consumer' || s.project !== project || s.area !== area || !s.acked || typeof s.acked !== 'object') throw new Error('consumer-state-corrupt')
  for (const v of Object.values(s.acked)) if (!v || !validAt(v.at) || typeof v.delivery_ref !== 'string') throw new Error('consumer-state-corrupt')
  if (area === 'live' && !LIVE_ACK_ENABLED && Object.keys(s.acked).length) throw new Error('live-ack-disabled')
  return s
}
function read(root, area, project, consumer) {
  const { events, rejected } = loadEvents(root, area, project)
  const s = readConsumer(root, area, project, consumer)
  return { unread: events.filter(e => !s.acked[e.event_id]), acked: events.filter(e => s.acked[e.event_id]).length, rejected }
}
function withLock(lockFile, fn) {
  fs.mkdirSync(path.dirname(lockFile), { recursive: true })
  const deadline = Date.now() + 10000
  for (;;) {
    try { fs.writeFileSync(lockFile, String(process.pid), { flag: 'wx' }); break } catch (e) {
      if (e.code !== 'EEXIST') throw e
      try { if (Date.now() - fs.statSync(lockFile).mtimeMs > 30000) { fs.renameSync(lockFile, `${lockFile}.stale-${process.pid}-${crypto.randomBytes(4).toString('hex')}`); continue } } catch (e2) {} // 잔존 잠금 30초 후 인수: rename 은 원자적이라 한 대기자만 성공
      if (Date.now() > deadline) throw new Error('locked')
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20)
    }
  }
  try { return fn() } finally { try { fs.unlinkSync(lockFile) } catch (e) {} }
}
function ack(root, area, project, consumer, ids, deliveryRef, nowMs) {
  if (area === 'live' && !LIVE_ACK_ENABLED) return { status: 'rejected', reason: 'live-ack-disabled' }
  if (area === 'test' && !/^mock-[a-z0-9-]{1,40}$/.test(deliveryRef || '')) return { status: 'rejected', reason: 'delivery-ref' }
  const f = consumerFile(root, area, project, consumer)
  return withLock(f.replace(/\.json$/, '.lock'), () => {
    const known = new Set(loadEvents(root, area, project).events.map(e => e.event_id))
    const s = readConsumer(root, area, project, consumer)
    let added = 0
    for (const id of ids) { if (!known.has(id)) return { status: 'rejected', reason: 'unknown-event' }; if (!s.acked[id]) { s.acked[id] = { at: utcNow(nowMs), delivery_ref: deliveryRef }; added++ } }
    replaceAtomic(f, { schema: SCHEMA + '.consumer', project, area, acked: s.acked })
    return { status: 'ok', added }
  })
}

// ---------------- 승인 ----------------
// 승인 기록은 대표 채널만 쓴다(approved_by='owner' + approval_ref). 이 시범은 test 영역에서만 승인 쓰기를 허용한다.
// 결정(decision)과 다음 작업(task) 승인은 이름공간을 분리한다(같은 ID로 서로를 해소하지 못하게).
const APPROVAL_NS = ['task', 'decision']
function approvalFile(root, area, project, ns, id) { if (!APPROVAL_NS.includes(ns)) throw new Error('ns'); return path.join(areaDir(root, area, project), 'approvals', ns, id + '.json') }
function recordApproval(root, area, project, ns, taskId, status, approvalRef, nowMs) {
  if (area !== 'test') return { status: 'rejected', reason: 'live-approval-channel-undecided' }
  if (!RE.task.test(taskId) || !['approved', 'vetoed'].includes(status) || !/^mock-[a-z0-9-]{1,40}$/.test(approvalRef || '')) return { status: 'rejected', reason: 'invalid' }
  const rec = { schema: SCHEMA + '.approval', project, task_id: taskId, status, approved_by: 'owner', approval_ref: approvalRef, at: utcNow(nowMs) }
  return writeExclusive(approvalFile(root, area, project, ns, taskId), rec) ? { status: 'written' } : { status: 'exists' } // 결정은 한 번만
}
function readApproval(root, area, project, ns, taskId) {
  let a; try { a = JSON.parse(fs.readFileSync(approvalFile(root, area, project, ns, taskId), 'utf8')) } catch (e) { return null }
  if (area !== 'test') return { status: 'invalid' } // 운영 승인 채널 미정: 손으로 쓴 운영 승인 파일도 무효
  if (!/^mock-[a-z0-9-]{1,40}$/.test(a.approval_ref || '')) return { status: 'invalid' }
  if (a.schema !== SCHEMA + '.approval' || a.project !== project || a.task_id !== taskId || a.approved_by !== 'owner' ||
      !['approved', 'vetoed'].includes(a.status) || typeof a.approval_ref !== 'string' || !validAt(a.at)) return { status: 'invalid' }
  return a
}
// 다음 작업 결정: 미결 DECISION_REQUIRED 나 미승인 → HOLD(자동 실행 금지). 승인 + 선행 완료 검증 → DISPATCH.
function decideNext(root, area, project, nextEv, allEvents, verifiedIds) {
  // 결정은 '승인'으로만 해소된다. 거부(veto)된 결정은 대표가 방향을 다시 줄 때까지 프로젝트 인계를 멈춘다.
  const decs = allEvents.filter(e => e.kind === 'DECISION_REQUIRED').map(e => readApproval(root, area, project, 'decision', e.decision_id))
  if (decs.some(d => d && d.status === 'vetoed')) return { action: 'HOLD', reason: 'decision-vetoed' }
  if (decs.some(d => !d || d.status !== 'approved')) return { action: 'HOLD', reason: 'decision-pending' }
  const a = readApproval(root, area, project, 'task', nextEv.next_task_id)
  if (!a) return { action: 'HOLD', reason: 'approval-pending' }
  if (a.status === 'invalid') return { action: 'HOLD', reason: 'approval-invalid' }
  if (a.status === 'vetoed') return { action: 'STOP', reason: 'vetoed' }
  const pred = allEvents.find(e => e.event_id === nextEv.after_event_id)
  if (!pred || pred.kind !== 'TASK_COMPLETED' || pred.task_id !== nextEv.task_id || pred.session_id !== nextEv.session_id) return { action: 'HOLD', reason: 'predecessor-mismatch' }
  if (!verifiedIds.has(nextEv.after_event_id)) return { action: 'HOLD', reason: 'predecessor-unverified' }
  return { action: 'DISPATCH' }
}
// 인계함: 라우트별. 같은 (프로젝트, 다음 작업)은 한 번만 생성(재시작·재시도 멱등).
function dispatchDir(root, area, route) { return path.join(rootDir(root), area, '_dispatch', route) }
function dispatch(root, area, nextEv, nowMs) {
  const route = ROUTES[nextEv.project]
  const id = eventIdOf(nextEv.project, 'DISPATCH', [nextEv.next_task_id, nextEv.after_event_id])
  const rec = { schema: SCHEMA + '.dispatch', dispatch_id: id, project: nextEv.project, route, task_id: nextEv.next_task_id, after_event_id: nextEv.after_event_id, at: utcNow(nowMs), synthetic: nextEv.synthetic }
  const file = path.join(dispatchDir(root, area, route), id + '.json')
  return { id, route, file, created: writeExclusive(file, rec), rec }
}

// ---------------- 워렌 1주기: 수신 → 독립 검증 → 다음 착수 ----------------
// launcher(route, rec) → {launched:boolean, mode:'MOCK'|'REAL'|..., reason?}. 실제 기동 경로가 없으면 launched:false.
function warrenCycle(o) {
  const { root, area, project, consumer, repoDir, launcher } = o
  const now = o.now || Date.now
  const t = { received_at: now() }
  const { unread, rejected } = read(root, area, project, consumer)
  const all = loadEvents(root, area, project).events
  const verified = new Set(all.filter(e => e.kind === 'TASK_COMPLETED' && verifyCommit(repoDir, e.commit)).map(e => e.event_id))
  const out = { project, route: ROUTES[project], rejected, verified: [], unverified: [], held: [], dispatched: [], launches: [], acked: [], timings: t }
  const toAck = []
  for (const e of unread) {
    if (e.kind === 'TASK_COMPLETED') {
      if (verified.has(e.event_id)) { out.verified.push(e.event_id); t.verified_at = now() } else out.unverified.push(e.event_id)
      continue // 완료는 다음 작업 인계가 끝날 때 함께 확인(ACK) — 아래
    }
    if (e.kind === 'NEXT_TASK') {
      const d = decideNext(root, area, project, e, all, verified)
      if (d.action === 'HOLD') { out.held.push({ event_id: e.event_id, reason: d.reason }); continue } // ACK 안 함 → 다음 주기 재조회
      if (d.action === 'STOP') { toAck.push(e.event_id); out.held.push({ event_id: e.event_id, reason: d.reason }); continue }
      const dr = dispatch(root, area, e, now())
      const marker = dr.file.replace(/\.json$/, '.launched')
      const claim = dr.file.replace(/\.json$/, '.claim')
      if (!fs.existsSync(marker)) {
        // 최대 1회 기동: 기동 '전'에 독점 claim 을 잡는다. 동시 주기·기동 중 강제종료 시에는 재기동하지 않고
        // 'launch-unconfirmed'로 보류(사람이 확인 후 claim 삭제) — 중복 기동보다 보류가 안전하다.
        if (!writeExclusive(claim, { pid: process.pid, at: utcNow(now()) })) { out.held.push({ event_id: e.event_id, reason: 'launch-unconfirmed' }); continue }
        let lr; try { lr = launcher(dr.route, dr.rec) } catch (err) { lr = null }
        if (!lr || typeof lr !== 'object') lr = { launched: false, reason: 'launcher-error' }
        out.launches.push({ route: dr.route, task_id: dr.rec.task_id, launched: lr.launched === true, mode: lr.mode, reason: lr.reason })
        if (lr.launched !== true) { fs.unlinkSync(claim); out.held.push({ event_id: e.event_id, reason: 'launch-failed:' + (lr.reason || '?') }); continue } // 기동 안 됨 확인 → claim 해제, 재시도
        writeExclusive(marker, { mode: String(lr.mode || '?'), at: utcNow(now()) })
      }
      out.dispatched.push({ id: dr.id, route: dr.route, task_id: dr.rec.task_id })
      t.dispatched_at = now()
      toAck.push(e.event_id, e.after_event_id)
      continue
    }
    if (e.kind === 'DECISION_REQUIRED') { // 결정은 대표 기록이 생길 때까지 계속 보이게(ACK 안 함)
      const a = readApproval(root, area, project, 'decision', e.decision_id)
      if (a && a.status === 'approved') toAck.push(e.event_id); else out.held.push({ event_id: e.event_id, reason: a && a.status === 'vetoed' ? 'decision-vetoed' : 'decision-pending' })
      continue
    }
    toAck.push(e.event_id) // STOP_SIGNAL·ERROR·TURN_STARTED·BLOCKED·CHECKPOINT: 기록 전달로 끝
  }
  const ackIds = [...new Set(toAck)].filter(id => unread.some(e => e.event_id === id))
  if (ackIds.length && o.deliveryRef) { const r = ack(root, area, project, consumer, ackIds, o.deliveryRef, now()); if (r.status === 'ok') out.acked = ackIds }
  return out
}

// ---------------- 컨텍스트 60% 규칙: save → 문서 읽어 확인 → 리셋 ----------------
// 트랜스크립트(JSONL)의 마지막 assistant usage 로 사용률 추정. windowTokens 는 호출자가 모델에 맞게 준다.
function estimateContextPct(transcriptText, windowTokens) {
  let last = null
  for (const line of String(transcriptText).split('\n')) {
    if (!line.trim()) continue
    try { const j = JSON.parse(line); const u = j && j.message && j.message.usage; if (j.type === 'assistant' && u) last = u } catch (e) {}
  }
  if (!last || !windowTokens) return null
  const used = (last.input_tokens || 0) + (last.cache_read_input_tokens || 0) + (last.cache_creation_input_tokens || 0) + (last.output_tokens || 0)
  return Math.round((used / windowTokens) * 1000) / 10
}
const REQUIRED_SAVE_KEYS = ['project', 'session_id', 'task_id', 'state', 'next_entry']
function checkpointDoc(f) {
  return ['---', `schema: ${SCHEMA}.checkpoint`, ...REQUIRED_SAVE_KEYS.map(k => `${k}: ${f[k]}`), `commit: ${f.commit || 'none'}`, `used_pct: ${f.used_pct}`, '---', ''].join('\n')
}
// 리셋 자체(/clear)는 훅이 실행할 수 없다 → 이 함수는 "리셋해도 된다/안 된다"만 판정한다.
function contextGuard(f, io) {
  if (typeof f.used_pct !== 'number' || !Number.isFinite(f.used_pct)) return { action: 'unknown', reason: 'no-usage' }
  if (f.used_pct < CONTEXT_RESET_PCT) return { action: 'continue' }
  for (const k of REQUIRED_SAVE_KEYS) if (!f[k] || /[\n\r]/.test(String(f[k]))) return { action: 'reset-blocked', reason: 'missing-' + k }
  if (f.commit != null && !RE.commit.test(f.commit)) return { action: 'reset-blocked', reason: 'commit' }
  const doc = checkpointDoc(f)
  const sha = crypto.createHash('sha256').update(doc).digest('hex')
  try { io.save(doc) } catch (e) { return { action: 'reset-blocked', reason: 'save-failed' } } // 1) save
  let back; try { back = io.read() } catch (e) { return { action: 'reset-blocked', reason: 'readback-failed' } } // 2) 문서 읽어 확인
  if (crypto.createHash('sha256').update(back).digest('hex') !== sha) return { action: 'reset-blocked', reason: 'readback-mismatch' }
  for (const k of REQUIRED_SAVE_KEYS) if (!back.includes(`\n${k}: ${f[k]}\n`)) return { action: 'reset-blocked', reason: 'readback-missing-' + k }
  return { action: 'reset-allowed', doc_sha: sha } // 3) 리셋 허용
}

module.exports = {
  SCHEMA, ROUTES, KINDS, CONTEXT_RESET_PCT, LIVE_ACK_ENABLED,
  validateEvent, eventIdOf, makeEvent, classifyHook, verifyCommit, promoteCompletion, detectSilence, utcNow,
  writeEvent, loadEvents, read, ack, recordApproval, readApproval, decideNext, dispatch, dispatchDir, warrenCycle,
  estimateContextPct, contextGuard, checkpointDoc, unsafeText, writeExclusive, areaDir, RE,
}

// 실제 훅 입력엔 턴 ID가 없다 → 트랜스크립트 마지막 기록의 uuid 를 턴 키로 쓴다(같은 Stop 재발화 = 같은 키).
function transcriptTurnKey(p) {
  try {
    if (!p) return undefined
    const lines = fs.readFileSync(p, 'utf8').trim().split('\n')
    for (let i = lines.length - 1; i >= 0; i--) { try { const u = JSON.parse(lines[i]).uuid; if (typeof u === 'string' && /^[A-Za-z0-9-]{8,64}$/.test(u)) return u } catch (e) {} }
  } catch (e) {}
  return undefined
}
module.exports.transcriptTurnKey = transcriptTurnKey

// ---------------- CLI (시범) ----------------
// 훅 입력을 stdin 으로 받아 신호를 기록: node handoff-bus.cjs hook --project AIV --task T1 --area test
// 어느 훅에도 등록하지 않았다(전역 설정 변경 금지). 실패해도 exit 0 (턴을 막지 않음).
if (require.main === module) {
  const a = process.argv.slice(2)
  const opt = (k) => { const i = a.indexOf('--' + k); return i >= 0 ? a[i + 1] : undefined }
  const cmd = a[0]
  try {
    if (cmd === 'hook') {
      const payload = JSON.parse(fs.readFileSync(0, 'utf8') || '{}')
      const area = opt('area') || 'test'
      const ev = classifyHook(payload, { project: opt('project'), task_id: opt('task'), synthetic: area === 'test', turn_key: opt('turn') || transcriptTurnKey(payload.transcript_path) })
      console.log(JSON.stringify(ev ? writeEvent(opt('root'), area, ev) : { status: 'ignored' }))
    } else if (cmd === 'read') {
      const r = read(opt('root'), opt('area') || 'test', opt('project'), opt('consumer'))
      console.log(JSON.stringify({ unread: r.unread.map(e => e.event_id), acked: r.acked, rejected: r.rejected }))
    } else if (cmd === 'ack') {
      console.log(JSON.stringify(ack(opt('root'), opt('area') || 'test', opt('project'), opt('consumer'), String(opt('ids') || '').split(',').filter(Boolean), opt('delivery-ref'))))
    } else if (cmd === 'routes') {
      console.log(JSON.stringify(ROUTES))
    } else {
      console.error('usage: handoff-bus.cjs hook|read|ack|routes --root <dir> --area test|live --project <P> ...')
    }
  } catch (e) { console.log(JSON.stringify({ status: 'error', reason: String(e.message).slice(0, 60) })) }
  process.exitCode = 0
}
