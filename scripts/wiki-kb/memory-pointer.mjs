#!/usr/bin/env node
// 메모리 본문 → 위키 포인터 교체 — wiki-kb 2단계 Task 6.
// 계획 Global Constraints "메모리 포인터 형식"(6-2.1) + L2 Codex 1차 반영 1(승인 해시)·5(MEMORY.md 한 번에)·6(wikiRel).
//  - frontmatter 는 원본 바이트 그대로, 본문만 두 줄로. 줄끝(CRLF/LF)·BOM 유지.
//  - 쓰기 직전 현재 해시 == 승인 해시(merged.json sha256) 일 때만 쓴다(journal.applyWrites expectBeforeSha).
//  - MEMORY.md 는 프로젝트당 1회: 실제로 done 된 항목만 ` → 위키` 표시. 가리키는 줄이 0개·2개 이상이면 표시 안 함 + 보고.
// usage: node memory-pointer.mjs apply <workdir> <project> [--dry-run]
import fs from 'node:fs'
import path from 'node:path'
import { takeSnapshot, applyWrites, sha256 } from './journal.mjs'

export const POINTER_LINE = '작업 전 반드시 아래 위키 문서를 읽고 적용할 것: '

export function wikiPathFor(env, wikiRel) {
  if (!/^wiki\/(concepts|shared-modules)\/[a-z0-9-]+\.md$/.test(wikiRel)) throw new Error(`wikiRel 형식 오류: ${wikiRel}`)
  if (env === 'windows') return 'D:\\BestConsulting_OS\\' + wikiRel.replace(/\//g, '\\')
  if (env === 'wsl') return '/mnt/d/BestConsulting_OS/' + wikiRel
  throw new Error(`env 오류: ${env}`)
}

// raw: Buffer. 반환 Buffer. frontmatter 가 없으면 throw.
export function toPointer(raw, { summary, wikiPath }) {
  const s = raw.toString('utf8')
  const m = s.match(/^(\uFEFF?---(\r?\n)[\s\S]*?\r?\n---(?:\r?\n|$))/)
  if (!m) throw new Error('frontmatter 없음')
  const fm = m[1]
  const eol = m[2]
  const sum = String(summary).replace(/\r?\n/g, ' ').trim()
  if (!sum) throw new Error('summary 비어 있음')
  const fmEnd = /\r?\n$/.test(fm) ? fm : fm + eol
  return Buffer.from(fmEnd + eol + sum + eol + POINTER_LINE + wikiPath + eol, 'utf8')
}

export function isPointer(raw) {
  const s = Buffer.isBuffer(raw) ? raw.toString('utf8') : raw
  const body = s.replace(/^\uFEFF?---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/, '')
  const lines = body.split(/\r?\n/).filter(l => l.trim() !== '')
  return lines.length === 2 && lines[1].startsWith(POINTER_LINE)
}

// MEMORY.md 에서 fileName 을 가리키는 목차 줄 끝에 ' → 위키'. 결과 {text, marked:[], problems:[]}
export function markIndexLines(text, fileNames) {
  const eol = text.includes('\r\n') ? '\r\n' : '\n'
  const lines = text.split(/\r?\n/)
  const marked = [], problems = []
  for (const fn of fileNames) {
    const re = new RegExp(`\\]\\(${fn.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\)`)
    const idx = lines.map((l, i) => re.test(l) ? i : -1).filter(i => i >= 0)
    if (idx.length !== 1) { problems.push({ file: fn, matches: idx.length }); continue }
    const i = idx[0]
    if (/ → 위키\s*$/.test(lines[i])) { marked.push({ file: fn, already: true }); continue }
    lines[i] = lines[i].replace(/\s*$/, '') + ' → 위키'
    marked.push({ file: fn })
  }
  return { text: lines.join(eol), marked, problems }
}

if (process.argv[1] && path.resolve(process.argv[1]) === new URL(import.meta.url).pathname) {
  const [cmd, W, project] = process.argv.slice(2)
  const dry = process.argv.includes('--dry-run')
  if (cmd !== 'apply') { console.error('usage: memory-pointer.mjs apply <workdir> <project> [--dry-run]'); process.exit(2) }
  const merged = JSON.parse(fs.readFileSync(`${W}/merged.json`, 'utf8'))
  const inv = JSON.parse(fs.readFileSync(`${W}/inventory-r2.json`, 'utf8'))
  const items = merged.filter(x => x.class === '이관' && x.project === project)
  if (!items.length) { console.log('대상 없음'); process.exit(0) }
  const dir = inv.find(y => y.project === project).dir
  const env = items[0].env
  const plan = items.map(x => {
    const i = inv.find(y => y.project === project && y.file === x.file)
    const wikiRel = `wiki/${x.concept}.md`
    if (!fs.existsSync('/mnt/d/BestConsulting_OS/' + wikiRel)) throw new Error(`위키 대상 없음: ${wikiRel}`)
    const raw = fs.readFileSync(`${dir}/${x.file}`)
    return { file: x.file, path: `${dir}/${x.file}`, approved: x.sha256, current: sha256(raw), content: toPointer(raw, { summary: i.description || x.description, wikiPath: wikiPathFor(env, wikiRel) }) }
  })
  const stale = plan.filter(p => p.current !== p.approved)
  if (dry) {
    console.log(JSON.stringify({ project, env, count: plan.length, staleSinceApproval: stale.map(s => s.file), sample: plan[0].content.toString('utf8') }, null, 1))
    process.exit(0)
  }
  // 하위 작업 스냅샷 = 메모리 폴더 전체(MEMORY.md 포함)
  const all = fs.readdirSync(dir).filter(f => f.endsWith('.md')).map(f => `${dir}/${f}`)
  const snap = takeSnapshot(`mem-${project.toLowerCase()}`, all)
  const res = applyWrites(snap, plan.map(p => ({ path: p.path, content: p.content, expectBeforeSha: p.approved })))
  const done = res.filter(r => r.status === 'done').map(r => path.basename(r.path))
  const memPath = `${dir}/MEMORY.md`
  const memOrig = fs.readFileSync(memPath, 'utf8')
  const mk = markIndexLines(memOrig, done)
  const memRes = mk.text === memOrig ? [{ status: 'unchanged' }] : applyWrites(snap, [{ path: memPath, content: mk.text }])
  console.log(JSON.stringify({ snap, project, planned: plan.length, done: done.length, notDone: res.filter(r => r.status !== 'done').map(r => ({ f: path.basename(r.path), s: r.status, reason: r.reason })), memoryMd: { status: memRes[0].status, marked: mk.marked.length, problems: mk.problems } }, null, 1))
  if (res.some(r => r.status !== 'done') || memRes[0].status === 'conflict' || memRes[0].status === 'skipped') process.exit(1)
}
