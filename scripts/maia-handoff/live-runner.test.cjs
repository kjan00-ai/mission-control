// node --test scripts/maia-handoff/live-runner.test.cjs — 합성 저장소·임시 폴더·가짜 Claude(fixtures/fake-claude-summary.cjs)·합성 워렌 승인만. 실제 Claude·발송·systemd 없음.
'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs'); const os = require('os'); const path = require('path'); const crypto = require('crypto')
const { spawnSync } = require('child_process')
const L = require('./live-runner.cjs')
const G = require('./live-guard.cjs')

const FAKE = path.join(__dirname, 'fixtures', 'fake-claude-summary.cjs')
fs.chmodSync(FAKE, 0o755)
const TMP = []
test.after(() => { for (const d of TMP) fs.rmSync(d, { recursive: true, force: true }) })
const tmp = (p) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), p)); TMP.push(d); return fs.realpathSync(d) }
const g = (d, ...a) => spawnSync('git', ['-C', d, ...a], { encoding: 'utf8' })
const commit = (d, m) => { g(d, 'add', '.'); g(d, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '-m', m) }
const KIND = 'mc-verify-summary-v1'
const NS = 'pid:[4026530002]'
const PIN_FILES = ['a.cjs', G.OWNER_EVIDENCE_REL]

function ctx(opts) {
  const c = { repo: tmp('maia-lr-repo-'), base: tmp('maia-lr-base-'), own: tmp('maia-lr-owner-'), tx: tmp('maia-lr-tx-'), warren: tmp('maia-lr-warren-'), cnt: path.join(tmp('maia-lr-cnt-'), 'n'), live: {} }
  c.paths = { wslRegistry: path.join(c.own, 'reg'), winRegistry: path.join(c.own, 'winreg'), transcriptDirs: [path.join(c.own, 'tx')], wslMcCwds: [c.repo], winMcCwds: [], mcNames: ['MC_DESKTOP'] }
  for (const d of [c.paths.wslRegistry, c.paths.winRegistry, c.paths.transcriptDirs[0]]) fs.mkdirSync(d, { recursive: true })
  g(c.repo, 'init', '-q')
  fs.writeFileSync(path.join(c.repo, 'f'), 'a'); fs.writeFileSync(path.join(c.repo, 'a.cjs'), 'module.exports = 1\n')
  fs.writeFileSync(path.join(c.repo, 't.test.cjs'), "require('node:test')('ok', () => {})\n")
  fs.writeFileSync(path.join(c.repo, 'bad.test.cjs'), "require('node:test')('bad', () => { throw new Error('x') })\n")
  // 시험 중 pin 파일을 바꾸는 시험 / 대표님 세션 기록을 새로 만드는 시험 (해당 시험에서만 checksOverride 로 고른다)
  fs.writeFileSync(path.join(c.repo, 'mut.test.cjs'), `require('node:test')('mut', () => { require('fs').appendFileSync(${JSON.stringify(path.join(c.repo, 'a.cjs'))}, '//x\\n') })\n`)
  fs.writeFileSync(path.join(c.repo, 'owner.test.cjs'), `require('node:test')('own', () => { require('fs').writeFileSync(${JSON.stringify(path.join(c.paths.transcriptDirs[0], '11111111-1111-4111-8111-111111111111.jsonl'))}, '{}\\n') })\n`)
  c.evidence = (date) => ({ authority: 'owner-direct', forbidden: ['github-push-pr-merge'], host: 'H', kinds: [KIND], max_daily_runs: 4, project: 'MC', repo: c.repo, requires: ['warren-approval-same-commit-and-manifest'],
    schema: 'maia.live-owner-scope.v1', source_instructions: ['test'], tz: 'Asia/Seoul', valid_date: date || G.kstDate(Date.now()) })
  fs.mkdirSync(path.join(c.repo, path.dirname(G.OWNER_EVIDENCE_REL)), { recursive: true })
  fs.writeFileSync(path.join(c.repo, G.OWNER_EVIDENCE_REL), JSON.stringify((opts && opts.evidence) || c.evidence()))
  commit(c.repo, 'c')
  c.head = () => g(c.repo, 'rev-parse', 'HEAD').stdout.trim()
  fs.writeFileSync(path.join(c.warren, 'review-l2.md'), '# l2\n')
  c.warrenRec = (over) => {
    const m = G.manifest(c.repo, PIN_FILES); const ow = G.sha(fs.readFileSync(path.join(c.repo, G.OWNER_EVIDENCE_REL)))
    return { approved_at: new Date(Date.now() - 60e3).toISOString(), exec_commit: c.head(), host: 'H', kinds: [KIND], manifest_sha: m.manifest_sha, owner_evidence_sha: ow, project: 'MC', repo: c.repo,
      review_refs: ['review-l2.md'], reviewer: 'warren', schema: 'maia.live-warren-approval.v1', valid_until: new Date(Date.now() + 24 * 3600e3).toISOString(), verdict: 'approved', ...(over || {}) }
  }
  c.writeWarren = (over) => fs.writeFileSync(G.warrenFile(c.warren, c.head()), JSON.stringify(c.warrenRec(over)))
  c.common = { base: c.base, hostname: 'H', allowedHosts: ['H'], allowedRepos: [c.repo], repo: c.repo, warrenDir: c.warren, pinFiles: PIN_FILES }
  c.opt = (mode, extra) => ({ ...c.common, claudeBin: FAKE, execTranscriptsDir: c.tx, ownerPaths: c.paths, pidNs: NS, startTicks: (pid) => c.live[pid] || null, pidExists: (pid) => pid in c.live,
    checksOverride: { syntax: ['a.cjs'], tests: ['t.test.cjs'] }, startTimeoutMs: 4000, runTimeoutMs: 15000,
    env: { ...process.env, FAKE_MODE: mode || 'ok', FAKE_COUNT: c.cnt }, ...(extra || {}) })
  c.launches = () => { try { return fs.readFileSync(c.cnt, 'utf8').length } catch (e) { return 0 } }
  c.approve = (extra) => L.approve({ ...c.common, kind: KIND, ...(extra || {}) })
  c.p = L.paths(c.base)
  c.outcome = (id) => JSON.parse(fs.readFileSync(path.join(c.p.outcomes, id + '.json'), 'utf8'))
  c.logText = () => fs.readdirSync(c.p.log).map((n) => fs.readFileSync(path.join(c.p.log, n), 'utf8')).join('')
  // 대표님 MC 세션(살아 있음)
  c.ownerLive = (pid, status) => { const sid = crypto.randomUUID(); fs.writeFileSync(path.join(c.paths.wslRegistry, pid + '.json'), JSON.stringify({ pid, sessionId: sid, cwd: c.repo, procStart: '77', pidDomain: 'linux:m:' + NS, status: status || 'idle' })); c.live[pid] = '77'; return sid }
  return c
}
// 워렌 승인 → pin → 빈 큐 tick(목록 지문 기록)
async function ready(c) { c.writeWarren(); assert.equal(L.pin(c.common).status, 'pinned'); assert.equal((await L.tick(c.opt())).status, 'idle') }

