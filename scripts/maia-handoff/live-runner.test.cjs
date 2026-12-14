// node --test scripts/maia-handoff/live-runner.test.cjs — 합성 저장소·임시 폴더·가짜 Claude(fixtures/fake-claude-summary.cjs)만. 실제 Claude·발송·systemd 없음.
'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs'); const os = require('os'); const path = require('path'); const crypto = require('crypto')
const { spawnSync } = require('child_process')
const L = require('./live-runner.cjs')

const FAKE = path.join(__dirname, 'fixtures', 'fake-claude-summary.cjs')
fs.chmodSync(FAKE, 0o755)
const TMP = []
test.after(() => { for (const d of TMP) fs.rmSync(d, { recursive: true, force: true }) })
const tmp = (p) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), p)); TMP.push(d); return fs.realpathSync(d) }
const g = (d, ...a) => spawnSync('git', ['-C', d, ...a], { encoding: 'utf8' })
const KIND = 'mc-verify-summary-v1'
function repo() {
  const d = tmp('maia-lr-repo-')
  g(d, 'init', '-q')
  fs.writeFileSync(path.join(d, 'f'), 'a'); fs.writeFileSync(path.join(d, 'a.cjs'), 'module.exports = 1\n')
  fs.writeFileSync(path.join(d, 't.test.cjs'), "require('node:test')('ok', () => {})\n")
  fs.writeFileSync(path.join(d, 'bad.test.cjs'), "require('node:test')('bad', () => { throw new Error('x') })\n")
  g(d, 'add', '.'); g(d, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '-m', 'c')
  return d
}
function ctx() {
  const c = { repo: repo(), base: tmp('maia-lr-base-'), owner: tmp('maia-lr-owner-'), tx: tmp('maia-lr-tx-'), cnt: path.join(tmp('maia-lr-cnt-'), 'n') }
  c.opt = (mode, extra) => ({ base: c.base, hostname: 'H', allowedHosts: ['H'], allowedRepos: [c.repo], claudeBin: FAKE, execTranscriptsDir: c.tx,
    ownerDirs: [c.owner], windowsUsersDir: null, checksOverride: { syntax: ['a.cjs'], tests: ['t.test.cjs'] }, startTimeoutMs: 4000, runTimeoutMs: 15000,
    env: { ...process.env, FAKE_MODE: mode || 'ok', FAKE_COUNT: c.cnt }, ...(extra || {}) })
  c.launches = () => { try { return fs.readFileSync(c.cnt, 'utf8').length } catch (e) { return 0 } }
  c.approve = (extra) => L.approve({ base: c.base, kind: KIND, repo: c.repo, allowedRepos: [c.repo], allowedHosts: ['H'], hostname: 'H', ...(extra || {}) })
  c.p = L.paths(c.base)
  c.outcome = (id) => JSON.parse(fs.readFileSync(path.join(c.p.outcomes, id + '.json'), 'utf8'))
  c.logText = () => fs.readdirSync(c.p.log).map((n) => fs.readFileSync(path.join(c.p.log, n), 'utf8')).join('')
  return c
}
// 첫 tick 은 대표님 세션 지문을 처음 보므로 "미확인" → 정지. 빈 큐에서 한 번 돌려 지문을 남긴다.
const prime = async (c, o) => { const r = await L.tick(o || c.opt()); assert.equal(r.status, 'idle'); return r }
// 대표님 세션 트랜스크립트(합성)
function owner(c, { sid = crypto.randomUUID(), last = 'end_turn', ageMs = 30 * 60 * 1000, tokens = 1000, lastUser = false } = {}) {
  const ts = new Date(Date.now() - ageMs - 1000).toISOString()
  const usage = { input_tokens: tokens, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 10 }
  const recs = [{ type: 'user', sessionId: sid, timestamp: ts, message: { role: 'user', content: '대표님 지시' } }]
  if (!lastUser) recs.push({ type: 'assistant', sessionId: sid, timestamp: ts, message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }], stop_reason: last, usage } })
  const f = path.join(c.owner, sid + '.jsonl'); fs.writeFileSync(f, recs.map((r) => JSON.stringify(r)).join('\n') + '\n')
  const t = (Date.now() - ageMs) / 1000; fs.utimesSync(f, t, t)
  return sid
}

