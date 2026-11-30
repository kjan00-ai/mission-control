#!/usr/bin/env node
// C-1 — 허브와 끊긴 그래프 연결 요소마다 문서 1개의 refs 에 프로젝트 허브 링크 1개 추가 (2026-12-01).
// 프로젝트 판정 = 파일 경로(wiki/projects/{p}/…). frontmatter project 는 쓰지 않는다(옛 L2 의 MC 고정 버그).
// 대표 문서 = 요소 안 최신 L2 집계(-l2-aggregation-) → 없으면 원문 아닌 문서 → 없으면 이름순 첫 문서.
// usage: node island-link.mjs plan --out <dir> | (적용은 repair.mjs apply 로 — 같은 plan.json 형식)
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { addRefs, verifyRefsAdd } from './refs-core.mjs'
import { sha256 } from './journal.mjs'
const require = createRequire(import.meta.url)
const L = require(path.join(os.homedir(), '.ai-bootstrap', 'wiki-lint.js'))
const V = process.env.WIKI_KB_VAULT || '/mnt/d/BestConsulting_OS'

export function components(index) {
  const ids = index.ids.filter(i => /^wiki\//.test(i)).map(i => i.replace(/\.md$/, ''))
  const key = i => i.toLowerCase()
  const orig = new Map(ids.map(i => [key(i), i]))
  const adj = new Map(ids.map(i => [key(i), new Set()]))
  for (const id of ids) {
    let t; try { t = fs.readFileSync(`${V}/${id}.md`, 'utf8') } catch (e) { continue }
    for (const l of L.extractLinks(t)) {
      if (!l.target) continue
      const r = L.resolveLink(index, `${V}/${id}.md`, l.target)
      if (r.status !== 'ok') continue
      const k = key(r.path); if (!adj.has(k) || k === key(id)) continue
      adj.get(key(id)).add(k); adj.get(k).add(key(id))
    }
  }
  const seen = new Set(), comps = []
  for (const k of adj.keys()) {
    if (seen.has(k)) continue
    const st = [k], c = []; seen.add(k)
    while (st.length) { const x = st.pop(); c.push(orig.get(x)); for (const y of adj.get(x)) if (!seen.has(y)) { seen.add(y); st.push(y) } }
    comps.push(c)
  }
  return comps.sort((a, b) => b.length - a.length)
}

export const isHub = id => L.isHubPath(id + '.md')
export function pickRep(c) {
  const s = [...c].sort()
  const agg = s.filter(x => /-l2-aggregation-/.test(x)).sort().pop()
  return agg || s.find(x => !/-l2-(codex|gemini|claude|glm)-\d{8}-\d{6}-r\d+$/.test(x)) || s[0]
}

function main() {
  const a = process.argv.slice(2)
  const out = a[a.indexOf('--out') + 1]
  const index = L.buildIndex(V)
  const comps = components(index)
  const files = [], reports = []
  for (const c of comps) {
    if (c.some(isHub)) continue
    const rep = pickRep(c)
    const p = (rep.match(/^wiki\/projects\/([^/]+)\//) || [])[1]
    if (!p) { reports.push({ rep, size: c.length, kind: 'outside-projects' }); continue }
    const hub = `wiki/projects/${p}/${p}`
    if (!fs.existsSync(`${V}/${hub}.md`)) { reports.push({ rep, size: c.length, kind: 'no-hub', project: p }); continue }
    const o = fs.readFileSync(`${V}/${rep}.md`, 'utf8')
    const links = [`[[${hub}|${p}]]`]
    let u; try { u = addRefs(o, links) } catch (e) { reports.push({ rep, size: c.length, kind: 'refs-format', detail: e.message.slice(0, 80) }); continue }
    if (!verifyRefsAdd(o, u, links)) { reports.push({ rep, kind: 'verify-fail' }); continue }
    files.push({ id: `${rep}.md`, sha: sha256(Buffer.from(o, 'utf8')), refs: links, standalone: false, rule: 'C1', why: `component-size-${c.length}` })
  }
  const pl = { stage: 'hub-c1', at: new Date().toISOString(), rules: ['C1'], files, creates: [], reports }
  const txt = JSON.stringify(pl, null, 1)
  fs.mkdirSync(out, { recursive: true }); fs.writeFileSync(path.join(out, 'plan.json'), txt)
  const rep = {}; for (const r of reports) rep[r.kind] = (rep[r.kind] || 0) + 1
  console.log(JSON.stringify({ components: comps.length, withHub: comps.filter(c => c.some(isHub)).length, islands: comps.filter(c => !c.some(isHub)).length, toLink: files.length, reports: rep, planSha: sha256(Buffer.from(txt, 'utf8')) }, null, 1))
}
if (import.meta.url === `file://${process.argv[1]}`) main()
