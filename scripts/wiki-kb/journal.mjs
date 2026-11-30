#!/usr/bin/env node
// 위키·메모리 일괄 변경용 스냅샷 + 파일별 저널 + 조건부 복구 (wiki-kb 2단계 Task 0).
// 계획: D:\BestConsulting_OS\wiki\projects\mission-control\dev-tasks\2026-11-30-wiki-kb-stage2-plan.md
//   — Global Constraints "스냅샷·복구", L2 Codex 1차 반영 1~4.
//
// 원칙
// - 스냅샷은 "파일 목록"을 받는다(폴더 X). 없던 파일도 목록에 넣으면 existed:false 로 기록된다.
// - 쓰기는 반드시 applyWrites 로: 쓰기 전에 저널에 pending(before·expectedAfter 해시)을 fsync 로 남기고,
//   임시 파일 → rename 으로 교체, 교체 직후 다시 해시해 done / conflict 를 남긴다.
// - 복구(recover)는 파일마다 현재 해시로 판정: expectedAfter 와 같으면 되돌림(신규면 삭제),
//   before 와 같으면 미적용, 둘 다 아니면 제3자 변경 → 건드리지 않고 보고.
// - 원본 바이트를 그대로 다룬다(줄끝·BOM 변환 없음).
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'

export const SNAP_ROOT = process.env.WIKI_KB_SNAP_ROOT || '/mnt/d/Backup/wiki-snapshots'

export function sha256(buf) { return crypto.createHash('sha256').update(buf).digest('hex') }
export function hashFile(p) {
  try { return sha256(fs.readFileSync(p)) } catch (e) { if (e.code === 'ENOENT') return null; throw e }
}

function stamp() {
  const d = new Date(Date.now() + 9 * 3600e3) // KST
  return d.toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 13)
}
// 절대경로 → 스냅샷 안 상대경로 (구조 유지). '/mnt/d/x' → 'mnt/d/x'
function snapRel(p) { return path.resolve(p).replace(/^\/+/, '') }

export function takeSnapshot(label, files, { root = SNAP_ROOT } = {}) {
  if (!/^[a-z0-9-]+$/i.test(label)) throw new Error(`label 형식 오류: ${label}`)
  let dir = path.join(root, `${stamp()}-stage2-${label}`)
  for (let i = 2; fs.existsSync(dir); i++) dir = path.join(root, `${stamp()}-stage2-${label}-${i}`)
  fs.mkdirSync(path.join(dir, 'files'), { recursive: true })
  const manifest = []
  const seen = new Set()
  for (const f of files) {
    const abs = path.resolve(f)
    if (seen.has(abs)) continue
    seen.add(abs)
    let buf = null
    try { buf = fs.readFileSync(abs) } catch (e) { if (e.code !== 'ENOENT') throw e }
    if (buf) {
      const dst = path.join(dir, 'files', snapRel(abs))
      fs.mkdirSync(path.dirname(dst), { recursive: true })
      fs.writeFileSync(dst, buf)
      if (sha256(fs.readFileSync(dst)) !== sha256(buf)) throw new Error(`스냅샷 사본 해시 불일치: ${abs}`)
    }
    manifest.push({ path: abs, sha256: buf ? sha256(buf) : null, bytes: buf ? buf.length : 0, existed: !!buf })
  }
  // 스냅샷 시점에 없던 상위 폴더 — 복구 때 이것만(비었을 때) 지운다. 원래 있던 빈 폴더는 보존.
  const missingDirs = new Set()
  for (const f of manifest) {
    if (f.existed) continue
    let d = path.dirname(f.path)
    while (d !== path.dirname(d) && !fs.existsSync(d)) { missingDirs.add(d); d = path.dirname(d) }
  }
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({ label, createdAt: new Date().toISOString(), files: manifest, missingDirs: [...missingDirs] }, null, 1))
  return dir
}

export function readManifest(snapdir) { return JSON.parse(fs.readFileSync(path.join(snapdir, 'manifest.json'), 'utf8')) }

function manifestEntry(snapdir, p) {
  const abs = path.resolve(p)
  return readManifest(snapdir).files.find(f => f.path === abs) || null
}

// 스냅샷 이후 그 파일이 바뀌지 않았는가
export function checkUnchanged(snapdir, p) {
  const e = manifestEntry(snapdir, p)
  if (!e) return false
  return hashFile(path.resolve(p)) === e.sha256
}

