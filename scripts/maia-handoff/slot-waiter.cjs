#!/usr/bin/env node
// 워렌 관리 Codex 용 "단일 슬롯" 대기·검증기 (설계: docs/multiagent/designs/2026-12-13-codex-bridge-slot-design.md).
// 흐름: 대표님이 슬롯을 미리 승인(arm) → Claude 완료 시 로컬이 그 슬롯에 완료 레코드 1건을 독점 생성(publish)
//       → 워렌이 연 관리 Codex 작업이 최대 N초 동안 슬롯 파일만 읽고 검증 → 결과 JSON 을 최종 출력으로 내고 종료
//       → (실측된 경로) Codex 종료 = 워렌 child completion 이벤트.
// 대기·검증(wait/check)은 읽기 전용이다: 파일을 만들거나 고치지 않는다. 외부 통신·토큰·훅 없음.
'use strict'
const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const B = require('./handoff-bus.cjs')

const SLOT_RE = /^(MC|AIV)-SLOT-[0-9]{8}-[a-z0-9]{4,12}$/ // 데이터 없는 고정 ID (프로젝트+날짜+짧은 꼬리)
const PILOT_PROJECTS = Object.freeze(['MC', 'AIV']) // 명시 허용 목록: MC·AIV 만(다른 프로젝트는 arm 부터 거부)
const slotProject = (slotId) => String(slotId).split('-SLOT-')[0]
const MAX_WAIT_SEC = 180
const SKEW_MS = 2 * 60 * 1000
const utc = (ms) => B.utcNow(ms)
const parseAt = (s) => { const t = Date.parse(s); return isNaN(t) || utc(t) !== s ? null : t }

