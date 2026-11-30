#!/usr/bin/env node
// 위키 허브 이름 변경 — `_index.md` → 폴더 이름과 같은 `{폴더}.md` + 허브로 가는 모든 링크 갱신 (2026-12-01).
// 계획: D:\BestConsulting_OS\wiki\projects\mission-control\dev-tasks\2026-12-01-wiki-hub-rename-and-island-link-plan.md
//  - 링크는 frontmatter 전 구간·본문(코드 구간 제외)에서 "해석 결과가 허브"인 것만 링크→링크로 바꾼다.
//  - 보이는 글자: 원래 별칭 유지. 별칭이 없거나 `_index` 이면 폴더(프로젝트) 이름.
//  - 허브 파일 자체는 내용(그 안의 허브 링크 갱신 포함)을 새 경로에 쓰고 옛 파일을 지운다(저널: 생성 + 삭제 → 조건부 복구).
// usage: node hub-rename.mjs plan --out <dir> [--create superpowers] | apply --plan <plan.json> --approve <sha> | verify --snap <dir> --plan <plan.json>
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { applyChanges, replayInverse, parseInner } from './repair-core.mjs'
import { takeSnapshot, applyWrites, applyDeletes, sha256 } from './journal.mjs'
import { writerCheck } from './repair.mjs'
const require = createRequire(import.meta.url)
const L = require(path.join(os.homedir(), '.ai-bootstrap', 'wiki-lint.js'))
const V = process.env.WIKI_KB_VAULT || '/mnt/d/BestConsulting_OS'
const noMd = s => s.replace(/\.md$/i, '')