test('정상: 오늘의 대표님 증거 + 워렌 승인 + pin → 승인 1건 → 검증 → 도구 0개 Claude 요약 → done; 재실행 재발송 0', async () => {
  const c = ctx(); await ready(c)
  const a = c.approve(); assert.equal(a.status, 'approved', JSON.stringify(a))
  const argvFile = path.join(c.base, 'argv.json'); const promptFile = path.join(c.base, 'prompt.txt')
  const r = await L.tick(c.opt('ok', { env: { ...process.env, FAKE_MODE: 'ok', FAKE_COUNT: c.cnt, FAKE_ARGV: argvFile, FAKE_PROMPT: promptFile } }))
  assert.equal(r.status, 'done', JSON.stringify(r)); assert.equal(r.verdict, 'PASS'); assert.equal(c.launches(), 1)
  const argv = JSON.parse(fs.readFileSync(argvFile, 'utf8'))
  assert.equal(argv[argv.indexOf('--tools') + 1], ''); assert.ok(argv.includes('--strict-mcp-config'))
  assert.ok(!argv.some((x) => /dangerously|bypassPermissions|--resume|--continue|--bare/.test(x)))
  const prompt = fs.readFileSync(promptFile, 'utf8'); const ev = JSON.parse(prompt.slice(prompt.indexOf('EVIDENCE: ') + 10))
  assert.deepEqual(Object.keys(ev).sort(), ['commit12', 'syntax', 'task', 'tests', 'tracked_clean'])
  const log = c.logText()
  assert.ok(!log.includes('EVIDENCE') && !log.includes('판정') && !log.includes('문법'))
  for (const e of ['"claim"', '"verify-done"', '"started"', '"done"']) assert.ok(log.includes(e), e)
  assert.equal((await L.tick(c.opt())).status, 'idle'); assert.equal(c.launches(), 1)
})

