// node --test scripts/maia-handoff/standing-batch.test.cjs — MC-STANDING-ENTRY-1722. 합성 저장소·임시 폴더·가짜 Claude(fixtures/fake-claude-summary.cjs)·합성 워렌 승인/계획만.
// 실제 Claude·운영 pin·운영 승인·systemd·WSL·GitHub 없음. 모든 tick 은 임시 base 에서만 돈다.
'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs'); const os = require('os'); const path = require('path')
const { spawnSync } = require('child_process')
const L = require('./live-runner.cjs')
const G = require('./live-guard.cjs')
const S = require('./standing-batch.cjs')
const B = require('./handoff-bus.cjs')
const Bridge = require('./approved-bridge.cjs')

const FAKE = path.join(__dirname, 'fixtures', 'fake-claude-summary.cjs')
fs.chmodSync(FAKE, 0o755)
const SRC = path.join(__dirname, 'standing-batch.cjs')
const TMP = []
test.after(() => { for (const d of TMP) fs.rmSync(d, { recursive: true, force: true }) })
const tmp = (p) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), p)); TMP.push(d); return fs.realpathSync(d) }
const g = (d, ...a) => spawnSync('git', ['-C', d, ...a], { encoding: 'utf8' })
const commit = (d, m) => { g(d, 'add', '.'); g(d, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '-m', m) }
const KIND = 'mc-verify-summary-v1'
const NS = 'pid:[4026530002]'
const FULL_PIN = ['a.cjs', G.OWNER_EVIDENCE_REL, ...S.REQUIRED_PINNED]

function ctx(opts) {
  const o = opts || {}
  const c = { repo: tmp('maia-sb-repo-'), base: tmp('maia-sb-base-'), own: tmp('maia-sb-owner-'), tx: tmp('maia-sb-tx-'), warren: tmp('maia-sb-warren-'), cnt: path.join(tmp('maia-sb-cnt-'), 'n'), live: {}, pinFiles: o.pinFiles || FULL_PIN }
  c.paths = { wslRegistry: path.join(c.own, 'reg'), winRegistry: path.join(c.own, 'winreg'), transcriptDirs: [path.join(c.own, 'tx')], wslMcCwds: [c.repo], winMcCwds: [], mcNames: ['MC_DESKTOP'] }
  for (const d of [c.paths.wslRegistry, c.paths.winRegistry, c.paths.transcriptDirs[0]]) fs.mkdirSync(d, { recursive: true })
  g(c.repo, 'init', '-q')
  fs.writeFileSync(path.join(c.repo, 'f'), 'a'); fs.writeFileSync(path.join(c.repo, 'a.cjs'), 'module.exports = 1\n')
  fs.writeFileSync(path.join(c.repo, 't.test.cjs'), "require('node:test')('ok', () => {})\n")
  fs.writeFileSync(path.join(c.repo, 'bad.test.cjs'), "require('node:test')('bad', () => { throw new Error('x') })\n")
  for (const f of S.REQUIRED_PINNED) { fs.mkdirSync(path.dirname(path.join(c.repo, f)), { recursive: true }); fs.writeFileSync(path.join(c.repo, f), '// stub for pin membership\n') }
  c.evidence = () => ({ authority: 'owner-direct', forbidden: ['github-push-pr-merge'], host: 'H', kinds: [KIND], max_daily_runs: 4, project: 'MC', repo: c.repo, requires: ['warren-approval-same-commit-and-manifest'],
    schema: 'maia.live-owner-scope.v1', source_instructions: ['test'], tz: 'Asia/Seoul', valid_date: G.kstDate(Date.now()) })
  fs.mkdirSync(path.join(c.repo, path.dirname(G.OWNER_EVIDENCE_REL)), { recursive: true })
  fs.writeFileSync(path.join(c.repo, G.OWNER_EVIDENCE_REL), JSON.stringify(typeof o.evidence === 'function' ? o.evidence(c) : c.evidence()))
  commit(c.repo, 'c')
  c.head = () => g(c.repo, 'rev-parse', 'HEAD').stdout.trim()
  fs.writeFileSync(path.join(c.warren, 'review-l2.md'), '# l2\n')
  c.writeWarren = () => {
    const m = G.manifest(c.repo, c.pinFiles); const ow = G.sha(fs.readFileSync(path.join(c.repo, G.OWNER_EVIDENCE_REL)))
    fs.writeFileSync(G.warrenFile(c.warren, c.head()), JSON.stringify({ approved_at: new Date(Date.now() - 60e3).toISOString(), exec_commit: c.head(), host: 'H', kinds: [KIND], manifest_sha: m.manifest_sha, owner_evidence_sha: ow, project: 'MC', repo: c.repo,
      review_refs: ['review-l2.md'], reviewer: 'warren', schema: 'maia.live-warren-approval.v1', valid_until: new Date(Date.now() + 24 * 3600e3).toISOString(), verdict: 'approved' }))
  }
  c.common = { base: c.base, hostname: 'H', allowedHosts: ['H'], allowedRepos: [c.repo], repo: c.repo, warrenDir: c.warren, pinFiles: c.pinFiles }
  c.opt = (mode, extra) => ({ ...c.common, claudeBin: FAKE, execTranscriptsDir: c.tx, ownerPaths: c.paths, pidNs: NS, startTicks: (pid) => c.live[pid] || null, pidExists: (pid) => pid in c.live,
    checksOverride: { syntax: ['a.cjs'], tests: ['t.test.cjs'] }, startTimeoutMs: 4000, runTimeoutMs: 15000, env: { ...process.env, FAKE_MODE: mode || 'ok', FAKE_COUNT: c.cnt }, ...(extra || {}) })
  // scope 는 시험 전용 seam — 운영 CLI 는 넘기지 않는다. expectedPlanSha 는 "외부에서 따로 확인한 정확한 계획 해시"를 흉내 낸다(writePlan 이 마지막으로 쓴 계획의 plan_sha; extra 로 덮어쓰기 가능).
  c.bopt = (mode, extra) => ({ ...c.opt(mode, extra), enabled: true, scope: { host: 'H', repo: c.repo }, expectedPlanSha: c.planSha, ...(extra && 'expectedPlanSha' in extra ? { expectedPlanSha: extra.expectedPlanSha } : {}) })
  c.launches = () => { try { return fs.readFileSync(c.cnt, 'utf8').length } catch (e) { return 0 } }
  c.approve = (extra) => L.approve({ ...c.common, kind: KIND, ...(extra || {}) })
  c.p = L.paths(c.base)
  c.outcome = (id) => JSON.parse(fs.readFileSync(path.join(c.p.outcomes, id + '.json'), 'utf8'))
  c.has = (dir, id) => fs.existsSync(path.join(c.p[dir], id + '.json'))
  c.writePlan = (ids, policy, mut) => {
    const pin = L.readPin(c.p).pin; const now = Date.now()
    const plan = { approved_at: B.utcNow(now - 60e3), exec_commit: pin.exec_commit, host: 'H',
      jobs: ids.map((id, i) => { const raw = fs.readFileSync(path.join(c.p.queue, id + '.json'), 'utf8'); return { raw_sha: G.sha(raw), request_id: id, request_sha: JSON.parse(raw).request_sha, seq: i + 1 } }),
      kind: KIND, manifest_sha: pin.manifest_sha, owner_evidence_sha: pin.owner_evidence_sha, plan_sha: '', predecessor_policy: policy || 'offline-low-risk-no-change', project: 'MC', repo: pin.repo,
      review_refs: ['review-l2.md'], reviewer: 'warren', schema: S.SCHEMA, valid_until: B.utcNow(now + 6 * 3600e3), verdict: 'approved', warren_approval_sha: pin.warren_approval_sha }
    if (mut) mut(plan)
    plan.plan_sha = S.planSha(plan); c.planSha = plan.plan_sha
    fs.writeFileSync(S.planFile(c.warren, pin.exec_commit), JSON.stringify(plan)); return plan
  }
  return c
}
// 워렌 승인 → pin → 빈 큐 tick(대표님 세션 목록 지문 기록)
async function ready(c) { c.writeWarren(); assert.equal(L.pin(c.common).status, 'pinned'); assert.equal((await L.tick(c.opt())).status, 'idle') }
// n 건 approve(기존 approve 경로 그대로) → 앞 2건으로 계획 작성
async function prep(n, policy, mut, opts) {
  const c = ctx(opts); await ready(c)
  c.ids = []; for (let i = 0; i < n; i++) { const a = c.approve(); assert.equal(a.status, 'approved', JSON.stringify(a)); c.ids.push(a.request_id) }
  c.plan = c.writePlan(c.ids.slice(0, 2), policy, mut); return c
}
const OKG = { preLaunchGuard: async () => ({ ok: true }) } // 정확 선택 tick 을 직접 부르는 시험 전용(운영 경로는 항상 makeGuard)
const directTick = async (c, idx) => { const gt = S.gate(c.bopt(), Date.now()); assert.ok(!gt.err, gt.err); return L.tick({ ...c.opt(), ...OKG, only: S.selectionOf(gt, gt.plan.jobs[idx]) }) }

