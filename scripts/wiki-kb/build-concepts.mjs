#!/usr/bin/env node
// concept 문서 조립·쓰기 — wiki-kb 2단계 Task 4.
// 원칙(계획 Global Constraints + L2 Codex 1차 반영 1·2·8):
//  - 출처 본문은 merged.json 의 승인 해시(sha256)와 같은 버전만 싣는다(다르면 중단).
//  - 본문 변경은 두 가지뿐: ①볼트 안에서 해석되지 않는 [[x]] → `x` (코드 구간 제외) ②제목 수준 +2(`##`→`####`).
//    둘 다 되돌려 원문과 같은지 기계 확인.
//  - 쓰기 전 wiki-lint.lint() 로 blocker·important 0 확인(하나라도 있으면 아무것도 쓰지 않음), 쓰기는 journal.applyWrites,
//    쓴 뒤 auditAutogen 으로 감사 기록.
// usage: node build-concepts.mjs <workdir> [--snap <snapdir>] [--dry-run] [--only-index]
import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { sha256, applyWrites, takeSnapshot } from './journal.mjs'

const require = createRequire(import.meta.url)
const WL = require('/home/bestconsulting/.ai-bootstrap/wiki-lint.js')

export const VAULT = '/mnt/d/BestConsulting_OS'
export const CONCEPTS = `${VAULT}/wiki/concepts`
export const SHARED = `${VAULT}/wiki/shared-modules`
const PSHORT = { 'best-consulting-hp': 'BC', StarFollow: 'SF', ModuCare: 'ModuCare', 'mission-control': 'MC' }
const PORDER = ['best-consulting-hp', 'StarFollow', 'ModuCare', 'mission-control']
const TODAY = process.env.WIKI_KB_DATE || new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10) // KST

// 코드 구간(펜스·인라인)을 피해 텍스트 구간에만 fn 적용
export function mapOutsideCode(text, fn) {
  const out = []
  const lines = text.split('\n')
  let fence = null
  let buf = []
  const flush = () => { if (buf.length) { out.push(mapInline(buf.join('\n'), fn)); buf = [] } }
  for (const l of lines) {
    const m = l.match(/^\s*(`{3,}|~{3,})/)
    if (fence) { out.push(l); if (m && m[1][0] === fence[0] && m[1].length >= fence.length) fence = null; continue }
    if (m) { flush(); fence = m[1]; out.push(l); continue }
    buf.push(l)
  }
  flush()
  // out 은 블록 단위(텍스트 블록은 여러 줄 묶음)이므로 줄 단위로 다시 합친다
  return out.join('\n')
}
function mapInline(text, fn) {
  // 인라인 코드(백틱 n개로 열고 같은 n개로 닫음) 바깥만 fn
  let res = '', i = 0
  while (i < text.length) {
    const m = text.slice(i).match(/(`+)/)
    if (!m) { res += fn(text.slice(i)); break }
    const start = i + m.index
    res += fn(text.slice(i, start))
    const tick = m[1]
    const close = text.indexOf(tick, start + tick.length)
    if (close < 0) { res += text.slice(start); break }
    res += text.slice(start, close + tick.length)
    i = close + tick.length
  }
  return res
}

