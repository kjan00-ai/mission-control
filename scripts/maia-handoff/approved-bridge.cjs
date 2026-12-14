// MC-APPROVED-BRIDGE-1638 — 오프라인 정책 어댑터(정책 판정만, 실행·상태·네트워크 없음).
// 흐름: 선행 작업 완료 → 독립 Warren L2 PASS 영수증 → 고정(pin)된 승인 체인의 "미리 선택된 단 하나의 후속 작업" → 같은 작업·세션의 진짜 첫 모델 출력.
// 모든 외부 접점은 주입(deps)이다. 이 파일은 CLI 가 없고, 프로세스를 띄우지 않고, 파일·네트워크·환경변수·셸·GitHub·배포를 건드리지 않는다.
// 재사용(순수 API 만): handoff-bus 의 RE·utcNow, autopilot 의 CATALOG·specSha·judgeOutput.
//   autopilot 의 launch·run·chain·bind·execute(시험 전용 훅 포함)는 호출하지 않는다 — 실제 기동은 주입된 launcher 의 몫이다.
// 실패는 전부 닫힘: 불명·누락·오래됨·불일치·FAIL·검증 불가 → 시작 0.
// MC-BRIDGE-POLICY-1648 — "관측된 터미널 완료"와 "다음 작업을 보낼지에 대한 정책"을 분리한다.
//   (A) 관측: 완료 입력이 정확한 task/session/commit/evidence 로 독립 검증된 사실인가. 정책은 보지 않는다.
//   (B) 정책: 고정 승인 체인의 선행 작업별 L2 정책이 다음 발진을 허용하는가.
//       - 기본값·누락·알 수 없는 값 = 'require-l2'(워렌 L2 PASS 영수증 필수). 없으면 launch 없이 'completed-awaiting-review'.
//       - L2 생략은 체인 링크에 'offline-low-risk-no-change' 가 명시(체인 sha 로 고정)된 선행 작업에서만 가능하고,
//         그때도 독립 완료 검증서(verifyCompletion) + 거부권 부재(isVetoed===false) + 산출물 확인 + 기존 영수증 부재가 모두 필요하다.
//       - 이미 존재하는 영수증(FAIL·불일치·만료·오래됨·변조)은 생략의 근거가 아니라 차단 사유다. 가짜 L2 PASS 는 만들지 않는다.
// 실제 완료 관측·깨우기(completion/wake) 어댑터는 아직 없다 — step() 을 부르는 운영 코드가 존재하지 않는다.
// 아직 구현되지 않은 운영 어댑터는 UNIMPLEMENTED_PRODUCTION_ADAPTERS 참조(이 파일은 계약만 정의한다).
'use strict'
const crypto = require('crypto')
const B = require('./handoff-bus.cjs')
const A = require('./autopilot.cjs')

const PROJECT = 'MC'
const CHAIN_SCHEMA = 'maia.approved-chain.v1'
const RECEIPT_SCHEMA = 'maia.l2-receipt.v1'
const CLAIM_SCHEMA = 'maia.approved-bridge.claim.v1'
const MAX_LINKS = 5
const FUTURE_TOL_MS = 60 * 1000
const RECEIPT_WINDOW_MS = 15 * 60 * 1000 // 영수증 유효 구간 상한
const COMPLETION_TTL_MS = 30 * 60 * 1000 // 완료 후 이 시간이 지나면 연결하지 않는다
const MAX_EVENTS = 200 // 첫 출력 판정에 쓰는 이벤트 상한(타이머 없이 무한 스트림 차단)
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

const L2_REQUIRE = 'require-l2' // 기본 정책
const L2_OFFLINE = 'offline-low-risk-no-change' // 명시된 선행 작업에서만 L2 생략 가능
const POLICY_KEY = 'pred_l2_policy'

const UNIMPLEMENTED_PRODUCTION_ADAPTERS = Object.freeze([
  'completion/wake adapter (실제 터미널 완료 관측 → step() 호출·깨우기; 현재 step() 을 부르는 운영 코드 없음)',
  'completion-source (검증된 완료 입력)', 'readReceipt (워렌 L2 영수증 읽기)', 'verifyReceipt (영수증 독립 검증)', 'verifyCommit (실제 git 커밋 확인)',
  'verifyCompletion (OFFLINE 정책 전용 독립 완료·산출물 검증)', 'isVetoed (거부권 원천)',
  'ownerGate (live-guard.ownerGate 연결)', 'store (내구성 claim 저장소)', 'launcher (실제 Claude 기동 + 스트림)', 'activation (타이머·승인 사슬·pin manifest 등재)',
])

