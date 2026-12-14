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
  // 검증(runChecks) 도중 상태를 바꾸는 합성 시험들: 발송 직전 재확인이 이를 잡아 Claude 기동 0 이어야 한다(해당 시험에서만 checksOverride 로 고른다)
  const during = (name, code) => fs.writeFileSync(path.join(c.repo, name + '.test.cjs'), `require('node:test')('${name}', () => { const fs = require('fs'); const path = require('path'); const base = ${JSON.stringify(c.base)}; const warren = ${JSON.stringify(c.warren)}; ${code} })\n`)
  during('kill', "fs.writeFileSync(path.join(base, 'KILL'), '')")
  during('halt', "fs.writeFileSync(path.join(base, 'HALT'), '{}')")
  during('foreignhold', "fs.writeFileSync(path.join(base, 'FAIL-HOLD'), JSON.stringify({ reason: 'verified-fail', request_id: 'MC-LIVE-00000000T000000-aaaaaa' }))")
  during('unwarren', "for (const n of fs.readdirSync(warren)) if (/^mc-live-runner-warren-approval-/.test(n)) fs.unlinkSync(path.join(warren, n))")
  during('qtamper', "for (const n of fs.readdirSync(path.join(base, 'queue'))) fs.appendFileSync(path.join(base, 'queue', n), ' ')")
  during('jump', "fs.writeFileSync(path.join(base, 'JUMP'), '')")
  c.clock = () => Date.now() + (fs.existsSync(path.join(c.base, 'JUMP')) ? 7 * 3600e3 : 0) // JUMP 표지가 생기면 7시간 뒤(요청 TTL 6시간 초과)
  c.evidence = (date) => ({ authority: 'owner-direct', forbidden: ['github-push-pr-merge'], host: 'H', kinds: [KIND], max_daily_runs: 4, project: 'MC', repo: c.repo, requires: ['warren-approval-same-commit-and-manifest'],
    schema: 'maia.live-owner-scope.v1', source_instructions: ['test'], tz: 'Asia/Seoul', valid_date: date || G.kstDate(Date.now()) })
  fs.mkdirSync(path.join(c.repo, path.dirname(G.OWNER_EVIDENCE_REL)), { recursive: true })
  fs.writeFileSync(path.join(c.repo, G.OWNER_EVIDENCE_REL), JSON.stringify((opts && (typeof opts.evidence === 'function' ? opts.evidence(c) : opts.evidence)) || c.evidence()))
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

// ---- 상시 범위 증거(대안 버전) · 착수/완료 vs PASS · 검증된 FAIL 영구 보류 (모두 합성 예시, 실제 증거·승인 파일 없음) ----
const iso = (ms) => new Date(ms).toISOString().slice(0, 19) + 'Z'
const HR = 3600e3
// 호스트 'H' 는 시험 전용 합성 표지(옵션 allowedHosts 로만 허용) — 실제 호스트·저장소 값은 쓰지 않는다
const standingEv = (c, over) => { const n = Date.now(); return { authority: 'owner-direct', forbidden: [...G.STANDING_FORBIDDEN], host: 'H', kinds: [KIND], max_daily_runs: 4, project: 'MC', repo: c.repo, requires: [...G.STANDING_REQUIRES],
  revoked: false, schema: G.STANDING_SCHEMA, source_instructions: ['test'], tz: 'Asia/Seoul', valid_from: iso(n - HR), valid_until: iso(n + 72 * HR), ...(over || {}) } }
const writeStanding = (c, over) => fs.writeFileSync(path.join(c.repo, G.OWNER_EVIDENCE_REL), JSON.stringify(standingEv(c, over)))
async function readyStanding(c, over) { writeStanding(c, over); commit(c.repo, 's'); c.writeWarren({ valid_until: iso(Date.now() + 72 * HR) }); assert.equal(L.pin(c.common).status, 'pinned'); assert.equal((await L.tick(c.opt())).status, 'idle') }
const want = (c) => ({ project: 'MC', host: 'H', repo: c.repo, kinds: [KIND] })

test('상시 증거: 승인된 구간 안에서 자정을 넘겨도 진행(자동 갱신 없음), 종류는 고정 1개뿐', async () => {
  const c = ctx(); await readyStanding(c)
  assert.equal(G.readOwnerEvidence(c.repo, Date.now(), want(c)).err, undefined)
  const n = Date.now(); const later = () => n + 30 * HR // KST 자정을 최소 1번 넘는다
  assert.equal(G.kstDate(n) === G.kstDate(later()), false)
  assert.equal(c.approve({ kind: 'other-kind', now: later }).reason, 'kind-not-allowed')
  const a = c.approve({ now: later }); assert.equal(a.status, 'approved', JSON.stringify(a))
  const r = await L.tick(c.opt('ok', { now: later })); assert.equal(r.status, 'done', JSON.stringify(r)); assert.equal(r.verdict, 'PASS'); assert.equal(c.launches(), 1)
  assert.ok(!fs.existsSync(c.p.failHold)); assert.deepEqual([...L.KINDS], [KIND])
  const o = c.outcome(a.request_id); assert.equal(o.started, true); assert.equal(o.completed, true); assert.ok(['ack-exact', 'task-id'].includes(o.start_kind))
  // 대조군: 기존 날짜형 증거는 같은 시각에 거부된다(상시 형식이 기존 날짜 검증을 느슨하게 만들지 않음)
  const d = ctx(); d.writeWarren(); assert.equal(L.pin({ ...d.common, now: later }).reason, 'owner-evidence-not-today')
})

test('상시 증거 거부: 만료·미개시·철회·구간 7일 초과·범위 변경·알 수 없는/빠진 필드·형식 오류 → 모두 닫힘', async () => {
  const c = ctx(); const n = Date.now()
  const cases = [
    [{ revoked: true }, 'owner-evidence-revoked'], [{ revoked: 'no' }, 'owner-evidence-invalid'],
    [{ valid_until: iso(n - 1000) }, 'owner-evidence-expired'], [{ valid_from: iso(n + HR) }, 'owner-evidence-not-yet-valid'],
    [{ valid_from: iso(n - HR), valid_until: iso(n - HR + 7 * 24 * HR + 1000) }, 'owner-evidence-window'], [{ valid_until: iso(n - 2 * HR) }, 'owner-evidence-window'],
    [{ valid_until: '2026-12-20' }, 'owner-evidence-invalid'], [{ kinds: [KIND, 'other-kind'] }, 'owner-evidence-scope'], [{ kinds: ['other-kind'] }, 'owner-evidence-scope'], [{ kinds: [] }, 'owner-evidence-scope'],
    [{ host: 'X' }, 'owner-evidence-scope'], [{ repo: '/elsewhere' }, 'owner-evidence-scope'], [{ project: 'BC' }, 'owner-evidence-scope'],
    [{ max_daily_runs: 0 }, 'owner-evidence-invalid'], [{ max_daily_runs: '4' }, 'owner-evidence-invalid'], [{ authority: 'x' }, 'owner-evidence-invalid'], [{ tz: 'UTC' }, 'owner-evidence-invalid'],
    [{ forbidden: ['github-push-pr-merge'] }, 'owner-evidence-restrictions'], [{ forbidden: [...G.STANDING_FORBIDDEN].reverse() }, 'owner-evidence-restrictions'], [{ forbidden: G.STANDING_FORBIDDEN.slice(0, 7) }, 'owner-evidence-restrictions'],
    [{ forbidden: [...G.STANDING_FORBIDDEN, 'x'] }, 'owner-evidence-restrictions'], [{ requires: G.STANDING_REQUIRES.slice(0, 2) }, 'owner-evidence-restrictions'], [{ requires: ['warren-approval-same-commit-and-manifest'] }, 'owner-evidence-restrictions'], [{ requires: [] }, 'owner-evidence-restrictions'],
    [{ source_instructions: [] }, 'owner-evidence-invalid'], [{ source_instructions: [''] }, 'owner-evidence-invalid'], [{ source_instructions: [' x'] }, 'owner-evidence-invalid'], [{ source_instructions: 'x' }, 'owner-evidence-invalid'], [{ source_instructions: [1] }, 'owner-evidence-invalid'],
    [{ max_daily_runs: 5 }, 'owner-evidence-invalid'], [{ valid_until: '2026-02-31T00:00:00Z' }, 'owner-evidence-invalid'], [{ valid_until: '2099-01-01T24:00:00Z' }, 'owner-evidence-invalid'], [{ valid_from: '2026-13-01T00:00:00+09:00' }, 'owner-evidence-invalid'],
    [{ extra_field: 1 }, 'owner-evidence-invalid'], [{ schema: G.STANDING_SCHEMA.replace('v1', 'v9') }, 'owner-evidence-invalid'],
  ]
  for (const [over, err] of cases) { writeStanding(c, over); assert.equal(G.readOwnerEvidence(c.repo, n, want(c)).err, err, JSON.stringify(over)) }
  const missing = standingEv(c); delete missing.revoked; fs.writeFileSync(path.join(c.repo, G.OWNER_EVIDENCE_REL), JSON.stringify(missing)); assert.equal(G.readOwnerEvidence(c.repo, n, want(c)).err, 'owner-evidence-invalid')
  fs.unlinkSync(path.join(c.repo, G.OWNER_EVIDENCE_REL)); assert.equal(G.readOwnerEvidence(c.repo, n, want(c)).err, 'owner-evidence-missing')
})

