#!/usr/bin/env node
// 리뷰 원인 연결 일괄 처리기 (2026-12-01). 계획서: docs/multiagent/plans/2026-12-01-wiki-review-origin-linking-plan.md
// 계획(plan.json)만 만든다 — 적용·검증은 repair.mjs apply/verify(저널·스냅샷·쓰기 중지 점검·sha 대조).
// usage:
//   node origin-link.mjs plan  --project ModuCare --out <dir>      리뷰→원인 링크 + 원문 연결 페이지 생성
//   node origin-link.mjs sync  --project ModuCare --out <dir>      원문 연결 페이지 autogen 구역(판·하위·리뷰 목록) 재생성
//   node origin-link.mjs move  --from superpowers --to StarFollow --out <dir>   잘못 분류된 위키 폴더 이동
//   node origin-link.mjs measure [--project P]                     허브 제외 연결·원인 연결률 실측
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { editFrontmatter, refsOf } from './refs-core.mjs'
import { checkFile, transform } from './repair.mjs'
import { sha256 } from './journal.mjs'
const require = createRequire(import.meta.url)
const O = require(path.join(os.homedir(), '.ai-bootstrap', 'wiki-origin.js'))
const L = require(path.join(os.homedir(), '.ai-bootstrap', 'wiki-lint.js'))
const V = process.env.WIKI_KB_VAULT || '/mnt/d/BestConsulting_OS'
const SKIP_DIRS = new Set(['actions-runner', '_work', '.worktrees', 'worktrees', 'node_modules', '.git', '.next', '.open-next', '.wrangler', 'dist', 'build', '.turbo', 'coverage', '.vercel'])

const walk = (d, o = [], filter = () => true) => {
  let es; try { es = fs.readdirSync(d, { withFileTypes: true }) } catch (e) { return o }
  for (const e of es) {
    if (SKIP_DIRS.has(e.name) || e.name.startsWith('.claude')) continue
    const p = path.join(d, e.name)
    if (e.isDirectory()) walk(p, o, filter); else if (filter(p)) o.push(p)
  }
  return o
}
const FM_RE = /^﻿?---\r?\n([\s\S]*?)\r?\n---/
// 작은따옴표 값(Windows 경로를 Obsidian 이 읽게 바꾼 형태, 2026-12-01)은 역슬래시가 글자 그대로 — '' 만 ' 로
export const fmVal = (t, k) => { const m = t.match(FM_RE); if (!m) return null; const r = m[1].match(new RegExp(`^${k}:\\s*(.*)$`, 'm')); if (!r) return null; const v = r[1].trim(); const sq = v.match(/^'(.*)'$/); return sq ? sq[1].replace(/''/g, "'") : v.replace(/^"(.*)"$/, '$1').replace(/\\\\/g, '\\') }
export function chainOf(base) {
  const b = base.replace(/\.md$/i, '')
  let m = b.match(/^(.*?)-l2-(aggregation|deepen|codex|gemini|claude|glm)(?:-|$)/)
  if (m && m[1]) return m[1]
  m = b.match(/^(.*)-l2(?:-.*)?$/)
  return m && m[1] ? m[1] : b
}
const isAggName = b => /-l2-(aggregation|deepen)-/.test(b)
const hubIds = p => [`wiki/projects/${p}/${p}`, `wiki/projects/${p}/_index`]
const vid = abs => abs.slice(V.length + 1).replace(/\.md$/i, '')
let REPOS = [] // loadCtx 가 설정 — 주 repo 판정(보조 repo 는 family_key 에 repo 이름 접두)
const keyOf = (root, f) => O.familyKey(root, f, { primary: O.isPrimaryRepo(root, REPOS), repos: REPOS })

// ── 색인 ────────────────────────────────────────────────────────────────────
function repoIndex(repos) {
  const files = repos.flatMap(r => walk(r, [], p => /\.(md|sql)$/i.test(p) && !O.isSnapshotPath(p) && !/[\\/]\.ai-bootstrap[\\/]tmp[\\/]/.test(p)).map(f => ({ f, root: r })))
  const bySlug = new Map(), byFam = new Map(), byFamRaw = new Map()
  const push = (m, k, v) => (m.get(k) || m.set(k, []).get(k)).push(v)
  for (const x of files) {
    const b = path.basename(x.f)
    push(bySlug, O.asciiSlug(b), x)
    push(byFam, O.asciiSlug(O.familyOf(b)), x)
    push(byFamRaw, O.familyOf(b).toLowerCase(), x)
  }
  return { files, bySlug, byFam, byFamRaw }
}
function gitHistory(repo) {
  // 옛 이름(slug) → 후보들. 같은 이름이 여러 경로면 모두 보존해 모호를 판정한다(L2 8fb21030).
  const out = { renamed: new Map(), deleted: new Map() }
  let txt = ''
  try { txt = execFileSync('git', ['-C', repo, 'log', 'HEAD', '-M', '--name-status', '--format=@%H', '--diff-filter=RD', '--', '*.md', '*.sql'], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, timeout: 120000 }) } catch (e) { return out }
  let commit = null
  const push = (m, k, v) => { const a = m.get(k) || m.set(k, []).get(k); if (!a.some(x => x.path === v.path)) a.push(v) }
  for (const line of txt.split('\n')) {
    if (line.startsWith('@')) { commit = line.slice(1); continue }
    const p = line.split('\t')
    if (/^R\d*$/.test(p[0]) && p[2]) push(out.renamed, O.asciiSlug(path.basename(p[1])), { from: path.join(repo, p[1]), path: path.join(repo, p[2]) }) // 최신→과거 순
    else if (p[0] === 'D' && p[1]) push(out.deleted, O.asciiSlug(path.basename(p[1])), { path: path.join(repo, p[1]), commit })
  }
  // 이름 변경 사슬 끝까지(후보마다)
  for (const arr of out.renamed.values()) for (const v of arr) {
    let cur = v.path, n = 0
    while (!fs.existsSync(cur) && n++ < 10) { const nx = (out.renamed.get(O.asciiSlug(path.basename(cur))) || []).find(x => x.from === cur); if (!nx) break; cur = nx.path }
    v.final = cur
  }
  return out
}
function snapshotDirs() {
  const d = [path.join(os.homedir(), '.ai-bootstrap', 'tmp', 'snap')]
  try { for (const u of fs.readdirSync('/mnt/c/Users')) d.push(`/mnt/c/Users/${u}/.ai-bootstrap/tmp/snap`) } catch (e) {}
  return d.filter(x => { try { return fs.statSync(x).isDirectory() } catch (e) { return false } })
}