// ---- 결정적 해시 ----
const canon = (v) => (Array.isArray(v) ? '[' + v.map(canon).join(',') + ']'
  : v && typeof v === 'object' ? '{' + Object.keys(v).sort().map((k) => JSON.stringify(k) + ':' + canon(v[k])).join(',') + '}'
    : String(JSON.stringify(v)))
const sha = (v) => crypto.createHash('sha256').update(typeof v === 'string' ? v : canon(v)).digest('hex')
const F = (list) => list.slice().sort().join()
const keysOf = (o) => Object.keys(o).sort().join()
const isObj = (o) => !!o && typeof o === 'object' && !Array.isArray(o)
const okTask = (s) => typeof s === 'string' && B.RE.task.test(s)
const ts = (s) => { if (typeof s !== 'string' || !B.RE.at.test(s)) return null; const ms = Date.parse(s); return !isNaN(ms) && B.utcNow(ms) === s ? ms : null }
const fill = (t, task) => t.split('{TASK}').join(task)
const deepFreeze = (o) => { if (o && typeof o === 'object' && !Object.isFrozen(o)) { Object.freeze(o); for (const k of Object.keys(o)) deepFreeze(o[k]) } return o }

// ---- 1) 고정 승인 체인 ----
const CHAIN_KEYS = F(['chain_id', 'links', 'project', 'schema'])
const LINK_KEYS = F(['pred_task_id', 'succ_session_id', 'succ_spec_id', 'succ_spec_sha', 'succ_task_id'])
const LINK_KEYS_POLICY = F(['pred_task_id', 'succ_session_id', 'succ_spec_id', 'succ_spec_sha', 'succ_task_id', POLICY_KEY]) // 정책 필드는 선택(없으면 require-l2)
const policyOf = (l) => (l && l[POLICY_KEY] === L2_OFFLINE ? L2_OFFLINE : L2_REQUIRE) // 누락·불명 = 필수
function validateChain(c) {
  if (!isObj(c) || keysOf(c) !== CHAIN_KEYS) return 'chain-invalid'
  if (c.schema !== CHAIN_SCHEMA || c.project !== PROJECT) return 'chain-scope'
  if (!okTask(c.chain_id)) return 'chain-invalid'
  if (!Array.isArray(c.links) || c.links.length < 1 || c.links.length > MAX_LINKS) return 'chain-invalid'
  const preds = new Map(); const succs = new Set(); const sessions = new Set()
  for (const l of c.links) {
    if (!isObj(l)) return 'chain-invalid'
    const lk = keysOf(l); if (lk !== LINK_KEYS && lk !== LINK_KEYS_POLICY) return 'chain-invalid'
    if (lk === LINK_KEYS_POLICY && l[POLICY_KEY] !== L2_REQUIRE && l[POLICY_KEY] !== L2_OFFLINE) return 'chain-policy' // 알 수 없는 정책 값은 구성 단계에서 거부
    if (!okTask(l.pred_task_id) || !okTask(l.succ_task_id) || l.pred_task_id === l.succ_task_id) return 'chain-invalid'
    if (preds.has(l.pred_task_id)) return 'chain-ambiguous-successor' // 한 선행 작업에 후속은 정확히 하나
    if (succs.has(l.succ_task_id)) return 'chain-ambiguous-successor'
    if (typeof l.succ_session_id !== 'string' || !UUID_RE.test(l.succ_session_id) || sessions.has(l.succ_session_id)) return 'chain-invalid'
    const spec = typeof l.succ_spec_id === 'string' && Object.prototype.hasOwnProperty.call(A.CATALOG, l.succ_spec_id) ? A.CATALOG[l.succ_spec_id] : null
    if (!spec || spec.project !== PROJECT || l.succ_spec_sha !== A.specSha(l.succ_spec_id)) return 'chain-spec'
    preds.set(l.pred_task_id, l); succs.add(l.succ_task_id); sessions.add(l.succ_session_id)
  }
  const roots = c.links.filter((l) => !succs.has(l.pred_task_id))
  if (roots.length !== 1) return 'chain-not-linear'
  let cur = roots[0].pred_task_id; let n = 0
  while (preds.has(cur) && n <= c.links.length) { cur = preds.get(cur).succ_task_id; n++ }
  if (n !== c.links.length) return 'chain-not-linear'
  return null
}