test('정상: 승인 요청 1건 → 게이트 통과 → runner 검증 → 도구 0개 Claude 요약 → done; 재실행은 큐 빔(재발송 0)', async () => {
  const c = ctx(); await prime(c)
  const a = c.approve(); assert.equal(a.status, 'approved')
  const argvFile = path.join(c.base, 'argv.json'); const promptFile = path.join(c.base, 'prompt.txt')
  const r = await L.tick(c.opt('ok', { env: { ...process.env, FAKE_MODE: 'ok', FAKE_COUNT: c.cnt, FAKE_ARGV: argvFile, FAKE_PROMPT: promptFile } }))
  assert.equal(r.status, 'done', JSON.stringify(r)); assert.equal(r.verdict, 'PASS'); assert.equal(c.launches(), 1)
  const argv = JSON.parse(fs.readFileSync(argvFile, 'utf8'))
  assert.equal(argv[argv.indexOf('--tools') + 1], ''); assert.ok(argv.includes('--strict-mcp-config'))
  assert.ok(!argv.some((x) => /dangerously|bypassPermissions|--resume|--continue|--bare/.test(x)))
  // 프롬프트 = 고정 틀 + 고정 필드 증거뿐
  const prompt = fs.readFileSync(promptFile, 'utf8'); const ev = JSON.parse(prompt.slice(prompt.indexOf('EVIDENCE: ') + 10))
  assert.deepEqual(Object.keys(ev).sort(), ['commit12', 'syntax', 'task', 'tests', 'tracked_clean'])
  assert.equal(c.outcome(a.request_id).outcome, 'done')
  const res = JSON.parse(fs.readFileSync(path.join(c.p.results, a.request_id + '.json'), 'utf8'))
  assert.match(res.summary, /^MAIA-SUMMARY MC-LIVE-/); assert.equal(res.verdict, 'PASS')
  // 로그: 원문 없음(프롬프트·증거 JSON·요약 문장 없음), 착수·완료 근거는 있음
  const log = c.logText()
  assert.ok(!log.includes('EVIDENCE') && !log.includes('판정') && !log.includes('대표님 지시') && !log.includes('문법'))
  for (const e of ['"claim"', '"verify-done"', '"started"', '"done"']) assert.ok(log.includes(e), e)
  const again = await L.tick(c.opt()); assert.equal(again.status, 'idle'); assert.equal(c.launches(), 1)
})

test('검증 실패 증거 → 판정 FAIL 요약도 형식이 맞으면 done(verdict FAIL)', async () => {
  const c = ctx(); await prime(c); const a = c.approve()
  const r = await L.tick(c.opt('ok', { checksOverride: { syntax: ['a.cjs'], tests: ['bad.test.cjs'] } }))
  assert.equal(r.status, 'done'); assert.equal(r.verdict, 'FAIL'); assert.equal(c.outcome(a.request_id).verdict, 'FAIL')
})

test('중복: 동시 tick 2개 → 기동 1; claim 만 남은(중단) 요청은 재발송 없이 실패 기록', async () => {
  const c = ctx(); await prime(c); c.approve()
  const [x, y] = await Promise.all([L.tick(c.opt()), L.tick(c.opt())])
  assert.deepEqual([x.status, y.status].sort(), ['done', 'held']); assert.equal(c.launches(), 1)
  const b = c.approve()
  fs.writeFileSync(path.join(c.p.claims, b.request_id + '.json'), JSON.stringify({ request_id: b.request_id })) // 발송 직후 죽은 상황
  const r = await L.tick(c.opt()); assert.equal(r.status, 'idle'); assert.equal(c.launches(), 1)
  assert.equal(c.outcome(b.request_id).reason, 'interrupted-unconfirmed')
})

