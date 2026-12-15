'use strict'
// MAIA-A4 U27 — 발사 허가·상태 게시(사양 v0.7 §2.5A-B). 관리기가 하위 키 Kp 로 서명하고, 채널·훅은 위임서 D 의 sub_key_spki 로 검증한다.
//   직렬화·엄격 파싱·모양 검사는 delegation.cjs 와 같은 함수(§2.2). 서명 도메인을 승인과 분리해 서로 바꿔 쓸 수 없다.
//   이 모듈은 파일을 읽거나 쓰지 않는다(게시·소비는 호출자). 무서명 요청·보고는 여기서 다루지 않는다(주장일 뿐).
const crypto = require('crypto')
const X = require('./delegation.cjs')

const P_SCHEMA = 'maia.fire-permit.v1'
const S_SCHEMA = 'maia.ledger-state.v1'
const P_FIELDS = Object.freeze(['schema', 'permit_id', 'task_id', 'delegation_id', 'approval_sha', 'session_id', 'signal_id', 'req_nonce', 'fired_seq', 'fired_line_sha', 'rev_seq', 'rev_head', 'issued_at', 'not_after', 'sig'])
const P_INTS = Object.freeze(['fired_seq', 'rev_seq'])
// pub_seq = [ledger_seq, pub_n] 사전식(§2.5A-B3). 중첩 금지(§2.2)라 두 정수 필드로 둔다.
const S_FIELDS = Object.freeze(['schema', 'project', 'ledger_seq', 'pub_n', 'ledger_head', 'rev_seq', 'rev_head', 'halted', 'active', 'at', 'next_by', 'sig'])
const S_INTS = Object.freeze(['ledger_seq', 'pub_n', 'rev_seq'])
const DOMAIN = Object.freeze({ pSig: 'maia.fire-permit-sig.v1', pDigest: 'maia.fire-permit-digest.v1', sSig: 'maia.ledger-state-sig.v1', sDigest: 'maia.ledger-state-digest.v1' })
const LIMITS = Object.freeze({ MAX_BYTES: 4096, PERMIT_MAX_MS: 2 * 60 * 1000, STATE_MAX_MS: 2 * 60 * 1000, SKEW_MS: 10 * 1000, MAX_ACTIVE: 4 })
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/
const HEX64 = /^[0-9a-f]{64}$/
const HEX32 = /^[0-9a-f]{32}$/
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/
const ACTIVE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,95}:[A-Za-z0-9][A-Za-z0-9._-]{0,95}:[0-9a-f]{64}:(fired|delivered|started|delivery-unconfirmed|done|failed|expired)$/
const SIG_RE = /^[A-Za-z0-9+/]{86}==$/
const no = (reason) => ({ ok: false, reason })
const tsOf = (x) => { if (typeof x !== 'string' || !ISO_RE.test(x)) return NaN; const t = Date.parse(x); return Number.isFinite(t) && new Date(t).toISOString() === x ? t : NaN }

function signPermit(fields, subPriv) { const p = { ...fields, schema: P_SCHEMA }; p.sig = crypto.sign(null, X.canon(DOMAIN.pSig, P_FIELDS, p), subPriv).toString('base64'); return p }
function signState(fields, subPriv) { const s = { ...fields, schema: S_SCHEMA }; s.sig = crypto.sign(null, X.canon(DOMAIN.sSig, S_FIELDS, s), subPriv).toString('base64'); return s }

