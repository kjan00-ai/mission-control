import test from 'node:test'
import assert from 'node:assert/strict'
import { tokenize, parseInner, linkTo, plainOf, visible, applyChanges, replayInverse, visibleInvariant, TASK_RE, OLD_MEMORY_RE } from './repair-core.mjs'

const doc = [
  '---',
  'type: x',
  'artifact: "[[not-touched]]"',
  'refs:',
  '  - "[[ref-a]]"',
  '  - "[[ref-b|B]]"',
  'tags: ["[[nope]]"]',
  '---',
  '본문 [[a]] 와 `[[code-inline]]` 그리고 ![[emb]]',
  '```',
  '[[in-fence]]',
  '```',
  '| 표 | [[t\\|별칭]] |',
  '~~~~',
  '[[in-tilde]]',
  '~~~',
  '[[still-in-tilde]]',
  '~~~~',
  '끝 [[_index#설치|설치 안내]] [[x#절]]',
].join('\n')

test('tokenize: 코드·frontmatter(refs 외) 제외, refs·본문·표·임베드 인식', () => {
  const t = tokenize(doc)
  const inners = t.map(x => x.inner)
  assert.deepEqual(inners, ['ref-a', 'ref-b|B', 'a', 'emb', 't\\|별칭', '_index#설치|설치 안내', 'x#절'])
  assert.equal(t[0].zone, 'refs'); assert.equal(t[2].zone, 'body')
  assert.equal(t.find(x => x.inner === 'emb').embed, true)
  assert.equal(t.find(x => x.inner.startsWith('t')).tableRow, true)
  for (const x of t) assert.equal(doc.slice(x.start, x.end), x.raw)
})

test('CRLF 문서도 오프셋 정확', () => {
  const d = doc.replace(/\n/g, '\r\n')
  const t = tokenize(d)
  assert.equal(t.length, 7)
  for (const x of t) assert.equal(d.slice(x.start, x.end), x.raw)
})

test('parseInner / linkTo: 절·별칭 보존, 별칭 없으면 원래 글자', () => {
  assert.deepEqual(parseInner('_index#설치|설치 안내'), { head: '_index#설치', target: '_index', anchor: '설치', alias: '설치 안내', sep: '|' })
  assert.equal(linkTo({ inner: '_index#설치|설치 안내', tableRow: false }, 'wiki/projects/p/_index'), '[[wiki/projects/p/_index#설치|설치 안내]]')
  assert.equal(linkTo({ inner: 'T-66-C', tableRow: false }, 'wiki/x/tasks/T-66-C'), '[[wiki/x/tasks/T-66-C|T-66-C]]')
  assert.equal(linkTo({ inner: 'T-5', tableRow: true }, 'p/T-5'), '[[p/T-5\\|T-5]]')
  assert.equal(linkTo({ inner: 't\\|별칭', tableRow: true }, 'p/t'), '[[p/t\\|별칭]]')
  assert.equal(linkTo({ inner: 'x#절', tableRow: false }, 'p/x'), '[[p/x#절|x#절]]')
})

test('plainOf / visible', () => {
  assert.equal(plainOf({ inner: 'a|B' }), 'B')
  assert.equal(plainOf({ inner: 'x#a' }), 'x#a')
  assert.equal(visible('a [[x|y]] [[z]]'), 'a y z')
})

test('applyChanges + replayInverse + visibleInvariant', () => {
  const t = tokenize(doc)
  const a = t.find(x => x.inner === 'a'), idx = t.find(x => x.inner.startsWith('_index'))
  const changes = [
    { start: a.start, end: a.end, old: a.raw, new: 'a' },
    { start: idx.start, end: idx.end, old: idx.raw, new: linkTo(idx, 'wiki/projects/p/_index') },
  ]
  const u = applyChanges(doc, changes)
  assert.ok(replayInverse(doc, u, changes))
  assert.ok(visibleInvariant(doc, u))
  // 본문 한 글자 오염 → 두 검사 모두 실패해야 한다(변이)
  const bad = u.replace('끝', '끗')
  assert.equal(replayInverse(doc, bad, changes), false)
  assert.equal(visibleInvariant(doc, bad), false)
  // 보이는 글자 바꾸는 치환 → ② 실패
  const u2 = applyChanges(doc, [{ start: a.start, end: a.end, old: a.raw, new: '[[a|다른글자]]' }])
  assert.equal(visibleInvariant(doc, u2), false)
  // 허용 덧붙임
  const u3 = applyChanges(doc, [{ start: a.start, end: a.end, old: a.raw, new: 'a (repo: /x/a.md)' }])
  assert.ok(visibleInvariant(doc, u3, [' (repo: /x/a.md)']))
  assert.throws(() => applyChanges(doc, [{ start: a.start, end: a.end, old: 'zz', new: 'a' }]))
})

test('정규식', () => {
  assert.ok(TASK_RE.test('T-66-C')); assert.ok(TASK_RE.test('T-157')); assert.ok(!TASK_RE.test('T-66-CC'))
  assert.ok(OLD_MEMORY_RE.test('project-git-pathspec-glob-magic')); assert.ok(OLD_MEMORY_RE.test('feedback_codex_usage_limit_until_0611'))
  assert.ok(!OLD_MEMORY_RE.test('2026-06-13-c6-spec'))
})
