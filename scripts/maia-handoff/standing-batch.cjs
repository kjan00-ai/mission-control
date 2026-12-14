#!/usr/bin/env node
// MC-STANDING-ENTRY-1722 — MC 운영 진입점 "후보": 사전 승인된 정확히 2건짜리 유한 배치(runApprovedBatch). 후보 파일이며 활성화·설치·pin 등재는 하지 않는다.
// 하는 일: 워렌이 만든 불변 계획(고정 경로·엄격 필드·해시 결속)이 가리키는 요청 ID 2개를, 기존 live-runner.tick 의 "정확 선택(only)"으로 차례로 1건씩 보낸다.
//   - 계획·승인·요청·큐 파일을 이 파일이 만들지 않는다(approve 가 만든 요청, 워렌이 쓴 계획만 읽는다). 큐 디렉터리를 읽거나 파일명·폴백으로 고르지 않는다.
//   - 선택은 tick 잠금 안에서 요청 ID + 원문 sha + 승인 필드 일치로만 통과한다(live-runner 의 only). 어긋나면 요청은 소비되지 않고 held.
//   - 다음 호출 직전에 선행 작업을 독립 재검증한다: claim·outcome·result·exec-session 표지가 서로 같은 세션·커밋·요약 해시를 가리키고 done+PASS+착수 증거,
//     요청 원문이 계획 해시 그대로(대체·변조 없음), 만료 전 완료, 정지 표지 없음. 그 위에 (a) 계획에 고정된 offline-low-risk-no-change 정책 또는 (b) 워렌 L2 PASS 영수증(주입 포트 필수).
//   - 기본값은 정지: 활성화 스위치·계획·pin 에 이 파일 포함·정확한 호스트/저장소·승인 사슬 중 하나라도 없거나 다르면 어떤 tick 도 부르지 않는다.
// 하지 않는 것: 임의 프롬프트·서비스·systemd·WSL/OS·GitHub·배포·타 프로젝트·카탈로그 밖 작업. 한 번에 최대 2건·tick 호출 최대 2회. 재시도·루프·폴링 없음(held 면 끝, 다시 부르는 것은 호출자 몫).
// ★ 설치 전에 필요한 정확한 입력(해시 순환 방지): 워렌이 쓴 계획 파일 mc-standing-batch-plan-<HEAD12>.json 의 plan_sha(64자리 소문자 hex)를 워렌/대표님 통제 경로로 따로 확인해 명령줄 인자로 넘긴다.
//   node standing-batch.cjs check <plan_sha>  /  MAIA_STANDING_BATCH_ENABLE=1 node standing-batch.cjs run <plan_sha>.  이 값은 코드에 넣지 않는다(코드가 pin manifest 에 들어가므로 순환) · 이 도구가 만들거나 파일에서 자동으로 읽지 않는다.
//   plan_sha 가 어긋난 계획(다시 봉인한 대체·철회 후 재작성 포함)은 어느 단계에서든 거부하고, 첫 단계에서 본 계획 파일 원문이 바뀌어도 거부한다.
//   각 호출은 tick 잠금 안에서 느린 검증을 마친 뒤 계획·선행 증거 해시·거부권/영수증·마감을 다시 확인한다(live-runner 가 가드 없이는 정확 선택을 시작하지 않는다).
// 신뢰의 한계(정직하게): 워렌 승인·계획은 서명이 없는 JSON 이다. 신뢰 근거는 (1) 위키 reviews/ 고정 경로의 쓰기 권한 (2) pin·승인 사슬과의 해시 결속 (3) 이 파일이 pin manifest 안에 있어야 한다는 조건이다.
'use strict'
const fs = require('fs')
const os = require('os')
const path = require('path')
const G = require('./live-guard.cjs')
const L = require('./live-runner.cjs')
const Bridge = require('./approved-bridge.cjs')