test('상시 증거 수명: 구간 만료 후 승인·실행 0, 증거 변조·철회(내용 변경/삭제)는 무결성 HALT, 갱신은 자동으로 일어나지 않는다', async () => {
  let c = ctx(); await readyStanding(c, { valid_until: iso(Date.now() + 2 * HR) })
  const a = c.approve(); assert.equal(a.status, 'approved')
  assert.equal(c.approve({ now: () => Date.now() + 3 * HR }).reason, 'owner-evidence-expired')
  const r = await L.tick(c.opt('ok', { now: () => Date.now() + 3 * HR })); assert.equal(r.status, 'held'); assert.equal(r.reason, 'owner-evidence-expired'); assert.equal(c.launches(), 0)
  c = ctx(); await readyStanding(c); c.approve() // 철회 = 승인된 증거 파일의 내용 변경
  writeStanding(c, { revoked: true })
  let t = await L.tick(c.opt()); assert.equal(t.status, 'halted'); assert.equal(t.reason, 'integrity-file-changed'); assert.equal(c.launches(), 0)
  c = ctx(); await readyStanding(c); c.approve() // 철회 = 증거 파일 삭제
  fs.unlinkSync(path.join(c.repo, G.OWNER_EVIDENCE_REL))
  t = await L.tick(c.opt()); assert.equal(t.status, 'halted'); assert.equal(c.launches(), 0)
  c = ctx(); await readyStanding(c) // 구간 연장 같은 내용 변경 + 자체 재승인 없이는 어떤 승인 요청도 만들 수 없다
  writeStanding(c, { valid_until: iso(Date.now() + 96 * HR) }); commit(c.repo, 'extend')
  assert.equal(c.approve().reason, 'integrity-head-moved')
})

test('착수 증거: init 만 있고 모델 출력이 없으면 착수 아님(실패, started 기록 없음, 결과 없음), 정상 완료는 started·completed 를 PASS 와 별개로 남긴다', async () => {
  const c = ctx(); await ready(c); const a = c.approve()
  const r = await L.tick(c.opt('init-only')); assert.equal(r.status, 'failed'); assert.equal(r.reason, 'start-no-output'); assert.equal(c.launches(), 1)
  const o = c.outcome(a.request_id); assert.equal(o.outcome, 'failed'); assert.equal(o.started, undefined); assert.equal(o.completed, undefined)
  assert.ok(!fs.existsSync(path.join(c.p.results, a.request_id + '.json'))); assert.ok(!c.logText().includes('"started"')); assert.ok(!fs.existsSync(c.p.failHold)) // 시작 실패는 검증된 FAIL 이 아니다
  const b = c.approve(); const r2 = await L.tick(c.opt()); assert.equal(r2.status, 'done'); assert.equal(c.launches(), 2)
  const o2 = c.outcome(b.request_id); assert.equal(o2.started, true); assert.equal(o2.completed, true); assert.equal(o2.verdict, 'PASS')
  assert.ok(c.logText().includes('"started"'))
})

test('검증된 FAIL: 결과·착수 증거는 그대로 남기고 이후 승인 큐를 실행하지 않는다(영구 보류, 재발송 0, 수동 해제만)', async () => {
  const c = ctx(); await ready(c); const a = c.approve()
  const r = await L.tick(c.opt('ok', { checksOverride: { syntax: ['a.cjs'], tests: ['bad.test.cjs'] } }))
  assert.equal(r.status, 'done', JSON.stringify(r)); assert.equal(r.verdict, 'FAIL'); assert.equal(r.hold, 'verified-fail-hold'); assert.equal(c.launches(), 1)
  const o = c.outcome(a.request_id); assert.equal(o.outcome, 'done'); assert.equal(o.verdict, 'FAIL'); assert.equal(o.started, true); assert.equal(o.completed, true)
  assert.ok(fs.existsSync(path.join(c.p.results, a.request_id + '.json'))); assert.ok(fs.existsSync(c.p.failHold)); assert.equal(L.status({ base: c.base }).fail_hold, true)
  const log = c.logText(); for (const e of ['"started"', '"done"', '"fail-hold-set"']) assert.ok(log.includes(e), e)
  const b = c.approve(); assert.equal(b.status, 'approved') // 승인 요청은 쌓일 수 있어도
  for (let i = 0; i < 3; i++) { const h = await L.tick(c.opt()); assert.equal(h.status, 'held'); assert.equal(h.reason, 'verified-fail-hold') }
  assert.equal(c.launches(), 1); assert.ok(!fs.existsSync(path.join(c.p.claims, b.request_id + '.json'))); assert.ok(!fs.existsSync(path.join(c.p.outcomes, b.request_id + '.json')))
  fs.unlinkSync(c.p.failHold) // 대표님의 수동 해제 후에만 재개, 그래도 이미 처리된 요청은 재발송 없음
  const r3 = await L.tick(c.opt()); assert.equal(r3.status, 'done'); assert.equal(r3.request_id, b.request_id); assert.equal(c.launches(), 2)
  assert.equal((await L.tick(c.opt())).status, 'idle'); assert.equal(c.launches(), 2)
})

test('상시 증거: +09:00 표기도 정규화가 일치하면 유효(대조군) — 위 거부 시험이 형식 자체를 막는 것이 아님을 증명', () => {
  const c = ctx(); const n = Date.now(); const kst = (ms) => new Date(ms + 9 * HR).toISOString().slice(0, 19) + '+09:00'
  writeStanding(c, { valid_from: kst(n - HR), valid_until: kst(n + 48 * HR) }); assert.equal(G.readOwnerEvidence(c.repo, n, want(c)).err, undefined)
  writeStanding(c, { max_daily_runs: 4, source_instructions: ['a', 'b'] }); assert.equal(G.readOwnerEvidence(c.repo, n, want(c)).err, undefined)
})

test('발송 직전 재확인: 검증 도중 KILL·HALT·타 보류·승인 철회·요청 변조·요청 만료 → Claude 기동 0, claim 은 남고 재발송 0', async () => {
  const cases = [['kill', 'before-send-kill-switch'], ['halt', 'before-send-halted'], ['foreignhold', 'before-send-verified-fail-hold'], ['unwarren', 'before-send-warren-approval-missing'],
    ['qtamper', 'before-send-request-changed'], ['jump', 'before-send-expired']]
  for (const [name, reason] of cases) {
    const c = ctx(); await readyStanding(c); const a = c.approve(); assert.equal(a.status, 'approved')
    const r = await L.tick(c.opt('ok', { now: c.clock, checksOverride: { syntax: ['a.cjs'], tests: [name + '.test.cjs'] } }))
    assert.equal(r.status, 'failed', name + JSON.stringify(r)); assert.equal(r.reason, reason, name); assert.equal(c.launches(), 0, name)
    const o = c.outcome(a.request_id); assert.equal(o.reason, reason); assert.equal(o.completed, undefined); assert.equal(o.started, undefined)
    assert.ok(fs.existsSync(path.join(c.p.claims, a.request_id + '.json')), name); assert.ok(!fs.existsSync(path.join(c.p.results, a.request_id + '.json')), name)
    await L.tick(c.opt('ok', { now: c.clock })); assert.equal(c.launches(), 0, name + ' 재발송 0')
  }
})