// ── 원인 판정 ────────────────────────────────────────────────────────────────
function makeResolver(project, ctx) {
  const { ri, hist, wikiBySlug, rules, repos, snapDirs } = ctx
  let shaIdx = null, headIdx = null
  const unique = (arr) => {
    if (!arr || !arr.length) return { none: true }
    const keys = new Set(arr.map(x => keyOf(x.root, x.f)))
    if (keys.size > 1) return { ambiguous: true, cands: arr.map(x => x.f).slice(0, 4) }
    const nonArch = arr.filter(x => !/[\\/]archive[\\/]/.test(x.f))
    const pick = (nonArch.length ? nonArch : arr).sort((a, b) => b.f.localeCompare(a.f))[0]
    return { hit: pick }
  }
  const viaPathValue = (val) => {
    if (!val) return null
    const tokens = String(val).replace(/\\{2,}/g, '\\').split(/\s+·\s+|\s*,\s*/).map(s => s.trim().replace(/^`|`$/g, '').replace(/\s*\(.*\)$/, '').replace(/^(?:repo|path|원문|경로)\s*:?\s+/i, '').replace(/^(?:repo|path|원문|경로):\s*/i, '')).filter(Boolean)
    for (const t of tokens) {
      if (!/[\\/]|\.(md|sql)$/i.test(t)) continue
      if (O.isSnapshotPath(t)) continue
      const loc = O.toLocalPath(t)
      const cands = path.isAbsolute(loc) ? [loc] : repos.map(r => path.join(r, loc))
      for (const c of cands) if (fs.existsSync(c)) {
        if (c.startsWith(V + '/wiki/')) return { kind: 'wiki', id: vid(c), how: 'frontmatter' }
        const root = repos.find(r => c.startsWith(r + '/')) || O.findRepoRoot(c)
        if (root) return { kind: 'repo', path: c, root, how: 'frontmatter' }
      }
      // 명시 경로가 사라진 경우(옛 OneDrive 절대경로 등): 같은 파일명 중 repo 상대 경로 꼬리가 일치하는 것만(L2 34b7b283)
      const tail = loc.replace(/\\/g, '/').toLowerCase()
      const hits = (ri.bySlug.get(O.asciiSlug(path.basename(loc))) || []).filter(x => { const rel = path.relative(x.root, x.f).replace(/\\/g, '/').toLowerCase().replace(/(^|\/)archive\/\d{4}-\d{2}(?=\/)/, ''); const t2 = tail.replace(/(^|\/)archive\/\d{4}-\d{2}(?=\/)/, ''); return t2 === rel || t2.endsWith('/' + rel) }) // 보관함 이동은 같은 문서
      const u = unique(hits)
      if (u.hit) return { kind: 'repo', path: u.hit.f, root: u.hit.root, how: 'frontmatter-basename' }
      // (꼬리 일치가 없을 때만) 명시 경로가 git 이력에서 삭제된 파일과 정확히 같으면 그 삭제 기록(overrides 로 삭제된 원문을 지정할 때)
      if (path.isAbsolute(loc)) for (const h of hist) for (const arr of h.h.deleted.values()) { const d = arr.find(x => x.path === loc); if (d) return { kind: 'repo', path: d.path, root: h.repo, deleted: d.commit, how: 'frontmatter-git-deleted' } }
    }
    return null
  }
  const viaName = (name, how) => {
    const raw = String(name).replace(/\.md$/i, '')
    const w = wikiBySlug.get(O.asciiSlug(raw))
    if (w) return { kind: 'wiki', id: w, how: how + '-wiki' }
    let u = unique(ri.bySlug.get(O.asciiSlug(raw)))
    if (u.hit) return { kind: 'repo', path: u.hit.f, root: u.hit.root, how: how + '-file' }
    if (u.ambiguous) return { kind: 'unresolved', reason: 'ambiguous-file', cands: u.cands }
    u = unique(ri.byFamRaw.get(O.familyOf(raw).toLowerCase()))
    if (u.hit) return { kind: 'repo', path: u.hit.f, root: u.hit.root, how: how + '-family' }
    u = unique(ri.byFam.get(O.asciiSlug(O.familyOf(raw))))
    if (u.hit) return { kind: 'repo', path: u.hit.f, root: u.hit.root, how: how + '-family-slug' }
    if (u.ambiguous) return { kind: 'unresolved', reason: 'ambiguous-family', cands: u.cands }
    return null
  }
  const viaDocNumber = (name) => {
    const re = rules.projects?.[project]?.docNumber
    if (!re) return null
    const m = String(name).match(new RegExp('^' + re, 'i')); if (!m) return null
    const want = new RegExp('^' + re.replace('(\\d+)', m[1].replace(/^0+/, '0*')) + '(?:[_-]|$)', 'i')
    const fams = new Map()
    for (const x of ri.files) { const b = path.basename(x.f); if (want.test(b)) fams.set(keyOf(x.root, x.f), x) }
    if (fams.size === 1) { const x = [...fams.values()][0]; return { kind: 'repo', path: x.f, root: x.root, how: 'doc-number' } }
    if (fams.size > 1) return { kind: 'unresolved', reason: 'ambiguous-doc-number', cands: [...fams.keys()].slice(0, 4) }
    return null
  }
  const viaHistory = (name) => {
    const k = O.asciiSlug(name)
    const ren = [], del = []
    for (const h of hist) {
      for (const v of h.h.renamed.get(k) || []) if (v.final && fs.existsSync(v.final)) ren.push({ path: v.final, root: h.repo })
      for (const d of h.h.deleted.get(k) || []) if (!fs.existsSync(d.path)) del.push({ ...d, root: h.repo }) // 현재 HEAD 에 다시 있으면 삭제 아님
    }
    const rk = new Set(ren.map(x => keyOf(x.root, x.path)))
    if (rk.size === 1) return { kind: 'repo', path: ren[0].path, root: ren[0].root, how: 'git-rename' }
    if (rk.size > 1) return { kind: 'unresolved', reason: 'ambiguous-git-rename', cands: [...rk].slice(0, 4) }
    const dk = new Set(del.map(x => keyOf(x.root, x.path)))
    if (dk.size === 1) return { kind: 'repo', path: del[0].path, root: del[0].root, deleted: del[0].commit, how: 'git-deleted' }
    if (dk.size > 1) return { kind: 'unresolved', reason: 'ambiguous-git-deleted', cands: [...dk].slice(0, 4) }
    return null
  }
  const viaSnapshot = (chain) => {
    for (const d of snapDirs) {
      const f = path.join(d, chain + '.md')
      if (!fs.existsSync(f)) continue
      if (!shaIdx) { shaIdx = new Map(); for (const x of ri.files) { try { const s = sha256(fs.readFileSync(x.f)); (shaIdx.get(s) || shaIdx.set(s, []).get(s)).push(x) } catch (e) {} } }
      const s = sha256(fs.readFileSync(f))
      const u = unique(shaIdx.get(s)); if (u.hit) return { kind: 'repo', path: u.hit.f, root: u.hit.root, how: 'snapshot-sha' }
      const h = (fs.readFileSync(f, 'utf8').match(/^#\s+(.+)$/m) || [])[1]
      if (h) {
        if (!headIdx) { headIdx = new Map(); for (const x of ri.files) { try { const hh = (fs.readFileSync(x.f, 'utf8').slice(0, 4000).match(/^#\s+(.+)$/m) || [])[1]; if (hh) (headIdx.get(hh.trim()) || headIdx.set(hh.trim(), []).get(hh.trim())).push(x) } catch (e) {} } }
        const u2 = unique(headIdx.get(h.trim())); if (u2.hit) return { kind: 'repo', path: u2.hit.f, root: u2.hit.root, how: 'snapshot-heading' }
      }
    }
    return null
  }
  // 본문 명시 경로 + 이름 일치: 리뷰 본문이 언급한 실재 원문 중, 파일명이 묶음 이름(접미 -plan/-spec/-design 제외)을 포함하는 계열이 정확히 1개
  const viaBody = (chain, docs) => {
    const name = O.stripSnapHash(chain).toLowerCase()
    const kind = /-plan$/.test(name) ? 'plans' : /-(spec|design)$/.test(name) ? 'specs' : null
    const core = name.replace(/-(plan|spec|design)$/, '')
    if (core.replace(/[^a-z0-9]/g, '').length < 6) return null
    const seen = new Map()
    for (const d of docs) {
      const body = d.text.replace(/\\{2,}/g, '\\')
      for (const m of body.matchAll(/(?:[A-Za-z]:\\[^\s"'`|)\]]+|(?:\/[^\s"'`|)\]]+)|(?:\b(?:docs|specs?|plans?)\/[^\s"'`|)\]]+))\.(?:md|sql)\b/g)) {
        const t = m[0]
        if (O.isSnapshotPath(t)) continue
        const loc = O.toLocalPath(t)
        const cands = path.isAbsolute(loc) ? [loc] : repos.map(r => path.join(r, loc))
        for (const c of cands) {
          if (!fs.existsSync(c) || !O.asciiSlug(path.basename(c)).includes(core)) continue
          const root = repos.find(r => c.startsWith(r + '/')) || O.findRepoRoot(c); if (!root) continue
          seen.set(keyOf(root, c), { path: c, root })
        }
      }
    }
    let cand = [...seen.entries()]
    if (cand.length > 1 && kind) cand = cand.filter(([k]) => new RegExp(`(^|/)${kind}(/|$)`).test(k.slice(0, k.lastIndexOf('/'))))
    if (cand.length === 1) return { kind: 'repo', ...cand[0][1], how: 'body-path' }
    if (cand.length > 1) return { kind: 'unresolved', reason: 'ambiguous-body-path', cands: cand.map(([k]) => k).slice(0, 4) }
    return null
  }
  // 날짜로 시작하는 묶음 이름의 접두 일치: <날짜-주제>-plan → plans/ 안 '<날짜-주제>-' 로 시작하는 계열이 정확히 1개
  const viaPrefix = (chain) => {
    const name = O.stripSnapHash(chain).toLowerCase()
    if (!/^\d{4}-\d{2}-\d{2}-[a-z0-9]/.test(name)) return null
    const kind = /-plan$/.test(name) ? 'plans' : /-(spec|design)$/.test(name) ? 'specs' : null
    const core = name.replace(/-(plan|spec|design)$/, '')
    const fams = new Map()
    for (const x of ri.files) {
      const sl = O.asciiSlug(O.familyOf(path.basename(x.f)))
      if (sl !== core && !sl.startsWith(core + '-')) continue
      const k = keyOf(x.root, x.f)
      if (kind && !new RegExp(`(^|/)${kind}(/|$)`).test(k.slice(0, k.lastIndexOf('/')))) continue
      fams.set(k, x)
    }
    if (fams.size === 1) { const x = [...fams.values()][0]; return { kind: 'repo', path: x.f, root: x.root, how: 'name-prefix' } }
    if (fams.size > 1) return { kind: 'unresolved', reason: 'ambiguous-prefix', cands: [...fams.keys()].slice(0, 4) }
    return null
  }
  return function resolve(chain, docs) {
    const ov = rules.overrides?.[`${project}/${chain}`]
    if (ov) { const r = viaPathValue(ov); if (r) return { ...r, how: 'override' } }
    for (const cp of rules.projects?.[project]?.chainPatterns || []) if (new RegExp(cp.pattern).test(chain)) { const r = viaPathValue(cp.path); if (r) return { ...r, how: 'chain-pattern' } }
    let amb = null
    for (const k of ['source_path', 'repo_ref', 'artifact_ref', 'artifact']) {
      for (const d of docs) {
        const v = fmVal(d.text, k); if (!v) continue
        const r = viaPathValue(v); if (r) return r
        if (!/[\\/]/.test(v)) { const n = viaName(O.stripSnapHash(v), 'fm-name'); if (n && n.kind !== 'unresolved') return n; if (n) amb = amb || n }
      }
    }
    // refs 의 위키링크 아닌 경로 문자열(수동 리뷰가 원문 경로를 refs 에 적은 경우)
    for (const d of docs) for (const x of refsOf(d.text)) {
      if (/^\[\[/.test(x)) continue
      const r = viaPathValue(x); if (r) return { ...r, how: 'refs-path' }
    }
    const name = O.stripSnapHash(chain)
    for (const step of [() => viaName(name, 'name'), () => viaDocNumber(name), () => viaHistory(name), () => viaSnapshot(chain), () => viaBody(chain, docs), () => viaPrefix(chain)]) {
      const r = step(); if (!r) continue
      if (r.kind === 'unresolved') { amb = amb || r; continue }
      return r
    }
    // 마지막: 이미 걸려 있는 원인 링크(사람이 단 링크·이전 적용분) — 원문 연결 페이지면 그 원문, 프로젝트의 결정·설계·작업 문서면 그 문서.
    // 다른 판정이 모두 실패한 묶음에만 닿으므로 기존 판정은 바뀌지 않는다. 핸드오프·리뷰·허브는 원인으로 보지 않는다.
    const ex = viaExistingLink(docs); if (ex) return ex
    return amb || { kind: 'unresolved', reason: 'no-match' }
  }
  function viaExistingLink(docs) {
    const pre = `wiki/projects/${project}/`
    const targets = docs.flatMap(d => refsOf(d.text).filter(r => /^\[\[/.test(r)).map(r => r.replace(/^\[\[|\]\]$/g, '').split('|')[0].split('#')[0].trim()))
    const idOf = t => t.includes('/') ? t.replace(/\.md$/i, '') : wikiBySlug.get(O.asciiSlug(t)) || null
    for (const t of targets) { // 원문 연결 페이지 우선
      const id = idOf(t); if (!id || !id.startsWith(pre + 'sources/')) continue
      let txt; try { txt = fs.readFileSync(`${V}/${id}.md`, 'utf8') } catch (e) { continue }
      const m = txt.slice(0, 3000).match(/^repo_paths:\n\s+-\s+"([^"]+)"/m); if (!m) continue
      const loc = O.toLocalPath(m[1].replace(/\\\\/g, '\\')); if (!fs.existsSync(loc)) continue
      const root = repos.find(r => loc.startsWith(r + '/')) || O.findRepoRoot(loc)
      if (root) return { kind: 'repo', path: loc, root, how: 'existing-link' }
    }
    for (const t of targets) {
      const id = idOf(t); if (!id || !id.startsWith(pre)) continue
      if (/\/(reviews|handoffs|sources)\//.test(id) || hubIds(project).includes(id)) continue
      if (fs.existsSync(`${V}/${id}.md`)) return { kind: 'wiki', id, how: 'existing-link' }
    }
    return null
  }
}

// ── 리뷰 수집 ────────────────────────────────────────────────────────────────
function collectReviews(folders) {
  const docs = []
  // reviews/ + 초기(2026-06 초) 리뷰가 모인 handoffs/reviews/ — 폴더 목차 reviews.md 는 리뷰가 아니다
  for (const f of folders) for (const sub of ['reviews', 'handoffs/reviews']) for (const abs of walk(path.join(V, 'wiki', 'projects', f, sub), [], p => p.endsWith('.md') && !(sub === 'handoffs/reviews' && path.basename(p) === 'reviews.md'))) {
    const text = fs.readFileSync(abs, 'utf8'); docs.push({ abs, id: vid(abs), base: path.basename(abs, '.md'), text })
  }
  const exists = new Set(docs.map(d => d.base.toLowerCase()))
  const chains = new Map()
  for (const d of docs) {
    d.chain = chainOf(d.base)
    // head = 존재하는 집계/심화 문서를 refs 로 가리키지 않는 리뷰(그런 원문 라운드는 집계를 통해 이어진다)
    const refTargets = refsOf(d.text).map(r => r.replace(/^\[\[|\]\]$/g, '').split('|')[0].split('/').pop().toLowerCase())
    d.head = !refTargets.some(t => isAggName(t) && exists.has(t))
    ;(chains.get(d.chain) || chains.set(d.chain, []).get(d.chain)).push(d)
  }
  return chains
}

function loadCtx(project) {
  const rules = O.loadRules()
  const pr = rules.projects?.[project]; if (!pr) throw new Error('규칙에 프로젝트 없음: ' + project)
  const repos = pr.repos.filter(r => fs.existsSync(r))
  REPOS = pr.repos
  const ri = repoIndex(repos)
  const hist = repos.map(r => ({ repo: r, h: gitHistory(r) }))
  const wikiBySlug = new Map()
  for (const abs of walk(path.join(V, 'wiki', 'projects', project), [], p => p.endsWith('.md') && !/[\\/](reviews|sources)[\\/]/.test(p))) wikiBySlug.set(O.asciiSlug(path.basename(abs)), vid(abs))
  return { rules, repos, ri, hist, wikiBySlug, snapDirs: snapshotDirs(), pr }
}

// ── plan ────────────────────────────────────────────────────────────────────
function planOrigin(project, folders) {
  const ctx = loadCtx(project)
  const resolve = makeResolver(project, ctx)
  const chains = collectReviews(folders)
  const res = new Map()
  for (const [c, docs] of chains) res.set(c, resolve(c, docs))
  // 계열(원문 연결 페이지) — 리뷰된 계열 + 그 상위 사슬
  const allFam = new Map()
  for (const x of ctx.ri.files) { const k = keyOf(x.root, x.f); (allFam.get(k) || allFam.set(k, { root: x.root, files: [] }).get(k)).files.push(x.f) }
  const fams = new Map() // key → {root, files, chains:[], deleted}
  const want = (key, root, extra = {}) => { if (!fams.has(key)) fams.set(key, { root, files: (allFam.get(key) || { files: [] }).files.slice(), chains: [], ...extra }); return fams.get(key) }
  for (const [c, r] of res) if (r.kind === 'repo') {
    const key = keyOf(r.root, r.path)
    const fe = want(key, r.root, r.deleted ? { deleted: r.deleted } : {})
    if (!fe.files.length) fe.files.push(r.path)
    fe.chains.push(c); r.key = key
  }
  // 본문 언급(문서 번호) — 최신판 앞 120줄
  const numRe = ctx.pr.docNumber ? new RegExp(ctx.pr.docNumber, 'gi') : null
  const famByNum = new Map()
  if (numRe) for (const k of allFam.keys()) { const m = k.slice(k.lastIndexOf('/') + 1).match(new RegExp('^' + ctx.pr.docNumber, 'i')); if (m) { const n = String(+m[1]); famByNum.set(n, famByNum.has(n) ? null : k) } }
  const mentionsOf = (k) => {
    if (!numRe || !allFam.has(k)) return new Set()
    const latest = allFam.get(k).files.slice().sort((a, b) => a.localeCompare(b, 'en', { numeric: true })).pop()
    let head = ''; try { head = fs.readFileSync(latest, 'utf8').split('\n').slice(0, 120).join('\n') } catch (e) {}
    const out = new Set()
    for (const m of head.matchAll(numRe)) { const fk = famByNum.get(String(+m[1])); if (fk) out.add(fk) }
    return out
  }
  const parent = new Map(), parentUnres = new Set()
  const queue = [...fams.keys()]
  while (queue.length) {
    const k = queue.shift(); if (parent.has(k)) continue
    const p = O.parentOf(k, allFam, ctx.pr, mentionsOf)
    parent.set(k, p.parentKey)
    if (p.unresolved) parentUnres.add(k)
    if (p.parentKey && !fams.has(p.parentKey)) { want(p.parentKey, allFam.get(p.parentKey).root); queue.push(p.parentKey) }
  }
  // 페이지 id (같은 계열 이름이 여러 디렉터리 → 구분 이름)
  const nameCount = new Map()
  const baseName = k => O.pageId(project, k, false).split('/').pop().toLowerCase()
  for (const k of fams.keys()) { const n = baseName(k); nameCount.set(n, (nameCount.get(n) || 0) + 1) }
  const idOf = new Map()
  for (const k of fams.keys()) {
    // 후보 id 마다 디스크 소유 계열 확인 — 없거나 같은 계열일 때만 사용(L2 e0ba100f: 남의 페이지를 덮어쓰지 않음)
    const owned = id => { const abs = `${V}/${id}.md`; return !fs.existsSync(abs) || fmVal(fs.readFileSync(abs, 'utf8'), 'family_key') === k }
    const cands = nameCount.get(baseName(k)) > 1 ? [O.pageId(project, k, true)] : [O.pageId(project, k, false), O.pageId(project, k, true)]
    const id = cands.find(owned)
    if (!id) throw new Error(`원문 페이지 id 를 확보할 수 없음(다른 계열이 차지): ${k} → ${cands.join(', ')}`)
    idOf.set(k, id)
  }
  { const seenId = new Map(); for (const [k, id] of idOf) { const l = id.toLowerCase(); if (seenId.has(l)) throw new Error(`원문 페이지 id 중복: ${id} ← ${seenId.get(l)} / ${k}`); seenId.set(l, k) } } // L2 fccc68fd
  const originId = r => r.kind === 'wiki' ? r.id : r.kind === 'repo' ? idOf.get(r.key) : null
  // 리뷰 목록(원인 페이지 autogen): 묶음의 head 중 집계 우선
  const reviewsOf = new Map()
  for (const [c, r] of res) { const id = originId(r); if (!id) continue; const heads = chains.get(c).filter(d => d.head); const agg = heads.filter(d => isAggName(d.base)); (reviewsOf.get(id) || reviewsOf.set(id, []).get(id)).push(...(agg.length ? agg : heads).map(d => d.id)) }
  const childrenOf = new Map()
  for (const [k, p] of parent) if (p) (childrenOf.get(idOf.get(p)) || childrenOf.set(idOf.get(p), []).get(idOf.get(p))).push(idOf.get(k))
  const autoOf = (k) => {
    const fe = fams.get(k), id = idOf.get(k)
    const versions = [...new Set(fe.files)].sort((a, b) => path.basename(a).localeCompare(path.basename(b), 'en', { numeric: true })).map(f => ({ label: O.versionLabel(f), path: f }))
    return { versions, children: [...new Set(childrenOf.get(id) || [])].sort(), reviews: [...new Set(reviewsOf.get(id) || [])].sort() }
  }
  const creates = [], files = [], reports = []
  for (const [k, fe] of fams) {
    const id = idOf.get(k), abs = `${V}/${id}.md`
    const pid = parent.get(k) ? idOf.get(parent.get(k)) : null
    if (fs.existsSync(abs)) { // 재실행 — 생성기 소유 페이지면 frontmatter(상위·원문 경로·refs)+autogen 갱신(L2 abd9ea1c), 아니면 autogen 만
      const cur = fs.readFileSync(abs, 'utf8'); const auto = autoOf(k)
      if (/^author: origin-link$/m.test(cur.slice(0, 2000))) {
        const date = fmVal(cur, 'date') || undefined
        const want = O.renderPage({ project, key: k, title: '', repoPaths: fe.deleted ? [] : [...new Set(fe.files)], parentId: pid, parentUnresolved: parentUnres.has(k), deleted: fe.deleted, auto, date })
        const fmText = want.match(/^---\n[\s\S]*?\n---\n/)[0]
        const f = { id: id + '.md', sha: sha256(Buffer.from(cur, 'utf8')), pointer: { fm: fmText, autogen: auto }, rule: 'O2' }
        if (transform(cur, f) !== cur) files.push(f)
      } else {
        const upd = O.replaceAutogen(cur, auto)
        if (upd != null && upd !== cur) files.push({ id: id + '.md', sha: sha256(Buffer.from(cur, 'utf8')), autogen: auto, rule: 'O2' })
      }
      continue
    }
    const content = O.renderPage({ project, key: k, title: k.slice(k.lastIndexOf('/') + 1), repoPaths: fe.deleted ? [] : [...new Set(fe.files)].sort(), parentId: pid, parentUnresolved: parentUnres.has(k), deleted: fe.deleted, auto: autoOf(k) })
    creates.push({ id: id + '.md', content, rule: 'O1', key: k })
  }
  const hubs = [...hubIds(project), ...folders.filter(f => f !== project).flatMap(hubIds)]
  const hubLink = `[[${O.hubId(project)}|${project}]]`
  const stats = { chains: chains.size, resolved: 0, unresolved: 0, by: {}, heads: 0, edits: 0 }
  const unresolved = []
  for (const [c, r] of res) {
    const id = originId(r)
    const hasHeads = chains.get(c).some(d => d.head)
    if (id) { stats.resolved++; stats.by[r.how] = (stats.by[r.how] || 0) + 1 } else if (!hasHeads) { stats.viaOtherChain = (stats.viaOtherChain || 0) + 1 } else { stats.unresolved++; unresolved.push({ chain: c, reason: r.reason, cands: r.cands || [], heads: chains.get(c).filter(d => d.head).map(d => d.id) }) }
    for (const d of chains.get(c).filter(d => d.head)) {
      stats.heads++
      const op = id
        ? { add: [O.wl(id)], remove: hubs, unset: ['origin', 'origin_reason'] }
        : { add: [hubLink], remove: hubs.filter(h => h !== O.hubId(project)), set: { origin: 'unresolved', origin_reason: r.reason || 'no-match' } }
      let upd
      try { upd = editFrontmatter(d.text, op) } catch (e) { reports.push({ id: d.id, kind: 'fm-error', detail: e.message.slice(0, 80) }); continue }
      if (upd === d.text) continue
      files.push({ id: d.id + '.md', sha: sha256(Buffer.from(d.text, 'utf8')), fm: op, rule: 'O3', chain: c })
      stats.edits++
    }
  }
  // 자체 검증
  let bad = 0
  for (const f of files) { const orig = fs.readFileSync(`${V}/${f.id}`, 'utf8'); if (!checkFile(orig, transform(orig, f), f)) { bad++; f.verifyFail = true } }
  stats.creates = creates.length; stats.parentUnresolved = parentUnres.size; stats.selfVerifyFail = bad
  // 표본(사람 대조용): 해결된 묶음 무작위 20
  const resolvedChains = [...res].filter(([, r]) => originId(r))
  const sample = []
  const pool = resolvedChains.slice()
  for (let i = pool.length - 1; i > 0; i--) { const j = Math.floor(seeded(i + pool.length) * (i + 1)); [pool[i], pool[j]] = [pool[j], pool[i]] }
  const EASY = new Set(['fm-name-file', 'frontmatter', 'fm-name-wiki', 'fm-name-family'])
  const risky = resolvedChains.filter(([, r]) => !EASY.has(r.how) && r.how !== 'chain-pattern')
  const picked = [...new Map([...risky, ...pool.slice(0, 20)].map(e => [e[0], e])).values()]
  for (const [c, r] of picked) {
    const head = chains.get(c).find(d => d.head) || chains.get(c)[0]
    const htitle = (head.text.match(/^#\s+(.+)$/m) || [])[1]
    let otitle = null
    if (r.kind === 'repo' && fs.existsSync(r.path)) otitle = (fs.readFileSync(r.path, 'utf8').slice(0, 4000).match(/^#\s+(.+)$/m) || [])[1]
    sample.push({ chain: c, how: r.how, origin: r.kind === 'repo' ? O.toRecordPath(r.path) : r.id, originTitle: otitle, reviewTitle: htitle })
  }
  return { plan: { stage: 'origin', project, at: new Date().toISOString(), rules: ['O1', 'O2', 'O3'], files, creates, reports }, stats, unresolved, sample }
}
function seeded(n) { const x = Math.sin(n * 9301 + 49297) * 233280; return x - Math.floor(x) }

// ── sync: autogen 재생성(멱등) ──────────────────────────────────────────────
// 원문 연결 페이지만 갱신 — 생성기 소유 페이지는 pointer(frontmatter+autogen), 그 밖은 autogen 구역만.
// (옛 필터는 autogen 만 골라 생성기 소유 페이지 = 전부를 빠뜨렸다 — 2026-12-01 정기 실행 도입 때 발견)
export function planSync(project) {
  const r = planOrigin(project, foldersOf(project))
  const files = r.plan.files.filter(f => (f.autogen != null || f.pointer != null) && f.id.startsWith(`wiki/projects/${project}/sources/`))
  return { plan: { stage: 'origin-sync', project, at: new Date().toISOString(), rules: ['O2'], files, creates: [], reports: [] }, stats: { autogenUpdates: files.length, pendingCreates: r.plan.creates.length, pendingEdits: r.plan.files.filter(f => f.fm).length } }
}
const foldersOf = p => [p, ...Object.entries(O.loadRules().folderAlias || {}).filter(([, to]) => to === p).map(([f]) => f)]

// ── move: 잘못 분류된 폴더 이동 ─────────────────────────────────────────────
function planMove(from, to) {
  const base = path.join(V, 'wiki', 'projects', from)
  const creates = [], deletes = [], reports = []
  for (const abs of walk(base, [], p => p.endsWith('.md'))) {
    const rel = abs.slice(base.length + 1)
    const isHubFile = rel === `${from}.md` || rel === '_index.md'
    const text = fs.readFileSync(abs, 'utf8')
    deletes.push({ id: vid(abs) + '.md', sha: sha256(Buffer.from(text, 'utf8')) })
    if (isHubFile) continue
    const dest = path.join(V, 'wiki', 'projects', to, rel)
    if (fs.existsSync(dest)) { reports.push({ id: rel, kind: 'collision' }); continue }
    let content = text
    if (FM_RE.test(text)) {
      content = editFrontmatter(text, { remove: hubIds(from), ...(refsOf(text).some(r => hubIds(from).some(h => r.toLowerCase().includes(h.toLowerCase()))) ? { add: [`[[${O.hubId(to)}|${to}]]`] } : {}), ...(fmVal(text, 'project') ? { set: { project: to } } : {}) })
      content = content.replace(new RegExp(`^project: "${to}"$`, 'm'), `project: ${to}`)
      // 이동 대상 파일을 가리키는 경로형 링크만 새 위치로(L2 1dcba521 — 접두 일괄 치환 금지)
      content = content.replace(new RegExp(`\\[\\[wiki/projects/${from}/([^\\]|#]+)`, 'g'), (m, rest) => fs.existsSync(path.join(base, rest + '.md')) && !/^(_index|${from})$/.test(rest) ? `[[wiki/projects/${to}/${rest}` : m)
    }
    creates.push({ id: vid(dest) + '.md', content, rule: 'M1', from: vid(abs) + '.md' })
  }
  // 외부 문서가 옛 경로를 경로형으로 가리키면 거부(L2 6ee01a96 — 이동이 링크를 끊지 않게). 이름형 링크는 위치와 무관하게 해석된다.
  const ext = walk(path.join(V, 'wiki'), [], q => q.endsWith('.md') && !q.startsWith(base + '/')).filter(q => fs.readFileSync(q, 'utf8').toLowerCase().includes(`wiki/projects/${from.toLowerCase()}/`))
  if (ext.length) throw new Error(`이동 거부 — 외부 문서 ${ext.length}개가 옛 경로를 가리킴. 먼저 링크를 고칠 것:\n` + ext.slice(0, 20).map(q => '  - ' + vid(q)).join('\n'))
  if (reports.some(r => r.kind === 'collision')) throw new Error('이동 충돌: ' + JSON.stringify(reports))
  return { plan: { stage: 'origin-move', at: new Date().toISOString(), rules: ['M1'], files: [], creates, deletes, reports }, stats: { creates: creates.length, deletes: deletes.length } }
}

// ── rename-dotted: 점 든 원문 연결 페이지 이름 정정(1회) — 새 이름으로 생성·옛 이름 삭제·refs 재작성 ──
function planRenameDotted() {
  const creates = [], deletes = [], files = [], map = new Map()
  for (const p of fs.readdirSync(path.join(V, 'wiki', 'projects'))) {
    let ls = []; try { ls = fs.readdirSync(path.join(V, 'wiki', 'projects', p, 'sources')) } catch (e) { continue }
    for (const f of ls) {
      const b = f.replace(/\.md$/i, ''); if (!b.includes('.')) continue
      const oldId = `wiki/projects/${p}/sources/${b}`, newId = `wiki/projects/${p}/sources/${b.replace(/\./g, '_')}`
      if (fs.existsSync(`${V}/${newId}.md`)) throw new Error('충돌: ' + newId)
      const text = fs.readFileSync(`${V}/${oldId}.md`, 'utf8')
      creates.push({ id: newId + '.md', content: text, rule: 'R-DOT', from: oldId + '.md' })
      deletes.push({ id: oldId + '.md', sha: sha256(Buffer.from(text, 'utf8')) })
      map.set(oldId.toLowerCase(), newId)
    }
  }
  if (!map.size) return { plan: { stage: 'origin-rename', at: new Date().toISOString(), rules: ['R-DOT'], files, creates, deletes, reports: [] }, stats: { renamed: 0 } }
  for (const abs of walk(path.join(V, 'wiki'), [], q => q.endsWith('.md'))) {
    const text = fs.readFileSync(abs, 'utf8')
    const olds = refsOf(text).map(r => r.replace(/^\[\[|\]\]$/g, '').split('|')[0].toLowerCase()).filter(t => map.has(t))
    if (!olds.length || deletes.some(d => `${V}/${d.id}` === abs)) continue
    const op = { remove: olds, add: olds.map(o => O.wl(map.get(o))) }
    files.push({ id: vid(abs) + '.md', sha: sha256(Buffer.from(text, 'utf8')), fm: op, rule: 'R-DOT' })
  }
  let bad = 0
  for (const f of files) { const orig = fs.readFileSync(`${V}/${f.id}`, 'utf8'); if (!checkFile(orig, transform(orig, f), f)) { bad++; f.verifyFail = true } }
  return { plan: { stage: 'origin-rename', at: new Date().toISOString(), rules: ['R-DOT'], files, creates, deletes, reports: [] }, stats: { renamed: map.size, refEdits: files.length, selfVerifyFail: bad } }
}

// ── measure ─────────────────────────────────────────────────────────────────
export function measure(only) {
  const index = L.buildIndex(V)
  const ids = index.ids.filter(i => /^wiki\/projects\//.test(i)).map(i => i.replace(/\.md$/, ''))
  const low = new Map(ids.map(i => [i.toLowerCase(), i]))
  const proj = i => i.split('/')[2]
  const isHub = i => L.isHubPath(i + '.md')
  const adj = new Map(ids.map(i => [i, new Set()]))
  const out = {}
  const texts = new Map()
  for (const id of ids) {
    let t; try { t = fs.readFileSync(`${V}/${id}.md`, 'utf8') } catch (e) { continue }
    texts.set(id, t)
    for (const l of L.extractLinks(t)) {
      if (!l.target) continue
      const r = L.resolveLink(index, `${V}/${id}.md`, l.target); if (r.status !== 'ok') continue
      const k = low.get(r.path.replace(/\.md$/, '').toLowerCase()); if (!k || k === id || isHub(k) || isHub(id)) continue
      adj.get(id).add(k); adj.get(k).add(id)
    }
  }
  const seen = new Set()
  for (const k of adj.keys()) {
    if (seen.has(k) || isHub(k)) continue
    const p = proj(k); if (only && p !== only) continue
    const st = [k], c = []; seen.add(k)
    while (st.length) { const x = st.pop(); c.push(x); for (const y of adj.get(x)) if (!seen.has(y)) { seen.add(y); st.push(y) } }
    const o = out[p] ||= { components: 0, reviewOnly: 0, largest: 0, heads: 0, headsWithOrigin: 0, headsUnresolved: 0, headsHubNoMark: 0, sourcePages: 0 }
    o.components++; o.largest = Math.max(o.largest, c.length)
    if (c.every(x => /\/reviews\//.test(x))) o.reviewOnly++
  }
  // 리뷰 head 원인 연결
  for (const p of Object.keys(out)) {
    const chains = collectReviews([p])
    for (const docs of chains.values()) for (const d of docs.filter(d => d.head)) {
      const o = out[p]; o.heads++
      // 실제로 해석되는 링크만 센다(L2 263c20a3) — 문자열에 /sources/ 가 있어도 깨졌으면 원인 없음
      const tg = refsOf(d.text).filter(r => /^\[\[/.test(r)).map(r => { const t = r.replace(/^\[\[|\]\]$/g, '').split('|')[0]; const x = L.resolveLink(index, `${V}/${d.id}.md`, t); return x.status === 'ok' ? x.path.replace(/\.md$/, '').toLowerCase() : null }).filter(Boolean)
      const pl = p.toLowerCase(), hl = hubIds(p).map(h => h.toLowerCase())
      if (tg.some(t => t.startsWith(`wiki/projects/${pl}/`) && (t.includes('/sources/') || (!t.includes('/reviews/') && !hl.includes(t))))) o.headsWithOrigin++
      else if (fmVal(d.text, 'origin') === 'unresolved') o.headsUnresolved++
      else if (tg.some(t => hubIds(p).map(h => h.toLowerCase()).includes(t))) o.headsHubNoMark++
    }
    try { out[p].sourcePages = fs.readdirSync(path.join(V, 'wiki', 'projects', p, 'sources')).filter(f => f.endsWith('.md')).length } catch (e) {}
  }
  return out
}

function main() {
  const [cmd, ...a] = process.argv.slice(2)
  const opt = (k, d) => { const i = a.indexOf(k); return i >= 0 ? a[i + 1] : d }
  if (cmd === 'measure') { console.log(JSON.stringify(measure(opt('--project')), null, 1)); return }
  const out = opt('--out'); if (!out) throw new Error('--out 필요')
  fs.mkdirSync(out, { recursive: true })
  let r
  if (cmd === 'plan') r = planOrigin(opt('--project'), foldersOf(opt('--project')))
  else if (cmd === 'sync') r = planSync(opt('--project'))
  else if (cmd === 'move') r = planMove(opt('--from'), opt('--to'))
  else if (cmd === 'rename-dotted') r = planRenameDotted()
  else { console.error('usage: origin-link.mjs plan|sync|move|measure'); process.exitCode = 1; return }
  const txt = JSON.stringify(r.plan, null, 1)
  fs.writeFileSync(path.join(out, 'plan.json'), txt)
  if (r.unresolved) fs.writeFileSync(path.join(out, 'unresolved.json'), JSON.stringify(r.unresolved, null, 1))
  if (r.sample) fs.writeFileSync(path.join(out, 'sample.json'), JSON.stringify(r.sample, null, 1))
  const s = { ...r.stats, planSha: sha256(Buffer.from(txt, 'utf8')) }
  fs.writeFileSync(path.join(out, 'summary.json'), JSON.stringify(s, null, 1))
  console.log(JSON.stringify(s, null, 1))
  if (r.stats.selfVerifyFail) process.exitCode = 2
}
if (import.meta.url === `file://${process.argv[1]}`) main()
