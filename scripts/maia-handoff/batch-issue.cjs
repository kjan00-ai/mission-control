'use strict'
// MC-READ-QUEUE-2203 — 살아 있는 같은 MC_DESKTOP 에 새로 서명한 읽기 전용 묶음(mc-docs-read-v1 고정)을 추가하는 발급자(후보·라이브러리 전용).
// 신뢰: 조정기는 기동 때 고정한 신뢰 공개키(trust)로만 검증한다. 이 발급자는 그와 분리된 서명키(KeyObject, 메모리)를 받아 서명할 뿐이고,
//   서명키 공개부 지문이 고정 지문과 다르면 거부한다. 개인키를 파일에서 읽는 CLI 는 일부러 없다(시험 = 임시 키만).
// 대표님 승인 진위: 이 모듈은 증명하지 않는다. 서명키를 쥔 호출자 = 승인자로 취급할 뿐이며, 파일·채팅 문구·같은 UID 는 승인 근거가 아니다.
//   운영 승인 인증 경로는 미검증 — 운영 적용 전 별도 결정 필요.
// 추가마다: 새 ID(어느 원장에도 흔적 없음) · 고정 kind · 범위(MC/MC_DESKTOP) · 기한(≤ MAX_APPROVAL_TTL) · 세션(대상 = 지정 = 살아 있는 MC_DESKTOP 하나).
//   기존 큐 항목을 덮어쓰지도(배타 생성) 살리지도(정지·완료·발사 흔적 있는 ID 거부) 않는다.
// 일부만 보이는 시점: 요청·승인 먼저(연결 없는 요청은 조정기가 고르지 않음) → 연결은 뒤에서부터(R_n … R_2, 마지막에 뿌리 R_1).
//   뿌리 연결이 보이기 전에는 어떤 건도 발사 조건이 성립하지 않는다. 중간 실패 = 남은 파일은 비활성(뿌리 없음)이고 기한에 만료된다.
// 큐 잠금: step 과 같은 잠금(handoff lock)을 잡고 검사·쓰기. 못 잡으면 queue-locked(재시도는 호출자 몫).
const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const L = require('./live-runner.cjs')
const H = require('./visible-handoff.cjs')
const C = require('./channel-delivery.cjs')
const B = require('./handoff-bus.cjs')
const A = require('./autopilot.cjs')
const LA = require('./local-auto.cjs')
const RP = require('./route-profile.cjs').active

// MAIA-ALLROUTES-2310: 활성 경로의 고정 읽기 kind (경로마다 하나, 표에 없으면 kind 없음 = 발급 거부)
const READ_KIND_BY_ROUTE = Object.freeze({ MC_DESKTOP: 'mc-docs-read-v1', AIV_DESKTOP: 'aiv-docs-read-v1', MD_DESKTOP: 'md-docs-read-v1', BC_DESKTOP: 'bc-docs-read-v1', SF_DESKTOP: 'sf-docs-read-v1' })
const KIND = READ_KIND_BY_ROUTE[RP.route] || null
const MAX_BATCH = 5
const iso = (ms) => new Date(ms).toISOString()
const ROUTE = RP.route

