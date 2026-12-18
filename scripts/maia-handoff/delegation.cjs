#!/usr/bin/env node
// MAIA A4 위임 검증 [MAIA-A4-DELEG-1] — 사양: docs/multiagent/specs/2026-12-15-maia-a4-delegation-b4-wake-spec.md (v0.4)
// 이 모듈은 순수 검증만 한다: 파일·원장 쓰기, 네트워크, 키 생성 없음. 모든 함수는 { ok:true, ... } | { ok:false, reason } (fail-closed).
//   - 정규 직렬화(§2.2): JSON.stringify({domain, v:[[필드,값],...]}), 고정 필드 순서, sig 제외. 값 = NFC 문자열 | 0 이상 정수 | 정렬·중복 없는 문자열 배열.
//   - 엄격 파서: 평면 객체만, 중복 키·추가/누락 필드·부동소수·중첩 객체 거부.
//   - 루트 키 R(대표, PC 밖 장치): SSHSIG(ssh-ed25519·sk-ssh-ed25519@openssh.com·ecdsa-sha2-nistp256·sk-ecdsa-sha2-nistp256@openssh.com, sk 는 사용자 접촉 플래그 필수).
//     P-256 = 2안(Android 보안 영역은 Ed25519 를 못 만든다, 2026-12-18 대표 결정). 서명값은 SSH mpint r·s(정규 인코딩만). 지문 = SHA-256(SSH 공개키 blob) hex(사양 §2.2 — sk 키는 SPKI 가 없다), 설치 시 고정.
//     Kp 지문만 SPKI DER SHA-256.
//   - 하위 키 Kp(프로젝트별): 원시 Ed25519, 공개키는 위임서 D 의 sub_key_spki 로 운반.
//   - 철회 원장(§2.6): seq 1부터 연속, prev_sha 해시 체인, 항목마다 R 서명. 마지막으로 본 {seq, head} 보다 짧거나 갈라지면 거부(롤백·분기 탐지).
//   - 수량(§2.5)은 원장 단계 몫이고 여기서는 주어진 집계로 상한만 판정한다.
'use strict'
const crypto = require('crypto')

const MS_H = 3600 * 1000
const LIMITS = Object.freeze({ MAX_D_MS: 7 * 24 * MS_H, MAX_APP_MS: 4 * MS_H, MAX_COMPLETION_AGE_MS: 72 * MS_H, FUTURE_TOL_MS: 60 * 1000, MAX_TASKS: 50, MAX_TASKS_PER_DAY: 10, MAX_D_BYTES: 8192, MAX_APP_BYTES: 4096, MAX_REV_BYTES: 2048, MAX_STR: 512, MAX_ARR: 32 })
const NS = Object.freeze({ delegation: 'maia-delegation', revocation: 'maia-revocation' })
const GENESIS = '0'.repeat(64)
// 코드 기본 금지 집합(§2.3). D 의 deny 는 이 닫힌 집합의 부분집합만 허용되고, 효력은 항상 기본 집합 전체다(D 가 빼지 못한다).
const DENY_TOKENS = Object.freeze(['external-send', 'install', 'merge', 'migration', 'push', 'secret-file', 'shell-exec'])
// 허용 작업 종류 표(§2.3, §2.9). l2 = 'none' 인 종류만 위임 가능. require-l2 종류는 영수증 계약 전까지 발급 불가.
// 산출 폴더는 doc-one 고정 사양표(DOC_TABLE)와 같아야 한다(§2.4 v0.6 단일 출처, doc-one.test 가 일치를 고정). v0.5 까지 MC·BC·SF 모두 달라 v2 승인이 항상 거부됐다.
const KINDS = Object.freeze({
  'mc-doc-one-v1': Object.freeze({ project: 'MC', l2: 'none', out_dir_rel: 'docs/multiagent/reports/doc-one' }),
  'bc-doc-one-v1': Object.freeze({ project: 'BC', l2: 'none', out_dir_rel: 'docs/maia/doc-one' }),
  'sf-doc-one-v1': Object.freeze({ project: 'SF', l2: 'none', out_dir_rel: 'docs/maia/doc-one' }),
})
const l2Rank = (x) => (x === 'none' ? 0 : x === 'require-l2' ? 1 : -1) // in 연산자 금지(상속 프로퍼티 toString 등 통과 방지)

