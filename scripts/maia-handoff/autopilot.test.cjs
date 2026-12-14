// node --test scripts/maia-handoff/autopilot.test.cjs — 합성 저장소·임시 폴더·가짜 Claude(fixtures/fake-claude.cjs)만. 실제 Claude·발송 없음.
'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs'); const os = require('os'); const path = require('path'); const crypto = require('crypto')
const { spawnSync } = require('child_process')
const B = require('./handoff-bus.cjs')
const S = require('./slot-waiter.cjs')
const N = require('./next-link.cjs')
const A = require('./autopilot.cjs')

const FAKE = path.join(__dirname, 'fixtures', 'fake-claude.cjs')
fs.chmodSync(FAKE, 0o755)
const TMP = []
test.after(() => { for (const d of TMP) fs.rmSync(d, { recursive: true, force: true }) })
const tmp = (p) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), p)); TMP.push(d); return d }
const g = (d, ...a) => spawnSync('git', ['-C', d, ...a], { encoding: 'utf8' })
function repo() {
  const d = tmp('maia-ap-repo-'); g(d, 'init', '-q'); fs.writeFileSync(path.join(d, 'f'), 'a'); g(d, 'add', 'f'); g(d, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '-m', 'c')
  return { dir: fs.realpathSync(d), sha: g(d, 'rev-parse', 'HEAD').stdout.trim() }
}
let n = 0
const slot = () => `MC-SLOT-20261214-ap${String(++n).padStart(3, '0')}`
const uuid = () => crypto.randomUUID()

// 한 세트: 저장소·인계 루트·슬롯 루트·트랜스크립트 폴더 + 공통 옵션
function ctx(over) {
  const R = (over && over.repo) || repo()
  const c = { R, root: tmp('maia-ap-root-'), slotRoot: tmp('maia-mc-'), tx: tmp('maia-ap-tx-'), count: path.join(tmp('maia-ap-cnt-'), 'n') }
  c.opt = (mode, extra) => ({ root: c.root, project: 'MC', slotRoot: c.slotRoot, transcriptsDir: c.tx, execTranscriptsDir: c.tx, windowTokens: 100000,
    allowedHosts: ['H'], allowedRepos: [R.dir], hostname: 'H', claudeBin: FAKE, startTimeoutMs: 15000, runTimeoutMs: 30000,
    env: { ...process.env, FAKE_MODE: mode || 'ok', FAKE_TX_DIR: c.tx, FAKE_COUNT: c.count }, ...(extra || {}) })
  c.launches = () => { try { return fs.readFileSync(c.count, 'utf8').length } catch (e) { return 0 } }
  c.bindOpt = (o) => ({ root: c.root, project: 'MC', specId: 'mc-noop-ack-v1', repo: R.dir, approvalRef: 'mock-owner-chain', slotRoot: c.slotRoot, allowedHosts: ['H'], allowedRepos: [R.dir], hostname: 'H', nowMs: Date.now(), ...o })
  return c
}
// 사슬 준비: T0(seed, 슬롯 S0) → T1(S0 뒤, 슬롯 S1) → … Tn. 모두 "완료 전에" 등록·승인·바인딩.
function chain(c, len) {
  const t = []; for (let i = 0; i <= len; i++) t.push({ task: `T-AP-${n}-${i}`, sid: uuid(), slot: slot() })
  assert.equal(A.bind(c.bindOpt({ taskId: t[0].task, execSessionId: t[0].sid, stepSlotId: t[0].slot, seed: true })).status, 'bound')
  for (let i = 1; i <= len; i++) {
    assert.equal(N.register({ root: c.root, project: 'MC', nextTaskId: t[i].task, afterSlotId: t[i - 1].slot, sessionId: t[i - 1].sid, commit: c.R.sha, approvalRef: 'mock-owner-chain', nowMs: Date.now() - 1000 }).status, 'registered')
    assert.equal(A.bind(c.bindOpt({ taskId: t[i].task, execSessionId: t[i].sid, stepSlotId: t[i].slot })).status, 'bound')
  }
  return t
}
const ep = (c, linkId) => A.evidencePaths(c.root, 'MC', linkId)
const readJ = (f) => JSON.parse(fs.readFileSync(f, 'utf8'))