const ENABLE_ENV = 'MAIA_STANDING_BATCH_ENABLE'
const SCHEMA = 'maia.standing-batch-plan.v1'
const PROD = Object.freeze({ host: 'TenBillion', repo: '/home/bestconsulting/mc-maia-autopilot' }) // 운영 고정값. scope 주입은 시험 전용 seam(CLI 는 넘기지 않는다)
const KIND = 'mc-verify-summary-v1'
const MAX_JOBS = 2
const HOUR = 3600 * 1000
const LIMITS = Object.freeze({ MAX_PLAN_BYTES: 8192, MAX_PLAN_TTL_MS: 24 * HOUR, FUTURE_TOL_MS: 5 * 60 * 1000, DEADLINE_MS: 25 * 60 * 1000, MAX_DEADLINE_MS: 30 * 60 * 1000 })
const POLICY_OFFLINE = Bridge.L2_OFFLINE
const POLICY_L2 = Bridge.L2_REQUIRE
// 의존 폐포 전체(이 파일 + 모든 require 를 따라간 로컬 모듈, 지연 require 포함 9개). 하나라도 manifest 에 없으면 어떤 tick 도 부르지 않는다. 폐포는 시험이 소스에서 다시 계산해 정확히 대조한다.
const REQUIRED_PINNED = Object.freeze(['standing-batch', 'approved-bridge', 'live-runner', 'live-guard', 'autopilot', 'handoff-bus', 'next-link', 'slot-waiter', 'slot-cli'].map((f) => `scripts/maia-handoff/${f}.cjs`))
const PLAN_FIELDS = ['approved_at', 'exec_commit', 'host', 'jobs', 'kind', 'manifest_sha', 'owner_evidence_sha', 'plan_sha', 'predecessor_policy', 'project', 'repo', 'review_refs', 'reviewer', 'schema', 'valid_until', 'verdict', 'warren_approval_sha']
const JOB_FIELDS = ['raw_sha', 'request_id', 'request_sha', 'seq']
const CLAIM_FIELDS = ['at', 'commit', 'exec_session_id', 'request_id']
const RESULT_FIELDS = ['at', 'commit', 'evidence', 'exec_session_id', 'kind', 'request_id', 'started_at', 'summary', 'verdict']
const OUTCOME_FIELDS = ['at', 'completed', 'exec_session_id', 'outcome', 'request_id', 'start_kind', 'started', 'summary_sha', 'verdict']
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const HEX64 = /^[0-9a-f]{64}$/

const isObj = (o) => !!o && typeof o === 'object' && !Array.isArray(o)
const keysIs = (o, list) => isObj(o) && Object.keys(o).sort().join() === list.slice().sort().join()
const realOr = (f) => { try { return fs.realpathSync(f) } catch (e) { return null } }
const planFile = (dir, commit) => path.join(dir || G.WARREN_DIR, `mc-standing-batch-plan-${String(commit).slice(0, 12)}.json`)
const planSha = (plan) => { const rest = { ...plan }; delete rest.plan_sha; return Bridge.sha({ kind: 'maia.standing-batch-plan-digest.v1', plan: rest }) }
const ts = (s) => { if (typeof s !== 'string') return null; const ms = Date.parse(s); return Number.isFinite(ms) && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(s) ? ms : null }
// 정규 파일만(심볼릭 링크·크기 초과·읽기 오류는 null)
function readRegular(file, max) {
  let fd = null
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW)
    const s = fs.fstatSync(fd); if (!s.isFile() || s.size > max) return null
    return fs.readFileSync(fd, 'utf8')
  } catch (e) { return e.code === 'ENOENT' ? undefined : null } finally { if (fd != null) try { fs.closeSync(fd) } catch (e) {} }
}
const parse = (raw) => { try { return JSON.parse(raw) } catch (e) { return null } }

