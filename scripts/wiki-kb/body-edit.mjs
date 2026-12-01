#!/usr/bin/env node
// 위키 본문 정확 치환·이름 변경·삭제 (2026-12-02) — 계획(드라이런) → --apply 로 스냅샷·sha 대조 적용.
// 쓰임: Obsidian 해석기로 찾은 깨진 링크를 고칠 때(옛 허브 이름·상대경로 → 볼트 경로, 코드 조각 → 코드 표시).
// 계획 JSON: [{ id, edits?: [{from, to, count}], contentFrom?: 파일, rename?: newId, delete?: true }]
//   contentFrom — 생성기가 매일 덮어쓰는 롤링 문서를 생성기 출력으로 즉시 다시 쓸 때(edits 와 같이 못 씀).
//   edits — `from` 이 문서에 정확히 count 번 있어야 한다(다르면 그 문서 전체 거부). 바꾼 뒤 `from` 은 0번이어야 한다.
//   rename — 내용(edits 적용 후)을 newId 에 새로 쓰고 원래 파일을 지운다. newId 가 이미 있으면 거부.
//   delete — 파일을 지운다(되돌리기 = 스냅샷).
// 되돌리기: journal.mjs recover(스냅샷 폴더).
// usage: node body-edit.mjs --plan plan.json [--apply] [--label name]
import fs from 'node:fs'
import { takeSnapshot, applyWrites, applyDeletes, sha256 } from './journal.mjs'
export const VAULT = process.env.WIKI_KB_VAULT || '/mnt/d/BestConsulting_OS'

const count = (s, sub) => sub ? s.split(sub).length - 1 : 0

export function planEdit(text, edits = []) {
  let out = text
  const problems = []
  for (const e of edits) {
    const n = count(out, e.from)
    if (n !== e.count) { problems.push(`'${e.from.slice(0, 60)}' ${n}번(기대 ${e.count})`); continue }
    out = out.split(e.from).join(e.to)
    if (!e.to.includes(e.from) && count(out, e.from)) problems.push(`'${e.from.slice(0, 60)}' 치환 후 남음`)
  }
  return { text: out, problems }
}

function main() {
  const a = process.argv.slice(2), opt = k => { const i = a.indexOf(k); return i >= 0 ? a[i + 1] : null }
  const plan = JSON.parse(fs.readFileSync(opt('--plan'), 'utf8'))
  const rows = []
  for (const p of plan) {
    const abs = `${VAULT}/${p.id}`
    const before = fs.readFileSync(abs, 'utf8')
    const r = p.contentFrom ? { text: fs.readFileSync(p.contentFrom, 'utf8'), problems: p.edits?.length ? ['contentFrom 과 edits 동시 지정'] : [] } : planEdit(before, p.edits)
    const dest = p.rename ? `${VAULT}/${p.rename}` : null
    if (dest && fs.existsSync(dest)) r.problems.push(`이름 변경 대상이 이미 있음: ${p.rename}`)
    rows.push({ ...p, abs, dest, before, after: r.text, problems: r.problems, sha: sha256(Buffer.from(before, 'utf8')) })
  }
  const bad = rows.filter(r => r.problems.length)
  console.log(JSON.stringify({ docs: rows.length, edited: rows.filter(r => r.after !== r.before).length, renames: rows.filter(r => r.dest).length, deletes: rows.filter(r => r.delete).length, bad: bad.map(r => [r.id, r.problems]) }, null, 1))
  if (!a.includes('--apply')) return
  if (bad.length) { console.error('적용 거부 — 검증 실패 문서 있음'); process.exitCode = 2; return }
  const snap = takeSnapshot(opt('--label') || 'body-edit', [...rows.map(r => r.abs), ...rows.filter(r => r.dest).map(r => r.dest)])
  const writes = []
  for (const r of rows) {
    if (r.dest) writes.push({ path: r.dest, content: r.after, expectBeforeSha: null })
    else if (!r.delete && r.after !== r.before) writes.push({ path: r.abs, content: r.after, expectBeforeSha: r.sha })
  }
  const w = applyWrites(snap, writes)
  const okDest = new Set(w.filter(x => x.status === 'done').map(x => x.path))
  // 새 위치에 제대로 쓴 것만 원래 파일을 지운다
  const d = applyDeletes(snap, rows.filter(r => r.delete || (r.dest && okDest.has(r.dest))).map(r => r.abs))
  const tally = {}; for (const x of [...w, ...d]) tally[x.status] = (tally[x.status] || 0) + 1
  console.log(JSON.stringify({ snap, tally, notDone: [...w, ...d].filter(x => x.status !== 'done') }))
}
if (import.meta.url === `file://${process.argv[1]}`) main()
