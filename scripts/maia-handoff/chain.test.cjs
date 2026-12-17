'use strict'
// MAIA-A4 doc-one 연쇄 결합 시험(설계 v0.2 §2.4~§2.7): 실제 git 위임 폴더 + 실제 원장 + 완료 판정기 + 커밋기 + 인계함 + 다음 신호 + 채널 선행 결합.
//   합성 L.done() 없이 전사 → 판정 → 영수증 → 커밋 → 청구 → 접수 → 커밋 검증 → 다음 신호 → 다음 승인 필드 → 채널 predecessorBound 까지 잇는다.
const test = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const crypto = require('crypto')
const { spawnSync } = require('child_process')
const LG = require('./ledger.cjs')
const D = require('./doc-one.cjs')
const C = require('./channel-delivery.cjs')
const PR = require('./progress.cjs')
const RC = require('./receipt.cjs')
const DC = require('./doccommit.cjs')
const CM = require('./committer.cjs')
const I = require('./inbox.cjs')
const NC = require('./nextcycle.cjs')
const B = require('./handoff-bus.cjs')
const IS = require('./issuer.cjs')

const H64 = (c) => c.repeat(64)
const iso = (ms) => new Date(ms).toISOString()
const rid = (p) => p + crypto.randomBytes(6).toString('hex')
const git = (repo, ...a) => spawnSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { encoding: 'utf8' })
const SID = 'SESS-CHAIN-1'
const KP = crypto.generateKeyPairSync('ed25519')
const dvOf = (repo) => ({ ok: true, d: { delegation_id: 'D-1', project: 'MC', repo }, subKey: KP.publicKey })
let DV = dvOf(null)
const FPR = crypto.createHash('sha256').update(KP.publicKey.export({ type: 'spki', format: 'der' })).digest('hex')
const digestOf = (a) => crypto.createHash('sha256').update(JSON.stringify(a)).digest('hex')
let seq = 0

