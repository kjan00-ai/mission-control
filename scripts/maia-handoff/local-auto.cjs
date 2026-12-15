'use strict'
// MC-LOCAL-AUTO-1622 — MC 로컬 자동 배정(후보). 승인된 선행 작업의 실제 완료 → 같은 가시 MC_DESKTOP 에 다음 승인 작업 1회 배정 → 같은 작업의 실제 도구 착수 기록.
// GitHub·워렌 wake 를 배정 전제로 쓰지 않는다. 채널 서버(channel-delivery.serve)의 tick 대신 이 localAutoTick 이 돈다(MC_QUEUE_LOCAL_AUTO=1 일 때만).
//
// 권한(무엇을 보낼지) = 서명된 연결(link) 하나뿐: 대표님 장전 키(가시 승인과 같은 신뢰키, 다른 서명 도메인)로 서명한
//   "선행 작업 ID → 다음 가시 요청 ID·요청 해시 · 세션 ID · 기간". 트랜스크립트·프롬프트·완료 청구·handoff-bus 기록은 권한이 아니다.
// 증거(언제 보낼지) = 같은 세션 트랜스크립트의 선행 작업 실제 완료(wake-auto.endEvidence 재사용):
//   최종 end_turn 메시지 마지막 줄 `MAIA-TASK-END <선행 ID> <커밋40>` 정확히 1건 + 연결된 stop_hook_summary + 사용자 입력에 표지 없음 + 승인 뒤 완료 + 허용 저장소에 커밋 실재.
// 배정 = 기존 visibleTick(선택만 이 모듈로 교체) → visible-handoff.step(예약·선점·READY 앵커·대표님 우선·재발송 금지) → 발송 문구 = 기존 handoffText([워렌 배정] 줄 + MAIA-HANDOFF 표지).
// 착수 = 기존 starts/(같은 작업 ID 의 ACK) + 이 모듈의 tool-starts/(앵커 뒤 같은 표지가 연 턴의 첫 도구 호출 + 같은 호출 ID 의 성공 결과 정확히 1건).
// 안전 정지(사유를 visible/auto/stops/<요청ID>.json 에 배타 기록, 그 요청은 다시 고르지 않음):
//   중복(같은 선행 ID 연결 2개·완료 표지 2건) · 재시작(연결 세션 ≠ 현재 대상 세션, 발사 기록 뒤 계획 없이 끊김) · 사용자 직접 작업(완료 뒤 대표님 입력)
//   · 승인 없음/무효(연결·가시 승인·요청) · L2 필요(kind 정책이 offline 아님) · 타임아웃(완료 뒤 DISPATCH_WINDOW_MS 안에 배정 못 함). 발송 뒤 착수·완료 시간 초과는 기존 step(holds/·TIMEOUT).
// 하지 않는 것: 프로세스·Claude 기동(headless 포함)·네트워크·GitHub·워렌 깨우기·승인/요청/연결 생성·전역 설정·다른 프로젝트.
const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const L = require('./live-runner.cjs')
const H = require('./visible-handoff.cjs')
const C = require('./channel-delivery.cjs')
const W = require('./wake-auto.cjs')
const B = require('./handoff-bus.cjs')
const A = require('./autopilot.cjs')
const PX = require('../mc-channel-proof/adapter.cjs')
const RP = require('./route-profile.cjs').active // MC-LOCAL-AIV-MD-1755

