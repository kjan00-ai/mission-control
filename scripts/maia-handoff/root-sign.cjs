#!/usr/bin/env node
// MAIA A4 루트 키 서명 PC 쪽 도구 — 서명 요청 바이트 만들기·휴대폰 서명 붙이기. 사양 §2.1(2안 Android)·§2.10.
//   prepare <d|r> <서명 전 JSON> [출력 폴더]   정규 직렬화 바이트를 <이름>.msg 로 쓰고 요약·SHA-256 앞 8자를 화면에 보인다(휴대폰과 같은 요약 함수).
//   attach  <d|r> <서명 전 JSON> <.sig 파일> <고정 루트 지문 64hex>
//            서명이 그 바이트·namespace·고정 지문에 맞을 때만 sig 를 채운 <이름>.signed.json 을 새로 쓴다(덮어쓰기 없음).
// 이 도구는 키를 만들거나 서명하지 않는다 — 서명은 휴대폰(phone/maia-phone-sign.cjs)에서만.
'use strict'
const fs = require('fs'), path = require('path')
const X = require('./delegation.cjs'); const PH = require('./phone/maia-phone-sign.cjs')
const KIND = { d: { fields: X.D_FIELDS, domain: X.DOMAIN.dSig, ns: X.NS.delegation }, r: { fields: X.R_FIELDS, domain: X.DOMAIN.rSig, ns: X.NS.revocation } }
const no = (reason) => ({ ok: false, reason })

function load(kind, file) {
  const k = KIND[kind]; if (!k) return no('kind')
  let obj; try { obj = JSON.parse(fs.readFileSync(file, 'utf8')) } catch (e) { return no('json') }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return no('json')
  if ('sig' in obj && obj.sig !== '') return no('already-signed')
  const want = k.fields.filter((f) => f !== 'sig'); const keys = Object.keys(obj).filter((f) => f !== 'sig')
  if (keys.length !== want.length || want.some((f) => !(f in obj))) return no('fields')
  return { ok: true, k, obj, msg: X.canon(k.domain, k.fields, obj) }
}
function prepare(kind, file, outDir) {
  const l = load(kind, file); if (!l.ok) return l
  const s = PH.summarize(l.msg)
  const out = path.join(outDir || path.dirname(file), path.basename(file).replace(/\.json$/, '') + '.msg')
  fs.writeFileSync(out, l.msg, { flag: 'wx' })
  return { ok: true, out, h8: s.h8, lines: s.lines }
}
function attach(kind, file, sigFile, rootFpr) {
  const l = load(kind, file); if (!l.ok) return l
  if (!/^[0-9a-f]{64}$/.test(rootFpr || '')) return no('root-fpr')
  const arm = fs.readFileSync(sigFile, 'utf8'); const m = arm.match(/-----BEGIN SSH SIGNATURE-----([\s\S]*?)-----END SSH SIGNATURE-----/); if (!m) return no('sig-armor')
  const b64 = m[1].replace(/\s+/g, '')
  const v = X.verifySshsig(b64, l.msg, l.k.ns); if (!v.ok) return no(v.reason)
  if (v.fpr !== rootFpr) return no('signer-not-pinned-root')
  const signed = { ...l.obj, sig: b64 }; const raw = X.toJson(l.k.fields, signed)
  if (!X.canon(l.k.domain, l.k.fields, JSON.parse(raw)).equals(l.msg)) return no('roundtrip')
  const out = file.replace(/\.json$/, '') + '.signed.json'; fs.writeFileSync(out, raw + '\n', { flag: 'wx' })
  return { ok: true, out }
}
if (require.main === module) {
  const [cmd, ...a] = process.argv.slice(2); let r
  try {
    if (cmd === 'prepare') { r = prepare(a[0], a[1], a[2]); if (r.ok) console.log(r.lines.join('\n') + '\n\n요청 파일: ' + r.out + '\n(이 PC 화면은 참고용) 휴대폰에서 이 파일로 sign 을 실행하고, 휴대폰 화면의 모든 필드를 직접 읽어 의도한 내용일 때만 휴대폰 화면의 8자를 입력하세요.') }
    else if (cmd === 'attach') { r = attach(a[0], a[1], a[2], a[3]); if (r.ok) console.log('검증 통과 — 서명본: ' + r.out) }
    else r = no('usage: prepare <d|r> <json> [dir] | attach <d|r> <json> <sig> <rootFpr>')
  } catch (e) { r = no(e.code || e.message) }
  if (!r.ok) { console.error('거부: ' + r.reason); process.exit(1) }
}
module.exports = { prepare, attach, load }