function world() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'chain-'))
  const repo = path.join(d, 'repo'); fs.mkdirSync(repo)
  git(repo, 'init', '-q'); git(repo, 'symbolic-ref', 'HEAD', 'refs/heads/maia/doc-one')
  fs.writeFileSync(path.join(repo, 'README.md'), 'x\n'); git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'init')
  const rr = fs.realpathSync(repo); const dv = dvOf(rr); DV = dv
  const clock = { t: Date.parse('2026-12-18T02:00:00.000Z') }
  const L = LG.openLedger(path.join(d, 'ledger'), { now: () => clock.t, alive: () => false })
  const ex = path.join(d, IS.EX_NAME); const inbox = path.join(d, 'inbox'); const outbox = path.join(d, 'outbox'); const handoffRoot = path.join(d, 'handoff')
  const entries = []
  const add = (e) => { const x = { sessionId: SID, cwd: rr, timestamp: iso(clock.t), uuid: rid('u'), ...e }; entries.push(x); clock.t += 1000; return x }
  const approvals = new Map()
  const w = { d, repo: rr, clock, L, ex, inbox, outbox, handoffRoot, entries, add, approvals, stateDir: path.join(d, 'state') }
  w.ctx = { dv, exDir: ex }
  w.sender = I.createSender({ inbox, outbox, now: () => clock.t })
  w.committer = CM.createCommitter({ repo: rr, repoReal: rr, branch: 'maia/doc-one', ex, project: 'MC', loadDv: () => dv, sender: w.sender, stateDir: path.join(d, 'committer') })
  // 작업 하나를 예약·발급·발사(기준 = 지금 HEAD). 승인은 doc-one 고유 필드만(관리기 buildApproval 의 predecessor_* 는 pre 인자로)
  w.fire = (pre) => {
    seq++; const id = 'MC-DOC-20261218T0200' + String(seq).padStart(2, '0') + '-' + crypto.randomBytes(3).toString('hex')
    const nonce = crypto.randomBytes(16).toString('hex')
    const a = { request_id: id, nonce, output_rel: D.outputRelFor(id), l2_policy: 'none', session_id: SID, ...(pre || {}) }
    approvals.set(id, a); const asha = digestOf(a)
    assert.ok(L.reserve({ task_id: id, delegation_id: 'D-1', sub_key_fpr: FPR, signal_id: 'SIG-' + id, return_comment_id: 'RC-' + seq, subject_kind: 'mc-doc-one-v1', subject_id: '20261218-' + seq, max_tasks: 20, max_tasks_per_day: 9 }).ok)
    assert.ok(L.issue(id, asha, iso(clock.t + 3600e3)).ok)
    const b = PR.baselineOf(rr, 'maia/doc-one'); assert.ok(b.head, JSON.stringify(b))
    const f = L.fire(id, 'SIG-' + id, { approval_sha: asha, session_id: SID, req_nonce: 'e'.repeat(32), permit_id: 'P-' + seq, not_after: iso(clock.t + 120e3), baseline_head: b.head }); assert.ok(f.ok, f.reason)
    return { id, a }
  }
  // 위임 세션의 실제 작업 흉내: 인계 → Read → Write → 완료 줄
  w.work = (t, o) => {
    o = o || {}; const out = path.join(rr, t.a.output_rel)
    add({ type: 'user', isMeta: true, origin: { kind: 'channel', server: C.SERVER }, message: { role: 'user', content: `<channel source="${C.SERVER}" request="${t.id}">\n${D.handoffMarker(t.id, t.a.nonce)}\n</channel>` } })
    const tool = (name, input) => { const tid = rid('toolu_'); add({ type: 'assistant', message: { id: rid('msg_'), stop_reason: 'tool_use', content: [{ type: 'tool_use', id: tid, name, input }] } }); add({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: tid, content: 'ok' }] } }) }
    tool('Read', { file_path: path.join(rr, 'README.md') })
    const body = o.body || `# ${t.id}\n\n현황\n\n${D.docEndLine(t.id, t.a.nonce)}\n`
    fs.mkdirSync(path.dirname(out), { recursive: true }); fs.writeFileSync(out, body)
    tool('Write', { file_path: out, content: body })
    const m = add({ type: 'assistant', message: { id: rid('msg_'), stop_reason: 'end_turn', content: [{ type: 'text', text: `작성 완료\n${D.doneLine(t.id, t.a.nonce)}` }] } })
    return add({ type: 'system', subtype: 'stop_hook_summary', isSidechain: false, preventedContinuation: false, parentUuid: m.uuid })
  }
  w.progress = () => PR.tick({ ledger: L, c: { project: 'MC', repoRead: rr, repoSession: rr, branch: 'maia/doc-one', stateDir: w.stateDir, evidenceVerified: true }, now: () => clock.t,
    readTranscript: () => ({ entries }), probe: PR.repoProbe, readApproval: (id) => approvals.get(id), digest: digestOf, subPriv: KP.privateKey, subFpr: FPR,
    receiptOut: (id, raw) => { const f = path.join(IS.exPaths(ex).receipts, id + '.json'); if (IS.publishExclusive(f, raw)) return 'published'; return fs.readFileSync(f, 'utf8') === raw ? 'exists-same' : 'exists-different' } })
  w.receive = () => I.receiveTick({ inbox, ledger: L, now: () => clock.t })
  w.next = () => NC.convertDone({ ledger: L, inbox, handoffRoot, area: 'test', project: 'MC', repoDir: rr, synthetic: true, stateDir: w.stateDir })
  w.head = () => git(rr, 'rev-parse', 'HEAD').stdout.trim()
  w.status = () => D.repoState(rr)
  w.task = (id) => L.snapshot().st.tasks.get(id)
  // 관리기 buildApproval 과 같은 선행 필드
  w.preFields = (ev, preId) => ({ predecessor_task_id: preId, predecessor_commit: ev.commit, predecessor_completed_at: ev.at, predecessor_end_uuid: w.task(preId).end_uuid })
  return w
}
// 한 작업을 끝까지: 판정(done) → 영수증 → 커밋 → 청구 → 접수 → 다음 신호
function cycle(w, t) {
  w.work(t); const pg = w.progress(); assert.deepStrictEqual(pg.results.find((x) => x.task_id === t.id).applied, ['delivered', 'started', 'done'], JSON.stringify(pg.results))
  const cm = w.committer.tick(); const cr = cm.results.find((x) => x.task_id === t.id); assert.strictEqual(cr.status, 'claimed-now', JSON.stringify(cm))
  const rv = w.receive(); assert.ok(rv.some((x) => x.status === 'received' || x.status === 'acked'), JSON.stringify(rv))
  const nx = w.next(); const wr = nx.written.find((x) => x.task_id === t.id); assert.ok(wr, JSON.stringify(nx))
  const ev = B.loadEvents(w.handoffRoot, 'test', 'MC').events.find((e) => e.event_id === wr.signal_id)
  return { ev, commit: cr.commit }
}

