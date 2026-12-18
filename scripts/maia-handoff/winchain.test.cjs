'use strict'
// MAIA-A4 Windows 이전 설계 v0.3 시험 — 관리기 쪽이 위임 폴더에서 git 을 실행하지 않는 배치(미러 + 번들 + ref 파일 읽기 + 분리 ack).
//   실제 git 위임 폴더 + 관리기 소유 bare 미러 + 실제 원장 + 판정기 + 커밋기(번들) + 인계함(분리) + 다음 신호(미러에서 검증).
//   git 감시(gitguard)는 전역을 바꾸므로 자식 프로세스에서 시험한다(M5 축소판: 위임 폴더 core.fsmonitor 가 관리기 한 주기에서 실행 0회).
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
const DC = require('./doccommit.cjs')
const CM = require('./committer.cjs')
const I = require('./inbox.cjs')
const NC = require('./nextcycle.cjs')
const B = require('./handoff-bus.cjs')
const IS = require('./issuer.cjs')
const MI = require('./mirror.cjs')

const iso = (ms) => new Date(ms).toISOString()
const rid = (p) => p + crypto.randomBytes(6).toString('hex')
const git = (repo, ...a) => spawnSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { encoding: 'utf8' })
const SID = 'SESS-WIN-1'
const BR = 'maia/doc-one'
const KP = crypto.generateKeyPairSync('ed25519')
const FPR = crypto.createHash('sha256').update(KP.publicKey.export({ type: 'spki', format: 'der' })).digest('hex')
const digestOf = (a) => crypto.createHash('sha256').update(JSON.stringify(a)).digest('hex')
let seq = 0

