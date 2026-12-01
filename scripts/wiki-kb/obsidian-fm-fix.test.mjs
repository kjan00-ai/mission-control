// obsidian-fm-fix 확장(addKeys·fixDate·addRefs·createFm) 시험 — node obsidian-fm-fix.test.mjs
import assert from 'node:assert/strict'
import { fixText, yamlOk, splitFm } from './obsidian-fm-fix.mjs'
let n = 0, fail = 0
const t = (name, fn) => { n++; try { fn() } catch (e) { fail++; console.error('FAIL', name, e.message) } }
const fmOf = s => splitFm(s).fm
const HUB = 'wiki/projects/P/P|P'

t('addKeys: 없는 키만 refs 앞에 추가', () => {
  const r = fixText('---\ntype: review\nrefs:\n  - "[[x]]"\n---\nbody\n', { addKeys: [['type', 'zzz'], ['author', 'codex'], ['status', 'done']] })
  assert.equal(fmOf(r.text), 'type: review\nauthor: codex\nstatus: done\nrefs:\n  - "[[x]]"')
  assert.ok(r.ok)
})
t('addKeys: 특수문자 값은 따옴표', () => {
  const r = fixText('---\ntype: a\n---\nb', { addKeys: [['author', 'claude (BC: x)'], ['status', 'yes']] })
  assert.match(fmOf(r.text), /author: "claude \(BC: x\)"/); assert.match(fmOf(r.text), /status: "yes"/); assert.ok(r.ok)
})
t('fixDate: YYYYMMDD → YYYY-MM-DD, 정상 날짜는 그대로', () => {
  assert.equal(fmOf(fixText('---\ndate: 20260621\n---\n', { fixDate: true }).text), 'date: 2026-06-21')
  assert.equal(fixText('---\ndate: 2026-06-21\n---\n', { fixDate: true }).changed, false)
})
t('addRefs: 흐름 목록은 블록으로 바꿔 추가(refs 키 하나)', () => {
  const r = fixText('---\ntype: a\nrefs: ["[[a|A]]", "[[b]]"]\n---\nx', { addRefs: [`[[${HUB}]]`] })
  const fm = fmOf(r.text)
  assert.equal((fm.match(/^refs:/gm) || []).length, 1)
  assert.equal(fm, `type: a\nrefs:\n  - "[[a|A]]"\n  - "[[b]]"\n  - "[[${HUB}]]"`)
  assert.ok(r.ok)
})
t('addRefs: 빈 refs:, 들여쓰기 없는 목록, 중복 무시', () => {
  assert.equal(fmOf(fixText('---\nrefs:\n---\n', { addRefs: ['[[h]]'] }).text), 'refs:\n  - "[[h]]"')
  assert.equal(fmOf(fixText('---\nrefs:\n- plain\nx: 1\n---\n', { addRefs: ['[[h]]'] }).text), 'refs:\n- plain\n  - "[[h]]"\nx: 1')
  assert.equal(fixText('---\nrefs:\n  - "[[h]]"\n---\n', { addRefs: ['[[h]]'] }).changed, false)
})
t('addRefs: refs 없으면 새로 만든다', () => {
  assert.equal(fmOf(fixText('---\ntype: a\n---\n', { addRefs: ['[[h]]'] }).text), 'type: a\nrefs:\n  - "[[h]]"')
})
t('createFm: frontmatter 없는 문서만, 본문 그대로', () => {
  const body = '# 제목\n\n본문 --- 줄\n'
  const r = fixText(body, { createFm: { type: 'reference', project: 'mission-control', date: '2026-07-02', refs: [`[[${HUB}]]`] } })
  assert.ok(r.text.endsWith('\n---\n' + body)); assert.ok(r.ok)
  assert.equal(fmOf(r.text), `type: reference\nproject: mission-control\ndate: 2026-07-02\nrefs:\n  - "[[${HUB}]]"`)
  assert.equal(fixText('---\na: 1\n---\nb', { createFm: { type: 'x' } }).text, '---\na: 1\n---\nb')
})
t('기존 동작 유지: 무효 YAML 보정', () => {
  const r = fixText('---\nauthor: Claude (L2: Codex)\n---\n', {})
  assert.equal(fmOf(r.text), 'author: "Claude (L2: Codex)"'); assert.ok(yamlOk(fmOf(r.text)))
})
t('CRLF 문서: 위치 어긋남 없음·줄끝 유지·본문 그대로', () => {
  const src = '---\r\ntype: design\r\nauthor: gemini\r\nrefs:\r\n  - "[[a]]"\r\nstandalone: true\r\n---\r\n\r\n# 본문\r\n'
  const r = fixText(src, { addKeys: [['status', 'done']], addRefs: ['[[h]]'] })
  assert.equal(r.text, '---\r\ntype: design\r\nauthor: gemini\r\nstatus: done\r\nrefs:\r\n  - "[[a]]"\r\n  - "[[h]]"\r\nstandalone: true\r\n---\r\n\r\n# 본문\r\n')
  assert.ok(r.ok)
  assert.equal(fixText(src, {}).changed, false)
})
t('CRLF createFm: 줄끝 맞춤', () => {
  const r = fixText('# t\r\nx\r\n', { createFm: { type: 'a', refs: ['[[h]]'] } })
  assert.equal(r.text, '---\r\ntype: a\r\nrefs:\r\n  - "[[h]]"\r\n---\r\n# t\r\nx\r\n')
})
console.log(`obsidian-fm-fix.test: ${n - fail}/${n} pass`)
process.exit(fail ? 1 : 0)
