#!/usr/bin/env node
// 위키 링크 전수 실측(읽기 전용) — 4단계 계획·드라이런의 기준 수치.
// 판정은 1단계 검사기(~/.ai-bootstrap/wiki-lint.js)의 resolveLink 를 그대로 쓴다(수복기와 검사기가 같은 판정).
// 사용: node link-census.mjs [--root /mnt/d/BestConsulting_OS] [--json out.json] [--memdir <dir> ...]
import { createRequire } from 'node:module'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'

const require = createRequire(import.meta.url)
const lint = require(path.join(os.homedir(), '.ai-bootstrap', 'wiki-lint.js'))

const args = process.argv.slice(2)
const opt = (k, d) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : d }
const ROOT = opt('--root', process.env.MAIA_WIKI_ROOT || '/mnt/d/BestConsulting_OS')
const OUT = opt('--json', null)
const MEMDIRS = args.flatMap((a, i) => (a === '--memdir' ? [args[i + 1]] : []))

const index = lint.buildIndex(ROOT)
const wikiIds = index.ids.filter(id => /^wiki\//.test(id))

// 메모리 이름(파일 basename) 집합 — 3번 규칙(메모리 이름 링크) 판정용
const memNames = new Set()
for (const d of MEMDIRS) { try { for (const f of fs.readdirSync(d)) if (f.endsWith('.md') && f !== 'MEMORY.md') memNames.add(f.replace(/\.md$/, '').toLowerCase()) } catch (e) {} }

// 느슨한 키: 공백·밑줄·하이픈·점 차이와 날짜 구분자 차이를 무시 (4.1 자동 해석 후보)
const looseKey = s => String(s).normalize('NFC').toLowerCase().replace(/\.md$/, '').split('/').pop()
  .replace(/(\d{4})[-_.]?(\d{2})[-_.]?(\d{2})/g, '$1$2$3').replace(/[\s_\-.]+/g, '')
const byLoose = new Map()
for (const id of index.ids) { const k = looseKey(id); if (!byLoose.has(k)) byLoose.set(k, []); byLoose.get(k).push(id) }

const TASK_RE = /^(T|DL|WB)-\d+[a-z]?$/i
const now = Date.now()
const docs = []
const counts = {}
const bump = k => { counts[k] = (counts[k] || 0) + 1 }
const broken = []

for (const id of wikiIds) {
  const abs = ROOT + '/' + id
  let txt
  try { txt = fs.readFileSync(abs, 'utf8') } catch (e) { continue }
  const st = fs.statSync(abs)
  const { fm, body } = (() => { const r = lint.splitFrontmatter(txt); return { fm: r.frontmatter ?? r.fm ?? '', body: r.body ?? txt } })()
  const links = lint.extractLinks(txt)
  let okLinks = 0
  for (const l of links) {
    const r = lint.resolveLink(index, abs, l.target)
    if (r.status === 'out') continue
    bump('link:' + r.status)
    if (r.status === 'ok') { if (r.path !== lint.normalizePath(abs) && l.target) okLinks++; continue }
    const t = l.target
    const base = t.split('/').pop()
    let cls
    if (r.status === 'ambiguous') cls = 'ambiguous'
    else if (TASK_RE.test(base)) cls = 'task-id'
    else if (memNames.has(base.toLowerCase())) cls = 'memory-name'
    else {
      const lc = byLoose.get(looseKey(t)) || []
      cls = lc.length === 1 ? 'loose-single' : lc.length > 1 ? 'loose-multi' : 'no-candidate'
    }
    bump('broken:' + cls)
    broken.push({ doc: id, target: t, cls, cands: r.candidates || (byLoose.get(looseKey(t)) || []).slice(0, 3), recent: (now - st.mtimeMs) < 30 * 864e5 })
  }
  docs.push({ id, links: links.length, okLinks, mtime: st.mtimeMs })
}

const project = id => (id.match(/^wiki\/projects\/([^/]+)\//) || [, id.split('/')[1]])[1]
const isReview = id => /\/reviews\//.test(id)
const zero = docs.filter(d => d.okLinks === 0 && !/\/(_index|log)\.md$/.test(d.id))
const brokenDocs = new Set(broken.map(b => b.doc))
const topTargets = Object.entries(broken.filter(b => b.cls === 'no-candidate').reduce((m, b) => (m[b.target] = (m[b.target] || 0) + 1, m), {})).sort((a, b) => b[1] - a[1]).slice(0, 25)
const perProj = {}
for (const b of broken) { const p = project(b.doc); perProj[p] = perProj[p] || {}; perProj[p][b.cls] = (perProj[p][b.cls] || 0) + 1 }

const summary = {
  root: ROOT, at: new Date().toISOString(), docs: docs.length, memNames: memNames.size,
  counts, brokenTotal: broken.length, brokenDocs: brokenDocs.size,
  brokenRecent30d: broken.filter(b => b.recent).length,
  zeroLinkDocs: zero.length, zeroLinkKnowledge: zero.filter(d => !isReview(d.id)).length, zeroLinkReviews: zero.filter(d => isReview(d.id)).length,
  perProject: perProj, topNoCandidateTargets: topTargets,
  samples: Object.fromEntries(['loose-single', 'loose-multi', 'task-id', 'memory-name', 'ambiguous', 'no-candidate'].map(c => [c, broken.filter(b => b.cls === c).slice(0, 6)])),
}
console.log(JSON.stringify(summary, null, 1))
if (OUT) fs.writeFileSync(OUT, JSON.stringify({ summary, broken, zero: zero.map(d => d.id) }, null, 1))
