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

// Windows 경로 값(2026-12-01): 큰따옴표 "D:\Projects" 는 YAML 오류라 Obsidian 이 frontmatter 를 통째로 버린다
import { quoteRef } from './refs-core.mjs'
test('quoteRef: 잘못된 escape 가 될 역슬래시 값은 작은따옴표, 올바른 escape 값은 큰따옴표 그대로', () => {
  assert.equal(quoteRef('D:\\Projects\\Ai\\x.md'), "'D:\\Projects\\Ai\\x.md'")
  assert.equal(quoteRef('D:\\\\Projects\\\\x.md'), '"D:\\\\Projects\\\\x.md"')
  assert.equal(quoteRef("it's D:\\A"), "'it''s D:\\A'")
  assert.equal(quoteRef('[[wiki/projects/p/a|a]]'), '"[[wiki/projects/p/a|a]]"')
})
test('editFrontmatter: 작은따옴표 Windows 경로 refs 를 읽고 다시 써도 그대로(왕복), 큰따옴표로 되돌리지 않음', () => {
  const o = "---\ntype: decision\nrefs:\n  - 'D:\\Projects\\Ai-Insight\\ModuCare\\docs\\a.md'\n  - \"D:\\\\Projects\\\\b.md\"\n---\n본문\n"
  assert.deepEqual(refsOf(o), ['D:\\Projects\\Ai-Insight\\ModuCare\\docs\\a.md', 'D:\\\\Projects\\\\b.md'])
  const u = editFrontmatter(o, { add: ['[[wiki/projects/p/a|a]]'] })
  assert.ok(u.includes("  - 'D:\\Projects\\Ai-Insight\\ModuCare\\docs\\a.md'"), u)
  assert.ok(u.includes('  - "D:\\\\Projects\\\\b.md"'), u)
  assert.ok(!u.includes('"D:\\Projects\\Ai'), u)
})
test('refsOf: 흐름 목록 안 작은따옴표 항목', () => {
  assert.deepEqual(refsOf("---\nrefs: ['D:\\A\\b.md', \"[[x]]\"]\n---\n"), ['D:\\A\\b.md', '[[x]]'])
})