const D_SCHEMA = 'maia.delegation.v1'
const D_FIELDS = Object.freeze(['schema', 'delegation_id', 'project', 'route', 'repo', 'root_key_fpr', 'sub_key_fpr', 'sub_key_spki', 'kinds', 'write_globs', 'deny', 'max_tasks', 'max_tasks_per_day', 'l2_policy_min', 'revocation_seq', 'revocation_head_sha', 'policy_version', 'issued_at', 'expires_at', 'sig'])
const D_ARRAYS = Object.freeze(['kinds', 'write_globs', 'deny'])
const D_INTS = Object.freeze(['max_tasks', 'max_tasks_per_day', 'revocation_seq', 'policy_version'])
const R_SCHEMA = 'maia.revocation.v1'
const R_FIELDS = Object.freeze(['schema', 'seq', 'prev_sha', 'target_type', 'target', 'reason', 'at', 'sig'])
const R_INTS = Object.freeze(['seq'])
const A_SCHEMA = 'maia.task-approval.v2'
// v0.6: 선행 완료 결합 predecessor_commit·predecessor_end_uuid·predecessor_completed_at(§2.11-1). 필드는 사전순.
const A_FIELDS = Object.freeze(['approved_at', 'candidate_id', 'candidate_list_sha', 'delegation_id', 'delegation_sha', 'expires_at', 'issuer_seq', 'key_fpr', 'kind', 'l2_policy', 'nonce', 'output_rel', 'predecessor_commit', 'predecessor_completed_at', 'predecessor_end_uuid', 'predecessor_task_id', 'project', 'repo', 'request_id', 'route', 'schema', 'session_id', 'sig', 'signal_id', 'spec_sha', 'text_sha'])
const A_INTS = Object.freeze(['issuer_seq'])
const DOMAIN = Object.freeze({ dSig: 'maia.delegation-sig.v1', dDigest: 'maia.delegation-digest.v1', rSig: 'maia.revocation-sig.v1', rDigest: 'maia.revocation-digest.v1', aSig: 'maia.task-approval-sig.v2', aDigest: 'maia.task-approval-digest.v2' })

const HEX64 = /^[0-9a-f]{64}$/
const COMMIT_RE = /^[0-9a-f]{40}$/
const UUID_RE = /^[A-Za-z0-9-]{1,64}$/
// T_c 정규형(§2.11-1): 초 단위 UTC, 밀리초 없음 = handoff-bus.utcNow·wake-auto.endEvidence 의 at 과 같은 형식
const TC_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/
const tcOk = (x) => typeof x === 'string' && TC_RE.test(x) && Number.isFinite(Date.parse(x)) && new Date(Date.parse(x)).toISOString().slice(0, 19) + 'Z' === x
const WIN_RESERVED = /^(CON|PRN|AUX|NUL|COM[0-9¹²³]|LPT[0-9¹²³]|CONIN\$|CONOUT\$)(\..*)?$/i // §2.8 Windows 예약 이름(확장자 붙어도 장치)
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/
const no = (reason) => ({ ok: false, reason })
const isObj = (x) => !!x && typeof x === 'object' && !Array.isArray(x)
const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex')
const tsOf = (x) => { if (typeof x !== 'string' || !ISO_RE.test(x)) return NaN; const t = Date.parse(x); return Number.isFinite(t) && new Date(t).toISOString() === x ? t : NaN }