// ---- 계획 검증(읽기 전용) ----
// 계획은 워렌 폴더의 고정 경로 파일이다. 이 모듈은 계획을 만들지 않는다(생성기 없음). 승인 사슬(대표님 증거·워렌 승인·pin)과 해시로 결속돼야 한다.
function readPlan(o, pin, c, nowMs) {
  const file = planFile(o.warrenDir, pin.exec_commit)
  const raw = readRegular(file, LIMITS.MAX_PLAN_BYTES)
  if (raw === undefined) return { err: 'plan-missing' }
  if (raw === null) return { err: 'plan-unreadable' }
  const plan = parse(raw)
  if (!keysIs(plan, PLAN_FIELDS) || plan.schema !== SCHEMA || plan.project !== 'MC' || plan.reviewer !== 'warren' || plan.verdict !== 'approved') return { err: 'plan-invalid' }
  if (plan.plan_sha !== planSha(plan)) return { err: 'plan-tampered' }
  if (plan.kind !== KIND || L.KINDS.length !== 1 || L.KINDS[0] !== KIND || !c.owner.ev.kinds.includes(KIND) || !c.warren.w.kinds.includes(KIND)) return { err: 'plan-kind' }
  if (plan.host !== pin.host || plan.repo !== pin.repo || plan.exec_commit !== pin.exec_commit) return { err: 'plan-scope' }
  if (plan.manifest_sha !== pin.manifest_sha || plan.owner_evidence_sha !== pin.owner_evidence_sha || plan.warren_approval_sha !== pin.warren_approval_sha) return { err: 'plan-not-pinned' }
  if (plan.predecessor_policy !== POLICY_OFFLINE && plan.predecessor_policy !== POLICY_L2) return { err: 'plan-policy' }
  const a = ts(plan.approved_at); const v = ts(plan.valid_until)
  if (a == null || v == null || v <= a || v - a > LIMITS.MAX_PLAN_TTL_MS || a > nowMs + LIMITS.FUTURE_TOL_MS) return { err: 'plan-time' }
  if (nowMs >= v) return { err: 'plan-expired' }
  if (v > Date.parse(c.warren.w.valid_until)) return { err: 'plan-outlives-warren-approval' }
  const dir = o.warrenDir || G.WARREN_DIR
  if (!Array.isArray(plan.review_refs) || !plan.review_refs.length || plan.review_refs.some((r) => typeof r !== 'string' || r !== path.basename(r) || !r.endsWith('.md') || !fs.existsSync(path.join(dir, r)))) return { err: 'plan-refs' }
  if (!Array.isArray(plan.jobs) || plan.jobs.length !== MAX_JOBS) return { err: 'plan-jobs' }
  const ids = new Set()
  for (let i = 0; i < MAX_JOBS; i++) {
    const j = plan.jobs[i]
    if (!keysIs(j, JOB_FIELDS) || j.seq !== i + 1 || !L.REQ_RE.test(j.request_id) || !HEX64.test(j.raw_sha) || !HEX64.test(j.request_sha) || ids.has(j.request_id)) return { err: 'plan-jobs' }
    ids.add(j.request_id)
  }
  return { plan, sha: G.sha(raw) }
}