test('정확히 2건: 계획의 두 요청만 순서대로 각각 1회 — 완료 증거 해시 포함, tick 호출 2회, 기동 2회', async () => {
  const c = await prep(2); const r = await S.runApprovedBatch(c.bopt())
  assert.equal(r.status, 'completed', JSON.stringify(r)); assert.equal(r.dispatched, 2); assert.equal(c.launches(), 2); assert.equal(r.activated, false)
  assert.deepEqual(r.completed.map((x) => x.request_id), c.ids)
  for (const x of r.completed) { assert.equal(x.verdict, 'PASS'); assert.match(x.result_sha, /^[0-9a-f]{64}$/); assert.match(x.outcome_sha, /^[0-9a-f]{64}$/) }
  for (const id of c.ids) { const oc = c.outcome(id); assert.equal(oc.outcome, 'done'); assert.equal(oc.verdict, 'PASS'); assert.equal(oc.started, true); assert.equal(oc.completed, true) }
  const claimAt = (id) => Date.parse(JSON.parse(fs.readFileSync(path.join(c.p.claims, id + '.json'), 'utf8')).at)
  assert.ok(claimAt(c.ids[1]) >= Date.parse(c.outcome(c.ids[0]).at), '둘째 claim 은 첫째 완료 기록 뒤')
})

test('재생·추가 항목: 같은 계획을 다시 불러도 기동 0(already-complete), 계획 밖 세 번째 승인 요청도 건드리지 않는다', async () => {
  const c = await prep(2); assert.equal((await S.runApprovedBatch(c.bopt())).status, 'completed')
  const extra = c.approve(); assert.equal(extra.status, 'approved')
  const r2 = await S.runApprovedBatch(c.bopt()); assert.equal(r2.status, 'already-complete', JSON.stringify(r2)); assert.equal(r2.dispatched, 0); assert.equal(c.launches(), 2)
  assert.ok(!c.has('claims', extra.request_id) && !c.has('outcomes', extra.request_id))
})

test('다른 큐 항목: 정렬상 앞서는 승인 요청이 있어도 계획 밖이면 읽지도 소비하지도 않는다(큐 순서·폴백 선택 없음)', async () => {
  const c = ctx(); await ready(c)
  const early = c.approve({ now: () => Date.now() - 3000 }); assert.equal(early.status, 'approved')
  c.ids = [c.approve().request_id, c.approve().request_id]; assert.ok(early.request_id < c.ids[0], '다른 항목이 큐 정렬상 먼저')
  c.writePlan(c.ids)
  const r = await S.runApprovedBatch(c.bopt()); assert.equal(r.status, 'completed', JSON.stringify(r)); assert.equal(c.launches(), 2)
  assert.ok(!c.has('claims', early.request_id) && !c.has('outcomes', early.request_id)); assert.ok(c.has('queue', early.request_id))
})

test('tick 정확 선택(only): 큐 앞쪽 요청을 건너뛰고 지정한 요청만, 같은 선택 재호출은 소비됨, 해시·필드 불일치·형식 오류는 소비 없이 held', async () => {
  const c = await prep(2); const gt = S.gate(c.bopt(), Date.now()); assert.ok(!gt.err, gt.err)
  const [a, b] = gt.plan.jobs
  assert.deepEqual(await L.tick({ ...c.opt(), ...OKG, only: { ...S.selectionOf(gt, b), request_sha: 'f'.repeat(64) } }), { status: 'held', reason: 'plan-mismatch', request_id: b.request_id })
  assert.equal((await L.tick({ ...c.opt(), ...OKG, only: { ...S.selectionOf(gt, b), raw_sha: 'f'.repeat(64) } })).reason, 'selected-digest-mismatch')
  assert.equal((await L.tick({ ...c.opt(), ...OKG, only: { ...S.selectionOf(gt, b), kind: 'other' } })).reason, 'selection-invalid')
  assert.equal((await L.tick({ ...c.opt(), ...OKG, only: { request_id: b.request_id } })).reason, 'selection-invalid')
  assert.deepEqual(await L.tick({ ...c.opt(), only: S.selectionOf(gt, b) }), { status: 'held', reason: 'selection-guard-missing' }) // 가드 없이는 정확 선택 모드 자체가 시작되지 않는다
  for (const bad of [null, undefined, 'x', {}]) assert.equal((await L.tick({ ...c.opt(), only: S.selectionOf(gt, b), preLaunchGuard: bad })).reason, 'selection-guard-missing')
  for (const gd of [async () => undefined, async () => ({ ok: 'yes' }), async () => { throw new Error('boom') }, async () => ({ ok: false, reason: 'x-reason' })]) { // 가드가 { ok:true } 가 아니면 발송 0 (이 요청은 소비됨)
    const cc = await prep(2); const g2 = S.gate(cc.bopt(), Date.now()); const rr = await L.tick({ ...cc.opt(), preLaunchGuard: gd, only: S.selectionOf(g2, g2.plan.jobs[0]) })
    assert.equal(rr.status, 'failed'); assert.match(rr.reason, /^before-send-guard-/); assert.equal(cc.launches(), 0)
  }
  assert.equal(c.launches(), 0); assert.ok(!c.has('claims', b.request_id) && !c.has('outcomes', b.request_id))
  const r = await L.tick({ ...c.opt(), ...OKG, only: S.selectionOf(gt, b) }); assert.equal(r.status, 'done', JSON.stringify(r)); assert.equal(r.request_id, b.request_id)
  assert.equal(c.launches(), 1); assert.ok(!c.has('claims', a.request_id) && !c.has('outcomes', a.request_id))
  assert.equal((await L.tick({ ...c.opt(), ...OKG, only: S.selectionOf(gt, b) })).reason, 'selected-consumed'); assert.equal(c.launches(), 1)
})