test('승인 증거: owner 표지만으로는 안 된다 — 워렌 승인 없음·pin 없음·범위/manifest/근거 불일치·오늘 아님 → 요청 0', async () => {
  const c = ctx()
  assert.equal(c.approve().reason, 'not-pinned')
  assert.equal(L.pin(c.common).reason, 'warren-approval-missing')
  c.writeWarren({ manifest_sha: 'x'.repeat(64) }); assert.equal(L.pin(c.common).reason, 'warren-approval-manifest')
  c.writeWarren({ exec_commit: '0'.repeat(40) }); assert.equal(L.pin(c.common).reason, 'warren-approval-scope')
  c.writeWarren({ verdict: 'pending' }); assert.equal(L.pin(c.common).reason, 'warren-approval-invalid')
  c.writeWarren({ review_refs: ['missing.md'] }); assert.equal(L.pin(c.common).reason, 'warren-approval-refs')
  c.writeWarren({ kinds: ['other-kind'] }); assert.equal(L.pin(c.common).reason, 'warren-approval-scope')
  c.writeWarren({ valid_until: new Date(Date.now() - 1000).toISOString() }); assert.equal(L.pin(c.common).reason, 'warren-approval-time')
  c.writeWarren(); assert.equal(L.pin({ ...c.common, now: () => Date.now() + 2 * 24 * 3600e3 }).reason, 'owner-evidence-not-today')
  assert.equal(L.pin(c.common).status, 'pinned'); assert.equal(L.pin(c.common).reason, 'already-pinned')
  assert.equal(c.approve({ now: () => Date.now() + 2 * 24 * 3600e3 }).reason, 'owner-evidence-not-today')
  assert.ok(!fs.existsSync(c.p.queue) || fs.readdirSync(c.p.queue).length === 0)
  // 다른 범위(다른 저장소)를 적은 대표님 증거
  const d = ctx({ evidence: { ...c.evidence(), repo: '/elsewhere' } }); d.writeWarren(); assert.equal(L.pin(d.common).reason, 'owner-evidence-scope')
})

test('승인 철회·만료 후: 큐에 요청이 있어도 워렌 승인이 사라지거나 날이 바뀌면 기동 0', async () => {
  const c = ctx(); await ready(c); c.approve()
  fs.unlinkSync(G.warrenFile(c.warren, c.head()))
  assert.equal((await L.tick(c.opt())).reason, 'warren-approval-missing'); assert.equal(c.launches(), 0)
  c.writeWarren({ approved_at: new Date(Date.now() - 30e3).toISOString() }) // 내용이 바뀐 승인 = pin 과 다름
  assert.equal((await L.tick(c.opt())).reason, 'approval-not-pinned'); assert.equal(c.launches(), 0)
})

test('무결성: pin 된 파일 변경·HEAD 이동 → 즉시 HALT, 기동 0; 검증 도중 변경 → 실패 기록 + HALT', async () => {
  let c = ctx(); await ready(c); c.approve()
  fs.appendFileSync(path.join(c.repo, 'a.cjs'), '//changed\n')
  let r = await L.tick(c.opt()); assert.equal(r.status, 'halted'); assert.equal(r.reason, 'integrity-file-changed'); assert.ok(fs.existsSync(c.p.halt)); assert.equal(c.launches(), 0)
  assert.equal((await L.tick(c.opt())).status, 'halted')
  c = ctx(); await ready(c); c.approve()
  fs.writeFileSync(path.join(c.repo, 'other'), 'x'); commit(c.repo, 'd') // pin 밖 파일이라도 HEAD 가 움직이면 중지
  r = await L.tick(c.opt()); assert.equal(r.reason, 'integrity-head-moved'); assert.equal(c.launches(), 0)
  c = ctx(); await ready(c); const a = c.approve()
  r = await L.tick(c.opt('ok', { checksOverride: { syntax: ['a.cjs'], tests: ['mut.test.cjs'] } }))
  assert.equal(r.reason, 'integrity-file-changed'); assert.equal(c.outcome(a.request_id).reason, 'integrity-file-changed'); assert.equal(c.launches(), 0)
})

