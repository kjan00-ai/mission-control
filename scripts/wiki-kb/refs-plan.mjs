#!/usr/bin/env node
// 5단계 계획기 — S1(생성 문서 사슬)·S3(옛 L2 리뷰)·S5(refs 안 깨진 항목 평문화) 드라이런 + S4 후보 풀.
// 계획: D:\BestConsulting_OS\wiki\projects\mission-control\dev-tasks\2026-12-01-wiki-kb-stage5-plan.md
// usage: node refs-plan.mjs --zero <census.json> --out <dir> [--s4-accepted <accepted.json>]
//   출력: <dir>/plan.json (repair.mjs apply 형식: files[].refs / files[].changes) · <dir>/s4-pool.json
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { createRequire } from 'node:module'
import { tokenize, parseInner, plainOf } from './repair-core.mjs'
import { addRefs, verifyRefsAdd } from './refs-core.mjs'
import { sha256 } from './journal.mjs'

const require = createRequire(import.meta.url)
const L = require(path.join(os.homedir(), '.ai-bootstrap', 'wiki-lint.js'))
const VAULT = process.env.WIKI_KB_VAULT || '/mnt/d/BestConsulting_OS'
const noMd = id => id.replace(/\.md$/i, '')
const baseOf = id => noMd(id).split('/').pop()
const projOf = id => (id.match(/^wiki\/projects\/([^/]+)\//) || [])[1] || null
const link = id => `[[${noMd(id)}|${baseOf(id)}]]`
const GEN_PERRUN = /\/(digests|trust)\/C6-[A-Z]+-\d{8}-\d{10,}\.md$/
const GEN_ANY = /\/(digests|trust|evidence|labels|eligibility|rollbacks)\//
const _t = new Map()
const read = id => { if (!_t.has(id)) _t.set(id, fs.readFileSync(`${VAULT}/${id}`, 'utf8')); return _t.get(id) }

export function reviewPrefix(b) {
  return b.replace(/[-_](l\d+[-_].*|codex.*|gemini.*|claude.*|glm.*|tech-review.*|ux-review.*|review.*)$/i, '')
}

function main() {
  const a = process.argv.slice(2)
  const opt = k => { const i = a.indexOf(k); return i >= 0 ? a[i + 1] : null }
  const census = JSON.parse(fs.readFileSync(opt('--zero'), 'utf8'))
  const out = opt('--out'); fs.mkdirSync(out, { recursive: true })
  const index = L.buildIndex(VAULT)
  const ids = index.ids.filter(i => /^wiki\//.test(i))
  const exists = new Set(ids.map(i => i.toLowerCase()))
  const zero = census.zero.filter(id => exists.has(id.toLowerCase()))
  const idxOf = p => ids.find(i => i.toLowerCase() === `wiki/projects/${p}/_index.md`.toLowerCase())
  const files = [], reports = [], pool = []

  const pushRefs = (id, links, standalone, rule, why) => {
    const orig = read(id)
    // 중복 제거(L2 945ce6bb): frontmatter 에 이미 같은 대상(경로·basename)이 있으면 넣지 않는다 → 재실행 안전
    const fmText = (orig.match(/^\uFEFF?---\r?\n([\s\S]*?)\r?\n---/) || [, ''])[1].toLowerCase()
    links = links.filter(l => { const t = l.slice(2, l.indexOf('|')).toLowerCase(); return !fmText.includes(`[[${t}`) && !fmText.includes(`[[${t.split('/').pop()}]]`) && !fmText.includes(`[[${t.split('/').pop()}|`) })
    if (!links.length && !standalone) { reports.push({ doc: id, rule, kind: 'already-present' }); return }
    let upd
    try { upd = addRefs(orig, links, { standalone }) } catch (e) { reports.push({ doc: id, rule, kind: 'refs-format-unsupported', detail: e.message.slice(0, 120) }); return }
    if (!verifyRefsAdd(orig, upd, links)) { reports.push({ doc: id, rule, kind: 'verify-fail' }); return }
    files.push({ id, sha: sha256(Buffer.from(orig, 'utf8')), refs: links, standalone, rule, why })
  }

  // S1 — 실행마다 새로 생기는 생성 문서: 같은 폴더·같은 접두의 직전 실행 문서
  for (const id of zero.filter(i => GEN_PERRUN.test(i))) {
    const dir = id.slice(0, id.lastIndexOf('/') + 1)
    const pre = baseOf(id).replace(/-\d{8}-\d+$/, '')
    const sib = ids.filter(i => i.startsWith(dir) && baseOf(i).startsWith(pre + '-')).sort((x, y) => Number(baseOf(x).split('-').pop()) - Number(baseOf(y).split('-').pop()))
    const k = sib.indexOf(id)
    if (k > 0) pushRefs(id, [link(sib[k - 1])], false, 'S1', 'prev-run')
    else { const ix = idxOf(projOf(id)); if (ix) pushRefs(id, [link(ix)], true, 'S1', 'first-run') }
  }
  // S2 — 덮어쓰는 생성 문서: 보고만
  for (const id of zero.filter(i => GEN_ANY.test(i) && !GEN_PERRUN.test(i))) reports.push({ doc: id, rule: 'S2', kind: 'overwritten-by-generator' })

  // S3 — 옛 형식 L2 리뷰
  const zeroReviews = zero.filter(i => /\/reviews\//.test(i))
  const projDocs = new Map()
  for (const id of ids) { const p = projOf(id); if (!p) continue; const arr = projDocs.get(p) || []; arr.push(id); projDocs.set(p, arr) }
  for (const id of zeroReviews) {
    const p = projOf(id), b = baseOf(id)
    const mentions = (projDocs.get(p) || []).filter(o => o !== id && !/\/reviews\/l2\//.test(o) && read(o).includes(b)).slice(0, 3)
    const pre = reviewPrefix(b)
    const dir = id.slice(0, id.lastIndexOf('/') + 1)
    const sibs = pre && pre !== b ? ids.filter(o => o !== id && o.startsWith(dir) && reviewPrefix(baseOf(o)) === pre).slice(0, 3) : []
    const links = [...new Set([...mentions, ...sibs])].slice(0, 4).map(link)
    if (links.length) pushRefs(id, links, false, 'S3', mentions.length ? 'mentioned-by' : 'siblings')
    else reports.push({ doc: id, rule: 'S3', kind: 'unresolved' }) // standalone 단정 금지(L2 447a591f) — 변경 없이 보고
  }

  // S4 — 독립 검증에서 accept 된 링크만(풀 안 후보라 실재 보장, 그래도 다시 확인)
  if (opt('--s4-accepted')) {
    for (const e of JSON.parse(fs.readFileSync(opt('--s4-accepted'), 'utf8'))) {
      const ok = (e.links || []).filter(t => exists.has(t.toLowerCase()))
      if (ok.length) pushRefs(e.doc, ok.map(link), false, 'S4', 'verified')
      else reports.push({ doc: e.doc, rule: 'S4', kind: 'no-accepted' })
    }
  }

  // S5 — refs 안 깨진 항목 평문화(전 위키 문서 대상)
  for (const id of ids) {
    const t = read(id)
    if (!/^\uFEFF?---/.test(t)) continue
    const changes = []
    for (const tok of tokenize(t)) {
      if (tok.zone !== 'refs') continue
      const r = L.resolveLink(index, `${VAULT}/${id}`, parseInner(tok.inner).target)
      if (r.status !== 'broken') continue
      changes.push({ start: tok.start, end: tok.end, old: tok.raw, new: plainOf(tok), rule: 'S5' })
    }
    if (changes.length) {
      const f = files.find(x => x.id === id)
      if (f) reports.push({ doc: id, rule: 'S5', kind: 'also-refs-add-deferred' }) // 같은 파일 두 유형 → S5 는 다음 차례로
      else files.push({ id, sha: sha256(Buffer.from(t, 'utf8')), changes })
    }
  }

  // S4 후보 풀 — 사람이 쓴 지식 문서
  const human = zero.filter(i => !/\/reviews\//.test(i) && !GEN_ANY.test(i))
  const concepts = ids.filter(i => /^wiki\/concepts\/[^_]/.test(i))
  const titleOf = id => { const t = read(id); const h = t.match(/^#\s+(.+)$/m); const d = t.match(/^description:\s*(.+)$/m); return ((h ? h[1] : baseOf(id)) + (d ? ' — ' + d[1] : '')).slice(0, 160) }
  const dateOf = id => { const m = baseOf(id).match(/(20\d{2})-?(\d{2})-?(\d{2})/) || (read(id).match(/^date:\s*(20\d{2})-?(\d{2})-?(\d{2})/m)); return m ? Date.UTC(+m[1], +m[2] - 1, +m[3]) : null }
  const words = id => new Set(baseOf(id).toLowerCase().split(/[-_\s]+/).filter(w => w.length >= 3 && !/^\d+$/.test(w) && !['session', 'handoff', 'plan', 'spec', 'design'].includes(w)))
  const taskIds = id => new Set((read(id).match(/\b(T-\d+[A-Za-z]?|C\d+-\d+[a-z]?|DL-\d+)\b/g) || []).map(x => x.toUpperCase()))
  for (const id of human) {
    const p = projOf(id)
    const mine = (projDocs.get(p) || []).filter(o => o !== id && !/\/reviews\//.test(o) && !GEN_ANY.test(o) && !/\/(log)\.md$/.test(o))
    const d0 = dateOf(id), w0 = words(id), t0 = taskIds(id)
    const scored = mine.map(o => {
      let s = 0
      const d = dateOf(o); if (d0 && d && Math.abs(d - d0) <= 7 * 864e5) s += 2
      let sw = 0; for (const w of words(o)) if (w0.has(w)) sw++; s += Math.min(sw, 3) * 2
      let st = 0; for (const x of taskIds(o)) if (t0.has(x)) st++; s += Math.min(st, 3) * 3
      return [o, s]
    }).filter(x => x[1] > 0).sort((x, y) => y[1] - x[1]).slice(0, 32).map(x => x[0])
    const ix = idxOf(p)
    pool.push({ doc: id, candidates: [...(ix ? [ix] : []), ...scored, ...concepts].map(c => ({ id: c, title: titleOf(c) })) })
  }

  const pl = { stage: 5, at: new Date().toISOString(), rules: opt('--s4-accepted') ? ['S1', 'S3', 'S4', 'S5'] : ['S1', 'S3', 'S5'], files, creates: [], reports }
  const txt = JSON.stringify(pl, null, 1)
  fs.writeFileSync(path.join(out, 'plan.json'), txt)
  fs.writeFileSync(path.join(out, 's4-pool.json'), JSON.stringify(pool, null, 1))
  const by = {}; for (const f of files) { const k = f.rule ? `${f.rule}:${f.why}` : 'S5'; by[k] = (by[k] || 0) + 1 }
  const rep = {}; for (const r of reports) rep[`${r.rule}:${r.kind}`] = (rep[`${r.rule}:${r.kind}`] || 0) + 1
  console.log(JSON.stringify({ files: files.length, by, s5Links: files.reduce((s, f) => s + (f.changes?.length || 0), 0), reports: rep, s4Docs: pool.length, planSha: sha256(Buffer.from(txt, 'utf8')) }, null, 1))
}

if (import.meta.url === `file://${process.argv[1]}`) main()