// ---------------- 엄격 파서: 평면 객체 { key: string | int | [string...] } ----------------
function parseStrict(raw, maxBytes) {
  if (typeof raw !== 'string') return no('parse-type')
  if (Buffer.byteLength(raw, 'utf8') > maxBytes) return no('parse-size')
  let i = 0; const n = raw.length
  const ws = () => { while (i < n && (raw[i] === ' ' || raw[i] === '\n' || raw[i] === '\r' || raw[i] === '\t')) i++ }
  const str = () => {
    if (raw[i] !== '"') throw new Error('parse-expect-string')
    let j = i + 1; let esc = false
    for (; j < n; j++) { const c = raw[j]; if (esc) { esc = false; continue } if (c === '\\') { esc = true; continue } if (c === '"') break }
    if (j >= n) throw new Error('parse-unterminated')
    const v = JSON.parse(raw.slice(i, j + 1)); i = j + 1; return v
  }
  const int = () => {
    const m = /^(0|[1-9][0-9]{0,15})(?![0-9.eE+-])/.exec(raw.slice(i, i + 20)); if (!m) throw new Error('parse-number')
    i += m[0].length; const v = Number(m[0]); if (!Number.isSafeInteger(v)) throw new Error('parse-number'); return v
  }
  try {
    ws(); if (raw[i] !== '{') return no('parse-not-object'); i++
    const out = Object.create(null); const seen = new Set(); ws()
    if (raw[i] === '}') { i++ } else {
      for (;;) {
        ws(); const k = str(); if (seen.has(k)) return no('parse-duplicate-key'); seen.add(k); ws()
        if (raw[i] !== ':') return no('parse-colon'); i++; ws()
        let v
        if (raw[i] === '"') v = str()
        else if (raw[i] === '[') {
          i++; v = []; ws()
          if (raw[i] === ']') { i++ } else {
            for (;;) { ws(); if (raw[i] !== '"') return no('parse-array-type'); v.push(str()); ws(); if (raw[i] === ',') { i++; continue } if (raw[i] === ']') { i++; break } return no('parse-array') }
          }
        } else if (/[0-9]/.test(raw[i] || '')) v = int()
        else return no('parse-value-type') // 객체·불리언·null·음수·부동소수 거부
        out[k] = v; ws()
        if (raw[i] === ',') { i++; continue } if (raw[i] === '}') { i++; break } return no('parse-object')
      }
    }
    ws(); if (i !== n) return no('parse-trailing')
    return { ok: true, value: out }
  } catch (e) { return no(String(e && e.message || 'parse-error').startsWith('parse-') ? e.message : 'parse-error') }
}

// ---------------- 값 규칙 + 정규 직렬화 ----------------
function okString(s) { return typeof s === 'string' && s.length <= LIMITS.MAX_STR && s === s.normalize('NFC') && !/[\u0000-\u001f\u007f]/.test(s) }
function checkShape(obj, fields, arrays, ints) {
  if (!isObj(obj)) return no('shape-object')
  const keys = Object.keys(obj).sort(); const want = [...fields].sort()
  if (keys.length !== want.length || keys.some((k, j) => k !== want[j])) return no('shape-fields')
  for (const f of fields) {
    const v = obj[f]
    if (arrays.includes(f)) {
      if (!Array.isArray(v) || v.length > LIMITS.MAX_ARR || !v.every(okString)) return no('shape-array:' + f)
      for (let j = 1; j < v.length; j++) if (!(v[j - 1] < v[j])) return no('shape-array-order:' + f) // 사전순 정렬 + 중복 없음
    } else if (ints.includes(f)) {
      if (!Number.isSafeInteger(v) || v < 0) return no('shape-int:' + f)
    } else if (!okString(v)) return no('shape-string:' + f)
  }
  return { ok: true }
}
const canon = (domain, fields, obj, withSig) => Buffer.from(JSON.stringify({ domain, v: fields.filter((f) => withSig || f !== 'sig').map((f) => [f, obj[f]]) }), 'utf8')
const digest = (domain, fields, obj) => sha(canon(domain, fields, obj, true))