// ---- 2) 완료 입력 · 영수증 ----
const COMPLETION_KEYS = F(['commit', 'completed_at', 'evidence_sha', 'project', 'session_id', 'task_id'])
const RECEIPT_KEYS = F(['author', 'chain_sha', 'commit', 'completion_sha', 'independent', 'issued_at', 'predecessor_task_id', 'project', 'receipt_sha', 'reviewer', 'schema', 'successor_task_id', 'valid_until', 'verdict'])
function validateCompletion(c) {
  if (!isObj(c) || keysOf(c) !== COMPLETION_KEYS) return 'completion-invalid'
  if (c.project !== PROJECT) return 'completion-scope'
  if (!okTask(c.task_id) || typeof c.session_id !== 'string' || !B.RE.session.test(c.session_id)) return 'completion-invalid'
  if (typeof c.commit !== 'string' || !B.RE.commit.test(c.commit) || typeof c.evidence_sha !== 'string' || !B.RE.sha.test(c.evidence_sha)) return 'completion-invalid'
  if (ts(c.completed_at) == null) return 'completion-invalid'
  return null
}
const completionSha = (c) => sha({ kind: 'maia.completion-digest.v1', completion: c })
function receiptSha(r) { const rest = { ...r }; delete rest.receipt_sha; return sha({ kind: 'maia.l2-receipt-digest.v1', receipt: rest }) }
// x: { completion, csha, link, chainSha, nowMs } → null(통과) 또는 { reason, field? }
function validateReceipt(r, x) {
  if (!isObj(r) || keysOf(r) !== RECEIPT_KEYS || r.schema !== RECEIPT_SCHEMA) return { reason: 'receipt-invalid' }
  if (typeof r.receipt_sha !== 'string' || !B.RE.sha.test(r.receipt_sha) || r.receipt_sha !== receiptSha(r)) return { reason: 'receipt-tampered' }
  if (r.verdict === 'FAIL') return { reason: 'l2-fail' }
  if (r.verdict !== 'PASS') return { reason: 'receipt-invalid' }
  if (r.reviewer !== 'warren' || r.independent !== true || typeof r.author !== 'string' || !r.author || r.author === r.reviewer) return { reason: 'receipt-not-independent' }
  if (r.project !== PROJECT) return { reason: 'receipt-mismatch', field: 'project' }
  const bind = [['predecessor_task_id', x.completion.task_id], ['commit', x.completion.commit], ['completion_sha', x.csha], ['chain_sha', x.chainSha], ['successor_task_id', x.link.succ_task_id]]
  for (const [field, want] of bind) if (r[field] !== want) return { reason: 'receipt-mismatch', field }
  const w = windowReason(r, x.completion, x.nowMs); if (w) return { reason: 'receipt-' + w }
  return null
}
// 영수증·검증서 공통 유효 구간: invalid | stale(완료보다 먼저 발급 = 이 완료의 것이 아님) | future | expired
function windowReason(r, completion, nowMs) {
  const ia = ts(r.issued_at); const va = ts(r.valid_until)
  if (ia == null || va == null || va <= ia || va - ia > RECEIPT_WINDOW_MS) return 'invalid'
  if (ia < ts(completion.completed_at)) return 'stale'
  if (ia > nowMs + FUTURE_TOL_MS) return 'future'
  if (nowMs >= va) return 'expired'
  return null
}

