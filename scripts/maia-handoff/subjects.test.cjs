'use strict'
// 결정 D1 대상 공급원 시험 — 날짜-순번, 종류당 하나, 하루 상한, 실패 닫힘.
const test = require('node:test')
const assert = require('node:assert')
const SU = require('./subjects.cjs')
const K = 'mc-doc-one-v1'
const T = Date.parse('2026-12-17T04:00:00Z') // KST 13:00 → 20261217
const row = (id, o) => ({ subject_id: id, occupies: true, active: false, ...o })

test('KST 날짜 경계: UTC 14:59 는 당일, 15:00 은 다음 날', () => {
  assert.strictEqual(SU.kstDay(Date.parse('2026-12-17T14:59:59Z')), '20261217')
  assert.strictEqual(SU.kstDay(Date.parse('2026-12-17T15:00:00Z')), '20261218')
  assert.strictEqual(SU.kstDay(Date.parse('2026-12-31T15:00:00Z')), '20270101')
  assert.throws(() => SU.kstDay(NaN))
})
test('빈 원장 → 오늘-1, 완료 대상 있으면 다음 순번, 빈 순번이 있으면 가장 작은 것', () => {
  assert.deepStrictEqual(SU.nextSubjects({ kind: K, now: T, rows: [], perDay: 5 }).subjects, [{ kind: K, subject_id: '20261217-1' }])
  assert.strictEqual(SU.nextSubjects({ kind: K, now: T, rows: [row('20261217-1')], perDay: 5 }).subjects[0].subject_id, '20261217-2')
  // -1 은 실패 후 점유 해제(occupies:false) → 다시 -1
  assert.strictEqual(SU.nextSubjects({ kind: K, now: T, rows: [row('20261217-1', { occupies: false }), row('20261217-2')], perDay: 5 }).subjects[0].subject_id, '20261217-1')
  // 어제 완료분은 오늘 순번에 영향 없음
  assert.strictEqual(SU.nextSubjects({ kind: K, now: T, rows: [row('20261216-1'), row('20261216-2')], perDay: 5 }).subjects[0].subject_id, '20261217-1')
})
test('진행 중 작업이 있으면 대상 없음(종류당 하나)', () => {
  const r = SU.nextSubjects({ kind: K, now: T, rows: [row('20261217-1', { active: true })], perDay: 5 })
  assert.deepStrictEqual([r.ok, r.subjects, r.why], [true, [], 'kind-active'])
})
test('하루 상한: perDay 만큼 차면 없음, 상한은 1..9 로 자름, 미지정은 1', () => {
  const full = ['1', '2'].map((n) => row('20261217-' + n))
  assert.deepStrictEqual(SU.nextSubjects({ kind: K, now: T, rows: full, perDay: 2 }).why, 'day-full')
  assert.strictEqual(SU.nextSubjects({ kind: K, now: T, rows: [row('20261217-1')] }).why, 'day-full')
  const nine = Array.from({ length: 9 }, (_, i) => row('20261217-' + (i + 1)))
  assert.strictEqual(SU.nextSubjects({ kind: K, now: T, rows: nine, perDay: 50 }).why, 'day-full')
  assert.strictEqual(SU.nextSubjects({ kind: K, now: T, rows: [], perDay: 0 }).subjects[0].subject_id, '20261217-1')
})
test('입력 불량·원장 조회 실패는 대상 없음이 아니라 실패', () => {
  assert.strictEqual(SU.nextSubjects({ kind: 'bad kind', now: T, rows: [] }).reason, 'kind-form')
  assert.strictEqual(SU.nextSubjects({ kind: K, now: T }).reason, 'rows-missing')
  assert.strictEqual(SU.nextSubjects({ kind: K, now: T, rows: [{ subject_id: 'x' }] }).reason, 'rows-form')
  assert.strictEqual(SU.fromLedger({ subjectRows: () => { throw new Error('x') } }, { kind: K, now: T }).reason, 'ledger-error')
  assert.strictEqual(SU.fromLedger({ subjectRows: () => ({ ok: false, reason: 'halted' }) }, { kind: K, now: T }).reason, 'ledger:halted')
  assert.strictEqual(SU.fromLedger({ subjectRows: () => ({ ok: true, rows: [] }) }, { kind: K, now: T, perDay: 3 }).subjects[0].subject_id, '20261217-1')
})
test('원장 subjectRows: 진행 중=active·점유, 발사 후 실패=점유 유지, 대상 해제 뒤=비점유 → 공급원이 그 순번을 다시 냄', () => {
  const fs = require('fs'); const os = require('os'); const path = require('path'); const crypto = require('crypto')
  const LG = require('./ledger.cjs'); const H = (c) => c.repeat(64)
  const clock = { t: T }; const L = LG.openLedger(fs.mkdtempSync(path.join(os.tmpdir(), 'subj-')), { now: () => clock.t, alive: () => false })
  const q = (id, sid) => ({ task_id: id, delegation_id: 'D1', sub_key_fpr: H('a'), signal_id: 'S-' + id, return_comment_id: 'R-' + id, subject_kind: K, subject_id: sid, max_tasks: 20, max_tasks_per_day: 5 })
  assert.ok(L.reserve(q('T1', '20261217-1')).ok)
  assert.deepStrictEqual(L.subjectRows(K).rows, [{ subject_id: '20261217-1', state: 'reserved', occupies: true, active: true }])
  assert.strictEqual(SU.fromLedger(L, { kind: K, now: T, perDay: 5 }).why, 'kind-active')
  assert.ok(L.issue('T1', H('c'), new Date(T + 3 * 3600e3).toISOString()).ok)
  assert.ok(L.fire('T1', 'S-T1', { approval_sha: H('c'), session_id: 'SS', req_nonce: crypto.randomBytes(16).toString('hex'), permit_id: 'P1', not_after: new Date(T + 600e3).toISOString() }).ok)
  assert.ok(L.fail('T1', 'not-injected').ok)
  assert.deepStrictEqual(L.subjectRows(K).rows, [{ subject_id: '20261217-1', state: 'failed', occupies: true, active: false }])
  assert.strictEqual(SU.fromLedger(L, { kind: K, now: T, perDay: 5 }).subjects[0].subject_id, '20261217-2')
  assert.ok(L.releaseSession('T1', 'session-gone').ok); assert.ok(L.releaseSubject('T1').ok)
  assert.strictEqual(L.subjectRows(K).rows[0].occupies, false)
  assert.strictEqual(SU.fromLedger(L, { kind: K, now: T, perDay: 5 }).subjects[0].subject_id, '20261217-1')
  assert.deepStrictEqual(L.subjectRows('other-kind').rows, [])
})
test('행 형식: occupies·active 가 불리언이 아니면 실패', () => {
  assert.strictEqual(SU.nextSubjects({ kind: K, now: T, rows: [{ subject_id: '20261217-1', active: false }] }).reason, 'rows-form')
  assert.strictEqual(SU.nextSubjects({ kind: K, now: T, rows: [{ subject_id: '20261217-1', occupies: true }] }).reason, 'rows-form')
})
test('L2 r1 회귀: 자정 전후 두 목록(20261217-1·20261218-1)을 둘 다 수용해도 원장이 두 번째를 kind-active 로 거부, 주기 대상이 아닌 종류는 동시 허용 유지', () => {
  const fs = require('fs'); const os = require('os'); const path = require('path')
  const LG = require('./ledger.cjs'); const H = (c) => c.repeat(64)
  const L = LG.openLedger(fs.mkdtempSync(path.join(os.tmpdir(), 'subj-')), { now: () => T, alive: () => false })
  const q = (id, kind, sid) => ({ task_id: id, delegation_id: 'D1', sub_key_fpr: H('a'), signal_id: 'S-' + id, return_comment_id: 'R-' + id, subject_kind: kind, subject_id: sid, max_tasks: 20, max_tasks_per_day: 5 })
  const a = SU.nextSubjects({ kind: K, now: Date.parse('2026-12-17T14:59:00Z'), rows: [], perDay: 5 }).subjects[0].subject_id
  const b = SU.nextSubjects({ kind: K, now: Date.parse('2026-12-17T15:01:00Z'), rows: [], perDay: 5 }).subjects[0].subject_id
  assert.deepStrictEqual([a, b], ['20261217-1', '20261218-1']); assert.ok(LG.PERIODIC_RE.test(a) && LG.PERIODIC_RE.test(b))
  assert.ok(L.reserve(q('T1', K, a)).ok)
  assert.strictEqual(L.reserve(q('T2', K, b)).reason, 'kind-active')
  assert.ok(L.reserve(q('T3', 'other-kind', 'X1')).ok); assert.ok(L.reserve(q('T4', 'other-kind', 'X2')).ok)
})