export function transformBody(body, resolves) {
  const changes = []
  let t = mapOutsideCode(body, seg => seg.replace(/\[\[([^\[\]\n]+?)\]\]/g, (raw, inner) => {
    const target = inner.split('|')[0].split('#')[0].trim()
    if (target === '' || resolves(target)) return raw
    const rep = '`' + inner.split('|')[0].trim() + '`'
    changes.push({ raw, rep })
    return rep
  }))
  // 제목 수준 +2 (코드 펜스 밖)
  let fence = null
  t = t.split('\n').map(l => {
    const m = l.match(/^\s*(`{3,}|~{3,})/)
    if (fence) { if (m && m[1][0] === fence[0] && m[1].length >= fence.length) fence = null; return l }
    if (m) { fence = m[1]; return l }
    const h = l.match(/^(#{1,4})(\s.*)$/)
    return h ? '##' + h[1] + h[2] : l
  }).join('\n')
  return { text: t, changes }
}

// 되돌림 검사: 변환 결과에서 제목 -2, 치환된 링크를 원래대로 → 원문과 같아야 함
export function verifyReversible(original, transformed, changes) {
  let fence = null
  let r = transformed.split('\n').map(l => {
    const m = l.match(/^\s*(`{3,}|~{3,})/)
    if (fence) { if (m && m[1][0] === fence[0] && m[1].length >= fence.length) fence = null; return l }
    if (m) { fence = m[1]; return l }
    const h = l.match(/^###(#{1,4}\s.*)$/)
    return h ? '#' + h[1] : l
  }).join('\n')
  // 링크 복원은 등장 순서대로 하나씩
  let pos = 0
  for (const c of changes) {
    const at = r.indexOf(c.rep, pos)
    if (at < 0) return false
    r = r.slice(0, at) + c.raw + r.slice(at + c.rep.length)
    pos = at + c.raw.length
  }
  return r === original
}

function esc(s) { return String(s).replace(/\|/g, '\\|').replace(/\n/g, ' ') }

export function buildConceptDoc(concept, meta, sources) {
  const name = concept.replace('concepts/', '')
  const srcList = sources.map(s => `${PSHORT[s.project]}:${s.file.replace(/\.md$/, '')}`).join(', ')
  const refs = ['  - "[[wiki/concepts/_index|공통 지식 목차]]"', ...(meta.related || []).map(r => `  - "[[wiki/${r}|${r.replace('concepts/', '')}]]"`)]
  const lines = [
    '---', 'type: concept', 'project: shared', `date: ${TODAY}`, 'status: active', 'author: claude',
    `sources: "${srcList}"`, 'refs:', ...refs, '---', '',
    `# ${meta.title}`, '',
    `> 공통 지식(정본 = 위키). 출처 메모리 원문을 그대로 싣고 위 두 절만 새로 썼다 — 2단계 계획 [[2026-11-30-wiki-kb-stage2-plan]]. 출처 절 안의 \`이름\` 표기는 프로젝트 메모리·repo 를 가리키는 평문이다.`, '',
    '## 공통 요약', '', meta.summary, '',
    '## 적용 조건 한눈에', '', '| 상황 | 따를 것 | 출처 |', '|---|---|---|',
    ...meta.conditions.map(c => `| ${esc(c.situation)} | ${esc(c.follow)} | ${c.sources.map(k => { const [p, f] = k.split('/'); return `${PSHORT[p]}:\`${f.replace(/\.md$/, '')}\`` }).join(', ')} |`),
    '',
  ]
  if (meta.related && meta.related.length) lines.push('## 관련 공통 지식', '', ...meta.related.map(r => `- [[wiki/${r}|${r.replace('concepts/', '')}]]`), '')
  for (const s of sources) {
    lines.push(`## 출처: ${PSHORT[s.project]} — \`${s.file.replace(/\.md$/, '')}\``, '')
    lines.push(`> 원 메모리: \`${s.project}\` · ${s.description ? esc(s.description) : ''}`)
    for (const n of (meta.sourceNotes || {})[`${s.project}/${s.file}`] || []) lines.push('>', `> ${n}`)
    lines.push('', s.text.trim(), '')
  }
  return lines.join('\n')
}

export function buildIndex(entries) {
  return ['---', 'type: index', 'project: shared', `date: ${TODAY}`, 'status: active', 'author: claude', 'refs:', '  - "[[wiki/concepts/knowledge-ssot-boundary|지식 정본 경계]]"', '---', '',
    '# 공통 지식 목차', '',
    '여러 프로젝트에 통하는 교훈·도구·인프라 지식. 작업이 아래 주제에 닿으면 **해당 문서를 먼저 읽고 적용**한다. 어디에 무엇을 쓰는지는 [[wiki/concepts/knowledge-ssot-boundary|지식 정본 경계]].', '',
    ...entries.map(e => `- [[wiki/${e.concept}|${e.concept.replace('concepts/', '')}]] — ${e.indexLine}`), ''].join('\n')
}

export function buildSharedIndex() {
  return ['---', 'type: index', 'project: shared', `date: ${TODAY}`, 'status: active', 'author: claude', 'refs:', '  - "[[wiki/concepts/_index|공통 지식 목차]]"', '---', '',
    '# 공용 모듈 목차', '',
    '여러 프로젝트가 함께 쓰는 모듈(예: MAIA L2 엔진·결정 게이트)의 사용법·계약. 아직 문서 없음 — 2단계 분류에서 모듈별 출처가 1건씩뿐이라 가까운 공통 지식에 합쳤다(L2 엔진 → [[wiki/concepts/l2-cli-usage|l2-cli-usage]], 결정 게이트 → [[wiki/concepts/maia-gate-usage|maia-gate-usage]]). 출처가 둘 이상 모이면 여기에 문서를 만든다.', ''].join('\n')
}

