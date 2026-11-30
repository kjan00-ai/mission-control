#!/usr/bin/env node
// 위키 일괄 수복 — wiki-kb 4단계. 드라이런(기본) / 적용(--apply).
// 계획: D:\BestConsulting_OS\wiki\projects\mission-control\dev-tasks\2026-12-01-wiki-kb-stage4-plan.md
// usage:
//   node repair.mjs plan  --rules R1,R2,... --out <dir>          # 드라이런: <dir>/plan.json + summary.md
//   node repair.mjs apply --plan <dir>/plan.json [--label x]     # 적용(쓰기 중지 점검 → 스냅샷 → 쓰기 → 검증)
//   node repair.mjs verify --snap <snapdir> --plan <plan.json>   # 적용 후 재검증
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import crypto from 'node:crypto'
import { execFileSync, spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { tokenize, parseInner, linkTo, plainOf, applyChanges, replayInverse, visibleInvariant, TASK_RE, OLD_MEMORY_RE, frontmatterRange } from './repair-core.mjs'
import { takeSnapshot, applyWrites, applyDeletes, sha256, recover } from './journal.mjs'
import { addRefs, verifyRefsAdd, editFrontmatter, verifyFmEdit } from './refs-core.mjs'

const require = createRequire(import.meta.url)
const WO = require(path.join(os.homedir(), '.ai-bootstrap', 'wiki-origin.js'))
const L = require(path.join(os.homedir(), '.ai-bootstrap', 'wiki-lint.js'))

export const VAULT = process.env.WIKI_KB_VAULT || '/mnt/d/BestConsulting_OS'
const TODAY = new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10)
const BC = 'best-consulting-hp'
const BC_REPO = '/mnt/d/Projects/Ai-Insight/best-consulting-hp'
const REPOS = [
  { name: 'MC', root: '/home/bestconsulting/mission-control', show: p => p },
  { name: 'BC', root: BC_REPO, show: winPath },
  { name: 'SF', root: '/mnt/d/Projects/Ai-Insight/StarFollow', show: winPath },
  { name: 'ModuCare', root: '/mnt/d/Projects/Ai-Insight/ModuCare', show: winPath },
]
const MEMDIRS = [
  path.join(os.homedir(), '.claude/projects/-home-bestconsulting-mission-control/memory'),
  ...safeList('/mnt/c/Users/kjan0/.claude/projects').map(d => `/mnt/c/Users/kjan0/.claude/projects/${d}/memory`),
]
const MERGED = '/mnt/d/Backup/wiki-snapshots/stage2-work/merged.json'
const SKIP_PROJECTS = new Set(['zzscafapi', 'zzscafauth', 'zzscafnone', 'maia-verify-11475'])
const AUTO_MARK = '<!-- wiki-kb stage4 auto-list -->'
const RECENT_MS = 30 * 864e5