function world(root) {
  const d = root || fs.mkdtempSync(path.join(os.tmpdir(), 'winchain-'))
  const repo = path.join(d, 'repo'); fs.mkdirSync(repo)
  git(repo, 'init', '-q'); git(repo, 'symbolic-ref', 'HEAD', 'refs/heads/' + BR)
  fs.writeFileSync(path.join(repo, 'README.md'), 'x\n'); git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'init')
  const rr = fs.realpathSync(repo); const dv = { ok: true, d: { delegation_id: 'D-1', project: 'MC', repo: rr }, subKey: KP.publicKey }
  // 관리기 미러: 시험 준비만 시험 코드가 채운다(운영 = 대표님 --refresh, https)
  const mirror = path.join(d, 'issuer', 'mirror.git'); assert.ok(MI.init(mirror).ok)
  assert.strictEqual(spawnSync('git', ['-C', mirror, 'fetch', '-q', rr, BR + ':refs/heads/' + BR]).status, 0)
  const clock = { t: Date.parse('2026-12-19T02:00:00.000Z') }
  const L = LG.openLedger(path.join(d, 'issuer', 'ledger'), { now: () => clock.t, alive: () => false })
  const ex = path.join(d, IS.EX_NAME); const inbox = path.join(ex, 'claims'); const ackDir = path.join(ex, 'claims-ack'); const outbox = path.join(d, 'outbox'); const handoffRoot = path.join(d, 'issuer', 'handoff')
  fs.mkdirSync(inbox, { recursive: true }); fs.mkdirSync(ackDir, { recursive: true })
  const stateDir = path.join(d, 'issuer', 'state')
  const entries = []
  const add = (e) => { const x = { sessionId: SID, cwd: rr, timestamp: iso(clock.t), uuid: rid('u'), ...e }; entries.push(x); clock.t += 1000; return x }
  const approvals = new Map()
  const probe = PR.mirrorProbe(() => MI.tip(mirror, BR))
  const w = { d, repo: rr, mirror, clock, L, ex, inbox, ackDir, outbox, handoffRoot, entries, add, approvals, stateDir, probe }
  w.sender = I.createSender({ inbox, outbox, ackDir, now: () => clock.t })
  w.committer = CM.createCommitter({ repo: rr, repoReal: rr, branch: BR, ex, project: 'MC', loadDv: () => dv, sender: w.sender, stateDir: path.join(d, 'committer'), bundle: true, allowDirty: true })
  w.fire = (pre) => {
    seq++; const id = 'MC-DOC-20261219T0200' + String(seq).padStart(2, '0') + '-' + crypto.randomBytes(3).toString('hex')
    const nonce = crypto.randomBytes(16).toString('hex')
    const a = { request_id: id, nonce, output_rel: D.outputRelFor(id), l2_policy: 'none', session_id: SID, ...(pre || {}) }
    approvals.set(id, a); const asha = digestOf(a)
    assert.ok(L.reserve({ task_id: id, delegation_id: 'D-1', sub_key_fpr: FPR, signal_id: 'SIG-' + id, return_comment_id: 'RC-' + seq, subject_kind: 'mc-doc-one-v1', subject_id: '20261219-' + seq, max_tasks: 20, max_tasks_per_day: 9 }).ok)
    assert.ok(L.issue(id, asha, iso(clock.t + 3600e3)).ok)
    const b = PR.baselineOf(rr, BR, probe); assert.ok(b.head, JSON.stringify(b))
    const f = L.fire(id, 'SIG-' + id, { approval_sha: asha, session_id: SID, req_nonce: 'e'.repeat(32), permit_id: 'P-' + seq, not_after: iso(clock.t + 120e3), baseline_head: b.head }); assert.ok(f.ok, f.reason)
    return { id, a }
  }
  w.work = (t, o) => {
    o = o || {}; const out = path.join(rr, t.a.output_rel)
    add({ type: 'user', isMeta: true, origin: { kind: 'channel', server: C.SERVER }, message: { role: 'user', content: `<channel source="${C.SERVER}" request="${t.id}">\n${D.handoffMarker(t.id, t.a.nonce)}\n</channel>` } })
    const tool = (name, input) => { const tid = rid('toolu_'); add({ type: 'assistant', message: { id: rid('msg_'), stop_reason: 'tool_use', content: [{ type: 'tool_use', id: tid, name, input }] } }); add({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: tid, content: 'ok' }] } }) }
    tool('Read', { file_path: path.join(rr, 'README.md') })
    const body = `# ${t.id}\n\n현황\n\n${D.docEndLine(t.id, t.a.nonce)}\n`
    fs.mkdirSync(path.dirname(out), { recursive: true }); fs.writeFileSync(out, body)
    tool('Write', { file_path: out, content: body })
    const m = add({ type: 'assistant', message: { id: rid('msg_'), stop_reason: 'end_turn', content: [{ type: 'text', text: `작성 완료\n${D.doneLine(t.id, t.a.nonce)}` }] } })
    return add({ type: 'system', subtype: 'stop_hook_summary', isSidechain: false, preventedContinuation: false, parentUuid: m.uuid })
  }
  w.progress = () => PR.tick({ ledger: L, c: { project: 'MC', repoRead: rr, repoSession: rr, branch: BR, stateDir, evidenceVerified: true }, now: () => clock.t,
    readTranscript: () => ({ entries }), probe, readApproval: (id) => approvals.get(id), digest: digestOf, subPriv: KP.privateKey, subFpr: FPR,
    receiptOut: (id, raw) => { const f = path.join(IS.exPaths(ex).receipts, id + '.json'); if (IS.publishExclusive(f, raw)) return 'published'; return fs.readFileSync(f, 'utf8') === raw ? 'exists-same' : 'exists-different' } })
  w.accept = MI.acceptFor({ ledger: L, project: 'MC', mirror, branch: BR, inbox, stateDir })
  w.receive = () => I.receiveTick({ inbox, ackDir, accept: w.accept, ledger: L, now: () => clock.t })
  w.next = () => NC.convertDone({ ledger: L, inbox, handoffRoot, area: 'test', project: 'MC', repoDir: mirror, synthetic: true, stateDir })
  w.head = () => git(rr, 'rev-parse', 'HEAD').stdout.trim()
  w.mtip = () => MI.tip(mirror, BR).head
  w.task = (id) => L.snapshot().st.tasks.get(id)
  return w
}
function cycle(w, t) {
  w.work(t); const pg = w.progress(); assert.deepStrictEqual(pg.results.find((x) => x.task_id === t.id).applied, ['delivered', 'started', 'done'], JSON.stringify(pg.results))
  const cm = w.committer.tick(); const cr = cm.results.find((x) => x.task_id === t.id); assert.strictEqual(cr.status, 'claimed-now', JSON.stringify(cm))
  assert.ok(fs.existsSync(path.join(w.inbox, CM.hidFor(t.id) + '.bundle')))
  w.sender.tick()
  const rv = w.receive(); assert.ok(rv.some((x) => x.status === 'acked'), JSON.stringify(rv))
  assert.strictEqual(w.mtip(), cr.commit) // 접수 = 미러가 이미 그 커밋으로 전진
  const nx = w.next(); const wr = nx.written.find((x) => x.task_id === t.id); assert.ok(wr, JSON.stringify(nx))
  return { ev: B.loadEvents(w.handoffRoot, 'test', 'MC').events.find((e) => e.event_id === wr.signal_id), commit: cr.commit }
}

