'use strict'
// MAIA-A4 후보 사슬(U25 로컬 예비)·반환 파서(U17) 시험 — 사양 §3.2·§2.7-8. 원격 호출 없음, 시험 키·임시 폴더만.
const test = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const X = require('./delegation.cjs')
const LG = require('./ledger.cjs')
const CD = require('./candidates.cjs')
const { chain } = require('./fixtures/a4-test-signer.cjs')

const c = chain()
const dv = X.verifyDelegation(c.delegation(), { rootFpr: c.rootFpr, rev: X.verifyRevocations([], c.rootFpr, null), now: Date.now() })
const SIG = 'MC-TASK_COMPLETED-0123456789abcdef'; const HEAD = 'a'.repeat(40); const AUTHOR = 'kjan00-ai'
const SUBJ = [{ kind: 'mc-doc-one-v1', subject_id: 'MC_DESKTOP' }]
function world(over) {
  assert.ok(dv.ok, dv.reason)
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'cand-')); const clock = { t: Date.parse('2026-12-17T04:00:00Z') }
  const w = { d, clock, store: CD.createStore(path.join(d, 'cands')), ledger: LG.openLedger(path.join(d, 'ledger'), { now: () => clock.t }) }
  w.make = (o) => CD.makeList({ signal_id: SIG, dv, head: HEAD, subjects: SUBJ, now: clock.t, ...(over || {}), ...(o || {}) })
  w.post = (o) => { const m = w.make(o); assert.ok(m.list, m.reason); assert.ok(w.store.save(m.list, m.list_sha).ok); return m }
  let n = 100; w.comment = (body, o) => ({ id: n++, user: { login: AUTHOR, type: 'User' }, body, created_at: new Date(clock.t).toISOString(), updated_at: new Date(clock.t).toISOString(), ...(o || {}) })
  w.next = (m, cand, o) => w.comment(`MAIA-NEXT v1 ${SIG} ${m.list_sha} ${cand || 'C1'} ${'e'.repeat(64)}`, o)
  w.accept = (comments, o) => { const p = CD.parseReturns(comments, { author: AUTHOR }); return { p, r: CD.acceptReturns(p.returns, { store: w.store, ledger: w.ledger, dv, head: HEAD, taskIdFor: CD.taskIdFor('MC'), now: clock.t, ...(o || {}) }) } }
  return w
}

