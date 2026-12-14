#!/usr/bin/env node
'use strict'
// 실증 1회 장전: run/(0700) 에 고정 파일 2개(TOKEN)와 ARM(0600)을 만든다. 프롬프트·명령 입력 없음.
// 이미 장전·발송·결과 흔적이 있으면 거부(반복 실행 금지 — 다시 하려면 대표님이 run/ 을 직접 옮긴다).
const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const P = require('./adapter.cjs')

function arm(root, nowMs) {
  try { fs.mkdirSync(root, { mode: 0o700 }) } catch (e) { if (e.code !== 'EEXIST') return { ok: false, reason: 'root-uncreatable' } }
  const s = fs.lstatSync(root)
  if (!s.isDirectory() || s.uid !== process.getuid()) return { ok: false, reason: 'root-invalid' }
  fs.chmodSync(root, 0o700)
  const used = fs.readdirSync(root).filter((n) => n !== 'fixtures')
  if (used.length) return { ok: false, reason: 'already-used:' + used.join(',') }
  const run_id = crypto.randomBytes(6).toString('hex')
  fs.mkdirSync(path.join(root, 'fixtures'), { mode: 0o700, recursive: true })
  for (const n of [1, 2]) {
    const f = P.fixtureOf(root, n)
    try { fs.unlinkSync(f) } catch (e) {}
    fs.writeFileSync(f, `RUN=${run_id}\nTOKEN=${crypto.randomBytes(8).toString('hex')}\n`, { mode: 0o600, flag: 'wx' })
  }
  fs.writeFileSync(path.join(root, 'ARM'), JSON.stringify({ schema: P.ARM_SCHEMA, run_id, armed_at: new Date(nowMs).toISOString() }) + '\n', { mode: 0o600, flag: 'wx' })
  return { ok: true, run_id, root }
}
module.exports = { arm }
if (require.main === module) {
  const r = arm(P.DEFAULT_ROOT, Date.now())
  console.log(JSON.stringify(r)); process.exit(r.ok ? 0 : 1)
}
