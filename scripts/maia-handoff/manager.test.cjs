'use strict'
// MAIA-A4 관리기 본체 시험 — 9단계 로컬 예비. 실제 원장·인계함·후보 저장소·교환 폴더·git 저장소, 가짜 GitHub(transport)·가짜 알림.
const test = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const crypto = require('crypto')
const { spawnSync } = require('child_process')
const X = require('./delegation.cjs')
const LG = require('./ledger.cjs')
const D = require('./doc-one.cjs')
const B = require('./handoff-bus.cjs')
const CP = require('./cand-poster.cjs')
const IS = require('./issuer.cjs')
const PM = require('./permit.cjs')
const M = require('./manager.cjs')
const { chain } = require('./fixtures/a4-test-signer.cjs')

const AUTHOR = 'kjan00-ai'
const iso = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z')
const H64 = (c) => c.repeat(64)

function world(opt) {
  opt = opt || {}
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'mgr-'))
  const repo = path.join(d, 'repo'); fs.mkdirSync(repo)
  const g = (...a) => spawnSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...a], { encoding: 'utf8' })
  g('init', '-q'); g('symbolic-ref', 'HEAD', 'refs/heads/maia/doc-one'); const commit = (n) => { fs.writeFileSync(path.join(repo, 'f'), n); g('add', 'f'); g('commit', '-q', '-m', n); return g('rev-parse', 'HEAD').stdout.trim() }
  const rr = fs.realpathSync(repo)
  const clock = { t: Date.now() }
  const c = chain()
  const appr = path.join(d, 'approvals'); fs.mkdirSync(path.join(appr, 'a4'), { recursive: true })
  fs.writeFileSync(path.join(appr, 'a4', 'delegation.json'), c.delegation({ repo: rr, issued_at: new Date(clock.t - 3600e3).toISOString(), expires_at: new Date(clock.t + (opt.dLifeMs || 6 * 86400e3)).toISOString() }))
  const fprFile = path.join(d, 'root.fpr'); fs.writeFileSync(fprFile, c.rootFpr)
  const sendApproval = path.join(d, 'send-approval.json')
  fs.writeFileSync(sendApproval, JSON.stringify({ schema: CP.APPROVAL_SCHEMA, scope: 'MAIA-CAND', target: CP.TARGET, approved_at: iso(clock.t - 3600e3), expires_at: iso(clock.t + 10 * 86400e3), max_per_hour: 6 }))
  const remote = []; let cid = 1000
  const transport = {
    list: () => remote.filter((x) => x.user.login === AUTHOR).map((x) => ({ comment_id: x.id, body: x.body, created_at: x.created_at })),
    post: (body) => { const x = { id: ++cid, user: { login: AUTHOR, type: 'User' }, body, created_at: iso(clock.t), updated_at: iso(clock.t) }; remote.push(x); return { comment_id: x.id } },
    comments: () => remote.slice(),
  }
  const cfg = {
    project: 'MC', rp: { project: D.SPEC.project, route: D.SPEC.route }, repo: rr, approvalDir: appr, exDir: path.join(d, IS.EX_NAME), inbox: path.join(d, 'inbox'),
    handoffRoot: path.join(d, 'bus'), area: 'test', stateDir: path.join(d, 'mgr'), candDir: path.join(d, 'cands'), postDir: path.join(d, 'posted'),
    sendApprovalFile: sendApproval, target: CP.TARGET, author: AUTHOR, rootFprFile: fprFile,
  }
  fs.mkdirSync(cfg.stateDir, { recursive: true })
  const ledger = LG.openLedger(path.join(d, 'ledger'), { now: () => clock.t, alive: () => false })
  const alerts = []
  const mk = (over) => M.createManager(cfg, { ledger, subPriv: c.KP.privateKey, now: () => clock.t, head: () => g('rev-parse', 'HEAD').stdout.trim(), transport: opt.noTransport ? null : transport, notify: (m) => { alerts.push(m); return true }, synthetic: true, ...(over || {}) })
  return { d, repo, rr, commit, clock, c, cfg, ledger, remote, transport, alerts, mk, appr }
}

