'use strict'
// MAIA-A4 U27 관리기 측(issuer.cjs) 시험 — 사양 v0.7 §2.5A-B·C2·D·G(d). 임시 폴더·시험 키만.
const test = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const X = require('./delegation.cjs')
const LG = require('./ledger.cjs')
const IS = require('./issuer.cjs')
const PM = require('./permit.cjs')
const { chain } = require('./fixtures/a4-test-signer.cjs')

const c = chain()
const dv = X.verifyDelegation(c.delegation(), { rootFpr: c.rootFpr, rev: X.verifyRevocations([], c.rootFpr, null), now: Date.now() })
const iso = (ms) => new Date(ms).toISOString()
function setup(over) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'iss-')); const clock = { t: Date.now() }
  const ledger = LG.openLedger(path.join(d, 'ledger'), { now: () => clock.t })
  const ex = path.join(d, IS.EX_NAME); const ID = 'MC-DOC-20261216T050000-abcdef'
  const ap = { request_id: ID, session_id: 'sess-1', signal_id: 'SIG-1', approved_at: iso(clock.t - 1000), expires_at: iso(clock.t + 3600e3), ...(over || {}) }
  const asha = 'a'.repeat(64)
  assert.ok(ledger.reserve({ task_id: ID, delegation_id: 'D-MC-TEST-01', sub_key_fpr: c.subFpr, signal_id: 'SIG-1', return_comment_id: 'C1', subject_kind: 'mc-doc-one-v1', subject_id: 'S1', max_tasks: 20, max_tasks_per_day: 10 }).ok)
  assert.ok(ledger.issue(ID, asha, ap.expires_at).ok)
  const req = (o2) => JSON.stringify(Object.fromEntries(IS.REQ_FIELDS.map((k) => [k, { task_id: ID, approval_sha: asha, session_id: 'sess-1', signal_id: 'SIG-1', req_nonce: 'f'.repeat(32), at: iso(clock.t), ...(o2 || {}) }[k]])))
  const mk = () => IS.createIssuer({ ledger, ex, project: 'MC', subPriv: c.KP.privateKey, now: () => clock.t })
  return { d, clock, ledger, ex, ID, ap, asha, req, mk }
}