test('2단계 연속: seed → 자동 선택·기동 T1 → 자동 선택·기동 T2 → 큐 빔; 시작 근거는 같은 작업 ID·실행 세션 ID', async () => {
  const c = ctx(); const t = chain(c, 2)
  const s0 = await A.seed({ ...c.opt(), taskId: t[0].task })
  assert.equal(s0.status, 'started'); assert.equal(s0.completion.status, 'published')
  for (let i = 1; i <= 2; i++) {
    const r = await A.run({ ...c.opt(), afterSlotId: t[i - 1].slot })
    assert.equal(r.status, 'started', JSON.stringify(r))
    assert.equal(r.selected.next_task_id, t[i].task)
    assert.equal(r.task_id, t[i].task); assert.equal(r.exec_session_id, t[i].sid)
    const ev = readJ(ep(c, r.link_id).evidence)
    assert.equal(ev.task_id, t[i].task); assert.equal(ev.exec_session_id, t[i].sid); assert.equal(ev.source, 'claude-cli-stream-json-init')
    assert.ok(!JSON.stringify(ev).includes('MAIA 무변경') && !JSON.stringify(ev).includes(c.R.dir), '원문·경로 미저장')
    assert.equal(N.linkState(c.root, 'MC', r.link_id).state, 'started')
    assert.equal(readJ(N.receiptPaths(c.root, 'MC', r.link_id).started).task_id, t[i].task)
    assert.equal(r.outcome, 'ack-ok'); assert.equal(r.completion.status, 'published')
  }
  const idle = await A.run({ ...c.opt(), afterSlotId: t[2].slot })
  assert.deepEqual([idle.status, idle.reason], ['idle', 'queue-empty'])
  assert.equal(c.launches(), 3)
  // 같은 단계 재실행 = 재발송 없음
  const again = await A.run({ ...c.opt(), afterSlotId: t[0].slot })
  assert.deepEqual([again.status, again.reason], ['done', 'already-started'])
  assert.equal(c.launches(), 3)
})

for (const [mode, reason] of [['missing-init', 'start-missing'], ['fake-session', 'start-session-mismatch'], ['foreign-first', 'start-session-mismatch'], ['init-no-session', 'start-session-mismatch'], ['wrong-cwd', 'start-cwd-mismatch'], ['tools', 'start-tools-mismatch']]) {
  test(`시작 근거 ${mode} → ${reason}, 착수 확인 없음, 재실행해도 재발송 없음`, async () => {
    const c = ctx(); const t = chain(c, 1)
    assert.equal((await A.seed({ ...c.opt(), taskId: t[0].task })).status, 'started')
    const r = await A.run({ ...c.opt(mode), afterSlotId: t[0].slot })
    assert.deepEqual([r.status, r.reason], ['start-failed', reason], JSON.stringify(r))
    assert.ok(!fs.existsSync(ep(c, r.link_id).evidence) && !fs.existsSync(ep(c, r.link_id).started))
    assert.equal(N.linkState(c.root, 'MC', r.link_id).state, 'sent-unconfirmed')
    const r2 = await A.run({ ...c.opt('ok'), afterSlotId: t[0].slot })
    assert.deepEqual([r2.status, r2.reason], ['held', 'do-not-resend'])
    assert.equal(c.launches(), 2) // seed 1 + 실패 1, 재발송 0
  })
}

test('시작 타임아웃: init 이 없으면 프로세스를 끝내고 start-timeout, 재발송 없음', async () => {
  const c = ctx(); const t = chain(c, 1)
  assert.equal((await A.seed({ ...c.opt(), taskId: t[0].task })).status, 'started')
  const t0 = Date.now()
  const r = await A.run({ ...c.opt('hang', { startTimeoutMs: 400 }), afterSlotId: t[0].slot })
  assert.deepEqual([r.status, r.reason], ['start-failed', 'start-timeout'])
  assert.ok(Date.now() - t0 < 5000)
  assert.equal(readJ(ep(c, r.link_id).failed).reason, 'start-timeout')
  assert.deepEqual([(await A.run({ ...c.opt(), afterSlotId: t[0].slot })).reason], ['do-not-resend'])
  assert.equal(c.launches(), 2)
})