test('기본값은 정지: 스위치 없음·계획 없음·운영 호스트 아님·진입점 코드 미pin·계획 변조/만료/개수 오류 → 기동 0', async () => {
  let c = await prep(2); assert.equal((await S.runApprovedBatch({ ...c.bopt(), enabled: false })).status, 'disabled'); assert.equal((await S.runApprovedBatch({ ...c.bopt(), enabled: 'true' })).status, 'disabled')
  const prod = c.bopt(); delete prod.scope; assert.equal((await S.runApprovedBatch(prod)).reason, 'host-not-allowed') // 운영 고정값(TenBillion·mc-maia-autopilot)이 기본
  assert.equal((await S.runApprovedBatch({ ...c.bopt(), scope: { host: 'H', repo: '/elsewhere' } })).reason, 'repo-not-allowed')
  fs.unlinkSync(S.planFile(c.warren, c.head())); assert.equal((await S.runApprovedBatch(c.bopt())).reason, 'plan-missing')
  assert.equal(c.launches(), 0)
  c = await prep(2); const pf = S.planFile(c.warren, c.head()); const j = JSON.parse(fs.readFileSync(pf, 'utf8')); j.jobs[0].request_id = c.approve().request_id; fs.writeFileSync(pf, JSON.stringify(j))
  assert.equal((await S.runApprovedBatch(c.bopt())).reason, 'plan-tampered')
  c = await prep(2, undefined, (p) => { p.valid_until = B.utcNow(Date.now() - 1000) }); assert.equal((await S.runApprovedBatch(c.bopt())).reason, 'plan-expired')
  c = await prep(3); c.writePlan(c.ids, undefined); assert.equal((await S.runApprovedBatch(c.bopt())).reason, 'plan-jobs')
  c = await prep(2, undefined, (p) => { p.jobs[1].request_id = p.jobs[0].request_id }); assert.equal((await S.runApprovedBatch(c.bopt())).reason, 'plan-jobs')
  c = await prep(2, undefined, (p) => { p.reviewer = 'claude' }); assert.equal((await S.runApprovedBatch(c.bopt())).reason, 'plan-invalid')
  c = await prep(2, 'skip-l2'); assert.equal((await S.runApprovedBatch(c.bopt())).reason, 'plan-policy')
  c = await prep(2, undefined, (p) => { p.manifest_sha = 'f'.repeat(64) }); assert.equal((await S.runApprovedBatch(c.bopt())).reason, 'plan-not-pinned')
  assert.equal(c.launches(), 0)
  c = await prep(2, undefined, undefined, { pinFiles: ['a.cjs', G.OWNER_EVIDENCE_REL] }); assert.equal((await S.runApprovedBatch(c.bopt())).reason, 'batch-code-not-pinned'); assert.equal(c.launches(), 0)
  for (const x of [c]) assert.ok(!fs.existsSync(x.p.claims) || fs.readdirSync(x.p.claims).length === 0)
})

test('계획 요청 해시 불일치·요청 파일 없음: tick 이 소비 없이 거부 → 기동 0(해시 어긋남) / 첫 건만 실행(둘째 요청 파일 유실)', async () => {
  let c = await prep(2, undefined, (p) => { p.jobs[0].raw_sha = G.sha('x') })
  const r = await S.runApprovedBatch(c.bopt()); assert.equal(r.status, 'held'); assert.equal(r.reason, 'tick-held:selected-digest-mismatch'); assert.equal(c.launches(), 0)
  assert.ok(!c.has('claims', c.ids[0]) && !c.has('outcomes', c.ids[0]))
  c = await prep(2); fs.unlinkSync(path.join(c.p.queue, c.ids[1] + '.json'))
  const r2 = await S.runApprovedBatch(c.bopt()); assert.equal(r2.status, 'held', JSON.stringify(r2)); assert.equal(r2.reason, 'tick-held:selected-unreadable'); assert.equal(c.launches(), 1); assert.equal(r2.dispatched, 1)
})

test('검증된 FAIL: 첫 작업이 FAIL 이면 둘째 기동 0·영구 보류, 다시 불러도 기동 0', async () => {
  const c = await prep(2); const bad = { checksOverride: { syntax: ['a.cjs'], tests: ['bad.test.cjs'] } }
  const r = await S.runApprovedBatch(c.bopt('ok', bad)); assert.equal(r.status, 'stopped', JSON.stringify(r)); assert.equal(c.launches(), 1); assert.ok(fs.existsSync(c.p.failHold))
  assert.ok(!c.has('claims', c.ids[1]) && !c.has('outcomes', c.ids[1]))
  const r2 = await S.runApprovedBatch(c.bopt()); assert.equal(r2.status, 'held'); assert.equal(r2.reason, 'verified-fail-hold'); assert.equal(c.launches(), 1)
})

test('늦은 철회: 둘째 요청 철회(revoked)·첫 작업 뒤 워렌 승인 삭제·KILL → 둘째 기동 0', async () => {
  let c = await prep(2); assert.equal(L.revoke({ base: c.base, requestId: c.ids[1] }).status, 'revoked')
  let r = await S.runApprovedBatch(c.bopt()); assert.equal(r.status, 'stopped', JSON.stringify(r)); assert.equal(r.reason, 'closed-outcome-not-done:revoked'); assert.equal(c.launches(), 1)
  c = await prep(2) // 첫 작업 완료 뒤 둘째 호출 직전(거부권 포트)에 워렌 승인이 사라진다 → tick 의 승인 사슬 확인이 잡는다
  const revoke = async () => { fs.unlinkSync(G.warrenFile(c.warren, c.head())); return false }
  r = await S.runApprovedBatch(c.bopt('ok', { deps: { isVetoed: revoke } })); assert.equal(r.status, 'held', JSON.stringify(r)); assert.equal(r.reason, 'tick-held:warren-approval-missing'); assert.equal(c.launches(), 1)
  assert.ok(!c.has('claims', c.ids[1]))
  c = await prep(2); const kill = async () => { fs.writeFileSync(c.p.kill, ''); return false }
  r = await S.runApprovedBatch(c.bopt('ok', { deps: { isVetoed: kill } })); assert.notEqual(r.status, 'completed'); assert.equal(c.launches(), 1); assert.ok(!c.has('claims', c.ids[1]))
  c = await prep(2); r = await S.runApprovedBatch(c.bopt('ok', { deps: { isVetoed: async () => true } })); assert.equal(r.reason, 'vetoed'); assert.equal(c.launches(), 1)
  c = await prep(2); r = await S.runApprovedBatch(c.bopt('ok', { deps: { isVetoed: async () => undefined } })); assert.equal(r.reason, 'veto-unknown'); assert.equal(c.launches(), 1)
})

// MC-CLOCK-DIAG-1753: 시험 전용 진단. 직렬화된 증거 시각(outcome.at·result.started_at)과 현재 시계·단조 시계를 한 줄로 남긴다. 운영 시간 검증(validateDone)은 건드리지 않는다.
// 증거 시각은 B.utcNow() 로 초 단위 절삭(같은 프로세스·같은 Date.now) 되므로 started<=done 은 구성상 항상 성립한다 — 어긋나면 벽시계가 뒤로 뛴 것(아래 monotonic 필드와 대조).
const clockDiag = (c, id) => {
  const rd = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')) } catch (e) { return null } }
  const oc = rd(path.join(c.p.outcomes, id + '.json')); const rs = rd(path.join(c.p.results, id + '.json'))
  const startedAt = rs && rs.started_at; const at = oc && oc.at
  const sMs = typeof startedAt === 'string' ? Date.parse(startedAt) : NaN; const dMs = typeof at === 'string' ? Date.parse(at) : NaN
  return JSON.stringify({ id, outcome: oc && oc.outcome, started: oc && oc.started, outcome_at: at, result_started_at: startedAt, delta_done_minus_started_ms: dMs - sMs, wall_now: Date.now(), wall_iso: new Date().toISOString(),
    mono_ms: Number(process.hrtime.bigint() / 1000000n), perf_origin_plus_now: performance.timeOrigin + performance.now(), future_tol_ms: L.LIMITS.FUTURE_TOL_MS })
}
test('선행 작업 독립 재검증: 결과 요약 변조·요청 원문 교체·결과 파일 유실이면 다음 호출 0', async () => {
  const mk = async () => { const c = await prep(2); assert.equal((await directTick(c, 0)).status, 'done'); assert.equal(c.launches(), 1)
    // 픽스처 계약: 완료 증거 시각이 구성상 일관(started<=done<=지금+허용). 어긋나면 validateDone 이전에 여기서 원인(시계)을 직렬화해 보여준다.
    const dg = clockDiag(c, c.ids[0]); const d = JSON.parse(dg); assert.ok(Number.isFinite(d.delta_done_minus_started_ms) && d.delta_done_minus_started_ms >= 0, 'fixture-clock-inconsistent ' + dg); return c }
  let c = await mk(); const rf = path.join(c.p.results, c.ids[0] + '.json'); const rj = JSON.parse(fs.readFileSync(rf, 'utf8')); rj.summary += '\n추가'; fs.writeFileSync(rf, JSON.stringify(rj))
  let r = await S.runApprovedBatch(c.bopt()); assert.equal(r.status, 'stopped'); assert.equal(r.reason, 'closed-summary-digest-mismatch'); assert.equal(c.launches(), 1)
  c = await mk(); fs.appendFileSync(path.join(c.p.queue, c.ids[0] + '.json'), ' ')
  r = await S.runApprovedBatch(c.bopt()); assert.equal(r.reason, 'closed-request-superseded'); assert.equal(c.launches(), 1)
  c = await mk(); fs.unlinkSync(path.join(c.p.results, c.ids[0] + '.json'))
  r = await S.runApprovedBatch(c.bopt()); assert.equal(r.reason, 'closed-evidence-missing'); assert.equal(c.launches(), 1)
  c = await mk(); const of = path.join(c.p.outcomes, c.ids[0] + '.json'); const oj = JSON.parse(fs.readFileSync(of, 'utf8')); oj.started = false; fs.writeFileSync(of, JSON.stringify(oj))
  r = await S.runApprovedBatch(c.bopt()); assert.equal(r.reason, 'closed-start-evidence-missing'); assert.equal(c.launches(), 1)
  c = await mk(); const cf = path.join(c.p.claims, c.ids[0] + '.json'); const cj = JSON.parse(fs.readFileSync(cf, 'utf8')); cj.commit = '0'.repeat(40); fs.writeFileSync(cf, JSON.stringify(cj))
  r = await S.runApprovedBatch(c.bopt()); assert.equal(r.reason, 'closed-claim-mismatch'); assert.equal(c.launches(), 1)
  c = await mk(); r = await S.runApprovedBatch(c.bopt()); assert.equal(r.status, 'completed', JSON.stringify(r) + ' | ' + clockDiag(c, c.ids[0])); assert.equal(r.dispatched, 1); assert.equal(c.launches(), 2) // 대조군: 손대지 않으면 이어서 둘째만 실행
})

