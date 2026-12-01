#!/usr/bin/env node
// 원문 연결 페이지 정기 갱신 (2026-12-01) — systemd user timer wiki-origin-sync.timer 가 하루 1회(놓치면 WSL 기동 때) 실행.
// 하는 일: 프로젝트마다 origin-link sync 계획 → 안전 조건 확인 → 스냅샷·sha 대조 적용 → 적용 결과 검증 → 한 줄 기록.
// 손대는 것: wiki/projects/{p}/sources/ 의 생성기 소유 페이지(author: origin-link, type: source-pointer) 의 frontmatter·autogen 구역뿐.
// 리뷰 문서·새 페이지·삭제는 하지 않는다(그건 사람이 plan → repair.mjs apply 로). 그런 대기분은 기록에 건수만 남긴다.
// 쓰기 중지 점검을 생략하는 이유: 이 페이지들은 생성기만 쓴다(라이브 l2-loop 는 없을 때 생성만, 기존 페이지 수정 없음).
// 동시 수정은 파일별 sha 대조(계획 시점·교체 직전)가 막는다 — 바뀐 파일은 건너뛰고 다음 실행에서 다시 계산한다.
// usage: node origin-sync-cron.mjs [--dry-run] [--project P]
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { planSync } from './origin-link.mjs'
import { transform, checkFile, VAULT } from './repair.mjs'
import { takeSnapshot, applyWrites, sha256 } from './journal.mjs'
const require = createRequire(import.meta.url)
const O = require(path.join(os.homedir(), '.ai-bootstrap', 'wiki-origin.js'))
const LOG = process.env.WIKI_ORIGIN_SYNC_LOG || path.join(os.homedir(), '.local', 'state', 'maia', 'wiki-origin-sync.jsonl')

// 이 파일만 정기 실행으로 고칠 수 있다 — 위치·소유·종류 세 가지가 모두 맞아야 한다
export function eligible(project, f, text) {
  if (!new RegExp(`^wiki/projects/${project.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/sources/[^/]+\\.md$`).test(f.id)) return 'outside-sources'
  if (f.fm || f.refs || f.changes || f.append != null) return 'non-pointer-edit'
  if (f.autogen == null && f.pointer == null) return 'no-autogen'
  const head = text.slice(0, 2000)
  if (!/^type: source-pointer$/m.test(head)) return 'not-source-pointer'
  if (f.pointer && !/^author: origin-link$/m.test(head)) return 'not-generator-owned'
  if (O.outsideAutogen(text) == null) return 'no-autogen-block'
  return null
}

export function syncProject(project, { dryRun = false, now = new Date() } = {}) {
  const r = planSync(project)
  const out = { at: now.toISOString(), project, planned: r.plan.files.length, pendingCreates: r.stats.pendingCreates, pendingEdits: r.stats.pendingEdits, done: 0, unchanged: 0, skipped: [], refused: [] }
  const writes = []
  for (const f of r.plan.files) {
    const abs = `${VAULT}/${f.id}`
    let text; try { text = fs.readFileSync(abs, 'utf8') } catch (e) { out.skipped.push({ id: f.id, reason: 'unreadable' }); continue }
    const why = eligible(project, f, text)
    if (why) { out.refused.push({ id: f.id, reason: why }); continue }
    if (sha256(Buffer.from(text, 'utf8')) !== f.sha) { out.skipped.push({ id: f.id, reason: 'changed-since-plan' }); continue }
    const upd = transform(text, f)
    if (!checkFile(text, upd, f)) { out.refused.push({ id: f.id, reason: 'self-verify-fail' }); continue }
    writes.push({ path: abs, content: upd, expectBeforeSha: f.sha, f, orig: text })
  }
  if (dryRun || !writes.length) { out.wouldWrite = writes.length; return out }
  const snap = takeSnapshot(`origin-sync-${project}`, writes.map(w => w.path))
  out.snap = snap
  const res = applyWrites(snap, writes.map(({ path: p, content, expectBeforeSha }) => ({ path: p, content, expectBeforeSha })))
  for (const [i, x] of res.entries()) {
    if (x.status === 'done') {
      const w = writes[i]
      if (checkFile(w.orig, fs.readFileSync(w.path, 'utf8'), w.f)) out.done++
      else out.refused.push({ id: w.f.id, reason: 'post-verify-fail' })
    } else if (x.status === 'unchanged') out.unchanged++
    else out.skipped.push({ id: writes[i].f.id, reason: x.reason || x.status })
  }
  return out
}

function main() {
  const a = process.argv.slice(2)
  const opt = k => { const i = a.indexOf(k); return i >= 0 ? a[i + 1] : null }
  const dryRun = a.includes('--dry-run')
  const projects = opt('--project') ? [opt('--project')] : Object.keys(O.loadRules().projects || {})
  if (!fs.existsSync(`${VAULT}/wiki/projects`)) { console.error(`위키 없음(${VAULT}) — 건너뜀`); return }
  let bad = 0
  for (const p of projects) {
    let rec
    try { rec = syncProject(p, { dryRun }) } catch (e) { rec = { at: new Date().toISOString(), project: p, error: String(e && e.stack || e).slice(0, 500) }; bad++ }
    if (rec.refused?.length) bad++
    console.log(JSON.stringify(rec))
    if (!dryRun) { try { fs.mkdirSync(path.dirname(LOG), { recursive: true }); fs.appendFileSync(LOG, JSON.stringify(rec) + '\n') } catch (e) { console.error('기록 실패: ' + e.message) } }
  }
  if (bad) process.exitCode = 2
}
if (import.meta.url === `file://${process.argv[1]}`) main()