const ENABLE_ENV = 'MC_QUEUE_LOCAL_AUTO'
const REPOS_ENV = 'MC_QUEUE_LOCAL_AUTO_REPOS' // 선행 커밋 허용 저장소(절대 경로, posix ':' · win32 ';' 구분). 활성 경로 작업 폴더는 언제나 포함.
const LINK_SCHEMA = 'maia.mc-local-link.v1'
const LINK_FIELDS = Object.freeze(['approved_at', 'expires_at', 'key_fpr', 'predecessor_task_id', 'project', 'route', 'schema', 'session_id', 'sig', 'successor_request_id', 'successor_request_sha'])
// MC-LOCAL-BATCH-1706: 연결 v2 = 선행 종류를 서명 안에 명시. 'turn-end'(v1 과 같은 MAIA-TASK-END 턴 표지) | 'channel-pass'(이전 채널 요청의 완료 원장 PASS + 재검증).
//   여러 건을 한 번에 등록(연결 R1←턴표지, R2←R1, R3←R2 …)하면 각 건의 실제 PASS 완료 뒤에만 다음 건이 재등록 없이 이어진다. 서명 도메인이 달라 v1 서명을 v2 로 바꿔 쓸 수 없다.
const LINK2_SCHEMA = 'maia.mc-local-link.v2'
const LINK2_FIELDS = Object.freeze([...LINK_FIELDS, 'predecessor_kind'].sort())
const PRED_KINDS = Object.freeze(['turn-end', 'channel-pass'])
const TOOL_START_SCHEMA = 'maia.mc-local-tool-start.v2' // v2(1640): 결과 연결(use_uuid·result_uuid·result_ok·result_at)
const LIMITS = Object.freeze({ DISPATCH_WINDOW_MS: 30 * 60 * 1000, MAX_LINKS: 50, MAX_LINK_BYTES: 2048 })
const HEX64 = /^[0-9a-f]{64}$/
const isObj = (x) => !!x && typeof x === 'object' && !Array.isArray(x)
const keysIs = (x, list) => isObj(x) && Object.keys(x).sort().join() === list.slice().sort().join()
const ts = (x) => (typeof x === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(x) ? Date.parse(x) : NaN)
const iso = (ms) => new Date(ms).toISOString()
const fieldsOf = (k) => (isObj(k) && k.schema === LINK2_SCHEMA ? LINK2_FIELDS : LINK_FIELDS)
const linkPayload = (k) => Buffer.from(JSON.stringify({ domain: k.schema === LINK2_SCHEMA ? 'maia.mc-local-link-sig.v2' : 'maia.mc-local-link-sig.v1', v: fieldsOf(k).filter((f) => f !== 'sig').map((f) => [f, k[f]]) }), 'utf8')
const linkSha = (k) => crypto.createHash('sha256').update(JSON.stringify({ domain: k.schema === LINK2_SCHEMA ? 'maia.mc-local-link-digest.v2' : 'maia.mc-local-link-digest.v1', v: fieldsOf(k).map((f) => [f, k[f]]) })).digest('hex')
const predKind = (k) => (k.schema === LINK2_SCHEMA ? k.predecessor_kind : 'turn-end')
const linksDir = (approvalDir) => path.join(approvalDir, 'links')
const apaths = (base) => { const a = path.join(C.vpaths(base).queue, '..', 'auto'); return { fired: path.join(a, 'fired'), stops: path.join(a, 'stops'), toolStarts: path.join(a, 'tool-starts') } }
const exists = (f) => L.probe(f) // true / false / null(판정 불가)

// 서명된 연결 1건: { link } | { reason }
function readLink(dir, name, trust, nowMs) {
  const r0 = C.readTrusted(path.join(dir, name), LIMITS.MAX_LINK_BYTES)
  if (r0.missing) return { reason: 'link-missing' }
  let k = null; if (!r0.err) try { k = JSON.parse(r0.raw) } catch (e) { k = null }
  const v2 = isObj(k) && k.schema === LINK2_SCHEMA
  if (!(v2 ? keysIs(k, LINK2_FIELDS) : keysIs(k, LINK_FIELDS) && k.schema === LINK_SCHEMA) || name !== k.successor_request_id + '.json') return { reason: 'link-invalid' }
  if (!L.REQ_RE.test(k.successor_request_id) || !HEX64.test(k.successor_request_sha) || !B.RE.task.test(k.predecessor_task_id)) return { reason: 'link-invalid' }
  if (v2 && (!PRED_KINDS.includes(k.predecessor_kind) || (k.predecessor_kind === 'channel-pass' && !L.REQ_RE.test(k.predecessor_task_id)))) return { reason: 'link-invalid' }
  if (k.predecessor_task_id === k.successor_request_id) return { reason: 'link-invalid' } // 자기 자신을 선행으로 = 무한 고리
  if (typeof k.sig !== 'string' || !/^[A-Za-z0-9+/]{86}==$/.test(k.sig)) return { reason: 'link-invalid' }
  if (!isObj(trust) || !trust.key || k.key_fpr !== trust.fpr) return { reason: 'link-key-untrusted' }
  let ok = false; try { ok = crypto.verify(null, linkPayload(k), trust.key, Buffer.from(k.sig, 'base64')) } catch (e) { ok = false }
  if (!ok) return { reason: 'link-sig-invalid' }
  if (k.project !== RP.project || k.route !== RP.route) return { reason: 'link-scope' }
  const ap = ts(k.approved_at); const ex = ts(k.expires_at)
  if (!Number.isFinite(ap) || !Number.isFinite(ex) || ex <= ap || ex - ap > C.LIMITS.MAX_APPROVAL_TTL_MS || ap > nowMs + C.LIMITS.APPROVAL_FUTURE_TOL_MS) return { reason: 'link-time' }
  if (nowMs >= ex) return { reason: 'link-expired' }
  return { link: k }
}