test('claim 만 남은(중단) 선행 작업: 재발송 0, 둘째 기동 0', async () => {
  const c = await prep(2); fs.mkdirSync(c.p.claims, { recursive: true }); fs.writeFileSync(path.join(c.p.claims, c.ids[0] + '.json'), JSON.stringify({ request_id: c.ids[0] }))
  const r = await S.runApprovedBatch(c.bopt()); assert.equal(r.status, 'held'); assert.equal(r.reason, 'in-flight-or-interrupted'); assert.equal(c.launches(), 0)
})

test('L2 정책(require-l2): 포트 없음 → 정지, 영수증 없음/FAIL/미검증 → 정지, 결속된 PASS 영수증 + 독립 검증 → 둘째만 실행', async () => {
  const c = await prep(2, 'require-l2'); assert.equal((await directTick(c, 0)).status, 'done')
  let r = await S.runApprovedBatch(c.bopt()); assert.equal(r.status, 'held'); assert.equal(r.reason, 'l2-port-missing'); assert.equal(c.launches(), 1)
  const gt = S.gate(c.bopt(), Date.now()); const v = S.validateDone(gt, gt.plan.jobs[0], Date.now()); assert.ok(v.ok, JSON.stringify(v))
  const completion = { project: 'MC', task_id: v.request_id, session_id: v.exec_session_id, commit: v.commit, completed_at: v.completed_at, evidence_sha: v.result_sha }
  const csha = Bridge.completionSha(completion)
  const receipt = (verdict, over) => { const x = { author: 'claude', chain_sha: gt.plan.plan_sha, commit: v.commit, completion_sha: csha, independent: true, issued_at: B.utcNow(Date.now()), predecessor_task_id: v.request_id, project: 'MC',
    receipt_sha: '', reviewer: 'warren', schema: Bridge.RECEIPT_SCHEMA, successor_task_id: c.ids[1], valid_until: B.utcNow(Date.now() + 10 * 60e3), verdict, ...(over || {}) }; x.receipt_sha = Bridge.receiptSha(x); return x }
  const ok = async () => ({ ok: true, verifier: 'warren-verifier' })
  const run = (rec, ver) => S.runApprovedBatch(c.bopt('ok', { deps: { readReceipt: async () => rec, verifyReceipt: ver || ok } }))
  r = await run(null); assert.equal(r.reason, 'l2-receipt-missing')
  r = await run(receipt('FAIL')); assert.equal(r.reason, 'l2-l2-fail')
  r = await run(receipt('PASS', { successor_task_id: c.ids[0] })); assert.match(r.reason, /^l2-receipt-mismatch/)
  r = await run(receipt('PASS', { author: 'warren' })); assert.equal(r.reason, 'l2-receipt-not-independent')
  r = await run(receipt('PASS'), async () => ({ ok: false })); assert.equal(r.reason, 'l2-receipt-unverified')
  assert.equal(c.launches(), 1)
  r = await run(receipt('PASS')); assert.equal(r.status, 'completed', JSON.stringify(r)); assert.equal(r.dispatched, 1); assert.equal(c.launches(), 2)
})

// ---- MC-OPERATING-GUARD-1734 회귀 ----
test('외부 pin 계획 해시: 없음·형식 오류·다른 해시 → 기동 0 / 자기 해시가 맞는 재봉인 대체 계획도 거부', async () => {
  const c = await prep(2); const pinned = c.planSha
  for (const bad of [undefined, null, '', 'abc', pinned.toUpperCase(), pinned + '0', 123]) {
    assert.equal((await S.runApprovedBatch(c.bopt('ok', { expectedPlanSha: bad }))).reason, 'plan-pin-missing')
    assert.equal(S.check({ ...c.bopt(), expectedPlanSha: bad }).reason, 'plan-pin-missing')
  }
  assert.equal((await S.runApprovedBatch(c.bopt('ok', { expectedPlanSha: 'f'.repeat(64) }))).reason, 'plan-pin-mismatch'); assert.equal(c.launches(), 0)
  c.writePlan(c.ids, undefined, (p) => { p.valid_until = B.utcNow(Date.now() + 5 * 3600e3) }) // 유효한 자기 해시를 가진 재봉인 대체본
  assert.notEqual(c.planSha, pinned); assert.equal(S.check(c.bopt()).status, 'ok') // 대체본 자체는 형식상 유효하다
  assert.equal((await S.runApprovedBatch(c.bopt('ok', { expectedPlanSha: pinned }))).reason, 'plan-pin-mismatch')
  assert.equal(S.check({ ...c.bopt(), expectedPlanSha: pinned }).reason, 'plan-pin-mismatch'); assert.equal(c.launches(), 0)
})

test('단계 사이 대체: 첫 작업 뒤·둘째 호출 직전에 재봉인 대체 계획이 쓰이면 가드가 막아 둘째 기동 0(호출자가 넘긴 가드로 덮을 수 없다)', async () => {
  const c = await prep(2); const pinned = c.planSha
  const swap = async () => { c.writePlan(c.ids, undefined, (p) => { p.valid_until = B.utcNow(Date.now() + 4 * 3600e3) }); return false }
  const r = await S.runApprovedBatch(c.bopt('ok', { expectedPlanSha: pinned, deps: { isVetoed: swap }, preLaunchGuard: async () => ({ ok: true }) }))
  assert.equal(r.status, 'held', JSON.stringify(r)); assert.equal(r.reason, 'tick-failed:before-send-guard-plan-pin-mismatch'); assert.equal(c.launches(), 1); assert.equal(r.dispatched, 1)
  assert.equal(c.outcome(c.ids[1]).outcome, 'failed'); assert.ok(!c.has('results', c.ids[1]))
})