// 선행 작업 1건을 원장 done(턴 끝 uuid 포함) + TASK_COMPLETED 사건으로 만든다(첫 순환의 출발점)
function seed(w) {
  const L = w.ledger; const id = 'MC-SEED-1'; const sess = 'SESS-A'; const endUuid = crypto.randomUUID()
  assert.ok(L.reserve({ task_id: id, delegation_id: 'D-MC-TEST-01', sub_key_fpr: w.c.subFpr, signal_id: 'SIG-SEED', return_comment_id: 'RC-SEED', subject_kind: 'seed-kind', subject_id: 'SEED', max_tasks: 20, max_tasks_per_day: 5 }).ok)
  assert.ok(L.issue(id, H64('c'), iso(w.clock.t + 3600e3)).ok)
  assert.ok(L.fire(id, 'SIG-SEED', { approval_sha: H64('c'), session_id: sess, req_nonce: crypto.randomBytes(16).toString('hex'), permit_id: 'P-SEED', not_after: iso(w.clock.t + 600e3) }).ok)
  assert.ok(L.delivered(id).ok); assert.ok(L.started(id).ok); assert.ok(L.done(id, endUuid).ok); assert.ok(L.releaseSession(id, 'turn-idle').ok)
  const commit = w.commit('seed')
  const ev = B.promoteCompletion({ project: 'MC', session_id: sess, task_id: id, synthetic: true, commit, evidence: ['seed'], at: iso(w.clock.t) }, w.repo).event
  assert.strictEqual(B.writeEvent(w.cfg.handoffRoot, 'test', ev).status, 'written')
  return { id, sess, endUuid, commit, ev }
}
const stepOf = (r, name) => r.results.find((x) => x.step === name)

test('관리기 한 순환: 신호 → 후보 목록(D1 날짜-순번) 게시 → 반환 수용 → 승인 v2 발급(채널 검증 통과) → 발사 요청 → 허가·상태 게시', () => {
  const w = world(); const s = seed(w); const m = w.mk()
  w.clock.t += 60e3
  const r1 = m.tick()
  assert.strictEqual(stepOf(r1, 'delegation').ok, true, JSON.stringify(stepOf(r1, 'delegation')))
  const ls = stepOf(r1, 'candidates').lists; assert.strictEqual(ls.length, 1, JSON.stringify(r1)); assert.deepStrictEqual([ls[0].status, ls[0].post], ['listed', 'published'])
  assert.strictEqual(w.remote.length, 1); const head = w.remote[0].body.split('\n')
  assert.ok(head[0].startsWith('MAIA-CAND v1 ' + s.ev.event_id + ' ')); assert.match(head[1], /^C1 mc-doc-one-v1 \d{8}-1$/)
  // 같은 주기 반복 = 새 목록·게시 없음
  w.clock.t += 30e3; const r2 = m.tick(); assert.deepStrictEqual(stepOf(r2, 'candidates').lists, []); assert.strictEqual(w.remote.length, 1)
  // 워렌 반환
  w.clock.t += 60e3; const lsha = head[0].split(' ')[3]
  w.remote.push({ id: 5001, user: { login: AUTHOR, type: 'User' }, body: `MAIA-NEXT v1 ${s.ev.event_id} ${lsha} C1 ${H64('e')}`, created_at: iso(w.clock.t), updated_at: iso(w.clock.t) })
  w.clock.t += 30e3; const r3 = m.tick()
  const acc = stepOf(r3, 'returns').accepted; assert.strictEqual(acc.length, 1, JSON.stringify(r3)); assert.strictEqual(acc[0].status, 'reserved')
  const iss = stepOf(r3, 'issue').issued; assert.strictEqual(iss.length, 1, JSON.stringify(stepOf(r3, 'issue'))); assert.strictEqual(iss[0].status, 'issued')
  const id = acc[0].task_id
  // 발급된 승인은 채널(doc-one v2)과 같은 검증기를 통과하고, 선행 완료·세션·후보에 묶여 있다
  const raw = fs.readFileSync(path.join(w.appr, 'doc-one-v2', id + '.json'), 'utf8')
  const dv = m.loadDelegation(); assert.ok(dv.ok)
  const av = X.verifyApproval(raw, dv, { now: w.clock.t, repo: w.rr }); assert.ok(av.ok, av.reason)
  assert.deepStrictEqual([av.a.session_id, av.a.predecessor_task_id, av.a.predecessor_end_uuid, av.a.predecessor_commit, av.a.candidate_id, av.a.candidate_list_sha, av.a.signal_id],
    [s.sess, s.id, s.endUuid, s.commit, 'C1', lsha, s.ev.event_id])
  const ra = D.readApprovalV2({ v2: D.loadV2(w.appr, w.cfg.rootFprFile).v2, approvalDir: w.appr, repo: w.repo }, id, w.clock.t); assert.ok(!ra.reason, ra.reason) // 채널 실제 읽기 경로
  const st1 = w.ledger.snapshot().st.tasks.get(id); assert.deepStrictEqual([st1.state, st1.approval_sha], ['issued', av.sha])
  // 채널 발사 요청 → 허가
  const P = IS.exPaths(w.cfg.exDir); fs.mkdirSync(P.requests, { recursive: true })
  const req = { task_id: id, approval_sha: av.sha, session_id: s.sess, signal_id: s.ev.event_id, req_nonce: crypto.randomBytes(16).toString('hex'), at: iso(w.clock.t) }
  fs.writeFileSync(path.join(P.requests, id + '.json'), JSON.stringify(req))
  w.clock.t += 10e3; const r4 = m.tick()
  assert.deepStrictEqual(stepOf(r4, 'requests').requests.map((x) => x.status), ['permitted'], JSON.stringify(stepOf(r4, 'requests')))
  const pv = PM.verifyPermit(fs.readFileSync(path.join(P.permits, id + '.json'), 'utf8'), dv, req, w.clock.t); assert.ok(pv.ok, pv.reason) // 채널과 같은 허가 검증
  assert.strictEqual(w.ledger.snapshot().st.tasks.get(id).state, 'fired')
  // 다음 주기에 같은 요청은 다시 처리하지 않는다(허가 1개)
  w.clock.t += 30e3; const r5 = m.tick(); assert.deepStrictEqual(stepOf(r5, 'requests').requests, [])
  assert.ok(fs.existsSync(path.join(P.state, 'MC.json')))
})