// 선행 작업 실제 완료(같은 세션 트랜스크립트): { ok, at, uuid, commit, evidence, idx } | { wait } | { stop }
function predecessorEnd(entries, link, sid, repos) {
  const pre = `MAIA-TASK-END ${link.predecessor_task_id} `
  const commits = new Set()
  for (const e of entries) {
    if (e.sessionId !== sid || e.isSidechain === true || e.type !== 'assistant' || !isObj(e.message)) continue
    const ls = (Array.isArray(e.message.content) ? e.message.content.filter((x) => x && x.type === 'text').map((x) => x.text).join('\n') : String(e.message.content || '')).split('\n').map((x) => x.trim()).filter(Boolean)
    const t = ls[ls.length - 1] || ''
    if (t.startsWith(pre) && B.RE.commit.test(t.slice(pre.length))) commits.add(t.slice(pre.length))
  }
  if (!commits.size) return { wait: 'predecessor-not-complete' }
  if (commits.size > 1) return { stop: 'predecessor-end-ambiguous' }
  const commit = [...commits][0]
  const ev = W.endEvidence(entries, { task_id: link.predecessor_task_id, session_id: sid, commit, claimed_at: link.approved_at, cwd: RP.cwd, winStopBridge: RP.win === true }, 'summary')
  if (ev.reject) return { stop: 'predecessor-' + ev.reject }
  if (ev.wait) return { wait: 'predecessor-' + ev.wait }
  if (!repos.some((r) => B.verifyCommit(r, commit))) return { stop: 'predecessor-commit-unknown' }
  return { ok: true, at: ev.at, uuid: ev.uuid, commit, evidence: ev.evidence, idx: entries.findIndex((e) => e.uuid === ev.uuid) }
}

// 이전 채널 요청의 실제 PASS 완료(MC-LOCAL-BATCH-1706): 신뢰된 완료 원장(visible/completions, channel-delivery 가 배타 기록) + passRevalidated(같은 앵커·기준으로 재계산해도 PASS).
//   완료 청구·연결·트랜스크립트 문구는 근거가 아니다. 선행이 정지·보류·FAIL 이면 사슬은 여기서 끝(정지 기록) — 뒤 건이 기다리며 남지 않는다.
//   반환 { ok, at, uuid, completion_sha, idx } | { wait } | { stop }
function predecessorPass(o, entries, link, sid) {
  const pid = link.predecessor_task_id; const ap = apaths(o.base); const hp = H.hpaths(o.base)
  const ps = exists(path.join(ap.stops, pid + '.json')); if (ps === null) return { wait: 'state-unprobeable' }; if (ps) return { stop: 'predecessor-stopped' }
  const ph = exists(path.join(hp.hholds, pid + '.json')); if (ph === null) return { wait: 'state-unprobeable' }; if (ph) return { stop: 'predecessor-held' }
  const c = C.readCompletion(o.base, pid)
  if (c.missing) return { wait: 'predecessor-not-complete' }
  if (!c.rec) return { stop: 'predecessor-' + (c.err || 'completion-invalid') }
  const rec = c.rec
  if (rec.verdict !== 'PASS') return { stop: 'predecessor-not-pass' }
  if (rec.session_id !== sid) return { stop: 'predecessor-session-mismatch' }
  const at = ts(rec.done_at); if (!Number.isFinite(at)) return { stop: 'predecessor-completion-invalid' }
  if (at < ts(link.approved_at)) return { stop: 'predecessor-end-before-claim' } // 연결 승인 전에 끝난 완료로 다음 건을 열지 않는다
  if (!C.passRevalidated(o.base, rec, rec.plan_sha, o.txDir)) return { stop: 'predecessor-pass-unverified' }
  const idx = entries.findIndex((e) => e.uuid === rec.evidence.turn_end_uuid)
  if (idx < 0) return { stop: 'predecessor-turn-end-missing' }
  return { ok: true, at: rec.done_at, uuid: rec.evidence.turn_end_uuid, completion_sha: rec.completion_sha, idx }
}