test('대표님 MC 세션: 살아 있으면 정지·목록이 바뀐 tick 은 미확인 정지·검증 도중 새 세션 기록이 생기면 보내지 않음', async () => {
  let c = ctx(); await ready(c); c.approve()
  c.ownerLive(4242, 'idle'); fs.writeFileSync(path.join(c.paths.transcriptDirs[0], 'x.jsonl'), '')
  assert.equal((await L.tick(c.opt())).reason, 'owner-active'); assert.equal(c.launches(), 0)
  c = ctx(); await ready(c); c.approve()
  const sid = c.ownerLive(4243, 'busy'); const f = path.join(c.paths.transcriptDirs[0], sid + '.jsonl'); fs.writeFileSync(f, '{}\n'); const t = Date.now() / 1000 - 3600; fs.utimesSync(f, t, t)
  assert.equal((await L.tick(c.opt())).reason, 'owner-in-progress'); assert.equal(c.launches(), 0)
  delete c.live[4243] // 세션 종료 → 목록 상태가 바뀐 첫 tick 은 미확인 정지, 다음 tick 진행
  assert.equal((await L.tick(c.opt())).reason, 'owner-list-changed'); assert.equal(c.launches(), 0)
  assert.equal((await L.tick(c.opt())).status, 'done'); assert.equal(c.launches(), 1)
  c = ctx(); await ready(c); const a = c.approve()
  const r = await L.tick(c.opt('ok', { checksOverride: { syntax: ['a.cjs'], tests: ['owner.test.cjs'] } }))
  assert.equal(r.reason, 'owner-changed-before-send'); assert.equal(c.outcome(a.request_id).reason, 'owner-changed-before-send'); assert.equal(c.launches(), 0)
})

test('중복: 동시 tick 2개 → 기동 1; claim 만 남은(중단) 요청은 재발송 없이 실패 기록', async () => {
  const c = ctx(); await ready(c); c.approve()
  const [x, y] = await Promise.all([L.tick(c.opt()), L.tick(c.opt())])
  assert.deepEqual([x.status, y.status].sort(), ['done', 'held']); assert.equal(c.launches(), 1)
  const b = c.approve()
  fs.writeFileSync(path.join(c.p.claims, b.request_id + '.json'), JSON.stringify({ request_id: b.request_id }))
  assert.equal((await L.tick(c.opt())).status, 'idle'); assert.equal(c.launches(), 1)
  assert.equal(c.outcome(b.request_id).reason, 'interrupted-unconfirmed')
})

test('요청 변조·만료·범위 밖 → Claude 실행 0', async () => {
  const c = ctx(); await ready(c)
  const q = (id) => path.join(c.p.queue, id + '.json')
  const a = c.approve(); const r1 = JSON.parse(fs.readFileSync(q(a.request_id), 'utf8')); r1.kind = 'other'; fs.writeFileSync(q(a.request_id), JSON.stringify(r1))
  const b = c.approve({ ttlMin: 1, now: () => Date.now() - 2 * 60000 })
  assert.equal(c.approve({ ttlMin: 5000 }).reason, 'ttl-out-of-range')
  const d = c.approve(); const r4 = JSON.parse(fs.readFileSync(q(d.request_id), 'utf8')); r4.extra = 1; fs.writeFileSync(q(d.request_id), JSON.stringify(r4))
  const e = c.approve(); const r5 = JSON.parse(fs.readFileSync(q(e.request_id), 'utf8')); r5.warren_approval_sha = 'f'.repeat(64); r5.request_sha = L.reqSha(r5); fs.writeFileSync(q(e.request_id), JSON.stringify(r5)) // 자체 해시까지 맞춘 위조
  const r = await L.tick(c.opt())
  assert.equal(c.outcome(a.request_id).reason, 'request-changed'); assert.equal(c.outcome(b.request_id).outcome, 'expired')
  assert.equal(c.outcome(d.request_id).reason, 'fields'); assert.equal(c.outcome(e.request_id).reason, 'approval-not-pinned')
  assert.equal(r.status, 'idle'); assert.equal(c.launches(), 0)
  const v = c.approve(); assert.equal(L.revoke({ base: c.base, requestId: v.request_id }).status, 'revoked')
  assert.equal((await L.tick(c.opt())).status, 'idle'); assert.equal(c.launches(), 0)
  assert.equal((await L.tick(c.opt('ok', { hostname: 'X' }))).reason, 'host-not-allowed')
})

