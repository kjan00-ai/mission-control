#!/usr/bin/env node
// 위키 정리 잔여분 일괄 처리 (2026-12-01, 4·5단계 후속).
//  A. 남은 깨진 링크: T-56b → 작업 페이지 링크(R1 소문자 접미 보완) / 그 외 → 평문(본문·refs) / 평문화하면 Markdown 문법이 살아나는 예시 표기 → 원문을 백틱으로 감쌈
//  B. 작업 페이지 tasks/T-56b.md 생성
//  C. refs 가 문자열 하나인 문서 → 목록으로 바꾸고 원래 값 보존 + 독립 검증 accept 링크 추가
//  D. frontmatter 에 refs·standalone 만 있는 문서(5단계에서 붙임) → 확인 가능한 필수키만 채움(값을 지어내지 않음: 모르면 status: legacy / author: unknown / date: unknown)
// usage: node residual.mjs --census <census.json> [--accepted <s4-accepted.json>] [--apply]
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { tokenize, parseInner, linkTo, plainOf, applyChanges, replayInverse } from './repair-core.mjs'
import { hasMeta } from './repair.mjs'
import { takeSnapshot, applyWrites, sha256 } from './journal.mjs'
const require = createRequire(import.meta.url)
const L = require(path.join(os.homedir(), '.ai-bootstrap', 'wiki-lint.js'))
const V = '/mnt/d/BestConsulting_OS'
const BC = 'best-consulting-hp'
const FM = /^(\uFEFF?)---(\r?\n)([\s\S]*?)\r?\n---(\r?\n|$)/
const a = process.argv.slice(2)
const opt = k => { const i = a.indexOf(k); return i >= 0 ? a[i + 1] : null }
const census = JSON.parse(fs.readFileSync(opt('--census'), 'utf8'))
const index = L.buildIndex(V)
const ids = index.ids.filter(i => /^wiki\//.test(i))
const noMd = s => s.replace(/\.md$/, '')
const base = s => noMd(s).split('/').pop()
const projOf = s => (s.match(/^wiki\/projects\/([^/]+)\//) || [])[1]
const out = new Map() // id → {orig, cur, kinds:[]}
const creates = [], reports = []
const get = id => { if (!out.has(id)) { const t = fs.readFileSync(`${V}/${id}`, 'utf8'); out.set(id, { orig: t, cur: t, kinds: [], changes: [] }) } return out.get(id) }

// B. T-56b 작업 페이지
const T56 = `wiki/projects/${BC}/tasks/T-56b.md`
const t56refs = new Set()
for (const id of ids) if (projOf(id) === BC && !id.includes('/tasks/') && /(^|[^A-Za-z0-9-])T-56b(?![A-Za-z0-9])/.test(fs.readFileSync(`${V}/${id}`, 'utf8'))) t56refs.add(noMd(id))
if (!fs.existsSync(`${V}/${T56}`)) {
  const row = fs.readFileSync('/mnt/d/Projects/Ai-Insight/best-consulting-hp/CLAUDE.md', 'utf8').split('\n').find(l => /^\|\s*T-56b\s*\|/.test(l))
  const title = row ? row.split('|')[2].replace(/~~|\*\*|`/g, '').trim().slice(0, 100) : ''
  creates.push({ id: T56, content: `---\ntype: task-ref\nproject: ${BC}\ndate: 2026-12-01\nstatus: reference\nauthor: claude\nrefs:\n  - "[[wiki/projects/${BC}/_index|${BC}]]"\n---\n\n# T-56b${title ? ' — ' + title : ''}\n\n- 정본: D:\\Projects\\Ai-Insight\\best-consulting-hp\\CLAUDE.md (작업 표 \`| T-56b |\` 행). 진행 상태·결정은 repo 가 정본이고, 이 페이지는 위키 문서들이 같은 작업을 서로 찾도록 만든 색인이다(2026-12-01 위키 정리 잔여분 처리에서 생성 — 4단계 규칙이 소문자 접미 ID 를 못 잡았던 보완).\n\n## 이 작업을 언급한 위키 문서 (${t56refs.size})\n${[...t56refs].sort().map(i => `- [[${i}|${base(i)}]]`).join('\n')}\n` })
}

// A. 남은 깨진 링크
const brokenDocs = [...new Set(census.broken.map(b => b.doc))]
for (const id of brokenDocs) {
  const e = get(id)
  for (const tok of tokenize(e.cur)) {
    const p = parseInner(tok.inner)
    const r = L.resolveLink(index, `${V}/${id}`, p.target)
    if (r.status !== 'broken') continue
    let nw
    if (/^T-56b$/i.test(p.target.split('/').pop()) && projOf(id) === BC) nw = linkTo(tok, noMd(T56))
    else if (tok.embed) { reports.push({ doc: id, kind: 'embed', raw: tok.raw }); continue }
    else if (tok.zone === 'refs') nw = plainOf(tok)
    else if (hasMeta(plainOf(tok)) || /[{}…]/.test(p.target) || /^missing$/i.test(p.target)) nw = '`' + tok.raw + '`'
    else nw = plainOf(tok)
    e.changes.push({ start: tok.start, end: tok.end, old: tok.raw, new: nw })
  }
  if (e.changes.length) { e.cur = applyChanges(e.orig, e.changes); e.kinds.push('A') }
}

// C. refs 스칼라 → 목록 + accept 링크
const accepted = opt('--accepted') ? JSON.parse(fs.readFileSync(opt('--accepted'), 'utf8')) : []
for (const id of ids) {
  const t = fs.readFileSync(`${V}/${id}`, 'utf8'); const m = t.match(FM); if (!m) continue
  const lines = m[3].split(/\r?\n/); const i = lines.findIndex(l => /^refs\s*:\s*"[^"]*"\s*$/.test(l)); if (i < 0) continue
  const e = get(id); if (e.kinds.length) { reports.push({ doc: id, kind: 'C-skip-overlap' }); continue }
  const val = lines[i].replace(/^refs\s*:\s*/, '')
  const acc = (accepted.find(x => x.doc === id) || { links: [] }).links.filter(l => ids.includes(l))
  lines.splice(i, 1, 'refs:', `  - ${val}`, ...acc.map(l => `  - "[[${noMd(l)}|${base(l)}]]"`))
  e.cur = t.replace(m[0], `${m[1]}---${m[2]}${lines.join(m[2])}${m[2]}---${m[4]}`); e.kinds.push('C'); e.cval = val; e.cacc = acc
}

// D. refs·standalone 만 있는 frontmatter → 확인 가능한 필수키 채우기
for (const id of ids) {
  const t = fs.readFileSync(`${V}/${id}`, 'utf8'); const m = t.match(FM); if (!m) continue
  const lines = m[3].split(/\r?\n/)
  const keys = lines.filter(l => /^[A-Za-z_][\w-]*\s*:/.test(l)).map(l => l.split(':')[0].trim())
  if (!keys.length || !keys.every(k => k === 'refs' || k === 'standalone')) continue
  const e = get(id); if (e.kinds.length) { reports.push({ doc: id, kind: 'D-skip-overlap' }); continue }
  const b = base(id)
  const dm = b.match(/(20\d{2})-?(\d{2})-?(\d{2})/)
  const au = (b.match(/(codex|gemini|claude|glm)/i) || [])[1]
  const add = [`type: ${/\/reviews\//.test(id) ? 'review' : 'doc'}`, `project: ${projOf(id) || 'unknown'}`, `date: ${dm ? `${dm[1]}-${dm[2]}-${dm[3]}` : 'unknown'}`, 'status: legacy', `author: ${au ? au.toLowerCase() : 'unknown'}`]
  e.cur = t.replace(m[0], `${m[1]}---${m[2]}${[...add, ...lines].join(m[2])}${m[2]}---${m[4]}`); e.kinds.push('D'); e.dadd = add
}

// 검증
const bodyOf = t => { const m = t.match(FM); return m ? t.slice(m[0].length) : t }
const fmLines = t => { const m = t.match(FM); return m ? m[3].split(/\r?\n/) : [] }
let ok = 0; const bad = []
for (const [id, e] of out) {
  if (!e.kinds.length) continue
  let good = true
  if (e.kinds.includes('A')) good = replayInverse(e.orig, e.cur, e.changes) && e.changes.every(c => c.new === '`' + c.old + '`' || c.new === plainOf({ inner: c.old.slice(2, -2) }) || /^\[\[wiki\/projects\/best-consulting-hp\/tasks\/T-56b(\\?\|)/.test(c.new))
  if (e.kinds.includes('C')) good = good && bodyOf(e.orig) === bodyOf(e.cur) && fmLines(e.orig).filter(l => !/^refs\s*:/.test(l)).every(l => fmLines(e.cur).includes(l)) && fmLines(e.cur).includes(`  - ${e.cval}`)
  if (e.kinds.includes('D')) good = good && bodyOf(e.orig) === bodyOf(e.cur) && fmLines(e.orig).every(l => fmLines(e.cur).includes(l)) && e.dadd.every(l => fmLines(e.cur).includes(l))
  const lb = (L.lint({ path: `${V}/${id}`, content: e.orig }).violations || []), la = (L.lint({ path: `${V}/${id}`, content: e.cur }, { extraExisting: creates.map(c => `${V}/${c.id}`) }).violations || [])
  if (la.some(v => v.severity === 'blocker' && !lb.some(x => x.id === v.id))) good = false
  good ? ok++ : bad.push(id)
}
const tally = {}; for (const e of out.values()) for (const k of e.kinds) tally[k] = (tally[k] || 0) + 1
console.log(JSON.stringify({ files: [...out.values()].filter(e => e.kinds.length).length, tally, linkFixes: [...out.values()].reduce((s, e) => s + e.changes.length, 0), creates: creates.map(c => c.id), ok, bad, reports }, null, 1))
if (a.includes('--apply') && !bad.length) {
  const writes = [...out.entries()].filter(([, e]) => e.kinds.length).map(([id, e]) => ({ path: `${V}/${id}`, content: e.cur, expectBeforeSha: sha256(Buffer.from(e.orig, 'utf8')) }))
  const cw = creates.map(c => ({ path: `${V}/${c.id}`, content: c.content, expectBeforeSha: null }))
  const snap = takeSnapshot('residual', [...cw, ...writes].map(w => w.path))
  const res = applyWrites(snap, [...cw, ...writes])
  console.log(JSON.stringify({ snap, tally: res.reduce((m, r) => (m[r.status] = (m[r.status] || 0) + 1, m), {}), notDone: res.filter(r => r.status !== 'done') }, null, 1))
}
