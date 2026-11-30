// node scripts/wiki-kb/journal.test.mjs
import assert from 'node:assert'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const BASE = fs.mkdtempSync(path.join(os.tmpdir(), 'wikikb-j-'))
process.env.WIKI_KB_SNAP_ROOT = path.join(BASE, 'snaps')
const J = await import('./journal.mjs')

let pass = 0, fail = 0
async function t(name, fn) {
  try { await fn(); pass++; console.log('  ✓', name) } catch (e) { fail++; console.log('  ✗', name, '\n    ', e.message) }
}
let n = 0
function work() { const d = path.join(BASE, 'w' + (++n)); fs.mkdirSync(d, { recursive: true }); return d }
const read = p => fs.readFileSync(p)

await t('① 적용 후 recover → 원복', () => {
  const d = work(); const f = path.join(d, 'a.md'); fs.writeFileSync(f, 'old')
  const s = J.takeSnapshot('t', [f])
  const r = J.applyWrites(s, [{ path: f, content: 'new' }])
  assert.strictEqual(r[0].status, 'done'); assert.strictEqual(read(f).toString(), 'new')
  const o = J.recover(s); assert.strictEqual(o[0].action, 'restored'); assert.strictEqual(read(f).toString(), 'old')
})

await t('② 적용 후 제3자 변경 → recover 가 건드리지 않음', () => {
  const d = work(); const f = path.join(d, 'a.md'); fs.writeFileSync(f, 'old')
  const s = J.takeSnapshot('t', [f]); J.applyWrites(s, [{ path: f, content: 'new' }])
  fs.writeFileSync(f, 'third')
  const o = J.recover(s); assert.strictEqual(o[0].action, 'third-party-changed'); assert.strictEqual(read(f).toString(), 'third')
})

await t('③ 없던 파일 생성 → recover 가 삭제', () => {
  const d = work(); const f = path.join(d, 'new.md')
  const s = J.takeSnapshot('t', [f]); J.applyWrites(s, [{ path: f, content: 'x' }])
  assert.ok(fs.existsSync(f)); const o = J.recover(s)
  assert.strictEqual(o[0].action, 'deleted-created'); assert.ok(!fs.existsSync(f))
})

await t('④ 생성 후 제3자 변경 → 삭제 안 함', () => {
  const d = work(); const f = path.join(d, 'new.md')
  const s = J.takeSnapshot('t', [f]); J.applyWrites(s, [{ path: f, content: 'x' }])
  fs.writeFileSync(f, 'edited'); const o = J.recover(s)
  assert.strictEqual(o[0].action, 'third-party-changed'); assert.ok(fs.existsSync(f))
})

await t('⑤ CRLF+BOM 바이트 그대로 복원', () => {
  const d = work(); const f = path.join(d, 'c.md'); const orig = Buffer.from('﻿---\r\nname: x\r\n---\r\n본문\r\n', 'utf8')
  fs.writeFileSync(f, orig); const s = J.takeSnapshot('t', [f])
  J.applyWrites(s, [{ path: f, content: 'lf only\n' }]); J.recover(s)
  assert.ok(read(f).equals(orig))
})

await t('⑥ 한글 파일명', () => {
  const d = work(); const f = path.join(d, '한글-문서.md'); fs.writeFileSync(f, '가')
  const s = J.takeSnapshot('t', [f]); J.applyWrites(s, [{ path: f, content: '나' }]); J.recover(s)
  assert.strictEqual(read(f).toString(), '가')
})