// OFFLINE 정책(L2 생략) 전용 독립 완료 검증서. 영수증과 같은 엄격함: 정확한 키 집합·정확한 결속·유효 구간.
const ATT_KEYS = F(['artifacts_ok', 'chain_sha', 'commit', 'completion_sha', 'evidence_sha', 'independent', 'issued_at', 'mode', 'no_change', 'project', 'risk', 'session_id', 'successor_task_id', 'task_id', 'valid_until', 'verdict', 'verifier'])
function validateAttestation(a, x) {
  if (!isObj(a) || keysOf(a) !== ATT_KEYS) return { reason: 'attestation-invalid' }
  if (a.verdict === 'FAIL') return { reason: 'attestation-fail' }
  if (a.verdict !== 'PASS') return { reason: 'attestation-invalid' }
  if (a.independent !== true || typeof a.verifier !== 'string' || !a.verifier) return { reason: 'attestation-not-independent' }
  if (a.mode !== L2_OFFLINE || a.risk !== 'low' || a.no_change !== true) return { reason: 'attestation-policy' }
  if (a.artifacts_ok !== true) return { reason: 'attestation-artifacts' }
  const c = x.completion
  const bind = [['project', PROJECT], ['task_id', c.task_id], ['session_id', c.session_id], ['commit', c.commit], ['evidence_sha', c.evidence_sha], ['completion_sha', x.csha], ['chain_sha', x.chainSha], ['successor_task_id', x.link.succ_task_id]]
  for (const [field, want] of bind) if (a[field] !== want) return { reason: 'attestation-mismatch', field }
  const w = windowReason(a, c, x.nowMs); if (w) return { reason: 'attestation-' + w }
  return null
}

// ---- 3) 진짜 첫 출력 계약(프로세스 init 과 구분) ----
// init(system/init)은 바인딩일 뿐 착수가 아니다. 착수 = 같은 세션의 첫 assistant 텍스트가 고정 ACK 와 정확히 같을 때만.
// 이 작업 ID 를 언급만 하는 문장·다른 ACK·다른 세션 이벤트·init 전 출력·출력 없는 종료는 전부 미착수(false start 0).
const textOf = (m) => (m && Array.isArray(m.content) ? m.content.filter((x) => x && x.type === 'text' && typeof x.text === 'string').map((x) => x.text).join('') : '')
async function observeStart(events, o) {
  const fail = (reason) => ({ ok: false, reason })
  let init = null; let n = 0
  if (events == null || (typeof events[Symbol.asyncIterator] !== 'function' && typeof events[Symbol.iterator] !== 'function')) return fail('start-missing')
  for await (const j of events) {
    if (++n > MAX_EVENTS) return fail('start-no-output')
    if (!isObj(j)) continue
    if (!init && j.session_id != null && j.session_id !== o.sessionId) return fail('start-session-mismatch')
    if (j.type === 'system' && j.subtype === 'init' && !init) {
      if (j.session_id !== o.sessionId) return fail('start-session-mismatch')
      if (!Array.isArray(j.tools) || j.tools.length !== o.toolsCount) return fail('start-tools-mismatch')
      init = { session_id: j.session_id }
      continue
    }
    if (init && j.session_id != null && j.session_id !== o.sessionId) return fail('start-foreign-session')
    if (j.type === 'assistant') {
      if (!init) return fail('start-output-before-init')
      if (j.session_id !== o.sessionId) return fail('start-session-mismatch') // 세션 ID 를 명시한 출력만 인정
      const kind = A.judgeOutput(textOf(j.message), o.taskId, o.ack)
      if (kind === null) continue // 텍스트 없는 출력(생각·도구 등)은 아직 착수가 아니다
      if (kind !== 'ack-exact') return fail('start-output-mismatch') // 작업 ID 언급만으로는 착수가 아니다(더 엄격)
      return { ok: true, kind, session_id: j.session_id }
    }
    if (j.type === 'result') return fail(init ? 'start-no-output' : 'start-missing')
  }
  return fail(init ? 'start-no-output' : 'start-missing')
}