// ---------------- SSH wire / SSHSIG ----------------
function rd(buf, st) { if (st.o + 4 > buf.length) throw new Error('ssh-short'); const len = buf.readUInt32BE(st.o); st.o += 4; if (len > buf.length - st.o) throw new Error('ssh-short'); const v = buf.subarray(st.o, st.o + len); st.o += len; return v }
const wstr = (b) => { const l = Buffer.alloc(4); l.writeUInt32BE(b.length); return Buffer.concat([l, b]) }
const edKey = (raw32) => crypto.createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: Buffer.from(raw32).toString('base64url') }, format: 'jwk' })
// P-256 비압축 점(0x04‖X‖Y) → 공개키. 곡선 위에 없는 점은 createPublicKey 가 거부한다.
const p256Key = (q) => crypto.createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: q.subarray(1, 33).toString('base64url'), y: q.subarray(33, 65).toString('base64url') }, format: 'jwk' })
const ED_TYPES = new Set(['ssh-ed25519', 'sk-ssh-ed25519@openssh.com']); const EC_TYPES = new Set(['ecdsa-sha2-nistp256', 'sk-ecdsa-sha2-nistp256@openssh.com'])
const isSk = (type) => type.startsWith('sk-')
// SSH 공개키 blob → { type, pk(ed: 32 / ec: 65 비압축 점), application? }
function parseSshPub(blob) {
  const st = { o: 0 }; const type = rd(blob, st).toString('latin1')
  let pk
  if (ED_TYPES.has(type)) { pk = rd(blob, st); if (pk.length !== 32) throw new Error('ssh-pub') }
  else if (EC_TYPES.has(type)) { const curve = rd(blob, st).toString('latin1'); pk = rd(blob, st); if (curve !== 'nistp256' || pk.length !== 65 || pk[0] !== 0x04) throw new Error('ssh-pub') }
  else throw new Error('ssh-pub-type')
  const app = isSk(type) ? rd(blob, st) : undefined
  if (st.o !== blob.length) throw new Error('ssh-pub')
  return app === undefined ? { type, pk } : { type, pk, application: app }
}
// SSH mpint(양수, 정규 인코딩) → 32바이트 고정 길이. ECDSA r·s 용.
function mpint32(b) {
  if (b.length === 0 || b.length > 33 || (b[0] & 0x80)) throw new Error('ssh-sig-int')
  if (b[0] === 0 && (b.length === 1 || !(b[1] & 0x80))) throw new Error('ssh-sig-int')
  const v = b[0] === 0 ? b.subarray(1) : b; if (v.length > 32) throw new Error('ssh-sig-int')
  return Buffer.concat([Buffer.alloc(32 - v.length), v])
}
function ecSig(raw) { const st = { o: 0 }; const r = mpint32(rd(raw, st)); const s = mpint32(rd(raw, st)); if (st.o !== raw.length) throw new Error('ssh-sig-int'); return Buffer.concat([r, s]) }
const sshFpr = (pubBlob) => sha(pubBlob)
// SSHSIG(binary) 검증. 반환 { ok, fpr } — fpr 은 서명에 실린 공개키의 지문. 고정 지문 대조는 호출자.
function verifySshsig(sigB64, message, namespace) {
  try {
    if (typeof sigB64 !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/.test(sigB64) || sigB64.length > 2048) return no('sshsig-encoding')
    const blob = Buffer.from(sigB64, 'base64')
    if (blob.subarray(0, 6).toString('latin1') !== 'SSHSIG') return no('sshsig-magic')
    const st = { o: 6 }; if (blob.length < 10) return no('sshsig-short')
    const ver = blob.readUInt32BE(st.o); st.o += 4; if (ver !== 1) return no('sshsig-version')
    const pubBlob = rd(blob, st); const ns = rd(blob, st).toString('utf8'); const reserved = rd(blob, st); const halg = rd(blob, st).toString('latin1'); const sigBlob = rd(blob, st)
    if (st.o !== blob.length) return no('sshsig-trailing')
    if (ns !== namespace) return no('sshsig-namespace')
    if (reserved.length !== 0) return no('sshsig-reserved')
    if (halg !== 'sha512' && halg !== 'sha256') return no('sshsig-hash')
    const pub = parseSshPub(pubBlob)
    const mh = crypto.createHash(halg).update(message).digest()
    const toSign = Buffer.concat([Buffer.from('SSHSIG', 'latin1'), wstr(Buffer.from(ns, 'utf8')), wstr(reserved), wstr(Buffer.from(halg, 'latin1')), wstr(mh)])
    const s2 = { o: 0 }; const stype = rd(sigBlob, s2).toString('latin1'); const sig = rd(sigBlob, s2)
    const ec = EC_TYPES.has(pub.type)
    if (stype !== pub.type || (!ec && sig.length !== 64)) return no('sshsig-sigtype')
    let signed
    if (!isSk(pub.type)) { if (s2.o !== sigBlob.length) return no('sshsig-sig-trailing'); signed = toSign }
    else {
      if (s2.o + 5 !== sigBlob.length) return no('sshsig-sig-trailing')
      const flags = sigBlob[s2.o]; const counter = sigBlob.subarray(s2.o + 1, s2.o + 5)
      if ((flags & 0x01) !== 0x01) return no('sshsig-no-user-presence') // 하드웨어 키 접촉 없이 만든 서명 거부
      signed = Buffer.concat([crypto.createHash('sha256').update(pub.application).digest(), Buffer.from([flags]), counter, crypto.createHash('sha256').update(toSign).digest()])
    }
    const ok = ec ? crypto.verify('sha256', signed, { key: p256Key(pub.pk), dsaEncoding: 'ieee-p1363' }, ecSig(sig)) : crypto.verify(null, signed, edKey(pub.pk), sig)
    if (!ok) return no('sshsig-invalid')
    return { ok: true, fpr: sshFpr(pubBlob) }
  } catch (e) { return no(String(e && e.message || '').startsWith('ssh') ? 'sshsig-' + e.message : 'sshsig-error') }
}

