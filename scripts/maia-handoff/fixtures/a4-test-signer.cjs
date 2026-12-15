'use strict'
// 시험 전용: MAIA-A4 루트 키(SSHSIG ssh-ed25519) 합성 서명기·위임서·철회 원장·승인 v2 생성. 운영 코드에서 require 금지(키를 호출자가 만든다).
// delegation.test.cjs 의 jsSshsig 와 같은 구현(그 시험은 ssh-keygen -Y verify 로 이 형식을 역검증한다).
const crypto = require('crypto')
const X = require('../delegation.cjs')

const rawPk = (priv) => Buffer.from(crypto.createPublicKey(priv).export({ format: 'jwk' }).x, 'base64url')
const pubBlob = (priv) => Buffer.concat([X.wstr(Buffer.from('ssh-ed25519')), X.wstr(rawPk(priv))])
function jsSshsig(priv, message, ns) {
  const pb = pubBlob(priv); const mh = crypto.createHash('sha512').update(message).digest()
  const toSign = Buffer.concat([Buffer.from('SSHSIG'), X.wstr(Buffer.from(ns)), X.wstr(Buffer.alloc(0)), X.wstr(Buffer.from('sha512')), X.wstr(mh)])
  const sigBlob = Buffer.concat([X.wstr(Buffer.from('ssh-ed25519')), X.wstr(crypto.sign(null, toSign, priv))])
  const ver = Buffer.alloc(4); ver.writeUInt32BE(1)
  return Buffer.concat([Buffer.from('SSHSIG'), ver, X.wstr(pb), X.wstr(Buffer.from(ns)), X.wstr(Buffer.alloc(0)), X.wstr(Buffer.from('sha512')), X.wstr(sigBlob)]).toString('base64')
}

// 새 시험 신뢰 체인: 루트 R, 하위 키 Kp. 반환 객체로 D·철회·승인을 만든다.
function chain() {
  const R = crypto.generateKeyPairSync('ed25519').privateKey
  const KP = crypto.generateKeyPairSync('ed25519')
  const spki = KP.publicKey.export({ type: 'spki', format: 'der' })
  const c = { R, KP, rootFpr: X.sshFpr(pubBlob(R)), subFpr: crypto.createHash('sha256').update(spki).digest('hex'), subSpki: spki.toString('base64') }
  c.delegation = (over) => {
    const d = Object.assign({ schema: X.D_SCHEMA, delegation_id: 'D-MC-TEST-01', project: 'MC', route: 'MC_DESKTOP', repo: '/nonexistent', root_key_fpr: c.rootFpr,
      sub_key_fpr: c.subFpr, sub_key_spki: c.subSpki, kinds: ['mc-doc-one-v1'], write_globs: ['docs/multiagent/reports/doc-one/*.md'], deny: ['push'],
      max_tasks: 20, max_tasks_per_day: 5, l2_policy_min: 'none', revocation_seq: 0, revocation_head_sha: X.GENESIS, policy_version: 1,
      issued_at: new Date(Date.now() - 3600e3).toISOString(), expires_at: new Date(Date.now() + 6 * 86400e3).toISOString() }, over || {})
    d.sig = jsSshsig(R, X.canon(X.DOMAIN.dSig, X.D_FIELDS, d), X.NS.delegation)
    return X.toJson(X.D_FIELDS, d)
  }
  // specs: [[target_type, target], ...] → 원시 문자열 배열
  c.revocations = (specs, at) => {
    const out = []; let prev = X.GENESIS
    ;(specs || []).forEach(([t, g], k) => {
      const r = { schema: X.R_SCHEMA, seq: k + 1, prev_sha: prev, target_type: t, target: g, reason: 'test', at: at || new Date(Date.now() - 3600e3).toISOString() }
      r.sig = jsSshsig(R, X.canon(X.DOMAIN.rSig, X.R_FIELDS, r), X.NS.revocation)
      out.push(X.toJson(X.R_FIELDS, r)); prev = X.digest(X.DOMAIN.rDigest, X.R_FIELDS, r)
    })
    return out
  }
  c.approve = (fields, key) => X.toJson(X.A_FIELDS, X.signApproval(fields, key || KP.privateKey))
  return c
}
module.exports = { jsSshsig, pubBlob, chain }
