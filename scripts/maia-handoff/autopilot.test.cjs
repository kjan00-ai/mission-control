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
    assert.equal(ev.task_id, t[i].task); assert.equal(ev.exec_session_id, t[i].sid); assert.equal(ev.source, 'claude-cli-stream-json-first-output'); assert.equal(ev.output_kind, 'ack-exact'); assert.ok(ev.init_observed_at)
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

for (const [mode, reason] of [['missing-init', 'start-output-before-init'], ['output-before-init', 'start-output-before-init'], ['init-only', 'start-no-output'], ['no-output', 'start-no-output'], ['other-id', 'start-output-mismatch'], ['fake-session', 'start-session-mismatch'], ['foreign-first', 'start-session-mismatch'], ['init-no-session', 'start-session-mismatch'], ['wrong-cwd', 'start-cwd-mismatch'], ['tools', 'start-tools-mismatch']]) {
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

test('init 뒤 텍스트 없는 출력만(상태 불명) → 착수 아님, start-timeout, 재발송 없음', async () => {
  const c = ctx(); const t = chain(c, 1)
  assert.equal((await A.seed({ ...c.opt(), taskId: t[0].task })).status, 'started')
  const r = await A.run({ ...c.opt('empty-output', { startTimeoutMs: 600 }), afterSlotId: t[0].slot })
  assert.deepEqual([r.status, r.reason], ['start-failed', 'start-timeout'])
  const f = readJ(ep(c, r.link_id).failed); assert.equal(f.init_seen, true); assert.ok(f.trace.some((x) => x.t === 'assistant'))
  assert.ok(!fs.existsSync(ep(c, r.link_id).started))
  assert.equal((await A.run({ ...c.opt(), afterSlotId: t[0].slot })).reason, 'do-not-resend')
  assert.equal(c.launches(), 2)
})

test('출력 판정: ACK 정확 일치·작업 ID 포함만 착수, 다른 ACK·다른 ID·빈 텍스트는 아님', () => {
  const ack = 'MAIA-ACK MC-A-1'
  assert.equal(A.judgeOutput(ack, 'MC-A-1', ack), 'ack-exact')
  assert.equal(A.judgeOutput('작업 MC-A-1 시작', 'MC-A-1', ack), 'task-id')
  assert.equal(A.judgeOutput('MAIA-ACK MC-A-2', 'MC-A-1', ack), 'mismatch')
  assert.equal(A.judgeOutput('MC-A-10 시작', 'MC-A-1', ack), 'mismatch')
  assert.equal(A.judgeOutput('MC-A-1 그리고 MAIA-ACK MC-A-2', 'MC-A-1', ack), 'mismatch')
  assert.equal(A.judgeOutput('  ', 'MC-A-1', ack), null)
})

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

// ---- 한 명령 안의 자동 반복(chain) ----
const chainOpt = (c, mode, extra) => ({ ...c.opt(mode), ...(extra || {}) })
test('chain: T0 완료 → T1 실제 출력 착수·완료 → T2 실제 출력 착수·완료, 사람 개입 없이 한 명령, 끝 = queue-empty', async () => {
  const c = ctx(); const t = chain(c, 2)
  assert.equal((await A.seed({ ...c.opt(), taskId: t[0].task })).status, 'started')
  const r = await A.chain({ ...chainOpt(c), afterSlotId: t[0].slot })
  assert.equal(r.status, 'chain-ended'); assert.equal(r.reason, 'queue-empty', JSON.stringify(r))
  assert.deepEqual(r.planned, [t[1].task, t[2].task])
  assert.deepEqual(r.steps.map((x) => [x.task_id, x.status, x.started_kind, x.completion, x.exec_session_id]), [[t[1].task, 'started', 'ack-exact', 'published', t[1].sid], [t[2].task, 'started', 'ack-exact', 'published', t[2].sid]])
  assert.equal(c.launches(), 3)
  // 같은 명령 재실행 = 재발송 0
  const again = await A.chain({ ...chainOpt(c), afterSlotId: t[0].slot })
  assert.equal(again.reason, 'already-started'); assert.equal(c.launches(), 3)
  // 기록 남김
  assert.ok(fs.readdirSync(path.join(B.areaDir(c.root, 'test', 'MC'), 'next', 'chains')).length >= 1)
})

test('chain: 시작 뒤 등록된 작업은 따르지 않음(snapshot-end), 단계 상한(max-steps)', async () => {
  let c = ctx(); let t = chain(c, 1)
  assert.equal((await A.seed({ ...c.opt(), taskId: t[0].task })).status, 'started')
  const late = { task: 'T-LATE-' + n, sid: uuid(), slot: slot() }
  const r = await A.chain({ ...chainOpt(c), afterSlotId: t[0].slot, beforeSend: () => {
    N.register({ root: c.root, project: 'MC', nextTaskId: late.task, afterSlotId: t[1].slot, sessionId: t[1].sid, commit: c.R.sha, approvalRef: 'mock-late', nowMs: Date.now() - 1000 })
    A.bind(c.bindOpt({ taskId: late.task, execSessionId: late.sid, stepSlotId: late.slot })) } })
  assert.equal(r.reason, 'snapshot-end'); assert.equal(r.steps.length, 1); assert.equal(c.launches(), 2)
  c = ctx(); t = chain(c, 3)
  assert.equal((await A.seed({ ...c.opt(), taskId: t[0].task })).status, 'started')
  const m = await A.chain({ ...chainOpt(c), afterSlotId: t[0].slot, maxSteps: 2 })
  assert.equal(m.reason, 'max-steps', JSON.stringify(m.steps)); assert.equal(m.steps.length, 2); assert.equal(c.launches(), 3)
  assert.equal((await A.chain({ ...chainOpt(c), afterSlotId: t[0].slot, maxSteps: 99 })).max_steps, A.CHAIN_MAX_STEPS)
})

// ---- Dec14 회귀: 'max-steps' 기대인데 held:newer-session ----
// 원인: 세션 게이트는 트랜스크립트 파일 수정 시각(벽시계)으로 "더 최신 세션"을 고른다. 사슬 2단계(T1 → T2)에서 이미 끝난 T0(seed) 파일의 수정 시각이
// T1 보다 같거나 늦게 찍히면(WSL 벽시계 역행, 같은 coarse 시각 + 디렉터리 순서) T0 가 '더 최신'으로 뽑혀 자기 사슬의 선행 세션 때문에 보류됐다.
// 아래는 T0 수정 시각을 미래로 옮겨 그 상황을 결정적으로 만든다(수정 전 코드에서는 항상 held:newer-session).
const FUT = () => { const t = new Date(Date.now() + 5000); return t }
const finFile = (c, sid) => path.join(B.areaDir(c.root, 'test', 'MC'), 'next', 'exec-finished', sid + '.json')
async function afterT1(len) {
  const c = ctx(); const t = chain(c, len || 2)
  assert.equal((await A.seed({ ...c.opt(), taskId: t[0].task })).status, 'started')
  const r1 = await A.run({ ...c.opt(), afterSlotId: t[0].slot }); assert.equal(r1.status, 'started', JSON.stringify(r1))
  const f0 = path.join(c.tx, t[0].sid + '.jsonl'); const f = FUT(); fs.utimesSync(f0, f, f)
  assert.ok(fs.statSync(f0).mtimeMs > fs.statSync(path.join(c.tx, t[1].sid + '.jsonl')).mtimeMs, '선행의 선행(T0)이 수정 시각상 더 최신')
  return { c, t, f0 }
}
test('Dec14 회귀: 끝난 자기 선행 세션(T0)의 수정 시각이 더 늦어도 다음 단계는 기동(종료 지문과 바이트 단위 일치일 때만)', async () => {
  const { c, t } = await afterT1()
  const fin = readJ(finFile(c, t[0].sid)); assert.equal(fin.exec_session_id, t[0].sid); assert.equal(fin.task_id, t[0].task); assert.match(fin.sha256, /^[0-9a-f]{64}$/)
  assert.deepEqual(Object.keys(A.settledAncestors(c.root, 'MC', t[2].task)), [t[0].sid]) // 확인 대상 T1 자신은 들어가지 않는다
  const r = await A.run({ ...c.opt(), afterSlotId: t[1].slot })
  assert.equal(r.status, 'started', JSON.stringify(r)); assert.equal(r.task_id, t[2].task); assert.equal(c.launches(), 3)
})
test('Dec14 회귀(보호 유지): 끝난 뒤 T0 내용이 바뀜·지문 없음·지문 위조·사슬 밖 다른 최신 세션 → 그대로 held:newer-session, 기동 0', async () => {
  const held = async (x, newer) => { const r = await A.run({ ...x.c.opt(), afterSlotId: x.t[1].slot }); assert.deepEqual([r.status, r.reason, r.newer], ['held', 'newer-session', newer], JSON.stringify(r)); assert.equal(x.c.launches(), 2) }
  let x = await afterT1() // 사람이 끝난 T0 를 재개(한 줄 추가)
  fs.appendFileSync(x.f0, JSON.stringify({ type: 'user', message: { role: 'user', content: '대표님 재개' }, timestamp: new Date().toISOString(), sessionId: x.t[0].sid }) + '\n'); { const f = FUT(); fs.utimesSync(x.f0, f, f) }
  await held(x, x.t[0].sid)
  x = await afterT1(); fs.unlinkSync(finFile(x.c, x.t[0].sid)); await held(x, x.t[0].sid) // 근거 없음
  x = await afterT1(); { const ff = finFile(x.c, x.t[0].sid); const j = readJ(ff); j.sha256 = 'f'.repeat(64); fs.writeFileSync(ff, JSON.stringify(j)) } await held(x, x.t[0].sid) // 지문 불일치
  x = await afterT1(); { const ff = finFile(x.c, x.t[0].sid); const j = readJ(ff); j.extra = 1; fs.writeFileSync(ff, JSON.stringify(j)) } await held(x, x.t[0].sid) // 형식 위반(필드 추가)
  x = await afterT1(); { const ff = finFile(x.c, x.t[0].sid); const j = readJ(ff); j.task_id = x.t[1].task; fs.writeFileSync(ff, JSON.stringify(j)) } await held(x, x.t[0].sid) // 다른 작업 바인딩
  x = await afterT1(); const other = uuid(); { const f = path.join(x.c.tx, other + '.jsonl'); fs.writeFileSync(f, '{}\n'); const ft = new Date(Date.now() + 9000); fs.utimesSync(f, ft, ft) }
  await held(x, other) // 사슬 밖 세션(대표님 새 세션 등)은 절대 빼지 않는다
})
test('Dec14 회귀(chain): T0 수정 시각이 늦어도 max-steps 로 끝남(결정적)', async () => {
  const c = ctx(); const t = chain(c, 3)
  assert.equal((await A.seed({ ...c.opt(), taskId: t[0].task })).status, 'started')
  const f0 = path.join(c.tx, t[0].sid + '.jsonl'); const f = FUT(); fs.utimesSync(f0, f, f)
  const m = await A.chain({ ...chainOpt(c), afterSlotId: t[0].slot, maxSteps: 2 })
  assert.equal(m.reason, 'max-steps', JSON.stringify(m.steps)); assert.equal(m.steps.length, 2); assert.equal(c.launches(), 3)
})

test('chain: 중간 단계 미착수(init 만) → start-failed 로 끝, 다음 단계 없음, 재실행해도 재발송 0', async () => {
  const c = ctx(); const t = chain(c, 2)
  assert.equal((await A.seed({ ...c.opt(), taskId: t[0].task })).status, 'started')
  const o = chainOpt(c); o.env.FAKE_MODE_BY_TASK = JSON.stringify({ [t[2].task]: 'init-only' })
  const r = await A.chain({ ...o, afterSlotId: t[0].slot })
  assert.equal(r.reason, 'start-failed:start-no-output'); assert.equal(r.steps.length, 2); assert.equal(c.launches(), 3)
  const again = await A.chain({ ...chainOpt(c), afterSlotId: t[1].slot })
  assert.equal(again.reason, 'held:do-not-resend'); assert.equal(c.launches(), 3)
})

test('chain: 보류(대표님 직접 지시)·취소(파일·신호)·시간 상한·큐 빔·동시 chain', async () => {
  // 직접 지시: T1 실행 뒤 T1 세션에 사람 지시 → chain 은 T2 로 넘어가지 않음
  let c, t, r
  c = ctx(); t = chain(c, 2)
  assert.equal((await A.seed({ ...c.opt(), taskId: t[0].task })).status, 'started')
  const o = chainOpt(c); o.env.FAKE_MODE_BY_TASK = '{}'
  const realRun = await A.run({ ...o, afterSlotId: t[0].slot }); assert.equal(realRun.status, 'started')
  const f = path.join(c.tx, t[1].sid + '.jsonl')
  fs.appendFileSync(f, JSON.stringify({ type: 'user', message: { role: 'user', content: '대표님 직접 지시' }, timestamp: new Date(Date.now() + 2000).toISOString(), sessionId: t[1].sid }) + '\n' +
    JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } }, timestamp: new Date(Date.now() + 3000).toISOString(), sessionId: t[1].sid }) + '\n')
  r = await A.chain({ ...chainOpt(c), afterSlotId: t[1].slot })
  assert.equal(r.reason, 'held:user-directed'); assert.equal(c.launches(), 2)
  // 취소 파일: 1단계 뒤 멈춤
  c = ctx(); t = chain(c, 2)
  assert.equal((await A.seed({ ...c.opt(), taskId: t[0].task })).status, 'started')
  r = await A.chain({ ...chainOpt(c), afterSlotId: t[0].slot, beforeSend: () => A.cancel(c.root, 'MC') })
  assert.equal(r.reason, 'cancelled'); assert.equal(r.steps.length, 1); assert.equal(c.launches(), 2)
  // 취소 신호: 진행 중 단계(출력 전)를 미착수로 끝냄
  c = ctx(); t = chain(c, 1)
  assert.equal((await A.seed({ ...c.opt(), taskId: t[0].task })).status, 'started')
  const sig = { cancelled: false, onCancel: null }
  setTimeout(() => { sig.cancelled = true; if (sig.onCancel) sig.onCancel() }, 500)
  r = await A.chain({ ...chainOpt(c, 'hang'), afterSlotId: t[0].slot, cancelSignal: sig })
  assert.equal(r.reason, 'start-failed:cancelled-before-start'); assert.equal(N.linkState(c.root, 'MC', r.steps[0].link_id).state, 'sent-unconfirmed')
  // 시간 상한
  c = ctx(); t = chain(c, 1)
  assert.equal((await A.seed({ ...c.opt(), taskId: t[0].task })).status, 'started')
  r = await A.chain({ ...chainOpt(c), afterSlotId: t[0].slot, maxSec: 5 })
  assert.equal(r.reason, 'chain-timeout'); assert.equal(r.steps.length, 0); assert.equal(c.launches(), 1)
  // 큐 빔
  r = await A.chain({ ...chainOpt(c), afterSlotId: t[1].slot })
  assert.deepEqual([r.reason, r.steps.length], ['queue-empty', 0])
  // 동시 chain 2개 → 하나는 concurrent-chain, 기동은 1단계분만
  c = ctx(); t = chain(c, 1)
  assert.equal((await A.seed({ ...c.opt(), taskId: t[0].task })).status, 'started')
  const oo = chainOpt(c); oo.env.FAKE_DELAY_MS = '300'
  const rs = await Promise.all([A.chain({ ...oo, afterSlotId: t[0].slot }), A.chain({ ...oo, afterSlotId: t[0].slot })])
  assert.deepEqual(rs.map((x) => x.reason || x.status).sort(), ['concurrent-chain', 'queue-empty'].sort())
  assert.equal(c.launches(), 2)
})