test('재시작 안전: 발급 뒤 관리기를 새로 만들어도 승인 재발급 0, 승인 파일 게시 실패는 재시도 없이 시간 초과', () => {
  const w = world(); const s = seed(w); let m = w.mk()
  w.clock.t += 60e3; m.tick()
  const lsha = w.remote[0].body.split('\n')[0].split(' ')[3]
  w.remote.push({ id: 5001, user: { login: AUTHOR, type: 'User' }, body: `MAIA-NEXT v1 ${s.ev.event_id} ${lsha} C1 ${H64('e')}`, created_at: iso(w.clock.t), updated_at: iso(w.clock.t) })
  w.clock.t += 30e3; const r = m.tick(); const id = stepOf(r, 'returns').accepted[0].task_id
  const before = fs.readFileSync(path.join(w.appr, 'doc-one-v2', id + '.json'), 'utf8')
  m = w.mk(); w.clock.t += 30e3; const r2 = m.tick()
  assert.deepStrictEqual(stepOf(r2, 'issue').issued, []); assert.deepStrictEqual(stepOf(r2, 'returns').accepted, [])
  assert.strictEqual(fs.readFileSync(path.join(w.appr, 'doc-one-v2', id + '.json'), 'utf8'), before)
})

test('보류: 선행 작업의 턴 끝 uuid·세션 결합이 없으면 승인 발급하지 않음(예약은 남고 시간 초과로 정리)', () => {
  const w = world(); const L = w.ledger
  // 선행이 done 이 아닌 신호(원장에 없음)
  const commit = w.commit('x')
  const ev = B.promoteCompletion({ project: 'MC', session_id: 'SESS-X', task_id: 'MC-GHOST-1', synthetic: true, commit, evidence: ['seed'], at: iso(w.clock.t) }, w.repo).event
  B.writeEvent(w.cfg.handoffRoot, 'test', ev)
  const m = w.mk(); w.clock.t += 60e3; m.tick()
  const lsha = w.remote[0].body.split('\n')[0].split(' ')[3]
  w.remote.push({ id: 5001, user: { login: AUTHOR, type: 'User' }, body: `MAIA-NEXT v1 ${ev.event_id} ${lsha} C1 ${H64('e')}`, created_at: iso(w.clock.t), updated_at: iso(w.clock.t) })
  w.clock.t += 30e3; const r = m.tick()
  assert.deepStrictEqual(stepOf(r, 'issue').issued.map((x) => [x.status, x.reason]), [['hold', 'predecessor-unbound']])
  assert.strictEqual(fs.existsSync(path.join(w.appr, 'doc-one-v2')), false)
  assert.strictEqual([...L.snapshot().st.tasks.values()].filter((t) => t.state === 'reserved').length, 1)
})