// ---- 공통 게이트(매 단계 재평가): 호스트·저장소·정지 표지·pin·무결성·승인 사슬·계획 ----
// 계획의 자기 해시(plan_sha)만으로는 권한이 아니다: 호출자가 워렌/대표님 통제 경로로 따로 확인해 넘긴 정확한 계획 해시(o.expectedPlanSha)와 같아야 하고, 기본값·환경 폴백·자동 신뢰가 없다.
// frozenFileSha: 첫 단계에서 본 계획 파일 원문 해시 — 이후 단계에서 파일이 (같은 해시로 재작성돼도) 바뀌면 거부.
// ownId: 가드 전용 — 이 요청이 발송 전에 스스로 남긴 검증된-FAIL 보류만 이 요청의 요약 1회 발송을 막지 않는다(live-runner 와 같은 규칙). 그 밖의 표지는 모두 정지.
function gate(o, nowMs, frozenFileSha, ownId) {
  if (typeof o.expectedPlanSha !== 'string' || !HEX64.test(o.expectedPlanSha)) return { err: 'plan-pin-missing' }
  const scope = o.scope || PROD
  const host = o.hostname || os.hostname()
  if (host !== scope.host) return { err: 'host-not-allowed' }
  const repo = realOr(o.repo || scope.repo)
  if (!repo || repo !== realOr(scope.repo)) return { err: 'repo-not-allowed' }
  const p = L.paths(o.base || L.DEFAULT_BASE)
  const sm = L.stopMarker(p, ownId || null); if (sm) return { err: sm }
  const pr = L.readPin(p); if (pr.err) return { err: pr.err }
  const pin = pr.pin
  if (pin.host !== scope.host || realOr(pin.repo) !== realOr(scope.repo)) return { err: 'pin-scope' }
  const pinned = new Set(pin.files.map((f) => f[0]))
  if (!REQUIRED_PINNED.every((f) => pinned.has(f))) return { err: 'batch-code-not-pinned' } // 이 진입점 자신이 워렌 승인된 manifest 안에 있어야 한다
  const bad = L.integrity(o, pin); if (bad) return { err: 'integrity-' + bad }
  const c = L.approvalChain({ ...o, repo: pin.repo }, nowMs); if (c.err) return { err: c.err }
  if (c.head !== pin.exec_commit || c.manifest.manifest_sha !== pin.manifest_sha || c.owner.sha !== pin.owner_evidence_sha || c.warren.sha !== pin.warren_approval_sha) return { err: 'approval-not-pinned' }
  const pl = readPlan(o, pin, c, nowMs); if (pl.err) return { err: pl.err }
  if (pl.plan.plan_sha !== o.expectedPlanSha) return { err: 'plan-pin-mismatch' } // 다시 봉인한(자기 해시가 맞는) 대체 계획·철회 후 재작성도 여기서 닫힌다
  if (frozenFileSha && pl.sha !== frozenFileSha) return { err: 'plan-file-changed' }
  return { p, pin, c, plan: pl.plan, plan_file_sha: pl.sha }
}

// ---- 요청 상태(소비 여부): fresh / claimed(outcome 없음=진행 중이거나 중단) / closed / unknown ----
function stateOf(p, id) {
  const oc = L.probe(path.join(p.outcomes, id + '.json')); if (oc === null) return 'unknown'
  if (oc) return 'closed'
  const cl = L.probe(path.join(p.claims, id + '.json')); if (cl === null) return 'unknown'
  return cl ? 'claimed' : 'fresh'
}

// ---- 선행 작업 독립 재검증: 파일에서 다시 읽어 서로 교차 대조한다(tick 반환값은 믿지 않는다) ----
function validateDone(g, job, nowMs) {
  const { p, pin, plan } = g; const id = job.request_id
  const rd = (f) => { const raw = readRegular(f, 65536); return raw ? { raw, j: parse(raw) } : null }
  const oc = rd(path.join(p.outcomes, id + '.json'))
  if (!oc || !isObj(oc.j)) return { reason: 'evidence-missing' }
  if (oc.j.request_id !== id || oc.j.outcome !== 'done') return { reason: 'outcome-not-done:' + String(oc.j.outcome).slice(0, 24) } // failed·expired·revoked·rejected·unknown 전부 여기서 닫힘
  const cl = rd(path.join(p.claims, id + '.json')); const rs = rd(path.join(p.results, id + '.json'))
  if (!cl || !rs) return { reason: 'evidence-missing' }
  if (!keysIs(cl.j, CLAIM_FIELDS) || !keysIs(oc.j, OUTCOME_FIELDS) || !keysIs(rs.j, RESULT_FIELDS)) return { reason: 'evidence-shape' }
  const c = cl.j; const o = oc.j; const r = rs.j
  if (c.request_id !== id || c.commit !== pin.exec_commit || typeof c.exec_session_id !== 'string' || !UUID_RE.test(c.exec_session_id)) return { reason: 'claim-mismatch' }
  if (o.verdict !== 'PASS') return { reason: 'verdict-not-pass' }
  if (o.started !== true || o.completed !== true || (o.start_kind !== 'ack-exact' && o.start_kind !== 'task-id')) return { reason: 'start-evidence-missing' } // 착수 종류는 정확히 두 값만
  if (o.exec_session_id !== c.exec_session_id || r.exec_session_id !== c.exec_session_id) return { reason: 'session-mismatch' }
  if (L.probe(path.join(p.execSessions, c.exec_session_id)) !== true) return { reason: 'exec-session-marker-missing' }
  if (r.request_id !== id || r.kind !== plan.kind || r.commit !== pin.exec_commit || r.verdict !== 'PASS') return { reason: 'result-mismatch' }
  let ev; try { ev = r.evidence; if (!isObj(ev) || ev.task !== id || ev.commit12 !== pin.exec_commit.slice(0, 12) || ev.tracked_clean !== true || L.verdictOf(ev) !== 'PASS') return { reason: 'evidence-not-pass' } } catch (e) { return { reason: 'evidence-not-pass' } }
  if (typeof r.summary !== 'string' || L.checkSummary(r.summary, 'MAIA-SUMMARY ' + id, 'PASS')) return { reason: 'summary-invalid' }
  if (o.summary_sha !== G.sha(r.summary).slice(0, 16)) return { reason: 'summary-digest-mismatch' }
  const done = ts(o.at); const started = ts(r.started_at)
  if (done == null || started == null || started > done || done > nowMs + LIMITS.FUTURE_TOL_MS) return { reason: 'evidence-time' }
  // 요청 원문이 계획 해시 그대로여야 한다(대체·변조·철회 후 재작성 없음) + 만료 전에 끝났어야 한다
  const reqRaw = L.readReq(path.join(p.queue, id + '.json'))
  if (reqRaw == null) return { reason: 'request-missing' }
  if (G.sha(reqRaw) !== job.raw_sha) return { reason: 'request-superseded' }
  const q = parse(reqRaw); const exp = q && ts(q.expires_at)
  if (!q || exp == null || done >= exp) return { reason: 'request-expired-before-done' }
  return { ok: true, request_id: id, exec_session_id: c.exec_session_id, commit: pin.exec_commit, verdict: 'PASS', completed_at: o.at, result_sha: G.sha(rs.raw), outcome_sha: G.sha(oc.raw), summary_sha: o.summary_sha }
}

