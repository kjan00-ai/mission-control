'use strict'
// U24 다음 순환 연결(합성 예비) — 사양 §4: 수동 청구·표지 보충 없이 연속 2순환, 중복 신호 0.
// 실제 부품만 잇는다: 후보 목록(candidates) → 반환 수용(ledger reserved) → 발급·발사·완료(ledger) → WSL 인계 청구(inbox 송신·수신) → nextcycle → 다음 신호(handoff-bus).
const test = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const crypto = require('crypto')
const { spawnSync } = require('child_process')
const X = require('./delegation.cjs')
const LG = require('./ledger.cjs')
const CD = require('./candidates.cjs')
const I = require('./inbox.cjs')
const B = require('./handoff-bus.cjs')
const NC = require('./nextcycle.cjs')
const SU = require('./subjects.cjs')
const { chain } = require('./fixtures/a4-test-signer.cjs')

const c = chain()
const dv = X.verifyDelegation(c.delegation(), { rootFpr: c.rootFpr, rev: X.verifyRevocations([], c.rootFpr, null), now: Date.now() })
const H64 = (x) => x.repeat(64)
function world() {
  assert.ok(dv.ok, dv.reason)
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'ncyc-')); const repo = path.join(d, 'repo'); fs.mkdirSync(repo)
  const g = (...a) => spawnSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...a], { encoding: 'utf8' })
  g('init', '-q'); const commit = (n) => { fs.writeFileSync(path.join(repo, 'f'), n); g('add', 'f'); g('commit', '-q', '-m', n); return g('rev-parse', 'HEAD').stdout.trim() }
  const clock = { t: Date.parse('2026-12-17T04:00:00Z') }
  const w = { d, repo, commit, clock, root: path.join(d, 'bus'), inbox: path.join(d, 'inbox'), outbox: path.join(d, 'outbox'), store: CD.createStore(path.join(d, 'cands')) }
  w.ledger = LG.openLedger(path.join(d, 'ledger'), { now: () => clock.t, alive: () => false })
  w.sender = I.createSender({ inbox: w.inbox, outbox: w.outbox, now: () => clock.t })
  w.convert = () => NC.convertDone({ ledger: w.ledger, inbox: w.inbox, handoffRoot: w.root, area: 'test', project: 'MC', repoDir: repo, synthetic: true, stateDir: path.join(d, 'mgr') })
  w.signals = () => B.loadEvents(w.root, 'test', 'MC').events.filter((e) => e.kind === 'TASK_COMPLETED').map((e) => e.event_id).sort()
  return w
}
const iso = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z')
// 한 순환: 신호 sig → 후보 → 반환 → 예약·발급·발사·완료 → 인계 청구 → 다음 신호
function cycle(w, sig, subject, k) {
  const head = spawnSync('git', ['-C', w.repo, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout.trim()
  let subjects = [{ kind: 'mc-doc-one-v1', subject_id: subject }]
  if (subject === null) { const su = SU.fromLedger(w.ledger, { kind: 'mc-doc-one-v1', now: w.clock.t, perDay: dv.d.max_tasks_per_day }); assert.ok(su.ok, su.reason); subjects = su.subjects; assert.strictEqual(subjects.length, 1, JSON.stringify(su)) }
  const occ = new Set(w.ledger.subjectRows('mc-doc-one-v1').rows.filter((r) => r.occupies).map((r) => r.subject_id))
  const m = CD.makeList({ signal_id: sig, dv, head, subjects, occupied: (k, sid) => occ.has(sid), now: w.clock.t })
  assert.ok(m.list, m.reason); assert.ok(w.store.save(m.list, m.list_sha).ok)
  w.clock.t += 60e3
  const cm = { id: 1000 + k, user: { login: 'kjan00-ai', type: 'User' }, body: `MAIA-NEXT v1 ${sig} ${m.list_sha} C1 ${H64('e')}`, created_at: iso(w.clock.t), updated_at: iso(w.clock.t) }
  const acc = CD.acceptReturns(CD.parseReturns([cm], { author: 'kjan00-ai' }).returns, { store: w.store, ledger: w.ledger, dv, head, taskIdFor: CD.taskIdFor('MC'), now: w.clock.t })
  assert.strictEqual(acc[0].status, 'reserved', JSON.stringify(acc)); const id = acc[0].task_id
  const L = w.ledger; const sess = 'SESS-' + k
  assert.ok(L.issue(id, H64('c'), new Date(w.clock.t + 3 * 3600e3).toISOString()).ok)
  const f = L.fire(id, sig, { approval_sha: H64('c'), session_id: sess, req_nonce: crypto.randomBytes(16).toString('hex'), permit_id: 'P' + k, not_after: new Date(w.clock.t + 600e3).toISOString() }); assert.ok(f.ok, f.reason)
  for (const s of ['delivered', 'started']) assert.ok(L[s](id).ok, s)
  w.clock.t += 5 * 60e3; const out = w.commit('doc ' + k)
  assert.ok(L.done(id, 'END-' + k).ok); assert.ok(L.releaseSession(id, 'turn-idle').ok)
  // WSL 쪽: 완료 증거 청구 게시 → 관리기 접수(원장) → ack → 송신 정리. 사람 손 없음.
  const claim = { schema: I.SCHEMA, handoff_id: 'H-' + id.toUpperCase(), task_id: id, commit: out, session_id: sess, completed_at: iso(w.clock.t), body_sha256: H64('b') }
  assert.ok(w.sender.claim(claim).ok); w.sender.tick(); I.receiveTick({ inbox: w.inbox, ledger: L, now: () => w.clock.t }); w.sender.tick()
  return { id, out, claim, subject_id: subjects[0].subject_id }
}

test('U24 연속 2순환: 수동 청구·표지 보충 없이 신호→작업→완료→다음 신호, 재실행해도 중복 신호 0', () => {
  const w = world(); const c0 = w.commit('seed')
  const s0 = B.promoteCompletion({ project: 'MC', session_id: 'SESS-0', task_id: 'MC-SEED', synthetic: true, commit: c0, evidence: ['seed'], at: iso(w.clock.t) }, w.repo).event
  assert.strictEqual(B.writeEvent(w.root, 'test', s0).status, 'written')
  const a = cycle(w, s0.event_id, 'MC_DESKTOP_A', 1)
  const r1 = w.convert(); assert.strictEqual(r1.written.length, 1, JSON.stringify(r1)); const s1 = r1.written[0].signal_id
  assert.notStrictEqual(s1, s0.event_id); assert.strictEqual(r1.written[0].task_id, a.id)
  const b = cycle(w, s1, 'MC_DESKTOP_B', 2)
  const r2 = w.convert(); assert.deepStrictEqual(r2.written.map((x) => x.task_id), [b.id]); assert.deepStrictEqual(r2.duplicate.map((x) => x.task_id), [a.id])
  assert.strictEqual(new Set([s0.event_id, s1, r2.written[0].signal_id]).size, 3)
  const r3 = w.convert(); assert.strictEqual(r3.written.length, 0); assert.strictEqual(w.signals().length, 3) // 재실행 = 새 신호 0
  const st = w.ledger.snapshot().st; assert.ok(st.signals.has(s0.event_id) && st.signals.has(s1)) // 각 신호가 정확히 한 작업에 소비
  const e1 = B.loadEvents(w.root, 'test', 'MC').events.find((e) => e.event_id === s1); assert.deepStrictEqual([e1.task_id, e1.commit, e1.session_id], [a.id, a.out, 'SESS-1'])
})
test('다음 신호를 만들지 않는 경우: 접수 전·미완료·세션 불일치·같은 작업 다른 청구·저장소에 없는 커밋', () => {
  const w = world(); const c0 = w.commit('seed')
  const s0 = B.promoteCompletion({ project: 'MC', session_id: 'SESS-0', task_id: 'MC-SEED', synthetic: true, commit: c0, evidence: ['seed'], at: iso(w.clock.t) }, w.repo).event; B.writeEvent(w.root, 'test', s0)
  const a = cycle(w, s0.event_id, 'MC_DESKTOP_A', 1)
  // 같은 작업에 대해 다른 커밋을 주장하는 두 번째 청구(다른 handoff_id) — 접수까지 됐어도 신호는 작업당 1개
  const alt = { ...a.claim, handoff_id: 'H-ALT-' + a.id.toUpperCase(), commit: w.commit('other') }
  assert.ok(w.sender.claim(alt).ok); w.sender.tick(); I.receiveTick({ inbox: w.inbox, ledger: w.ledger, now: () => w.clock.t })
  const r = w.convert(); assert.strictEqual(r.written.length, 1); assert.deepStrictEqual(r.skipped.map((x) => x.reason), ['task-multiple-claims'])
  // 원장에 없는 작업을 가리키는 청구(수신은 됨) → task-unknown
  const ghost = { ...a.claim, handoff_id: 'H-GHOST', task_id: 'MC-NOPE' }; fs.writeFileSync(path.join(w.inbox, 'H-GHOST.json'), I.encodeClaim(ghost).raw)
  // 미완료 작업·세션 불일치·없는 커밋은 원장 작업을 직접 만들어 확인
  const L = w.ledger; const q = (id, subj) => ({ task_id: id, delegation_id: dv.d.delegation_id, sub_key_fpr: dv.d.sub_key_fpr, signal_id: 'SIG-' + id, return_comment_id: 'RC-' + id, subject_kind: 'mc-doc-one-v1', subject_id: subj, max_tasks: 50, max_tasks_per_day: 10 })
  const fireTo = (id, sess) => { L.reserve(q(id, 'S-' + id)); L.issue(id, H64('c'), new Date(w.clock.t + 3 * 3600e3).toISOString()); return L.fire(id, 'SIG-' + id, { approval_sha: H64('c'), session_id: sess, req_nonce: crypto.randomBytes(16).toString('hex'), permit_id: 'PX-' + id, not_after: new Date(w.clock.t + 600e3).toISOString() }) }
  assert.ok(fireTo('MC-T-RUN', 'SESS-R').ok); assert.ok(fireTo('MC-T-SES', 'SESS-S').ok); for (const s of ['delivered', 'started', 'done']) L[s]('MC-T-SES')
  assert.ok(fireTo('MC-T-GIT', 'SESS-G').ok); for (const s of ['delivered', 'started', 'done']) L[s]('MC-T-GIT')
  const send = (cl) => { assert.ok(w.sender.claim(cl).ok, cl.handoff_id) }
  send({ ...a.claim, handoff_id: 'H-RUN', task_id: 'MC-T-RUN', session_id: 'SESS-R' }); send({ ...a.claim, handoff_id: 'H-SES', task_id: 'MC-T-SES', session_id: 'SESS-OTHER' })
  send({ ...a.claim, handoff_id: 'H-GIT', task_id: 'MC-T-GIT', session_id: 'SESS-G', commit: 'f'.repeat(40) })
  w.sender.tick(); I.receiveTick({ inbox: w.inbox, ledger: L, now: () => w.clock.t })
  const late = { ...a.claim, handoff_id: 'H-LATE' }; fs.writeFileSync(path.join(w.inbox, 'H-LATE.json'), I.encodeClaim(late).raw) // 수신 처리 뒤에 놓인 청구 = 원장 접수 전
  const r2 = w.convert(); const why = Object.fromEntries(r2.skipped.map((x) => [x.handoff_id, x.reason]))
  assert.deepStrictEqual([why['H-GHOST'], why['H-LATE'], why['H-RUN'], why['H-SES'], why['H-GIT']], ['task-unknown', 'not-received', 'task-not-done:fired', 'session-mismatch', 'promote:commit-not-in-repo'])
  assert.strictEqual(r2.written.length, 0); assert.strictEqual(w.signals().length, 2)
})

// 코드 L2 r1 반영 회귀
const LF = require('./lockfile.cjs')
test('L2: 앞 청구가 불량이어도 뒤 정상 청구로 신호, 다른 실행의 표지가 있으면 신호 0, 표지 뒤 종료 복구, 잠금 중 보류', () => {
  const w = world(); const c0 = w.commit('seed')
  const s0 = B.promoteCompletion({ project: 'MC', session_id: 'SESS-0', task_id: 'MC-SEED', synthetic: true, commit: c0, evidence: ['seed'], at: iso(w.clock.t) }, w.repo).event; B.writeEvent(w.root, 'test', s0)
  const a = cycle(w, s0.event_id, 'MC_DESKTOP_A', 1)
  const badFirst = { ...a.claim, handoff_id: 'H-0-BAD', commit: 'f'.repeat(40) } // 정렬상 먼저 오는 없는 커밋 청구
  assert.ok(w.sender.claim(badFirst).ok); w.sender.tick(); I.receiveTick({ inbox: w.inbox, ledger: w.ledger, now: () => w.clock.t })
  fs.mkdirSync(path.join(w.d, 'mgr', 'marks'), { recursive: true }); const rel = LF.acquire(path.join(w.d, 'mgr', 'nextcycle.lock'))
  try { assert.strictEqual(w.convert().busy, true); assert.strictEqual(w.signals().length, 1) } finally { rel() }
  // 동시 실행 B 가 다른 커밋으로 표지를 먼저 잡았다(이벤트는 아직 없음) → 이 실행은 신호 0
  const mf = path.join(w.d, 'mgr', 'marks', a.id + '.json'); fs.writeFileSync(mf, JSON.stringify({ event_id: 'MC-TASK_COMPLETED-' + 'f'.repeat(16) }))
  const r1 = w.convert(); assert.strictEqual(r1.written.length, 0); assert.ok(r1.skipped.some((x) => x.reason === 'task-already-signaled')); assert.strictEqual(w.signals().length, 1)
  fs.writeFileSync(mf, '{'); assert.ok(w.convert().skipped.some((x) => x.reason === 'mark-unreadable'))
  fs.unlinkSync(mf)
  const r2 = w.convert(); assert.strictEqual(r2.written.length, 1, JSON.stringify(r2)); assert.ok(r2.skipped.some((x) => x.handoff_id === 'H-0-BAD' && x.reason === 'promote:commit-not-in-repo'))
  assert.strictEqual(JSON.parse(fs.readFileSync(mf, 'utf8')).event_id, r2.written[0].signal_id)
  // 표지 뒤·이벤트 앞 종료: 같은 ID 표지만 있고 이벤트 파일이 없으면 다시 써서 복구(새 ID 아님)
  const evf = path.join(w.root, fs.readdirSync(w.root).find(Boolean)); const findEv = (d) => { for (const n of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, n.name); if (n.isDirectory()) { const r = findEv(p); if (r) return r } else if (n.name === r2.written[0].signal_id + '.json') return p } return null }
  fs.unlinkSync(findEv(evf)); const r3 = w.convert(); assert.deepStrictEqual(r3.written.map((x) => x.signal_id), [r2.written[0].signal_id]); assert.strictEqual(w.signals().length, 2)
})

// 코드 L2 r2 반영 회귀
test('L2 r2: 표지 주인 청구(B)가 앞선 불일치 청구(A)에 막히지 않는다, 표지 없는 옛 이벤트도 작업당 1개로 본다', () => {
  const w = world(); const c0 = w.commit('seed')
  const s0 = B.promoteCompletion({ project: 'MC', session_id: 'SESS-0', task_id: 'MC-SEED', synthetic: true, commit: c0, evidence: ['seed'], at: iso(w.clock.t) }, w.repo).event; B.writeEvent(w.root, 'test', s0)
  const a = cycle(w, s0.event_id, 'MC_DESKTOP_A', 1)
  const expectId = B.promoteCompletion({ project: 'MC', session_id: a.claim.session_id, task_id: a.id, synthetic: true, commit: a.out, evidence: ['ledger-done', 'handoff-received'], at: a.claim.completed_at }, w.repo).event.event_id
  fs.mkdirSync(path.join(w.d, 'mgr', 'marks'), { recursive: true }); fs.writeFileSync(path.join(w.d, 'mgr', 'marks', a.id + '.json'), JSON.stringify({ event_id: expectId })) // B 가 표지만 남기고 종료
  const early = { ...a.claim, handoff_id: 'H-0-EARLY', commit: w.commit('other') } // 정렬상 앞서는 다른 커밋의 정상 청구
  assert.ok(w.sender.claim(early).ok); w.sender.tick(); I.receiveTick({ inbox: w.inbox, ledger: w.ledger, now: () => w.clock.t })
  const r = w.convert(); assert.deepStrictEqual(r.written.map((x) => x.signal_id), [expectId], JSON.stringify(r))
  assert.ok(r.skipped.some((x) => x.handoff_id === 'H-0-EARLY' && x.reason === 'task-already-signaled'))
  // 표지 없이 이미 있는 이벤트(옛 방식)와 다른 커밋 청구 → 새 신호 0
  const w2 = world(); const s1 = B.promoteCompletion({ project: 'MC', session_id: 'SESS-0', task_id: 'MC-SEED', synthetic: true, commit: w2.commit('seed'), evidence: ['seed'], at: iso(w2.clock.t) }, w2.repo).event; B.writeEvent(w2.root, 'test', s1)
  const b = cycle(w2, s1.event_id, 'MC_DESKTOP_B', 1)
  const legacy = B.promoteCompletion({ project: 'MC', session_id: b.claim.session_id, task_id: b.id, synthetic: true, commit: w2.commit('legacy'), evidence: ['old'], at: b.claim.completed_at }, w2.repo).event; B.writeEvent(w2.root, 'test', legacy)
  const r2 = w2.convert(); assert.strictEqual(r2.written.length, 0); assert.ok(r2.skipped.some((x) => x.reason === 'task-already-signaled')); assert.strictEqual(w2.signals().length, 2)
})

test('D1 대상 공급원(대표 확정 2026-12-17): 실제 공급원으로 같은 프로젝트 2순환 — 날짜-순번 대상이 이어지고 완료 대상은 다시 나오지 않음', () => {
  const w = world(); const c0 = w.commit('seed')
  const s0 = B.promoteCompletion({ project: 'MC', session_id: 'SESS-0', task_id: 'MC-SEED', synthetic: true, commit: c0, evidence: ['seed'], at: iso(w.clock.t) }, w.repo).event
  assert.strictEqual(B.writeEvent(w.root, 'test', s0).status, 'written')
  const a = cycle(w, s0.event_id, null, 1); assert.strictEqual(a.subject_id, SU.kstDay(w.clock.t) + '-1')
  const r1 = w.convert(); assert.strictEqual(r1.written.length, 1, JSON.stringify(r1))
  const b = cycle(w, r1.written[0].signal_id, null, 2); assert.strictEqual(b.subject_id, SU.kstDay(w.clock.t) + '-2')
  assert.strictEqual(w.convert().written.length, 1)
  const rows = w.ledger.subjectRows('mc-doc-one-v1').rows
  assert.deepStrictEqual(rows.map((r) => [r.subject_id, r.state, r.occupies]).sort(), [[a.subject_id, 'done', true], [b.subject_id, 'done', true]])
})
