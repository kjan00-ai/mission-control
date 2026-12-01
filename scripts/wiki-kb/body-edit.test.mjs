// body-edit planEdit 시험 — node body-edit.test.mjs
import assert from 'node:assert/strict'
import { planEdit } from './body-edit.mjs'
let n = 0, fail = 0
const t = (name, fn) => { n++; try { fn() } catch (e) { fail++; console.error('FAIL', name, e.message) } }
t('정확 치환', () => { const r = planEdit('a [[x/_index|x]] b', [{ from: '[[x/_index|x]]', to: '[[x/x|x]]', count: 1 }]); assert.equal(r.text, 'a [[x/x|x]] b'); assert.deepEqual(r.problems, []) })
t('개수 다르면 거부·원문 유지', () => { const r = planEdit('[[a]] [[a]]', [{ from: '[[a]]', to: '`[[a]]`', count: 1 }]); assert.equal(r.text, '[[a]] [[a]]'); assert.equal(r.problems.length, 1) })
t('to 가 from 을 품는 코드 감싸기는 허용', () => { const r = planEdit('x [[:space:]] y [[:space:]]', [{ from: '[[:space:]]', to: '`[[:space:]]`', count: 2 }]); assert.equal(r.text, 'x `[[:space:]]` y `[[:space:]]`'); assert.deepEqual(r.problems, []) })
t('없는 문자열은 거부', () => { assert.equal(planEdit('abc', [{ from: 'zz', to: 'y', count: 1 }]).problems.length, 1) })
console.log(`body-edit.test: ${n - fail}/${n} pass`); process.exit(fail ? 1 : 0)