test('검증된 FAIL 은 발송 전에 보류를 먼저 남긴다: 발송 실패·중단돼도 다음 작업 기동 0, 완료(completed)와 발송 실패는 구분된다', async () => {
  const bad = { checksOverride: { syntax: ['a.cjs'], tests: ['bad.test.cjs'] } }
  const c = ctx(); await ready(c); const a = c.approve(); const b = c.approve({ now: () => Date.now() + 5000 })
  const r = await L.tick(c.opt('hang', { ...bad, startTimeoutMs: 800 })); assert.equal(r.status, 'failed'); assert.equal(r.reason, 'start-timeout'); assert.equal(c.launches(), 1)
  const hold = JSON.parse(fs.readFileSync(c.p.failHold, 'utf8')); assert.equal(hold.reason, 'verified-fail'); assert.equal(hold.request_id, a.request_id) // 발송이 실패해도 보류는 이미 남아 있다
  const o = c.outcome(a.request_id); assert.equal(o.outcome, 'failed'); assert.equal(o.verified_verdict, 'FAIL'); assert.equal(o.completed, undefined); assert.equal(o.started, undefined)
  assert.equal((await L.tick(c.opt())).reason, 'verified-fail-hold'); assert.equal(c.launches(), 1); assert.ok(!fs.existsSync(path.join(c.p.claims, b.request_id + '.json')))
  // 보류 직후·done 게시 전 중단 상태(claim + 보류 있고 outcome 없음): 다음 작업 기동 0, 원 작업 재발송 0
  fs.unlinkSync(path.join(c.p.outcomes, a.request_id + '.json'))
  for (let i = 0; i < 2; i++) { assert.equal((await L.tick(c.opt())).reason, 'verified-fail-hold') }
  assert.equal(c.launches(), 1); assert.ok(!fs.existsSync(path.join(c.p.outcomes, b.request_id + '.json')))
  // 정상 FAIL 완료는 그대로 done(completed) + 보류, 자기 보류가 자기 요약 발송을 막지는 않는다
  const d = ctx(); await ready(d); const e = d.approve()
  const rd = await L.tick(d.opt('ok', bad)); assert.equal(rd.status, 'done'); assert.equal(rd.hold, 'verified-fail-hold'); assert.equal(d.launches(), 1)
  const od = d.outcome(e.request_id); assert.equal(od.completed, true); assert.equal(od.verified_verdict, undefined); assert.ok(fs.existsSync(d.p.failHold))
})

test('중단된 claim(보류 기록 전 중단 가능): 같은 tick·이후 tick 모두 다음 작업 기동 0, 원 작업 재발송 0, 보류 직접 해제 후에만 재개', async () => {
  const c = ctx(); await ready(c); const a = c.approve(); const b = c.approve({ now: () => Date.now() + 5000 })
  fs.mkdirSync(c.p.claims, { recursive: true }); fs.writeFileSync(path.join(c.p.claims, a.request_id + '.json'), JSON.stringify({ request_id: a.request_id }))
  const r = await L.tick(c.opt()); assert.equal(r.status, 'held'); assert.equal(r.reason, 'verified-fail-hold'); assert.equal(c.launches(), 0)
  assert.equal(c.outcome(a.request_id).reason, 'interrupted-unconfirmed'); assert.equal(JSON.parse(fs.readFileSync(c.p.failHold, 'utf8')).reason, 'interrupted-claim')
  assert.ok(!fs.existsSync(path.join(c.p.claims, b.request_id + '.json')))
  assert.equal((await L.tick(c.opt())).reason, 'verified-fail-hold'); assert.equal(c.launches(), 0)
  fs.unlinkSync(c.p.failHold) // 대표님의 의도적 해제 = 기존 동작(자동 재개 없음)
  const r2 = await L.tick(c.opt()); assert.equal(r2.status, 'done'); assert.equal(r2.request_id, b.request_id); assert.equal(c.launches(), 1)
  assert.equal((await L.tick(c.opt())).status, 'idle'); assert.equal(c.launches(), 1)
})

// ---- MC-STANDING-L2-1550: 중단 claim 복구(큐 무관·보류 선기록·내구성)와 발송 직전 최종 경계 재확인 (합성 저장소·임시 폴더·가짜 Claude 만) ----
const claimOf = (c, id) => { fs.mkdirSync(c.p.claims, { recursive: true }); fs.writeFileSync(path.join(c.p.claims, id + '.json'), JSON.stringify({ request_id: id })) }
const hasOutcome = (c, id) => fs.existsSync(path.join(c.p.outcomes, id + '.json'))
const hasClaim = (c, id) => fs.existsSync(path.join(c.p.claims, id + '.json'))
const later = () => ({ now: () => Date.now() + 5000 })
const diskFull = () => { throw new Error('disk') }

test('중단 claim 복구는 큐와 무관: 큐 파일 유실·큐 스캔 상한(50) 초과여도 보류가 먼저 남고 다음 요청 기동 0', async () => {
  // (a) 큐 파일 유실: 예전에는 큐에서 보이지 않아 b 가 곧바로 기동됐다
  { const c = ctx(); await ready(c); const a = c.approve(); const b = c.approve(later()); claimOf(c, a.request_id); fs.unlinkSync(path.join(c.p.queue, a.request_id + '.json'))
    const r = await L.tick(c.opt()); assert.equal(r.status, 'held'); assert.equal(r.reason, 'verified-fail-hold'); assert.equal(c.launches(), 0)
    assert.equal(c.outcome(a.request_id).reason, 'interrupted-unconfirmed'); assert.equal(JSON.parse(fs.readFileSync(c.p.failHold, 'utf8')).request_id, a.request_id); assert.ok(!hasClaim(c, b.request_id))
    assert.equal((await L.tick(c.opt())).reason, 'verified-fail-hold'); assert.equal(c.launches(), 0) }
  // (b) 큐 스캔 상한 초과: 앞선 이름 55개가 스캔 창(50)을 채워 a·b 가 창 밖
  { const c = ctx(); await ready(c); const a = c.approve(); const b = c.approve(later()); claimOf(c, a.request_id)
    for (let i = 0; i < 55; i++) fs.writeFileSync(path.join(c.p.queue, `MC-LIVE-00000000T0000${String(i).padStart(2, '0')}-aaaaaa.json`), '{}')
    await L.tick(c.opt()); assert.equal(c.launches(), 0)
    assert.equal(c.outcome(a.request_id).reason, 'interrupted-unconfirmed'); assert.equal(JSON.parse(fs.readFileSync(c.p.failHold, 'utf8')).reason, 'interrupted-claim'); assert.ok(!hasClaim(c, b.request_id))
    assert.equal((await L.tick(c.opt())).reason, 'verified-fail-hold'); assert.equal(c.launches(), 0) }
  // (c) 큐 디렉터리 자체가 없음
  { const c = ctx(); await ready(c); const a = c.approve(); claimOf(c, a.request_id); fs.rmSync(c.p.queue, { recursive: true, force: true })
    await L.tick(c.opt()); assert.equal(c.launches(), 0); assert.equal(c.outcome(a.request_id).reason, 'interrupted-unconfirmed'); assert.ok(fs.existsSync(c.p.failHold)) }
})