test('긴 검증 중 늦은 변화: 계획 철회·선행 결과 변조·둘이 동시 → 느린 검증 뒤 가드가 닫는다(둘째 기동 0), 대조군은 둘째만 실행', async () => {
  const run = async (mutate, extra) => {
    const c = await prep(2); let n = 0
    const r = await S.runApprovedBatch(c.bopt('ok', { preLaunchGuard: async () => ({ ok: true }), afterOwnerGate: () => { if (++n === 2) mutate(c) }, ...(extra || {}) })) // 둘째 tick 의 느린 검증 직후
    return { c, r }
  }
  const revoke = (c) => fs.unlinkSync(S.planFile(c.warren, c.head()))
  const tamper = (c) => { const f = path.join(c.p.results, c.ids[0] + '.json'); const j = JSON.parse(fs.readFileSync(f, 'utf8')); j.summary += '\n추가'; fs.writeFileSync(f, JSON.stringify(j)) }
  const closed = (x, reason) => { assert.equal(x.r.status, 'held', JSON.stringify(x.r)); assert.equal(x.c.launches(), 1); assert.equal(x.r.dispatched, 1); const oc = x.c.outcome(x.c.ids[1]); assert.equal(oc.outcome, 'failed'); assert.equal(oc.reason, 'before-send-guard-' + reason); assert.ok(!x.c.has('results', x.c.ids[1])) }
  closed(await run(revoke), 'plan-missing')
  closed(await run(tamper), 'prior-summary-digest-mismatch')
  closed(await run((c) => { revoke(c); tamper(c) }), 'plan-missing') // 동시: 계획 철회가 먼저 닫는다
  let m = 0 // 가드 내부(영수증·거부권 확인 중)에 선행 outcome 이 바뀌면 점검 전후 증거 해시가 달라 거부
  const bump = (c) => { const f = path.join(c.p.outcomes, c.ids[0] + '.json'); const j = JSON.parse(fs.readFileSync(f, 'utf8')); j.at = B.utcNow(Date.parse(j.at) + 1000); fs.writeFileSync(f, JSON.stringify(j)) }
  const c4 = await prep(2); const r4 = await S.runApprovedBatch(c4.bopt('ok', { deps: { isVetoed: async () => { if (++m === 2) bump(c4); return false } } }))
  assert.equal(r4.status, 'held', JSON.stringify(r4)); assert.equal(c4.outcome(c4.ids[1]).reason, 'before-send-guard-evidence-changed-during-guard'); assert.equal(c4.launches(), 1)
  const ctl = await run(() => {}); assert.equal(ctl.r.status, 'completed', JSON.stringify(ctl.r)); assert.equal(ctl.c.launches(), 2) // 대조군: 아무것도 안 바꾸면 정상 완료
})

test('느린 검증 뒤 시계: 검증 도중 계획 마감이 지나면 가드가 새로 잰 시계로 거부 → 기동 0 (대조군은 완료)', async () => {
  const short = (p) => { p.valid_until = B.utcNow(Date.now() + 5 * 60e3) }
  let off = 0; const c = await prep(2, undefined, short)
  const r = await S.runApprovedBatch(c.bopt('ok', { now: () => Date.now() + off, afterOwnerGate: () => { off = 6 * 60e3 } }))
  assert.equal(r.status, 'held', JSON.stringify(r)); assert.equal(c.outcome(c.ids[0]).reason, 'before-send-guard-plan-expired'); assert.equal(c.launches(), 0)
  const c2 = await prep(2, undefined, short); const r2 = await S.runApprovedBatch(c2.bopt()); assert.equal(r2.status, 'completed', JSON.stringify(r2)); assert.equal(c2.launches(), 2)
  const c3 = await prep(2, undefined, (p) => { p.valid_until = B.utcNow(Date.now() + 150e3) }) // 남은 시간이 기동+실행 한도(210초)보다 짧으면 시작하지 않는다
  assert.equal(L.LIMITS.START_TIMEOUT_MS + L.LIMITS.RUN_TIMEOUT_MS, 210e3) // 이 대조군만 운영 기본 시간 한도를 명시(빠른 주입 한도면 150초 남아도 시작되므로 단언이 성립하지 않는다). 기동 전 거부라 실제 대기 없음.
  assert.equal(c3.plan.valid_until > B.utcNow(Date.now()), true); const r3 = await S.runApprovedBatch(c3.bopt('ok', { startTimeoutMs: L.LIMITS.START_TIMEOUT_MS, runTimeoutMs: L.LIMITS.RUN_TIMEOUT_MS })); assert.equal(r3.status, 'held', JSON.stringify(r3)); assert.equal(c3.outcome(c3.ids[0]).reason, 'before-send-guard-plan-near-deadline'); assert.equal(c3.launches(), 0)
})

test('실제 CLI 종료 코드 0 이 아니면 결과·done 을 게시하지 않는다(정상 스트림 뒤 비정상 종료) → 둘째 기동 0', async () => {
  const c = await prep(2); const r = await S.runApprovedBatch(c.bopt('exit-nonzero'))
  assert.equal(r.status, 'held', JSON.stringify(r)); assert.equal(r.reason, 'tick-failed:cli-close-nonzero'); assert.equal(c.launches(), 1); assert.equal(r.dispatched, 0)
  const oc = c.outcome(c.ids[0]); assert.equal(oc.outcome, 'failed'); assert.equal(oc.reason, 'cli-close-nonzero'); assert.equal(oc.cli_exit_code, 7)
  assert.ok(!c.has('results', c.ids[0])); assert.ok(!c.has('claims', c.ids[1]) && !c.has('outcomes', c.ids[1]))
  assert.equal(S.validateDone(S.gate(c.bopt(), Date.now()), S.gate(c.bopt(), Date.now()).plan.jobs[0], Date.now()).reason, 'outcome-not-done:failed') // 실패 기록이 유효한 완료로 보이지 않는다
})