test('다른 ID: 바인딩 없음·카탈로그 해시 불일치·다른 저장소·다른 호스트면 기동 0', async () => {
  const c = ctx(); const t = chain(c, 1)
  assert.equal((await A.seed({ ...c.opt(), taskId: t[0].task })).status, 'started')
  // 해시 변조
  const bf = path.join(B.areaDir(c.root, 'test', 'MC'), 'next', 'exec-bind', t[1].task + '.json')
  const orig = fs.readFileSync(bf, 'utf8'); const j = JSON.parse(orig); j.spec_sha = 'f'.repeat(64); fs.writeFileSync(bf, JSON.stringify(j))
  assert.equal((await A.run({ ...c.opt(), afterSlotId: t[0].slot })).reason, 'spec-hash-mismatch')
  fs.writeFileSync(bf, orig)
  assert.equal((await A.run({ ...c.opt(), afterSlotId: t[0].slot, hostname: 'OTHER' })).reason, 'host-not-allowed')
  assert.equal((await A.run({ ...c.opt(), afterSlotId: t[0].slot, allowedRepos: ['/'] })).reason, 'repo-not-allowed')
  // 바인딩 없는 등록 작업
  const c2 = ctx(); const s = slot(); const sid = uuid()
  assert.equal(A.bind(c2.bindOpt({ taskId: 'T-SEED-X', execSessionId: sid, stepSlotId: s, seed: true })).status, 'bound')
  N.register({ root: c2.root, project: 'MC', nextTaskId: 'T-UNBOUND', afterSlotId: s, sessionId: sid, commit: c2.R.sha, approvalRef: 'mock-o', nowMs: Date.now() - 1000 })
  assert.equal((await A.seed({ ...c2.opt(), taskId: 'T-SEED-X' })).status, 'started')
  assert.equal((await A.run({ ...c2.opt(), afterSlotId: s })).reason, 'exec-not-bound')
  // 같은 실행 세션 ID 재사용·같은 작업 재바인딩 거부
  assert.equal(A.bind(c2.bindOpt({ taskId: 'T-UNBOUND', execSessionId: sid })).reason, 'exec-session-reused')
  assert.equal(c.launches(), 1); assert.equal(c2.launches(), 1)
})

test('기존 세션 보호: 실행 세션 ID 의 트랜스크립트가 이미 있으면 기동·발송 기록 0', async () => {
  const c = ctx(); const t = chain(c, 1)
  assert.equal((await A.seed({ ...c.opt(), taskId: t[0].task })).status, 'started')
  fs.writeFileSync(path.join(c.tx, t[1].sid + '.jsonl'), '')
  // 최신 파일이 선행 세션이어야 게이트를 통과하므로 선행 트랜스크립트를 다시 최신으로
  const pre = path.join(c.tx, t[0].sid + '.jsonl'); const future = new Date(Date.now() + 5000); fs.utimesSync(pre, future, future)
  const r = await A.run({ ...c.opt(), afterSlotId: t[0].slot })
  assert.deepEqual([r.status, r.reason], ['held', 'exec-session-exists'])
  assert.equal(N.linkState(c.root, 'MC', r.link_id).state, 'prepared')
  assert.equal(c.launches(), 1)
})

test('인계 재시작: 발송 기록 직후 죽음 → 재시작 실행은 재발송하지 않음; 죽은 프로세스 잠금은 인수, 살아 있는 잠금은 동시 실행 거부', async () => {
  const c = ctx(); const t = chain(c, 1)
  assert.equal((await A.seed({ ...c.opt(), taskId: t[0].task })).status, 'started')
  const lockFile = path.join(B.areaDir(c.root, 'test', 'MC'), 'next', 'autopilot.lock')
  const crash = await A.run({ ...c.opt(), afterSlotId: t[0].slot, crashAfterSent: true })
  assert.equal(crash.status, 'crashed-test-hook', JSON.stringify(crash))
  // 죽은 프로세스가 남긴 잠금(존재하지 않는 pid)
  fs.writeFileSync(lockFile, JSON.stringify({ pid: 2147480000, boot_id: 'x', start: '1', at: B.utcNow() }))
  const r = await A.run({ ...c.opt(), afterSlotId: t[0].slot })
  assert.deepEqual([r.status, r.reason], ['held', 'do-not-resend'])
  assert.equal(c.launches(), 1)
  // 살아 있는 잠금(이 프로세스)
  const me = A.acquireLock(lockFile); assert.ok(me.ok)
  assert.equal((await A.run({ ...c.opt(), afterSlotId: t[0].slot })).reason, 'concurrent-run')
  A.releaseLock(lockFile, me.me)
})

test('준비 뒤·발송 전에 다른 프로세스가 먼저 보냄 → do-not-resend, 기동 0', async () => {
  const c = ctx(); const t = chain(c, 1)
  assert.equal((await A.seed({ ...c.opt(), taskId: t[0].task })).status, 'started')
  const r = await A.run({ ...c.opt(), afterSlotId: t[0].slot, beforeSend: (linkId) => N.markSent({ root: c.root, project: 'MC', linkId, sendRef: 'mock-other-sender', nowMs: Date.now() }) })
  assert.deepEqual([r.status, r.reason], ['held', 'do-not-resend'])
  assert.equal(c.launches(), 1)
})

test('동시 실행 2개 → 기동 1회', async () => {
  const c = ctx(); const t = chain(c, 1)
  assert.equal((await A.seed({ ...c.opt(), taskId: t[0].task })).status, 'started')
  const o = { ...c.opt('ok'), afterSlotId: t[0].slot }; o.env.FAKE_DELAY_MS = '300'
  const rs = await Promise.all([A.run(o), A.run(o)])
  assert.deepEqual(rs.map((r) => r.status).sort(), ['held', 'started'])
  assert.equal(rs.find((r) => r.status === 'held').reason, 'concurrent-run')
  assert.equal(c.launches(), 2)
})