test('claims 읽기 오류는 fail-closed: 판정 불가면 이 tick 은 어떤 작업도 보내지 않고 종결 기록도 만들지 않는다', async () => {
  const c = ctx(); await ready(c); const a = c.approve(); fs.writeFileSync(c.p.claims, 'not a directory') // readdir → ENOTDIR (ENOENT 아님)
  const r = await L.tick(c.opt()); assert.equal(r.status, 'held'); assert.equal(r.reason, 'claims-unreadable'); assert.equal(c.launches(), 0); assert.ok(!hasOutcome(c, a.request_id))
  assert.equal((await L.tick(c.opt())).reason, 'claims-unreadable'); assert.equal(c.launches(), 0)
  // 대조군: 정상적인 빈 claims 에서는 같은 요청이 실행된다 → 위 정지는 오류 때문
  fs.rmSync(c.p.claims); const r2 = await L.tick(c.opt()); assert.equal(r2.status, 'done'); assert.equal(c.launches(), 1)
})

test('보류 기록 실패(두 tick): 보류를 확인하지 못하면 종결 outcome 을 게시하지 않고, 다음 tick 이 fail-closed 로 복구하며 기동은 끝까지 0', async () => {
  // (i) 보류 쓰기 자체가 실패 → 보류 없음·outcome 없음·기동 0; 다음 tick 에서 보류 → outcome 순서로 복구
  { const c = ctx(); await ready(c); const a = c.approve(); const b = c.approve(later()); claimOf(c, a.request_id)
    const r1 = await L.tick(c.opt('ok', { holdFs: { write: diskFull } })); assert.equal(r1.status, 'held'); assert.equal(r1.reason, 'fail-hold-unwritable')
    assert.ok(!fs.existsSync(c.p.failHold)); assert.ok(!hasOutcome(c, a.request_id)); assert.ok(hasClaim(c, a.request_id)); assert.ok(!hasClaim(c, b.request_id)); assert.equal(c.launches(), 0)
    const r2 = await L.tick(c.opt()); assert.equal(r2.reason, 'verified-fail-hold'); assert.ok(fs.existsSync(c.p.failHold)); assert.equal(c.outcome(a.request_id).reason, 'interrupted-unconfirmed'); assert.equal(c.launches(), 0); assert.ok(!hasClaim(c, b.request_id)) }
  // (ii) 파일은 써졌으나 디렉터리 항목 내구성 미확인 → 종결 outcome 미게시(보류 파일은 더 안전한 쪽으로 남김), 이후 tick 도 기동 0, 자동 재개 없음
  { const c = ctx(); await ready(c); const a = c.approve(); const b = c.approve(later()); claimOf(c, a.request_id)
    const r1 = await L.tick(c.opt('ok', { holdFs: { fsyncDir: () => false } })); assert.equal(r1.reason, 'fail-hold-unwritable')
    assert.ok(!hasOutcome(c, a.request_id)); assert.equal(c.launches(), 0)
    for (let i = 0; i < 2; i++) { assert.equal((await L.tick(c.opt())).reason, 'verified-fail-hold') }
    assert.equal(c.launches(), 0); assert.ok(!hasClaim(c, b.request_id)); assert.ok(fs.existsSync(c.p.failHold)) }
  // (iii) 검증된 FAIL 의 발송 전 보류가 쓰이지 않음: 종결 outcome 으로 claim 을 가리지 않는다(비종결) → 다음 tick 이 복구
  { const bad = { checksOverride: { syntax: ['a.cjs'], tests: ['bad.test.cjs'] } }
    const c = ctx(); await ready(c); const a = c.approve(); const b = c.approve(later())
    const r1 = await L.tick(c.opt('ok', { ...bad, holdFs: { write: diskFull } })); assert.equal(r1.status, 'failed'); assert.equal(r1.reason, 'fail-hold-unwritable'); assert.equal(c.launches(), 0)
    assert.ok(!hasOutcome(c, a.request_id)); assert.ok(hasClaim(c, a.request_id)); assert.ok(!fs.existsSync(c.p.failHold))
    const r2 = await L.tick(c.opt()); assert.equal(r2.reason, 'verified-fail-hold'); assert.equal(c.outcome(a.request_id).reason, 'interrupted-unconfirmed'); assert.ok(fs.existsSync(c.p.failHold)); assert.equal(c.launches(), 0); assert.ok(!hasClaim(c, b.request_id)) }
})

// 최종 경계: 대표님 세션 게이트(g2) 직후 seam(afterOwnerGate)에서 상태를 바꾼다 = 이른 발송 전 확인을 모두 통과한 뒤에 생긴 변화
async function finalCase(mkHook, o) {
  const c = ctx(); await (o && o.ready ? o.ready(c) : readyStanding(c, o && o.over)); const a = c.approve(o && o.ttl ? { ttlMin: o.ttl } : {}); assert.equal(a.status, 'approved')
  const st = { off: 0 }; const r = await L.tick(c.opt('ok', { now: () => Date.now() + st.off, afterOwnerGate: mkHook(c, st, a) }))
  return { c, a, r }
}
const expectNoLaunch = async (x, reason) => {
  assert.equal(x.r.reason, reason, JSON.stringify(x.r)); assert.equal(x.c.launches(), 0); assert.equal(x.c.outcome(x.a.request_id).reason, reason); assert.ok(hasClaim(x.c, x.a.request_id)); assert.ok(!fs.existsSync(path.join(x.c.p.results, x.a.request_id + '.json')))
  await L.tick(x.c.opt('ok', { now: x.c.clock })); assert.equal(x.c.launches(), 0, '재발송 0')
}

test('최종 경계(대조군): seam 이 아무것도 안 바꾸면 정상 done — 아래 거부는 seam 이 만든 변화 때문', async () => {
  const x = await finalCase(() => () => {}); assert.equal(x.r.status, 'done'); assert.equal(x.c.launches(), 1)
})

test('최종 경계: 이른 확인 뒤에 생긴 KILL·타 보류 → 정지 표지가 마지막에 잡아 기동 0', async () => {
  let x = await finalCase((c) => () => fs.writeFileSync(path.join(c.base, 'KILL'), '')); assert.equal(x.r.status, 'failed'); await expectNoLaunch(x, 'before-send-kill-switch')
  x = await finalCase((c) => () => fs.writeFileSync(path.join(c.base, 'FAIL-HOLD'), JSON.stringify({ reason: 'verified-fail', request_id: 'MC-LIVE-00000000T000000-aaaaaa' }))); assert.equal(x.r.status, 'failed'); await expectNoLaunch(x, 'before-send-verified-fail-hold')
})

test('최종 경계: 이른 확인 뒤에 마감이 지남 — 요청 유효기간·대표님 증거 구간·워렌 승인 구간 → 각각 기동 0', async () => {
  // 요청 마감(TTL 6h): 7시간 뒤
  let x = await finalCase((c, st) => () => { st.off = 7 * HR }); assert.equal(x.r.status, 'failed'); await expectNoLaunch(x, 'before-send-expired')
  // 대표님(owner) 증거 구간이 먼저 끝남
  x = await finalCase((c, st) => () => { st.off = 3 * HR }, { over: { valid_until: iso(Date.now() + 2 * HR) } }); assert.equal(x.r.status, 'failed'); await expectNoLaunch(x, 'before-send-owner-evidence-expired')
  // 평가자(워렌) 승인 구간이 먼저 끝남
  x = await finalCase((c, st) => () => { st.off = 3 * HR }, { ready: async (c) => { writeStanding(c); commit(c.repo, 's'); c.writeWarren({ valid_until: iso(Date.now() + 2 * HR) }); assert.equal(L.pin(c.common).status, 'pinned'); assert.equal((await L.tick(c.opt())).status, 'idle') } })
  assert.equal(x.r.status, 'failed'); await expectNoLaunch(x, 'before-send-warren-approval-time')
})

test('최종 경계: 검사 도중 KST 날짜가 바뀌면 발송 없이 보류(연속 실패 HALT 로 세지 않음)', async (t) => {
  const T = Date.now(); const off = 24 * HR - ((T + 9 * HR) % (24 * HR)) + 60e3 // 다음 KST 자정 + 1분
  if (off > 23.5 * HR) return t.skip('KST 자정 직후라 24h 요청 TTL 안에서 날짜 경계를 만들 수 없음')
  const x = await finalCase((c, st) => () => { st.off = off }, { ttl: 1440 })
  assert.equal(x.r.status, 'held'); assert.equal(x.r.reason, 'before-send-date-changed'); assert.equal(x.c.launches(), 0)
  const o = x.c.outcome(x.a.request_id); assert.equal(o.reason, 'before-send-date-changed'); assert.equal(o.deferred, true); assert.equal(o.completed, undefined); assert.equal(o.started, undefined)
  assert.equal(JSON.parse(fs.readFileSync(x.c.p.state, 'utf8')).consecutive_fails || 0, 0); assert.ok(!fs.existsSync(x.c.p.halt))
  await L.tick(x.c.opt('ok', { now: x.c.clock })); assert.equal(x.c.launches(), 0, '재발송 0')
})