test('시계 역행 정지 / 타임아웃·판정 불일치 → 재발송 0·연속 2회 HALT', async () => {
  let c = ctx(); await ready(c); c.approve()
  const st = JSON.parse(fs.readFileSync(c.p.state, 'utf8')); st.last_tick_at = new Date(Date.now() + 60 * 60000).toISOString().slice(0, 19) + 'Z'; fs.writeFileSync(c.p.state, JSON.stringify(st))
  assert.equal((await L.tick(c.opt())).reason, 'clock-regressed'); assert.equal(c.launches(), 0)
  c = ctx(); await ready(c); const a = c.approve()
  assert.equal((await L.tick(c.opt('hang', { startTimeoutMs: 800 }))).reason, 'start-timeout'); assert.equal(c.outcome(a.request_id).reason, 'start-timeout')
  assert.equal((await L.tick(c.opt())).status, 'idle'); assert.equal(c.launches(), 1)
  c.approve(); assert.equal((await L.tick(c.opt('wrong-verdict'))).reason, 'summary-verdict'); assert.ok(fs.existsSync(c.p.halt))
  c.approve(); assert.equal((await L.tick(c.opt())).status, 'halted'); assert.equal(c.launches(), 2)
})

test('실패 형태별 이유: 다른 ID·도구 부여·오류 결과·형식 초과·저장소 변경 (각각 재발송 0)', async () => {
  for (const [mode, reason] of [['other-id', 'start-output-mismatch'], ['tools', 'start-tools-mismatch'], ['error-result', 'result-not-ok'], ['chatty', 'summary-format'], ['modify', 'repo-changed-during-claude']]) {
    const c = ctx(); await ready(c); const a = c.approve()
    const r = await L.tick(c.opt(mode)); assert.equal(r.reason, reason, mode); assert.equal(c.outcome(a.request_id).reason, reason)
    assert.equal((await L.tick(c.opt())).status, 'idle'); assert.equal(c.launches(), 1)
  }
})

test('상한·kill switch·pin 없음', async () => {
  const c = ctx()
  assert.equal((await L.tick(c.opt())).reason, 'not-pinned')
  await ready(c)
  for (let i = 0; i < L.LIMITS.MAX_DAILY_RUNS; i++) { c.approve(); assert.equal((await L.tick(c.opt())).status, 'done') }
  c.approve(); assert.equal((await L.tick(c.opt())).reason, 'daily-cap'); assert.equal(c.launches(), L.LIMITS.MAX_DAILY_RUNS)
  fs.writeFileSync(c.p.kill, ''); assert.equal((await L.tick(c.opt())).status, 'killed')
})