test('전송 수단 없음: 목록은 관리기 저장소에만 보관, 게시·수집 0(U13 토큰 전 운영)', () => {
  const w = world({ noTransport: true }); seed(w); const m = w.mk()
  w.clock.t += 60e3; const r = m.tick()
  assert.deepStrictEqual(stepOf(r, 'candidates').lists.map((x) => [x.status, x.post]), [['listed', 'not-posted']])
  assert.strictEqual(stepOf(r, 'returns').skipped, 'no-transport'); assert.strictEqual(w.remote.length, 0)
})

test('알림: 위임서 24시간 안 만료 1회(6시간 반복 억제), 위임서 없음 = 발급 단계 전부 건너뜀 + 알림, 정지 알림', () => {
  const w = world({ dLifeMs: 20 * 3600e3 }); seed(w); const m = w.mk()
  m.tick(); assert.strictEqual(w.alerts.filter((a) => a.includes('만료')).length, 1)
  w.clock.t += 60e3; m.tick(); assert.strictEqual(w.alerts.filter((a) => a.includes('만료')).length, 1)
  w.clock.t += 6 * 3600e3 + 1; m.tick(); assert.strictEqual(w.alerts.filter((a) => a.includes('만료')).length, 2)
  // 위임서 제거 → 발급 단계 없음
  fs.unlinkSync(path.join(w.appr, 'a4', 'delegation.json'))
  const r = m.tick(); assert.strictEqual(stepOf(r, 'candidates'), undefined); assert.strictEqual(stepOf(r, 'issue'), undefined)
  assert.ok(w.alerts.some((a) => a.includes('delegation-missing')))
  // 정지
  assert.ok(w.ledger.halt('test-halt').ok); m.tick(); assert.ok(w.alerts.some((a) => a.includes('정지')))
})

test('한 단계 예외가 주기를 멈추지 않음(전송 수단 예외 → returns 오류, 이후 단계·상태 게시는 진행)', () => {
  const w = world(); seed(w)
  const bad = { list: () => [], post: () => { throw new Error('net') }, comments: () => { throw new Error('boom') } }
  const m = w.mk({ transport: bad }); w.clock.t += 60e3; const r = m.tick()
  assert.strictEqual(stepOf(r, 'returns').error, 'boom'); assert.ok(stepOf(r, 'publish').ok, JSON.stringify(stepOf(r, 'publish')))
})

test('설정 읽기 필수 키·설치 문구(비밀번호는 실행 시 입력, 되돌리기 포함)', () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'mgrcfg-')); const f = path.join(d, 'c.json')
  fs.writeFileSync(f, JSON.stringify({ project: 'MC' })); assert.throws(() => M.readConfig(f), /config-missing:route/)
  const s = M.installScript({ project: 'MC', node: 'C:\\Program Files\\nodejs\\node.exe', script: 'C:\\maia\\manager.cjs', config: "C:\\maia\\mc'cfg.json" })
  assert.match(s, /Get-Credential/); assert.match(s, /Register-ScheduledTask -TaskName 'MAIA-Manager-MC'/); assert.match(s, /Unregister-ScheduledTask/)
  assert.match(s, /mc''cfg\.json/); assert.doesNotMatch(s, /-Password '[^$]/)
})

// 예약을 직접 만든다(목록 결합 포함) — 발급 단계만 따로 시험
function reserveDirect(w, s, id, kind, sid) {
  const r = w.ledger.reserve({ task_id: id, delegation_id: 'D-MC-TEST-01', sub_key_fpr: w.c.subFpr, signal_id: s.ev.event_id, return_comment_id: 'RC-' + id, subject_kind: kind, subject_id: sid || '20991231-1', list_sha: H64('a'), candidate_id: 'C1', max_tasks: 20, max_tasks_per_day: 5 })
  assert.ok(r.ok, r.reason)
}
const appFile = (w, id) => path.join(w.appr, 'doc-one-v2', id + '.json')

