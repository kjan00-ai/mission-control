#!/usr/bin/env node
// 1회 상태 대조기(읽기 전용) — 완료 알림만 기다리지 않고, 슬롯의 작업이 지금 어떤 상태인지 근거로 가린다 (런북 §11).
// 대조하는 근거: ① 그 슬롯의 정확한 작업·세션(arm) ② 검증된 완료 기록(checkSlot) ③ 트랜스크립트의 마지막 상태(sessionGate)
//                ④ 프로세스 생존 증거 — 꺼짐(off)과 관측 불가(unobservable)를 분리한다.
// 결과 state: completed / running / failed-interrupted / needs-reconcile / unknown. 완료·중단일 때만 승인된 다음 작업 후보(ID·근거 ID)를 돌려준다.
// 하지 않는 것: 어떤 파일도 쓰지 않는다. 발송·실행·재시도·대기·상주 없음. 트랜스크립트 원문·경로·비밀을 출력하지 않는다(이유 코드만).
// 범위: MC·AIV. CLI 는 MAIA_STALL_RECONCILE_ENABLE=1 일 때만 동작(기본 꺼짐).
'use strict'
const fs = require('fs')
const path = require('path')
const B = require('./handoff-bus.cjs')
const S = require('./slot-waiter.cjs')
const N = require('./next-link.cjs')

const PROJECTS = Object.freeze(['MC', 'AIV'])
const ENABLE_ENV = 'MAIA_STALL_RECONCILE_ENABLE'
const MID_TURN = ['session-in-progress', 'permission-unknown', 'state-unknown'] // 턴이 끝나지 않은 채 멈춘 흔적

// 프로세스 생존: procRoot/<pid>/cmdline 에 marker(세션 ID 등)가 있으면 alive.
// pid 폴더 없음 = off(확인된 꺼짐). procRoot 를 못 읽음·cmdline 못 읽음·marker 불일치(pid 재사용 가능) = unobservable.
function probeLiveness(l) {
  if (!l || !Number.isInteger(l.pid) || l.pid <= 0 || typeof l.procRoot !== 'string' || !path.isAbsolute(l.procRoot) || typeof l.marker !== 'string' || l.marker.length < 8) return 'unobservable'
  try { if (!fs.statSync(l.procRoot).isDirectory()) return 'unobservable' } catch (e) { return 'unobservable' }
  const dir = path.join(l.procRoot, String(l.pid))
  try { fs.statSync(dir) } catch (e) { return e.code === 'ENOENT' ? 'off' : 'unobservable' }
  let cmd; try { cmd = fs.readFileSync(path.join(dir, 'cmdline'), 'utf8') } catch (e) { return 'unobservable' }
  return cmd.split('\0').some((x) => x.includes(l.marker)) ? 'alive' : 'unobservable'
}

function readArm(slotRoot, slotId) {
  try { const a = JSON.parse(fs.readFileSync(S.slotPaths(slotRoot, slotId).arm, 'utf8')); return a && typeof a === 'object' ? a : null } catch (e) { return null }
}