const touchedPaths = (base, id) => { const p = H.hpaths(base); return [p.reserved, p.hclaims, p.hsent, p.hstarts, p.hholds].map((d) => path.join(d, id + '.json')) }
function stopRec(base, id, reason, extra, nowMs) {
  const w = L.createDurable(path.join(apaths(base).stops, id + '.json'), { request_id: id, reason, at: iso(nowMs), ...(extra || {}) })
  return w.ok ? { request_id: id, reason } : { request_id: id, reason, record: 'unwritable' }
}

// visibleTick 의 선택 포트: 완료가 확인된 서명 연결의 다음 요청 1건만. 일반 큐 요청(연결 없음)은 고르지 않는다.
function linkedSelect(o, target, nowMs) {
  const dir = linksDir(o.approvalDir)
  // MC-DOC-ONE-HARDEN-2247: 같은 base 에 열린 단건 문서 작업(doc-one)이 있으면 고르지 않는다(교차 종류 동시 발송 0). 판단 불가 = 보류.
  const DO = require('./doc-one.cjs'); const docOpen = () => { const t = DO.openTask(o.base); return t.err ? 'doc-one-state-unknown' : t.id ? 'other-kind-active' : null }
  const d0 = docOpen(); if (d0) return { reason: d0 }
  const de = C.approvalDirErr(dir, o.base); if (de) return { reason: 'links-' + de }
  let names; try { names = fs.readdirSync(dir).filter((n) => n.endsWith('.json')).sort() } catch (e) { return { reason: 'links-unreadable' } }
  if (names.length > LIMITS.MAX_LINKS) return { reason: 'links-overfull' }
  const ap = apaths(o.base); const stops = []; const waits = []
  const sid = target.session_id
  const tx = H.readTranscript(path.join(o.txDir, sid + '.jsonl')); if (tx.err) return { reason: tx.err }
  const entries = tx.entries
  const parsed = []
  for (const n of names) {
    const id = n.slice(0, -5); if (!L.REQ_RE.test(id)) continue
    const st = exists(path.join(ap.stops, n)); if (st === null) return { reason: 'state-unprobeable' }; if (st) continue
    const fi = exists(path.join(ap.fired, n)); if (fi === null) return { reason: 'state-unprobeable' }
    const touched = touchedPaths(o.base, id).map(exists); if (touched.includes(null)) return { reason: 'state-unprobeable' }
    if (fi) { if (!touched.some(Boolean)) stops.push(stopRec(o.base, id, 'restart-before-dispatch', null, nowMs)); continue } // 발사 뒤 계획 없이 끊김 = 재발사 0
    if (touched.some(Boolean)) { stops.push(stopRec(o.base, id, 'successor-already-touched', null, nowMs)); continue } // 다른 경로가 이미 손댐 = 중복
    const lr = readLink(dir, n, o.trust, nowMs)
    if (lr.reason) { stops.push(stopRec(o.base, id, lr.reason, null, nowMs)); continue } // 승인(연결) 없음·무효·만료
    parsed.push(lr.link)
  }
  const byPre = new Map(); for (const k of parsed) byPre.set(k.predecessor_task_id, (byPre.get(k.predecessor_task_id) || 0) + 1)
  for (const k of parsed) {
    const id = k.successor_request_id; const stop = (reason, extra) => stops.push(stopRec(o.base, id, reason, { predecessor_task_id: k.predecessor_task_id, ...(extra || {}) }, nowMs))
    if (byPre.get(k.predecessor_task_id) > 1) { stop('link-duplicate-predecessor'); continue }
    if (k.session_id !== sid) { stop('link-session-mismatch'); continue } // 세션 교체·재시작 = 그 연결은 끝
    const cp = predKind(k) === 'channel-pass'
    const pe = cp ? predecessorPass(o, entries, k, sid) : predecessorEnd(entries, k, sid, o.repoAllow || [RP.cwd])
    if (pe.wait) { waits.push({ request_id: id, reason: pe.wait }); continue }
    if (pe.stop) { stop(pe.stop); continue }
    if (entries.slice(pe.idx + 1).some((e) => e.sessionId === sid && PX.isOwnerPrompt(e))) { stop('owner-intervened', { completed_at: pe.at }); continue }
    if (nowMs - Date.parse(pe.at) > LIMITS.DISPATCH_WINDOW_MS) { stop('dispatch-window-expired', { completed_at: pe.at }); continue }
    const e = C.eligible(o, id, target, nowMs)
    if (e.reason) { stop(e.reason, { completed_at: pe.at }); continue } // 요청·가시 승인 없음·무효·만료
    if (e.req.request_sha !== k.successor_request_sha) { stop('link-request-mismatch'); continue }
    if ((o.l2Policy || C.VISIBLE_L2_POLICY)[e.req.kind] !== H.POLICY_OFFLINE) { stop('l2-required', { kind: e.req.kind }); continue } // o.l2Policy = 시험 주입(운영 진입점은 넘기지 않음)
    const fired = { request_id: id, predecessor_task_id: k.predecessor_task_id, predecessor_kind: predKind(k), predecessor_commit: cp ? null : pe.commit, predecessor_completion_sha: cp ? pe.completion_sha : null,
      predecessor_end_uuid: pe.uuid, predecessor_end_evidence: cp ? 'completion-pass-revalidated' : pe.evidence, completed_at: pe.at, link_sha: linkSha(k), session_id: sid, at: iso(nowMs) }
    const w = L.createDurable(path.join(ap.fired, id + '.json'), fired)
    if (!w.ok) return { reason: 'fired-unwritable' }
    if (!w.created) continue // 다른 tick·인스턴스가 먼저 발사 = 중복 0
    const d1 = docOpen(); if (d1) { stops.push(stopRec(o.base, id, d1, null, nowMs)); return { reason: d1, skipped: stops } } // 발사 뒤 겹침 = 전달 없이 정지(재발사 0)
    return { jobs: [{ seq: 1, request_id: id, request_sha: e.req.request_sha, approval_sha: e.approval.approval_sha }], policy: H.POLICY_OFFLINE, skipped: stops, skipped_total: stops.length }
  }
  return { jobs: [], policy: H.POLICY_OFFLINE, skipped: stops, skipped_total: stops.length, idle: waits.length ? 'awaiting-predecessor' : 'no-linked-request', waits }
}