await t('⑦ 3개 중 1개 적용 후 강제 종료 → recover 가 1개만 되돌림', () => {
  const d = work(); const fs3 = ['a', 'b', 'c'].map(x => path.join(d, x + '.md'))
  fs3.forEach((f, i) => fs.writeFileSync(f, 'old' + i))
  const s = J.takeSnapshot('t', fs3)
  const child = `
    const J = await import(${JSON.stringify(path.join(HERE, 'journal.mjs'))});
    let k = 0;
    J.applyWrites(${JSON.stringify(s)}, ${JSON.stringify(fs3.map(f => ({ path: f, content: 'new' })))},
      { hooks: { beforeRename: () => { if (++k === 2) process.exit(9) } } });`
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', child], { env: process.env })
  assert.strictEqual(r.status, 9, String(r.stderr))
  assert.strictEqual(read(fs3[0]).toString(), 'new'); assert.strictEqual(read(fs3[1]).toString(), 'old1')
  const o = J.recover(s)
  assert.deepStrictEqual(o.map(x => x.action).sort(), ['not-applied', 'restored'])
  fs3.forEach((f, i) => assert.strictEqual(read(f).toString(), 'old' + i))
  assert.strictEqual(fs.readdirSync(d).filter(x => x.includes('wikikb-tmp')).length, 0, '중단 임시 파일 정리')
})

await t('⑧ 없던 폴더 아래 신규 여러 개 → 전부 삭제, 빈 폴더도 정리', () => {
  const d = work(); const sub = path.join(d, 'concepts', 'deep'); const fs2 = [path.join(sub, 'x.md'), path.join(sub, 'y.md')]
  const keep = path.join(d, 'keep.md'); fs.writeFileSync(keep, 'k')
  const s = J.takeSnapshot('t', fs2); J.applyWrites(s, fs2.map(f => ({ path: f, content: 'z' })))
  J.recover(s); assert.ok(!fs.existsSync(path.join(d, 'concepts'))); assert.ok(fs.existsSync(keep))
})

await t('⑨ 교체 직전 제3자 변경 → 쓰지 않고 skipped', () => {
  const d = work(); const f = path.join(d, 'a.md'); fs.writeFileSync(f, 'old')
  const s = J.takeSnapshot('t', [f])
  const r = J.applyWrites(s, [{ path: f, content: 'new' }], { hooks: { beforeRename: p => fs.writeFileSync(p, 'race') } })
  assert.strictEqual(r[0].status, 'skipped'); assert.strictEqual(r[0].reason, 'changed-before-rename')
  assert.strictEqual(read(f).toString(), 'race')
  assert.strictEqual(fs.readdirSync(d).filter(x => x.includes('wikikb-tmp')).length, 0)
  assert.strictEqual(J.recover(s).length, 0)
})

await t('⑩ 승인 해시(expectBeforeSha) 불일치 → skipped', () => {
  const d = work(); const f = path.join(d, 'a.md'); fs.writeFileSync(f, 'v2')
  const s = J.takeSnapshot('t', [f])
  const r = J.applyWrites(s, [{ path: f, content: 'ptr', expectBeforeSha: J.sha256(Buffer.from('v1')) }])
  assert.strictEqual(r[0].status, 'skipped'); assert.strictEqual(read(f).toString(), 'v2')
})

await t('⑪ 스냅샷에 없는 파일은 쓰지 않음', () => {
  const d = work(); const f = path.join(d, 'a.md'); fs.writeFileSync(f, 'old')
  const s = J.takeSnapshot('t', [])
  const r = J.applyWrites(s, [{ path: f, content: 'new' }])
  assert.strictEqual(r[0].status, 'error'); assert.strictEqual(read(f).toString(), 'old')
})

await t('⑫ 스냅샷 뒤 변경된 파일 → 쓰지 않음 + checkUnchanged false', () => {
  const d = work(); const f = path.join(d, 'a.md'); fs.writeFileSync(f, 'old')
  const s = J.takeSnapshot('t', [f]); fs.writeFileSync(f, 'mid')
  assert.strictEqual(J.checkUnchanged(s, f), false)
  assert.strictEqual(J.applyWrites(s, [{ path: f, content: 'new' }])[0].status, 'skipped')
})