// ---- 4) 브리지 ----
// deps: {
//   chain, chainSha            — 고정 승인 체인과 그 sha256(별도 승인 기록에서 온 값)
//   now()                      — 현재 ms (Date 직접 호출 없음)
//   ownerGate()                — { ok:true } 일 때만 진행. 불명·예외 = 정지
//   readReceipt({project, predecessor_task_id, completion_sha}) — 영수증 객체 또는 null
//   verifyReceipt(receipt)     — { ok:true, verifier } 일 때만 독립 검증 통과
//   verifyCommit(commit)       — true 일 때만 통과
//   verifyCompletion(completion, ctx) — (선택) 체인에 'offline-low-risk-no-change' 링크가 하나라도 있으면 필수. OFFLINE 검증서(ATT_KEYS) 객체. 그 외 값·예외 = 생략 불가
//   isVetoed({project, predecessor_task_id, successor_task_id, completion_sha}) — (선택) 같은 조건에서 필수. 정확히 false 일 때만 통과(true·예외·불명 = 정지)
//   store: { claim(key, rec)→bool(독점 생성), read(key)→rec|undefined, put(key, rec)→bool(독점 쓰기) } — 내구성 저장소
//   launcher: { start({project,task_id,session_id,spec_id,spec_sha}) → { events, abort? } } — 프롬프트·명령 없음, ID 만
// }
function createBridge(deps) {
  const d = deps || {}
  for (const k of ['now', 'ownerGate', 'readReceipt', 'verifyReceipt', 'verifyCommit']) if (typeof d[k] !== 'function') throw new Error('bridge-config:dep-' + k)
  const st = d.store; const la = d.launcher
  if (!st || typeof st.claim !== 'function' || typeof st.read !== 'function' || typeof st.put !== 'function') throw new Error('bridge-config:store')
  if (!la || typeof la.start !== 'function') throw new Error('bridge-config:launcher')
  const bad = validateChain(d.chain); if (bad) throw new Error('bridge-config:' + bad)
  if (typeof d.chainSha !== 'string' || !B.RE.sha.test(d.chainSha) || sha(d.chain) !== d.chainSha) throw new Error('bridge-config:chain-sha-mismatch')
  const chain = deepFreeze(JSON.parse(JSON.stringify(d.chain))) // 이후 원본이 바뀌어도 영향 없음
  const chainSha = d.chainSha
  // L2 생략 링크가 있으면 독립 검증·거부권 원천이 반드시 주입되어야 한다(없으면 구성 단계에서 실패 = 닫힘).
  if (chain.links.some((l) => policyOf(l) === L2_OFFLINE)) {
    if (typeof d.verifyCompletion !== 'function') throw new Error('bridge-config:dep-verifyCompletion')
    if (typeof d.isVetoed !== 'function') throw new Error('bridge-config:dep-isVetoed')
  }
  const byPred = new Map(chain.links.map((l) => [l.pred_task_id, l]))
  const sessionOf = new Map(chain.links.map((l) => [l.succ_task_id, l.succ_session_id]))
  const known = new Set(); for (const l of chain.links) { known.add(l.pred_task_id); known.add(l.succ_task_id) }

  const ownerBlock = async () => { try { const g = await d.ownerGate(); return g && g.ok === true ? null : (g && typeof g.reason === 'string' ? g.reason.slice(0, 64) : 'owner-unknown') } catch (e) { return 'owner-unmeasurable' } }
  const putResult = async (key, rec) => { try { return (await st.put(key + '.result', rec)) === true } catch (e) { return false } }

  const hold = (reason, extra) => ({ status: 'held', reason, ...(extra || {}) })

  // (A) 관측 — 완료가 정확한 task/session/commit 의 신선한 사실인가. 다음으로 보낼지는 여기서 판단하지 않는다.
  async function observeCompletion(c) {
    const cv = validateCompletion(c); if (cv) return { res: hold(cv) }
    if (!known.has(c.task_id)) return { res: hold('completion-not-in-chain') }
    if (sessionOf.has(c.task_id) && sessionOf.get(c.task_id) !== c.session_id) return { res: hold('completion-session-mismatch') }
    const link = byPred.get(c.task_id)
    if (!link) return { res: { status: 'idle', reason: 'chain-end' } } // 체인 끝: 기본 다음 작업으로 넘어가지 않는다
    let nowMs; try { nowMs = d.now() } catch (e) { nowMs = NaN }
    if (!Number.isFinite(nowMs)) return { res: hold('clock-invalid') }
    const ca = ts(c.completed_at)
    if (ca > nowMs + FUTURE_TOL_MS) return { res: hold('completion-future') }
    if (nowMs - ca > COMPLETION_TTL_MS) return { res: hold('completion-stale') }
    let commitOk = false; try { commitOk = (await d.verifyCommit(c.commit)) === true } catch (e) { commitOk = false }
    if (!commitOk) return { res: hold('commit-unverified') }
    return { obs: { c, link, nowMs, csha: completionSha(c) } }
  }

  // (B) 정책 — 관측된 완료를 근거로 다음 작업을 보내도 되는가. 기본 = L2 필수. 생략은 체인에 명시된 선행 작업만.
  // 반환: { go: { l2, receipt_sha, verifier, attestation_sha } } 또는 정지 결과(held / completed-awaiting-review).
  async function decideDispatch(o) {
    const { c, link, nowMs, csha } = o
    const policy = policyOf(link)
    if (typeof d.isVetoed === 'function') { // 거부권은 두 정책 모두에서 모든 발진·생략을 막는다
      let v; try { v = await d.isVetoed({ project: PROJECT, predecessor_task_id: c.task_id, successor_task_id: link.succ_task_id, completion_sha: csha }) } catch (e) { v = undefined }
      if (v === true) return hold('vetoed')
      if (v !== false) return hold('veto-unknown')
    }
    let receipt
    try { receipt = await d.readReceipt({ project: PROJECT, predecessor_task_id: c.task_id, completion_sha: csha }) } catch (e) { return hold('receipt-unreadable') } // 읽지 못하면 FAIL 부재를 증명할 수 없다
    if (receipt == null) {
      if (policy !== L2_OFFLINE) { // L2 필수인데 없다 = 완료는 관측됐으나 검토 대기. launch 없음.
        return { status: 'completed-awaiting-review', reason: 'receipt-missing', completion_observed: true, launched: false, l2_policy: policy, predecessor_task_id: c.task_id, successor_task_id: link.succ_task_id, completion_sha: csha }
      }
      // 명시된 OFFLINE 저위험·무변경 정책: 영수증이 아예 없고, 독립 검증서가 정확히 이 완료에 결속될 때만 생략. 영수증은 만들지 않는다.
      let att = null; try { att = JSON.parse(JSON.stringify(await d.verifyCompletion(JSON.parse(JSON.stringify(c)), { project: PROJECT, predecessor_task_id: c.task_id, successor_task_id: link.succ_task_id, completion_sha: csha, chain_sha: chainSha }))) } catch (e) { att = null }
      if (!isObj(att)) return hold('completion-unverified')
      let ar; try { ar = validateAttestation(att, { completion: c, csha, link, chainSha, nowMs }) } catch (e) { ar = { reason: 'attestation-invalid' } }
      if (ar) return hold(ar.reason, ar.field ? { field: ar.field } : {})
      return { go: { l2: 'skipped-offline-policy', l2_policy: policy, receipt_sha: null, verifier: att.verifier, attestation_sha: sha(att) } }
    }
    // 영수증이 존재하면 정책과 무관하게 그것이 기준이다: FAIL·불일치·만료·오래됨·변조는 생략 근거가 아니라 차단 사유.
    let vr; try { vr = validateReceipt(receipt, { completion: c, csha, link, chainSha, nowMs }) } catch (e) { vr = { reason: 'receipt-invalid' } }
    if (vr) return hold(vr.reason, vr.field ? { field: vr.field } : {})
    let ver = null; try { ver = await d.verifyReceipt(JSON.parse(JSON.stringify(receipt))) } catch (e) { ver = null }
    if (!ver || ver.ok !== true || typeof ver.verifier !== 'string' || !ver.verifier) return hold('receipt-unverified')
    return { go: { l2: 'receipt-pass', l2_policy: policy, receipt_sha: receipt.receipt_sha, verifier: ver.verifier, attestation_sha: null } }
  }

  async function step(input) {
    const ob = await observeCompletion(input); if (ob.res) return ob.res
    const { c, link, nowMs, csha } = ob.obs
    const pd = await decideDispatch(ob.obs); if (!pd.go) return pd
    const ev = pd.go

    // 대표님 직접 활동 중이면 정지(claim 소모 없음 — 대표님 세션이 닫히면 다음 틱에서 같은 완료를 다시 판정한다)
    const o1 = await ownerBlock(); if (o1) return hold('owner-active', { owner_reason: o1 })

    // 내구성 claim: 같은 완료는 한 번만, 같은 후속은 한 번만. 재시작·재생은 항상 이 지점에서 막힌다.
    const linkKey = 'link-' + sha({ k: 'link', chain_sha: chainSha, pred: c.task_id, completion_sha: csha, succ: link.succ_task_id }).slice(0, 40)
    const succKey = 'succ-' + sha({ k: 'succ', chain_sha: chainSha, succ: link.succ_task_id }).slice(0, 40)
    const claimRec = { schema: CLAIM_SCHEMA, project: PROJECT, chain_id: chain.chain_id, chain_sha: chainSha, predecessor_task_id: c.task_id, completion_sha: csha, commit: c.commit,
      successor_task_id: link.succ_task_id, successor_session_id: link.succ_session_id, spec_sha: link.succ_spec_sha, l2_policy: ev.l2_policy, l2: ev.l2, receipt_sha: ev.receipt_sha, attestation_sha: ev.attestation_sha, verifier: ev.verifier.slice(0, 64), claimed_at: B.utcNow(nowMs) }
    let mine; try { mine = await st.claim(linkKey, claimRec) } catch (e) { return hold('claim-error') }
    if (mine !== true) {
      let prev; try { prev = await st.read(linkKey + '.result') } catch (e) { prev = undefined }
      return { status: 'already-claimed', outcome: prev && typeof prev.outcome === 'string' ? prev.outcome : 'unconfirmed', claim_key: linkKey, recovery: 'do-not-resend' }
    }
    let sOk; try { sOk = await st.claim(succKey, { link_key: linkKey, at: B.utcNow(nowMs) }) } catch (e) { sOk = null }
    if (sOk !== true) {
      const reason = sOk === false ? 'successor-already-claimed' : 'claim-error'
      await putResult(linkKey, { outcome: 'blocked', reason, at: B.utcNow(nowMs) })
      return hold(reason, { claim_key: linkKey })
    }
    // 시작 직전 재확인: 이 사이에 대표님이 직접 시작했으면 시작하지 않는다(claim 은 남겨 재생 금지)
    const o2 = await ownerBlock()
    if (o2) { await putResult(linkKey, { outcome: 'stopped-before-start', reason: 'owner-active', owner_reason: o2, at: B.utcNow(nowMs) }); return { status: 'stopped', reason: 'owner-active', owner_reason: o2, claim_key: linkKey } }

    const spec = A.CATALOG[link.succ_spec_id]
    const ack = fill(spec.ack, link.succ_task_id)
    const toolsCount = spec.tools === '' ? 0 : spec.tools.split(',').length
    let h = null; let obs
    try {
      h = await la.start({ project: PROJECT, task_id: link.succ_task_id, session_id: link.succ_session_id, spec_id: link.succ_spec_id, spec_sha: link.succ_spec_sha })
      obs = await observeStart(h && h.events, { sessionId: link.succ_session_id, taskId: link.succ_task_id, ack, toolsCount })
    } catch (e) { obs = { ok: false, reason: 'launch-error' } }
    if (!obs.ok) {
      try { if (h && typeof h.abort === 'function') h.abort() } catch (e) { /* 중단 실패는 무시: 결과 기록이 우선 */ }
      await putResult(linkKey, { outcome: 'failed', reason: obs.reason, at: B.utcNow(nowMs) })
      return { status: 'start-failed', reason: obs.reason, claim_key: linkKey, recovery: 'do-not-resend' }
    }
    const recorded = await putResult(linkKey, { outcome: 'started', output_kind: obs.kind, session_id: obs.session_id, at: B.utcNow(nowMs) })
    return { status: 'started', task_id: link.succ_task_id, session_id: link.succ_session_id, predecessor_task_id: c.task_id, output_kind: obs.kind, l2: ev.l2, l2_policy: ev.l2_policy, claim_key: linkKey, result_recorded: recorded }
  }
  return { step }
}

module.exports = { createBridge, observeStart, validateChain, validateCompletion, validateReceipt, validateAttestation, completionSha, receiptSha, sha, canon, policyOf, PROJECT, CHAIN_SCHEMA, RECEIPT_SCHEMA, L2_REQUIRE, L2_OFFLINE, UNIMPLEMENTED_PRODUCTION_ADAPTERS }
