'use strict'
// MAIA-A4 U27 발사 허가·상태 게시 시험(사양 v0.7 §2.5A-B·C3·F). 시험 키만(fixtures/a4-test-signer).
const test = require('node:test')
const assert = require('node:assert')
const crypto = require('crypto')
const X = require('./delegation.cjs')
const PM = require('./permit.cjs')
const { chain } = require('./fixtures/a4-test-signer.cjs')

const c = chain()
const dvOf = (cc, now) => { const rev = X.verifyRevocations([], cc.rootFpr, null); return X.verifyDelegation(cc.delegation(), { rootFpr: cc.rootFpr, rev, now: now || Date.now() }) }
const dv = dvOf(c)
const NOW = Date.now()
const iso = (ms) => new Date(ms).toISOString()
const H = (ch) => ch.repeat(64)
const want = { task_id: 'MC-DOC-20261216T040000-abcdef', approval_sha: H('a'), session_id: '11111111-2222-3333-4444-555555555555', signal_id: 'SIG-1', req_nonce: 'f'.repeat(32) }
const pf = (over) => Object.assign({ permit_id: 'PERMIT-1', delegation_id: 'D-MC-TEST-01', fired_seq: 7, fired_line_sha: H('b'), rev_seq: 0, rev_head: X.GENESIS, issued_at: iso(NOW - 1000), not_after: iso(NOW + 100000) }, want, over || {})
const permit = (over, key) => X.toJson(PM.P_FIELDS, PM.signPermit(pf(over), key || c.KP.privateKey))
const sf = (over) => Object.assign({ project: 'MC', ledger_seq: 9, pub_n: 3, ledger_head: H('c'), rev_seq: 0, rev_head: X.GENESIS, halted: 'no', active: [want.task_id + ':' + want.session_id + ':' + H('a') + ':fired'], at: iso(NOW - 1000), next_by: iso(NOW + 100000) }, over || {})
const state = (over, key) => X.toJson(PM.S_FIELDS, PM.signState(sf(over), key || c.KP.privateKey))

test('정상 허가 검증 + 해시', () => {
  assert.strictEqual(dv.ok, true, dv.reason)
  const r = PM.verifyPermit(permit(), dv, want, NOW); assert.strictEqual(r.ok, true, r.reason); assert.match(r.sha, /^[0-9a-f]{64}$/)
})
test('허가: 다른 키·변조·도메인 혼용·필드 결합 불일치·시한 모두 거부', () => {
  const other = crypto.generateKeyPairSync('ed25519').privateKey
  assert.strictEqual(PM.verifyPermit(permit({}, other), dv, want, NOW).reason, 'p-sig-invalid')
  const t = JSON.parse(permit()); t.session_id = 'x'; assert.strictEqual(PM.verifyPermit(JSON.stringify(t), dv, want, NOW).reason, 'p-sig-invalid')
  for (const k of ['task_id', 'approval_sha', 'session_id', 'signal_id', 'req_nonce']) assert.strictEqual(PM.verifyPermit(permit(), dv, { ...want, [k]: k === 'approval_sha' ? H('9') : 'zz' }, NOW).reason, 'p-binding:' + k)
  assert.strictEqual(PM.verifyPermit(permit(), dv, null, NOW).reason, 'p-no-request') // 미결 요청 없음 = 소비 안 함
  assert.strictEqual(PM.verifyPermit(permit(), dv, want, NOW + 100000).reason, 'p-expired')
  assert.strictEqual(PM.verifyPermit(permit({ not_after: iso(NOW - 1000 + PM.LIMITS.PERMIT_MAX_MS + 1) }), dv, want, NOW).reason, 'p-time') // 2분 초과 허가
  assert.strictEqual(PM.verifyPermit(permit({ issued_at: iso(NOW + 60000), not_after: iso(NOW + 90000) }), dv, want, NOW).reason, 'p-not-yet')
  assert.strictEqual(PM.verifyPermit(permit({ delegation_id: 'D-OTHER' }), dv, want, NOW).reason, 'p-delegation')
  // 같은 키로 서명한 상태 게시를 허가로 쓸 수 없다(도메인 분리)
  const s = JSON.parse(state()); assert.strictEqual(PM.verifyPermit(JSON.stringify(s), dv, want, NOW).ok, false)
  const extra = JSON.parse(permit()); extra.more = '1'; assert.strictEqual(PM.verifyPermit(JSON.stringify(extra), dv, want, NOW).reason, 'p-shape-fields')
})
test('상태 게시: 정상·신선도(10초 허용)·후퇴·변조·프로젝트·활성 목록 형식', () => {
  const r = PM.verifyState(state(), dv, NOW, null); assert.strictEqual(r.ok, true, r.reason); assert.strictEqual(r.active[0].state, 'fired')
  assert.strictEqual(PM.verifyState(state(), dv, NOW + 100000 + PM.LIMITS.SKEW_MS, null).ok, true)
  assert.strictEqual(PM.verifyState(state(), dv, NOW + 100000 + PM.LIMITS.SKEW_MS + 1, null).reason, 's-stale')
  assert.strictEqual(PM.verifyState(state(), dv, NOW, { ledger_seq: 9, pub_n: 4 }).reason, 's-rollback')
  assert.strictEqual(PM.verifyState(state(), dv, NOW, { ledger_seq: 10, pub_n: 0 }).reason, 's-rollback')
  assert.strictEqual(PM.verifyState(state(), dv, NOW, { ledger_seq: 9, pub_n: 3 }).ok, true) // 같은 게시는 허용
  assert.strictEqual(PM.verifyState(state({ ledger_seq: 10, pub_n: 0 }), dv, NOW, { ledger_seq: 9, pub_n: 3 }).ok, true) // 재시작(epoch) 뒤
  const t = JSON.parse(state()); t.halted = 'yes'; assert.strictEqual(PM.verifyState(JSON.stringify(t), dv, NOW, null).reason, 's-sig-invalid')
  assert.strictEqual(PM.verifyState(state({ project: 'BC' }), dv, NOW, null).reason, 's-project')
  assert.strictEqual(PM.verifyState(state({ active: ['bad'] }), dv, NOW, null).reason, 's-active')
  assert.strictEqual(PM.verifyState(state({ active: ['a:b:' + H('1') + ':fired', 'c:d:' + H('2') + ':done', 'e:f:' + H('3') + ':done', 'g:h:' + H('4') + ':done', 'i:j:' + H('5') + ':done'] }), dv, NOW, null).reason, 's-active')
  assert.strictEqual(PM.verifyState(state({ halted: 'maybe' }), dv, NOW, null).reason, 's-form')
  assert.strictEqual(PM.verifyState(state({ next_by: iso(NOW - 1000 + PM.LIMITS.STATE_MAX_MS + 1) }), dv, NOW, null).reason, 's-time')
  assert.strictEqual(PM.verifyState(state({ active: [want.task_id + ':' + want.session_id + ':' + H('a') + ':revoked'] }), dv, NOW, null).reason, 's-active') // 발사 뒤 철회 불가
  assert.strictEqual(PM.verifyState('{', dv, NOW, null).ok, false)
  assert.strictEqual(PM.verifyState(state(), { ok: false }, NOW, null).reason, 'd-unverified')
})