// ---------------- 철회 원장(§2.6) ----------------
// entries: 원시 문자열 배열(원장 순서). rootFpr: 고정 지문. lastSeen: { seq, head } | null (전달기가 마지막으로 본 머리).
function verifyRevocations(entries, rootFpr, lastSeen) {
  try {
    if (!Array.isArray(entries)) return no('rev-ledger-type')
    if (!HEX64.test(rootFpr || '')) return no('root-fpr-unpinned')
    let head = GENESIS; const revokedDelegations = new Set(); const revokedKeys = new Set(); const heads = [GENESIS]
    for (let k = 0; k < entries.length; k++) {
      const p = parseStrict(entries[k], LIMITS.MAX_REV_BYTES); if (!p.ok) return no('rev-' + p.reason + '@' + (k + 1))
      const r = p.value; const sh = checkShape(r, R_FIELDS, [], R_INTS); if (!sh.ok) return no('rev-' + sh.reason + '@' + (k + 1))
      if (r.schema !== R_SCHEMA) return no('rev-schema@' + (k + 1))
      if (r.seq !== k + 1) return no('rev-seq-gap@' + (k + 1))
      if (r.prev_sha !== head) return no('rev-chain@' + (k + 1))
      if (!Number.isFinite(tsOf(r.at))) return no('rev-time@' + (k + 1))
      if (r.target_type === 'delegation') { if (!ID_RE.test(r.target)) return no('rev-target@' + (k + 1)) }
      else if (r.target_type === 'sub-key') { if (!HEX64.test(r.target)) return no('rev-target@' + (k + 1)) }
      else return no('rev-target-type@' + (k + 1))
      const v = verifySshsig(r.sig, canon(DOMAIN.rSig, R_FIELDS, r), NS.revocation); if (!v.ok) return no('rev-' + v.reason + '@' + (k + 1))
      if (v.fpr !== rootFpr) return no('rev-signer@' + (k + 1))
      ;(r.target_type === 'delegation' ? revokedDelegations : revokedKeys).add(r.target)
      head = digest(DOMAIN.rDigest, R_FIELDS, r); heads.push(head)
    }
    if (lastSeen !== null && lastSeen !== undefined) { // 최초 실행 = null 만. false·0·'' 등은 손상 체크포인트
      if (!isObj(lastSeen)) return no('rev-checkpoint-invalid')
      if (!Number.isSafeInteger(lastSeen.seq) || lastSeen.seq < 0 || !HEX64.test(lastSeen.head || '')) return no('rev-checkpoint-invalid')
      if (entries.length < lastSeen.seq) return no('rev-rollback')
      if (heads[lastSeen.seq] !== lastSeen.head) return no('rev-fork')
    }
    return { ok: true, seq: entries.length, head, heads, revokedDelegations, revokedKeys }
  } catch (e) { return no('rev-error') }
}