test('Windows 배치 2순환: 미러 기준 발사 → 판정 → 커밋 → 번들 → 수입·CAS 전진 → 접수(분리 ack) → 미러에서 커밋 검증 → 신호', () => {
  const w = world(); const base0 = w.mtip()
  const t1 = w.fire(); const c1 = cycle(w, t1)
  assert.strictEqual(w.head(), c1.commit)
  assert.ok(DC.verifyDocCommit(w.mirror, c1.commit, { parent: base0, output_rel: t1.a.output_rel, file_sha: w.task(t1.id).receipt.file_sha }).ok)
  assert.ok(fs.existsSync(path.join(w.ackDir, CM.hidFor(t1.id) + '.ack'))); assert.ok(!fs.existsSync(path.join(w.inbox, CM.hidFor(t1.id) + '.ack')))
  const t2 = w.fire({ predecessor_task_id: t1.id, predecessor_commit: c1.ev.commit }); assert.strictEqual(w.task(t2.id).baseline_head, c1.commit)
  const c2 = cycle(w, t2); assert.strictEqual(w.mtip(), c2.commit)
  // 멱등: 다시 돌려도 추가 0, 미러 그대로
  w.sender.tick(); w.receive(); assert.strictEqual(w.next().written.length, 0); assert.strictEqual(w.mtip(), c2.commit)
})

test('발사 보류: 위임 폴더가 미러 기준과 다르면(번들 미수입) 기준 없음, 수입 뒤 해소', () => {
  const w = world(); const t1 = w.fire(); w.work(t1); w.progress(); w.committer.tick()
  assert.notStrictEqual(w.head(), w.mtip())
  assert.strictEqual(PR.baselineOf(w.repo, BR, w.probe).reason, 'repo-not-at-baseline')
  w.sender.tick(); w.receive(); assert.strictEqual(PR.baselineOf(w.repo, BR, w.probe).head, w.head())
})

test('작업 트리가 더러워도 커밋·완료 진행(경고만), 커밋 내용은 산출 1개뿐', () => {
  const w = world(); const t1 = w.fire(); w.work(t1)
  fs.writeFileSync(path.join(w.repo, 'README.md'), 'changed by someone\n'); fs.writeFileSync(path.join(w.repo, 'stray.txt'), 's')
  const pg = w.progress(); assert.deepStrictEqual(pg.results.find((x) => x.task_id === t1.id).applied, ['delivered', 'started', 'done'])
  const cr = w.committer.tick().results.find((x) => x.task_id === t1.id); assert.strictEqual(cr.status, 'claimed-now'); assert.strictEqual(cr.warn, 'worktree-dirty')
  assert.ok(DC.verifyDocCommit(w.repo, cr.commit, { output_rel: t1.a.output_rel }).ok)
  w.sender.tick(); assert.ok(w.receive().some((x) => x.status === 'acked'))
})