// 평문화하면 Markdown 문법이 살아날 수 있는 글자(codex L2 cabb79bd) — 이런 링크는 평문화하지 않고 보고
export function hasMeta(s) { return /[*~`<>\[\]\\]|^\s*#|^\s*[-+>]\s|^\s*\d+\.\s/.test(s) }
const _txt = new Map()
function readText(abs) { if (!_txt.has(abs)) _txt.set(abs, fs.readFileSync(abs, 'utf8')); return _txt.get(abs) }
function safeList(d) { try { return fs.readdirSync(d) } catch (e) { return [] } }
function winPath(p) { const m = p.match(/^\/mnt\/([a-z])\/(.*)$/); return m ? `${m[1].toUpperCase()}:\\${m[2].replace(/\//g, '\\')}` : p }
const noMd = id => id.replace(/\.md$/i, '')
const baseOf = id => noMd(id).split('/').pop()
const projOf = id => (id.match(/^wiki\/projects\/([^/]+)\//) || [])[1] || null

// ── 참조 자료 적재 ──────────────────────────────────────────────────────────
export function loadContext() {
  const index = L.buildIndex(VAULT)
  const idByKey = new Map(index.ids.map(id => [noMd(id).toLowerCase(), noMd(id)]))
  const memNames = new Set()
  for (const d of MEMDIRS) for (const f of safeList(d)) if (f.endsWith('.md') && f !== 'MEMORY.md') memNames.add(f.slice(0, -3).toLowerCase())
  const merged = fs.existsSync(MERGED) ? JSON.parse(fs.readFileSync(MERGED, 'utf8')) : []
  const toConcept = new Map()
  for (const e of merged) {
    const n = e.file.replace(/\.md$/, '').toLowerCase()
    memNames.add(n)
    if (e.class === '이관' && e.concept) { const s = toConcept.get(n) || new Set(); s.add(e.concept); toConcept.set(n, s) }
  }
  const repoDocs = new Map() // basename(lower, no .md) → [abs]
  const repoTails = []       // [abs] for docs/… tail match
  for (const r of REPOS) walkRepoDocs(path.join(r.root, 'docs'), abs => {
    const b = path.basename(abs).replace(/\.md$/i, '').toLowerCase()
    const a = repoDocs.get(b) || []; a.push({ abs, show: r.show(abs) }); repoDocs.set(b, a)
    repoTails.push({ abs, show: r.show(abs) })
  })
  const tasks = loadTaskTitles()
  return { index, idByKey, memNames, toConcept, repoDocs, repoTails, tasks }
}

function walkRepoDocs(dir, fn) {
  const st = [dir]
  while (st.length) {
    const d = st.pop()
    let ents; try { ents = fs.readdirSync(d, { withFileTypes: true }) } catch (e) { continue }
    for (const e of ents) {
      if (e.name === 'node_modules' || e.name === '.git' || e.isSymbolicLink()) continue
      const p = path.join(d, e.name)
      if (e.isDirectory()) st.push(p); else if (/\.md$/i.test(e.name)) fn(p)
    }
  }
}

// BC 작업 표(CLAUDE.md, 그다음 이력 파일)에서 `| T-NN | 제목 |` 행
function loadTaskTitles() {
  const out = new Map()
  const files = [path.join(BC_REPO, 'CLAUDE.md'), ...safeList(path.join(BC_REPO, 'docs/claude-history')).filter(f => /\.md$/.test(f)).map(f => path.join(BC_REPO, 'docs/claude-history', f))]
  for (const f of files) {
    let t; try { t = fs.readFileSync(f, 'utf8') } catch (e) { continue }
    for (const line of t.split('\n')) {
      const m = line.match(/^\|\s*(T-\d+(?:-[A-Z])?)\s*\|\s*([^|]*)\|/)
      if (m && !out.has(m[1].toUpperCase())) out.set(m[1].toUpperCase(), { title: cleanTitle(m[2]), file: f })
    }
  }
  return out
}
function cleanTitle(s) { return s.replace(/~~|\*\*|`/g, '').replace(/\[\[|\]\]/g, '').replace(/\s+/g, ' ').trim().slice(0, 100) }

// ── 링크 하나 판정 ──────────────────────────────────────────────────────────
// 반환 {rule, new?, report?, suffix?, taskId?}
export function decide(ctx, docId, tok, rules, docMtime, now = Date.now()) {
  const p = parseInner(tok.inner)
  const abs = VAULT + '/' + docId
  const r = L.resolveLink(ctx.index, abs, p.target)
  if (r.status === 'ok' || r.status === 'out') return null
  const base = p.target.split('/').pop()
  const lower = base.toLowerCase()
  const proj = projOf(docId)
  const canPlain = !tok.embed && tok.zone === 'body'
  const R = k => rules.has(k)

  if (r.status === 'ambiguous') {
    if (lower === '_index') {
      if (proj && !SKIP_PROJECTS.has(proj.toLowerCase())) {
        const id = ctx.idByKey.get(`wiki/projects/${proj}/_index`.toLowerCase())
        if (id) return R('R5') ? { rule: 'R5', new: linkTo(tok, id) } : null
      }
      return { rule: 'R5', report: 'index-outside-project' }
    }
    const c = (r.candidates || []).map(k => ctx.idByKey.get(k.toLowerCase()) || k)
    if (c.length === 2) {
      const arch = c.find(x => x.includes('/_archive/')), live = c.find(x => !x.includes('/_archive/'))
      if (arch && live && arch.replace('/_archive/', '/') === live) {
        const same = sha256(fs.readFileSync(`${VAULT}/${arch}.md`)) === sha256(fs.readFileSync(`${VAULT}/${live}.md`))
        if (same) return R('R6') ? { rule: 'R6', new: linkTo(tok, live) } : null
        return { rule: 'R6', report: 'archive-differs' }
      }
    }
    return { rule: 'AMB', report: 'ambiguous' }
  }
  // broken
  const tm = base.match(TASK_RE)
  if (tm) {
    if (proj !== BC) return { rule: 'R1', report: 'task-id-outside-bc' }
    const id = base.toUpperCase()
    const pageId = ctx.tasks.has(id) || !tm[2] ? id : `T-${tm[1]}`
    return R('R1') ? { rule: 'R1', new: linkTo(tok, `wiki/projects/${BC}/tasks/${pageId}`), taskId: pageId } : null
  }
  if (ctx.memNames.has(lower) || OLD_MEMORY_RE.test(base)) {
    const cs = ctx.toConcept.get(lower)
    if (cs && cs.size === 1) {
      const c = [...cs][0]
      const cid = ctx.idByKey.get(`wiki/${c}`.toLowerCase())
      if (cid) return R('R2') ? { rule: 'R2', new: linkTo(tok, cid) } : null
    }
    if (!canPlain) return { rule: 'R3', report: tok.embed ? 'embed' : 'in-refs' }
    if (hasMeta(plainOf(tok))) return { rule: 'R3', report: 'markdown-meta' }
    return R('R3') ? { rule: 'R3', new: plainOf(tok) } : null
  }
  // repo 문서
  let hits = ctx.repoDocs.get(lower.replace(/\.md$/, '')) || []
  if (/^docs\//i.test(p.target)) { const tail = '/' + p.target.replace(/\\/g, '/'); hits = ctx.repoTails.filter(x => x.abs.endsWith(tail.endsWith('.md') ? tail : tail + '.md')) }
  if (hits.length === 1) {
    if (!canPlain) return { rule: 'R4', report: tok.embed ? 'embed' : 'in-refs' }
    if (hasMeta(plainOf(tok))) return { rule: 'R4', report: 'markdown-meta' }
    const suffix = ` (repo: ${hits[0].show})`
    return R('R4') ? { rule: 'R4', new: plainOf(tok) + suffix, suffix } : null
  }
  if (hits.length > 1) return { rule: 'R4', report: 'repo-multi' }
  // 후보 0 → 평문화(예외 보고)
  if (!canPlain) return { rule: 'R11', report: tok.embed ? 'embed' : 'in-refs' }
  if (now - docMtime < RECENT_MS) return { rule: 'R11', report: 'recent-doc' }
  if (hasMeta(plainOf(tok))) return { rule: 'R11', report: 'markdown-meta' }
  return R('R11') ? { rule: 'R11', new: plainOf(tok) } : null
}

// ── R9 본문 언급 ───────────────────────────────────────────────────────────
function r9Candidates(ctx) {
  const m = new Map()
  for (const [b, ids] of ctx.index.byBase) if (b.length >= 16 && b.includes('-') && ids.length === 1) m.set(b, noMd(ids[0]))
  return m
}

function r9Changes(ctx, cands, docId, text, existingTargets) {
  const fm = frontmatterRange(text)
  const start = fm ? fm.end : 0
  const changes = []
  const linked = new Set(existingTargets)
  // 수정 금지 구간: 코드 펜스·인라인 코드·[[..]]·[..](..)·URL·HTML 주석
  const blocked = new Uint8Array(text.length)
  const mark = (a, b) => { for (let i = a; i < b; i++) blocked[i] = 1 }
  mark(0, start)
  let fence = null, pos = start
  for (const line of text.slice(start).split('\n')) {
    const s = pos; pos += line.length + 1
    const fm2 = line.match(/^\s{0,3}(`{3,}|~{3,})/)
    if (fence) { mark(s, pos); if (fm2 && fm2[1][0] === fence[0] && fm2[1].length >= fence.length && line.replace(/\r$/, '').trim() === fm2[1]) fence = null; continue }
    if (fm2) { fence = fm2[1]; mark(s, pos); continue }
  }
  for (const re of [/(`+)[\s\S]*?\1/g, /!?\[\[[^\]\n]*\]\]/g, /\[[^\]\n]*\]\([^)\n]*\)/g, /https?:\/\/\S+/g, /<!--[\s\S]*?-->/g]) {
    let m; re.lastIndex = 0
    while ((m = re.exec(text))) mark(m.index, m.index + m[0].length)
  }
  const self = baseOf(docId).toLowerCase()
  const re = /[A-Za-z0-9가-힣][A-Za-z0-9가-힣_.-]{15,}/g
  let m
  while ((m = re.exec(text))) {
    let w = m[0].replace(/[.\-_]+$/, '')
    const a = m.index, b = a + w.length
    if (blocked[a] || blocked[b - 1]) continue
    const k = w.toLowerCase()
    if (k === self || !cands.has(k) || linked.has(k)) continue
    const prev = text[a - 1] || '', next = text.slice(b, b + 3)
    if (/[\/\\\[`(#]/.test(prev) || /^[\/\\\]]/.test(next) || /^\.[A-Za-z0-9]/.test(next)) continue
    const lineStart = text.lastIndexOf('\n', a - 1) + 1
    const tableRow = /^\s*\|/.test(text.slice(lineStart, a + 1))
    changes.push({ start: a, end: b, old: w, new: `[[${cands.get(k)}${tableRow ? '\\|' : '|'}${w}]]`, rule: 'R9' })
    linked.add(k)
  }
  return changes
}

// ── 계획 수립 ──────────────────────────────────────────────────────────────
export function plan(ctx, rules, { now = Date.now(), only = null } = {}) {
  const docs = ctx.index.ids.filter(id => /^wiki\//.test(id))
  const files = [] // {id, sha, changes, kind:'edit'}
  const reports = []
  const taskRefs = new Map() // pageId → Set(docId)
  const cands = rules.has('R9') ? r9Candidates(ctx) : null
  for (const id of docs) {
    if (only && !only.has(id)) continue
    const abs = `${VAULT}/${id}`
    let buf; try { buf = fs.readFileSync(abs) } catch (e) { continue }
    const text = buf.toString('utf8'); _txt.set(abs, text)
    const mtime = fs.statSync(abs).mtimeMs
    const changes = []
    const existing = []
    for (const tok of tokenize(text)) {
      existing.push(parseInner(tok.inner).target.split('/').pop().toLowerCase())
      const d = decide(ctx, id, tok, rules, mtime, now)
      if (!d) continue
      if (d.report) { reports.push({ doc: id, rule: d.rule, kind: d.report, raw: tok.raw }); continue }
      changes.push({ start: tok.start, end: tok.end, old: tok.raw, new: d.new, rule: d.rule, ...(d.suffix ? { suffix: d.suffix } : {}) })
      if (d.taskId) { const s = taskRefs.get(d.taskId) || new Set(); s.add(noMd(id)); taskRefs.set(d.taskId, s) }
    }
    if (cands) changes.push(...r9Changes(ctx, cands, id, text, existing))
    if (changes.length) files.push({ id, sha: sha256(buf), changes })
  }
  const creates = []
  if (rules.has('R1')) for (const [pid, refs] of taskRefs) creates.push(taskPage(ctx, pid, refs, docs))
  return { rules: [...rules], at: new Date(now).toISOString(), files, creates, reports }
}

function taskPage(ctx, pid, refs, docs) {
  // 같은 ID 를 평문으로 언급한 BC 문서도 목록에 넣는다(6-5 "작업 ID 공유")
  const re = new RegExp(`(^|[^A-Za-z0-9-])${pid.replace('-', '\\-')}(?![0-9A-Za-z]|-[A-Z](?![A-Za-z]))`)
  const all = new Set(refs)
  for (const id of docs) {
    if (projOf(id) !== BC || id.includes('/tasks/')) continue
    try { if (re.test(readText(`${VAULT}/${id}`))) all.add(noMd(id)) } catch (e) {}
  }
  const t = ctx.tasks.get(pid)
  const where = t ? `${winPath(t.file)} (작업 표 \`| ${pid} |\` 행)` : `${winPath(path.join(BC_REPO, 'CLAUDE.md'))} — 작업 표에서 이 ID 행을 찾지 못함`
  const list = [...all].sort().map(i => `- [[${i}|${baseOf(i)}]]`).join('\n')
  const body = `---
type: task-ref
project: ${BC}
date: ${TODAY}
status: reference
author: claude
refs:
  - "[[wiki/projects/${BC}/_index|${BC}]]"
---

# ${pid}${t ? ' — ' + t.title : ''}

- 정본: ${where}. 진행 상태·결정은 repo 가 정본이고, 이 페이지는 위키 문서들이 같은 작업을 서로 찾도록 만든 색인이다(${TODAY} 위키 4단계 자동 생성).

## 이 작업을 언급한 위키 문서 (${all.size})
${list}
`
  return { id: `wiki/projects/${BC}/tasks/${pid}.md`, content: body }
}

// ── R10 고립 지식 문서 → _index 자동 절 ───────────────────────────────────────
export function planR10(ctx) {
  const docs = ctx.index.ids.filter(id => /^wiki\/projects\//.test(id))
  const inbound = new Set(), outbound = new Map()
  for (const id of docs.concat(ctx.index.ids.filter(i => /^wiki\/(concepts|shared-modules)\//.test(i)))) {
    let text; try { text = fs.readFileSync(`${VAULT}/${id}`, 'utf8') } catch (e) { continue }
    let n = 0
    for (const l of L.extractLinks(text)) {
      const r = L.resolveLink(ctx.index, `${VAULT}/${id}`, l.target)
      if (r.status !== 'ok' || !l.target) continue
      const tgt = ctx.idByKey.get(r.path.toLowerCase()) || r.path
      if (tgt.toLowerCase() === noMd(id).toLowerCase()) continue
      n++; inbound.add(tgt.toLowerCase())
    }
    outbound.set(id, n)
  }
  const byProj = new Map()
  for (const id of docs) {
    const p = projOf(id)
    if (!p || SKIP_PROJECTS.has(p.toLowerCase())) continue
    if (/\/reviews\//.test(id) || /\/(_index|log)\.md$/i.test(id) || /\/tasks\//.test(id)) continue
    if ((outbound.get(id) || 0) > 0 || inbound.has(noMd(id).toLowerCase())) continue
    const a = byProj.get(p) || []; a.push(id); byProj.set(p, a)
  }
  const files = [], reports = []
  for (const [p, ids] of byProj) {
    const idx = ctx.idByKey.get(`wiki/projects/${p}/_index`.toLowerCase())
    if (!idx) { reports.push({ doc: `wiki/projects/${p}`, rule: 'R10', kind: 'no-index', count: ids.length }); continue }
    const abs = `${VAULT}/${idx}.md`
    const buf = fs.readFileSync(abs); const text = buf.toString('utf8')
    if (text.includes(AUTO_MARK)) { reports.push({ doc: idx, rule: 'R10', kind: 'already-has-auto-section' }); continue }
    const nl = text.includes('\r\n') ? '\r\n' : '\n'
    const groups = new Map()
    for (const id of ids.sort()) { const cat = id.split('/').slice(3, -1).join('/') || '(루트)'; const g = groups.get(cat) || []; g.push(id); groups.set(cat, g) }
    let add = `${text.endsWith('\n') ? '' : nl}${nl}${AUTO_MARK}${nl}## 문서 목록 (자동, 4단계)${nl}${nl}> ${TODAY} 위키 4단계: 다른 문서와 링크가 하나도 없던 지식 문서를 카테고리별로 모았다. 근거 문서 연결은 5단계에서 보강한다.${nl}`
    for (const [cat, g] of groups) add += `${nl}### ${cat}${nl}${g.map(i => `- [[${noMd(i)}|${baseOf(i)}]]`).join(nl)}${nl}`
    files.push({ id: `${idx}.md`, sha: sha256(buf), append: add, count: ids.length })
  }
  return { files, reports, isolatedTotal: [...byProj.values()].reduce((s, a) => s + a.length, 0) }
}

// ── 검증 ──────────────────────────────────────────────────────────────────
// 파일별 변환 — plan 자체검증·apply·verify 가 같은 함수를 쓴다. fm=frontmatter 편집(원인 연결), autogen=생성기 구역 교체.
// pointer = 생성기 소유 원문 연결 페이지 갱신: frontmatter 통째 교체 + autogen 구역 교체. 그 밖의 본문은 바이트 동일.
const PFM_RE = /^(﻿?)---\r?\n[\s\S]*?\r?\n---\r?\n/
function pointerUpdate(orig, p) {
  if (!PFM_RE.test(orig)) throw new Error('frontmatter 없음')
  const withFm = orig.replace(PFM_RE, (m, bom) => bom + p.fm)
  const u = WO.replaceAutogen(withFm, p.autogen); if (u == null) throw new Error('autogen 구역 없음'); return u
}
export function transform(orig, f) {
  if (f.pointer) return pointerUpdate(orig, f.pointer)
  if (f.fm) return editFrontmatter(orig, f.fm)
  if (f.autogen != null) { const u = WO.replaceAutogen(orig, f.autogen); if (u == null) throw new Error('autogen 구역 없음: ' + f.id); return u }
  if (f.refs) return addRefs(orig, f.refs, { standalone: !!f.standalone })
  if (f.append != null) return orig + f.append
  return applyChanges(orig, f.changes)
}
export function checkFile(original, updated, f) {
  if (f.pointer) { const body = t => WO.outsideAutogen(t.replace(PFM_RE, '')); return /^author: origin-link$/m.test(original.slice(0, 2000)) && body(original) != null && body(original) === body(updated) && updated === pointerUpdate(original, f.pointer) }
  if (f.fm) return verifyFmEdit(original, updated, f.fm) && updated === editFrontmatter(original, f.fm)
  if (f.autogen != null) return WO.outsideAutogen(original) != null && WO.outsideAutogen(original) === WO.outsideAutogen(updated) && updated === WO.replaceAutogen(original, f.autogen)
  if (f.refs) return verifyRefsAdd(original, updated, f.refs) && updated === addRefs(original, f.refs, { standalone: !!f.standalone })
  if (f.append != null) return updated === original + f.append && f.append.includes(AUTO_MARK)
  const ok1 = replayInverse(original, updated, f.changes)
  const ok2 = visibleInvariant(original, updated, f.changes.filter(c => c.suffix).map(c => c.suffix))
  return ok1 && ok2
}

// ── 쓰기 중지 점검 ──────────────────────────────────────────────────────────
export function writerCheck() {
  const fails = []
  const ps = (cmd) => { try { return execFileSync('powershell.exe', ['-NoProfile', '-Command', cmd], { encoding: 'utf8', timeout: 30000 }) } catch (e) { return null } }
  const win = ps("Get-CimInstance Win32_Process | Where-Object { $_.Name -match '^(Obsidian|claude|node|codex|gemini)\\.exe$' } | ForEach-Object { \"$($_.ProcessId)`t$($_.Name)`t$($_.CommandLine)\" }")
  if (win == null) fails.push('Windows 프로세스 목록 조회 실패 → powershell.exe 동작 확인 후 재실행')
  else for (const line of win.split(/\r?\n/).filter(Boolean)) {
    const [pid, name, cmd = ''] = line.split('\t')
    if (/^obsidian/i.test(name)) fails.push(`Obsidian.exe 실행 중(PID ${pid}) → Obsidian 을 닫고 다시 실행`)
    else if (/^claude/i.test(name) && /--chrome-native-host/.test(cmd)) continue // Chrome 확장 네이티브 호스트 — 세션 아님, 위키 쓰기 없음
    else if (/^claude/i.test(name)) fails.push(`Windows claude.exe 실행 중(PID ${pid}) → 다른 Claude 창을 닫거나 작업을 멈춘 뒤 재실행`)
    else if (/codex|gemini/i.test(name + ' ' + cmd) && /^(node|codex|gemini)/i.test(name)) fails.push(`Windows ${name} (codex/gemini) 실행 중(PID ${pid}) → 해당 CLI 를 종료 후 재실행`)
  }
  // WSL: 자기 조상 프로세스 제외
  const anc = new Set(); let p = process.pid
  for (let i = 0; i < 50 && p > 1; i++) { anc.add(p); try { p = Number(fs.readFileSync(`/proc/${p}/stat`, 'utf8').split(') ')[1].split(' ')[1]) } catch (e) { break } }
  const out = spawnSync('pgrep', ['-af', '(^|/)(claude|codex|gemini)( |$)|l2-loop\\.js'], { encoding: 'utf8' }).stdout || ''
  for (const line of out.split('\n').filter(Boolean)) {
    const pid = Number(line.split(' ')[0])
    if (anc.has(pid)) continue
    if (/pgrep/.test(line)) continue
    fails.push(`WSL 프로세스 실행 중(PID ${pid}: ${line.slice(line.indexOf(' ') + 1, 80)}) → 다른 세션을 종료하거나 멈춘 뒤 재실행`)
  }
  const gw = spawnSync('systemctl', ['--user', 'is-active', 'hermes-gateway'], { encoding: 'utf8' }).stdout.trim()
  if (gw === 'active') fails.push('hermes-gateway 활성(위키 쓰는 cron 동작 가능) → `systemctl --user stop hermes-gateway` 후 재실행(적용 끝나면 start)')
  if (process.env.MAIA_AUTOL2_OFF !== '1') fails.push('MAIA_AUTOL2_OFF=1 없이 실행됨 → `MAIA_AUTOL2_OFF=1 node repair.mjs apply …` 로 재실행')
  return fails
}

// ── CLI ───────────────────────────────────────────────────────────────────
function summarize(pl, extra = {}) {
  const byRule = {}
  for (const f of pl.files) for (const c of (f.changes || [])) byRule[c.rule] = (byRule[c.rule] || 0) + 1
  const rep = {}
  for (const r of pl.reports) { const k = `${r.rule}:${r.kind}`; rep[k] = (rep[k] || 0) + 1 }
  return { rules: pl.rules, changedFiles: pl.files.length, changes: byRule, creates: pl.creates?.length || 0, reports: rep, ...extra }
}

async function main() {
  const [cmd, ...a] = process.argv.slice(2)
  const opt = (k, d) => { const i = a.indexOf(k); return i >= 0 ? a[i + 1] : d }
  if (cmd === 'plan') {
    const rules = new Set(String(opt('--rules', 'R1,R2,R3,R4,R5,R6,R11')).split(','))
    const out = opt('--out'); if (!out) throw new Error('--out 필요')
    fs.mkdirSync(out, { recursive: true })
    const ctx = loadContext()
    let pl
    if (rules.has('R10')) { const r = planR10(ctx); pl = { rules: [...rules], at: new Date().toISOString(), files: r.files, creates: [], reports: r.reports, isolatedTotal: r.isolatedTotal } }
    else pl = plan(ctx, rules, { only: opt('--only') ? new Set(opt('--only').split(',')) : null })
    if (opt('--only') && rules.has('R1')) pl.creates = pl.creates.filter(c => !fs.existsSync(`${VAULT}/${c.id}`)) // 이미 만든 작업 페이지는 다시 만들지 않는다
    // 드라이런 자체 검증: 계획대로 적용한 결과가 검증을 통과하는가
    let bad = 0
    for (const f of pl.files) {
      const orig = fs.readFileSync(`${VAULT}/${f.id}`, 'utf8')
      const upd = transform(orig, f)
      if (!checkFile(orig, upd, f)) { bad++; f.verifyFail = true }
    }
    const planText = JSON.stringify(pl, null, 1)
    fs.writeFileSync(path.join(out, 'plan.json'), planText)
    const s = summarize(pl, { selfVerifyFail: bad, isolatedTotal: pl.isolatedTotal, planSha: sha256(Buffer.from(planText, 'utf8')) })
    fs.writeFileSync(path.join(out, 'summary.json'), JSON.stringify(s, null, 1))
    console.log(JSON.stringify(s, null, 1))
    if (bad) process.exitCode = 2
    return
  }
  if (cmd === 'apply') {
    const planBuf = fs.readFileSync(opt('--plan'))
    const planSha = sha256(planBuf)
    if (opt('--approve') !== planSha) { console.error(`적용 거부 — 승인된 계획 해시와 다름. 드라이런 보고의 planSha 를 --approve 로 넘겨야 한다(현재 ${planSha})`); process.exitCode = 5; return }
    const pl = JSON.parse(planBuf.toString('utf8'))
    if (pl.files.some(f => f.verifyFail)) throw new Error('드라이런 자체 검증 실패 파일이 있는 계획은 적용 불가')
    if (!a.includes('--skip-writer-check')) {
      const fails = writerCheck()
      if (fails.length) { console.error('적용 거부 — 쓰기 중지 점검 실패:\n' + fails.map(x => '  - ' + x).join('\n')); process.exitCode = 3; return }
    }
    const label = opt('--label', 'stage4-' + pl.rules.join('').toLowerCase())
    const targets = [...pl.files.map(f => `${VAULT}/${f.id}`), ...(pl.creates || []).map(c => `${VAULT}/${c.id}`), ...(pl.deletes || []).map(d => `${VAULT}/${d.id}`)]
    const snap = takeSnapshot(label, targets)
    // 새 파일(R1 작업 페이지)을 먼저 만들고, 하나라도 실패하면 기존 문서를 건드리지 않고 복구한다(codex L2 4a0f937a)
    const createRes = applyWrites(snap, (pl.creates || []).map(c => ({ path: `${VAULT}/${c.id}`, content: c.content, expectBeforeSha: null })))
    if (createRes.some(r => r.status !== 'done')) {
      const rec = recover(snap)
      console.error('적용 중단 — 새 페이지 생성 실패, 생성분 복구함:\n' + JSON.stringify({ createRes: createRes.filter(r => r.status !== 'done'), rec }, null, 1))
      process.exitCode = 6; return
    }
    const writes = []
    for (const f of pl.files) {
      const abs = `${VAULT}/${f.id}`
      const orig = fs.readFileSync(abs, 'utf8')
      const upd = transform(orig, f)
      writes.push({ path: abs, content: upd, expectBeforeSha: f.sha })
    }
    let res = createRes.concat(applyWrites(snap, writes))
    // 삭제(이동의 옛 위치) — 계획 시점 sha 와 같을 때만. 새 위치 생성이 전부 성공한 뒤에만 도달한다.
    // L2 16e2a6f4: 생성·참조 갱신이 하나라도 done 이 아니면 옛 파일을 지우지 않는다(링크 단절 방지 — 다음 실행에서 재처리)
    const writesAllDone = res.every(r => r.status === 'done')
    if (!writesAllDone && (pl.deletes || []).length) res = res.concat(pl.deletes.map(d => ({ path: `${VAULT}/${d.id}`, status: 'skipped', reason: 'writes-incomplete' })))
    else if ((pl.deletes || []).length) {
      const okDel = [], badDel = []
      for (const d of pl.deletes) { const abs = `${VAULT}/${d.id}`; (sha256(fs.readFileSync(abs)) === d.sha ? okDel : badDel).push(abs) }
      res = res.concat(badDel.map(p => ({ path: p, status: 'skipped', reason: 'changed-since-plan' })), applyDeletes(snap, okDel))
    }
    const late = a.includes('--skip-writer-check') ? [] : writerCheck()
    const tally = res.reduce((m, r) => (m[r.status] = (m[r.status] || 0) + 1, m), {})
    fs.writeFileSync(path.join(snap, 'apply-result.json'), JSON.stringify({ plan: opt('--plan'), planSha, tally, res, writerCheckAfter: late }, null, 1))
    console.log(JSON.stringify({ snap, planSha, tally, skipped: res.filter(r => r.status !== 'done'), writerCheckAfter: late }, null, 1))
    return
  }
  if (cmd === 'verify') {
    const snap = opt('--snap'); const pl = JSON.parse(fs.readFileSync(opt('--plan'), 'utf8'))
    let ok = 0; const fail = [], notWritten = []
    const ar = JSON.parse(fs.readFileSync(path.join(snap, 'apply-result.json'), 'utf8'))
    const done = new Set(ar.res.filter(r => r.status === 'done').map(r => r.path))
    for (const c of pl.creates || []) { const abs = `${VAULT}/${c.id}`; if (!done.has(abs)) notWritten.push(c.id); else if (!fs.existsSync(abs) || fs.readFileSync(abs, 'utf8') !== c.content) fail.push(c.id + ' :: create-mismatch'); else ok++ }
    for (const d of pl.deletes || []) { const abs = `${VAULT}/${d.id}`; if (!done.has(abs)) notWritten.push(d.id); else if (fs.existsSync(abs)) fail.push(d.id + ' :: still-exists'); else ok++ }
    for (const f of pl.files) {
      if (!done.has(`${VAULT}/${f.id}`)) { notWritten.push(f.id); continue }
      try {
        const orig = fs.readFileSync(path.join(snap, 'files', `${VAULT}/${f.id}`.replace(/^\//, '')), 'utf8')
        const cur = fs.readFileSync(`${VAULT}/${f.id}`, 'utf8')
        if (checkFile(orig, cur, f)) ok++; else fail.push(f.id)
      } catch (e) { fail.push(f.id + ' :: ' + e.message) }
    }
    console.log(JSON.stringify({ ok, fail, notWritten }, null, 1))
    if (fail.length) process.exitCode = 4
    return
  }
  console.error('usage: repair.mjs plan|apply|verify …')
  process.exitCode = 1
}

if (import.meta.url === `file://${process.argv[1]}`) main().catch(e => { console.error(e.stack || e); process.exit(1) })