// 이 ID 의 흔적이 어느 원장에든 있는가: true / false / null(판정 불가)
function idTrace(o, id) {
  const v = C.vpaths(o.base); const ap = LA.apaths(o.base); const lp = L.paths(o.base)
  const files = [path.join(v.queue, id + '.json'), path.join(o.approvalDir, id + '.json'), path.join(LA.linksDir(o.approvalDir), id + '.json'),
    path.join(v.anchors, id + '.json'), path.join(v.completions, id + '.json'), path.join(ap.stops, id + '.json'), path.join(ap.fired, id + '.json'), path.join(ap.toolStarts, id + '.json'),
    ...LA.touchedPaths(o.base, id), path.join(lp.queue, id + '.json'), path.join(lp.claims, id + '.json'), path.join(lp.outcomes, id + '.json')]
  const pr = files.map(L.probe)
  return pr.includes(null) ? null : pr.includes(true)
}
// 기존 연결이 이미 쓰는 선행 ID(유효성 무관, 원문 필드). 판정 불가 = null
function usedPredecessors(dir) {
  let names; try { names = fs.readdirSync(dir).filter((n) => n.endsWith('.json')) } catch (e) { return e.code === 'ENOENT' ? new Set() : null }
  const out = new Set()
  for (const n of names) { const r = C.readTrusted(path.join(dir, n), LA.LIMITS.MAX_LINK_BYTES); if (r.err) return null; try { out.add(JSON.parse(r.raw).predecessor_task_id) } catch (e) { return null } }
  return out
}
function liveCheck(o) {
  const t = H.readTarget(H.hpaths(o.base)); if (t.err) return 'target-' + t.err.replace(/^target-/, '')
  if (t.target.route !== ROUTE || t.target.session_id !== o.session) return 'session-mismatch'
  const live = C.liveNamed(o.sessionsDir, o.procDir, ROUTE); if (!live) return 'live-session-unknown'
  if (live.length !== 1 || live[0].session_id !== o.session) return 'live-session-mismatch'
  return null
}

// o: { base, approvalDir, trust:{key,fpr}(기동 고정), signKey(KeyObject 개인키), session, predecessor(turn-end 작업 ID), ids:[요청ID…], ttlMs, nowMs, sessionsDir, procDir }
// 반환 { ok:true, ids, predecessor, expires_at } | { ok:false, reason, written? }
function addBatch(o) {
  const no = (reason, extra) => ({ ok: false, reason, ...(extra || {}) })
  if (!o || !o.trust || !o.trust.key || !o.signKey) return no('issuer-config')
  let pub; try { pub = crypto.createPublicKey(o.signKey) } catch (e) { return no('issuer-config') }
  if (C.spkiFpr(pub) !== o.trust.fpr) return no('signer-not-pinned') // 고정 신뢰키와 다른 키 = 조정기가 받지 않을 서명
  if (!KIND || !C.visibleKindOk(KIND)) return no('kind-disabled')
  const ids = o.ids
  if (!Array.isArray(ids) || ids.length < 1 || ids.length > MAX_BATCH || new Set(ids).size !== ids.length || !ids.every((x) => L.REQ_RE.test(x))) return no('ids-invalid')
  if (!B.RE.task.test(o.predecessor || '') || L.REQ_RE.test(o.predecessor) || ids.includes(o.predecessor)) return no('predecessor-invalid')
  if (!Number.isFinite(o.ttlMs) || o.ttlMs <= 0 || o.ttlMs > C.LIMITS.MAX_APPROVAL_TTL_MS) return no('ttl-out-of-range')
  const hp = H.hpaths(o.base)
  const lk = (() => { try { return A.acquireLock(hp.lock) } catch (e) { return { ok: false } } })()
  if (!lk.ok) return no('queue-locked')
  try {
    const sm = L.stopMarker(hp, null); if (sm) return no('permanent-stop:' + sm)
    const lc = liveCheck(o); if (lc) return no(lc)
    if (C.approvalDirErr(o.approvalDir, o.base)) return no('approval-dir-invalid')
    const used = usedPredecessors(LA.linksDir(o.approvalDir)); if (!used) return no('state-unknown')
    if (used.has(o.predecessor)) return no('predecessor-in-use') // 같은 선행 연결 2개 = 조정기가 둘 다 정지(link-duplicate-predecessor)
    for (const id of ids) { const t = idTrace(o, id); if (t === null) return no('state-unknown'); if (t) return no('id-exists', { request_id: id }) } // 덮어쓰기·되살리기 0
    const now = o.nowMs; const exp = iso(now + o.ttlMs)
    const recs = ids.map((id) => {
      const r = { schema: C.VREQ_SCHEMA, project: RP.project, request_id: id, kind: KIND, spec_sha: C.visibleSpecSha(KIND), created_at: iso(now), expires_at: exp }
      r.request_sha = C.vreqSha(r)
      const a = { schema: C.VAPP_SCHEMA, request_id: id, kind: KIND, spec_sha: r.spec_sha, request_sha: r.request_sha, project: RP.project, route: ROUTE, session_id: o.session, approved_at: iso(now), expires_at: exp, key_fpr: o.trust.fpr }
      a.sig = crypto.sign(null, C.vappPayload(a), o.signKey).toString('base64')
      return { r, a }
    })
    const links = recs.map(({ r }, i) => {
      const pred = i ? ids[i - 1] : o.predecessor
      const k = { schema: LA.LINK2_SCHEMA, project: RP.project, route: ROUTE, session_id: o.session, predecessor_task_id: pred, predecessor_kind: i ? 'channel-pass' : 'turn-end',
        successor_request_id: r.request_id, successor_request_sha: r.request_sha, approved_at: iso(now), expires_at: exp, key_fpr: o.trust.fpr }
      k.sig = crypto.sign(null, LA.linkPayload(k), o.signKey).toString('base64')
      return k
    })
    const written = []
    const put = (file, rec) => { const w = L.createDurable(file, rec); if (w.ok && w.created) { written.push(path.basename(path.dirname(file)) + '/' + path.basename(file)); return true } return false }
    for (const { r, a } of recs) {
      if (!put(path.join(C.vpaths(o.base).queue, r.request_id + '.json'), r)) return no('partial-write', { written })
      if (!put(path.join(o.approvalDir, a.request_id + '.json'), a)) return no('partial-write', { written })
    }
    for (let i = links.length - 1; i >= 0; i--) if (!put(path.join(LA.linksDir(o.approvalDir), links[i].successor_request_id + '.json'), links[i])) return no('partial-write', { written })
    // 쓴 뒤 자체 확인: 조정기와 같은 함수로 다시 읽는다
    for (const { r } of recs) {
      const e = C.eligible({ base: o.base, approvalDir: o.approvalDir, trust: o.trust }, r.request_id, { route: ROUTE, session_id: o.session }, now)
      const lr = LA.readLink(LA.linksDir(o.approvalDir), r.request_id + '.json', o.trust, now)
      if (e.reason || lr.reason) return no('self-check-failed', { request_id: r.request_id, detail: e.reason || lr.reason, written })
    }
    return { ok: true, ids: ids.slice(), predecessor: o.predecessor, expires_at: exp }
  } finally { A.releaseLock(hp.lock, lk.me) }
}