test('chain: 스냅숏 뒤 등록 파일이 바뀌어 다른 작업을 가리키면 따르지 않음(held:chain-changed)', async () => {
  const c = ctx(); const t = chain(c, 2)
  assert.equal((await A.seed({ ...c.opt(), taskId: t[0].task })).status, 'started')
  const nextDir = path.join(B.areaDir(c.root, 'test', 'MC'), 'next')
  const r = await A.chain({ ...chainOpt(c), afterSlotId: t[0].slot, beforeSend: () => {
    if (fs.existsSync(path.join(nextDir, 'reg', 'T-SWAP.json'))) return
    const reg = readJ(path.join(nextDir, 'reg', t[2].task + '.json')); reg.next_task_id = 'T-SWAP'
    fs.writeFileSync(path.join(nextDir, 'reg', 'T-SWAP.json'), JSON.stringify(reg))
    B.recordApproval(c.root, 'test', 'MC', 'task', 'T-SWAP', 'approved', 'mock-swap', Date.now())
    A.bind(c.bindOpt({ taskId: 'T-SWAP', execSessionId: uuid(), stepSlotId: slot() }))
    fs.writeFileSync(path.join(nextDir, 'reg-by-slot', t[1].slot + '.json'), JSON.stringify({ next_task_id: 'T-SWAP' }))
  } })
  assert.equal(r.reason, 'held:chain-changed', JSON.stringify(r.steps)); assert.equal(r.steps.length, 2); assert.equal(c.launches(), 2)
})

test('chain: 단계가 저장소를 바꾸면 완료 게시 없이 그 자리에서 끝(completion-not-published), 다음 단계 기동 0', async () => {
  const c = ctx(); const t = chain(c, 2)
  assert.equal((await A.seed({ ...c.opt(), taskId: t[0].task })).status, 'started')
  const o = chainOpt(c); o.env.FAKE_MODE_BY_TASK = JSON.stringify({ [t[1].task]: 'modify' })
  const r = await A.chain({ ...o, afterSlotId: t[0].slot })
  assert.equal(r.reason, 'completion-not-published', JSON.stringify(r.steps)); assert.equal(r.steps.length, 1); assert.equal(r.steps[0].outcome, 'repo-changed'); assert.equal(c.launches(), 2)
})

test('시계가 뒤로 움직여도 완료 게시가 stale-event 로 거부되지 않음', async () => {
  const c = ctx(); const t = chain(c, 1)
  let k = 0; const base = Date.now() // 호출마다 2초씩 뒤로 가는 시계
  const r = await A.seed({ ...c.opt(), taskId: t[0].task, now: () => base - 2000 * (k++) })
  assert.equal(r.status, 'started'); assert.equal(r.completion.status, 'published', JSON.stringify(r.completion))
})
