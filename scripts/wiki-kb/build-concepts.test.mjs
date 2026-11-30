// node scripts/wiki-kb/build-concepts.test.mjs
import assert from 'node:assert'
import { transformBody, verifyReversible, mapOutsideCode } from './build-concepts.mjs'

let pass = 0, fail = 0
const t = (n, f) => { try { f(); pass++; console.log('  ✓', n) } catch (e) { fail++; console.log('  ✗', n, '\n    ', e.message) } }
const okSet = new Set(['real-doc', 'wiki/concepts/_index'])
const resolves = x => okSet.has(x)

t('해석 안 되는 링크만 평문화', () => {
  const { text, changes } = transformBody('a [[mem-x]] b [[real-doc]] c [[mem-y|별칭]] d [[real-doc#절|표시]]', resolves)
  assert.strictEqual(text, 'a `mem-x` b [[real-doc]] c `mem-y` d [[real-doc#절|표시]]')
  assert.strictEqual(changes.length, 2)
})
t('코드 펜스·인라인 코드 안 링크는 그대로', () => {
  const src = '```\n[[mem-x]]\n```\n`[[mem-y]]` 그리고 [[mem-z]]\n~~~~\n[[q]]\n~~~~'
  const { text } = transformBody(src, resolves)
  assert.strictEqual(text, '```\n[[mem-x]]\n```\n`[[mem-y]]` 그리고 `mem-z`\n~~~~\n[[q]]\n~~~~')
})
t('제목 +2, 펜스 안 # 는 그대로', () => {
  const { text } = transformBody('## Why\n```\n# not heading\n```\n### 세부\n#태그아님', resolves)
  assert.strictEqual(text, '#### Why\n```\n# not heading\n```\n##### 세부\n#태그아님')
})
t('되돌림 검사 — 정상 변환은 통과', () => {
  const src = '## Why\n[[mem-x]] 와 [[real-doc]]\n```\n## code\n```\n#### 깊은 제목\n[[mem-x]] 다시'
  const { text, changes } = transformBody(src, resolves)
  assert.ok(verifyReversible(src, text, changes))
})
t('되돌림 검사 — 본문이 바뀌면 실패', () => {
  const src = '## Why\n[[mem-x]] 본문'
  const { text, changes } = transformBody(src, resolves)
  assert.ok(!verifyReversible(src, text.replace('본문', '본뮨'), changes))
})
t('되돌림 검사 — 5단계 제목 원문은 실패로 잡힘(안전측)', () => {
  const src = '##### 다섯\n본문'
  const { text, changes } = transformBody(src, resolves)
  assert.ok(!verifyReversible(src, text, changes))
})
t('mapOutsideCode — 줄 수 보존', () => {
  const src = 'a\n```\nb\n```\nc\n\nd'
  assert.strictEqual(mapOutsideCode(src, s => s).split('\n').length, src.split('\n').length)
})
console.log(`\n${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