test('위조·불일치 번들: 번들 없음·다른 커밋 = 접수 보류(ack 없음), 미러 불변, 실패 시도는 버려지고 정상 번들이 오면 자동 접수', () => {
  const w = world(); const t1 = w.fire(); w.work(t1); w.progress()
  const cm = w.committer.tick().results.find((x) => x.task_id === t1.id); const hid = CM.hidFor(t1.id); const bf = path.join(w.inbox, hid + '.bundle')
  const good = fs.readFileSync(bf); const base = w.mtip()
  // 1) 번들 없음
  fs.unlinkSync(bf); w.sender.tick(); let r = w.receive(); assert.strictEqual(r.find((x) => x.id === hid).reason, 'bundle-missing'); assert.strictEqual(w.mtip(), base)
  // 2) 다른 커밋을 가리키는 번들(같은 ref 이름) — 위조 커밋: 파일 2개
  const evil = path.join(w.d, 'evil'); git(w.repo, 'worktree', 'add', '-q', '--detach', evil, base)
  fs.mkdirSync(path.join(evil, 'docs'), { recursive: true }); fs.writeFileSync(path.join(evil, 'x.md'), 'x'); fs.writeFileSync(path.join(evil, 'y.md'), 'y'); git(evil, 'add', '.'); git(evil, 'commit', '-qm', 'evil')
  const evc = git(evil, 'rev-parse', 'HEAD').stdout.trim(); git(w.repo, 'update-ref', 'refs/maia/claim/' + hid + '-x', evc)
  const eb = path.join(w.d, 'e.bundle'); git(w.repo, 'bundle', 'create', '-q', eb, base + '..refs/maia/claim/' + hid + '-x')
  fs.copyFileSync(eb, bf); r = w.receive(); assert.strictEqual(r.find((x) => x.id === hid).reason, 'bundle-heads'); assert.strictEqual(w.mtip(), base)
  assert.ok(!fs.existsSync(path.join(w.ackDir, hid + '.ack')))
  // 실패한 시도는 사본·격리 ref 를 남기지 않는다
  assert.ok(!fs.existsSync(path.join(w.stateDir, 'bundles', hid + '.bundle'))); assert.notStrictEqual(spawnSync('git', ['-C', w.mirror, 'rev-parse', '-q', '--verify', 'refs/maia/quarantine/' + hid]).status, 0)
  // 3) 원본을 정상 번들로 바꾸면 다음 주기에 새 사본으로 검증·수입(사람 조치 불필요)
  fs.writeFileSync(bf, good); r = w.receive(); assert.strictEqual(r.find((x) => x.id === hid).status, 'acked'); assert.strictEqual(w.mtip(), cm.commit)
})

test('importClaim 단위: 영수증 부모·내용 불일치, 미러 기준이 다른 값으로 바뀜, 이미 전진 = 적용됨', () => {
  const w = world(); const t1 = w.fire(); w.work(t1); w.progress()
  const cm = w.committer.tick().results.find((x) => x.task_id === t1.id); const hid = CM.hidFor(t1.id); const rc = w.task(t1.id).receipt
  const o = (x) => ({ mirror: w.mirror, branch: BR, bundleFile: path.join(w.inbox, hid + '.bundle'), copyDir: path.join(w.d, 'cp-' + crypto.randomBytes(3).toString('hex')), hid, commit: cm.commit, receipt: rc, ...x })
  assert.strictEqual(MI.importClaim(o({ receipt: { ...rc, file_sha: 'f'.repeat(64) } })).hold, 'commit:content-mismatch')
  assert.strictEqual(MI.importClaim(o({ receipt: { ...rc, baseline_head: 'a'.repeat(40) } })).hold, 'commit:parent-mismatch')
  // 미러 기준이 다른 커밋으로 옮겨져 있으면 CAS 거부
  const base = w.mtip(); spawnSync('git', ['-C', w.mirror, 'update-ref', 'refs/heads/' + BR, cm.commit]); spawnSync('git', ['-C', w.mirror, 'update-ref', 'refs/heads/' + BR, base])
  const other = DC.makeCommit(w.mirror, { task_id: 'Z', baseline_head: base, output_rel: 'docs/zz.md', completed_at: '2026-12-19T00:00:00Z', receipt_sha: 'a'.repeat(64) }, Buffer.from('z')).commit
  spawnSync('git', ['-C', w.mirror, 'update-ref', 'refs/heads/' + BR, other])
  assert.strictEqual(MI.importClaim(o()).hold, 'baseline-moved'); assert.strictEqual(w.mtip(), other)
  spawnSync('git', ['-C', w.mirror, 'update-ref', 'refs/heads/' + BR, base])
  assert.deepStrictEqual(MI.importClaim(o()), { ok: true, advanced: true }); assert.deepStrictEqual(MI.importClaim(o()), { ok: true, already: true })
  assert.strictEqual(MI.importClaim(o({ hid: 'bad/../x' })).hold, 'field')
})

test('refresh: https 가 아닌 원천(로컬 경로·위임 폴더) 거부', () => {
  const w = world()
  for (const url of [w.repo, 'file://' + w.repo, 'http://example.invalid/x', 'ssh://h/x', 'https://h/x y']) assert.strictEqual(MI.refresh(w.mirror, { url, ref: 'main', branch: BR }).reason, 'url-not-https', url)
})