// ---- CLI 시험 seam (시험 전용 · 보안 샌드박스 아님) ----
// CLI 기본값(허용 호스트·저장소·워렌 승인 폴더)은 운영 절대경로라 가짜 HOME 만으로는 격리되지 않는다 —
// 운영 증거가 실제로 유효한 PC 에서는 음성 시험이 진짜 승인으로 pin 에 성공해 버린다(2026-12-14 14:37 tick 실측).
// 운영 코드는 건드리지 않고, 자식 프로세스 preload 가 내보낸 live-guard.readWarrenApproval 을 "원본 검증기 + 명시적 빈 임시 warrenDir"
// 로 감싼다(호출자가 준 warrenDir·운영 경로는 무시). fs 전반은 가로채지 않는다. 설정이 빠지면 운영 경로로 새지 않고 즉시 실패한다.
// CLI 시험은 반드시 cliNode() 만 쓴다.
const SEAM_SRC = `'use strict'
const path = require('path')
const dir = process.env.MAIA_TEST_EMPTY_WARREN
if (!dir || !path.isAbsolute(dir) || !process.env.MAIA_TEST_GUARD_FILE) throw new Error('test-seam-misconfigured')
const G = require(process.env.MAIA_TEST_GUARD_FILE)
if (typeof G.readWarrenApproval !== 'function') throw new Error('test-seam-target-missing')
const orig = G.readWarrenApproval
G.readWarrenApproval = (o) => orig({ ...o, warrenDir: dir })
`
// node --require <seam> <script> args — HOME = 임시 폴더, 워렌 승인 폴더 = 비어 있는 임시 폴더
function cliNode(home, argv, env) {
  const d = tmp('maia-lr-seam-'); const pre = path.join(d, 'seam.cjs'); const empty = path.join(d, 'empty-warren')
  fs.mkdirSync(empty); fs.writeFileSync(pre, SEAM_SRC)
  const e = { ...process.env }; delete e.MAIA_LIVE_RUNNER_ENABLE; delete e.MAIA_LIVE_APPROVE
  const r = spawnSync(process.execPath, ['--require', pre, ...argv], { env: { ...e, HOME: home, MAIA_TEST_GUARD_FILE: path.join(__dirname, 'live-guard.cjs'), MAIA_TEST_EMPTY_WARREN: empty, ...(env || {}) }, encoding: 'utf8' })
  let json = null; try { json = JSON.parse(String(r.stdout).trim().split('\n').pop()) } catch (err) {}
  return { r, json, empty }
}
const RUNNER_CLI = path.join(__dirname, 'live-runner.cjs')

test('CLI: 스위치 없으면 tick 무동작(2); owner 표지가 있어도 승인 사슬 없으면 approve·pin 거부(4); selftest 는 쓰기 없음 — 운영 승인 증거 격리', () => {
  const home = tmp('maia-lr-home-')
  const own = { MAIA_LIVE_APPROVE: 'owner' }
  let x = cliNode(home, [RUNNER_CLI, 'tick']); assert.equal(x.r.status, 2)
  x = cliNode(home, [RUNNER_CLI, 'approve', '--kind', KIND]); assert.equal(x.r.status, 2)
  x = cliNode(home, [RUNNER_CLI, 'approve', '--kind', KIND], own); assert.equal(x.r.status, 4); assert.equal(x.json.reason, 'not-pinned')
  // 워렌 승인 폴더가 비어 있는 임시 폴더로 고정된다 → 이 PC 에 운영 승인이 유효해도 pin 은 반드시 거부된다(성공 경로 없음)
  x = cliNode(home, [RUNNER_CLI, 'pin'], own); assert.equal(x.r.status, 4); assert.equal(x.json.status, 'rejected')
  assert.match(x.json.reason, /^(host-not-allowed|repo-not-allowed|repo-head|manifest-unreadable|owner-evidence-[a-z-]+|warren-approval-missing)$/)
  x = cliNode(home, [RUNNER_CLI, 'selftest']); assert.equal(x.r.status, 0)
  assert.ok(!fs.existsSync(path.join(home, '.maia', 'live-runner', 'queue')) && !fs.existsSync(path.join(home, '.maia', 'live-runner', 'pin.json')))
  assert.ok(!fs.existsSync(path.join(home, '.maia', 'live-runner', 'pin.sha256')) && !fs.existsSync(path.join(home, '.maia', 'live-runner', 'pin.head')))
})