// 허가 검증(§2.5A-C3). dv = verifyDelegation 결과. want = 채널의 내구 미결 요청 { task_id, approval_sha, session_id, signal_id, req_nonce }.
//   반환 { ok, p, sha } | { ok:false, reason }. 만료(now ≥ not_after)는 거부.
function verifyPermit(raw, dv, want, now) {
  try {
    if (!dv || dv.ok !== true) return no('d-unverified')
    const pr = X.parseStrict(raw, LIMITS.MAX_BYTES); if (!pr.ok) return no('p-' + pr.reason)
    const p = pr.value; const sh = X.checkShape(p, P_FIELDS, [], P_INTS); if (!sh.ok) return no('p-' + sh.reason)
    if (p.schema !== P_SCHEMA) return no('p-schema')
    if (!SIG_RE.test(p.sig) || !crypto.verify(null, X.canon(DOMAIN.pSig, P_FIELDS, p), dv.subKey, Buffer.from(p.sig, 'base64'))) return no('p-sig-invalid')
    if (p.delegation_id !== dv.d.delegation_id) return no('p-delegation')
    if (!ID_RE.test(p.permit_id) || !HEX64.test(p.fired_line_sha) || !HEX64.test(p.rev_head) || !(p.fired_seq > 0)) return no('p-form')
    if (!want || typeof want !== 'object') return no('p-no-request')
    for (const k of ['task_id', 'approval_sha', 'session_id', 'signal_id', 'req_nonce']) if (typeof want[k] !== 'string' || p[k] !== want[k]) return no('p-binding:' + k)
    if (!HEX32.test(p.req_nonce) || !HEX64.test(p.approval_sha)) return no('p-form')
    const is = tsOf(p.issued_at); const na = tsOf(p.not_after)
    if (!Number.isFinite(is) || !Number.isFinite(na) || na <= is || na - is > LIMITS.PERMIT_MAX_MS) return no('p-time')
    if (!Number.isFinite(now)) return no('p-now')
    if (is > now + LIMITS.SKEW_MS) return no('p-not-yet')
    if (now >= na) return no('p-expired')
    return { ok: true, p, sha: X.digest(DOMAIN.pDigest, P_FIELDS, p) }
  } catch (e) { return no('p-error') }
}

// 상태 게시 검증(§2.5A-F 4·5행의 입력). minPub = 채널이 기록한 최고 { ledger_seq, pub_n } 또는 null.
//   반환 { ok, s, sha, active:[{task_id, session_id, approval_sha, state}] } | { ok:false, reason } — reason 이 있으면 훅은 4행(전면 거부)로 다룬다.
function verifyState(raw, dv, now, minPub) {
  try {
    if (!dv || dv.ok !== true) return no('d-unverified')
    const pr = X.parseStrict(raw, LIMITS.MAX_BYTES); if (!pr.ok) return no('s-' + pr.reason)
    const s = pr.value; const sh = X.checkShape(s, S_FIELDS, ['active'], S_INTS); if (!sh.ok) return no('s-' + sh.reason)
    if (s.schema !== S_SCHEMA) return no('s-schema')
    if (!SIG_RE.test(s.sig) || !crypto.verify(null, X.canon(DOMAIN.sSig, S_FIELDS, s), dv.subKey, Buffer.from(s.sig, 'base64'))) return no('s-sig-invalid')
    if (s.project !== dv.d.project) return no('s-project')
    if (!HEX64.test(s.ledger_head) || !HEX64.test(s.rev_head) || (s.halted !== 'yes' && s.halted !== 'no')) return no('s-form')
    if (s.active.length > LIMITS.MAX_ACTIVE || !s.active.every((a) => ACTIVE_RE.test(a))) return no('s-active')
    const at = tsOf(s.at); const nb = tsOf(s.next_by)
    if (!Number.isFinite(at) || !Number.isFinite(nb) || nb <= at || nb - at > LIMITS.STATE_MAX_MS) return no('s-time')
    if (!Number.isFinite(now)) return no('s-now')
    if (at > now + LIMITS.SKEW_MS) return no('s-not-yet')
    if (now > nb + LIMITS.SKEW_MS) return no('s-stale')
    if (minPub && (s.ledger_seq < minPub.ledger_seq || (s.ledger_seq === minPub.ledger_seq && s.pub_n < minPub.pub_n))) return no('s-rollback')
    const active = s.active.map((a) => { const [task_id, session_id, approval_sha, state] = a.split(':'); return { task_id, session_id, approval_sha, state } })
    return { ok: true, s, sha: X.digest(DOMAIN.sDigest, S_FIELDS, s), active }
  } catch (e) { return no('s-error') }
}

module.exports = { P_SCHEMA, S_SCHEMA, P_FIELDS, S_FIELDS, DOMAIN, LIMITS, signPermit, signState, verifyPermit, verifyState, toJson: X.toJson }