test('발급 보류·거부: 종류 불일치, 승인 파일 선재, 선행 세션 불일치, 원장 정지, 자기 검증 실패 — 모두 승인 파일 0·원장 issued 0', () => {
  { const w = world({ noTransport: true }); const s = seed(w); reserveDirect(w, s, 'MC-DOC-20991231T000000-aaaaaa', 'other-kind')
    const r = w.mk().tick(); assert.deepStrictEqual(stepOf(r, 'issue').issued.map((x) => x.reason), ['kind-mismatch']); assert.ok(!fs.existsSync(appFile(w, 'MC-DOC-20991231T000000-aaaaaa'))) }
  { const w = world({ noTransport: true }); const s = seed(w); const id = 'MC-DOC-20991231T000000-bbbbbb'; reserveDirect(w, s, id, 'mc-doc-one-v1')
    fs.mkdirSync(path.join(w.appr, 'doc-one-v2'), { recursive: true }); fs.writeFileSync(appFile(w, id), 'x')
    const r = w.mk().tick(); assert.deepStrictEqual(stepOf(r, 'issue').issued.map((x) => x.reason), ['approval-file-exists']); assert.strictEqual(w.ledger.snapshot().st.tasks.get(id).state, 'reserved') }
  { const w = world({ noTransport: true }); const s = seed(w)
    const commit = w.commit('other-sess'); const ev2 = B.promoteCompletion({ project: 'MC', session_id: 'SESS-OTHER', task_id: s.id, synthetic: true, commit, evidence: ['x'], at: iso(w.clock.t) }, w.repo).event
    B.writeEvent(w.cfg.handoffRoot, 'test', ev2); const id = 'MC-DOC-20991231T000000-cccccc'; reserveDirect(w, { ev: ev2 }, id, 'mc-doc-one-v1')
    const r = w.mk().tick(); assert.deepStrictEqual(stepOf(r, 'issue').issued.map((x) => x.reason), ['predecessor-unbound']); assert.ok(!fs.existsSync(appFile(w, id))) }
  { const w = world({ noTransport: true }); const s = seed(w); const id = 'MC-DOC-20991231T000000-dddddd'; reserveDirect(w, s, id, 'mc-doc-one-v1')
    assert.ok(w.ledger.halt('test').ok); const r = w.mk().tick()
    assert.deepStrictEqual(stepOf(r, 'issue').issued.map((x) => [x.status, x.reason]), [['refused', 'halted']]); assert.ok(!fs.existsSync(appFile(w, id))) }
})
test('자기 검증: 위임 쓰기 범위 밖 산출 경로가 되는 승인은 원장에 올리지 않음', () => {
  const w = world({ noTransport: true })
  fs.writeFileSync(path.join(w.appr, 'a4', 'delegation.json'), w.c.delegation({ repo: w.rr, write_globs: ['docs/elsewhere/*.md'], issued_at: new Date(w.clock.t - 3600e3).toISOString(), expires_at: new Date(w.clock.t + 86400e3 * 3).toISOString() }))
  const s = seed(w); const id = 'MC-DOC-20991231T000000-eeeeee'; reserveDirect(w, s, id, 'mc-doc-one-v1')
  const r = w.mk().tick(); assert.deepStrictEqual(stepOf(r, 'issue').issued.map((x) => [x.status, x.reason]), [['refused', 'self-verify:a-output-glob']])
  assert.ok(!fs.existsSync(appFile(w, id))); assert.strictEqual(w.ledger.snapshot().st.tasks.get(id).state, 'reserved')
})
test('위임서 범위: 다른 프로젝트 관리기는 이 위임서를 쓰지 않음', () => {
  const w = world({ noTransport: true }); seed(w)
  const m = M.createManager({ ...w.cfg, project: 'BC' }, { ledger: w.ledger, subPriv: w.c.KP.privateKey, now: () => w.clock.t, head: () => 'a'.repeat(40), notify: () => true })
  const r = m.tick(); assert.strictEqual(stepOf(r, 'delegation').reason, 'delegation-scope'); assert.strictEqual(stepOf(r, 'issue'), undefined)
})
test('발사 요청: 거부된 요청은 같은 내용이면 다시 처리하지 않고, 허가가 이미 있으면 새 관리기도 건너뜀', () => {
  const w = world(); const s = seed(w); let m = w.mk()
  w.clock.t += 60e3; m.tick(); const lsha = w.remote[0].body.split('\n')[0].split(' ')[3]
  w.remote.push({ id: 5001, user: { login: AUTHOR, type: 'User' }, body: `MAIA-NEXT v1 ${s.ev.event_id} ${lsha} C1 ${H64('e')}`, created_at: iso(w.clock.t), updated_at: iso(w.clock.t) })
  w.clock.t += 30e3; const id = stepOf(m.tick(), 'returns').accepted[0].task_id
  const P = IS.exPaths(w.cfg.exDir); fs.mkdirSync(P.requests, { recursive: true })
  const bad = { task_id: id, approval_sha: H64('9'), session_id: s.sess, signal_id: s.ev.event_id, req_nonce: crypto.randomBytes(16).toString('hex'), at: iso(w.clock.t) }
  fs.writeFileSync(path.join(P.requests, id + '.json'), JSON.stringify(bad))
  const r1 = m.tick(); assert.strictEqual(stepOf(r1, 'requests').requests.length, 1); assert.strictEqual(stepOf(r1, 'requests').requests[0].status, 'refused')
  const r2 = m.tick(); assert.deepStrictEqual(stepOf(r2, 'requests').requests, [])
  // 올바른 요청 → 허가 → 새 관리기(처리 기록 없음)도 허가 파일을 보고 건너뜀
  const appr = JSON.parse(fs.readFileSync(appFile(w, id), 'utf8')); const dv = m.loadDelegation()
  const good = { ...bad, approval_sha: X.digest(X.DOMAIN.aDigest, X.A_FIELDS, appr), req_nonce: crypto.randomBytes(16).toString('hex') }; assert.ok(dv.ok)
  fs.writeFileSync(path.join(P.requests, id + '.json'), JSON.stringify(good))
  assert.deepStrictEqual(stepOf(m.tick(), 'requests').requests.map((x) => x.status), ['permitted'])
  m = w.mk(); assert.deepStrictEqual(stepOf(m.tick(), 'requests').requests, [])
})