// 같은 작업의 실제 도구 착수(MC-LOCAL-START-GUARD-1640): 발사 기록·ACK 시작 기록(starts/)이 있는 요청마다, 앵커 뒤 같은 표지(채널 레코드)가 연 같은 턴의
//   첫 도구 호출 u 가 ① 사양 도구·읽기 전용·유효하고 유일한 호출 ID·MC 작업 폴더 안(완료 판정과 같은 검사: spec.tools·READ_ONLY_TOOLS·toolScopeOk)이고
//   ② 같은 tool_use_id 의 tool_result 가 정확히 1건이며 성공(toolResultOk: is_error·<tool_use_error> 아님)일 때만 배타 기록한다.
//   결과 아직 없음 = 대기(다음 tick). 오류·거절·중복 결과·연결 안 된(모르는 ID) 결과·범위/사양 밖·턴 종료·대표님 입력 = 기록 0(정지는 완료 판정 몫).
const TURN_END = (e) => e.type === 'system' && e.subtype === 'stop_hook_summary' && e.preventedContinuation !== true
function firstToolStart(es, from, spec) {
  let u = null; let ue = null; const ids = new Set(); const hits = []
  for (let j = from; j < es.length; j++) {
    const e = es[j]; if (e.isSidechain) continue
    if (PX.isOwnerPrompt(e) || TURN_END(e)) break // 사용자 개입·다른 턴
    if (!isObj(e.message) || !Array.isArray(e.message.content)) continue
    if (e.type === 'assistant') {
      for (const x of e.message.content) {
        if (!x || x.type !== 'tool_use') continue
        if (typeof x.id !== 'string' || !x.id || ids.has(x.id)) return { stop: 'tool-use-invalid' }
        ids.add(x.id)
        if (!u) {
          u = x; ue = e
          if (!spec.tools.includes(u.name) || !C.READ_ONLY_TOOLS.includes(u.name)) return { stop: 'not-in-spec' }
          if (!C.toolScopeOk(u)) return { stop: 'out-of-scope' }
        }
      }
    } else if (e.type === 'user') {
      for (const c of e.message.content) {
        if (!c || c.type !== 'tool_result') continue
        if (typeof c.tool_use_id !== 'string' || !ids.has(c.tool_use_id)) return { stop: 'tool-result-unlinked' }
        if (u && c.tool_use_id === u.id) hits.push({ c, e })
      }
    }
  }
  if (!u || !hits.length) return { wait: true }
  if (hits.length !== 1) return { stop: 'tool-result-duplicate' }
  if (!C.toolResultOk(hits[0].c).ok) return { stop: 'tool-error' }
  return { u, ue, re: hits[0].e }
}
function recordToolStarts(o) {
  const ap = apaths(o.base); const hp = H.hpaths(o.base); const out = []
  let names; try { names = fs.readdirSync(ap.fired).filter((n) => n.endsWith('.json')).sort().slice(0, LIMITS.MAX_LINKS) } catch (e) { return out }
  for (const n of names) {
    const id = n.slice(0, -5)
    if (exists(path.join(ap.toolStarts, n)) !== false || exists(path.join(hp.hstarts, n)) !== true) continue
    const a = C.readAnchor(o.base, id); if (!a.anchor) continue
    const an = a.anchor; const r = C.readAnchored(an); if (r.err) continue
    const es = r.entries.filter((e) => e.sessionId === an.session_id)
    const h = C.findHandoff(es, an.session_id, H.marker(id, an.nonce), Date.parse(an.at)); if (h.reason) continue
    const spec = typeof an.kind === 'string' && Object.prototype.hasOwnProperty.call(C.VISIBLE_SPECS, an.kind) && C.visibleKindOk(an.kind) ? C.VISIBLE_SPECS[an.kind] : null
    if (!spec) continue
    const f = firstToolStart(es, h.idx + 1, spec); if (!f.u) continue
    const rec = { schema: TOOL_START_SCHEMA, request_id: id, session_id: an.session_id, nonce: an.nonce, handoff_uuid: h.uuid, tool: String(f.u.name).slice(0, 40), tool_use_id: f.u.id.slice(0, 80),
      in_spec: true, use_uuid: String(f.ue.uuid || ''), result_uuid: String(f.re.uuid || ''), result_ok: true, at: f.ue.timestamp, result_at: f.re.timestamp, recorded_at: iso(o.now ? o.now() : Date.now()) }
    const w = L.createDurable(path.join(ap.toolStarts, n), rec); if (w.ok && w.created) out.push({ request_id: id, tool: rec.tool, at: rec.at })
  }
  return out
}

