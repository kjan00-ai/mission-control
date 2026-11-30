import test from 'node:test'
import assert from 'node:assert/strict'
import { addRefs, verifyRefsAdd } from './refs-core.mjs'

const L = ['[[wiki/projects/p/a|a]]']
test('frontmatter 없음 → refs 만 담은 frontmatter', () => {
  const o = '# 제목\n본문'
  const u = addRefs(o, L, { standalone: true })
  assert.equal(u, '---\nrefs:\n  - "[[wiki/projects/p/a|a]]"\nstandalone: true\n---\n# 제목\n본문')
  assert.ok(verifyRefsAdd(o, u, L))
})
test('refs 블록 목록에 추가', () => {
  const o = '---\ntype: x\nrefs:\n  - "[[b]]"\ntags: []\n---\n본문'
  const u = addRefs(o, L)
  assert.equal(u, '---\ntype: x\nrefs:\n  - "[[b]]"\n  - "[[wiki/projects/p/a|a]]"\ntags: []\n---\n본문')
  assert.ok(verifyRefsAdd(o, u, L))
})
test('refs 인라인 배열에 추가', () => {
  const o = '---\nrefs: ["[[b]]"]\n---\n본문'
  const u = addRefs(o, L)
  assert.equal(u, '---\nrefs: ["[[b]]", "[[wiki/projects/p/a|a]]"]\n---\n본문')
  assert.ok(verifyRefsAdd(o, u, L))
})
test('빈 인라인·refs 없음·CRLF', () => {
  assert.equal(addRefs('---\nrefs: []\n---\nx', L), '---\nrefs: ["[[wiki/projects/p/a|a]]"]\n---\nx')
  const o = '---\r\ntype: x\r\n---\r\n본문'
  const u = addRefs(o, L)
  assert.equal(u, '---\r\ntype: x\r\nrefs:\r\n  - "[[wiki/projects/p/a|a]]"\r\n---\r\n본문')
  assert.ok(verifyRefsAdd(o, u, L))
})
test('변이: 본문·다른 frontmatter 줄 오염은 검증 실패', () => {
  const o = '---\ntype: x\nrefs:\n  - "[[b]]"\n---\n본문'
  const u = addRefs(o, L)
  assert.equal(verifyRefsAdd(o, u.replace('본문', '본뭉'), L), false)
  assert.equal(verifyRefsAdd(o, u.replace('type: x', 'type: y'), L), false)
  assert.equal(verifyRefsAdd(o, o, L), false) // 링크가 실제로 안 들어감
})

import { editFrontmatter, verifyFmEdit, refsOf } from './refs-core.mjs'
test('editFrontmatter: 허브 제거 + 원인 추가 + 미해결 키 해제, 본문 불변', () => {
  const o = '---\ntype: review\norigin: "unresolved"\nrefs: ["[[wiki/projects/P/P|P]]", "[[agg-1]]"]\ntags: ["#l2"]\n---\n\n# body\n'
  const op = { add: ['[[wiki/projects/P/sources/A|A]]'], remove: ['wiki/projects/P/P'], unset: ['origin'] }
  const u = editFrontmatter(o, op)
  assert.deepStrictEqual(refsOf(u), ['[[agg-1]]', '[[wiki/projects/P/sources/A|A]]'])
  assert.ok(!/^origin:/m.test(u)); assert.ok(u.endsWith('\n\n# body\n')); assert.ok(/tags: \["#l2"\]/.test(u))
  assert.ok(verifyFmEdit(o, u, op))
  // 본문이 바뀌면 검증 실패
  assert.ok(!verifyFmEdit(o, u.replace('# body', '# BODY'), op))
  // 다른 키가 바뀌면 실패
  assert.ok(!verifyFmEdit(o, u.replace('type: review', 'type: x'), op))
  // 링크가 하나 더 빠지면 실패
  assert.ok(!verifyFmEdit(o, editFrontmatter(o, { ...op, remove: ['wiki/projects/P/P', 'agg-1'] }), op))
})
test('editFrontmatter: 블록 refs + set(미해결 표시), 중복 추가 안 함', () => {
  const o = '---\ntype: l2-review\nrefs:\n  - "[[a|a]]"\n  - "[[wiki/projects/P/P|P]]"\n---\nx'
  const op = { add: ['[[B|B]]', '[[a]]', '[[b]]'], set: { origin: 'unresolved', origin_reason: 'no-match' } }
  const u = editFrontmatter(o, op)
  assert.deepStrictEqual(refsOf(u), ['a|a', 'wiki/projects/P/P|P', 'B|B'].map(x => `[[${x}]]`))
  assert.match(u, /^origin: "unresolved"$/m); assert.match(u, /^origin_reason: "no-match"$/m)
  assert.ok(verifyFmEdit(o, u, op))
})