test('승인 변경·만료·범위 밖은 Claude 실행 0 (변조·kind·TTL·미래 승인·HEAD 이동·추적 변경)', async () => {
  const c = ctx(); await prime(c)
  const q = (id) => path.join(c.p.queue, id + '.json')
  const a = c.approve(); const r1 = JSON.parse(fs.readFileSync(q(a.request_id), 'utf8')); r1.kind = 'other'; fs.writeFileSync(q(a.request_id), JSON.stringify(r1))
  const b = c.approve({ ttlMin: 1, now: () => Date.now() - 2 * 60000 })
  assert.equal(c.approve({ ttlMin: 5000 }).status, 'rejected')
  const d = c.approve(); const r4 = JSON.parse(fs.readFileSync(q(d.request_id), 'utf8')); r4.extra = 1; fs.writeFileSync(q(d.request_id), JSON.stringify(r4))
  const e = c.approve({ now: () => Date.now() + 60 * 60000 })
  let r = await L.tick(c.opt())
  assert.equal(c.outcome(a.request_id).reason, 'request-changed'); assert.equal(c.outcome(b.request_id).outcome, 'expired')
  assert.equal(c.outcome(d.request_id).reason, 'fields'); assert.equal(c.outcome(e.request_id).reason, 'approved-in-future')
  assert.equal(r.status, 'idle'); assert.equal(c.launches(), 0)
  // 추적 파일 변경 중 → 보류(요청 유지), 되돌리면 진행 가능 상태
  const f = c.approve(); fs.writeFileSync(path.join(c.repo, 'f'), 'dirty')
  r = await L.tick(c.opt()); assert.equal(r.reason, 'repo-tracked-dirty'); assert.equal(c.launches(), 0)
  g(c.repo, 'checkout', '--', 'f')
  // HEAD 이동 → 그 요청은 끝(commit-moved)
  fs.writeFileSync(path.join(c.repo, 'g'), 'x'); g(c.repo, 'add', 'g'); g(c.repo, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '-m', 'd')
  r = await L.tick(c.opt()); assert.equal(r.reason, 'commit-moved'); assert.equal(c.outcome(f.request_id).reason, 'commit-moved'); assert.equal(c.launches(), 0)
  // 다른 호스트
  const h = await L.tick(c.opt('ok', { hostname: 'X' })); assert.equal(h.reason, 'host-not-allowed')
  // 승인 전 철회
  const v = c.approve(); assert.equal(L.revoke({ base: c.base, requestId: v.request_id }).status, 'revoked')
  r = await L.tick(c.opt()); assert.equal(r.status, 'idle'); assert.equal(c.launches(), 0)
})

test('대표님 우선: 최근 활동·진행 중·권한 대기·≥60%·측정 불가·세션 바뀜이면 기동 0', async () => {
  const cases = [
    [{ ageMs: 60 * 1000 }, 'owner-active'],
    [{ lastUser: true }, 'owner-in-progress'],
    [{ last: 'tool_use' }, 'owner-permission-wait'],
    [{ last: 'max_tokens' }, 'owner-state-unknown'],
    [{ tokens: 150000 }, 'owner-context-60'],
  ]
  for (const [o, reason] of cases) {
    const c = ctx(); owner(c, o); await prime(c); c.approve()
    const r = await L.tick(c.opt()); assert.equal(r.reason, reason, JSON.stringify(o)); assert.equal(c.launches(), 0)
  }
  // 측정 불가: 폴더 못 읽음 / Windows 쪽 못 읽음
  const c = ctx(); await prime(c); c.approve()
  assert.equal((await L.tick(c.opt('ok', { ownerDirs: [path.join(c.owner, 'nope')] }))).reason, 'owner-unmeasurable')
  assert.equal((await L.tick(c.opt('ok', { windowsUsersDir: path.join(c.owner, 'no-users') }))).reason, 'owner-unmeasurable')
  assert.equal(c.launches(), 0)
  // 세션 바뀜: 새 대표님 세션이 생기면 그 tick 은 미확인 → 정지, 다음 tick 에 같은 상태가 확인되면 진행
  owner(c, {})
  assert.equal((await L.tick(c.opt())).reason, 'owner-session-changed'); assert.equal(c.launches(), 0)
  assert.equal((await L.tick(c.opt())).status, 'done'); assert.equal(c.launches(), 1)
  // runner 자신의 실행 세션(방금 기록이 생긴 것)은 대표님 세션으로 치지 않는다
  for (const sid of fs.readdirSync(c.p.execSessions)) fs.writeFileSync(path.join(c.owner, sid + '.jsonl'), '{}\n')
  const r = await L.tick(c.opt()); assert.equal(r.status, 'idle'); assert.equal(r.gate, 'owner-idle')
  fs.writeFileSync(path.join(c.owner, crypto.randomUUID() + '.jsonl'), '{}\n') // 대조군: 다른 세션의 새 기록은 활동으로 본다
  c.approve(); assert.equal((await L.tick(c.opt())).reason, 'owner-active')
})

test('첫 tick(지문 없음)은 요청이 있어도 미확인 정지', async () => {
  const c = ctx(); c.approve()
  assert.equal((await L.tick(c.opt())).reason, 'owner-session-unconfirmed'); assert.equal(c.launches(), 0)
  assert.equal((await L.tick(c.opt())).status, 'done')
})

test('시계: 직전 tick 보다 크게 뒤로 가면 정지, 이 상태에선 기동 0', async () => {
  const c = ctx(); await prime(c); c.approve()
  const st = JSON.parse(fs.readFileSync(c.p.state, 'utf8')); st.last_tick_at = new Date(Date.now() + 60 * 60000).toISOString().slice(0, 19) + 'Z'; fs.writeFileSync(c.p.state, JSON.stringify(st))
  assert.equal((await L.tick(c.opt())).reason, 'clock-regressed'); assert.equal(c.launches(), 0)
})