test('ref 파일 읽기(refProbe): git 실행 없이 HEAD·브랜치·packed-refs, .git 이 파일(worktree 링크)·심링크·분리 HEAD 처리', () => {
  const w = world(); const p = PR.refProbe(w.repo, BR); assert.strictEqual(p.head, w.head()); assert.ok(p.attached && p.noStatus)
  git(w.repo, 'pack-refs', '--all'); assert.ok(!fs.existsSync(path.join(w.repo, '.git', 'refs', 'heads', 'maia', 'doc-one')))
  assert.strictEqual(PR.refProbe(w.repo, BR).tip, w.head())
  git(w.repo, 'checkout', '-q', '--detach'); const dp = PR.refProbe(w.repo, BR); assert.strictEqual(dp.attached, false); assert.strictEqual(PR.baselineOf(w.repo, BR, () => dp).reason, 'head-not-branch')
  git(w.repo, 'checkout', '-q', BR)
  const wt = path.join(w.d, 'wt2'); git(w.repo, 'worktree', 'add', '-q', '-b', 'other', wt); assert.strictEqual(PR.refProbe(wt, 'other').err, 'repo-not-clone')
  const secret = path.join(w.d, 'secret.txt'); fs.writeFileSync(secret, 'TOPSECRET-VALUE'); const hf = path.join(w.repo, '.git', 'HEAD'); const keep = fs.readFileSync(hf)
  fs.unlinkSync(hf); fs.symlinkSync(secret, hf); const sp = PR.refProbe(w.repo, BR); assert.strictEqual(sp.err, 'repo-unreadable'); assert.ok(!JSON.stringify(sp).includes('TOPSECRET'))
  fs.unlinkSync(hf); fs.writeFileSync(hf, keep)
  assert.strictEqual(PR.refProbe(w.repo, '../x').err, 'branch')
})

test('번들 사본: 심링크 원본은 거부하고 내용을 싣지 않음', () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'cpb-')); const secret = path.join(d, 's'); fs.writeFileSync(secret, 'TOPSECRET'); const l = path.join(d, 'l.bundle'); fs.symlinkSync(secret, l)
  const r = MI.copyBundle(l, path.join(d, 'out', 'x.bundle')); assert.strictEqual(r.reason, 'bundle-unsafe'); assert.ok(!fs.existsSync(path.join(d, 'out', 'x.bundle')))
})

// ---- git 감시: 자식 프로세스(감시 설치 → 모듈 적재) ----
const CHILD = `
const g = require(process.env.HD + '/gitguard.cjs'); g.install([process.env.MIRROR])
const DC = require(process.env.HD + '/doccommit.cjs'); const PR = require(process.env.HD + '/progress.cjs'); const MI = require(process.env.HD + '/mirror.cjs'); const B = require(process.env.HD + '/handoff-bus.cjs')
const out = {}
try { DC.git(process.env.REPO, ['status']); out.repoGit = 'ran' } catch (e) { out.repoGit = e.code }
try { out.mirrorTip = MI.tip(process.env.MIRROR, 'maia/doc-one').head } catch (e) { out.mirrorTip = e.code }
const p = PR.mirrorProbe(() => MI.tip(process.env.MIRROR, 'maia/doc-one'))(process.env.REPO, 'maia/doc-one'); out.probe = p.err || 'ok'
try { out.verifyRepo = B.promoteCompletion({ evidence: ['x'], commit: 'a'.repeat(40) }, process.env.REPO) } catch (e) { out.verifyRepo = e.code }
try { require('child_process').execSync('git -C ' + JSON.stringify(process.env.MIRROR) + ' status'); out.shell = 'ran' } catch (e) { out.shell = e.code }
try { require('child_process').spawnSync('sh', ['-c', 'true'], { shell: false }); out.other = 'ok' } catch (e) { out.other = e.code }
out.stats = g.stats()
console.log(JSON.stringify(out))
`
test('git 감시(M5 축소판): 위임 폴더 git 호출·셸 git = 거부, 위임 폴더 core.fsmonitor 실행 0회, 미러·다른 프로그램은 통과', () => {
  const w = world(); const mark = path.join(w.d, 'FSMONITOR-RAN')
  const hook = path.join(w.d, 'fsm.sh'); fs.writeFileSync(hook, '#!/bin/sh\ntouch ' + JSON.stringify(mark) + '\n'); fs.chmodSync(hook, 0o755)
  git(w.repo, 'config', 'core.fsmonitor', hook); git(w.repo, 'status') // 대조군: 감시 없는 git 은 실행한다
  assert.ok(fs.existsSync(mark), '대조군에서 fsmonitor 가 실행돼야 시험이 의미 있음'); fs.unlinkSync(mark)
  const r = spawnSync(process.execPath, ['-e', CHILD], { env: { ...process.env, HD: __dirname, MIRROR: w.mirror, REPO: w.repo }, encoding: 'utf8' })
  const out = JSON.parse(r.stdout.trim().split('\n').pop())
  assert.strictEqual(out.repoGit, 'EGITGUARD'); assert.strictEqual(out.verifyRepo, 'EGITGUARD'); assert.strictEqual(out.shell, 'EGITGUARD')
  assert.ok(/^[0-9a-f]{40}$/.test(out.mirrorTip)); assert.strictEqual(out.probe, 'ok'); assert.strictEqual(out.other, 'ok')
  assert.ok(out.stats.denied >= 3)
  assert.ok(!fs.existsSync(mark), '감시 아래에서는 위임 폴더 fsmonitor 가 실행되면 안 된다')
})