// ---- 둘째 관문: 선행 완료 → 다음 호출 허가 ----
// offline 정책: 계획(워렌 서명 폴더·해시 결속)에 고정돼 있을 때만, 그리고 위 독립 재검증(무변경 요약=tracked_clean·HEAD/파일 pin 일치)이 통과했을 때만.
// require-l2: 완료에 결속된 워렌 PASS 영수증 + 독립 검증 포트가 모두 주입돼야 한다(없으면 정지). 영수증은 만들지 않는다.
async function secondGate(g, done, next, o, nowMs) {
  const d = o.deps || {}
  if (typeof d.isVetoed === 'function') { let v; try { v = await d.isVetoed({ project: 'MC', predecessor_task_id: done.request_id, successor_task_id: next.request_id }) } catch (e) { v = undefined }; if (v !== false) return v === true ? 'vetoed' : 'veto-unknown' }
  if (g.plan.predecessor_policy === POLICY_OFFLINE) return null
  if (typeof d.readReceipt !== 'function' || typeof d.verifyReceipt !== 'function') return 'l2-port-missing'
  const completion = { project: 'MC', task_id: done.request_id, session_id: done.exec_session_id, commit: done.commit, completed_at: done.completed_at, evidence_sha: done.result_sha }
  const csha = Bridge.completionSha(completion)
  let receipt; try { receipt = await d.readReceipt({ project: 'MC', predecessor_task_id: done.request_id, completion_sha: csha }) } catch (e) { return 'receipt-unreadable' }
  if (receipt == null) return 'l2-receipt-missing'
  let rv; try { rv = Bridge.validateReceipt(JSON.parse(JSON.stringify(receipt)), { completion, csha, link: { succ_task_id: next.request_id }, chainSha: g.plan.plan_sha, nowMs }) } catch (e) { rv = { reason: 'receipt-invalid' } }
  if (rv) return 'l2-' + rv.reason + (rv.field ? ':' + rv.field : '')
  let ver; try { ver = await d.verifyReceipt(JSON.parse(JSON.stringify(receipt))) } catch (e) { ver = null }
  if (!ver || ver.ok !== true || typeof ver.verifier !== 'string' || !ver.verifier) return 'l2-receipt-unverified'
  const after = (o.now || Date.now)() // 느린 독립 검증 뒤에 시계를 다시 읽는다
  if (!Number.isFinite(after) || !(after < Date.parse(receipt.valid_until))) return 'l2-receipt-expired'
  return null
}