function appendJournal(snapdir, rec) {
  const jp = path.join(snapdir, 'journal.jsonl')
  const fd = fs.openSync(jp, 'a')
  try { fs.writeSync(fd, JSON.stringify({ ...rec, at: new Date().toISOString() }) + '\n'); fs.fsyncSync(fd) } finally { fs.closeSync(fd) }
}

export function readJournal(snapdir) {
  const jp = path.join(snapdir, 'journal.jsonl')
  if (!fs.existsSync(jp)) return []
  return fs.readFileSync(jp, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l))
}

// writes: [{path, content: Buffer|string, expectBeforeSha?: string|null}]
//  - expectBeforeSha 가 있으면 그 해시와, 없으면 스냅샷 manifest 해시와 현재 해시를 대조한다.
//  - 대상은 반드시 스냅샷 manifest 에 있어야 한다(복구 가능성 보장).
// hooks.beforeRename(path) — 시험용(경합 주입).
export function applyWrites(snapdir, writes, { hooks = {} } = {}) {
  const results = []
  for (const w of writes) {
    const abs = path.resolve(w.path)
    const entry = manifestEntry(snapdir, abs)
    if (!entry) { results.push({ path: abs, status: 'error', reason: 'not-in-snapshot' }); continue }
    const expectBefore = 'expectBeforeSha' in w ? w.expectBeforeSha : entry.sha256
    const cur = hashFile(abs)
    if (cur !== expectBefore) { results.push({ path: abs, status: 'skipped', reason: 'changed-since-approval', current: cur, expected: expectBefore }); continue }
    const buf = Buffer.isBuffer(w.content) ? w.content : Buffer.from(String(w.content), 'utf8')
    const after = sha256(buf)
    if (after === cur) { results.push({ path: abs, status: 'unchanged' }); continue }
    appendJournal(snapdir, { path: abs, before: cur, expectedAfter: after, state: 'pending' })
    fs.mkdirSync(path.dirname(abs), { recursive: true })
    const tmp = `${abs}.wikikb-tmp-${process.pid}-${Date.now()}`
    fs.writeFileSync(tmp, buf)
    if (hooks.beforeRename) hooks.beforeRename(abs)
    // 교체 직전 재확인 — 그 사이 누가 고쳤으면 쓰지 않는다.
    const cur2 = hashFile(abs)
    if (cur2 !== cur) {
      fs.rmSync(tmp, { force: true })
      appendJournal(snapdir, { path: abs, before: cur, expectedAfter: after, state: 'aborted', current: cur2 })
      results.push({ path: abs, status: 'skipped', reason: 'changed-before-rename', current: cur2 })
      continue
    }
    // 한계(기지): 위 재확인과 아래 rename 사이의 아주 짧은 창에 제3자가 쓰면 그 내용은 탐지 없이 덮어써진다.
    // Windows·WSL 을 함께 잠그는 수단이 없어 닫을 수 없다 — 작성자 중지(계획 L2 Codex 반영 4)로 창 자체를 비운다.
    fs.renameSync(tmp, abs)
    if (hooks.afterRename) hooks.afterRename(abs)
    const post = hashFile(abs)
    if (post === after) {
      appendJournal(snapdir, { path: abs, before: cur, expectedAfter: after, state: 'done' })
      results.push({ path: abs, status: 'done', before: cur, after })
    } else {
      appendJournal(snapdir, { path: abs, before: cur, expectedAfter: after, state: 'conflict', current: post })
      results.push({ path: abs, status: 'conflict', current: post })
    }
  }
  return results
}

// 삭제(이름 변경 = 새 파일 생성 + 옛 파일 삭제, 2026-12-01 허브 이름 변경). 스냅샷 해시와 같을 때만 지우고,
// 저널에 expectedAfter:null 로 남긴다 → recover 는 "현재 없음 = 적용 직후 상태" 로 보고 스냅샷에서 되살린다.
export function applyDeletes(snapdir, paths) {
  const out = []
  for (const p0 of paths) {
    const abs = path.resolve(p0)
    const entry = manifestEntry(snapdir, abs)
    if (!entry || !entry.existed) { out.push({ path: abs, status: 'error', reason: 'not-in-snapshot' }); continue }
    const cur = hashFile(abs)
    if (cur !== entry.sha256) { out.push({ path: abs, status: 'skipped', reason: 'changed-since-snapshot', current: cur }); continue }
    appendJournal(snapdir, { path: abs, before: cur, expectedAfter: null, state: 'pending' })
    fs.rmSync(abs)
    const post = hashFile(abs)
    appendJournal(snapdir, { path: abs, before: cur, expectedAfter: null, state: post === null ? 'done' : 'conflict', current: post })
    out.push({ path: abs, status: post === null ? 'done' : 'conflict' })
  }
  return out
}