test('L2 r1: 예약 위임서 ≠ 현재 위임서면 발급 보류, 반환 수용 뒤 10분 넘으면 발급 보류', () => {
  { const w = world({ noTransport: true }); const s = seed(w); const id = 'MC-DOC-20991231T000000-ffffff'
    assert.ok(w.ledger.reserve({ task_id: id, delegation_id: 'D-OLD-01', sub_key_fpr: w.c.subFpr, signal_id: s.ev.event_id, return_comment_id: 'RC-1', subject_kind: 'mc-doc-one-v1', subject_id: '20991231-1', list_sha: H64('a'), candidate_id: 'C1', max_tasks: 20, max_tasks_per_day: 5 }).ok)
    const r = w.mk().tick(); assert.deepStrictEqual(stepOf(r, 'issue').issued.map((x) => x.reason), ['delegation-changed']); assert.ok(!fs.existsSync(appFile(w, id))) }
  { const w = world({ noTransport: true }); const s = seed(w); const id = 'MC-DOC-20991231T000000-abcdef'; reserveDirect(w, s, id, 'mc-doc-one-v1')
    w.clock.t += 10 * 60e3 + 1; const r = w.mk().tick()
    assert.deepStrictEqual(stepOf(r, 'issue').issued.map((x) => x.reason), ['issue-window-passed']); assert.ok(!fs.existsSync(appFile(w, id))) }
  { const w = world({ noTransport: true }); const s = seed(w); const id = 'MC-DOC-20991231T000000-abcde0'; reserveDirect(w, s, id, 'mc-doc-one-v1')
    w.clock.t += 10 * 60e3; const r = w.mk().tick(); assert.deepStrictEqual(stepOf(r, 'issue').issued.map((x) => x.status), ['issued']) } // 정확히 10분 = 허용
})
test('L2 r1: 요청 상한은 처리한 요청 기준 — 51번째도 다음 주기에 처리', () => {
  const w = world({ noTransport: true }); seed(w); const m = w.mk(); const P = IS.exPaths(w.cfg.exDir); fs.mkdirSync(P.requests, { recursive: true })
  for (let k = 0; k < 51; k++) fs.writeFileSync(path.join(P.requests, 'MC-DOC-20991231T000000-' + String(k).padStart(6, '0') + '.json'), '{}')
  assert.strictEqual(stepOf(m.tick(), 'requests').requests.length, 50)
  const r2 = stepOf(m.tick(), 'requests').requests; assert.deepStrictEqual(r2.map((x) => [x.task_id.slice(-6), x.reason]), [['000050', 'req-shape']])
})
test('L2 r1: 일시적 거부(원장 정지)는 다시 처리 — 재개 뒤 같은 요청으로 허가', () => {
  const w = world(); const s = seed(w); const m = w.mk()
  w.clock.t += 60e3; m.tick(); const lsha = w.remote[0].body.split('\n')[0].split(' ')[3]
  w.remote.push({ id: 5001, user: { login: AUTHOR, type: 'User' }, body: `MAIA-NEXT v1 ${s.ev.event_id} ${lsha} C1 ${H64('e')}`, created_at: iso(w.clock.t), updated_at: iso(w.clock.t) })
  w.clock.t += 30e3; const id = stepOf(m.tick(), 'returns').accepted[0].task_id
  const appr = JSON.parse(fs.readFileSync(appFile(w, id), 'utf8'))
  const P = IS.exPaths(w.cfg.exDir); fs.mkdirSync(P.requests, { recursive: true })
  fs.writeFileSync(path.join(P.requests, id + '.json'), JSON.stringify({ task_id: id, approval_sha: X.digest(X.DOMAIN.aDigest, X.A_FIELDS, appr), session_id: s.sess, signal_id: s.ev.event_id, req_nonce: crypto.randomBytes(16).toString('hex'), at: iso(w.clock.t) }))
  assert.ok(w.ledger.halt('test').ok)
  const r1 = stepOf(m.tick(), 'requests').requests; assert.deepStrictEqual(r1.map((x) => [x.status, x.reason]), [['refused', 'halted']])
  assert.ok(w.ledger.resume('owner').ok)
  assert.deepStrictEqual(stepOf(m.tick(), 'requests').requests.map((x) => x.status), ['permitted'])
})
test('L2 r1: 텔레그램 비2xx·오류는 전달 실패 — 억제 기록 없이 다음 주기에 다시 보냄, 2xx 는 억제', async () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-')); const cfg = path.join(d, 'alert.json'); fs.writeFileSync(cfg, JSON.stringify({ telegram_token: 'T', chat_id: 1 }))
  const { EventEmitter } = require('events')
  const fakeReq = (code) => (opts, cb) => { const r = new EventEmitter(); r.end = () => setImmediate(() => (code === 'err' ? r.emit('error', new Error('x')) : cb({ statusCode: code, resume() {} }))); r.destroy = () => {}; return r }
  assert.strictEqual(await M.telegramNotifier(cfg, { request: fakeReq(500) })('m'), false)
  assert.strictEqual(await M.telegramNotifier(cfg, { request: fakeReq('err') })('m'), false)
  assert.strictEqual(await M.telegramNotifier(cfg, { request: fakeReq(200) })('m'), true)
  assert.strictEqual(await M.telegramNotifier(path.join(d, 'none.json'), { request: fakeReq(200) })('m'), false)
  // 관리기 알림: 실패 전송 뒤 다음 주기에 다시 보냄, 성공 뒤에는 억제
  const w = world({ dLifeMs: 20 * 3600e3, noTransport: true }); seed(w); let code = 500; let calls = 0
  const m = w.mk({ notify: (msg) => { if (!msg.includes('만료')) return Promise.resolve(false); calls++; return M.telegramNotifier(cfg, { request: fakeReq(code) })(msg) } })
  m.tick(); await new Promise((r) => setTimeout(r, 20)); m.tick(); await new Promise((r) => setTimeout(r, 20)); assert.strictEqual(calls, 2)
  code = 200; m.tick(); await new Promise((r) => setTimeout(r, 20)); m.tick(); await new Promise((r) => setTimeout(r, 20)); assert.strictEqual(calls, 3)
})