// ---- 기동 직전 가드(tick 잠금 안, 느린 검증 뒤, 시계 재측정 직전에 live-runner 가 부른다) ----
// 지금 이 순간의 계획(외부 pin 해시·파일 동결)·선행 작업 증거 해시·거부권/영수증·마감을 처음부터 다시 본다. 어느 하나라도 어긋나면 { ok:false } → 발송 0.
// 느린 영수증 검증 뒤에는 같은 점검을 한 번 더 하고 선행 증거 해시가 앞 점검과 같은지 대조한다.
// reuse: 둘째 작업이 첫 작업의 검증 결과를 재사용할 때 tick 에 넘긴 정확한 근거 해시. 가드는 지금 다시 읽은 선행 증거 해시가 그것과 같을 때만 통과시킨다.
function makeGuard(o, i, frozen, t0, dl, reuse) {
  const nowFn = o.now || Date.now
  const room = (o.startTimeoutMs || L.LIMITS.START_TIMEOUT_MS) + (o.runTimeoutMs || L.LIMITS.RUN_TIMEOUT_MS)
  const look = (ownId) => {
    const now = nowFn()
    if (!Number.isFinite(now) || now >= t0 + dl) return { reason: 'batch-deadline' }
    const g = gate(o, now, frozen, ownId); if (g.err) return { reason: g.err }
    if (!(now + room < Date.parse(g.plan.valid_until))) return { reason: 'plan-near-deadline' } // 계획 만료 직전 기동 금지(기동+실행 한도 포함)
    const job = g.plan.jobs[i]
    if (i === 0) return { g, job, v: null }
    const prev = g.plan.jobs[i - 1]
    if (stateOf(g.p, prev.request_id) !== 'closed') return { reason: 'predecessor-not-closed' }
    const v = validateDone(g, prev, now); if (!v.ok) return { reason: 'prior-' + v.reason }
    return { g, job, v, now }
  }
  return async (info) => {
    try {
      const own = info && typeof info.request_id === 'string' ? info.request_id : null
      const a = look(own); if (a.reason) return { ok: false, reason: a.reason }
      if (own !== a.job.request_id) return { ok: false, reason: 'guard-request-mismatch' }
      if (i === 0) return reuse ? { ok: false, reason: 'reuse-not-allowed-first' } : { ok: true } // 첫 작업은 언제나 새로 검증
      if (reuse && (a.v.request_id !== reuse.request_id || a.v.result_sha !== reuse.result_sha || a.v.outcome_sha !== reuse.outcome_sha)) return { ok: false, reason: 'reuse-evidence-mismatch' }
      const sg = await secondGate(a.g, a.v, a.job, o, nowFn()); if (sg) return { ok: false, reason: sg }
      const b = look(own); if (b.reason) return { ok: false, reason: b.reason }
      if (b.v.result_sha !== a.v.result_sha || b.v.outcome_sha !== a.v.outcome_sha || b.g.plan_file_sha !== a.g.plan_file_sha) return { ok: false, reason: 'evidence-changed-during-guard' }
      return { ok: true }
    } catch (e) { return { ok: false, reason: 'guard-error' } }
  }
}

const selectionOf = (g, job) => ({ commit: g.pin.exec_commit, kind: g.plan.kind, manifest_sha: g.pin.manifest_sha, owner_evidence_sha: g.pin.owner_evidence_sha, raw_sha: job.raw_sha, request_id: job.request_id, request_sha: job.request_sha, spec_sha: L.specSha(g.plan.kind), warren_approval_sha: g.pin.warren_approval_sha })

