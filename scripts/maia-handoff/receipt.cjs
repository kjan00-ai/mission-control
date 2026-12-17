'use strict'
// MAIA-A4 완료 영수증 [MAIA-A4-RECEIPT-1] — 설계 v0.2 §2.3(docs/multiagent/reports/2026-12-17-maia-a4-progress-chain-design.md).
// 관리기가 원장 done 줄과 같은 내용을 하위 키 Kp 로 서명한다. WSL 커밋기(§2.4)·관리기 다음 신호 검증(§2.5)·채널 선행 결합(§2.6)이
//   위임서 D 의 sub_key_spki 로 검증한다. 세션 해제·상태 게시와 무관하게 남는 완료 기록이다(상태 게시 active 는 영속 기록이 아니다).
//   직렬화·엄격 파싱은 delegation.cjs 와 같은 함수. 서명 도메인을 승인·허가·상태와 분리해 서로 바꿔 쓸 수 없다.
//   이 모듈은 파일을 읽거나 쓰지 않는다. Ed25519 서명은 결정적이라 같은 내용이면 같은 바이트 = 재게시 멱등.
const crypto = require('crypto')
const X = require('./delegation.cjs')

const R_SCHEMA = 'maia.completion-receipt.v1'
const R_FIELDS = Object.freeze(['schema', 'project', 'task_id', 'delegation_id', 'approval_sha', 'session_id', 'baseline_head', 'output_rel', 'file_sha', 'end_uuid', 'completed_at', 'done_seq', 'sig'])
const R_INTS = Object.freeze(['done_seq'])
const DOMAIN = Object.freeze({ rSig: 'maia.completion-receipt-sig.v1', rDigest: 'maia.completion-receipt-digest.v1' })
const LIMITS = Object.freeze({ MAX_BYTES: 4096 })
const HEX64 = /^[0-9a-f]{64}$/
const COMMIT_RE = /^[0-9a-f]{40}([0-9a-f]{24})?$/
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/
const REL_RE = /^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/
const SEC_ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/
const SIG_RE = /^[A-Za-z0-9+/]{86}==$/
const no = (reason) => ({ ok: false, reason })

// 원장 작업(t: receipt 필드가 있는 done 작업) → 영수증 필드(서명 전). 필드가 모자라면 null.
function fieldsFromTask(project, t) {
  const r = t && t.receipt
  if (!r || t.state !== 'done' || !t.approval_sha || !t.session_id || !t.delegation_id) return null
  return { schema: R_SCHEMA, project, task_id: t.id, delegation_id: t.delegation_id, approval_sha: t.approval_sha, session_id: t.session_id, baseline_head: r.baseline_head, output_rel: r.output_rel, file_sha: r.file_sha, end_uuid: r.end_uuid, completed_at: r.completed_at, done_seq: r.done_seq }
}
function fromTask(project, t, subPriv) { const f = fieldsFromTask(project, t); return f ? sign(f, subPriv) : null }
// 내용 해시(서명 제외): 인계 청구 body_sha256 = 이 값. 관리기는 키 없이 원장만으로 다시 계산해 대조한다(키 교체와 무관).
const C_FIELDS = Object.freeze(R_FIELDS.filter((f) => f !== 'sig'))
const contentSha = (r) => X.digest('maia.completion-receipt-content.v1', C_FIELDS, { ...r, schema: R_SCHEMA })
function sign(fields, subPriv) { const r = { ...fields, schema: R_SCHEMA }; r.sig = crypto.sign(null, X.canon(DOMAIN.rSig, R_FIELDS, r), subPriv).toString('base64'); return r }
const toJson = (r) => X.toJson(R_FIELDS, r)
const digest = (r) => X.digest(DOMAIN.rDigest, R_FIELDS, r)

// 검증. dv = verifyDelegation 결과. want(선택) = { task_id, project } 대조. 반환 { ok, r, sha } | { ok:false, reason }
function verify(raw, dv, want) {
  try {
    if (!dv || dv.ok !== true) return no('d-unverified')
    const pr = X.parseStrict(raw, LIMITS.MAX_BYTES); if (!pr.ok) return no('r-' + pr.reason)
    const r = pr.value; const sh = X.checkShape(r, R_FIELDS, [], R_INTS); if (!sh.ok) return no('r-' + sh.reason)
    if (r.schema !== R_SCHEMA) return no('r-schema')
    if (!SIG_RE.test(r.sig) || !crypto.verify(null, X.canon(DOMAIN.rSig, R_FIELDS, r), dv.subKey, Buffer.from(r.sig, 'base64'))) return no('r-sig-invalid')
    if (r.delegation_id !== dv.d.delegation_id || r.project !== dv.d.project) return no('r-delegation')
    if (![r.task_id, r.session_id, r.end_uuid].every((v) => ID_RE.test(v)) || !HEX64.test(r.approval_sha) || !HEX64.test(r.file_sha) || !COMMIT_RE.test(r.baseline_head)) return no('r-form')
    if (!REL_RE.test(r.output_rel) || r.output_rel.split('/').includes('..') || !SEC_ISO_RE.test(r.completed_at) || !Number.isFinite(Date.parse(r.completed_at)) || !(r.done_seq > 0)) return no('r-form')
    if (want) for (const k of Object.keys(want)) if (r[k] !== want[k]) return no('r-binding:' + k)
    return { ok: true, r, sha: digest(r) }
  } catch (e) { return no('r-error') }
}

module.exports = { R_SCHEMA, R_FIELDS, C_FIELDS, DOMAIN, LIMITS, fieldsFromTask, contentSha, fromTask, sign, verify, toJson, digest }