test('대표님 직접 지시·60%·완료 없음·거부(veto)·무변경 위반이면 중단 이유만', async () => {
  // 직접 지시: 선행 세션 트랜스크립트에 완료 이후 사람 지시
  let c = ctx(); let t = chain(c, 1)
  assert.equal((await A.seed({ ...c.opt(), taskId: t[0].task })).status, 'started')
  const f = path.join(c.tx, t[0].sid + '.jsonl')
  fs.appendFileSync(f, JSON.stringify({ type: 'user', message: { role: 'user', content: '대표님 직접 지시' }, timestamp: new Date(Date.now() + 2000).toISOString(), sessionId: t[0].sid }) + '\n' +
    JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } }, timestamp: new Date(Date.now() + 3000).toISOString(), sessionId: t[0].sid }) + '\n')
  assert.deepEqual(Object.values((({ status, reason }) => ({ status, reason }))(await A.run({ ...c.opt(), afterSlotId: t[0].slot }))), ['held', 'user-directed'])
  assert.equal(c.launches(), 1)
  // 60%
  c = ctx(); t = chain(c, 1)
  assert.equal((await A.seed({ ...c.opt(), taskId: t[0].task })).status, 'started')
  assert.equal((await A.run({ ...c.opt(), afterSlotId: t[0].slot, windowTokens: 1500 })).reason, 'context-60')
  assert.equal(c.launches(), 1)
  // 선행 완료 없음(seed 가 저장소를 바꿈 → 완료 게시 안 함)
  c = ctx(); t = chain(c, 1)
  const s = await A.seed({ ...c.opt('modify'), taskId: t[0].task })
  assert.equal(s.outcome, 'repo-changed'); assert.equal(s.completion, null)
  assert.equal((await A.run({ ...c.opt(), afterSlotId: t[0].slot })).reason, 'completion-missing')
  // 거부(veto) 된 다음 작업 = 명확한 중단
  c = ctx(); const s0 = slot(); const sid0 = uuid()
  A.bind(c.bindOpt({ taskId: 'T-V0', execSessionId: sid0, stepSlotId: s0, seed: true }))
  B.recordApproval(c.root, 'test', 'MC', 'task', 'T-VETO', 'vetoed', 'mock-owner-no', Date.now())
  N.register({ root: c.root, project: 'MC', nextTaskId: 'T-VETO', afterSlotId: s0, sessionId: sid0, commit: c.R.sha, approvalRef: 'mock-o', nowMs: Date.now() - 1000 })
  assert.equal((await A.seed({ ...c.opt(), taskId: 'T-V0' })).status, 'started')
  assert.deepEqual(Object.values((({ status, reason }) => ({ status, reason }))(await A.run({ ...c.opt(), afterSlotId: s0 }))), ['stopped', 'vetoed'])
  assert.equal(c.launches(), 1)
})

test('CLI: 기본 꺼짐, 실행 인자에 프롬프트·명령 필드 없음, 권한 완화 플래그 없음', () => {
  const r = spawnSync(process.execPath, [path.join(__dirname, 'autopilot.cjs'), 'run', '--root', '/tmp/x', '--project', 'MC', '--after-slot', 'MC-SLOT-20261214-zz01'], { encoding: 'utf8', env: { ...process.env, [A.ENABLE_ENV]: '' } })
  assert.equal(r.status, 2); assert.equal(JSON.parse(r.stdout).status, 'disabled')
  const r2 = spawnSync(process.execPath, [path.join(__dirname, 'autopilot.cjs'), 'run', '--root', '/tmp/x', '--project', 'MC', '--prompt', 'rm -rf /'], { encoding: 'utf8', env: { ...process.env, [A.ENABLE_ENV]: '1' } })
  assert.notEqual(r2.status, 0)
  const av = A.claudeArgv(A.CATALOG['mc-noop-ack-v1'], uuid()); const argv = av.join(' ')
  assert.ok(!/dangerously|bypass|--bare|--safe-mode|--resume|--continue|acceptEdits/.test(argv))
  assert.ok(/--output-format stream-json/.test(argv)); assert.equal(av[av.indexOf('--tools') + 1], '')
  assert.equal(A.bind({ root: '/tmp/x', project: 'AIV', taskId: 'T', specId: 'mc-noop-ack-v1' }).reason, 'project-not-allowed')
  assert.equal(A.bind({ root: '/tmp/x', project: 'MC', taskId: 'T', specId: 'free-text' }).reason, 'spec-not-allowed')
})
