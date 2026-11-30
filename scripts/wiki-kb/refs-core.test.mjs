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