// ---------------- 위임서 D(§2.3, §2.7-1~3) ----------------
// o: { rootFpr(고정), rev(verifyRevocations 결과), now(ms) }
function verifyDelegation(raw, o) {
  try {
    if (!o || !HEX64.test(o.rootFpr || '')) return no('root-fpr-unpinned')
    if (!o.rev || o.rev.ok !== true) return no('rev-unverified')
    const p = parseStrict(raw, LIMITS.MAX_D_BYTES); if (!p.ok) return no('d-' + p.reason)
    const d = p.value; const sh = checkShape(d, D_FIELDS, D_ARRAYS, D_INTS); if (!sh.ok) return no('d-' + sh.reason)
    if (d.schema !== D_SCHEMA) return no('d-schema')
    if (!ID_RE.test(d.delegation_id)) return no('d-id')
    if (d.root_key_fpr !== o.rootFpr) return no('d-root-fpr')
    const v = verifySshsig(d.sig, canon(DOMAIN.dSig, D_FIELDS, d), NS.delegation); if (!v.ok) return no('d-' + v.reason)
    if (v.fpr !== o.rootFpr) return no('d-signer')
    // 하위 키: spki 가 Ed25519 이고 지문이 일치
    let sub
    try { sub = crypto.createPublicKey({ key: Buffer.from(d.sub_key_spki, 'base64'), format: 'der', type: 'spki' }) } catch (e) { return no('d-sub-key') }
    if (sub.asymmetricKeyType !== 'ed25519') return no('d-sub-key-type')
    if (sha(sub.export({ type: 'spki', format: 'der' })) !== d.sub_key_fpr) return no('d-sub-fpr')
    // 시간
    const now = o.now; if (!Number.isFinite(now)) return no('d-now'); const is = tsOf(d.issued_at); const ex = tsOf(d.expires_at)
    if (!Number.isFinite(is) || !Number.isFinite(ex) || ex <= is) return no('d-time')
    if (ex - is > LIMITS.MAX_D_MS) return no('d-too-long')
    if (is > now + LIMITS.FUTURE_TOL_MS) return no('d-not-yet')
    if (now >= ex) return no('d-expired')
    // 범위
    if (d.kinds.length === 0) return no('d-kinds-empty')
    for (const k of d.kinds) { const K = KINDS[k]; if (!K) return no('d-kind-unknown'); if (K.l2 !== 'none') return no('d-kind-l2'); if (K.project !== d.project) return no('d-kind-project') }
    if (d.write_globs.length === 0) return no('d-globs-empty')
    for (const g of d.write_globs) if (!globOk(g)) return no('d-glob')
    for (const t of d.deny) if (!DENY_TOKENS.includes(t)) return no('d-deny-token')
    if (l2Rank(d.l2_policy_min) < 0) return no('d-l2-policy')
    if (d.max_tasks < 1 || d.max_tasks > LIMITS.MAX_TASKS) return no('d-max-tasks')
    if (d.max_tasks_per_day < 1 || d.max_tasks_per_day > LIMITS.MAX_TASKS_PER_DAY || d.max_tasks_per_day > d.max_tasks) return no('d-max-per-day')
    // 철회 최신성
    if (!HEX64.test(d.revocation_head_sha)) return no('d-rev-head')
    if (d.revocation_seq > o.rev.seq) return no('d-rev-ahead') // 원장이 D 서명 시점보다 짧다 = 롤백
    if (o.rev.heads[d.revocation_seq] !== d.revocation_head_sha) return no('d-rev-fork')
    if (o.rev.revokedDelegations.has(d.delegation_id)) return no('d-revoked')
    if (o.rev.revokedKeys.has(d.sub_key_fpr)) return no('d-sub-key-revoked')
    return { ok: true, d, sha: digest(DOMAIN.dDigest, D_FIELDS, d), subKey: sub, effectiveDeny: DENY_TOKENS.slice() }
  } catch (e) { return no('d-error') }
}