test('실제 2순환: 판정 → 영수증 → 결정적 커밋 → 청구 → 커밋 검증 → 신호 → 다음 승인 → 채널 선행 결합 통과', () => {
  const w = world(); const base0 = w.head()
  const t1 = w.fire(); const c1 = cycle(w, t1)
  // 커밋: 부모 = 기준, 산출 1개 추가, 작업 폴더 clean, HEAD = 그 커밋
  assert.strictEqual(w.head(), c1.commit); assert.deepStrictEqual(w.status(), [])
  const v = DC.verifyDocCommit(w.repo, c1.commit, { parent: base0, output_rel: t1.a.output_rel, file_sha: w.task(t1.id).receipt.file_sha }); assert.ok(v.ok, v.reason)
  assert.strictEqual(c1.ev.commit, c1.commit); assert.strictEqual(c1.ev.at, w.task(t1.id).receipt.completed_at)
  // 다음 작업: 관리기가 서명할 승인 필드 = 영수증 값. 채널은 독립 대조.
  const pre = w.preFields(c1.ev, t1.id)
  const pb = D.predecessorBound(w.entries, { ...pre, session_id: SID }, w.repo, w.ctx); assert.ok(pb.ok, JSON.stringify(pb)); assert.strictEqual(pb.commit, c1.commit)
  const t2 = w.fire(pre); assert.strictEqual(w.task(t2.id).baseline_head, c1.commit) // 2순환 기준 = 1순환 커밋
  const c2 = cycle(w, t2)
  assert.strictEqual(w.head(), c2.commit); assert.deepStrictEqual(w.status(), [])
  assert.ok(D.predecessorBound(w.entries, { ...w.preFields(c2.ev, t2.id), session_id: SID }, w.repo, w.ctx).ok)
  // 재실행 멱등: 커밋기·다음 신호 모두 추가 0
  const again = w.committer.tick(); assert.ok(again.results.every((x) => x.status === 'claimed'), JSON.stringify(again))
  assert.strictEqual(w.next().written.length, 0); assert.strictEqual(w.head(), c2.commit)
})

test('결정적 커밋: 같은 영수증 = 같은 커밋 ID, 다른 시각·내용 = 다른 ID, 기준에 이미 있는 경로는 거부', () => {
  const w = world(); const base = w.head(); const f = { task_id: 'T', baseline_head: base, output_rel: 'docs/a.md', completed_at: '2026-12-18T02:00:00Z', receipt_sha: H64('a') }
  const a = DC.makeCommit(w.repo, f, Buffer.from('x')); const b = DC.makeCommit(w.repo, f, Buffer.from('x'))
  assert.ok(a.commit); assert.strictEqual(a.commit, b.commit)
  assert.notStrictEqual(DC.makeCommit(w.repo, { ...f, completed_at: '2026-12-18T02:00:01Z' }, Buffer.from('x')).commit, a.commit)
  assert.notStrictEqual(DC.makeCommit(w.repo, f, Buffer.from('y')).commit, a.commit)
  assert.strictEqual(DC.makeCommit(w.repo, { ...f, output_rel: 'README.md' }, Buffer.from('x')).reason, 'output-in-baseline')
  assert.strictEqual(DC.makeCommit(w.repo, { ...f, output_rel: '../x.md' }, Buffer.from('x')).reason, 'field')
  assert.strictEqual(w.head(), base) // 참조는 바뀌지 않는다
})