test('정상: fired 줄 → 상태 게시 → 허가 게시, 허가는 채널 검증 통과·fired_seq 가 그 줄', () => {
  const s = setup(); const is = s.mk(); const r = is.handleRequest(s.req(), s.ap, 'D-MC-TEST-01'); assert.ok(r.ok, r.reason)
  const raw = fs.readFileSync(path.join(s.ex, 'permits', s.ID + '.json'), 'utf8')
  const want = { task_id: s.ID, approval_sha: s.asha, session_id: 'sess-1', signal_id: 'SIG-1', req_nonce: 'f'.repeat(32) }
  const pv = PM.verifyPermit(raw, dv, want, s.clock.t); assert.ok(pv.ok, pv.reason)
  const lines = fs.readFileSync(path.join(s.d, 'ledger', 'ledger.log'), 'utf8').trim().split('\n').map((x) => JSON.parse(x))
  const fl = lines.find((l) => l.kind === 'transition' && l.f.to === 'fired'); assert.strictEqual(pv.p.fired_seq, fl.seq); assert.strictEqual(pv.p.fired_line_sha, fl.line_sha)
  const st = PM.verifyState(fs.readFileSync(path.join(s.ex, 'state', 'MC.json'), 'utf8'), dv, s.clock.t, null); assert.ok(st.ok, st.reason)
  assert.ok(st.s.ledger_seq >= pv.p.fired_seq, '상태가 허가보다 먼저(같거나 뒤 원장)'); assert.strictEqual(st.active[0].task_id, s.ID)
  assert.ok(lines[0].kind === 'reserved' && lines.some((l) => l.kind === 'pub-epoch'))
})
test('작업당 허가 1개: 같은 요청 재처리·관리기 재시작 = 재발급 없음', () => {
  const s = setup(); assert.ok(s.mk().handleRequest(s.req(), s.ap, 'D').ok)
  const before = fs.readFileSync(path.join(s.ex, 'permits', s.ID + '.json'), 'utf8')
  assert.strictEqual(s.mk().handleRequest(s.req({ req_nonce: 'e'.repeat(32) }), s.ap, 'D').reason, 'permit-exists')
  assert.strictEqual(fs.readFileSync(path.join(s.ex, 'permits', s.ID + '.json'), 'utf8'), before)
})
test('요청 형식·결합 오류와 전달 창 경과는 원장에 fired 를 쓰지 않는다', () => {
  const s = setup(); const is = s.mk()
  assert.strictEqual(is.handleRequest('{', s.ap, 'D').reason, 'req-parse')
  assert.strictEqual(is.handleRequest(s.req({ req_nonce: 'x' }), s.ap, 'D').reason, 'req-form')
  assert.strictEqual(is.handleRequest(s.req({ session_id: 'sess-2' }), s.ap, 'D').reason, 'req-binding')
  assert.strictEqual(is.handleRequest(s.req({ approval_sha: 'b'.repeat(64) }), s.ap, 'D').reason, 'approval-mismatch') // 원장 대조
  const late = setup({ approved_at: iso(Date.now() - 21 * 60e3) }); assert.strictEqual(late.mk().handleRequest(late.req(), late.ap, 'D').reason, 'dispatch-window-expired')
  assert.strictEqual(s.ledger.snapshot().st.tasks.get(s.ID).state, 'issued'); assert.ok(!fs.existsSync(path.join(s.ex, 'permits', s.ID + '.json')))
})
test('허가 시한 = min(지금+2분, 승인+20분, 승인 만료)', () => {
  const s = setup({ approved_at: iso(Date.now() - 19 * 60e3) }); assert.ok(s.mk().handleRequest(s.req(), s.ap, 'D').ok)
  const p = JSON.parse(fs.readFileSync(path.join(s.ex, 'permits', s.ID + '.json'), 'utf8')); assert.strictEqual(Date.parse(p.not_after), Date.parse(s.ap.approved_at) + 20 * 60e3)
})
test('pub-epoch: 재시작 게시는 후퇴하지 않고, 시계 후퇴 시 게시 중단', () => {
  const s = setup(); const a = s.mk(); const p1 = a.publishState(); assert.ok(p1.ok)
  const b = s.mk(); const p2 = b.publishState(); assert.ok(p2.ledger_seq > p1.ledger_seq)
  s.clock.t -= 1000; assert.strictEqual(b.publishState().reason, 'clock-rollback')
})
test('미게시 판정(§2.5A-G(d)①)은 ACL 확인 전 사용 불가, 이후 파일 존재로만', () => {
  const s = setup(); const is = s.mk()
  assert.strictEqual(is.permitUnpublished(s.ID).reason, 'acl-unverified'); assert.strictEqual(is.permitUnpublished(s.ID, true).published, false)
  assert.ok(is.handleRequest(s.req(), s.ap, 'D').ok); assert.strictEqual(is.permitUnpublished(s.ID, true).published, true)
})
test('pending: 게시 뒤 원장이 바뀌면 참, 다시 게시하면 거짓(해제 게시 재시도용)', () => {
  const s = setup(); const is = s.mk(); assert.strictEqual(is.pending(), true) // 시작 직후(아직 게시 없음)
  assert.ok(is.publishState().ok); assert.strictEqual(is.pending(), false)
  assert.ok(s.ledger.pubEpoch().ok); assert.strictEqual(is.pending(), true); assert.ok(is.publishState().ok); assert.strictEqual(is.pending(), false)
})
test('교환 폴더 이름 고정(게이트 보호 glob): 다른 이름·상대 경로는 관리기 시작 거부', () => {
  const s = setup(); for (const ex of [path.join(s.d, 'ex'), 'maia-a4-exchange', path.join(s.d, 'maia-a4-exchange-x')]) assert.strictEqual(IS.createIssuer({ ledger: s.ledger, ex, project: 'MC', subPriv: c.KP.privateKey }).reason, 'ex-dir-name')
})