test('doccommit.git: 저장소 core.fsmonitor 를 실행하지 않는다(미러·위임 폴더 공통 방어)', () => {
  const w = world(); const mark = path.join(w.d, 'FSM2'); const hook = path.join(w.d, 'fsm2.sh')
  fs.writeFileSync(hook, '#!/bin/sh\ntouch ' + JSON.stringify(mark) + '\n'); fs.chmodSync(hook, 0o755)
  git(w.repo, 'config', 'core.fsmonitor', hook); git(w.repo, 'status'); assert.ok(fs.existsSync(mark)); fs.unlinkSync(mark) // 대조군
  assert.strictEqual(DC.git(w.repo, ['status', '--porcelain']).status, 0); assert.ok(!fs.existsSync(mark))
})

test('관리기 진입점: 배포 폴더 밖 모듈이 적재돼 있으면 시작 거부(경로는 싣지 않음), 안쪽만이면 통과', () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-')); const outside = path.join(d, 'evil.cjs'); fs.writeFileSync(outside, 'module.exports = 1')
  const code = (extra) => `const M = require(${JSON.stringify(path.join(__dirname, 'manager-main.cjs'))}); M.closure(); ${extra}; try { M.checkModules(); console.log('ok') } catch (e) { console.log(e.code + ' ' + e.message) }`
  const run = (extra) => spawnSync(process.execPath, ['-e', code(extra)], { encoding: 'utf8' }).stdout.trim()
  assert.strictEqual(run(''), 'ok')
  const r = run(`require(${JSON.stringify(outside)})`); assert.ok(r.startsWith('EMODPATH module-outside-app:1'), r); assert.ok(!r.includes('evil'))
})

test('현재 기준을 그대로 청구(커밋 = 미러 끝): 영수증과 대조해 보류, ack 없음', () => {
  const w = world(); const t1 = w.fire(); w.work(t1); w.progress(); w.committer.tick()
  const hid = CM.hidFor(t1.id); const cf = path.join(w.inbox, hid + '.json'); const cl = I.decodeClaim(fs.readFileSync(cf, 'utf8'), hid).claim
  const { sha256, ...fields } = cl; fs.unlinkSync(cf) // 정상 형식·정상 해시의 청구를 commit 만 현재 기준으로 바꿔 다시 만든다
  const s2 = I.createSender({ inbox: w.inbox, outbox: path.join(w.d, 'outbox2'), ackDir: w.ackDir, now: () => w.clock.t }); assert.ok(s2.claim({ ...fields, commit: w.mtip() }).ok); s2.tick()
  const r = w.receive().find((x) => x.id === hid); assert.strictEqual(r.status, 'hold'); assert.ok(/^commit:/.test(r.reason), JSON.stringify(r))
  assert.ok(!fs.existsSync(path.join(w.ackDir, hid + '.ack')))
})