// ---------------- 쓰기 경로 glob(§2.3) — 정규화 전체는 3단계(§2.8) 몫, 여기서는 형식과 일치만 ----------------
function relOk(p) {
  return typeof p === 'string' && p.length > 0 && p.length <= 256 && !p.startsWith('/') && !/^[A-Za-z]:/.test(p) && !p.includes('\\') && !p.includes(':') && !p.includes('\0') &&
    p.split('/').every((s) => s !== '' && s !== '.' && s !== '..' && !/[. ]$/.test(s) && !/~\d/.test(s) && !WIN_RESERVED.test(s))
}
// glob: '**' 는 구간 전체로만(0개 이상 구간), '*' 는 한 구간 안(구분자 제외). 그 외 문자는 그대로.
function globOk(g) {
  if (typeof g !== 'string' || g.split('/').some((s) => s.includes('**') && s !== '**')) return false
  return relOk(g.split('/').map((s) => (s === '**' ? 'x' : s.replace(/\*/g, 'x'))).join('/')) && !g.split('/').every((s) => s === '**')
}
function globMatch(g, p) {
  const gs = g.split('/'); const ps = p.split('/')
  const segRe = (s) => new RegExp('^' + s.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*') + '$')
  const m = (i, j) => {
    if (i === gs.length) return j === ps.length
    if (gs[i] === '**') { for (let k = j; k <= ps.length; k++) if (m(i + 1, k)) return true; return false }
    return j < ps.length && segRe(gs[i]).test(ps[j]) && m(i + 1, j + 1)
  }
  return m(0, 0)
}

// ---------------- 작업 승인 v2(§2.4, §2.7-4~6) ----------------
// dv: verifyDelegation 결과. o: { now, repo(호출자가 realpath 로 맞춘 문자열) }
function verifyApproval(raw, dv, o) {
  try {
    if (!dv || dv.ok !== true) return no('d-unverified')
    const d = dv.d
    const p = parseStrict(raw, LIMITS.MAX_APP_BYTES); if (!p.ok) return no('a-' + p.reason)
    const a = p.value; const sh = checkShape(a, A_FIELDS, [], A_INTS); if (!sh.ok) return no('a-' + sh.reason)
    if (a.schema !== A_SCHEMA) return no('a-schema')
    if (a.delegation_id !== d.delegation_id || a.delegation_sha !== dv.sha) return no('a-delegation')
    if (a.key_fpr !== d.sub_key_fpr) return no('a-key-fpr')
    if (typeof a.sig !== 'string' || !/^[A-Za-z0-9+/]{86}==$/.test(a.sig)) return no('a-sig-encoding')
    if (!crypto.verify(null, canon(DOMAIN.aSig, A_FIELDS, a), dv.subKey, Buffer.from(a.sig, 'base64'))) return no('a-sig-invalid')
    if (a.project !== d.project || a.route !== d.route) return no('a-scope-project')
    if (a.repo !== d.repo || !o || a.repo !== o.repo) return no('a-scope-repo') // o.repo = 호출자가 realpath 로 맞춘 실제 저장소(필수)
    if (!d.kinds.includes(a.kind)) return no('a-kind')
    const K = KINDS[a.kind]; if (!K || K.l2 !== 'none') return no('a-kind')
    if (l2Rank(a.l2_policy) < 0 || l2Rank(d.l2_policy_min) < 0 || l2Rank(a.l2_policy) < l2Rank(d.l2_policy_min)) return no('a-l2-policy')
    if (a.l2_policy !== 'none') return no('a-l2-unsupported') // §2.9 영수증 계약 전 require-l2 발급 금지
    if (!relOk(a.output_rel)) return no('a-output-path')
    if (!(a.output_rel.startsWith(K.out_dir_rel + '/') && a.output_rel.indexOf('/', K.out_dir_rel.length + 1) === -1)) return no('a-output-kind') // 종류 경계
    if (!d.write_globs.some((g) => globMatch(g, a.output_rel))) return no('a-output-glob') // 위임 경계와 교집합
    const now = o && o.now; const ap = tsOf(a.approved_at); const ex = tsOf(a.expires_at); const dIs = tsOf(d.issued_at); const dEx = tsOf(d.expires_at)
    if (!Number.isFinite(ap) || !Number.isFinite(ex) || ex <= ap) return no('a-time')
    if (ap < dIs) return no('a-before-delegation')
    if (ex > Math.min(ap + LIMITS.MAX_APP_MS, dEx)) return no('a-too-long')
    if (!Number.isFinite(now)) return no('a-now')
    if (ap > now + LIMITS.FUTURE_TOL_MS) return no('a-not-yet')
    if (now >= ex) return no('a-expired')
    if (!HEX64.test(a.candidate_list_sha) || !ID_RE.test(a.candidate_id) || !ID_RE.test(a.signal_id)) return no('a-candidate')
    // 선행 완료 결합·순서·수명(§2.11-1~3). 같은 턴 재확인은 호출자(doc-one)가 트랜스크립트로 한다.
    if (!COMMIT_RE.test(a.predecessor_commit) || !UUID_RE.test(a.predecessor_end_uuid)) return no('a-predecessor')
    if (!tcOk(a.predecessor_completed_at)) return no('a-completed-at-form')
    const tc = Date.parse(a.predecessor_completed_at)
    if (tc > ap + LIMITS.FUTURE_TOL_MS) return no('a-before-completion')
    if (ap - tc > LIMITS.MAX_COMPLETION_AGE_MS) return no('a-completion-stale')
    return { ok: true, a, sha: digest(DOMAIN.aDigest, A_FIELDS, a) }
  } catch (e) { return no('a-error') }
}

// 수량 상한(§2.5). counts: { total, today } — reserved 이상 전부(종결 포함)를 원장이 센 값. 새 1건을 더해도 상한 이하여야 한다.
function quotaOk(d, counts) {
  if (!isObj(d) || !Number.isSafeInteger(d.max_tasks) || !Number.isSafeInteger(d.max_tasks_per_day) || d.max_tasks < 1 || d.max_tasks_per_day < 1) return no('quota-limits')
  if (!isObj(counts) || !Number.isSafeInteger(counts.total) || !Number.isSafeInteger(counts.today) || counts.total < 0 || counts.today < 0) return no('quota-counts')
  if (counts.total + 1 > d.max_tasks) return no('quota-total')
  if (counts.today + 1 > d.max_tasks_per_day) return no('quota-day')
  return { ok: true }
}

// 서명(시험·발급기 전용, 키는 호출자가 준다). R 서명은 이 모듈에 없다(장치에서만).
function signApproval(fields, subPriv) {
  const a = { ...fields, schema: A_SCHEMA }; a.sig = crypto.sign(null, canon(DOMAIN.aSig, A_FIELDS, a), subPriv).toString('base64'); return a
}
const toJson = (fields, obj) => JSON.stringify(Object.fromEntries(fields.map((f) => [f, obj[f]])))

module.exports = { tcOk, LIMITS, NS, GENESIS, DENY_TOKENS, KINDS, D_SCHEMA, D_FIELDS, R_SCHEMA, R_FIELDS, A_SCHEMA, A_FIELDS, DOMAIN, parseStrict, checkShape, canon, digest, verifySshsig, sshFpr, parseSshPub, verifyRevocations, verifyDelegation, verifyApproval, quotaOk, globMatch, globOk, relOk, signApproval, toJson, wstr }