// MC-READ-QUEUE-2203: 열린 계획이 영원히 못 나아가 뒤의 독립 묶음을 막는 경우만 닫는다(정지 기록 + 닫힘 기록, 재발송·되살리기 0).
//   ① unsent-ineligible: 그 작업의 선점(claim)·발송 기록이 없고(= 한 번도 전달 안 됨) 자격이 영구히 사라짐(승인·요청 만료·철회·무효)
//   ② session-reset: 선점됐지만 시작 미확인 보류이고, 선점 세션이 더는 살아 있지 않으며 대상 세션도 바뀜(재시작·/clear·재부팅) — 그 메시지가 도착할 세션이 없다
//   그 밖은 모두 그대로 막는다(fail-closed): 같은 세션의 시작 미확인(start-unconfirmed: 늦게 도착할 수 있음) · 판정 불가 · 일시 사유(대표님 입력 중 등).
const PERMANENT = new Set(['request-missing', 'request-invalid', 'request-expired', 'kind-headless-scope', 'kind-not-visible', 'spec-mismatch', 'id-collides-headless',
  'visible-approval-missing', 'visible-approval-invalid', 'visible-approval-key-untrusted', 'visible-approval-sig-invalid', 'visible-approval-mismatch', 'visible-approval-scope', 'visible-approval-expired',
  'link-missing', 'link-invalid', 'link-key-untrusted', 'link-sig-invalid', 'link-scope', 'link-expired', 'link-request-mismatch'])