// 가드 await 동안의 변화: 가드가 { ok: true } 로 돌아온 직후 재확인이 기동을 막는다(대조군: 변화 없음 → done)
const guardMut = async (mut, extra) => {
  const c = await prep(2); const gt = S.gate(c.bopt(), Date.now()); assert.ok(!gt.err, gt.err); const job = gt.plan.jobs[0]
  const r = await L.tick({ ...c.opt('ok', extra), preLaunchGuard: async () => { if (mut) mut(c, job); return { ok: true } }, only: S.selectionOf(gt, job) })
  return { c, r, id: job.request_id }
}
test('가드 await 중 변화: 대조군 done / 대표님 세션 열림·KILL·보류·요청 교체 → 기동 0, 가드 지연·예외·거짓 반환도 기동 0', async () => {
  let x = await guardMut(null); assert.equal(x.r.status, 'done', JSON.stringify(x.r)); assert.equal(x.c.launches(), 1)
  x = await guardMut((c) => { const sid = require('node:crypto').randomUUID(); fs.writeFileSync(path.join(c.paths.wslRegistry, '4242.json'), JSON.stringify({ pid: 4242, sessionId: sid, cwd: c.repo, procStart: '77', pidDomain: 'linux:m:' + NS, status: 'idle' })); c.live[4242] = '77' })
  assert.equal(x.r.reason, 'owner-changed-before-send'); assert.equal(x.c.launches(), 0)
  x = await guardMut((c) => fs.writeFileSync(path.join(c.base, 'KILL'), '')); assert.equal(x.r.reason, 'before-send-kill-switch'); assert.equal(x.c.launches(), 0)
  x = await guardMut((c) => fs.writeFileSync(path.join(c.base, 'FAIL-HOLD'), JSON.stringify({ reason: 'verified-fail', request_id: 'MC-LIVE-00000000T000000-aaaaaa' }))); assert.equal(x.r.reason, 'before-send-verified-fail-hold'); assert.equal(x.c.launches(), 0)
  x = await guardMut((c, job) => { const f = path.join(c.p.queue, job.request_id + '.json'); fs.writeFileSync(f, fs.readFileSync(f, 'utf8') + ' ') }); assert.equal(x.r.reason, 'before-send-request-changed'); assert.equal(x.c.launches(), 0)
  x = await guardMut((c, job) => fs.rmSync(path.join(c.p.queue, job.request_id + '.json'))); assert.equal(x.r.reason, 'before-send-request-unreadable'); assert.equal(x.c.launches(), 0)
  // 승인 철회·교체: 가드 await 동안 대표님 증거 또는 워렌 승인이 사라지거나 바뀌면(정확 선택 모드, 가드 직후 승인 사슬 직접 재평가) 기동 0
  x = await guardMut((c) => fs.unlinkSync(G.warrenFile(c.warren, c.head()))); assert.equal(x.r.reason, 'before-send-warren-approval-missing'); assert.equal(x.c.launches(), 0); assert.equal(x.c.outcome(x.id).reason, 'before-send-warren-approval-missing')
  // 대표님 증거 파일은 manifest(pin) 구성원이므로 지우면 approvalChain 이 증거 읽기보다 먼저 manifest 단계에서 닫힌다 → 정확한 사유는 manifest-unreadable.
  // 가드 직후 추가 쓰기(results·후속 claim·outcome 변경)가 없어야 한다: 실패 직후와 잠시 뒤의 base 트리 스냅샷이 같다.
  const tree = (b) => { const out = []; const walk = (d) => { for (const n of fs.readdirSync(d).sort()) { const f = path.join(d, n); const s = fs.lstatSync(f); if (s.isDirectory()) walk(f); else out.push(path.relative(b, f) + ':' + s.size + ':' + s.mtimeMs) } }; walk(b); return out }
  x = await guardMut((c) => fs.unlinkSync(path.join(c.repo, G.OWNER_EVIDENCE_REL))); assert.equal(x.r.reason, 'before-send-manifest-unreadable'); assert.equal(x.c.launches(), 0); assert.equal(x.c.outcome(x.id).reason, 'before-send-manifest-unreadable')
  { const t1 = tree(x.c.base); await new Promise((res) => setTimeout(res, 150)); assert.deepEqual(tree(x.c.base), t1, '실패 뒤 추가 쓰기 없음'); assert.ok(!x.c.has('results', x.id)); assert.equal(fs.readdirSync(x.c.p.claims).length, 1) }
  x = await guardMut((c) => { const f = G.warrenFile(c.warren, c.head()); const w = JSON.parse(fs.readFileSync(f, 'utf8')); w.approved_at = B.utcNow(Date.now() - 90e3); fs.writeFileSync(f, JSON.stringify(w)) }); assert.equal(x.r.reason, 'before-send-approval-not-pinned'); assert.equal(x.c.launches(), 0) // 유효하지만 pin 과 해시가 다른 승인으로 교체
  // 시계: 가드 동안 시계가 크게 뒤로 가면 기동 0 (가드 뒤에 새 시계를 읽는다)
  { let off = 0; x = await guardMut(() => { off = -10 * 60e3 }, { now: () => Date.now() + off }); assert.equal(x.r.reason, 'before-send-warren-approval-time'); assert.equal(x.c.launches(), 0) }
  // 멈춘 가드: 시간 상한 뒤 기동 0, 잠금 해제(다음 tick 이 잠금 때문에 막히지 않는다)
  const t0 = Date.now(); const c = await prep(2); const gt = S.gate(c.bopt(), Date.now())
  const hung = await L.tick({ ...c.opt(), guardTimeoutMs: 80, preLaunchGuard: () => new Promise(() => {}), only: S.selectionOf(gt, gt.plan.jobs[0]) })
  assert.equal(hung.reason, 'before-send-guard-timeout'); assert.equal(c.launches(), 0); assert.ok(Date.now() - t0 < 5000)
  assert.ok(!fs.existsSync(c.p.lock), '잠금 해제')
  for (const bad of [async () => { throw new Error('x') }, () => { throw new Error('y') }, async () => ({ ok: 'true' }), async () => undefined]) {
    const cc = await prep(2); const g2 = S.gate(cc.bopt(), Date.now())
    assert.match((await L.tick({ ...cc.opt(), preLaunchGuard: bad, only: S.selectionOf(g2, g2.plan.jobs[0]) })).reason, /^before-send-guard-/); assert.equal(cc.launches(), 0)
  }
})