await t('⑬ 원래 있던 빈 폴더는 복구 후에도 남김', () => {
  const d = work(); const empty = path.join(d, 'concepts'); fs.mkdirSync(empty)
  const f = path.join(empty, 'tmp.md')
  const s = J.takeSnapshot('t', [f]); J.applyWrites(s, [{ path: f, content: 'x' }]); J.recover(s)
  assert.ok(!fs.existsSync(f)); assert.ok(fs.existsSync(empty), '원래 있던 빈 폴더 삭제됨')
})

await t('⑭ adopt: 다른 경로로 만든 신규 파일 편입 → recover 가 삭제, 기존 파일·미등록은 거부', () => {
  const d = work(); const f = path.join(d, 'w.md'); const old = path.join(d, 'old.md'); fs.writeFileSync(old, 'o')
  const s = J.takeSnapshot('t', [f, old]); fs.writeFileSync(f, 'via write tool')
  assert.strictEqual(J.adoptCreated(s, f).status, 'done')
  assert.strictEqual(J.adoptCreated(s, f).reason, 'already-journaled')
  assert.strictEqual(J.adoptCreated(s, old).reason, 'existed-at-snapshot')
  assert.strictEqual(J.adoptCreated(s, path.join(d, 'x.md')).reason, 'not-in-snapshot')
  J.recover(s); assert.ok(!fs.existsSync(f)); assert.ok(fs.existsSync(old))
})

await t('⑮ 교체 직후 제3자 쓰기 → conflict 기록, recover 는 제3자 내용 보존', () => {
  const d = work(); const f = path.join(d, 'a.md'); fs.writeFileSync(f, 'old')
  const s = J.takeSnapshot('t', [f])
  const r = J.applyWrites(s, [{ path: f, content: 'new' }], { hooks: { afterRename: p => fs.writeFileSync(p, 'third') } })
  assert.strictEqual(r[0].status, 'conflict')
  assert.strictEqual(J.readJournal(s).at(-1).state, 'conflict')
  const o = J.recover(s); assert.strictEqual(o[0].action, 'third-party-changed'); assert.strictEqual(read(f).toString(), 'third')
})

await t('⑩ 이름 변경(생성+삭제) → recover 로 옛 파일 복원·새 파일 삭제', () => {
  const d = work(); const o = path.join(d, '_index.md'), nw = path.join(d, 'p.md'); fs.writeFileSync(o, 'HUB')
  const s = J.takeSnapshot('t', [o, nw])
  assert.strictEqual(J.applyWrites(s, [{ path: nw, content: 'HUB', expectBeforeSha: null }])[0].status, 'done')
  assert.strictEqual(J.applyDeletes(s, [o])[0].status, 'done')
  assert.ok(!fs.existsSync(o) && fs.existsSync(nw))
  const rec = J.recover(s).map(x => x.action).sort()
  assert.deepStrictEqual(rec, ['deleted-created', 'restored'])
  assert.strictEqual(read(o).toString(), 'HUB'); assert.ok(!fs.existsSync(nw))
})
await t('⑪ 삭제 대상이 스냅샷 뒤 바뀌면 지우지 않음', () => {
  const d = work(); const o = path.join(d, 'x.md'); fs.writeFileSync(o, 'A')
  const s = J.takeSnapshot('t', [o]); fs.writeFileSync(o, 'B')
  assert.strictEqual(J.applyDeletes(s, [o])[0].status, 'skipped'); assert.strictEqual(read(o).toString(), 'B')
})
await t('⑫ 삭제 후 누가 같은 경로에 새로 쓰면 recover 는 건드리지 않음', () => {
  const d = work(); const o = path.join(d, 'y.md'); fs.writeFileSync(o, 'A')
  const s = J.takeSnapshot('t', [o]); J.applyDeletes(s, [o]); fs.writeFileSync(o, 'THIRD')
  assert.strictEqual(J.recover(s)[0].action, 'third-party-changed'); assert.strictEqual(read(o).toString(), 'THIRD')
})

fs.rmSync(BASE, { recursive: true, force: true })
console.log(`\n${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