// 철회: 아직 발사·선점되지 않은 요청에 정지 기록(기존 원장) → 조정기가 고르지 않고 뒤 건은 predecessor-stopped. 이미 나간 건은 철회 불가(HALT 사용).
function revoke(o, id, nowMs) {
  if (!L.REQ_RE.test(id || '')) return { ok: false, reason: 'id-invalid' }
  const hp = H.hpaths(o.base)
  const lk = (() => { try { return A.acquireLock(hp.lock) } catch (e) { return { ok: false } } })()
  if (!lk.ok) return { ok: false, reason: 'queue-locked' }
  try {
    const ap = LA.apaths(o.base)
    const pr = [path.join(ap.fired, id + '.json'), path.join(hp.hclaims, id + '.json'), path.join(hp.hsent, id + '.json')].map(L.probe)
    if (pr.includes(null)) return { ok: false, reason: 'state-unknown' }
    if (pr.includes(true)) return { ok: false, reason: 'revoke-too-late' }
    const w = L.createDurable(path.join(ap.stops, id + '.json'), { request_id: id, reason: 'revoked', at: iso(nowMs) })
    if (!w.ok) return { ok: false, reason: 'revoke-unwritable' }
    if (L.probe(path.join(ap.fired, id + '.json')) !== false) return { ok: false, reason: 'revoke-raced-dispatch' } // 선택이 잠금 밖이라 같은 순간 발사 가능 — 그 경우 정직하게 실패
    return { ok: true, created: w.created }
  } finally { A.releaseLock(hp.lock, lk.me) }
}

module.exports = { KIND, READ_KIND_BY_ROUTE, MAX_BATCH, addBatch, revoke, idTrace }