test('L2 r2: 승인 파일 읽기 오류는 일시적 — 처리 표시 없이 다음 주기에 다시 봄', () => {
  const w = world({ noTransport: true }); seed(w); const m = w.mk(); const P = IS.exPaths(w.cfg.exDir); fs.mkdirSync(P.requests, { recursive: true })
  const id = 'MC-DOC-20991231T000000-0a0a0a'; fs.mkdirSync(appFile(w, id), { recursive: true }) // 디렉터리 = 읽기 오류(EISDIR)
  fs.writeFileSync(path.join(P.requests, id + '.json'), JSON.stringify({ task_id: id }))
  assert.deepStrictEqual(stepOf(m.tick(), 'requests').requests.map((x) => [x.status, x.reason]), [['held', 'approval-unreadable']])
  assert.deepStrictEqual(stepOf(m.tick(), 'requests').requests.map((x) => [x.status, x.reason]), [['held', 'approval-unreadable']])
})
test('L2 r2: 겹친 비동기 알림 — 늦게 끝난 전송이 다른 키의 억제 기록을 지우지 않음', async () => {
  const w = world({ dLifeMs: 20 * 3600e3, noTransport: true }); seed(w); const pend = []
  const m = w.mk({ notify: () => new Promise((r) => pend.push(r)) })
  m.tick(); assert.strictEqual(pend.length, 1) // 만료 임박(A) 전송 중
  assert.ok(w.ledger.halt('t').ok); m.tick(); assert.strictEqual(pend.length, 2) // 정지(B) 전송 중, A 는 진행 중이라 다시 안 보냄
  pend[0](true); await new Promise((r) => setTimeout(r, 10)); pend[1](true); await new Promise((r) => setTimeout(r, 10))
  const seen = JSON.parse(fs.readFileSync(path.join(w.cfg.stateDir, 'alerts.json'), 'utf8'))
  assert.ok(Object.keys(seen).some((k) => k.startsWith('delegation-expiring')) && seen.halted, JSON.stringify(seen))
  const n = pend.length; m.tick(); assert.strictEqual(pend.length, n) // 둘 다 억제
})
test('L2 r2: 발급 창 검사 시각 = 서명 시각(now() 가 호출마다 흘러도 approved_at ≤ 수용 + 10분)', () => {
  const w = world({ noTransport: true }); const s = seed(w); const id = 'MC-DOC-20991231T000000-0b0b0b'; reserveDirect(w, s, id, 'mc-doc-one-v1')
  const at = w.ledger.snapshot().st.tasks.get(id).at
  w.clock.t = at + 10 * 60e3 - 3000; const base = w.clock.t; let calls = 0
  const m = w.mk({ now: () => base + (calls++) * 1000 })
  const r = m.tick(); const iss = stepOf(r, 'issue').issued
  if (iss.length && iss[0].status === 'issued') { const a = JSON.parse(fs.readFileSync(appFile(w, id), 'utf8')); assert.ok(Date.parse(a.approved_at) - at <= 10 * 60e3, a.approved_at) }
  else assert.deepStrictEqual(iss.map((x) => x.reason), ['issue-window-passed'])
})

test('L2 r1(완료 판정): 보관 영수증은 존재가 아니라 내용으로 — 같으면 archived, 다르면 충돌, 없으면 게시·재게시 멱등', () => {
  const w = world({ noTransport: true }); const m = w.mk(); const P = IS.exPaths(w.cfg.exDir)
  assert.strictEqual(m.receiptOut('T-1', 'A'), 'published'); assert.strictEqual(m.receiptOut('T-1', 'A'), 'exists-same'); assert.strictEqual(m.receiptOut('T-1', 'B'), 'exists-different')
  fs.mkdirSync(path.join(P.receipts, 'done'), { recursive: true })
  fs.writeFileSync(path.join(P.receipts, 'done', 'T-2.json'), 'A'); assert.strictEqual(m.receiptOut('T-2', 'A'), 'archived'); assert.strictEqual(m.receiptOut('T-2', 'B'), 'exists-different')
  fs.mkdirSync(path.join(P.receipts, 'done', 'T-3.json')); assert.strictEqual(m.receiptOut('T-3', 'A'), 'archived-unreadable')
})