test('커밋 검증: 부모 2개·다른 부모·파일 2개·수정·내용 다름 = 거부', () => {
  const w = world(); const base = w.head(); const rel = 'docs/a.md'
  const ok = DC.makeCommit(w.repo, { task_id: 'T', baseline_head: base, output_rel: rel, completed_at: '2026-12-18T02:00:00Z', receipt_sha: H64('a') }, Buffer.from('x')).commit
  const s = crypto.createHash('sha256').update('x').digest('hex')
  assert.ok(DC.verifyDocCommit(w.repo, ok, { parent: base, output_rel: rel, file_sha: s }).ok)
  assert.strictEqual(DC.verifyDocCommit(w.repo, ok, { parent: H64('b').slice(0, 40), output_rel: rel }).reason, 'parent-mismatch')
  assert.strictEqual(DC.verifyDocCommit(w.repo, ok, { output_rel: rel, file_sha: H64('9') }).reason, 'content-mismatch')
  assert.strictEqual(DC.verifyDocCommit(w.repo, ok, { output_rel: 'docs/b.md' }).reason, 'change-not-add-output')
  fs.mkdirSync(path.join(w.repo, 'docs')); fs.writeFileSync(path.join(w.repo, 'docs', 'a.md'), 'x'); fs.writeFileSync(path.join(w.repo, 'other'), 'o'); git(w.repo, 'add', '.'); git(w.repo, 'commit', '-qm', 'two')
  assert.strictEqual(DC.verifyDocCommit(w.repo, w.head(), { output_rel: rel }).reason, 'change-not-one')
  fs.writeFileSync(path.join(w.repo, 'docs', 'a.md'), 'y'); git(w.repo, 'commit', '-qam', 'mod')
  assert.strictEqual(DC.verifyDocCommit(w.repo, w.head(), { output_rel: rel }).reason, 'change-not-add-output')
  git(w.repo, 'checkout', '-q', '-b', 'side', base); fs.writeFileSync(path.join(w.repo, 'z'), 'z'); git(w.repo, 'add', '.'); git(w.repo, 'commit', '-qm', 'side')
  const side = w.head(); git(w.repo, 'checkout', '-q', 'maia/doc-one'); git(w.repo, 'merge', '-q', '--no-ff', '-m', 'merge', side)
  assert.strictEqual(DC.verifyDocCommit(w.repo, w.head(), { output_rel: 'z' }).reason, 'parents-not-one')
  assert.strictEqual(DC.verifyDocCommit(w.repo, H64('1').slice(0, 40), { output_rel: rel }).reason, 'commit-unknown')
})

test('커밋기 장애 복구: 참조 갱신 뒤·인덱스 맞춤 전 종료 → 재발견(새 커밋 0), 청구 전 종료 → 같은 커밋으로 청구', () => {
  const w = world(); const t = w.fire(); w.work(t); w.progress()
  const r = RC.verify(fs.readFileSync(path.join(IS.exPaths(w.ex).receipts, t.id + '.json'), 'utf8'), DV).r
  // 커밋기가 update-ref 까지만 한 상태를 재현: 결정적 커밋을 만들고 참조만 옮김(인덱스는 기준 그대로)
  const mk = DC.makeCommit(w.repo, { task_id: r.task_id, baseline_head: r.baseline_head, output_rel: r.output_rel, completed_at: r.completed_at, receipt_sha: RC.contentSha(r) }, fs.readFileSync(path.join(w.repo, r.output_rel)))
  assert.strictEqual(git(w.repo, 'update-ref', 'refs/heads/maia/doc-one', mk.commit, r.baseline_head).status, 0)
  assert.ok(w.status().length > 0) // D + ??
  const cm = w.committer.tick(); const x = cm.results.find((y) => y.task_id === t.id)
  assert.strictEqual(x.status, 'claimed-now'); assert.strictEqual(x.reused, true); assert.strictEqual(x.commit, mk.commit)
  assert.strictEqual(w.head(), mk.commit); assert.deepStrictEqual(w.status(), [])
  assert.strictEqual(git(w.repo, 'rev-list', '--count', 'HEAD').stdout.trim(), '2') // 커밋 정확히 1개 추가
})