test('CLI 시험 seam 자체 증명: 유효한 합성 승인이 호출자가 준 warrenDir 에 있어도 자식에서는 빈 임시 폴더로 덮여 거부된다', () => {
  const c = ctx(); c.writeWarren()
  const opts = { warrenDir: c.warren, commit: c.head(), project: 'MC', host: 'H', repo: c.repo, kinds: [KIND], manifestSha: G.manifest(c.repo, PIN_FILES).manifest_sha,
    ownerEvidenceSha: G.sha(fs.readFileSync(path.join(c.repo, G.OWNER_EVIDENCE_REL))), nowMs: Date.now() }
  assert.equal(G.readWarrenApproval(opts).err, undefined) // 대조군: seam 없이는 같은 입력이 유효 → 아래 거부는 seam 때문
  const probe = path.join(tmp('maia-lr-probe-'), 'probe.cjs')
  fs.writeFileSync(probe, "const G = require(process.env.MAIA_TEST_GUARD_FILE); console.log(JSON.stringify({ err: G.readWarrenApproval(JSON.parse(process.env.PROBE_OPTS)).err || null }))\n")
  const x = cliNode(tmp('maia-lr-home-'), [probe], { PROBE_OPTS: JSON.stringify(opts) })
  assert.equal(x.r.status, 0, x.r.stderr); assert.deepEqual(x.json, { err: 'warren-approval-missing' })
  assert.notEqual(x.empty, c.warren); assert.deepEqual(fs.readdirSync(x.empty), [])
  // 설정이 빠지면 운영 경로로 새지 않고 즉시 실패(fail-closed)
  const bad = spawnSync(process.execPath, ['--require', path.join(path.dirname(x.empty), 'seam.cjs'), probe], { env: { ...process.env, HOME: tmp('maia-lr-home-'), MAIA_TEST_GUARD_FILE: path.join(__dirname, 'live-guard.cjs'), MAIA_TEST_EMPTY_WARREN: '' }, encoding: 'utf8' })
  assert.notEqual(bad.status, 0); assert.match(bad.stderr, /test-seam-misconfigured/)
})

test('정적 회귀: 이 시험 파일은 runner CLI 를 가드 없이 직접 spawn 하지 않는다(운영 승인 증거 사용 방지)', () => {
  const me = fs.readFileSync(__filename, 'utf8')
  assert.ok(!/spawnSync\(process\.execPath,\s*\[\s*(f|RUNNER_CLI|path\.join\(__dirname,\s*'live-runner\.cjs'\))\s*,/.test(me), 'unguarded runner CLI spawn')
})

test('정적 경계: 금지 경로 없음, unit 은 pin 사전 확인·Persistent 없음·approve 표지 없음, 모든 사용자 스캔 없음', () => {
  const src = fs.readFileSync(path.join(__dirname, 'live-runner.cjs'), 'utf8') + fs.readFileSync(path.join(__dirname, 'live-guard.cjs'), 'utf8')
  for (const bad of [/dangerously/, /bypassPermissions/, /'push'/, /\bgh\b\s/, /wrangler/, /sqlite/i, /--resume/, /shell:\s*true/, /execSync\(/, /\/mnt\/c\/Users['"]\s*[,)]/, /readdirSync\(['"]\/mnt\/c\/Users/]) assert.ok(!bad.test(src), String(bad))
  const unitDir = path.join(__dirname, '..', '..', 'ops', 'systemd-user')
  const svc = fs.readFileSync(path.join(unitDir, 'maia-live-runner.service'), 'utf8'); const tmr = fs.readFileSync(path.join(unitDir, 'maia-live-runner.timer'), 'utf8')
  const self = fs.readFileSync(path.join(unitDir, 'maia-live-runner-selftest.service'), 'utf8')
  assert.match(svc, /^Type=oneshot$/m); assert.match(svc, /live-runner\.cjs tick$/m); assert.match(svc, /^Environment=MAIA_LIVE_RUNNER_ENABLE=1$/m)
  assert.match(svc, /^ExecStartPre=\/usr\/bin\/sha256sum --check --strict --quiet %h\/\.maia\/live-runner\/pin\.sha256$/m); assert.match(svc, /pin\.head/)
  assert.ok(!/MAIA_LIVE_APPROVE/.test(svc + self)); assert.ok(!/Persistent=true/.test(tmr)); assert.match(tmr, /^OnUnitInactiveSec=/m)
  assert.match(self, /live-runner\.cjs selftest$/m); assert.ok(!/MAIA_LIVE_RUNNER_ENABLE/.test(self))
  for (const f of G.PIN_FILES) assert.ok(fs.existsSync(path.join(__dirname, '..', '..', f)), f)
})