// ---- Dec14: offline 무변경 2건 배치의 둘째 작업은 첫 작업이 이번 실행에서 새로 돌린 PASS 검증을 재사용(10개 검증 반복 없음) ----
// 세는 시험 파일: 실행될 때마다 저장소 밖 카운터에 한 글자. 저장소에 커밋한 뒤 pin 한다(무변경·pin 일치 유지).
async function prepCounting(policy) {
  const c = ctx(); c.cntChecks = path.join(tmp('maia-sb-chk-'), 'n')
  fs.writeFileSync(path.join(c.repo, 'cnt.test.cjs'), `require('fs').appendFileSync(${JSON.stringify(c.cntChecks)}, 'x'); require('node:test')('ok', () => {})\n`); commit(c.repo, 'cnt')
  await ready(c); c.ids = [c.approve().request_id, c.approve().request_id]; c.plan = c.writePlan(c.ids, policy)
  c.checks = () => { try { return fs.readFileSync(c.cntChecks, 'utf8').length } catch (e) { return 0 } }
  c.cntOpt = { checksOverride: { syntax: ['a.cjs'], tests: ['cnt.test.cjs'] } }
  return c
}
const resultOf = (c, id) => JSON.parse(fs.readFileSync(path.join(c.p.results, id + '.json'), 'utf8'))
test('Dec14 재사용: offline 배치 둘째 작업은 첫 작업의 새 PASS 검증을 재사용 — 검증 실행 1회·결과에 출처 해시 결속·첫 작업은 새로 검증', async () => {
  const c = await prepCounting(); const r = await S.runApprovedBatch(c.bopt('ok', c.cntOpt))
  assert.equal(r.status, 'completed', JSON.stringify(r)); assert.equal(c.launches(), 2); assert.equal(c.checks(), 1, '고정 검증은 첫 작업에서만 실행')
  const r0 = resultOf(c, c.ids[0]); const r1 = resultOf(c, c.ids[1])
  assert.ok(!('checks_from' in r0.evidence), '첫 작업 = 새 검증')
  assert.deepEqual(r1.evidence.checks_from, { request_id: c.ids[0], result_sha: G.sha(fs.readFileSync(path.join(c.p.results, c.ids[0] + '.json'), 'utf8')) })
  assert.equal(r1.evidence.task, c.ids[1]); assert.deepEqual(r1.evidence.tests, r0.evidence.tests); assert.deepEqual(r1.evidence.syntax, r0.evidence.syntax)
  assert.equal(r.completed[1].result_sha, G.sha(fs.readFileSync(path.join(c.p.results, c.ids[1] + '.json'), 'utf8')))
})
test('Dec14 재사용 범위: 이전 실행에서 끝난 첫 작업(재개)·require-l2 정책·평소 tick 은 언제나 새로 검증', async () => {
  let c = await prepCounting() // 재개: 첫 작업은 이전 호출에서 끝남 → 이번 실행은 둘째를 새로 검증
  const gt = S.gate(c.bopt(), Date.now()); assert.equal((await L.tick({ ...c.opt('ok', c.cntOpt), ...OKG, only: S.selectionOf(gt, gt.plan.jobs[0]) })).status, 'done'); assert.equal(c.checks(), 1)
  let r = await S.runApprovedBatch(c.bopt('ok', c.cntOpt)); assert.equal(r.status, 'completed', JSON.stringify(r)); assert.equal(r.dispatched, 1); assert.equal(c.checks(), 2)
  assert.ok(!('checks_from' in resultOf(c, c.ids[1]).evidence))
  c = await prepCounting('require-l2')
  const gt2 = S.gate(c.bopt(), Date.now()); assert.equal((await L.tick({ ...c.opt('ok', c.cntOpt), ...OKG, only: S.selectionOf(gt2, gt2.plan.jobs[0]) })).status, 'done')
  const v = S.validateDone(S.gate(c.bopt(), Date.now()), gt2.plan.jobs[0], Date.now()); assert.ok(v.ok)
  const completion = { project: 'MC', task_id: v.request_id, session_id: v.exec_session_id, commit: v.commit, completed_at: v.completed_at, evidence_sha: v.result_sha }
  const rc = { author: 'claude', chain_sha: gt2.plan.plan_sha, commit: v.commit, completion_sha: Bridge.completionSha(completion), independent: true, issued_at: B.utcNow(Date.now()), predecessor_task_id: v.request_id, project: 'MC',
    receipt_sha: '', reviewer: 'warren', schema: Bridge.RECEIPT_SCHEMA, successor_task_id: c.ids[1], valid_until: B.utcNow(Date.now() + 10 * 60e3), verdict: 'PASS' }; rc.receipt_sha = Bridge.receiptSha(rc)
  r = await S.runApprovedBatch(c.bopt('ok', { ...c.cntOpt, deps: { readReceipt: async () => rc, verifyReceipt: async () => ({ ok: true, verifier: 'w' }) } }))
  assert.equal(r.status, 'completed', JSON.stringify(r)); assert.equal(c.checks(), 2); assert.ok(!('checks_from' in resultOf(c, c.ids[1]).evidence))
  // 평소 tick(정확 선택 아님)은 재사용 요청 자체를 받지 않는다(쓰기·잠금 전 거부)
  assert.deepEqual(await L.tick({ ...c.opt(), reuseChecks: { outcome_sha: 'a'.repeat(64), request_id: c.ids[0], result_sha: 'a'.repeat(64) } }), { status: 'held', reason: 'reuse-invalid' })
})
test('Dec14 재사용 거부(fail closed): 형식·자기 자신·해시 불일치·재사용본 재사용·실패 선행·목록 불일치·오래됨 → 소비 없이 held(기동 0), 대조군은 재사용 완료', async () => {
  const c = await prepCounting(); const gt = S.gate(c.bopt(), Date.now()); const [j0, j1] = gt.plan.jobs
  assert.equal((await L.tick({ ...c.opt('ok', c.cntOpt), ...OKG, only: S.selectionOf(gt, j0) })).status, 'done'); assert.equal(c.launches(), 1); assert.equal(c.checks(), 1)
  const v = S.validateDone(S.gate(c.bopt(), Date.now()), j0, Date.now()); assert.ok(v.ok, JSON.stringify(v))
  const good = { outcome_sha: v.outcome_sha, request_id: v.request_id, result_sha: v.result_sha }
  const t1 = (reuse, extra) => L.tick({ ...c.opt('ok', { ...c.cntOpt, ...(extra || {}) }), ...OKG, only: S.selectionOf(gt, j1), reuseChecks: reuse })
  const untouched = () => { assert.equal(c.launches(), 1); assert.ok(!c.has('claims', j1.request_id) && !c.has('outcomes', j1.request_id)) }
  for (const bad of [{ ...good, extra: 1 }, { request_id: good.request_id, result_sha: good.result_sha }, { ...good, request_id: j1.request_id }, { ...good, result_sha: 'X'.repeat(64) }, 'yes', true]) {
    assert.equal((await t1(bad)).reason, 'reuse-invalid', JSON.stringify(bad)); untouched()
  }
  assert.equal((await t1({ ...good, result_sha: 'f'.repeat(64) })).reason, 'reuse-digest-mismatch'); untouched()
  assert.equal((await t1({ ...good, outcome_sha: 'f'.repeat(64) })).reason, 'reuse-digest-mismatch'); untouched()
  assert.equal((await t1(good, { checksOverride: { syntax: ['a.cjs'], tests: ['t.test.cjs'] } })).reason, 'reuse-checks-mismatch'); untouched() // 지금 돌릴 목록과 다르면 재사용 불가
  // 파일을 바꾸고 해시까지 새로 맞춰도 내용 판정이 닫는다(해시는 출처 결속일 뿐 근거가 아니다)
  const rf = path.join(c.p.results, j0.request_id + '.json'); const of = path.join(c.p.outcomes, j0.request_id + '.json'); const rRaw = fs.readFileSync(rf, 'utf8'); const oRaw = fs.readFileSync(of, 'utf8')
  const swap = (file, obj) => { fs.writeFileSync(file, JSON.stringify(obj)); return G.sha(fs.readFileSync(file, 'utf8')) }
  const rj = JSON.parse(rRaw)
  let rs = swap(rf, { ...rj, evidence: { ...rj.evidence, checks_from: { request_id: 'MC-LIVE-20000101T000000-000000', result_sha: 'a'.repeat(64) } } })
  assert.equal((await t1({ ...good, result_sha: rs })).reason, 'reuse-evidence-not-fresh'); untouched()
  rs = swap(rf, { ...rj, evidence: { ...rj.evidence, tests: rj.evidence.tests.map((x) => ({ ...x, fail: 1 })) } })
  assert.equal((await t1({ ...good, result_sha: rs })).reason, 'reuse-checks-mismatch'); untouched()
  rs = swap(rf, { ...rj, commit: '0'.repeat(40) }); assert.equal((await t1({ ...good, result_sha: rs })).reason, 'reuse-scope-mismatch'); untouched()
  fs.writeFileSync(rf, rRaw)
  const os2 = swap(of, { ...JSON.parse(oRaw), outcome: 'failed' }); assert.equal((await t1({ ...good, outcome_sha: os2 })).reason, 'reuse-not-done-pass'); untouched()
  fs.writeFileSync(of, oRaw)
  // 오래됨·미래·pin 이전: 시각 판정만 직접(전체 tick 시계를 옮기면 다른 게이트가 먼저 닫힌다)
  const pin = L.readPin(c.p).pin; const x = { selfId: j1.request_id, kind: 'mc-verify-summary-v1', lists: { syntax: ['a.cjs'], tests: ['cnt.test.cjs'] } }
  assert.equal(L.verifiedReuse(c.p, pin, good, { ...x, nowMs: Date.now() }).ok, true)
  assert.equal(L.verifiedReuse(c.p, pin, good, { ...x, nowMs: Date.now() + L.LIMITS.REUSE_MAX_AGE_MS + 60e3 }).reason, 'reuse-stale')
  assert.equal(L.verifiedReuse(c.p, pin, good, { ...x, nowMs: Date.now() - 60 * 60e3 }).reason, 'reuse-stale')
  assert.equal(L.verifiedReuse(c.p, { ...pin, pinned_at: B.utcNow(Date.now() + 60e3) }, good, { ...x, nowMs: Date.now() }).reason, 'reuse-stale')
  fs.unlinkSync(path.join(c.p.execSessions, JSON.parse(rRaw).exec_session_id)); assert.equal(L.verifiedReuse(c.p, pin, good, { ...x, nowMs: Date.now() }).reason, 'reuse-session-mismatch')
  // 가드 결속: 재사용 해시가 가드가 지금 다시 읽은 선행 증거와 다르면 거부, 첫 작업에 재사용이 붙으면 거부
  const c2 = await prepCounting(); const g2 = S.gate(c2.bopt(), Date.now())
  assert.equal((await L.tick({ ...c2.opt('ok', c2.cntOpt), ...OKG, only: S.selectionOf(g2, g2.plan.jobs[0]) })).status, 'done')
  const v2 = S.validateDone(S.gate(c2.bopt(), Date.now()), g2.plan.jobs[0], Date.now()); const good2 = { outcome_sha: v2.outcome_sha, request_id: v2.request_id, result_sha: v2.result_sha }
  assert.deepEqual(await S.makeGuard(c2.bopt(), 1, null, Date.now(), 60000, { ...good2, result_sha: 'f'.repeat(64) })({ request_id: c2.ids[1] }), { ok: false, reason: 'reuse-evidence-mismatch' })
  assert.deepEqual(await S.makeGuard(c2.bopt(), 0, null, Date.now(), 60000, good2)({ request_id: c2.ids[0] }), { ok: false, reason: 'reuse-not-allowed-first' })
  assert.deepEqual(await S.makeGuard(c2.bopt(), 1, null, Date.now(), 60000, good2)({ request_id: c2.ids[1] }), { ok: true })
  // 대조군: 올바른 근거면 둘째는 검증 실행 없이 완료
  const ok = await L.tick({ ...c2.opt('ok', c2.cntOpt), preLaunchGuard: S.makeGuard(c2.bopt(), 1, null, Date.now(), 60000, good2), only: S.selectionOf(g2, g2.plan.jobs[1]), reuseChecks: good2 })
  assert.equal(ok.status, 'done', JSON.stringify(ok)); assert.equal(c2.checks(), 1); assert.equal(c2.launches(), 2); assert.equal(resultOf(c2, c2.ids[1]).evidence.checks_from.request_id, c2.ids[0])
})