test('커밋기 보류: HEAD 가 기준도 결정적 커밋도 아님·작업 폴더 이상·파일 변경 = 새 커밋 0', () => {
  { const w = world(); const t = w.fire(); w.work(t); w.progress()
    fs.writeFileSync(path.join(w.repo, 'README.md'), 'z\n'); git(w.repo, 'commit', '-qam', 'owner'); const h = w.head()
    const x = w.committer.tick().results.find((y) => y.task_id === t.id); assert.strictEqual(x.status, 'hold'); assert.strictEqual(x.reason, 'head-unexpected'); assert.strictEqual(w.head(), h) }
  { const w = world(); const t = w.fire(); w.work(t); w.progress(); fs.writeFileSync(path.join(w.repo, 'extra'), 'e')
    assert.strictEqual(w.committer.tick().results.find((y) => y.task_id === t.id).reason, 'worktree-unexpected') }
  { const w = world(); const t = w.fire(); w.work(t); w.progress(); fs.appendFileSync(path.join(w.repo, t.a.output_rel), 'x')
    assert.strictEqual(w.committer.tick().results.find((y) => y.task_id === t.id).reason, 'output-differs') }
  { const w = world(); const t = w.fire(); w.work(t); w.progress(); git(w.repo, 'checkout', '-q', '--detach')
    assert.strictEqual(w.committer.tick().results.find((y) => y.task_id === t.id).reason, 'head-not-branch') }
})

test('커밋기: 서명 안 된·다른 위임서 영수증 = 거부, 커밋기 동시 실행 = 하나만(busy)', () => {
  const w = world(); const t = w.fire(); w.work(t); w.progress()
  const f = path.join(IS.exPaths(w.ex).receipts, t.id + '.json'); const j = JSON.parse(fs.readFileSync(f, 'utf8'))
  const other = crypto.generateKeyPairSync('ed25519'); fs.writeFileSync(f, RC.toJson(RC.sign({ ...j, sig: undefined }, other.privateKey)))
  assert.strictEqual(w.committer.tick().results[0].reason, 'r-sig-invalid')
  fs.writeFileSync(f, RC.toJson(j))
  const LF = require('./lockfile.cjs'); const rel = LF.acquire(path.join(w.d, 'committer', 'committer.lock'))
  try { assert.strictEqual(w.committer.tick().busy, true) } finally { rel() }
  assert.strictEqual(w.committer.tick().results[0].status, 'claimed-now')
})

test('다음 신호 전 검증: 같은 부모·같은 경로·다른 내용 커밋, 다른 파일 섞인 커밋, 영수증 해시·완료 시각 불일치 청구 = 신호 0, 정상 청구는 막히지 않음', () => {
  const w = world(); const base = w.head(); const t = w.fire(); w.work(t); w.progress()
  const tk = w.task(t.id); const r = RC.fieldsFromTask('MC', tk); const csha = RC.contentSha(r)
  const forged = DC.makeCommit(w.repo, { task_id: t.id, baseline_head: base, output_rel: r.output_rel, completed_at: r.completed_at, receipt_sha: csha }, Buffer.from('위조 내용')).commit
  const claim = (hid, over) => { const s = I.createSender({ inbox: w.inbox, outbox: path.join(w.d, 'ob-' + hid), now: () => w.clock.t }); assert.ok(s.claim({ schema: I.SCHEMA, handoff_id: hid, task_id: t.id, commit: forged, session_id: SID, completed_at: r.completed_at, body_sha256: csha, ...(over || {}) }).ok); s.tick() }
  claim('A-FORGED')
  claim('B-BADSHA', { body_sha256: H64('7') })
  claim('C-BADTIME', { completed_at: '2026-12-18T09:09:09Z' })
  w.receive()
  const nx = w.next(); assert.strictEqual(nx.written.length, 0)
  const why = Object.fromEntries(nx.skipped.map((x) => [x.handoff_id, x.reason]))
  assert.strictEqual(why['A-FORGED'], 'commit:content-mismatch'); assert.strictEqual(why['B-BADSHA'], 'receipt-mismatch'); assert.strictEqual(why['C-BADTIME'], 'completed-at-mismatch')
  // 정상: 커밋기 청구 → 신호 1
  w.committer.tick(); w.receive(); const ok = w.next(); assert.strictEqual(ok.written.length, 1); assert.strictEqual(ok.written[0].task_id, t.id)
})