// ---- 진입점 ----
// o: live-runner.tick 옵션과 같은 것(base·warrenDir·now·claudeBin·ownerPaths …) + { enabled:true(필수), deps?:{readReceipt,verifyReceipt,isVetoed}, deadlineMs?, scope?(시험 전용) }
// 반환: { status: 'completed'|'already-complete'|'held'|'stopped'|'disabled', reason, completed:[{seq,…증거 해시}], dispatched, stage, activated:false }
async function runApprovedBatch(o) {
  o = o || {}
  const nowFn = o.now || Date.now
  const completed = []; let dispatched = 0
  const out = (status, reason, extra) => ({ status, reason, completed, dispatched, max_jobs: MAX_JOBS, activated: false, ...(extra || {}) })
  if (o.enabled !== true) return out('disabled', 'not-enabled') // 기본값 = 정지
  if (typeof o.expectedPlanSha !== 'string' || !HEX64.test(o.expectedPlanSha)) return out('stopped', 'plan-pin-missing') // 외부에서 확인한 정확한 계획 해시 없이는 시작하지 않는다(기본값·폴백 없음)
  let frozen = null // 첫 단계에서 본 계획 파일 원문 해시: 이후 모든 단계·가드가 같은 파일이어야 한다
  const dl = o.deadlineMs == null ? LIMITS.DEADLINE_MS : o.deadlineMs
  if (!Number.isInteger(dl) || dl < 1 || dl > LIMITS.MAX_DEADLINE_MS) return out('stopped', 'deadline-invalid')
  const t0 = nowFn(); if (!Number.isFinite(t0)) return out('stopped', 'clock-invalid')
  for (let i = 0; i < MAX_JOBS; i++) { // 상한 2: 이 반복 밖으로 tick 을 부르는 길이 없다
    const now = nowFn()
    if (!Number.isFinite(now) || now >= t0 + dl) return out('held', 'batch-deadline', { stage: i + 1 })
    const g = gate(o, now, frozen); if (g.err) return out('held', g.err, { stage: i + 1 })
    if (!frozen) frozen = g.plan_file_sha
    const job = g.plan.jobs[i]
    const st = stateOf(g.p, job.request_id)
    if (st === 'unknown') return out('held', 'state-unknown', { stage: i + 1 })
    if (st === 'claimed') return out('held', 'in-flight-or-interrupted', { stage: i + 1, request_id: job.request_id }) // 재발송 없음
    if (st === 'closed') {
      const v = validateDone(g, job, now); if (!v.ok) return out('stopped', 'closed-' + v.reason, { stage: i + 1, request_id: job.request_id })
      completed.push({ seq: job.seq, request_id: v.request_id, verdict: v.verdict, exec_session_id: v.exec_session_id, result_sha: v.result_sha, outcome_sha: v.outcome_sha })
      if (i === MAX_JOBS - 1) return out(dispatched === 0 ? 'already-complete' : 'completed', 'all-jobs-closed')
      continue
    }
    // fresh: 둘째 요청이면 호출 직전에 선행 작업을 다시 읽어 증명한다(앞 단계 결과를 캐시로 믿지 않는다)
    let reuse = null
    if (i > 0) {
      const prev = g.plan.jobs[i - 1]
      if (stateOf(g.p, prev.request_id) !== 'closed') return out('stopped', 'predecessor-not-closed', { stage: i + 1 })
      const v = validateDone(g, prev, now); if (!v.ok) return out('stopped', 'prior-' + v.reason, { stage: i + 1, request_id: prev.request_id })
      const sg = await secondGate(g, v, job, o, now); if (sg) return out('held', sg, { stage: i + 1, request_id: job.request_id })
      // 고정 검증 재사용(offline 무변경 정책 전용): 첫 작업을 "이번 실행에서" 보내 새로 검증·PASS 로 끝냈고, 그 완료 기록 해시가 지금 독립 재검증한 해시와 같을 때만.
      // tick 은 이 해시를 근거로 믿지 않고 파일을 직접 다시 읽어 확인한다(같은 pin·같은 목록·새 검증·최근). 이전 실행에서 끝난 첫 작업(재개)·require-l2 는 언제나 새로 검증.
      const first = completed.length === 1 ? completed[0] : null
      if (g.plan.predecessor_policy === POLICY_OFFLINE && dispatched === 1 && first && first.request_id === v.request_id && first.result_sha === v.result_sha && first.outcome_sha === v.outcome_sha) {
        reuse = { outcome_sha: v.outcome_sha, request_id: v.request_id, result_sha: v.result_sha }
      }
    }
    const r = await L.tick({ ...o, only: selectionOf(g, job), preLaunchGuard: makeGuard(o, i, frozen, t0, dl, reuse), reuseChecks: reuse }) // 가드·재사용 근거는 호출자 입력으로 덮어쓸 수 없다(항상 이 값)
    if (r.status !== 'done' || r.request_id !== job.request_id) return out(r.status === 'halted' ? 'stopped' : 'held', 'tick-' + r.status + (r.reason ? ':' + String(r.reason).slice(0, 48) : ''), { stage: i + 1, request_id: job.request_id })
    dispatched++
    const g2 = gate(o, nowFn(), frozen); if (g2.err) return out('stopped', 'after-run-' + g2.err, { stage: i + 1, request_id: job.request_id })
    const v = validateDone(g2, job, nowFn()); if (!v.ok) return out('stopped', 'completion-unverified:' + v.reason, { stage: i + 1, request_id: job.request_id })
    if (r.verdict !== 'PASS') return out('stopped', 'verdict-not-pass', { stage: i + 1, request_id: job.request_id })
    completed.push({ seq: job.seq, request_id: v.request_id, verdict: v.verdict, exec_session_id: v.exec_session_id, result_sha: v.result_sha, outcome_sha: v.outcome_sha })
    if (i === MAX_JOBS - 1) return out('completed', 'all-jobs-done')
  }
  return out('stopped', 'loop-exit') // 도달 불가(방어)
}