test('타임아웃·실패: 재발송 0, 이유 기록, 연속 2회 실패 → HALT → 이후 tick 은 아무것도 안 함', async () => {
  const c = ctx(); await prime(c)
  const a = c.approve()
  const r = await L.tick(c.opt('hang', { startTimeoutMs: 800 }))
  assert.equal(r.status, 'failed'); assert.equal(r.reason, 'start-timeout'); assert.equal(c.outcome(a.request_id).reason, 'start-timeout')
  assert.equal((await L.tick(c.opt())).status, 'idle'); assert.equal(c.launches(), 1) // 같은 요청 재발송 없음
  c.approve()
  assert.equal((await L.tick(c.opt('wrong-verdict'))).reason, 'summary-verdict')
  assert.ok(fs.existsSync(c.p.halt))
  c.approve()
  assert.equal((await L.tick(c.opt())).status, 'halted'); assert.equal(c.launches(), 2)
  assert.equal(L.status({ base: c.base }).halt, true)
})

test('실패 형태별 이유: 다른 ID·도구 부여·오류 결과·형식 초과·저장소 변경 (각각 재발송 0)', async () => {
  for (const [mode, reason] of [['other-id', 'start-output-mismatch'], ['tools', 'start-tools-mismatch'], ['error-result', 'result-not-ok'], ['chatty', 'summary-format'], ['modify', 'repo-changed-during-claude']]) {
    const c = ctx(); await prime(c); const a = c.approve()
    const r = await L.tick(c.opt(mode)); assert.equal(r.reason, reason, mode); assert.equal(c.outcome(a.request_id).reason, reason)
    assert.equal((await L.tick(c.opt())).status, 'idle'); assert.equal(c.launches(), 1)
  }
})

test('상한·kill switch: 하루 상한, KILL 이면 아무것도 안 함', async () => {
  const c = ctx(); await prime(c)
  for (let i = 0; i < L.LIMITS.MAX_DAILY_RUNS; i++) { c.approve(); assert.equal((await L.tick(c.opt())).status, 'done') }
  c.approve(); assert.equal((await L.tick(c.opt())).reason, 'daily-cap'); assert.equal(c.launches(), L.LIMITS.MAX_DAILY_RUNS)
  fs.writeFileSync(c.p.kill, '')
  assert.equal((await L.tick(c.opt())).status, 'killed')
})

test('CLI: 스위치 없으면 tick 아무것도 안 함(종료 2), approve 는 owner 스위치 필요', () => {
  const env = { ...process.env }; delete env.MAIA_LIVE_RUNNER_ENABLE; delete env.MAIA_LIVE_APPROVE
  const f = path.join(__dirname, 'live-runner.cjs')
  let r = spawnSync(process.execPath, [f, 'tick'], { env, encoding: 'utf8' }); assert.equal(r.status, 2); assert.match(r.stdout, /disabled/)
  r = spawnSync(process.execPath, [f, 'approve', '--kind', KIND], { env, encoding: 'utf8' }); assert.equal(r.status, 2)
  r = spawnSync(process.execPath, [f, 'approve', '--kind', 'x'], { env: { ...env, MAIA_LIVE_APPROVE: 'owner' }, encoding: 'utf8' }); assert.equal(r.status, 4)
})

test('정적 경계: 코드·unit 파일에 금지 경로 없음, 타이머는 놓친 실행을 몰아 돌리지 않음', () => {
  const src = fs.readFileSync(path.join(__dirname, 'live-runner.cjs'), 'utf8')
  for (const bad of [/dangerously/, /bypassPermissions/, /'push'/, /\bgh\b\s/, /wrangler/, /sqlite/i, /--resume/, /shell:\s*true/, /execSync\(/]) assert.ok(!bad.test(src), String(bad))
  const unitDir = path.join(__dirname, '..', '..', 'ops', 'systemd-user')
  const svc = fs.readFileSync(path.join(unitDir, 'maia-live-runner.service'), 'utf8'); const tmr = fs.readFileSync(path.join(unitDir, 'maia-live-runner.timer'), 'utf8')
  assert.match(svc, /^Type=oneshot$/m); assert.match(svc, /live-runner\.cjs tick$/m); assert.match(svc, /^Environment=MAIA_LIVE_RUNNER_ENABLE=1$/m)
  assert.ok(!/MAIA_LIVE_APPROVE/.test(svc)); assert.ok(!/Persistent=true/.test(tmr)); assert.match(tmr, /^OnUnitInactiveSec=/m)
})