test('채널 선행 결합(doc-one 선행): 턴 끝·완료 줄·시각·Write·커밋 중 하나라도 다르면 거부', () => {
  const w = world(); const t1 = w.fire(); const c1 = cycle(w, t1); const pre = { ...w.preFields(c1.ev, t1.id), session_id: SID }
  assert.ok(D.predecessorBound(w.entries, pre, w.repo, w.ctx).ok)
  const bad = (over, want) => { const r = D.predecessorBound(w.entries, { ...pre, ...over }, w.repo, w.ctx); assert.ok(r.stop && r.stop.includes(want), JSON.stringify(r)) }
  bad({ predecessor_end_uuid: 'u-none' }, 'predecessor-not-complete')
  bad({ predecessor_completed_at: '2026-12-18T09:00:00Z' }, 'predecessor-binding-mismatch')
  bad({ predecessor_end_uuid: w.entries.find((e) => e.type === 'assistant').uuid }, 'predecessor-end-not-turn-end')
  const base = git(w.repo, 'rev-parse', 'HEAD^').stdout.trim()
  const forged = DC.makeCommit(w.repo, { task_id: t1.id, baseline_head: base, output_rel: t1.a.output_rel, completed_at: pre.predecessor_completed_at, receipt_sha: H64('3') }, Buffer.from('다른 내용')).commit
  bad({ predecessor_commit: forged }, 'predecessor-commit:content-mismatch')
  bad({ predecessor_commit: base }, 'predecessor-commit')
})