test('핀 폐포: REQUIRED_PINNED 는 소스에서 다시 계산한 require 폐포와 정확히 같다 / 의존 모듈 하나만 빠져도 기동 0 / 착수 종류는 정확히 두 값', async () => {
  const seen = new Set(); const walk = (f) => { if (seen.has(f)) return; seen.add(f); const src = fs.readFileSync(path.join(__dirname, f), 'utf8').replace(/\/\/.*$/gm, ''); for (const m of src.matchAll(/require\('\.\/([a-z-]+\.cjs)'\)/g)) walk(m[1]) }
  walk('standing-batch.cjs')
  assert.deepEqual([...seen].map((f) => 'scripts/maia-handoff/' + f).sort(), S.REQUIRED_PINNED.slice().sort())
  for (const f of S.REQUIRED_PINNED) assert.ok(G.PIN_FILES.includes(f), f + ' 은 기본 pin 목록에 있어야 한다') // 폐포 전체가 기본 manifest 에 들어 있다
  for (const miss of ['approved-bridge', 'slot-cli']) {
    const c = await prep(2, undefined, undefined, { pinFiles: FULL_PIN.filter((f) => !f.endsWith('/' + miss + '.cjs')) })
    assert.equal(S.check(c.bopt()).reason, 'batch-code-not-pinned'); assert.equal((await S.runApprovedBatch(c.bopt())).reason, 'batch-code-not-pinned'); assert.equal(c.launches(), 0)
  }
  const c2 = await prep(2); assert.equal((await directTick(c2, 0)).status, 'done')
  const f = path.join(c2.p.outcomes, c2.ids[0] + '.json'); const j = JSON.parse(fs.readFileSync(f, 'utf8')); assert.ok(['ack-exact', 'task-id'].includes(j.start_kind))
  for (const k of ['mismatch', 'weird', '', null, 5]) { fs.writeFileSync(f, JSON.stringify({ ...j, start_kind: k })); assert.equal((await S.runApprovedBatch(c2.bopt())).reason, 'closed-start-evidence-missing') }
  fs.writeFileSync(f, JSON.stringify(j)); assert.equal((await S.runApprovedBatch(c2.bopt())).status, 'completed'); assert.equal(c2.launches(), 2) // 원래 값이면 이어서 둘째만
})

// ---- MC 하루 실행 상한 제거(대표님 2026-12-14): 상한 없음 증거에서도 배치는 정확히 2건, 계획 밖 승인 요청은 건드리지 않는다 ----
const noCapEv = (c) => ({ authority: 'owner-direct', daily_run_cap: 'none', forbidden: [...G.STANDING_FORBIDDEN], host: 'H', kinds: [KIND], project: 'MC', repo: c.repo, requires: [...G.STANDING_REQUIRES],
  schema: G.NO_CAP_DATE_SCHEMA, source_instructions: ['test-no-daily-cap'], tz: 'Asia/Seoul', valid_date: G.kstDate(Date.now()) })
const presetDaily = (c, runs) => { const st = JSON.parse(fs.readFileSync(c.p.state, 'utf8')); st.daily = { date: G.kstDate(Date.now()).replace(/-/g, ''), runs }; fs.writeFileSync(c.p.state, JSON.stringify(st)) }
const dailyRuns = (c) => JSON.parse(fs.readFileSync(c.p.state, 'utf8')).daily.runs

test('하루 상한 없음: 오늘 이미 5건 실행된 뒤에도 승인된 2건 배치는 정확히 2건만 실행, 계획 밖 4건은 소비 0, 하루 횟수는 계속 센다; 대조군(기존 상한 4)은 기동 0', async () => {
  const c = await prep(6, undefined, undefined, { evidence: noCapEv }); presetDaily(c, 5)
  const r = await S.runApprovedBatch(c.bopt()); assert.equal(r.status, 'completed', JSON.stringify(r)); assert.equal(r.dispatched, 2); assert.equal(c.launches(), 2)
  assert.deepEqual(r.completed.map((x) => x.request_id), c.ids.slice(0, 2)); assert.equal(dailyRuns(c), 7)
  for (const id of c.ids.slice(2)) { assert.ok(!c.has('claims', id) && !c.has('outcomes', id), id); assert.ok(c.has('queue', id), id) }
  const r2 = await S.runApprovedBatch(c.bopt()); assert.equal(r2.status, 'already-complete'); assert.equal(r2.dispatched, 0); assert.equal(c.launches(), 2) // 재실행·중복 발송 0
  const d = await prep(3); presetDaily(d, 4) // 기존 날짜형 증거(max_daily_runs 4): 상한 그대로
  const rd = await S.runApprovedBatch(d.bopt()); assert.equal(rd.status, 'held'); assert.equal(rd.reason, 'tick-held:daily-cap'); assert.equal(d.launches(), 0)
  for (const id of d.ids) assert.ok(!d.has('claims', id) && !d.has('outcomes', id), id)
})

test('정적 경계: 이 진입점은 큐 탐색·파일 쓰기·프로세스·네트워크가 없고 tick 호출 지점은 1곳, 최대 2건, 운영 고정값, CLI 는 스위치 없으면 무동작', () => {
  const src = fs.readFileSync(SRC, 'utf8')
  assert.ok(!/child_process|spawn|exec\(|readdir|writeFile|writeExclusive|mkdir|rename|unlink|https?:|fetch\(|systemctl|process\.env\.[A-Z_]+\s*=/.test(src.replace(/\/\/.*$/gm, '')))
  assert.equal((src.match(/L\.tick\(/g) || []).length, 1); assert.equal(S.MAX_JOBS, 2); assert.deepEqual(S.PROD, { host: 'TenBillion', repo: '/home/bestconsulting/mc-maia-autopilot' }); assert.equal(S.KIND, 'mc-verify-summary-v1')
  assert.deepEqual(L.KINDS, ['mc-verify-summary-v1'])
  const run = spawnSync(process.execPath, [SRC, 'run'], { encoding: 'utf8', env: { PATH: process.env.PATH, HOME: tmp('maia-sb-home-') } })
  assert.equal(run.status, 2); assert.equal(JSON.parse(run.stdout).status, 'disabled')
  assert.equal(spawnSync(process.execPath, [SRC, 'bogus'], { encoding: 'utf8', env: { PATH: process.env.PATH, HOME: tmp('maia-sb-home-') } }).status, 2)
  // CLI 는 정확한 계획 해시 인자(64자리 소문자 hex 정확히 1개)가 없으면 스위치가 켜져 있어도 무동작(사용법 오류) — 환경변수·기본값 폴백 없음
  const cli = (args, env) => spawnSync(process.execPath, [SRC, ...args], { encoding: 'utf8', env: { PATH: process.env.PATH, HOME: tmp('maia-sb-home-'), ...(env || {}) } })
  const HEX = 'a'.repeat(64)
  for (const args of [['check'], ['check', 'abc'], ['check', HEX.toUpperCase()], ['check', HEX, 'extra']]) { const x = cli(args); assert.equal(x.status, 2, args.join(' ')); assert.equal(JSON.parse(x.stdout).reason, 'plan-sha-argument') }
  for (const args of [['run'], ['run', 'abc'], ['run', HEX, 'extra']]) { const x = cli(args, { MAIA_STANDING_BATCH_ENABLE: '1', MAIA_STANDING_BATCH_PLAN_SHA: HEX }); assert.equal(x.status, 2, args.join(' ')); assert.equal(JSON.parse(x.stdout).reason, 'plan-sha-argument') }
  assert.equal(JSON.parse(cli(['run', HEX]).stdout).status, 'disabled') // 해시가 있어도 스위치가 없으면 무동작
})