// ── 실행 ──
if (process.argv[1] && path.resolve(process.argv[1]) === new URL(import.meta.url).pathname) {
  const W = process.argv[2]
  const dry = process.argv.includes('--dry-run')
  const merged = JSON.parse(fs.readFileSync(`${W}/merged.json`, 'utf8'))
  const inv = JSON.parse(fs.readFileSync(`${W}/inventory-r2.json`, 'utf8'))
  const meta = {}
  for (const g of ['A', 'B', 'C1', 'C2']) Object.assign(meta, JSON.parse(fs.readFileSync(`${W}/task4-meta-${g}.json`, 'utf8')))
  const migr = merged.filter(x => x.class === '이관')
  const concepts = [...new Set(migr.map(x => x.concept))].sort()
  for (const c of concepts) if (!meta[c]) throw new Error(`메타 없음: ${c}`)

  const index = WL.getIndex(VAULT, { fresh: true })
  const planned = [...concepts.map(c => `${VAULT}/wiki/${c}.md`), `${CONCEPTS}/_index.md`, `${SHARED}/_index.md`, `${CONCEPTS}/knowledge-ssot-boundary.md`]
  const resolves = (t) => {
    const r = WL.resolveLink(index, `${CONCEPTS}/x.md`, t, planned)
    return r.status === 'ok'
  }
  const docs = []
  const report = { concepts: [], linkChanges: 0, headingDemotions: 0 }
  for (const c of concepts) {
    const srcs = migr.filter(x => x.concept === c).sort((a, b) => PORDER.indexOf(a.project) - PORDER.indexOf(b.project) || a.file.localeCompare(b.file))
    const built = []
    for (const s of srcs) {
      const i = inv.find(y => y.project === s.project && y.file === s.file)
      const cur = sha256(fs.readFileSync(`${i.dir}/${i.file}`))
      if (cur !== s.sha256) throw new Error(`승인 해시 불일치(재분류 필요): ${s.project}/${s.file}`)
      if (i.sha256 !== s.sha256) throw new Error(`inventory-r2 와 승인 해시 불일치: ${s.project}/${s.file}`)
      const body = i.body.replace(/\r\n/g, '\n')
      const { text, changes } = transformBody(body, resolves)
      if (!verifyReversible(body, text, changes)) throw new Error(`되돌림 검사 실패: ${s.project}/${s.file}`)
      report.linkChanges += changes.length
      report.headingDemotions += (text.match(/^####/gm) || []).length - (body.match(/^####/gm) || []).length
      built.push({ ...s, description: i.description, text })
    }
    const doc = buildConceptDoc(c, meta[c], built)
    docs.push({ path: `${VAULT}/wiki/${c}.md`, content: doc })
    report.concepts.push({ concept: c, sources: srcs.length, bytes: Buffer.byteLength(doc) })
  }
  docs.push({ path: `${CONCEPTS}/_index.md`, content: buildIndex(concepts.map(c => ({ concept: c, indexLine: meta[c].indexLine }))) })
  docs.push({ path: `${SHARED}/_index.md`, content: buildSharedIndex() })

  // 쓰기 전 검사 — 하나라도 blocker·important 면 아무것도 쓰지 않는다
  const bad = []
  for (const d of docs) {
    const r = WL.lint({ path: d.path, content: d.content }, { extraExisting: planned, index })
    const v = (r.violations || []).filter(x => x.severity === 'blocker' || x.severity === 'important')
    if (v.length || r.status === 'indeterminate') bad.push({ path: d.path, status: r.status, v })
  }
  report.indexBytes = Buffer.byteLength(docs.find(d => d.path.endsWith('concepts/_index.md')).content)
  if (bad.length) { console.log(JSON.stringify({ report, bad }, null, 1)); process.exit(1) }
  if (dry) { console.log(JSON.stringify(report, null, 1)); process.exit(0) }

  const si = process.argv.indexOf('--snap')
  const snap = si >= 0 ? process.argv[si + 1] : takeSnapshot('concepts', planned)
  const res = applyWrites(snap, docs)
  for (const d of docs) WL.auditAutogen(d.path, d.content, 'wiki-kb-build-concepts')
  console.log(JSON.stringify({ snap, report, results: res.map(r => ({ p: path.basename(r.path), s: r.status, reason: r.reason })) }, null, 1))
  if (res.some(r => r.status !== 'done')) process.exit(1)
}