// 모든 링크 토큰(frontmatter 포함, 코드 펜스·인라인 코드 제외)
export function allTokens(text) {
  const toks = []
  let fence = null, pos = 0
  const fmEnd = (() => { const m = text.match(/^\uFEFF?---\r?\n[\s\S]*?\r?\n---(\r?\n|$)/); return m ? m[0].length : 0 })()
  for (const line of text.split('\n')) {
    const s = pos; pos += line.length + 1
    if (s >= fmEnd) {
      const m = line.match(/^\s{0,3}(`{3,}|~{3,})/)
      if (fence) { if (m && m[1][0] === fence[0] && m[1].length >= fence.length && line.replace(/\r$/, '').trim() === m[1]) fence = null; continue }
      if (m) { fence = m[1]; continue }
    }
    const blocked = new Uint8Array(line.length)
    const re = /(`+)[\s\S]*?\1/g; let cm
    while ((cm = re.exec(line))) for (let i = cm.index; i < cm.index + cm[0].length; i++) blocked[i] = 1
    const lre = /\[\[([^\]\n]*)\]\]/g; let lm
    while ((lm = lre.exec(line))) if (!blocked[lm.index]) toks.push({ start: s + lm.index, end: s + lm.index + lm[0].length, raw: lm[0], inner: lm[1], tableRow: /^\s*\|/.test(line) })
  }
  return toks
}

export function newLink(tok, newId, dirName) {
  const p = parseInner(tok.inner)
  const sep = p.sep || (tok.tableRow ? '\\|' : '|')
  const alias = p.alias != null && p.alias.trim() !== '_index' ? p.alias : dirName
  return `[[${newId}${p.anchor != null ? '#' + p.anchor : ''}${sep}${alias}]]`
}

function plan(out, createProjects) {
  const index = L.buildIndex(V)
  const ids = index.ids.filter(i => /^wiki\//.test(i))
  const hubs = ids.filter(i => /\/_index\.md$/i.test(i)).map(old => {
    const dir = old.slice(0, old.lastIndexOf('/'))
    const name = dir.split('/').pop()
    return { old, oldId: noMd(old), dir, name, neu: `${dir}/${name}.md`, newId: `${dir}/${name}` }
  })
  for (const h of hubs) if (fs.existsSync(`${V}/${h.neu}`)) throw new Error('새 이름 충돌: ' + h.neu)
  const byOldKey = new Map(hubs.map(h => [h.oldId.toLowerCase(), h]))
  const files = [], hubFiles = []
  for (const id of ids) {
    const abs = `${V}/${id}`
    const buf = fs.readFileSync(abs); const text = buf.toString('utf8')
    const changes = []
    for (const tok of allTokens(text)) {
      const p = parseInner(tok.inner)
      if (!p.target) continue
      const r = L.resolveLink(index, abs, p.target)
      if (r.status !== 'ok') continue
      const h = byOldKey.get(String(r.path).toLowerCase())
      if (!h) continue
      const nw = newLink(tok, h.newId, h.name)
      if (nw !== tok.raw) changes.push({ start: tok.start, end: tok.end, old: tok.raw, new: nw, aliasChanged: parseInner(tok.inner).alias == null || parseInner(tok.inner).alias.trim() === '_index' })
    }
    const hub = hubs.find(h => h.old === id)
    if (hub) hubFiles.push({ ...hub, sha: sha256(buf), changes })
    else if (changes.length) files.push({ id, sha: sha256(buf), changes })
  }
  const creates = (createProjects || []).filter(p => !fs.existsSync(`${V}/wiki/projects/${p}/${p}.md`) && !fs.existsSync(`${V}/wiki/projects/${p}/_index.md`))
    .map(p => ({ id: `wiki/projects/${p}/${p}.md`, content: `---\ntype: project\nproject: ${p}\ndate: ${new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10)}\nstatus: active\nauthor: claude\nrefs:\n  - "[[wiki/concepts/concepts|공통 지식 목차]]"\n---\n\n# ${p} project wiki\n\n- 2026-12-01 허브 이름 변경 때 생성(이 프로젝트에는 허브가 없었다). 프로젝트 문서는 이 허브에서 출발한다.\n` }))
  const pl = { at: new Date().toISOString(), hubs: hubFiles, files, creates }
  const txt = JSON.stringify(pl, null, 1)
  fs.mkdirSync(out, { recursive: true }); fs.writeFileSync(path.join(out, 'plan.json'), txt)
  // 자체 검증
  let bad = 0
  for (const f of [...files, ...hubFiles]) {
    const o = fs.readFileSync(`${V}/${f.id || f.old}`, 'utf8'); const u = applyChanges(o, f.changes)
    if (!replayInverse(o, u, f.changes)) bad++
  }
  const sum = { hubs: hubFiles.map(h => `${h.old} → ${h.neu}`), linkFiles: files.length, links: files.reduce((s, f) => s + f.changes.length, 0) + hubFiles.reduce((s, h) => s + h.changes.length, 0), aliasToProjectName: [...files, ...hubFiles].reduce((s, f) => s + f.changes.filter(c => c.aliasChanged).length, 0), creates: creates.map(c => c.id), selfVerifyFail: bad, planSha: sha256(Buffer.from(txt, 'utf8')) }
  fs.writeFileSync(path.join(out, 'summary.json'), JSON.stringify(sum, null, 1))
  console.log(JSON.stringify(sum, null, 1))
}

function apply(planPath, approve, skipWriter) {
  const buf = fs.readFileSync(planPath); const sha = sha256(buf)
  if (approve !== sha) { console.error(`적용 거부 — planSha 불일치(현재 ${sha})`); process.exitCode = 5; return }
  if (!skipWriter) { const f = writerCheck(); if (f.length) { console.error('적용 거부 — 쓰기 중지 점검 실패:\n' + f.map(x => '  - ' + x).join('\n')); process.exitCode = 3; return } }
  const pl = JSON.parse(buf.toString('utf8'))
  const targets = [...pl.files.map(f => `${V}/${f.id}`), ...pl.hubs.flatMap(h => [`${V}/${h.old}`, `${V}/${h.neu}`]), ...pl.creates.map(c => `${V}/${c.id}`)]
  const snap = takeSnapshot('hub-rename', targets)
  // ① 새 허브 생성(내용 = 옛 허브 + 그 안의 링크 갱신) + 신규 허브 → ② 링크 갱신 → ③ 옛 허브 삭제. ①이 하나라도 실패하면 중단.
  const w1 = [...pl.hubs.map(h => { const o = fs.readFileSync(`${V}/${h.old}`); if (sha256(o) !== h.sha) throw new Error('허브 변경됨: ' + h.old); return { path: `${V}/${h.neu}`, content: applyChanges(o.toString('utf8'), h.changes), expectBeforeSha: null } }),
    ...pl.creates.map(c => ({ path: `${V}/${c.id}`, content: c.content, expectBeforeSha: null }))]
  const r1 = applyWrites(snap, w1)
  if (r1.some(r => r.status !== 'done')) { console.error('중단 — 새 허브 생성 실패', JSON.stringify(r1)); process.exitCode = 6; return }
  const r2 = applyWrites(snap, pl.files.map(f => { const o = fs.readFileSync(`${V}/${f.id}`, 'utf8'); return { path: `${V}/${f.id}`, content: sha256(Buffer.from(o, 'utf8')) === f.sha ? applyChanges(o, f.changes) : o, expectBeforeSha: f.sha } }))
  const r3 = applyDeletes(snap, pl.hubs.map(h => `${V}/${h.old}`))
  const tally = [...r1, ...r2, ...r3].reduce((m, r) => (m[r.status] = (m[r.status] || 0) + 1, m), {})
  const late = skipWriter ? [] : writerCheck()
  fs.writeFileSync(path.join(snap, 'apply-result.json'), JSON.stringify({ planSha: sha, r1, r2, r3, late }, null, 1))
  console.log(JSON.stringify({ snap, tally, notDone: [...r1, ...r2, ...r3].filter(r => r.status !== 'done'), writerCheckAfter: late }, null, 1))
}

function verify(snap, planPath) {
  const pl = JSON.parse(fs.readFileSync(planPath, 'utf8'))
  const src = p => path.join(snap, 'files', `${V}/${p}`.replace(/^\//, ''))
  let ok = 0; const fail = []
  for (const f of pl.files) { const o = fs.readFileSync(src(f.id), 'utf8'), c = fs.readFileSync(`${V}/${f.id}`, 'utf8'); (c === applyChanges(o, f.changes) && replayInverse(o, c, f.changes)) ? ok++ : fail.push(f.id) }
  for (const h of pl.hubs) { const o = fs.readFileSync(src(h.old), 'utf8'); const okH = !fs.existsSync(`${V}/${h.old}`) && fs.readFileSync(`${V}/${h.neu}`, 'utf8') === applyChanges(o, h.changes); okH ? ok++ : fail.push(h.old) }
  for (const c of pl.creates) fs.existsSync(`${V}/${c.id}`) ? ok++ : fail.push(c.id)
  console.log(JSON.stringify({ ok, fail }, null, 1)); if (fail.length) process.exitCode = 4
}

const [cmd, ...a] = process.argv.slice(2)
const opt = k => { const i = a.indexOf(k); return i >= 0 ? a[i + 1] : null }
if (import.meta.url === `file://${process.argv[1]}`) {
  if (cmd === 'plan') plan(opt('--out'), (opt('--create') || '').split(',').filter(Boolean))
  else if (cmd === 'apply') apply(opt('--plan'), opt('--approve'), a.includes('--skip-writer-check'))
  else if (cmd === 'verify') verify(opt('--snap'), opt('--plan'))
  else { console.error('usage: hub-rename.mjs plan|apply|verify'); process.exitCode = 1 }
}