function releaseStuck(o, nowMs) {
  if (!isObj(o.trust) || !o.trust.key) return null // 신뢰키 없음 = 설정 문제, 자격 판정 불가 → 해제하지 않음
  const ap0 = C.activePlan(o.base); if (!ap0.plan) return null
  const plan = ap0.plan; const hp = H.hpaths(o.base); const ap = apaths(o.base); const ctx = o.ctx || {}
  const lk = (() => { try { return A.acquireLock(hp.lock) } catch (e) { return { ok: false } } })()
  if (!lk.ok) return null // step 진행 중 = 이번 tick 은 손대지 않음
  try {
    const again = C.activePlan(o.base); if (!again.plan || again.plan.plan_sha !== plan.plan_sha) return null
    const tg = H.readTarget(hp); if (tg.err) return null
    let why = null; let id = null
    for (const j of plan.jobs) {
      id = j.request_id
      const pr = [path.join(hp.hclaims, id + '.json'), path.join(hp.hsent, id + '.json'), path.join(hp.hstarts, id + '.json'), path.join(ap.stops, id + '.json')].map(exists)
      if (pr.includes(null)) return { held: 'state-unknown', request_id: id }
      const [claimed, sent, started, stopped] = pr
      if (started) continue // 시작 확인된 작업은 기존 완료 판정이 닫는다
      if (!claimed && !sent) {
        if (stopped) { why = 'unsent-ineligible:revoked'; break }
        const lr = readLink(linksDir(o.approvalDir), id + '.json', o.trust, nowMs)
        const e = lr.reason ? { reason: lr.reason } : C.eligible(o, id, tg.target, nowMs)
        if (!e.reason && e.req.request_sha !== j.request_sha) e.reason = 'link-request-mismatch'
        if (e.reason && PERMANENT.has(e.reason)) { why = 'unsent-ineligible:' + e.reason; break }
        return null // 자격 그대로 또는 일시 사유 = 기존 step 이 계속 판단
      }
      const hold = exists(path.join(hp.hholds, id + '.json')); if (hold === null) return { held: 'state-unknown', request_id: id }
      if (!hold) return null // 시작 대기 창 안 = 기존 step 몫
      let claim = null; try { claim = JSON.parse(fs.readFileSync(path.join(hp.hclaims, id + '.json'), 'utf8')) } catch (e) { return { held: 'state-unknown', request_id: id } }
      const live = C.liveNamed(ctx.sessionsDir, ctx.procDir, 'MC_DESKTOP'); if (!live) return { held: 'state-unknown', request_id: id }
      if (live.some((x) => x.session_id === claim.session_id) || tg.target.session_id === claim.session_id) return { held: 'start-unconfirmed', request_id: id }
      why = 'session-reset'; break
    }
    if (!why) return null
    const s = L.createDurable(path.join(ap.stops, id + '.json'), { request_id: id, reason: 'plan-released:' + why, plan_sha: plan.plan_sha, at: iso(nowMs) })
    if (!s.ok) return { held: 'release-unwritable', request_id: id }
    const c = L.createDurable(path.join(C.vpaths(o.base).closed, plan.plan_sha + '.json'), { plan_sha: plan.plan_sha, status: 'stopped', reason: ('released:' + why).slice(0, 64), at: iso(nowMs) })
    if (!c.ok) return { held: 'release-unwritable', request_id: id }
    return { released: why, request_id: id, plan_sha: plan.plan_sha }
  } finally { A.releaseLock(hp.lock, lk.me) }
}

