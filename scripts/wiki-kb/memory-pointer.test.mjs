// node scripts/wiki-kb/memory-pointer.test.mjs
import assert from 'node:assert'
import { toPointer, isPointer, markIndexLines, wikiPathFor, POINTER_LINE } from './memory-pointer.mjs'

let pass = 0, fail = 0
const t = (n, f) => { try { f(); pass++; console.log('  ✓', n) } catch (e) { fail++; console.log('  ✗', n, '\n    ', e.message) } }

const crlfBom = Buffer.from('\uFEFF---\r\nname: x\r\ndescription: 설명\r\nmetadata:\r\n  type: feedback\r\n---\r\n\r\n본문 첫 줄\r\n**Why:** 이유\r\n', 'utf8')
const lf = Buffer.from('---\nname: y\ndescription: d\ntype: feedback\n---\n\nbody\n', 'utf8')

t('① CRLF+BOM 원본 frontmatter 바이트 보존', () => {
  const out = toPointer(crlfBom, { summary: '요약', wikiPath: 'D:\\BestConsulting_OS\\wiki\\concepts\\a.md' })
  const fm = '\uFEFF---\r\nname: x\r\ndescription: 설명\r\nmetadata:\r\n  type: feedback\r\n---\r\n'
  assert.ok(out.toString('utf8').startsWith(fm))
  assert.ok(out[0] === 0xef && out[1] === 0xbb && out[2] === 0xbf, 'BOM 유지')
  assert.ok(!/[^\r]\n/.test(out.toString('utf8')), 'CRLF 유지')
})
t('② 본문은 정확히 두 줄(요약 + 포인터)', () => {
  const out = toPointer(lf, { summary: '한 줄 요약', wikiPath: '/mnt/d/BestConsulting_OS/wiki/concepts/a.md' }).toString('utf8')
  assert.strictEqual(out, '---\nname: y\ndescription: d\ntype: feedback\n---\n\n한 줄 요약\n' + POINTER_LINE + '/mnt/d/BestConsulting_OS/wiki/concepts/a.md\n')
  assert.ok(isPointer(out)); assert.ok(!isPointer(lf))
})
t('③ 환경별 경로 형식', () => {
  assert.strictEqual(wikiPathFor('windows', 'wiki/concepts/l2-cli-usage.md'), 'D:\\BestConsulting_OS\\wiki\\concepts\\l2-cli-usage.md')
  assert.strictEqual(wikiPathFor('wsl', 'wiki/shared-modules/l2-loop.md'), '/mnt/d/BestConsulting_OS/wiki/shared-modules/l2-loop.md')
  assert.throws(() => wikiPathFor('wsl', 'wiki/projects/x.md'))
  assert.throws(() => wikiPathFor('mac', 'wiki/concepts/x.md'))
})
t('④ MEMORY.md — 대상 줄만 표시, 다른 줄 무변경, 중복 표시 없음', () => {
  const md = '# Memory Index\n\n- [A](a.md) — 설명 a\n- [B](b.md) — 설명 b\n- [C](c.md) — 설명 c → 위키\n'
  const r = markIndexLines(md, ['a.md', 'c.md'])
  assert.strictEqual(r.text, '# Memory Index\n\n- [A](a.md) — 설명 a → 위키\n- [B](b.md) — 설명 b\n- [C](c.md) — 설명 c → 위키\n')
  assert.strictEqual(r.problems.length, 0)
})
t('⑤ MEMORY.md — 가리키는 줄 0개·2개면 표시 안 하고 보고', () => {
  const md = '- [A](a.md) x\n- [A2](a.md) y\n'
  const r = markIndexLines(md, ['a.md', 'zz.md'])
  assert.strictEqual(r.text, md)
  assert.deepStrictEqual(r.problems.map(p => p.matches), [2, 0])
})
t('⑥ MEMORY.md CRLF 유지·파일명 정규식 특수문자 안전', () => {
  const md = '- [A](a.b.md) x\r\n- [B](aXb.md) y\r\n'
  const r = markIndexLines(md, ['a.b.md'])
  assert.strictEqual(r.text, '- [A](a.b.md) x → 위키\r\n- [B](aXb.md) y\r\n')
})
t('⑦ frontmatter 없는 메모리 → 오류(변경 안 함)', () => {
  assert.throws(() => toPointer(Buffer.from('no fm\n'), { summary: 's', wikiPath: 'p' }))
})
t('⑧ 요약 개행은 한 줄로', () => {
  const out = toPointer(lf, { summary: '첫\n둘', wikiPath: 'p' }).toString('utf8')
  assert.ok(out.includes('\n첫 둘\n'))
})
console.log(`\n${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