test('후보 목록: 위임 범위 안·미점유만, 최대 5개, 2시간, HEAD 가 해시에 들어감, 빈 목록은 만들지 않음', () => {
  const w = world()
  const many = [...Array(7)].map((_, i) => ({ kind: 'mc-doc-one-v1', subject_id: 'S' + i })).concat([{ kind: 'bc-doc-one-v1', subject_id: 'X' }, { kind: 'mc-doc-one-v1', subject_id: 'S0' }])
  const m = w.make({ subjects: many }); assert.strictEqual(m.list.cands.length, 5); assert.ok(m.list.cands.every((x) => x.kind === 'mc-doc-one-v1'))
  assert.deepStrictEqual(m.list.cands.map((x) => x.candidate_id), ['C1', 'C2', 'C3', 'C4', 'C5'])
  assert.strictEqual(Date.parse(m.list.expires_at) - Date.parse(m.list.created_at), 2 * 3600e3)
  assert.notStrictEqual(w.make({ head: 'b'.repeat(40) }).list_sha, w.make().list_sha)
  assert.strictEqual(w.make({ occupied: () => true }).reason, 'no-candidates'); assert.strictEqual(w.make({ subjects: [{ kind: 'bc-doc-one-v1', subject_id: 'X' }] }).reason, 'no-candidates')
  assert.strictEqual(w.make({ head: 'xyz' }).reason, 'head'); assert.strictEqual(w.make({ subjects: [{ kind: 'mc doc', subject_id: 'X' }] }).reason, 'subject-form')
})
test('원본 보관: 이름=내용 해시, 변조 보관본은 없는 것으로, 게시 문구는 비밀 검사', () => {
  const w = world(); const m = w.post(); assert.deepStrictEqual(w.store.get(SIG, m.list_sha), JSON.parse(CD.canonList(m.list)))
  assert.ok(w.store.save(m.list, m.list_sha).already); assert.strictEqual(w.store.save({ ...m.list, head: 'b'.repeat(40) }, m.list_sha).reason, 'sha')
  const f = path.join(w.d, 'cands', SIG, m.list_sha + '.json'); fs.writeFileSync(f, fs.readFileSync(f, 'utf8').replace('C1', 'C2')); assert.strictEqual(w.store.get(SIG, m.list_sha), null)
  for (const bad of ['{"cands":[null]}', '[]', 'null', '{"cands":"x"}', '{"cands":[{"candidate_id":"C1","kind":"k","subject_id":{}}]}', '{']) { fs.writeFileSync(f, bad); assert.strictEqual(w.store.get(SIG, m.list_sha), null, bad) }
  assert.deepStrictEqual(w.store.lists(SIG), []) // 손상 보관본이 있어도 목록 조회가 멈추지 않는다
  const r = CD.render(m.list, m.list_sha); assert.strictEqual(r.text.split('\n')[0], `MAIA-CAND v1 ${SIG} ${m.list_sha} ${m.list.expires_at}`); assert.strictEqual(r.text.split('\n')[1], 'C1 mc-doc-one-v1 MC_DESKTOP')
  const bad = { ...m.list, cands: [{ candidate_id: 'C1', kind: 'mc-doc-one-v1', subject_id: 'ghp_' + 'A'.repeat(36) }] }
  assert.match(CD.render(bad, CD.listSha(bad)).reason || '', /^secret:/)
})
test('U17 파서: 작성자·편집·형식·길이, 다른 댓글은 무시, 시각·ID 순 정렬', () => {
  const w = world(); const m = w.post()
  const cs = [
    w.next(m, 'C1', { id: 205, created_at: '2026-12-17T04:10:00Z', updated_at: '2026-12-17T04:10:00Z' }),
    w.next(m, 'C1', { id: 99, created_at: '2026-12-17T04:10:00Z', updated_at: '2026-12-17T04:10:00Z' }), // 같은 시각, 짧은(작은) ID 가 먼저
    w.next(m, 'C1', { id: 300, created_at: '2026-12-17T04:05:00Z', updated_at: '2026-12-17T04:05:00Z' }),
    w.next(m, 'C1', { id: 301, user: { login: 'someone', type: 'User' } }), w.next(m, 'C1', { id: 302, user: { login: AUTHOR, type: 'Bot' } }),
    w.next(m, 'C1', { id: 303, updated_at: '2026-12-17T05:00:00Z' }), // 편집됨
    w.comment(`MAIA-NEXT v1 ${SIG} ${m.list_sha} C9 ${'e'.repeat(64)}`, { id: 304 }), w.comment(`MAIA-NEXT v1 ${SIG} ${m.list_sha} C1 ${'e'.repeat(64)} 추가`, { id: 305 }),
    w.comment(`MAIA-NEXT v1 ${SIG} ${m.list_sha} C1 ${'e'.repeat(64)}\n둘째 줄`, { id: 306 }), w.comment(`MAIA-NEXT v1 ${SIG} ${m.list_sha} C1 ${'e'.repeat(64)}\n\n`, { id: 309 }), w.comment('일반 대화', { id: 307 }), w.comment(`MAIA-WAKE v1 ${SIG} 2026-12-17T04:00:00Z`, { id: 308 }),
  ]
  const p = CD.parseReturns(cs, { author: AUTHOR })
  assert.deepStrictEqual(p.returns.map((r) => r.comment_id), ['300', '99', '205'])
  assert.deepStrictEqual(Object.fromEntries(p.ignored.map((x) => [x.comment_id, x.reason])), { 301: 'author', 302: 'author', 303: 'edited', 304: 'format', 305: 'format', 306: 'format', 309: 'format' })
  assert.strictEqual(CD.parseReturns([w.next(m, 'C1', { updated_at: undefined })], { author: AUTHOR }).returns.length, 1) // updated_at 없음 = 편집 아님
  const tail = (sfx) => CD.parseReturns([w.comment(`MAIA-NEXT v1 ${SIG} ${m.list_sha} C1 ${'e'.repeat(64)}` + sfx)], { author: AUTHOR }).returns.length
  assert.deepStrictEqual(['\n', '\r\n', '\r', '\n\r\n', ' '].map(tail), [1, 1, 0, 0, 0]) // 끝 줄바꿈 1개만
})
test('수용: 첫 유효 반환 1건만 reserved, 이후는 superseded(원장 기록), 같은 반환 재수집 = already', () => {
  const w = world(); const m = w.post(); const a = w.next(m, 'C1'); w.clock.t += 60e3; const b = w.next(m, 'C1'); const b2 = w.next(m, 'C1', { created_at: a.created_at, updated_at: a.created_at })
  const { r } = w.accept([b, a]); assert.deepStrictEqual(r.map((x) => x.status), ['reserved', 'superseded'])
  assert.strictEqual(r[0].comment_id, String(a.id)); assert.match(r[0].task_id, /^MC-DOC-\d{8}T\d{6}-[0-9a-f]{6}$/)
  const t = w.ledger.snapshot().st.tasks.get(r[0].task_id); assert.deepStrictEqual([t.state, t.subject], ['reserved', 'mc-doc-one-v1\u0000MC_DESKTOP'])
  assert.deepStrictEqual(w.accept([a]).r.map((x) => x.status), ['already']) // 다음 주기 재수집
  assert.deepStrictEqual(w.accept([b2]).r.map((x) => x.status), ['superseded']) // 같은 초·같은 후보의 다른 댓글은 already 가 아니다
  const log = fs.readFileSync(path.join(w.d, 'ledger', 'ledger.log'), 'utf8'); assert.ok(log.includes('"superseded"'))
})
test('수용 거부: 원본 없음·만료·HEAD 변경·목록 이전 반환·범위 밖 종류·다른 위임서', () => {
  const w = world(); const m = w.post()
  const fake = { ...m, list_sha: 'f'.repeat(64) }; assert.strictEqual(w.accept([w.next(fake)]).r[0].reason, 'list-unknown') // 게시 사본만 있는 목록
  assert.strictEqual(w.accept([w.next(m, 'C1', { created_at: '2026-12-17T03:59:00Z', updated_at: '2026-12-17T03:59:00Z' })]).r[0].reason, 'return-before-list')
  assert.strictEqual(w.accept([w.next(m)], { head: 'b'.repeat(40) }).r[0].reason, 'head-changed')
  assert.strictEqual(w.accept([w.next(m, 'C2')]).r[0].reason, 'candidate-unknown')
  const late = w.next(m, 'C1', { created_at: '2026-12-17T06:00:01Z', updated_at: '2026-12-17T06:00:01Z' }); assert.strictEqual(w.accept([late]).r[0].reason, 'list-expired')
  const ontime = w.next(m, 'C1', { created_at: '2026-12-17T05:59:59Z', updated_at: '2026-12-17T05:59:59Z' })
  w.clock.t = Date.parse('2026-12-17T06:00:01Z'); assert.strictEqual(w.accept([ontime]).r[0].reason, 'list-expired-at-accept') // 수용 시점 만료 = 거부(재발행으로)
  w.clock.t = Date.parse('2026-12-17T06:00:00Z'); assert.strictEqual(w.accept([ontime]).r[0].status, 'reserved') // 경계(만료 시각 정각)는 유효
  const dv2 = { ...dv, d: { ...dv.d, kinds: ['bc-doc-one-v1'] } }; const w2 = world(); const m2 = w2.post()
  assert.strictEqual(w2.accept([w2.next(m2)], { dv: dv2 }).r[0].reason, 'kind-out-of-scope')
  const dv3 = { ...dv, d: { ...dv.d, delegation_id: 'D-OTHER' } }; assert.strictEqual(w2.accept([w2.next(m2)], { dv: dv3 }).r[0].reason, 'list-delegation')
})
test('수용: 대상 점유 중이면 원장이 거부(refused), 같은 신호 두 목록 중 첫 유효 반환만', () => {
  const w = world(); const m1 = w.post(); w.clock.t += 3 * 3600e3; const m2 = w.post()
  const late1 = w.next(m1, 'C1', { created_at: '2026-12-17T07:00:00Z', updated_at: '2026-12-17T07:00:00Z' }); const r2 = w.next(m2)
  w.clock.t = Date.parse('2026-12-17T07:30:00Z'); const { r } = w.accept([late1, r2]); assert.deepStrictEqual(r.map((x) => x.status), ['rejected', 'reserved'])
  const w3 = world(); const m3 = w3.post(); w3.accept([w3.next(m3)])
  const SIG2 = 'MC-TASK_COMPLETED-fedcba9876543210'; const m4 = CD.makeList({ signal_id: SIG2, dv, head: HEAD, subjects: SUBJ, now: w3.clock.t }); w3.store.save(m4.list, m4.list_sha)
  const c4 = w3.comment(`MAIA-NEXT v1 ${SIG2} ${m4.list_sha} C1 ${'e'.repeat(64)}`); assert.deepStrictEqual(w3.accept([c4]).r.map((x) => [x.status, x.reason]), [['refused', 'subject-occupied']])
})
test('재발행: 미소비·만료·2시간 간격만, 72h 뒤 expired, 소비되면 중단', () => {
  const t0 = Date.parse('2026-12-17T04:00:00Z'); const L = (c) => ({ created_at: new Date(c).toISOString(), expires_at: new Date(c + 2 * 3600e3).toISOString() })
  assert.strictEqual(CD.reissueDue({ signalAt: t0, consumed: false, lists: [], now: t0 }).act, 'issue')
  assert.strictEqual(CD.reissueDue({ signalAt: t0, consumed: false, lists: [L(t0)], now: t0 + 3600e3 }).act, 'none')
  assert.strictEqual(CD.reissueDue({ signalAt: t0, consumed: false, lists: [L(t0)], now: t0 + 2 * 3600e3 + 1 }).act, 'issue')
  assert.strictEqual(CD.reissueDue({ signalAt: t0, consumed: true, lists: [L(t0)], now: t0 + 9 * 3600e3 }).act, 'none')
  assert.strictEqual(CD.reissueDue({ signalAt: t0, consumed: false, lists: [L(t0)], now: t0 + 72 * 3600e3 }).act, 'expire')
  assert.strictEqual(CD.reissueDue({ signalAt: t0, consumed: false, lists: [{ created_at: new Date(t0).toISOString(), expires_at: new Date(t0 + 60e3).toISOString() }], now: t0 + 3600e3 }).reason, 'rate')
})