test('L2 r1: 상속 GIT_DIR·GIT_INDEX_FILE 무시 — -C 위임 폴더만, 최상위 아님 = 거부', () => {
  const w = world(); const other = path.join(w.d, 'other'); fs.mkdirSync(other); git(other, 'init', '-q')
  const save = { ...process.env }; const h0 = w.head()
  try {
    process.env.GIT_DIR = path.join(other, '.git'); process.env.GIT_INDEX_FILE = path.join(w.d, 'bogus-index'); process.env.GIT_CONFIG_COUNT = '1'; process.env.GIT_CONFIG_KEY_0 = 'i18n.commitEncoding'; process.env.GIT_CONFIG_VALUE_0 = 'ISO-8859-1'
    const p = PR.repoProbe(w.repo, 'maia/doc-one'); assert.ok(!p.err, JSON.stringify(p)); assert.strictEqual(p.head, h0)
    const f = { task_id: 'T', baseline_head: p.head, output_rel: 'docs/a.md', completed_at: '2026-12-18T02:00:00Z', receipt_sha: H64('a') }
    const a = DC.makeCommit(w.repo, f, Buffer.from('x')).commit
    for (const k of ['GIT_DIR', 'GIT_INDEX_FILE', 'GIT_CONFIG_COUNT', 'GIT_CONFIG_KEY_0', 'GIT_CONFIG_VALUE_0']) delete process.env[k]
    assert.strictEqual(DC.makeCommit(w.repo, f, Buffer.from('x')).commit, a) // 환경과 무관하게 같은 ID
  } finally { for (const k of Object.keys(process.env)) if (!(k in save)) delete process.env[k]; Object.assign(process.env, save) }
  fs.mkdirSync(path.join(w.repo, 'sub')); assert.strictEqual(PR.repoProbe(path.join(w.repo, 'sub'), 'maia/doc-one').err, 'repo-not-toplevel')
})
test('L2 r1: 재발견은 정확히 "D rel + ?? rel" 일 때만 인덱스를 맞춤 — 다른 staged 변경 보존', () => {
  const w = world(); const t = w.fire(); w.work(t); w.progress()
  const r = RC.verify(fs.readFileSync(path.join(IS.exPaths(w.ex).receipts, t.id + '.json'), 'utf8'), DV).r
  const mk = DC.makeCommit(w.repo, { task_id: r.task_id, baseline_head: r.baseline_head, output_rel: r.output_rel, completed_at: r.completed_at, receipt_sha: RC.contentSha(r) }, fs.readFileSync(path.join(w.repo, r.output_rel)))
  git(w.repo, 'update-ref', 'refs/heads/maia/doc-one', mk.commit, r.baseline_head)
  fs.writeFileSync(path.join(w.repo, 'README.md'), 'staged\n'); git(w.repo, 'add', 'README.md')
  const x = w.committer.tick().results.find((y) => y.task_id === t.id); assert.strictEqual(x.reason, 'worktree-unexpected')
  assert.ok(w.status().includes('M  README.md'), JSON.stringify(w.status())) // staged 변경이 지워지지 않음
})
test('L2 r1: 인덱스 맞춤 실패 = 청구 없이 보류, 위임서 저장소 ≠ 커밋 대상 = 손대지 않음', () => {
  { const w = world(); const t = w.fire(); w.work(t); w.progress()
    fs.writeFileSync(path.join(fs.realpathSync(path.join(w.repo, '.git')), 'index.lock'), '') // read-tree 실패 유도
    const x = w.committer.tick().results.find((y) => y.task_id === t.id); assert.strictEqual(x.reason, 'index-sync'); assert.ok(!fs.existsSync(path.join(w.outbox, CM.hidFor(t.id) + '.json')))
    fs.unlinkSync(path.join(w.repo, '.git', 'index.lock'))
    const y = w.committer.tick().results.find((z) => z.task_id === t.id); assert.strictEqual(y.status, 'claimed-now'); assert.strictEqual(y.reused, true); assert.deepStrictEqual(w.status(), []) }
  { const w = world(); const t = w.fire(); w.work(t); w.progress()
    const cm = CM.createCommitter({ repo: w.repo, repoReal: w.repo, branch: 'maia/doc-one', ex: w.ex, project: 'MC', loadDv: () => dvOf('/somewhere/else'), sender: w.sender, stateDir: path.join(w.d, 'c2') })
    assert.strictEqual(cm.tick().results[0].status, 'repo-not-delegated') }
})
test('L2 r1(변이 보강): 참조 CAS — 확인 뒤 브랜치가 옮겨지면 덮어쓰지 않음, HEAD 가 같은 내용의 비정규 커밋이면 보류', () => {
  { const w = world(); const t = w.fire(); w.work(t); w.progress(); const base = w.head()
    const side = DC.makeCommit(w.repo, { task_id: 'X', baseline_head: base, output_rel: 'docs/z.md', completed_at: '2026-12-18T02:00:00Z', receipt_sha: H64('5') }, Buffer.from('z')).commit
    let n = 0
    const cm = CM.createCommitter({ repo: w.repo, repoReal: w.repo, branch: 'maia/doc-one', ex: w.ex, project: 'MC', loadDv: () => w.ctx.dv, sender: w.sender, stateDir: path.join(w.d, 'c3'),
      probe: (r, b) => { const p = PR.repoProbe(r, b); if (++n === 1) git(w.repo, 'update-ref', 'refs/heads/maia/doc-one', side, base); return p } })
    const x = cm.tick().results.find((y) => y.task_id === t.id); assert.strictEqual(x.reason, 'ref-race'); assert.strictEqual(git(w.repo, 'rev-parse', 'refs/heads/maia/doc-one').stdout.trim(), side) }
  { const w = world(); const t = w.fire(); w.work(t); w.progress()
    const r = RC.verify(fs.readFileSync(path.join(IS.exPaths(w.ex).receipts, t.id + '.json'), 'utf8'), DV).r
    const alt = DC.makeCommit(w.repo, { task_id: r.task_id, baseline_head: r.baseline_head, output_rel: r.output_rel, completed_at: r.completed_at, receipt_sha: H64('6') }, fs.readFileSync(path.join(w.repo, r.output_rel))).commit
    git(w.repo, 'update-ref', 'refs/heads/maia/doc-one', alt, r.baseline_head); git(w.repo, 'read-tree', 'HEAD')
    assert.strictEqual(w.committer.tick().results.find((y) => y.task_id === t.id).reason, 'head-not-canonical') }
})
test('L2 r1: 채널 선행 결합 — 영수증 기준 부모 대조, 영수증 없음·위조 = 거부', () => {
  const w = world(); const t1 = w.fire(); const c1 = cycle(w, t1); const pre = { ...w.preFields(c1.ev, t1.id), session_id: SID }
  // 다른 부모 위의 같은 경로·같은 내용 커밋
  const out = fs.readFileSync(path.join(w.repo, t1.a.output_rel))
  const parentAlt = (() => { git(w.repo, 'checkout', '-q', '-b', 'alt', git(w.repo, 'rev-parse', 'HEAD~1').stdout.trim()); fs.writeFileSync(path.join(w.repo, 'y'), 'y'); git(w.repo, 'add', 'y'); git(w.repo, 'commit', '-qm', 'y'); const b = w.head()
    const c = DC.makeCommit(w.repo, { task_id: t1.id, baseline_head: b, output_rel: t1.a.output_rel, completed_at: pre.predecessor_completed_at, receipt_sha: H64('1') }, out).commit; git(w.repo, 'checkout', '-q', 'maia/doc-one'); return c })()
  const r1 = D.predecessorBound(w.entries, { ...pre, predecessor_commit: parentAlt }, w.repo, w.ctx); assert.ok(r1.stop && r1.stop.includes('parent-mismatch'), JSON.stringify(r1))
  assert.ok(D.predecessorBound(w.entries, pre, w.repo, {}).stop.includes('predecessor-receipt-unavailable'))
  const RD = IS.exPaths(w.ex).receipts; for (const f of [path.join(RD, t1.id + '.json'), path.join(RD, 'done', t1.id + '.json')]) { try { fs.unlinkSync(f) } catch (e) { /* 없음 */ } }
  assert.ok(D.predecessorBound(w.entries, pre, w.repo, w.ctx).stop.includes('predecessor-receipt-missing'))
})

test('변이 보강: 저장소 설정 i18n.commitEncoding 이 달라도 같은 커밋 ID', () => {
  const w = world(); const f = { task_id: 'T', baseline_head: w.head(), output_rel: 'docs/a.md', completed_at: '2026-12-18T02:00:00Z', receipt_sha: H64('a') }
  const a = DC.makeCommit(w.repo, f, Buffer.from('x')).commit
  git(w.repo, 'config', 'i18n.commitEncoding', 'ISO-8859-1')
  assert.strictEqual(DC.makeCommit(w.repo, f, Buffer.from('x')).commit, a)
})
test('변이 보강: 선행 Write 내용 ≠ 영수증 파일 해시 = 거부', () => {
  const w = world(); const t1 = w.fire(); const c1 = cycle(w, t1); const pre = { ...w.preFields(c1.ev, t1.id), session_id: SID }
  const wr = w.entries.find((e) => e.type === 'assistant' && e.message.content.some((x) => x.type === 'tool_use' && x.name === 'Write')).message.content.find((x) => x.name === 'Write')
  wr.input.content += '변조'
  assert.ok(D.predecessorBound(w.entries, pre, w.repo, w.ctx).stop.includes('predecessor-write-mismatch'))
})