// 서버 tick 대체: (막힌 계획 해제 판정) → 기존 visibleTick(선택 = linkedSelect) → 도구 착수 기록
async function localAutoTick(o) {
  const rel = releaseStuck(o, o.now ? o.now() : Date.now())
  const r0 = await C.visibleTick({ ...o, select: (oo, target, nowMs) => linkedSelect({ ...oo, repoAllow: o.repoAllow }, target, nowMs) })
  const r = rel ? { ...r0, release: rel } : r0
  const ts0 = recordToolStarts({ base: o.base, now: o.now })
  return ts0.length ? { ...r, tool_starts: ts0 } : r
}

// 사슬 현황 보고(읽기 전용, 아무것도 쓰지 않는다): 영구 정지 표지와 연결마다 상태. 승인 만료·정지 사유·완료 판정을 그대로 드러낸다.
//   state: 'stopped'(정지 기록 사유) | 'completed'(완료 원장 판정) | 'held'(step 보류) | 'dispatched'(발사·진행 중) | 'expired'(연결 승인 만료) | 'invalid'(연결 무효) | 'pending'(선행 대기)
function batchReport(o) {
  const nowMs = o.now ? o.now() : Date.now(); const ap = apaths(o.base); const hp = H.hpaths(o.base)
  const permanent = L.stopMarker(hp, null)
  const dir = linksDir(o.approvalDir); let names = []
  try { names = fs.readdirSync(dir).filter((n) => n.endsWith('.json')).sort().slice(0, LIMITS.MAX_LINKS) } catch (e) { return { permanent_stop: permanent, error: 'links-unreadable', links: [] } }
  const readJ = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')) } catch (e) { return null } }
  const links = names.map((n) => {
    const id = n.slice(0, -5); const lr = readLink(dir, n, o.trust, nowMs); const k = lr.link
    const row = { request_id: id, predecessor: k ? k.predecessor_task_id : null, predecessor_kind: k ? predKind(k) : null, expires_at: k ? k.expires_at : null }
    const st = readJ(path.join(ap.stops, n)); if (st) return { ...row, state: 'stopped', reason: st.reason }
    const c = C.readCompletion(o.base, id); if (c.rec) return { ...row, state: 'completed', verdict: c.rec.verdict }
    const hd = readJ(path.join(hp.hholds, n)); if (hd) return { ...row, state: 'held', reason: hd.reason || null }
    if (exists(path.join(ap.fired, n))) return { ...row, state: 'dispatched' }
    if (lr.reason === 'link-expired') return { ...row, state: 'expired', reason: 'approval-expired' }
    if (lr.reason) return { ...row, state: 'invalid', reason: lr.reason }
    return { ...row, state: 'pending' }
  })
  return { permanent_stop: permanent, links }
}

// 서버 시작 시 1회: 허용 저장소 목록(절대 경로·실재 디렉터리). 잘못된 항목은 버린다(MC 작업 폴더는 언제나 포함).
function reposFromEnv(v) {
  const out = [RP.cwd]
  for (const p of String(v || '').split(RP.delimiter)) { if (!p || !RP.P.isAbsolute(p)) continue; try { if (fs.lstatSync(p).isDirectory() && !out.includes(p)) out.push(p) } catch (e) {} }
  return out
}

module.exports = { touchedPaths, LINK2_SCHEMA, LINK2_FIELDS, PRED_KINDS, predecessorPass, batchReport, ENABLE_ENV, REPOS_ENV, LINK_SCHEMA, LINK_FIELDS, TOOL_START_SCHEMA, LIMITS, linkPayload, linkSha, linksDir, apaths, readLink, predecessorEnd, linkedSelect, firstToolStart, recordToolStarts, localAutoTick, reposFromEnv }