function slotPaths(root, slotId) {
  if (!SLOT_RE.test(slotId || '')) throw new Error('slot-id')
  const dir = path.join(root, 'slots')
  return { dir, arm: path.join(dir, slotId + '.arm.json'), rec: path.join(dir, slotId + '.json'), closed: path.join(dir, slotId + '.closed.json') }
}
// 원자적 독점 생성: 같은 폴더의 임시 파일에 전부 쓰고 fsync 한 뒤 link(최종 이름) — link 는 대상이 있으면 EEXIST 로 실패한다.
// 그래서 최종 이름은 "없거나, 완전한 내용으로 한 번에" 나타난다(읽는 쪽이 부분 JSON 을 볼 수 없다). 동시 게시는 정확히 하나만 이긴다.
function excl(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`)
  const fd = fs.openSync(tmp, 'wx', 0o600)
  try {
    try { fs.writeSync(fd, JSON.stringify(obj)); fs.fsyncSync(fd) } finally { fs.closeSync(fd) }
    try { fs.linkSync(tmp, file); return true } catch (e) { if (e.code === 'EEXIST') return false; throw e }
  } finally { try { fs.unlinkSync(tmp) } catch (e) {} }
}

// ---- 쓰기(로컬 측, Codex 가 아님) ----
// arm: 대표님 승인. 시범은 test 근거(mock-)만. 한 슬롯 1회.
function armSlot(root, slotId, o) {
  const p = slotPaths(root, slotId)
  if (!/^mock-[a-z0-9-]{1,40}$/.test(o.approvalRef || '')) return { status: 'rejected', reason: 'approval-ref' }
  if (!PILOT_PROJECTS.includes(o.project) || !/^[A-Za-z0-9._-]{1,64}$/.test(o.taskId || '')) return { status: 'rejected', reason: 'target' }
  if (slotProject(slotId) !== o.project) return { status: 'rejected', reason: 'slot-project-mismatch' }
  // 엄격 바인딩(선택, AIV 는 CLI 가 필수로 요구): 승인된 세션·커밋·저장소를 arm 에 고정 → 게시·검증이 정확히 같은지 본다.
  const strict = o.sessionId != null || o.commit != null || o.repo != null
  if (strict && (!/^[A-Za-z0-9-]{1,64}$/.test(o.sessionId || '') || !/^[0-9a-f]{40}$/.test(o.commit || '') || typeof o.repo !== 'string' || !o.repo)) return { status: 'rejected', reason: 'binding' }
  const sec = o.windowSec; if (!Number.isInteger(sec) || sec < 1 || sec > MAX_WAIT_SEC) return { status: 'rejected', reason: 'window' }
  const armed = o.armedAtMs
  const rec = { schema: B.SCHEMA + '.slot-arm', slot_id: slotId, project: o.project, task_id: o.taskId, armed_at: utc(armed), deadline: utc(armed + sec * 1000), approved_by: 'owner', approval_ref: o.approvalRef }
  if (strict) Object.assign(rec, { route: B.ROUTES[o.project], session_id: o.sessionId, commit: o.commit, repo: o.repo })
  return excl(p.arm, rec) ? { status: 'armed', rec } : { status: 'exists' }
}
// publish: Claude 쪽 완료 시. 승인된 슬롯·창 안·검증된 TASK_COMPLETED 만. 한 슬롯 1회(덮어쓰기 없음).
function publishToSlot(root, slotId, ev, nowMs) {
  const p = slotPaths(root, slotId)
  let arm; try { arm = JSON.parse(fs.readFileSync(p.arm, 'utf8')) } catch (e) { return { status: 'rejected', reason: 'not-armed' } }
  if (ev.kind !== 'TASK_COMPLETED' || B.validateEvent(ev) !== null) return { status: 'rejected', reason: 'not-completion' }
  if (ev.project !== arm.project || ev.task_id !== arm.task_id) return { status: 'rejected', reason: 'target-mismatch' }
  if (nowMs > Date.parse(arm.deadline)) return { status: 'rejected', reason: 'window-closed' }
  const b = bindingMismatch(arm, ev, nowMs); if (b) return { status: 'rejected', reason: b }
  if (fs.existsSync(p.closed)) return { status: 'rejected', reason: 'closed' }
  return excl(p.rec, { schema: B.SCHEMA + '.slot', slot_id: slotId, published_at: utc(nowMs), event: ev }) ? { status: 'published' } : { status: 'exists' }
}

// 엄격 arm 이면: 세션·커밋 정확히 일치 + 이벤트 생성 시각이 arm 이후·게시 이전(이전 슬롯·과거 완료 레코드 재사용 차단).
function bindingMismatch(arm, ev, pubMs) {
  if (arm.session_id == null && arm.commit == null) return null
  if (ev.session_id !== arm.session_id) return 'session-mismatch'
  if (ev.commit !== arm.commit) return 'head-mismatch'
  const at = Date.parse(ev.at)
  if (!(at >= Date.parse(arm.armed_at)) || !(at <= pubMs)) return 'stale-event'
  return null
}

// close: 대표님(또는 지시받은 로컬)이 슬롯을 명시적으로 닫는다. 파일 삭제 없이 닫힘 표지 1건만 독점 생성.
// 닫힌 슬롯은 게시를 거부하고, 대기자는 레코드가 없으면 즉시 'closed' 로 끝난다(마감까지 헛대기하지 않음).
// 이미 게시된 슬롯은 닫지 않는다(완료 사실을 지우지 않음). 게시와 닫기가 경합해 둘 다 생기면 레코드가 우선한다(checkSlot).
function closeSlot(root, slotId, nowMs, reason) {
  const p = slotPaths(root, slotId)
  if (!fs.existsSync(p.arm)) return { status: 'rejected', reason: 'not-armed' }
  if (!/^[a-z0-9-]{1,40}$/.test(reason || '')) return { status: 'rejected', reason: 'close-reason' }
  if (fs.existsSync(p.rec)) return { status: 'rejected', reason: 'already-published' }
  return excl(p.closed, { schema: B.SCHEMA + '.slot-closed', slot_id: slotId, closed_at: utc(nowMs), reason }) ? { status: 'closed' } : { status: 'exists' }
}

// ---- 읽기 전용 검증 (Codex 가 하는 일) ----
// verifyCommit 은 주입: WSL 에선 git cat-file, Windows Codex 에선 경계 실측 전이라 별도(설계 §4).
// ctx.repo: 대기 명령이 받은 저장소. 엄격 arm 의 repo 와 다르면 교차 저장소로 거부.
function checkSlot(root, slotId, nowMs, verifyCommit, ctx) {
  const p = slotPaths(root, slotId)
  const r = (status, reason, extra) => ({ status, reason, slot_id: slotId, checked_at: utc(nowMs), ...(extra || {}) })
  for (const f of [p.arm, p.rec]) {
    try {
      const st = fs.lstatSync(f)
      if (!st.isFile()) return r('rejected', 'not-regular-file') // lstat: 심볼릭 링크는 isFile()=false 로 여기서 거부
      if (st.size > 16384) return r('rejected', 'too-large')
      const rel = path.relative(path.resolve(root), fs.realpathSync(f)); if (rel.startsWith('..') || path.isAbsolute(rel)) return r('rejected', 'outside-root')
    } catch (e) {
      if (e.code !== 'ENOENT') throw e
      if (f === p.arm) return r('rejected', 'not-armed')
      try { if (fs.lstatSync(p.closed).isFile()) return r('rejected', 'closed') } catch (e2) { if (e2.code !== 'ENOENT') throw e2 }
      return null
    }
  }
  let arm, rec
  try { arm = JSON.parse(fs.readFileSync(p.arm, 'utf8')); rec = JSON.parse(fs.readFileSync(p.rec, 'utf8')) } catch (e) { return r('rejected', 'json') }
  const armOk = arm && arm.schema === B.SCHEMA + '.slot-arm' && arm.slot_id === slotId && arm.approved_by === 'owner' &&
    /^mock-[a-z0-9-]{1,40}$/.test(arm.approval_ref || '') && parseAt(arm.armed_at) != null && parseAt(arm.deadline) != null &&
    parseAt(arm.deadline) > parseAt(arm.armed_at) && parseAt(arm.deadline) - parseAt(arm.armed_at) <= MAX_WAIT_SEC * 1000
  if (!armOk) return r('rejected', 'arm-invalid')
  if (arm.project !== slotProject(slotId) || !PILOT_PROJECTS.includes(arm.project)) return r('rejected', 'slot-project-mismatch')
  if (arm.route != null && arm.route !== B.ROUTES[arm.project]) return r('rejected', 'arm-invalid')
  if (arm.repo != null && (!ctx || ctx.repo !== arm.repo)) return r('rejected', 'repo-mismatch')
  if (!rec || rec.schema !== B.SCHEMA + '.slot' || rec.slot_id !== slotId || Object.keys(rec).sort().join() !== 'event,published_at,schema,slot_id') return r('rejected', 'record-shape')
  const ev = rec.event
  if (!ev || ev.kind !== 'TASK_COMPLETED') return r('rejected', 'not-completion') // Stop·오류·턴 신호는 완료가 아니다
  const why = B.validateEvent(ev); if (why) return r('rejected', 'event-' + why)
  // 위조 검사: event_id 는 (project, kind, session, task, commit) 의 해시 → 내용과 다시 맞춰 본다
  if (B.eventIdOf(ev.project, 'TASK_COMPLETED', [ev.session_id, ev.task_id, ev.commit]) !== ev.event_id) return r('rejected', 'event-id-mismatch')
  if (ev.project !== arm.project || ev.task_id !== arm.task_id) return r('rejected', 'target-mismatch')
  const pub = parseAt(rec.published_at)
  if (pub == null || pub < parseAt(arm.armed_at) || pub > parseAt(arm.deadline)) return r('rejected', 'outside-window')
  if (pub > nowMs + SKEW_MS) return r('rejected', 'future')
  const b = bindingMismatch(arm, ev, pub); if (b) return r('rejected', b)
  if (!verifyCommit(ev.commit)) return r('rejected', 'commit-unverified')
  return r('verified', null, { event_id: ev.event_id, project: ev.project, route: ev.route, session_id: ev.session_id, task_id: ev.task_id, commit: ev.commit, event_at: ev.at, published_at: rec.published_at })
}

// 제한 대기: 마감(arm.deadline 과 호출자 상한 중 이른 쪽)까지만. 시계·잠은 주입(시험용).
// PC 절전으로 시계가 건너뛰면 sleep_detected 를 표시하고, 마감 후엔 더 기다리지 않는다(창 안에 게시된 레코드는 마감 직후 1회 확인).
function waitForSlot(o) {
  const { root, slotId, verifyCommit } = o
  const clock = o.clock || Date.now; const sleep = o.sleep || ((ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms))
  const interval = o.intervalMs || 5000; const start = clock()
  const cap = start + (o.maxWaitSec || MAX_WAIT_SEC) * 1000 // 실제 상한은 승인 창(≤180초, arm 검사). 호출자는 더 짧게만 줄일 수 있다
  let deadline = cap; let polls = 0; let sleepDetected = false; let last = start; let jsonSeen = false
  for (;;) {
    const now = clock(); polls++
    if (now - last > interval * 3) sleepDetected = true
    last = now
    const res = checkSlot(root, slotId, now, verifyCommit, { repo: o.repo })
    // 부분 JSON 방어(원자적 게시가 아닌 쓰기와 겹친 경우): 첫 'json' 은 한 번 더 읽어 보고, 두 번째면 거부(게시된 레코드는 사라지지 않으므로 재설정 불필요).
    const transient = res && res.reason === 'json' && !jsonSeen
    if (transient) jsonSeen = true
    else if (res) return { ...res, polls, sleep_detected: sleepDetected } // 검증·거부(승인 없는 슬롯 포함)는 즉시 종료, null = 아직 없음
    try { const arm = JSON.parse(fs.readFileSync(slotPaths(root, slotId).arm, 'utf8')); deadline = Math.min(cap, Date.parse(arm.deadline)) } catch (e) {}
    if (now >= deadline) return { status: transient ? 'rejected' : 'timeout', reason: transient ? 'json' : 'no-record', slot_id: slotId, checked_at: utc(now), polls, sleep_detected: sleepDetected }
    sleep(Math.min(interval, Math.max(0, deadline - now)))
  }
}

module.exports = { SLOT_RE, MAX_WAIT_SEC, PILOT_PROJECTS, slotProject, slotPaths, armSlot, publishToSlot, closeSlot, checkSlot, waitForSlot }

// ---- CLI (읽기 전용): 워렌 관리 Codex 가 실행할 단 하나의 명령 ----
// node slot-waiter.cjs wait --root <dir> --slot <MC-SLOT-...> --repo <git dir> [--git <abs git>] [--max-sec 150] [--interval-ms 5000]
// 출력: 결과 JSON 한 줄(=Codex 최종 출력 → 워렌 child completion). 종료 코드 0=verified, 3=timeout, 4=rejected.
if (require.main === module) {
  const a = process.argv.slice(2); const opt = (k) => { const i = a.indexOf('--' + k); return i >= 0 ? a[i + 1] : undefined }
  let res
  try {
    const repo = opt('repo'); const git = opt('git') // --git: 절대 경로(PATH 없는 실행 환경 대비, slot-cli preflight 가 채움)
    if (git !== undefined && !path.isAbsolute(git)) throw new Error('git-not-absolute')
    const vc = (c) => B.verifyCommit(repo, c, git)
    if (a[0] === 'wait') res = waitForSlot({ root: opt('root'), slotId: opt('slot'), repo, verifyCommit: vc, maxWaitSec: Number(opt('max-sec')) || undefined, intervalMs: Number(opt('interval-ms')) || undefined })
    else if (a[0] === 'check') res = checkSlot(opt('root'), opt('slot'), Date.now(), vc, { repo }) || { status: 'pending', reason: 'no-record', slot_id: opt('slot') }
    else res = { status: 'rejected', reason: 'usage' }
  } catch (e) { res = { status: 'rejected', reason: 'error-' + String(e.message).slice(0, 30) } }
  console.log(JSON.stringify(res))
  process.exitCode = res.status === 'verified' ? 0 : res.status === 'timeout' ? 3 : res.status === 'pending' ? 3 : 4
}