// o: project, slotRoot, slotId, taskId, sessionId, repo, verifyCommit, transcriptsDir, windowTokens, liveness{pid,procRoot,marker}, root(다음 작업 등록 루트), nowMs
function reconcile(o) {
  const out = (state, reason, extra) => ({ status: 'reconciled', state, reason, project: o.project, slot_id: o.slotId, task_id: o.taskId, checked_at: B.utcNow(o.nowMs), candidate: null, ...(extra || {}) })
  if (!PROJECTS.includes(o.project)) return { status: 'rejected', reason: 'project-not-allowed' }
  if (!S.SLOT_RE.test(o.slotId || '') || S.slotProject(o.slotId) !== o.project || !B.RE.task.test(o.taskId || '') || !B.RE.session.test(o.sessionId || '')) return { status: 'rejected', reason: 'ids' }
  // ① 정확한 작업·세션: 슬롯이 무장한 대상과 요청이 같아야 한다
  const arm = readArm(o.slotRoot, o.slotId)
  if (!arm) return out('unknown', 'arm-unreadable')
  if (arm.task_id !== o.taskId || arm.session_id !== o.sessionId || arm.project !== o.project) return out('unknown', 'target-mismatch')
  // ② 완료 기록 (verified 만 완료로 센다. 마감 경과·시간 초과는 완료가 아니다)
  let c; try { c = S.checkSlot(o.slotRoot, o.slotId, o.nowMs, o.verifyCommit, { repo: o.repo }) } catch (e) { c = { status: 'rejected', reason: 'check-error' } }
  const verified = !!(c && c.status === 'verified' && c.task_id === o.taskId && c.session_id === o.sessionId && c.project === o.project)
  const completion = !c ? { status: 'none' } : verified ? { status: 'verified', event_id: c.event_id, commit: c.commit } : { status: c.status === 'verified' ? 'rejected' : c.status, reason: c.status === 'verified' ? 'target-mismatch' : c.reason }
  const windowPassed = o.nowMs > Date.parse(arm.deadline)
  // ③ 마지막 상태 (원문은 돌려주지 않고 코드만)
  const since = verified ? Date.parse(c.event_at) : Date.parse(arm.armed_at)
  const g = N.sessionGate(o.transcriptsDir, o.sessionId, since, o.windowTokens)
  // 마지막 상태: turn-ended / mid-turn(사람·도구 결과 뒤 응답 전, 또는 끝나지 않은 응답) / tool-or-permission-wait(도구 호출 뒤 — 실행 중과 권한 대기는 기록으로 구분 불가) / user-directed / unreadable
  const lastState = g.ok || g.reason === 'context-60' || g.reason === 'context-unknown' ? 'turn-ended' : g.reason === 'permission-unknown' ? 'tool-or-permission-wait'
    : MID_TURN.includes(g.reason) ? 'mid-turn' : g.reason === 'user-directed' ? 'user-directed' : 'unreadable'
  // 바인딩된 턴 종료: 같은 세션(sessionGate 가 확인)에서 arm 이후에 끝난 턴. arm 이전 종료 = 이 지시를 처리한 턴이 아님
  const bound = lastState === 'turn-ended' && g.last_at != null && g.last_at >= Date.parse(arm.armed_at)
  // ④ 생존
  const liveness = probeLiveness(o.liveness)
  const ev = { completion, last_state: lastState, turn_bound: bound, liveness, window_passed: windowPassed }
  const ACTIVE = { 'mid-turn': 'turn-in-progress', 'tool-or-permission-wait': 'tool-or-permission-wait', 'user-directed': 'user-directed' }
  const RECONCILE = 'manual-reconcile-no-auto-resend' // 완료로 세지도, 다음 작업을 열지도, 같은 지시를 다시 보내지도 않는다

  let state, reason
  if (verified) { state = 'completed'; reason = 'completion-verified' }
  // 활성 작업 보호: 살아 있고 턴이 진행 중·도구/권한 대기·대표님 직접 지시면 마감이 지났어도 건드리지 않는다
  else if (liveness === 'alive' && ACTIVE[lastState]) return out('running', ACTIVE[lastState], { evidence: ev })
  else if (c && c.reason === 'closed') { state = 'failed-interrupted'; reason = 'slot-closed' }
  else if (c && c.status === 'rejected') { state = 'unknown'; reason = 'completion-invalid' } // 위조·불일치 기록은 완료도 중단도 아님
  else if (liveness === 'alive' && lastState === 'unreadable') return out('unknown', 'alive-state-unreadable', { evidence: ev }) // 살아 있다는 것만으로 running 이라 하지 않는다
  else if (lastState === 'turn-ended') {
    // 턴은 끝났는데 완료 기록이 없다: 마감 전·프로세스가 남아 있으면 판단 보류, 마감 후거나 프로세스가 꺼졌으면 명시적 조정 필요
    const why = bound ? 'turn-ended-no-completion' : 'no-turn-since-arm'
    if (liveness !== 'off' && !windowPassed) return out('unknown', bound ? 'turn-ended-awaiting-record' : 'no-turn-since-arm-awaiting', { evidence: ev })
    return out('needs-reconcile', why, { evidence: ev, action: RECONCILE })
  }
  else if (liveness === 'off') { state = 'failed-interrupted'; reason = ACTIVE[lastState] && lastState !== 'user-directed' ? 'killed-mid-turn' : 'ended-state-unknown' }
  else { state = 'unknown'; reason = windowPassed ? 'window-passed-liveness-unobservable' : 'liveness-unobservable' } // 시간 초과 ≠ 성공

  // 후보: 완료·중단일 때만. 대표님 직접 지시가 있으면 그것이 우선(후보 없음). 60%·상태 불명도 보류.
  if (state !== 'completed' && state !== 'failed-interrupted') return out(state, reason, { evidence: ev })
  let hold = null
  if (lastState === 'user-directed') hold = 'user-directed'
  else if (!g.ok && !(state === 'failed-interrupted' && MID_TURN.includes(g.reason))) hold = g.reason
  else if (!g.ok) { // 중단된 턴: 마지막 상태는 중단의 근거일 뿐 보류 사유가 아니다. 60% 는 따로 본다
    let pct = null; try { pct = B.estimateContextPct(fs.readFileSync(path.join(o.transcriptsDir, o.sessionId + '.jsonl'), 'utf8'), o.windowTokens) } catch (e) { pct = null }
    if (pct == null) hold = 'context-unknown'; else if (pct >= B.CONTEXT_RESET_PCT) hold = 'context-60'
  }
  if (hold) return out(state, reason, { evidence: ev, hold })
  const cand = o.root ? N.registeredNextFor(o.root, o.project, o.slotId) : { err: 'no-registry' }
  if (cand.err) return out(state, reason, { evidence: ev, hold: 'candidate-' + cand.err })
  return out(state, reason, { evidence: ev, candidate: { next_task_id: cand.next_task_id, approval_ref: cand.approval_ref, after_slot_id: o.slotId, basis: verified ? completion.event_id : reason } })
}

