import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'

// 임시 볼트 — repair.mjs 는 import 시 WIKI_KB_VAULT 를 읽는다
const V = fs.mkdtempSync(path.join(os.tmpdir(), 'wkb4-'))
process.env.WIKI_KB_VAULT = V
process.env.MAIA_WIKILINT_STATE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'wkb4s-'))
const w = (rel, s) => { fs.mkdirSync(path.dirname(path.join(V, rel)), { recursive: true }); fs.writeFileSync(path.join(V, rel), s) }
w('wiki/projects/best-consulting-hp/_index.md', '# bc')
w('wiki/projects/mission-control/_index.md', '# mc')
w('wiki/concepts/_index.md', '# c')
w('wiki/concepts/l2-review-practice.md', '# l2')
w('wiki/projects/starfollow/reviews/l2/a/same-review-file-l2-codex-1.md', 'X')
w('wiki/projects/starfollow/reviews/_archive/l2/a/same-review-file-l2-codex-1.md', 'X')
w('wiki/projects/starfollow/reviews/l2/b/diff-review-file-l2-codex-2.md', 'Y')
w('wiki/projects/starfollow/reviews/_archive/l2/b/diff-review-file-l2-codex-2.md', 'Z')
w('wiki/projects/mission-control/decisions/some-long-decision-name.md', '# d')
const old = Date.now() - 90 * 864e5
const { decide, hasMeta } = await import('./repair.mjs')
const L = createRequire(import.meta.url)(path.join(os.homedir(), '.ai-bootstrap', 'wiki-lint.js'))
const { tokenize } = await import('./repair-core.mjs')

const ctx = {
  index: L.buildIndex(V),
  memNames: new Set(['l2-verification-mandatory', 'gemini-oauth-deprecated', 'mem-plain*star']),
  toConcept: new Map([['l2-verification-mandatory', new Set(['concepts/l2-review-practice'])]]),
  repoDocs: new Map([['2026-06-13-c6-spec', [{ abs: '/r/docs/2026-06-13-c6-spec.md', show: '/r/docs/2026-06-13-c6-spec.md' }]], ['dup-doc', [{ abs: '/a', show: '/a' }, { abs: '/b', show: '/b' }]]]),
  repoTails: [],
  tasks: new Map([['T-66-C', { title: 'x', file: '/f' }]]),
}
ctx.idByKey = new Map(ctx.index.ids.map(id => [id.replace(/\.md$/, '').toLowerCase(), id.replace(/\.md$/, '')]))
const ALL = new Set(['R1', 'R2', 'R3', 'R4', 'R5', 'R6', 'R11'])
const one = (doc, md, mtime = old) => decide(ctx, doc, tokenize(md)[0], ALL, mtime)
const BCDOC = 'wiki/projects/best-consulting-hp/handoffs/h.md'
const MCDOC = 'wiki/projects/mission-control/handoffs/h.md'

test('해석되는 링크는 건드리지 않는다', () => {
  assert.equal(one(MCDOC, '[[some-long-decision-name]]'), null)
})
test('R1 작업 ID: BC 만, 하위 ID 는 자기 행 있으면 자기 페이지', () => {
  assert.deepEqual(one(BCDOC, '[[T-157]]'), { rule: 'R1', new: '[[wiki/projects/best-consulting-hp/tasks/T-157|T-157]]', taskId: 'T-157' })
  assert.equal(one(BCDOC, '[[T-66-C]]').taskId, 'T-66-C')
  assert.equal(one(BCDOC, '[[T-66-D]]').taskId, 'T-66')
  assert.equal(one(MCDOC, '[[T-5]]').report, 'task-id-outside-bc')
})
test('R2 concept / R3 평문 / 메타문자는 보고', () => {
  assert.equal(one(MCDOC, '[[l2-verification-mandatory]]').new, '[[wiki/concepts/l2-review-practice|l2-verification-mandatory]]')
  assert.deepEqual(one(MCDOC, '[[gemini-oauth-deprecated|Gemini 폐기]]'), { rule: 'R3', new: 'Gemini 폐기' })
  assert.equal(one(MCDOC, '[[project-old-memory-name]]').new, 'project-old-memory-name')
  assert.equal(one(MCDOC, '[[mem-plain*star]]').report, 'markdown-meta')
})
test('refs 안·임베드는 평문화하지 않고 보고', () => {
  const md = '---\nrefs:\n  - "[[gemini-oauth-deprecated]]"\n---\n본문'
  assert.equal(one(MCDOC, md).report, 'in-refs')
  assert.equal(decide(ctx, MCDOC, tokenize('![[gemini-oauth-deprecated]]')[0], ALL, old).report, 'embed')
})
test('R4 repo 문서: 단일만 경로 평문, 둘 이상 보고', () => {
  assert.deepEqual(one(MCDOC, '[[2026-06-13-c6-spec]]'), { rule: 'R4', new: '2026-06-13-c6-spec (repo: /r/docs/2026-06-13-c6-spec.md)', suffix: ' (repo: /r/docs/2026-06-13-c6-spec.md)' })
  assert.equal(one(MCDOC, '[[dup-doc]]').report, 'repo-multi')
})
test('R5 _index → 같은 프로젝트, R6 아카이브 중복(내용 같을 때만)', () => {
  assert.equal(one(MCDOC, '[[_index]]').new, '[[wiki/projects/mission-control/_index|_index]]')
  assert.equal(one('wiki/projects/starfollow/x.md', '[[same-review-file-l2-codex-1]]').new, '[[wiki/projects/starfollow/reviews/l2/a/same-review-file-l2-codex-1|same-review-file-l2-codex-1]]')
  assert.equal(one('wiki/projects/starfollow/x.md', '[[diff-review-file-l2-codex-2]]').report, 'archive-differs')
})
test('R11 후보 0: 최근 문서는 보고, 오래된 문서는 평문', () => {
  assert.equal(one(MCDOC, '[[totally-missing-thing]]', Date.now()).report, 'recent-doc')
  assert.deepEqual(one(MCDOC, '[[totally-missing-thing]]'), { rule: 'R11', new: 'totally-missing-thing' })
})
test('규칙이 꺼져 있으면 변경 없음', () => {
  assert.equal(decide(ctx, BCDOC, tokenize('[[T-157]]')[0], new Set(['R2']), old), null)
})
test('hasMeta', () => {
  assert.ok(hasMeta('*a*')); assert.ok(hasMeta('# x')); assert.ok(!hasMeta('feedback_codex_usage'))
})
