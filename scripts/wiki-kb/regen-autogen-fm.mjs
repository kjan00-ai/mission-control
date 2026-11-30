#!/usr/bin/env node
// 생성 문서 frontmatter 보정 1회 적용 — 생성기가 다음 실행 때 할 변환(wiki-lint finalizeAutogen)을 지금 그대로 적용한다.
// 배경: C6 생성기는 전부 finalizeAutogen 을 거치지만(1단계 Task 4), 일일 배치가 그 전(10-29)에 마지막으로 돌아
//       기존 출력에는 refs 가 없다. 생성기 코드 변경 없음.
// 검증: 본문 바이트 동일 + 원본 frontmatter 줄이 새 frontmatter 에 그대로 남음(date 정규화 줄 제외) + refs 실재 + 검사기 blocker·important 0.
// usage: node regen-autogen-fm.mjs --list <files.txt> [--apply]
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { takeSnapshot, applyWrites } from './journal.mjs'
const require = createRequire(import.meta.url)
const L = require(path.join(os.homedir(), '.ai-bootstrap', 'wiki-lint.js'))
const FM = /^(﻿?)---(\r?\n)([\s\S]*?)\r?\n---(\r?\n|$)/
const a = process.argv.slice(2)
const files = fs.readFileSync(a[a.indexOf('--list') + 1], 'utf8').split('\n').filter(Boolean)
const writes = [], bad = []
for (const f of files) {
  const o = fs.readFileSync(f, 'utf8')
  const u = L.finalizeAutogen(f, o, 'wiki-kb-regen')
  const mo = o.match(FM), mu = u.match(FM)
  const ok = mo && mu && o.slice(mo[0].length) === u.slice(mu[0].length)
    && mo[3].split(/\r?\n/).every(l => mu[3].split(/\r?\n/).includes(l) || /^date:\s*\d{8}\s*$/.test(l))
    && /refs:\s*\["\[\[wiki\/projects\/[^|\]]+\|/.test(mu[3])
    && !(L.lint({ path: f, content: u }, { extraExisting: [f] }).violations || []).some(v => v.severity === 'blocker' || v.severity === 'important')
  if (!ok) { bad.push(f); continue }
  if (u !== o) writes.push({ path: f, content: u })
}
console.log(JSON.stringify({ files: files.length, toWrite: writes.length, verifyFail: bad }, null, 1))
if (a.includes('--apply') && !bad.length) {
  const snap = takeSnapshot('stage5-autogen-fm', writes.map(w => w.path))
  const res = applyWrites(snap, writes)
  console.log(JSON.stringify({ snap, tally: res.reduce((m, r) => (m[r.status] = (m[r.status] || 0) + 1, m), {}) }, null, 1))
}
