import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

// 임시 볼트에 실제 ModuCare 위키를 복사해 정기 갱신을 끝까지 돌린다(원 볼트·repo 는 읽기만).
// repair.mjs·origin-link.mjs 는 import 시 WIKI_KB_VAULT 를 읽으므로 동적 import 전에 설정한다.
const REAL = '/mnt/d/BestConsulting_OS'
const V = fs.mkdtempSync(path.join(os.tmpdir(), 'osync-'))
process.env.WIKI_KB_VAULT = V
process.env.WIKI_KB_SNAP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'osync-snap-'))
process.env.WIKI_ORIGIN_SYNC_LOG = path.join(V, 'log.jsonl')
process.env.MAIA_WIKILINT_STATE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'osync-s-'))
const haveReal = fs.existsSync(`${REAL}/wiki/projects/ModuCare/sources`)
if (haveReal) fs.cpSync(`${REAL}/wiki/projects/ModuCare`, `${V}/wiki/projects/ModuCare`, { recursive: true })
const { syncProject, eligible } = await import('./origin-sync-cron.mjs')
const P = 'ModuCare'
const src = haveReal ? fs.readdirSync(`${V}/wiki/projects/${P}/sources`).filter(f => f.endsWith('.md')) : []
const withReviews = src.find(f => /\[\[wiki\/projects\/ModuCare\/reviews\//.test(fs.readFileSync(`${V}/wiki/projects/${P}/sources/${f}`, 'utf8')))

test('eligible: sources 밖·리뷰 편집·비생성기 페이지는 거부', () => {
  const text = '---\ntype: source-pointer\nauthor: origin-link\n---\n# x\n<!-- origin-link:autogen:start -->\n<!-- origin-link:autogen:end -->\n'
  assert.equal(eligible(P, { id: `wiki/projects/${P}/reviews/a.md`, autogen: {} }, text), 'outside-sources')
  assert.equal(eligible(P, { id: `wiki/projects/${P}/sources/a.md`, fm: { add: [] } }, text), 'non-pointer-edit')
  assert.equal(eligible(P, { id: `wiki/projects/${P}/sources/a.md`, pointer: {} }, text.replace('type: source-pointer', 'type: note')), 'not-source-pointer')
  assert.equal(eligible(P, { id: `wiki/projects/${P}/sources/a.md`, pointer: {} }, text.replace('author: origin-link', 'author: claude')), 'not-generator-owned')
  assert.equal(eligible('Modu.Care', { id: `wiki/projects/ModuXCare/sources/a.md`, autogen: {} }, text), 'outside-sources') // 프로젝트명 정규식 이스케이프
})

test('정기 갱신: 어긋난 원문 페이지 목록을 되돌리고, 손댄 페이지만 스냅샷', { skip: !withReviews && 'ModuCare 위키 없음' }, () => {
  const abs = `${V}/wiki/projects/${P}/sources/${withReviews}`
  const good = fs.readFileSync(abs, 'utf8')
  assert.equal(syncProject(P).planned, 0, '복사 직후는 갱신할 것 없음')
  // 리뷰 목록 한 줄을 지워 페이지를 어긋나게 만든다(구역 밖 본문은 그대로)
  const lines = good.split('\n'); const i = lines.findIndex(l => /\[\[wiki\/projects\/ModuCare\/reviews\//.test(l))
  lines.splice(i, 1); fs.writeFileSync(abs, lines.join('\n'))
  const r = syncProject(P)
  assert.deepEqual([r.planned, r.done, r.refused.length, r.skipped.length], [1, 1, 0, 0], JSON.stringify(r))
  assert.equal(fs.readFileSync(abs, 'utf8'), good, '원래 내용으로 복원')
  const man = JSON.parse(fs.readFileSync(path.join(r.snap, 'manifest.json'), 'utf8'))
  assert.equal(JSON.stringify(man).includes(withReviews), true)
  assert.equal(syncProject(P).planned, 0, '다시 돌리면 할 일 없음(멱등)')
})

test('정기 갱신: 사람이 구역 밖 본문을 고친 페이지는 그 내용을 보존한다', { skip: !withReviews && 'ModuCare 위키 없음' }, () => {
  const abs = `${V}/wiki/projects/${P}/sources/${withReviews}`
  const good = fs.readFileSync(abs, 'utf8')
  const note = '\n사람이 남긴 메모\n'
  const lines = good.split('\n'); const i = lines.findIndex(l => /\[\[wiki\/projects\/ModuCare\/reviews\//.test(l))
  lines.splice(i, 1)
  fs.writeFileSync(abs, lines.join('\n') + note)
  const r = syncProject(P)
  assert.equal(r.done, 1, JSON.stringify(r))
  assert.equal(fs.readFileSync(abs, 'utf8'), good + note)
})
