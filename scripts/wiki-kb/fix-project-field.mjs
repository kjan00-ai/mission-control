#!/usr/bin/env node
// frontmatter `project:` 정정 (2026-12-01) — L2 엔진이 project 를 'mission-control' 로 고정해 쓰던 버그(C-2 에서 수정)의 기존 흔적.
// 대상: wiki/projects/{p}/ 아래(p ≠ mission-control) 문서 중 frontmatter 의 `project: mission-control` 줄.
// 변경: 그 한 줄만 `project: {p}` 로(폴더 이름 = 프로젝트). 검증: 바뀐 줄이 정확히 그 한 줄 + 나머지 바이트 동일.
// usage: node fix-project-field.mjs [--apply]
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { takeSnapshot, applyWrites, sha256 } from './journal.mjs'
const require = createRequire(import.meta.url)
const L = require(path.join(os.homedir(), '.ai-bootstrap', 'wiki-lint.js'))
const V = '/mnt/d/BestConsulting_OS'
const FM = /^(﻿?---\r?\n)([\s\S]*?)(\r?\n---(\r?\n|$))/
const idx = L.buildIndex(V)
const writes = [], bad = [], by = {}
for (const id of idx.ids) {
  const m = id.match(/^wiki\/projects\/([^/]+)\//); if (!m || m[1] === 'mission-control') continue
  const p = m[1], abs = `${V}/${id}`
  const o = fs.readFileSync(abs, 'utf8'); const f = o.match(FM); if (!f) continue
  const lines = f[2].split(/(\r?\n)/) // 줄바꿈 보존
  const i = lines.findIndex(l => /^project:\s*mission-control\s*$/.test(l)); if (i < 0) continue
  lines[i] = `project: ${p}`
  const u = f[1] + lines.join('') + f[3] + o.slice(f[0].length)
  // 검증: 줄 단위로 정확히 한 줄만 다르고 그 줄이 project 줄
  const a = o.split('\n'), b = u.split('\n')
  const diff = a.map((x, k) => x !== b[k] ? k : -1).filter(k => k >= 0)
  if (a.length !== b.length || diff.length !== 1 || !/^project:\s*mission-control\s*\r?$/.test(a[diff[0]]) || b[diff[0]].replace(/\r$/, '') !== `project: ${p}`) { bad.push(id); continue }
  writes.push({ path: abs, content: u, expectBeforeSha: sha256(Buffer.from(o, 'utf8')) }); by[p] = (by[p] || 0) + 1
}
console.log(JSON.stringify({ toFix: writes.length, byProject: by, verifyFail: bad }, null, 1))
if (process.argv.includes('--apply') && !bad.length) {
  const snap = takeSnapshot('project-field', writes.map(w => w.path))
  const res = applyWrites(snap, writes)
  console.log(JSON.stringify({ snap, tally: res.reduce((m, r) => (m[r.status] = (m[r.status] || 0) + 1, m), {}), notDone: res.filter(r => r.status !== 'done').slice(0, 5) }, null, 1))
}