test('최종 경계: 요청 파일이 심볼릭 링크로 바뀌거나 내용이 교체되면 기동 0 (읽기 불가·교체)', async () => {
  const q = (c, a) => path.join(c.p.queue, a.request_id + '.json')
  let x = await finalCase((c, st, a) => () => { const f = q(c, a); const copy = path.join(c.base, 'copy.json'); fs.copyFileSync(f, copy); fs.unlinkSync(f); fs.symlinkSync(copy, f) })
  assert.equal(x.r.status, 'failed'); await expectNoLaunch(x, 'before-send-request-unreadable')
  x = await finalCase((c, st, a) => () => { fs.appendFileSync(q(c, a), ' ') }); assert.equal(x.r.status, 'failed'); await expectNoLaunch(x, 'before-send-request-changed')
  x = await finalCase((c, st, a) => () => { fs.unlinkSync(q(c, a)) }); assert.equal(x.r.status, 'failed'); await expectNoLaunch(x, 'before-send-request-unreadable')
})

// ---- MC-CLAIM-DURABILITY-1611: claim·일일 예산·결과·종결 기록의 내구성, 정지 표지 판정 불가, 발송 직전 마감 (합성 저장소·임시 폴더·가짜 Claude 만, 운영 경로·실제 승인·큐 없음) ----
const B = require('./handoff-bus.cjs')
const budgetOf = (c) => (JSON.parse(fs.readFileSync(c.p.state, 'utf8')).daily || {}).runs
const underDir = (dir) => (f, rec) => { if (f.startsWith(dir + path.sep)) throw new Error('disk'); return B.writeExclusive(f, rec) } // 그 디렉터리 아래 쓰기만 실패

test('내구성 경로(대조군): 정상 실행은 예산·claim·결과·종결 기록의 디렉터리와 claim 의 상위까지 fsync 하고, 예산은 발송 전에 1 로 예약된다', async () => {
  const c = ctx(); await ready(c); c.approve(); const calls = []
  const r = await L.tick(c.opt('ok', { durFs: { fsyncDir: (d) => { calls.push(d); return true } } })); assert.equal(r.status, 'done', JSON.stringify(r))
  for (const d of [c.p.claims, c.p.results, c.p.outcomes, c.p.base]) assert.ok(calls.includes(d), d)
  assert.ok(calls.indexOf(c.p.claims) < calls.indexOf(c.p.results)); assert.equal(budgetOf(c), 1); assert.equal(c.launches(), 1)
})

test('claim 내구성 미확인(디렉터리·상위 항목 fsync 실패) → 발송 0·종결 기록 0, 다음 tick 이 보류로 복구, 원 요청 재발송 0; 항목이 전원 손실로 사라진 경우에도 발송은 정확히 1회', async () => {
  const cases = [['claims 디렉터리', (c) => ({ fsyncDir: (d) => d !== c.p.claims })],
    ['claims 상위 항목', (c) => { let seen = false; return { fsyncDir: (d) => { if (d === c.p.claims) seen = true; return !(seen && d === c.p.base) } } }]]
  for (const [name, mk] of cases) {
    const c = ctx(); await ready(c); const a = c.approve(); const b = c.approve(later())
    const r1 = await L.tick(c.opt('ok', { durFs: mk(c) })); assert.equal(r1.status, 'held', name); assert.equal(r1.reason, 'claim-unwritable', name)
    assert.equal(c.launches(), 0, name); assert.ok(!hasOutcome(c, a.request_id), name); assert.equal(budgetOf(c), 1, name) // 예약은 소비로 센다
    const r2 = await L.tick(c.opt()); assert.equal(r2.reason, 'verified-fail-hold', name); assert.equal(c.outcome(a.request_id).reason, 'interrupted-unconfirmed', name)
    assert.equal(c.launches(), 0, name); assert.ok(!hasClaim(c, b.request_id), name)
    fs.unlinkSync(c.p.failHold); const r3 = await L.tick(c.opt()); assert.equal(r3.request_id, b.request_id, name); assert.equal(c.launches(), 1, name) // a 는 한 번도 안 보냈고 이후에도 안 보낸다
    await L.tick(c.opt()); assert.equal(c.launches(), 1, name)
  }
  // 전원 손실 모사: 내구성 미확인으로 멈춘 뒤 claim 항목이 사라지면, 보낸 적이 없으므로 다시 적격이며 정확히 1회만 발송된다
  { const c = ctx(); await ready(c); const a = c.approve()
    await L.tick(c.opt('ok', { durFs: { fsyncDir: (d) => d !== c.p.claims } })); assert.equal(c.launches(), 0)
    fs.unlinkSync(path.join(c.p.claims, a.request_id + '.json')); const r = await L.tick(c.opt()); assert.equal(r.status, 'done'); assert.equal(c.launches(), 1)
    await L.tick(c.opt()); assert.equal(c.launches(), 1) }
  // claim 쓰기 자체가 실패: claim 없음·발송 0·종결 기록 0, 이후 정상 tick 에서 1회만
  { const c = ctx(); await ready(c); const a = c.approve()
    const r1 = await L.tick(c.opt('ok', { durFs: { write: diskFull } })); assert.equal(r1.reason, 'claim-unwritable'); assert.ok(!hasClaim(c, a.request_id)); assert.ok(!hasOutcome(c, a.request_id)); assert.equal(c.launches(), 0)
    assert.equal((await L.tick(c.opt())).status, 'done'); assert.equal(c.launches(), 1) }
})

test('일일 예산 예약이 내구적으로 확인돼야 발송한다: 쓰기 실패·유실·디렉터리 fsync 실패 → 발송 0·claim 0·종결 기록 0; 상태 파일 손상은 예산 초기화가 아니라 정지', async () => {
  for (const [name, hf] of [['throw', { state: () => { throw new Error('disk') } }], ['lost', { state: () => {} }], ['dirsync', { fsyncDir: () => false }]]) {
    const c = ctx(); await ready(c); const a = c.approve()
    const r1 = await L.tick(c.opt('ok', { durFs: hf })); assert.equal(r1.status, 'held', name); assert.equal(r1.reason, 'budget-unwritable', name)
    assert.equal(c.launches(), 0, name); assert.ok(!hasClaim(c, a.request_id), name); assert.ok(!hasOutcome(c, a.request_id), name)
    assert.equal((await L.tick(c.opt())).status, 'done', name); assert.equal(c.launches(), 1, name)
    if (name === 'dirsync') assert.equal(budgetOf(c), 2) // 디스크에 남은 예약은 소비로 센다(보수적)
  }
  const c = ctx(); await ready(c); const a = c.approve(); const good = fs.readFileSync(c.p.state, 'utf8')
  fs.writeFileSync(c.p.state, '{"daily":{"da'); const r = await L.tick(c.opt()); assert.equal(r.reason, 'state-unreadable'); assert.equal(c.launches(), 0); assert.ok(!hasClaim(c, a.request_id))
  fs.writeFileSync(c.p.state, good); assert.equal((await L.tick(c.opt())).status, 'done'); assert.equal(c.launches(), 1) // 대조군: 읽을 수 있으면 실행
})