// 읽기 전용 점검(어떤 tick 도 부르지 않는다): 설치·워렌 L2 전에 계획·사슬·작업 상태를 본다.
function check(o) {
  o = o || {}
  const g = gate(o, (o.now || Date.now)(), null)
  if (g.err) return { status: 'held', reason: g.err }
  return { status: 'ok', plan_sha: g.plan.plan_sha, policy: g.plan.predecessor_policy, jobs: g.plan.jobs.map((j) => ({ seq: j.seq, request_id: j.request_id, state: stateOf(g.p, j.request_id) })), valid_until: g.plan.valid_until }
}

module.exports = { runApprovedBatch, check, gate, readPlan, validateDone, secondGate, makeGuard, selectionOf, planSha, planFile, ENABLE_ENV, SCHEMA, PROD, KIND, MAX_JOBS, LIMITS, REQUIRED_PINNED, PLAN_FIELDS, JOB_FIELDS }

// ---- CLI ----  run: MAIA_STANDING_BATCH_ENABLE=1 일 때만 / check: 읽기 전용. 종료 코드: 0 completed·already-complete·ok·held / 2 꺼짐·사용법 / 4 stopped
if (require.main === module) {
  (async () => {
    let res
    try {
      const cmd = process.argv[2]; const pinArg = process.argv[3]
      // 정확한 계획 해시(64자리 소문자 hex)를 명령줄 인자로 반드시 받는다(환경변수·기본값·파일 자동 읽기 폴백 없음). 인자 개수가 다르면 사용법 오류.
      const pinOk = process.argv.length === 4 && typeof pinArg === 'string' && HEX64.test(pinArg)
      if (cmd === 'check') res = pinOk ? check({ expectedPlanSha: pinArg }) : { status: 'usage', reason: 'plan-sha-argument' }
      else if (cmd === 'run') res = process.env[ENABLE_ENV] !== '1' ? { status: 'disabled', reason: ENABLE_ENV + '!=1' } : pinOk ? await runApprovedBatch({ enabled: true, expectedPlanSha: pinArg }) : { status: 'usage', reason: 'plan-sha-argument' }
      else res = { status: 'usage', reason: 'command' }
    } catch (e) { res = { status: 'stopped', reason: 'error-' + String(e.message).slice(0, 40) } }
    console.log(JSON.stringify(res))
    process.exitCode = ['completed', 'already-complete', 'ok', 'held'].includes(res.status) ? 0 : ['disabled', 'usage'].includes(res.status) ? 2 : 4
  })()
}
