#!/usr/bin/env node
// 시험용 termux-keystore 대역. 환경: FAKE_KS_DIR(키 저장), FAKE_KS_FMT(raw|b64 서명 출력), FAKE_KS_COORD(hex|b64 좌표), FAKE_KS_LOG(인자 기록), FAKE_KS_WRONG(다른 키로 서명)
'use strict'
const fs = require('fs'), path = require('path'), crypto = require('crypto')
const dir = process.env.FAKE_KS_DIR; const a = process.argv.slice(2)
if (process.env.FAKE_KS_LOG) fs.appendFileSync(process.env.FAKE_KS_LOG, JSON.stringify(a) + '\n')
const kf = (al) => path.join(dir, al + '.pem')
if (a[0] === 'generate') { const k = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey; fs.writeFileSync(kf(a[1]), k.export({ type: 'pkcs8', format: 'pem' })); process.exit(0) }
if (a[0] === 'list') {
  const out = fs.readdirSync(dir).filter((f) => f.endsWith('.pem')).map((f) => {
    const j = crypto.createPublicKey(fs.readFileSync(path.join(dir, f))).export({ format: 'jwk' })
    const c = (v) => process.env.FAKE_KS_COORD === 'b64' ? Buffer.from(v, 'base64url').toString('base64') : BigInt('0x' + Buffer.from(v, 'base64url').toString('hex')).toString(16)
    return { alias: f.slice(0, -4), algorithm: 'EC', size: 256, curve: 'secp256r1', x: c(j.x), y: c(j.y) }
  })
  process.stdout.write(JSON.stringify(out)); process.exit(0)
}
if (a[0] === 'sign') {
  const data = fs.readFileSync(0); const key = process.env.FAKE_KS_WRONG ? crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey : fs.readFileSync(kf(a[1]))
  const sig = crypto.sign('sha256', data, { key, dsaEncoding: 'der' })
  process.stdout.write(process.env.FAKE_KS_FMT === 'b64' ? sig.toString('base64') + '\n' : sig); process.exit(0)
}
process.stderr.write('unknown'); process.exit(2)