test('정지 표지 확인 오류는 "표지 없음"이 아니다: 판정 불가 → 정지(대조군: 정상 경로는 통과), 끊어진 심볼릭 링크 표지도 정지', async () => {
  const d = tmp('maia-lr-sm-'); fs.writeFileSync(path.join(d, 'notdir'), 'x')
  const good = { kill: path.join(d, 'KILL'), halt: path.join(d, 'HALT'), failHold: path.join(d, 'FAIL-HOLD') }; const bad = (k) => ({ ...good, [k]: path.join(d, 'notdir', k) }) // ENOTDIR
  assert.equal(L.stopMarker(good, null), null)
  for (const k of ['kill', 'halt', 'failHold']) assert.equal(L.stopMarker(bad(k), null), 'stop-marker-unprobeable', k)
  fs.writeFileSync(good.halt, ''); assert.equal(L.stopMarker(good, null), 'halted')
  const c = ctx(); await ready(c); const a = c.approve(); fs.symlinkSync(path.join(c.base, 'nowhere'), c.p.failHold) // existsSync 라면 '없음'으로 보였을 표지
  const r = await L.tick(c.opt()); assert.equal(r.status, 'held'); assert.equal(r.reason, 'verified-fail-hold'); assert.equal(c.launches(), 0); assert.ok(!hasClaim(c, a.request_id))
})

test('발송 직전 마감: 요청 마감이 (기동+실행 한도) 안이면 보수적으로 보내지 않는다 — 대조군은 마감이 충분히 멀면 정상 done', async () => {
  let x = await finalCase((c, st) => () => { st.off = 45e3 }, { ttl: 1 }); assert.equal(x.r.status, 'failed'); await expectNoLaunch(x, 'before-send-near-deadline')
  x = await finalCase((c, st) => () => { st.off = 20e3 }, { ttl: 1 }); assert.equal(x.r.status, 'done', JSON.stringify(x.r)); assert.equal(x.c.launches(), 1)
})

test('결과·done 게시: 내구적으로 새로 만들어지지 않으면 done 없음(거짓 완료 0) — 종결 기록 없이 claim 만 남고 다음 tick 이 보류로 복구, 재발송 0', async () => {
  const cases = [['결과 쓰기 실패', (c) => ({ write: underDir(c.p.results) }), 'result-unwritable'], ['done 쓰기 실패', (c) => ({ write: underDir(c.p.outcomes) }), 'outcome-unwritable'],
    ['결과 디렉터리 fsync 실패', (c) => ({ fsyncDir: (d) => d !== c.p.results }), 'result-unwritable']]
  for (const [name, mk, reason] of cases) {
    const c = ctx(); await ready(c); const a = c.approve(); const b = c.approve(later())
    const r = await L.tick(c.opt('ok', { durFs: mk(c) })); assert.equal(r.status, 'failed', name); assert.equal(r.reason, reason, name); assert.equal(c.launches(), 1, name)
    assert.ok(!hasOutcome(c, a.request_id), name); assert.ok(hasClaim(c, a.request_id), name); assert.equal(L.status({ base: c.base }).done, 0, name)
    const r2 = await L.tick(c.opt()); assert.equal(r2.reason, 'verified-fail-hold', name); assert.equal(c.outcome(a.request_id).reason, 'interrupted-unconfirmed', name)
    assert.equal(c.launches(), 1, name); assert.ok(!hasClaim(c, b.request_id), name); assert.equal(L.status({ base: c.base }).done, 0, name)
  }
  { const c = ctx(); await ready(c); const a = c.approve(); fs.mkdirSync(c.p.results, { recursive: true }); fs.writeFileSync(path.join(c.p.results, a.request_id + '.json'), '{"stale":1}') // 이미 있는 결과는 덮어쓰지도 done 으로 인정하지도 않는다
    const r = await L.tick(c.opt()); assert.equal(r.reason, 'result-exists'); assert.ok(!hasOutcome(c, a.request_id)); assert.equal(L.status({ base: c.base }).done, 0)
    assert.equal(fs.readFileSync(path.join(c.p.results, a.request_id + '.json'), 'utf8'), '{"stale":1}') }
})