// 다른 경로(예: Write 도구 — 훅 검사 실증용)로 만든 신규 파일을 저널에 편입한다.
// 조건: 스냅샷에 existed:false 로 등록돼 있고, 지금 파일이 있으며, 아직 저널에 없음. 이후 recover 가 이 파일을 지울 수 있다.
export function adoptCreated(snapdir, p) {
  const abs = path.resolve(p)
  const e = manifestEntry(snapdir, abs)
  if (!e) return { path: abs, status: "error", reason: "not-in-snapshot" }
  if (e.existed) return { path: abs, status: "error", reason: "existed-at-snapshot" }
  if (readJournal(snapdir).some(r => r.path === abs)) return { path: abs, status: "error", reason: "already-journaled" }
  const h = hashFile(abs)
  if (!h) return { path: abs, status: "error", reason: "missing" }
  appendJournal(snapdir, { path: abs, before: null, expectedAfter: h, state: "done", adopted: true })
  return { path: abs, status: "done", after: h }
}

// 복구: 저널의 파일별 마지막 기록(pending/done/conflict)을 기준으로 판정.
export function recover(snapdir, { dryRun = false } = {}) {
  const last = new Map()
  for (const r of readJournal(snapdir)) {
    if (r.state === 'aborted') last.delete(r.path) // 쓰기 전에 중단 = 적용 안 됨
    else last.set(r.path, r)
  }
  const out = []
  const createdDirs = new Set()
  for (const [p, r] of last) {
    // 중단으로 남은 임시 파일 정리
    if (!dryRun) {
      try { for (const x of fs.readdirSync(path.dirname(p))) if (x.startsWith(path.basename(p) + '.wikikb-tmp-') || x.startsWith(path.basename(p) + '.wikikb-restore-')) fs.rmSync(path.join(path.dirname(p), x)) } catch {}
    }
    const cur = hashFile(p)
    const entry = manifestEntry(snapdir, p)
    if (cur === r.expectedAfter) {
      if (r.before === null) {
        if (!dryRun) { fs.rmSync(p); createdDirs.add(path.dirname(p)) }
        out.push({ path: p, action: 'deleted-created' })
      } else {
        const src = path.join(snapdir, 'files', snapRel(p))
        const buf = fs.readFileSync(src)
        if (sha256(buf) !== r.before) { out.push({ path: p, action: 'error', reason: 'snapshot-hash-mismatch' }); continue }
        if (!dryRun) {
          const tmp = `${p}.wikikb-restore-${process.pid}`
          fs.writeFileSync(tmp, buf); fs.renameSync(tmp, p)
        }
        out.push({ path: p, action: 'restored' })
      }
    } else if (cur === r.before) {
      out.push({ path: p, action: 'not-applied' })
    } else {
      out.push({ path: p, action: 'third-party-changed', current: cur, entryExisted: entry ? entry.existed : null })
    }
  }
  // 신규 파일 때문에 생긴 빈 폴더 정리(비었을 때만, 스냅샷에 있던 파일의 폴더는 그대로)
  if (!dryRun) {
    const missing = new Set(readManifest(snapdir).missingDirs || [])
    for (const d of createdDirs) {
      let cur = d
      while (missing.has(cur)) {
        try { if (fs.readdirSync(cur).length === 0) { fs.rmdirSync(cur); cur = path.dirname(cur) } else break } catch { break }
      }
    }
  }
  return out
}

// CLI
const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  const [cmd, ...rest] = process.argv.slice(2)
  if (cmd === 'take') {
    const [label, ...files] = rest
    console.log(takeSnapshot(label, files))
  } else if (cmd === 'recover') {
    const dry = rest.includes('--dry-run')
    const dir = rest.find(a => !a.startsWith('--'))
    console.log(JSON.stringify(recover(dir, { dryRun: dry }), null, 1))
  } else if (cmd === 'adopt') {
    const [dir, ...files] = rest
    console.log(JSON.stringify(files.map(f => adoptCreated(dir, f)), null, 1))
  } else if (cmd === 'status') {
    const dir = rest[0]
    console.log(JSON.stringify({ manifest: readManifest(dir).files.length, journal: readJournal(dir) }, null, 1))
  } else {
    console.error('usage: journal.mjs take <label> <file>... | adopt <snapdir> <file>... | recover <snapdir> [--dry-run] | status <snapdir>')
    process.exit(2)
  }
}