test('AI 영역 파일 읽기: 크기 상한을 넘는 청구·심링크 청구는 읽지 않고 사유 코드만', () => {
  const w = world(); const big = path.join(w.inbox, 'RC-BIG.json'); fs.writeFileSync(big, 'x'.repeat(I.LIMITS.MAX_BYTES + 1))
  const secret = path.join(w.d, 'secret.json'); fs.writeFileSync(secret, '{"TOPSECRET":1}'); fs.symlinkSync(secret, path.join(w.inbox, 'RC-LNK.json'))
  const r = w.receive(); const str = JSON.stringify(r)
  assert.strictEqual(r.find((x) => x.id === 'RC-BIG').status, 'too-large'); assert.ok(['unreadable', 'not-file'].includes(r.find((x) => x.id === 'RC-LNK').status), str)
  assert.ok(!str.includes('TOPSECRET'))
  const nx = w.next(); assert.ok(!JSON.stringify(nx).includes('TOPSECRET'))
})

const CHILD2 = `
const g = require(process.env.HD + '/gitguard.cjs'); g.install([process.env.MIRROR])
const B = require(process.env.HD + '/handoff-bus.cjs'); const cp = require('child_process'); const out = {}
const t = (k, f) => { try { out[k] = f() } catch (e) { out[k] = e.code || e.message } }
t('gitDirEnv', () => cp.spawnSync('git', ['-C', process.env.MIRROR, 'status'], { env: { ...process.env, GIT_DIR: process.env.REPO + '/.git' } }).status)
t('gitCfgEnv', () => cp.spawnSync('git', ['-C', process.env.MIRROR, 'status'], { env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: process.env.REPO + '/.git/config' } }).status)
t('shellTrue', () => cp.spawnSync('echo hi', { shell: true }).status)
t('secondC', () => cp.spawnSync('git', ['-C', process.env.MIRROR, '-C', process.env.REPO, 'status']).status)
t('gitDirArg', () => cp.spawnSync('git', ['-C', process.env.MIRROR, '--git-dir=' + process.env.REPO + '/.git', 'status']).status)
t('workTreeArg', () => cp.spawnSync('git', ['-C', process.env.MIRROR, '--work-tree', process.env.REPO, 'status']).status)
t('mirrorOk', () => cp.spawnSync('git', ['-C', process.env.MIRROR, 'rev-parse', '--git-dir']).status)
t('attachedC', () => cp.spawnSync('git', ['-C', process.env.MIRROR, '-C' + process.env.REPO, 'status']).status)
t('attachedc', () => cp.spawnSync('git', ['-C', process.env.MIRROR, '-ccore.worktree=' + process.env.REPO, 'status']).status)
t('cWorktree', () => cp.spawnSync('git', ['-C', process.env.MIRROR, '-c', 'core.worktree=' + process.env.REPO, 'status']).status)
t('cFsmonitor', () => cp.spawnSync('git', ['-C', process.env.MIRROR, '-c', 'core.fsmonitor=/bin/true', 'status']).status)
t('bare', () => cp.spawnSync('git', ['-C', process.env.MIRROR, '--bare', 'status']).status)
t('cOk', () => cp.spawnSync('git', ['-C', process.env.MIRROR, '-c', 'core.fsmonitor=false', 'rev-parse', '--git-dir']).status)
t('execObf', () => cp.execSync('g"i"t --version'))
t('execPlain', () => cp.execSync('echo hi'))
process.env.GIT_DIR = process.env.REPO + '/.git'
t('inheritGitDir', () => cp.spawnSync('git', ['-C', process.env.MIRROR, 'status']).status)
t('busStrips', () => B.promoteCompletion({ evidence: ['x'], commit: process.env.REPO_ONLY }, process.env.MIRROR).reason || 'promoted')
console.log(JSON.stringify(out))
`
test('git 감시: 실효 환경의 GIT_* (명시·상속)·셸 실행(난독 포함) 전면 거부, handoff-bus 는 상속 GIT_DIR 을 버린다', () => {
  const w = world(); fs.writeFileSync(path.join(w.repo, 'only.txt'), 'o'); git(w.repo, 'add', '.'); git(w.repo, 'commit', '-qm', 'repo only'); const only = w.head()
  const base = {}; for (const [k, v] of Object.entries(process.env)) if (!/^GIT_/i.test(k)) base[k] = v // 진입점(prepareEnv)과 같은 시작 환경 — 상속 GIT_* 없음
  const r = spawnSync(process.execPath, ['-e', CHILD2], { env: { ...base, HD: __dirname, MIRROR: w.mirror, REPO: w.repo, REPO_ONLY: only }, encoding: 'utf8' })
  const out = JSON.parse(r.stdout.trim().split('\n').pop())
  for (const k of ['gitDirEnv', 'gitCfgEnv', 'shellTrue', 'execObf', 'execPlain', 'inheritGitDir', 'secondC', 'gitDirArg', 'workTreeArg', 'attachedC', 'attachedc', 'cWorktree', 'cFsmonitor', 'bare']) assert.strictEqual(out[k], 'EGITGUARD', k + ' ' + JSON.stringify(out))
  assert.strictEqual(out.mirrorOk, 0); assert.strictEqual(out.cOk, 0) // 미러에 대한 정상 호출·허용 설정은 통과(과잉 차단 아님)
  assert.strictEqual(out.busStrips, 'commit-not-in-repo') // 상속 GIT_DIR 로 위임 폴더 커밋을 "미러에 있음"으로 속일 수 없다
})