module.exports = { PROJECTS, ENABLE_ENV, probeLiveness, reconcile }

// ---- CLI (읽기 전용, 기본 꺼짐) ----
// MAIA_STALL_RECONCILE_ENABLE=1 node stall-reconcile.cjs --project MC|AIV --slot <P-SLOT-..> --task <id> --session <uuid> --slot-root <abs>
//   --transcripts-dir <abs> --window-tokens <n> [--pid <n> --proc-root /proc --marker <문자열>] [--root <다음 작업 등록 루트 abs>] [--repo <MC 저장소>]
// 종료 코드: 0 대조 완료(state 는 출력 참조) / 2 꺼짐·사용법 / 4 거부·오류
if (require.main === module) {
  const C = require('./slot-cli.cjs')
  let res
  try {
    const a = C.parseArgs(process.argv.slice(2))
    if (process.env[ENABLE_ENV] !== '1') res = { status: 'disabled', reason: ENABLE_ENV + '!=1' }
    else if (!PROJECTS.includes(a.project)) res = { status: 'rejected', reason: 'project-not-allowed' }
    else if (typeof a['slot-root'] !== 'string' || !path.isAbsolute(a['slot-root']) || !path.basename(a['slot-root']).startsWith(C.PROJECTS[a.project].rootPrefix)) res = { status: 'rejected', reason: 'slot-root' }
    else if (a.root != null && (typeof a.root !== 'string' || !path.isAbsolute(a.root))) res = { status: 'rejected', reason: 'root-not-absolute' }
    else {
      const rr = C.resolveRepo(C.PROJECTS[a.project], a, process.env)
      if (rr.err) res = { status: 'rejected', reason: rr.err }
      else res = reconcile({ project: a.project, slotRoot: a['slot-root'], slotId: a.slot, taskId: a.task, sessionId: a.session, repo: rr.repo, verifyCommit: (c) => B.verifyCommit(rr.repo, c, rr.git),
        transcriptsDir: a['transcripts-dir'], windowTokens: Number(a['window-tokens']) || null, root: a.root, nowMs: Date.now(),
        liveness: a.pid != null ? { pid: Number(a.pid), procRoot: a['proc-root'] || '/proc', marker: a.marker } : null })
    }
  } catch (e) { res = { status: 'rejected', reason: 'error-' + String(e.message).slice(0, 40) } }
  console.log(JSON.stringify(res))
  process.exitCode = res.status === 'reconciled' ? 0 : res.status === 'disabled' ? 2 : 4
}
