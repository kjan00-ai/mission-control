#!/usr/bin/env node
// 4단계 R12 — .obsidian/app.json 에 리뷰 아카이브 제외 필터 추가(파일 이동 없음). 저널 스냅샷 경유.
// 검증: userIgnoreFilters 외 키·값 동일, 기존 필터 보존 + 새 항목만 추가.
import fs from 'node:fs'
import { takeSnapshot, applyWrites } from './journal.mjs'
const P = '/mnt/d/BestConsulting_OS/.obsidian/app.json'
const ADD = ['ModuCare', 'StarFollow', 'best-consulting-hp', 'mission-control'].map(p => `wiki/projects/${p}/reviews/_archive/`)
const raw = fs.readFileSync(P, 'utf8')
const cur = JSON.parse(raw)
const before = cur.userIgnoreFilters || []
const next = { ...cur, userIgnoreFilters: [...before, ...ADD.filter(a => !before.includes(a))] }
const out = JSON.stringify(next, null, 2) + (raw.endsWith('\n') ? '\n' : '')
const chk = JSON.parse(out)
for (const k of Object.keys(cur)) if (k !== 'userIgnoreFilters' && JSON.stringify(cur[k]) !== JSON.stringify(chk[k])) throw new Error('다른 키 변경: ' + k)
if (Object.keys(chk).length !== Object.keys(cur).length + (cur.userIgnoreFilters ? 0 : 1)) throw new Error('키 수 불일치')
if (!before.every(b => chk.userIgnoreFilters.includes(b))) throw new Error('기존 필터 유실')
if (process.argv.includes('--dry-run')) { console.log(out); process.exit(0) }
const snap = takeSnapshot('stage4-r12', [P])
console.log(JSON.stringify({ snap, res: applyWrites(snap, [{ path: P, content: out }]) }, null, 1))