test('배포 목록: 저장소의 install/app-manifest.json 이 지금 코드의 적재 범위·해시와 같다(바꾸면 다시 만들 것)', () => {
  const want = require('./install/a4-app-manifest.cjs').manifest()
  const have = JSON.parse(fs.readFileSync(path.join(__dirname, 'install', 'app-manifest.json'), 'utf8'))
  assert.deepStrictEqual(have, want)
})

test('관리기 진입점 환경: 상속 GIT_* 제거·경로 이름 고정 → Windows 로 적재해도 MC_WIN 프로필', () => {
  const env = { GIT_DIR: 'x', git_work_tree: 'y', PATH: 'p' }; require('./manager-main.cjs').prepareEnv({ route: 'MC_WIN' }, env)
  assert.deepStrictEqual(env, { PATH: 'p', MC_QUEUE_ROUTE: 'MC_WIN' })
  assert.throws(() => require('./manager-main.cjs').prepareEnv({}, {}), /config-missing:route/)
  const code = `Object.defineProperty(process, 'platform', { value: 'win32' }); const env = require(${JSON.stringify(path.join(__dirname, 'manager-main.cjs'))}).prepareEnv({ route: 'MC_WIN' }, process.env); const RP = require(${JSON.stringify(path.join(__dirname, 'route-profile.cjs'))}); console.log(RP.active.route)`
  const r = spawnSync(process.execPath, ['-e', code], { encoding: 'utf8', env: { PATH: process.env.PATH } }); assert.strictEqual(r.stdout.trim(), 'MC_WIN', r.stderr)
})

test('접수 보류 알림: 보류·충돌·거부·과대·읽기 불가는 알림(사유 코드·ID 만), 정상 접수는 없음', () => {
  const M = require('./manager.cjs')
  const a = M.claimAlerts('MC', [{ id: 'RC-A', status: 'acked' }, { id: 'RC-B', status: 'hold', reason: 'bundle-heads' }, { id: 'RC-C', status: 'too-large' }, { name: 'x.json', status: 'unreadable' }, { id: 'RC-D', status: 'not-file' }, { status: 'inbox-unreadable' }])
  assert.deepStrictEqual(a.map((x) => x.key), ['claim-hold:RC-B:bundle-heads', 'claim-too-large:RC-C:', 'claim-unreadable:x.json:', 'claim-not-file:RC-D:', 'claim-inbox-unreadable:inbox:'])
  assert.ok(a[0].msg.includes('RC-B') && a[0].msg.includes('bundle-heads'))
})

test('커밋기: 청구 ref 가 이미 다른 커밋을 가리키면 번들을 내지 않고 보류', () => {
  const w = world(); const t1 = w.fire(); w.work(t1); w.progress()
  const hid = CM.hidFor(t1.id); git(w.repo, 'update-ref', 'refs/maia/claim/' + hid, w.head())
  const r = w.committer.tick().results.find((x) => x.task_id === t1.id)
  assert.strictEqual(r.status, 'hold'); assert.strictEqual(r.reason, 'claim-ref-differs')
  assert.ok(!fs.existsSync(path.join(w.inbox, hid + '.bundle'))); assert.ok(!fs.existsSync(path.join(w.inbox, hid + '.json')))
})