test('완료 게시 직전 범위 재확인: 실행 도중 워렌 승인이 사라지면 done·결과 없음(거짓 완료 0), 재발송 0', async () => {
  const c = ctx(); await ready(c); const a = c.approve()
  const r = await L.tick(c.opt('unwarren', { env: { ...process.env, FAKE_MODE: 'unwarren', FAKE_COUNT: c.cnt, FAKE_WARREN: c.warren } }))
  assert.equal(r.status, 'failed', JSON.stringify(r)); assert.equal(r.reason, 'after-run-warren-approval-missing'); assert.equal(c.launches(), 1)
  const o = c.outcome(a.request_id); assert.equal(o.outcome, 'failed'); assert.equal(o.completed, undefined); assert.ok(!fs.existsSync(path.join(c.p.results, a.request_id + '.json')))
  await L.tick(c.opt()); assert.equal(c.launches(), 1)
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

// ---- MC 하루 실행 상한 제거(대표님 2026-12-14 명시 지시): 별도 엄격 스키마의 'none' 만. 합성 증거·임시 폴더·가짜 Claude 만 ----
const todayKst = () => G.kstDate(Date.now())
const noCapDateEv = (c, over) => ({ authority: 'owner-direct', daily_run_cap: 'none', forbidden: [...G.STANDING_FORBIDDEN], host: 'H', kinds: [KIND], project: 'MC', repo: c.repo, requires: [...G.STANDING_REQUIRES],
  schema: G.NO_CAP_DATE_SCHEMA, source_instructions: ['test-no-daily-cap'], tz: 'Asia/Seoul', valid_date: todayKst(), ...(over || {}) })
const noCapStandingEv = (c, over) => { const s = standingEv(c); delete s.max_daily_runs; return { ...s, daily_run_cap: 'none', schema: G.NO_CAP_STANDING_SCHEMA, ...(over || {}) } }
const writeEv = (c, ev) => fs.writeFileSync(path.join(c.repo, G.OWNER_EVIDENCE_REL), JSON.stringify(ev))
const dropKey = (o, k) => { const x = { ...o }; delete x[k]; return x }

test('하루 상한 해석(dailyCapOf): 기존 숫자 상한은 그대로(낮은 값 존중·하드 상한 4), 상한 없음은 전용 스키마+none 만, 그 밖은 0(fail-closed)', () => {
  const c = { repo: '/r' }; const H = L.LIMITS.MAX_DAILY_RUNS
  const legacy = (n) => ({ schema: 'maia.live-owner-scope.v1', max_daily_runs: n })
  assert.equal(G.dailyCapOf(legacy(4), H), 4); assert.equal(G.dailyCapOf(legacy(2), H), 2); assert.equal(G.dailyCapOf(legacy(1), H), 1); assert.equal(G.dailyCapOf(legacy(9), H), 4)
  for (const bad of [0, -1, '4', null, undefined, 2.5, NaN, Infinity, 'none']) assert.equal(G.dailyCapOf(legacy(bad), H), 0, String(bad))
  assert.equal(G.dailyCapOf({ schema: 'maia.live-owner-scope.v1' }, H), 0) // 값 없음 = 예전엔 NaN 비교로 무제한처럼 동작할 수 있었다 → 이제 정지
  assert.equal(G.dailyCapOf({ ...standingEv(c), max_daily_runs: 3 }, H), 3)
  assert.equal(G.dailyCapOf(noCapDateEv(c), H), Infinity); assert.equal(G.dailyCapOf(noCapStandingEv(c), H), Infinity)
  assert.equal(G.dailyCapOf({ ...noCapDateEv(c), max_daily_runs: 4 }, H), 0) // 섞인 형태 거부
  assert.equal(G.dailyCapOf({ ...noCapDateEv(c), daily_run_cap: 'None' }, H), 0); assert.equal(G.dailyCapOf({ ...noCapDateEv(c), daily_run_cap: true }, H), 0)
  assert.equal(G.dailyCapOf({ ...legacy(4), daily_run_cap: 'none' }, H), 0); assert.equal(G.dailyCapOf({ ...legacy(4), schema: G.STANDING_SCHEMA, daily_run_cap: 'none' }, H), 0) // 기존 스키마에 none 을 끼워도 상한 해제 아님
  for (const x of [null, undefined, 'x', 4]) assert.equal(G.dailyCapOf(x, H), 0)
})

test('하루 상한 없음 증거: 날짜형·상시형 모두 엄격 — 유효 대조군, 그 밖 필드·값·범위·만료 오류는 모두 거부', () => {
  const c = ctx(); const n = Date.now(); const yesterday = G.kstDate(n - 24 * HR)
  writeEv(c, noCapDateEv(c)); assert.equal(G.readOwnerEvidence(c.repo, n, want(c)).err, undefined)
  writeEv(c, noCapStandingEv(c)); assert.equal(G.readOwnerEvidence(c.repo, n, want(c)).err, undefined)
  const dateCases = [
    [{ daily_run_cap: 'None' }, 'owner-evidence-invalid'], [{ daily_run_cap: 'unlimited' }, 'owner-evidence-invalid'], [{ daily_run_cap: 0 }, 'owner-evidence-invalid'], [{ daily_run_cap: null }, 'owner-evidence-invalid'], [{ daily_run_cap: true }, 'owner-evidence-invalid'],
    [{ max_daily_runs: 4 }, 'owner-evidence-invalid'], [{ extra_field: 1 }, 'owner-evidence-invalid'], [{ authority: 'x' }, 'owner-evidence-invalid'], [{ tz: 'UTC' }, 'owner-evidence-invalid'],
    [{ valid_date: yesterday }, 'owner-evidence-not-today'], [{ valid_date: '2026-02-31' }, 'owner-evidence-invalid'], [{ valid_date: '20261214' }, 'owner-evidence-invalid'], [{ valid_date: 20261214 }, 'owner-evidence-invalid'],
    [{ kinds: [KIND, 'other-kind'] }, 'owner-evidence-scope'], [{ kinds: ['other-kind'] }, 'owner-evidence-scope'], [{ host: 'X' }, 'owner-evidence-scope'], [{ repo: '/elsewhere' }, 'owner-evidence-scope'], [{ project: 'BC' }, 'owner-evidence-scope'],
    [{ forbidden: ['github-push-pr-merge'] }, 'owner-evidence-restrictions'], [{ requires: G.STANDING_REQUIRES.slice(0, 2) }, 'owner-evidence-restrictions'], [{ source_instructions: [] }, 'owner-evidence-invalid'],
  ]
  for (const [over, err] of dateCases) { writeEv(c, noCapDateEv(c, over)); assert.equal(G.readOwnerEvidence(c.repo, n, want(c)).err, err, 'date ' + JSON.stringify(over)) }
  for (const k of ['daily_run_cap', 'valid_date', 'forbidden']) { writeEv(c, dropKey(noCapDateEv(c), k)); assert.equal(G.readOwnerEvidence(c.repo, n, want(c)).err, 'owner-evidence-invalid', 'missing ' + k) }
  const standCases = [
    [{ daily_run_cap: 'None' }, 'owner-evidence-invalid'], [{ max_daily_runs: 4 }, 'owner-evidence-invalid'], [{ revoked: true }, 'owner-evidence-revoked'],
    [{ valid_until: iso(n - 1000) }, 'owner-evidence-expired'], [{ valid_from: iso(n + HR) }, 'owner-evidence-not-yet-valid'], [{ valid_from: iso(n - HR), valid_until: iso(n - HR + 7 * 24 * HR + 1000) }, 'owner-evidence-window'],
    [{ kinds: ['other-kind'] }, 'owner-evidence-scope'], [{ forbidden: [...G.STANDING_FORBIDDEN].reverse() }, 'owner-evidence-restrictions'],
  ]
  for (const [over, err] of standCases) { writeEv(c, noCapStandingEv(c, over)); assert.equal(G.readOwnerEvidence(c.repo, n, want(c)).err, err, 'standing ' + JSON.stringify(over)) }
  // 기존 스키마에 'none' 을 끼우면 필드 집합이 달라 거부(느슨한 해석 없음)
  writeEv(c, { ...c.evidence(), daily_run_cap: 'none' }); assert.equal(G.readOwnerEvidence(c.repo, n, want(c)).err, 'owner-evidence-invalid')
  writeEv(c, { ...dropKey(standingEv(c), 'max_daily_runs'), daily_run_cap: 'none' }); assert.equal(G.readOwnerEvidence(c.repo, n, want(c)).err, 'owner-evidence-invalid')
  // 기존 증거는 그대로 유효(대조군)
  writeEv(c, c.evidence()); assert.equal(G.readOwnerEvidence(c.repo, n, want(c)).err, undefined); writeEv(c, standingEv(c)); assert.equal(G.readOwnerEvidence(c.repo, n, want(c)).err, undefined)
})

test('하루 상한 없음: 승인된 요청 6건(>4) 모두 1회씩 done, 하루 횟수는 계속 세어 기록, 재발송·중복 0, 알 수 없는 종류 0', async () => {
  const c = ctx({ evidence: (cc) => noCapDateEv(cc) }); await ready(c)
  assert.equal(c.approve({ kind: 'other-kind' }).reason, 'kind-not-allowed')
  const ids = []
  for (let i = 0; i < 6; i++) { const a = c.approve(); assert.equal(a.status, 'approved', JSON.stringify(a)); ids.push(a.request_id); const r = await L.tick(c.opt()); assert.equal(r.status, 'done', i + JSON.stringify(r)); assert.equal(r.request_id, a.request_id) }
  assert.equal(c.launches(), 6); assert.equal(budgetOf(c), 6); assert.equal(L.status({ base: c.base }).daily.runs, 6)
  const log = c.logText(); assert.equal((log.match(/"ev":"claim"/g) || []).length, 6); assert.ok(log.includes('"daily_cap":"none"')); assert.ok(log.includes('"daily_runs":6')); assert.ok(!log.includes('daily-cap'))
  for (let i = 0; i < 3; i++) assert.equal((await L.tick(c.opt())).status, 'idle')
  assert.equal(c.launches(), 6); for (const id of ids) assert.equal(c.outcome(id).outcome, 'done')
})

test('하루 상한 없음이어도 정지 장치는 그대로: 대표님 세션·KILL·검증된 FAIL 보류·만료(오늘 아님) → 기동 0', async () => {
  let c = ctx({ evidence: (cc) => noCapDateEv(cc) }); await ready(c)
  for (let i = 0; i < 5; i++) { c.approve(); assert.equal((await L.tick(c.opt())).status, 'done') }
  const fa = c.approve(); const rf = await L.tick(c.opt('ok', { checksOverride: { syntax: ['a.cjs'], tests: ['bad.test.cjs'] } })); assert.equal(rf.verdict, 'FAIL'); assert.equal(rf.request_id, fa.request_id); assert.equal(c.launches(), 6)
  const b = c.approve(); assert.equal((await L.tick(c.opt())).reason, 'verified-fail-hold'); assert.equal(c.launches(), 6); assert.ok(!hasClaim(c, b.request_id))
  c = ctx({ evidence: (cc) => noCapDateEv(cc) }); await ready(c); c.approve(); c.ownerLive(4242)
  const ro = await L.tick(c.opt()); assert.equal(ro.status, 'held'); assert.match(ro.reason, /^owner-/); assert.equal(c.launches(), 0)
  c = ctx({ evidence: (cc) => noCapDateEv(cc) }); await ready(c); c.approve(); fs.writeFileSync(c.p.kill, ''); assert.equal((await L.tick(c.opt())).status, 'killed'); assert.equal(c.launches(), 0)
  c = ctx({ evidence: (cc) => noCapDateEv(cc) }); await ready(c); const exp = c.approve()
  const future = Date.now() + 2 * 24 * HR
  const evPath = path.join(c.repo, G.OWNER_EVIDENCE_REL)
  const owner = JSON.parse(fs.readFileSync(evPath, 'utf8'))
  assert.equal(G.readOwnerEvidence(c.repo, future, { project: 'MC', host: owner.host, repo: owner.repo, kinds: ['mc-verify-summary-v1'] }).err, 'owner-evidence-not-today')
  // 요청 TTL도 먼저 만료된다. tick은 승인 사슬 검사 전에 만료 요청을 걸러 idle로 돌아온다.
  const rx = await L.tick(c.opt('ok', { now: () => future })); assert.equal(rx.status, 'idle'); assert.equal(c.launches(), 0); assert.ok(!hasClaim(c, exp.request_id))
})

test('기존 증거의 명시적 낮은 상한은 그대로 승인된 상한: max_daily_runs 2 → 2건 뒤 daily-cap, 요청은 소비되지 않음', async () => {
  const c = ctx({ evidence: (cc) => ({ ...cc.evidence(), max_daily_runs: 2 }) }); await ready(c)
  for (let i = 0; i < 2; i++) { c.approve(); assert.equal((await L.tick(c.opt())).status, 'done') }
  const a = c.approve(); const r = await L.tick(c.opt()); assert.equal(r.reason, 'daily-cap'); assert.equal(c.launches(), 2); assert.ok(!hasClaim(c, a.request_id)); assert.ok(!hasOutcome(c, a.request_id))
  assert.ok(c.logText().includes('"daily_cap":2'))
})

// ---- MC-HANDOFF-0326: 일반 tick 과 사슬(가시 인계) 경로의 공유 잠금·예약 ----
test('사슬 예약: 일반 tick 은 예약된 요청을 읽지도 기록하지도 않는다(디스크에 미처리로 남음), 예약 없는 요청만 처리', async () => {
  const c = ctx(); await ready(c)
  const a = c.approve(); const b = c.approve()
  const [first, second] = [a.request_id, b.request_id].sort()
  fs.mkdirSync(c.p.reserved, { recursive: true }); fs.writeFileSync(path.join(c.p.reserved, first + '.json'), JSON.stringify({ request_id: first }))
  const r = await L.tick(c.opt()); assert.equal(r.status, 'done', JSON.stringify(r)); assert.equal(r.request_id, second); assert.equal(c.launches(), 1)
  const r2 = await L.tick(c.opt()); assert.equal(r2.status, 'idle'); assert.equal(c.launches(), 1)
  for (const d of [c.p.claims, c.p.outcomes, c.p.results]) assert.equal(fs.existsSync(path.join(d, first + '.json')), false, d)
  assert.ok(fs.existsSync(path.join(c.p.queue, first + '.json')))
})

test('사슬 포인터: 놓여 있고 소비 전이면 일반 tick 은 선택 0(chain-active), 소비 표시 뒤에는 다시 처리; 해시 파일만·읽기 불가도 정지', async () => {
  const c = ctx(); await ready(c); const a = c.approve()
  const raw = JSON.stringify({ schema: 'maia.chain-pointer.v1', project: 'MC', plan_sha: 'a'.repeat(64), created_at: '2026-12-14T00:00:00Z', expires_at: '2026-12-14T01:00:00Z' })
  fs.writeFileSync(c.p.chainPointer, raw, { mode: 0o600 }); fs.writeFileSync(c.p.chainPointerPin, G.sha(raw) + '\n', { mode: 0o600 })
  const r = await L.tick(c.opt()); assert.equal(r.status, 'held'); assert.equal(r.reason, 'chain-active'); assert.equal(c.launches(), 0)
  assert.equal(fs.existsSync(path.join(c.p.claims, a.request_id + '.json')), false); assert.equal(fs.existsSync(path.join(c.p.outcomes, a.request_id + '.json')), false)
  fs.rmSync(c.p.chainPointer); assert.equal((await L.tick(c.opt())).reason, 'chain-active') // 해시 파일만 남음
  const other = path.join(c.base, 'elsewhere.json'); fs.writeFileSync(other, raw); fs.symlinkSync(other, c.p.chainPointer)
  assert.equal((await L.tick(c.opt())).reason, 'chain-pointer-unreadable'); assert.equal(c.launches(), 0)
  fs.rmSync(c.p.chainPointer); fs.writeFileSync(c.p.chainPointer, raw, { mode: 0o600 })
  fs.mkdirSync(c.p.chainRuns, { recursive: true }); fs.writeFileSync(path.join(c.p.chainRuns, G.sha(raw) + '.json'), '{}')
  const r3 = await L.tick(c.opt()); assert.equal(r3.status, 'done', JSON.stringify(r3)); assert.equal(c.launches(), 1)
})

test('공유 잠금: 일반 tick 이 tick.lock 을 쥔 동안 가시 인계 step 은 concurrent-tick(예약·선점·발송 0), 반대로 step 이 쥔 동안 일반 tick 도 concurrent-tick', async () => {
  const H = require('./visible-handoff.cjs')
  const c = ctx(); await ready(c); const a = c.approve(); const b = c.approve()
  let delivered = 0
  const plan = { plan_sha: 'a'.repeat(64), policy: H.POLICY_OFFLINE, jobs: [{ seq: 1, request_id: a.request_id }, { seq: 2, request_id: b.request_id }] }
  const deps = { adapter: { kind: 'visible-session', probe: async () => ({ ok: true }), deliver: async () => { delivered++; return { ok: true } } }, ownerGate: async () => ({ ok: true }) }
  const [x, y] = await Promise.all([L.tick(c.opt()), H.step({ base: c.base, plan, deps })])
  assert.equal(x.status, 'done'); assert.equal(y.reason, 'concurrent-tick'); assert.equal(fs.existsSync(c.p.reserved), false); assert.equal(delivered, 0)
  // step 이 잠금을 쥔 동안(잠금 안 예약 기록 시점)에 일반 tick 을 부른다 → concurrent-tick, 기동 0. tick 은 잠금 판정까지 await 없이 동기로 진행한다.
  const Bus = require('./handoff-bus.cjs'); let tp = null
  const done1 = x.request_id; const cnew = c.approve() // 일반 tick 이 이미 가져간 요청은 사슬이 가져가지 못한다(consumed-elsewhere)
  assert.equal((await H.step({ base: c.base, plan: { ...plan, plan_sha: 'b'.repeat(64), jobs: [{ seq: 1, request_id: done1 }] }, deps })).reason, 'consumed-elsewhere')
  const plan2 = { ...plan, jobs: [{ seq: 1, request_id: cnew.request_id }] }
  const s = await H.step({ base: c.base, plan: plan2, deps, durFs: { write: (f, rec) => { if (!tp) tp = L.tick(c.opt()); return Bus.writeExclusive(f, rec) } } })
  const tr = await tp; assert.equal(tr.reason, 'concurrent-tick'); assert.equal(c.launches(), 1); assert.equal(delivered, 0)
  assert.equal(s.status, 'held'); assert.equal(s.reason, 'target-missing') // 대상 파일이 없으므로 발송 0
  assert.equal(fs.existsSync(path.join(c.p.claims, cnew.request_id + '.json')), false)
})

test('선점 직전 재확인: 잠금 안 첫 확인 뒤(선택~claim 사이)에 사슬 포인터가 놓이면 예산·claim·기동 0', async () => {
  const c = ctx(); await ready(c); const a = c.approve()
  const raw = JSON.stringify({ schema: 'maia.chain-pointer.v1', project: 'MC', plan_sha: 'a'.repeat(64), created_at: '2026-12-14T00:00:00Z', expires_at: '2026-12-14T01:00:00Z' })
  const o = c.opt(); let placed = 0; const bin = o.claudeBin; delete o.claudeBin
  // 첫 사슬 확인 뒤의 첫 옵션 읽기(승인 사슬 재평가의 {...o} 펼침)에서 포인터를 둔다
  Object.defineProperty(o, 'claudeBin', { enumerable: true, get () { if (!placed++) { fs.writeFileSync(c.p.chainPointer, raw, { mode: 0o600 }); fs.writeFileSync(c.p.chainPointerPin, G.sha(raw) + '\n', { mode: 0o600 }) } return bin } })
  const st0 = JSON.parse(fs.readFileSync(c.p.state, 'utf8'))
  const r = await L.tick(o); assert.equal(r.status, 'held'); assert.equal(r.reason, 'chain-active'); assert.equal(r.request_id, a.request_id)
  assert.ok(placed > 0); assert.equal(c.launches(), 0)
  assert.equal(fs.existsSync(path.join(c.p.claims, a.request_id + '.json')), false)
  const st1 = JSON.parse(fs.readFileSync(c.p.state, 'utf8')); assert.equal((st1.daily || {}).runs || 0, (st0.daily || {}).runs || 0)
})
