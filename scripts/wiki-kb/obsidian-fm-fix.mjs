#!/usr/bin/env node
// Obsidian 이 읽지 못하는 frontmatter 보정 (2026-12-01) — 계획(드라이런) → --apply 로 스냅샷·sha 대조 적용.
// Obsidian 은 YAML 이 하나라도 틀리면 frontmatter 를 통째로 버린다(refs 링크도 그래프에서 사라짐).
// 고치는 것(frontmatter 줄만, 값의 글자는 그대로):
//   1) 큰따옴표 안 역슬래시(Windows 경로) → 작은따옴표(역슬래시를 글자로 읽음)
//   2) 따옴표 없는 값 안의 ": " → 큰따옴표로 감쌈 (예: author: Claude (L2: Codex …))
//   3) 흐름 목록 [a, PR #1] 의 " #"(주석으로 읽힘) → 항목을 큰따옴표로 감쌈
// 추가 편집(--extra JSON: [{id, setProject?, addRef?}]) — 분류 표기 정정·refs 링크 추가.
// usage: node obsidian-fm-fix.mjs --files <list.txt> [--extra extra.json] [--apply]
import fs from 'node:fs'
import { createRequire } from 'node:module'
import { takeSnapshot, applyWrites, sha256 } from './journal.mjs'
import os from 'node:os'
import path from 'node:path'
const require = createRequire(import.meta.url)
// 판정 = wiki-lint 의 탐지기(검사기와 같은 기준 하나). vault 전수에서 yaml 라이브러리 판정과 일치 확인(2026-12-01).
const { fmSyntaxIssues } = require(path.join(os.homedir(), '.ai-bootstrap', 'wiki-lint.js'))
export const VAULT = process.env.WIKI_KB_VAULT || '/mnt/d/BestConsulting_OS'

export function splitFm(text) {
  const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---(\r?\n|$)/)
  return m ? { fm: m[1], start: 4, end: 4 + m[1].length } : null
}
export const yamlOk = fm => fmSyntaxIssues(fm).length === 0

const DQ_BS = /^(\s*(?:-\s+|[\w.-]+:\s+))"((?:[^"\\]|\\.)*)"(\s*)$/
export function fixLine(line) {
  let m = line.match(DQ_BS)
  if (m && m[2].includes('\\') && !m[2].includes("'")) {
    // 큰따옴표 YAML 로 유효한 escape 만 있으면 의미가 바뀌므로 건드리지 않는다
    if (!fmSyntaxIssues(line.trimStart()).length && !fmSyntaxIssues(`x: "${m[2]}"`).length) return line
    return `${m[1]}'${m[2]}'${m[3]}`
  }
  m = line.match(/^(\s*[\w.-]+:\s+)(\[.*\])\s*$/)
  if (m && / #/.test(m[2])) {
    const items = m[2].slice(1, -1).split(/,\s*/).map(s => s.trim()).filter(Boolean)
      .map(s => /^".*"$/.test(s) || /^'.*'$/.test(s) ? s : JSON.stringify(s))
    return `${m[1]}[${items.join(', ')}]`
  }
  m = line.match(/^(\s*[\w.-]+:\s+)([^"'\[{|>&*!%@`#\s].*)$/)
  if (m && /: /.test(m[2]) && !/ #/.test(m[2])) return `${m[1]}${JSON.stringify(m[2])}`
  return line
}

export function fixText(text, extra = {}) {
  const s = splitFm(text); if (!s) return { text, changed: false, reason: 'no-frontmatter' }
  let lines = s.fm.split('\n')
  if (!yamlOk(s.fm)) lines = lines.map(fixLine)
  if (extra.setProject) lines = lines.map(l => /^project:\s/.test(l) ? `project: ${extra.setProject}` : l)
  if (extra.addRef) {
    const i = lines.findIndex(l => /^refs:\s*$/.test(l))
    const item = `  - "${extra.addRef}"`
    if (i >= 0 && !lines.includes(item)) { let j = i + 1; while (j < lines.length && /^\s+-\s/.test(lines[j])) j++; lines.splice(j, 0, item) }
    else if (i < 0) lines.push('refs:', item)
  }
  const fm = lines.join('\n')
  const out = text.slice(0, s.start) + fm + text.slice(s.end)
  return { text: out, changed: out !== text, ok: yamlOk(fm) }
}

function main() {
  const a = process.argv.slice(2), opt = k => { const i = a.indexOf(k); return i >= 0 ? a[i + 1] : null }
  const ids = opt('--files') ? fs.readFileSync(opt('--files'), 'utf8').split('\n').map(s => s.trim()).filter(Boolean) : []
  const extra = opt('--extra') ? JSON.parse(fs.readFileSync(opt('--extra'), 'utf8')) : []
  const ex = new Map(extra.map(e => [e.id, e]))
  const all = [...new Set([...ids, ...ex.keys()])]
  const plan = []
  for (const id of all) {
    const abs = `${VAULT}/${id}`, before = fs.readFileSync(abs, 'utf8')
    const r = fixText(before, ex.get(id) || {})
    // 본문은 한 글자도 바뀌면 안 된다
    const sb = splitFm(before), sa = splitFm(r.text)
    const bodySame = before.slice(sb.end) === r.text.slice(sa.end)
    plan.push({ id, abs, changed: r.changed, ok: r.ok, bodySame, before, after: r.text, sha: sha256(Buffer.from(before, 'utf8')) })
  }
  const bad = plan.filter(p => !p.ok || !p.bodySame)
  console.log(JSON.stringify({ files: plan.length, changed: plan.filter(p => p.changed).length, bad: bad.map(p => [p.id, p.ok, p.bodySame]) }))
  if (!a.includes('--apply')) { for (const p of plan.filter(p => p.changed)) { const b = p.before.split('\n'), c = p.after.split('\n'); console.log('## ' + p.id); for (let i = 0; i < Math.max(b.length, c.length) && i < 40; i++) if (b[i] !== c[i]) console.log(`- ${b[i] ?? ''}\n+ ${c[i] ?? ''}`) } return }
  if (bad.length) { console.error('적용 거부 — 검증 실패 파일 있음'); process.exitCode = 2; return }
  const w = plan.filter(p => p.changed)
  const snap = takeSnapshot(opt('--label') || 'obsidian-fm-fix', w.map(p => p.abs))
  const res = applyWrites(snap, w.map(p => ({ path: p.abs, content: p.after, expectBeforeSha: p.sha })))
  const tally = {}; for (const x of res) tally[x.status] = (tally[x.status] || 0) + 1
  console.log(JSON.stringify({ snap, tally }))
}
if (import.meta.url === `file://${process.argv[1]}`) main()
