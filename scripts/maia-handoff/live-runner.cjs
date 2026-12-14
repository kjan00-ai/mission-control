#!/usr/bin/env node
// MC 사전 승인 로컬 작업 상시 runner (MC-LOCAL-LIVE-1326 §15, 가드 MC-LIVE-GUARD-1349 §16). systemd --user 타이머가 주기적으로 `tick` 1회를 부른다.
// 한 tick = 승인 요청 최대 1건 → (무결성·승인 증거·대표님 세션 게이트 통과 시) runner 가 고정 검증을 직접 실행 → 도구 0개 Claude 에 최소 고정 증거만 주고 요약 1건.
// 경계(하지 않는 것):
//   - 요청은 `approve` 가 쓴 큐 파일만. approve 는 환경 변수만으로는 안 된다: 커밋된 오늘의 대표님 범위 증거 + 워렌 승인(같은 실행 커밋·manifest) + pin 이 있어야 한다.
//   - 실행 HEAD·runner·의존 코드·unit·증거 파일은 pin(manifest) 과 같아야 한다. 다르면 즉시 중지(HALT).
//   - 실행 가능한 작업은 코드에 고정된 카탈로그(CATALOG)뿐. 임의 프롬프트·셸·GitHub·배포·타 프로젝트·운영 DB·권한 완화 없음.
//   - Claude 는 공식 CLI, 새 세션 ID, --tools "" (도구 0개), --strict-mcp-config. 프롬프트 = 고정 틀 + runner 가 만든 고정 필드 증거(JSON)뿐.
//   - 대표님 우선: 살아 있거나 판정 불가인 MC 세션이 하나라도 있으면, 또는 세션 목록이 직전 tick 과 다르면 아무것도 보내지 않는다(live-guard).
//   - 같은 요청은 한 번만 보낸다(독점 claim). 실패는 다시 보내지 않고 이유만 남긴다. 하루 상한·연속 실패 자동 정지(HALT)·kill switch(KILL).
//   - 로그(JSONL)는 시각·사건·이유·해시만. 프롬프트·응답 원문·비밀 없음. 요약 본문은 작업 산출물로 results/ 에만.
'use strict'
const fs = require('fs')
const os = require('os')
const path = require('path')
const crypto = require('crypto')
const { spawnSync } = require('child_process')
const B = require('./handoff-bus.cjs')
const A = require('./autopilot.cjs')
const G = require('./live-guard.cjs')

const ENABLE_ENV = 'MAIA_LIVE_RUNNER_ENABLE' // tick 은 이것이 1 일 때만 (unit 파일에서만 켠다)
const APPROVE_ENV = 'MAIA_LIVE_APPROVE' // pin·approve·revoke 의 입력 표지(owner). 이것만으로는 아무것도 승인되지 않는다
const PROJECT = 'MC'
const AUTHORITY = 'owner-direct'
const SCHEMA = 'maia.live-request.v1'
const DEFAULT_BASE = path.join(os.homedir(), '.maia', 'live-runner')
const LIMITS = Object.freeze({
  DEFAULT_TTL_MIN: 360, MAX_TTL_MIN: 1440, FUTURE_TOL_MS: 5 * 60 * 1000, CLOCK_BACK_TOL_MS: 2 * 60 * 1000,
  MAX_DAILY_RUNS: 4, HALT_AFTER_FAILS: 2, MAX_QUEUE_SCAN: 50, MAX_REQ_BYTES: 4096,
  START_TIMEOUT_MS: 60 * 1000, RUN_TIMEOUT_MS: 150 * 1000, CHECK_TIMEOUT_MS: 240 * 1000, SUMMARY_MAX_CHARS: 600,
})

// ---- 고정 작업 카탈로그 (초기 허용: MC 자신 검증 결과 요약 1개) ----
const CATALOG = Object.freeze({
  'mc-verify-summary-v1': Object.freeze({
    project: PROJECT, tools: '', model: 'haiku',
    syntax: Object.freeze(['autopilot.cjs', 'handoff-bus.cjs', 'next-link.cjs', 'slot-cli.cjs', 'slot-waiter.cjs', 'stall-reconcile.cjs', 'wake-adapter.cjs', 'live-runner.cjs', 'live-guard.cjs'].map((f) => 'scripts/maia-handoff/' + f)),
    tests: Object.freeze(['handoff-bus', 'next-link', 'slot-cli', 'slot-cli-aiv', 'slot-waiter', 'stall-reconcile', 'wake-adapter', 'autopilot', 'live-runner', 'live-guard'].map((f) => `scripts/maia-handoff/${f}.test.cjs`)),
    header: 'MAIA-SUMMARY {TASK}',
    template: 'MAIA 로컬 검증 요약 작업 {TASK}. 도구를 쓰지 말고 어떤 파일도 읽거나 바꾸지 말라. 아래 EVIDENCE JSON 만 근거로 답하라.\n' +
      '판정 규칙: tracked_clean 이 true 이고 syntax.ok 가 syntax.total 과 같고 tests 의 모든 항목이 exit 0 이며 fail 0 이면 PASS, 하나라도 아니면 FAIL.\n' +
      '출력 형식(정확히, 다른 말·코드블록 없이): 1행 MAIA-SUMMARY {TASK} / 2행 판정: PASS 또는 판정: FAIL / 3행(필요하면 4행) 한국어 요약 1~2줄, 각 120자 이내, 숫자는 EVIDENCE 그대로.\n' +
      'EVIDENCE: {EVIDENCE}',
  }),
})
const KINDS = Object.freeze(Object.keys(CATALOG))
const specSha = (id) => crypto.createHash('sha256').update(JSON.stringify({ id, ...CATALOG[id] })).digest('hex')
const fill = (t, m) => Object.keys(m).reduce((s, k) => s.split('{' + k + '}').join(m[k]), t)
const sha = G.sha
const REQ_RE = /^MC-LIVE-\d{8}T\d{6}-[0-9a-f]{6}$/
const REQ_FIELDS = ['approved_at', 'authority', 'commit', 'expires_at', 'kind', 'manifest_sha', 'owner_evidence_sha', 'project', 'repo', 'request_id', 'request_sha', 'schema', 'spec_sha', 'warren_approval_sha']
const reqSha = (r) => sha(JSON.stringify(REQ_FIELDS.filter((k) => k !== 'request_sha').map((k) => [k, r[k]])))
const readJson = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')) } catch (e) { return e.code === 'ENOENT' ? undefined : null } }
const realOr = (p) => { try { return fs.realpathSync(p) } catch (e) { return null } }
const ymd = (ms) => G.kstDate(ms).replace(/-/g, '')

function paths(base) {
  return { base, queue: path.join(base, 'queue'), claims: path.join(base, 'claims'), outcomes: path.join(base, 'outcomes'), results: path.join(base, 'results'),
    execSessions: path.join(base, 'exec-sessions'), log: path.join(base, 'log'), state: path.join(base, 'state.json'), lock: path.join(base, 'tick.lock'),
    kill: path.join(base, 'KILL'), halt: path.join(base, 'HALT'), pin: path.join(base, 'pin.json'), pinSums: path.join(base, 'pin.sha256'), pinHead: path.join(base, 'pin.head') }
}
function writeAtomic(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  const tmp = `${file}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`
  fs.writeFileSync(tmp, typeof obj === 'string' ? obj : JSON.stringify(obj, null, 1), { mode: 0o600, flag: 'wx' }); fs.renameSync(tmp, file)
}
function logger(p, tickId, nowFn) {
  return (ev, f) => {
    const rec = { ts: B.utcNow(nowFn()), tick: tickId, ev }
    for (const [k, v] of Object.entries(f || {})) if (v != null) rec[k] = typeof v === 'string' ? v.slice(0, 96) : v
    try { fs.mkdirSync(p.log, { recursive: true, mode: 0o700 }); fs.appendFileSync(path.join(p.log, `runner-${ymd(nowFn())}.jsonl`), JSON.stringify(rec) + '\n', { mode: 0o600 }) } catch (e) {}
  }
}
const gitOut = (repo, args) => { const r = spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8' }); return r.status === 0 ? r.stdout : null }
const headOf = (repo) => { const s = gitOut(repo, ['rev-parse', '--verify', 'HEAD^{commit}']); return s && /^[0-9a-f]{40}$/.test(s.trim()) ? s.trim() : null }
const trackedState = (repo) => { const s = gitOut(repo, ['status', '--porcelain=v1', '--untracked-files=no']); return s == null ? null : { clean: s.trim() === '', hash: sha(s) } }

// ---- 실행 환경·승인 증거 (pin·approve·tick 공통) ----
const envOf = (o) => ({ host: o.hostname || os.hostname(), hosts: o.allowedHosts || A.ALLOWED_HOSTS, repo: realOr(o.repo || (o.allowedRepos || A.ALLOWED_REPOS)[0]), repos: o.allowedRepos || A.ALLOWED_REPOS })
// 승인 사슬: 허용 호스트·저장소 → HEAD → manifest → 오늘의 대표님 증거 → 워렌 승인(같은 커밋·manifest·증거)
function approvalChain(o, nowMs) {
  const e = envOf(o)
  if (!e.hosts.includes(e.host)) return { err: 'host-not-allowed' }
  if (!e.repo || !e.repos.some((x) => realOr(x) === e.repo)) return { err: 'repo-not-allowed' }
  const head = headOf(e.repo); if (!head) return { err: 'repo-head' }
  const m = G.manifest(e.repo, o.pinFiles); if (!m) return { err: 'manifest-unreadable' }
  const ow = G.readOwnerEvidence(e.repo, nowMs, { project: PROJECT, host: e.host, repo: e.repo, kinds: KINDS }); if (ow.err) return { err: ow.err }
  const wa = G.readWarrenApproval({ warrenDir: o.warrenDir, commit: head, project: PROJECT, host: e.host, repo: e.repo, kinds: KINDS, manifestSha: m.manifest_sha, ownerEvidenceSha: ow.sha, nowMs })
  if (wa.err) return { err: wa.err }
  return { repo: e.repo, host: e.host, head, manifest: m, owner: ow, warren: wa }
}
// 실행 무결성: 지금 HEAD·파일이 pin 과 같은가
function integrity(o, pin) {
  const repo = realOr(pin.repo)
  if (!repo || headOf(repo) !== pin.exec_commit) return 'head-moved'
  const m = G.manifest(repo, pin.files.map((x) => x[0]))
  if (!m || m.manifest_sha !== pin.manifest_sha || JSON.stringify(m.files) !== JSON.stringify(pin.files)) return 'file-changed'
  return null
}
const PIN_FIELDS = ['exec_commit', 'files', 'host', 'manifest_sha', 'owner_evidence_sha', 'pinned_at', 'repo', 'schema', 'warren_approval_sha', 'warren_file']
function readPin(p) {
  const j = readJson(p.pin); if (j === undefined) return { err: 'not-pinned' }
  if (!j || Object.keys(j).sort().join() !== PIN_FIELDS.join() || j.schema !== 'maia.live-pin.v1' || !Array.isArray(j.files)) return { err: 'pin-invalid' }
  return { pin: j }
}

// ---- 1) pin: 워렌 승인된 실행 커밋·manifest 를 이 PC 에 고정 (설치 직전 1회) ----
function pin(o) {
  const nowMs = (o.now || Date.now)(); const p = paths(o.base || DEFAULT_BASE)
  const c = approvalChain(o, nowMs); if (c.err) return { status: 'rejected', reason: c.err }
  const tr = trackedState(c.repo); if (!tr || !tr.clean) return { status: 'rejected', reason: 'repo-tracked-dirty' }
  const rec = { exec_commit: c.head, files: c.manifest.files, host: c.host, manifest_sha: c.manifest.manifest_sha, owner_evidence_sha: c.owner.sha, pinned_at: B.utcNow(nowMs), repo: c.repo,
    schema: 'maia.live-pin.v1', warren_approval_sha: c.warren.sha, warren_file: c.warren.file }
  fs.mkdirSync(p.base, { recursive: true, mode: 0o700 })
  if (!B.writeExclusive(p.pin, rec)) return { status: 'rejected', reason: 'already-pinned' } // 바꾸려면 대표님이 pin 파일을 치우고 다시
  writeAtomic(p.pinSums, rec.files.map(([f, h]) => `${h}  ${path.join(c.repo, f)}`).join('\n') + '\n') // unit ExecStartPre(sha256sum -c) 용
  writeAtomic(p.pinHead, rec.exec_commit + '\n')
  return { status: 'pinned', exec_commit: rec.exec_commit, manifest_sha: rec.manifest_sha, files: rec.files.length }
}

// ---- 요청 검증 (엄격) ----
function validateRequest(r, file, pinRec, nowMs) {
  if (!r) return 'unreadable'
  if (Object.keys(r).sort().join() !== REQ_FIELDS.join()) return 'fields'
  if (r.schema !== SCHEMA || r.project !== PROJECT || r.authority !== AUTHORITY) return 'schema-authority'
  if (!REQ_RE.test(r.request_id) || path.basename(file) !== r.request_id + '.json') return 'request-id'
  if (r.request_sha !== reqSha(r)) return 'request-changed'
  if (!CATALOG[r.kind]) return 'kind-not-allowed'
  if (r.spec_sha !== specSha(r.kind)) return 'spec-changed'
  if (r.commit !== pinRec.exec_commit || r.repo !== pinRec.repo) return 'commit-not-pinned'
  if (r.manifest_sha !== pinRec.manifest_sha || r.owner_evidence_sha !== pinRec.owner_evidence_sha || r.warren_approval_sha !== pinRec.warren_approval_sha) return 'approval-not-pinned'
  const ap = Date.parse(r.approved_at); const ex = Date.parse(r.expires_at)
  if (isNaN(ap) || isNaN(ex)) return 'time-format'
  if (ap > nowMs + LIMITS.FUTURE_TOL_MS) return 'approved-in-future'
  if (ex - ap <= 0 || ex - ap > LIMITS.MAX_TTL_MIN * 60000) return 'ttl-out-of-range'
  if (nowMs >= ex) return 'expired'
  return null
}

// ---- 고정 검증 실행 (runner 가 직접, 저장소 무변경) ----
function runChecks(repo, spec, o) {
  const syntaxList = (o.checksOverride && o.checksOverride.syntax) || spec.syntax
  const testList = (o.checksOverride && o.checksOverride.tests) || spec.tests
  const env = { PATH: process.env.PATH || '/usr/bin:/bin', HOME: os.homedir(), LANG: 'C.UTF-8' }
  let ok = 0
  for (const f of syntaxList) { const r = spawnSync(process.execPath, ['--check', path.join(repo, f)], { cwd: repo, env, timeout: 30000 }); if (r.status === 0) ok++ }
  const tests = []
  for (const f of testList) {
    const r = spawnSync(process.execPath, ['--test', '--test-reporter=spec', path.join(repo, f)], { cwd: repo, env, encoding: 'utf8', timeout: o.checkTimeoutMs || LIMITS.CHECK_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024 })
    const out = String(r.stdout || '')
    const num = (k) => { const m = new RegExp('^ℹ ' + k + ' (\\d+)$', 'm').exec(out); return m ? Number(m[1]) : null }
    tests.push({ file: path.basename(f), exit: r.status == null ? -1 : r.status, pass: num('pass'), fail: num('fail') })
  }
  return { syntax: { ok, total: syntaxList.length }, tests }
}
const verdictOf = (ev) => ev.tracked_clean && ev.syntax.ok === ev.syntax.total && ev.tests.every((t) => t.exit === 0 && t.fail === 0) ? 'PASS' : 'FAIL'
function checkSummary(text, header, expected) {
  if (typeof text !== 'string') return 'summary-missing'
  if (text.length > LIMITS.SUMMARY_MAX_CHARS) return 'summary-too-long'
  const lines = text.trim().split('\n').map((l) => l.trim())
  if (lines.length < 2 || lines.length > 4) return 'summary-format'
  if (lines[0] !== header) return 'summary-header'
  if (lines[1] !== '판정: ' + expected) return 'summary-verdict'
  if (lines.some((l) => l.length > 200)) return 'summary-format'
  return null
}

// ---- 2) approve: 승인 사슬이 지금 유효하고 pin 과 같을 때만 요청 1건 ----
function approve(o) {
  const nowMs = (o.now || Date.now)(); const p = paths(o.base || DEFAULT_BASE)
  if (!CATALOG[o.kind]) return { status: 'rejected', reason: 'kind-not-allowed' }
  const pr = readPin(p); if (pr.err) return { status: 'rejected', reason: pr.err }
  const bad = integrity(o, pr.pin); if (bad) return { status: 'rejected', reason: 'integrity-' + bad }
  const c = approvalChain(o, nowMs); if (c.err) return { status: 'rejected', reason: c.err }
  if (!c.owner.ev.kinds.includes(o.kind) || !c.warren.w.kinds.includes(o.kind)) return { status: 'rejected', reason: 'kind-not-approved' }
  if (c.head !== pr.pin.exec_commit || c.manifest.manifest_sha !== pr.pin.manifest_sha || c.owner.sha !== pr.pin.owner_evidence_sha || c.warren.sha !== pr.pin.warren_approval_sha) return { status: 'rejected', reason: 'approval-not-pinned' }
  const ttl = o.ttlMin == null ? LIMITS.DEFAULT_TTL_MIN : Number(o.ttlMin)
  if (!Number.isInteger(ttl) || ttl < 1 || ttl > LIMITS.MAX_TTL_MIN) return { status: 'rejected', reason: 'ttl-out-of-range' }
  const d = new Date(nowMs).toISOString().replace(/[-:]/g, '').slice(0, 15)
  const r = { approved_at: B.utcNow(nowMs), authority: AUTHORITY, commit: c.head, expires_at: B.utcNow(nowMs + ttl * 60000), kind: o.kind, manifest_sha: pr.pin.manifest_sha,
    owner_evidence_sha: pr.pin.owner_evidence_sha, project: PROJECT, repo: c.repo, request_id: `MC-LIVE-${d}-${crypto.randomBytes(3).toString('hex')}`, request_sha: null,
    schema: SCHEMA, spec_sha: specSha(o.kind), warren_approval_sha: pr.pin.warren_approval_sha }
  r.request_sha = reqSha(r)
  if (!B.writeExclusive(path.join(p.queue, r.request_id + '.json'), r)) return { status: 'rejected', reason: 'request-exists' }
  return { status: 'approved', request_id: r.request_id, kind: r.kind, commit: c.head, expires_at: r.expires_at }
}
function revoke(o) {
  const p = paths(o.base || DEFAULT_BASE)
  if (!REQ_RE.test(o.requestId || '')) return { status: 'rejected', reason: 'request-id' }
  if (fs.existsSync(path.join(p.claims, o.requestId + '.json'))) return { status: 'rejected', reason: 'already-claimed' }
  return B.writeExclusive(path.join(p.outcomes, o.requestId + '.json'), { request_id: o.requestId, outcome: 'revoked', at: B.utcNow() }) ? { status: 'revoked' } : { status: 'rejected', reason: 'outcome-exists' }
}

// ---- 3) tick ----
async function tick(o) {
  const nowFn = o.now || Date.now
  const p = paths(o.base || DEFAULT_BASE)
  const tickId = 'TICK-' + crypto.randomBytes(5).toString('hex')
  fs.mkdirSync(p.base, { recursive: true, mode: 0o700 })
  const log = logger(p, tickId, nowFn)
  if (fs.existsSync(p.kill)) { log('kill-switch'); return { status: 'killed' } }
  if (fs.existsSync(p.halt)) { log('halted'); return { status: 'halted' } }
  const e = envOf(o)
  if (!e.hosts.includes(e.host)) { log('host-not-allowed'); return { status: 'rejected', reason: 'host-not-allowed' } }
  // 무결성: pin 없음 = 아무것도 안 함. HEAD·파일이 pin 과 다르면 즉시 HALT.
  const pr = readPin(p); if (pr.err) { log('hold', { reason: pr.err }); return { status: 'held', reason: pr.err } }
  const pinRec = pr.pin
  const halt = (why) => { B.writeExclusive(p.halt, { reason: 'integrity-' + why, at: B.utcNow(nowFn()) }); log('halt-set', { reason: 'integrity-' + why }); return { status: 'halted', reason: 'integrity-' + why } }
  let bad = integrity(o, pinRec); if (bad) return halt(bad)
  const lk = A.acquireLock(p.lock); if (!lk.ok) { log('concurrent-tick'); return { status: 'held', reason: 'concurrent-tick' } }
  try {
    const st = readJson(p.state) || {}
    const nowMs = nowFn()
    if (st.last_tick_at && nowMs < Date.parse(st.last_tick_at) - LIMITS.CLOCK_BACK_TOL_MS) { log('hold', { reason: 'clock-regressed' }); return { status: 'held', reason: 'clock-regressed' } }
    st.last_tick_at = B.utcNow(Math.max(nowMs, st.last_tick_at ? Date.parse(st.last_tick_at) : 0))
    // 승인 사슬이 지금도 유효하고 pin 과 같은가(오늘의 대표님 증거·워렌 승인 철회·변경 감지). 아니면 보류.
    const c = approvalChain({ ...o, repo: pinRec.repo }, nowMs)
    const chainBad = c.err || (c.warren.sha !== pinRec.warren_approval_sha || c.owner.sha !== pinRec.owner_evidence_sha ? 'approval-not-pinned' : null)
    // 대표님 세션 게이트: 매 tick 측정, 전체 목록 지문이 직전과 다르면 그 tick 은 미확인 정지
    let excluded; try { excluded = new Set(fs.readdirSync(p.execSessions)) } catch (err) { excluded = new Set() }
    let gate = G.ownerGate({ paths: o.ownerPaths, nowMs, excluded, pidNs: o.pidNs, startTicks: o.startTicks, pidExists: o.pidExists })
    if (st.owner_fp !== gate.fp) { const prev = st.owner_fp; st.owner_fp = gate.fp; if (gate.ok) gate = { ok: false, reason: prev ? 'owner-list-changed' : 'owner-list-unconfirmed' } }
    writeAtomic(p.state, st)
    // 큐
    let names; try { names = fs.readdirSync(p.queue).filter((n) => n.endsWith('.json')).sort().slice(0, LIMITS.MAX_QUEUE_SCAN) } catch (err) { names = [] }
    let pick = null
    for (const n of names) {
      const id = n.slice(0, -5)
      if (fs.existsSync(path.join(p.outcomes, n))) continue
      if (fs.existsSync(path.join(p.claims, n))) {
        if (B.writeExclusive(path.join(p.outcomes, n), { request_id: id, outcome: 'failed', reason: 'interrupted-unconfirmed', at: B.utcNow(nowMs) })) { bumpFail(p, st, log); log('fail', { request: id, reason: 'interrupted-unconfirmed' }) }
        continue
      }
      let raw = null; try { const s = fs.lstatSync(path.join(p.queue, n)); if (s.isFile() && s.size <= LIMITS.MAX_REQ_BYTES) raw = fs.readFileSync(path.join(p.queue, n), 'utf8') } catch (err) {}
      let r = null; try { r = raw && JSON.parse(raw) } catch (err) {}
      const vb = validateRequest(r, n, pinRec, nowMs)
      if (vb) { const oc = vb === 'expired' ? 'expired' : 'rejected'; if (B.writeExclusive(path.join(p.outcomes, n), { request_id: id, outcome: oc, reason: vb, at: B.utcNow(nowMs) })) log(oc, { request: id, reason: vb }); continue }
      if (!pick) pick = { id, r }
    }
    if (!pick) { log('idle', { reason: 'queue-empty', gate: gate.reason, chain: chainBad || 'ok' }); return { status: 'idle', reason: 'queue-empty', gate: gate.reason } }
    if (chainBad) { log('hold', { request: pick.id, reason: chainBad }); return { status: 'held', reason: chainBad, request_id: pick.id } }
    if (!gate.ok) { log('hold', { request: pick.id, reason: gate.reason, holds: (gate.holds || []).length }); return { status: 'held', reason: gate.reason, request_id: pick.id } }
    const day = ymd(nowMs); if (!st.daily || st.daily.date !== day) st.daily = { date: day, runs: 0 }
    if (st.daily.runs >= Math.min(LIMITS.MAX_DAILY_RUNS, c.owner.ev.max_daily_runs)) { log('hold', { request: pick.id, reason: 'daily-cap' }); return { status: 'held', reason: 'daily-cap', request_id: pick.id } }
    const r = pick.r; const repo = realOr(r.repo)
    const tr0 = trackedState(repo)
    if (!tr0) { log('hold', { request: pick.id, reason: 'repo-unreadable' }); return { status: 'held', reason: 'repo-unreadable', request_id: pick.id } }
    if (!tr0.clean) { log('hold', { request: pick.id, reason: 'repo-tracked-dirty' }); return { status: 'held', reason: 'repo-tracked-dirty', request_id: pick.id } }
    bad = integrity(o, pinRec); if (bad) return halt(bad)
    const claudeBin = o.claudeBin === undefined ? A.resolveClaude(process.env) : o.claudeBin
    if (!claudeBin) { log('hold', { request: pick.id, reason: 'claude-cli-not-found' }); return { status: 'held', reason: 'claude-cli-not-found', request_id: pick.id } }
    const sid = crypto.randomUUID()
    const txDir = o.execTranscriptsDir || A.transcriptsDirFor(repo)
    if (fs.existsSync(path.join(txDir, sid + '.jsonl'))) { log('hold', { request: pick.id, reason: 'exec-session-exists' }); return { status: 'held', reason: 'exec-session-exists', request_id: pick.id } }
    if (!B.writeExclusive(path.join(p.claims, pick.id + '.json'), { request_id: pick.id, exec_session_id: sid, commit: r.commit, at: B.utcNow(nowMs) })) { log('hold', { request: pick.id, reason: 'do-not-resend' }); return { status: 'held', reason: 'do-not-resend', request_id: pick.id } }
    B.writeExclusive(path.join(p.execSessions, sid), { request_id: pick.id })
    st.daily.runs++; writeAtomic(p.state, st)
    log('claim', { request: pick.id, kind: r.kind, commit: r.commit.slice(0, 12), exec_session: sid })
    const fail = (reason, x) => {
      B.writeExclusive(path.join(p.outcomes, pick.id + '.json'), { request_id: pick.id, outcome: 'failed', reason, exec_session_id: sid, ...(x || {}), at: B.utcNow(nowFn()) })
      bumpFail(p, st, log); log('fail', { request: pick.id, reason }); return { status: 'failed', reason, request_id: pick.id, exec_session_id: sid }
    }
    const spec = CATALOG[r.kind]
    log('verify-start', { request: pick.id })
    const ck = runChecks(repo, spec, o)
    const tr1 = trackedState(repo)
    bad = integrity(o, pinRec); if (bad) { fail('integrity-' + bad); return halt(bad) }
    if (!tr1 || tr1.hash !== tr0.hash) return fail('repo-changed-during-verify')
    const evidence = { task: pick.id, commit12: r.commit.slice(0, 12), tracked_clean: tr0.clean, syntax: ck.syntax, tests: ck.tests }
    const expected = verdictOf(evidence)
    const evJson = JSON.stringify(evidence)
    log('verify-done', { request: pick.id, verdict: expected, evidence_sha: sha(evJson).slice(0, 16), syntax_ok: ck.syntax.ok, syntax_total: ck.syntax.total, tests: ck.tests.length })
    // 보내기 직전 마지막 확인: 대표님 세션이 그 사이(검증 수 분) 열렸으면 보내지 않는다
    const g2 = G.ownerGate({ paths: o.ownerPaths, nowMs: nowFn(), excluded, pidNs: o.pidNs, startTicks: o.startTicks, pidExists: o.pidExists })
    if (!g2.ok || g2.fp !== gate.fp) return fail('owner-changed-before-send', { gate: g2.reason })
    const header = fill(spec.header, { TASK: pick.id })
    const prompt = fill(spec.template, { TASK: pick.id, EVIDENCE: evJson })
    let startedAt = null
    const lr = await A.launch({ claudeBin, argv: A.claudeArgv(spec, sid), repo, env: o.env || process.env, sessionId: sid, prompt, ack: header, toolsCount: 0, taskId: pick.id,
      startTimeoutMs: o.startTimeoutMs || LIMITS.START_TIMEOUT_MS, runTimeoutMs: o.runTimeoutMs || LIMITS.RUN_TIMEOUT_MS, captureResultChars: LIMITS.SUMMARY_MAX_CHARS + 1,
      onStart: (init, out) => { startedAt = out.observed_at; log('started', { request: pick.id, exec_session: init.session_id, model: init.model, cli: init.claude_code_version, tools: init.tools_count, output_kind: out.kind }) } })
    if (!startedAt) return fail(lr.fail || 'start-unconfirmed', { trace: lr.trace.map((t) => t.t + (t.s ? '/' + t.s : '')).slice(0, 20) })
    if (lr.fail) return fail(lr.fail)
    if (!lr.result || lr.result.subtype !== 'success' || lr.result.is_error || !lr.result.session_ok || lr.foreign) return fail('result-not-ok')
    const tr2 = trackedState(repo)
    bad = integrity(o, pinRec); if (bad) { fail('integrity-' + bad); return halt(bad) }
    if (!tr2 || tr2.hash !== tr0.hash) return fail('repo-changed-during-claude')
    const sb = checkSummary(lr.result.text, header, expected)
    if (sb) return fail(sb, { summary_sha: lr.result.text ? sha(lr.result.text).slice(0, 16) : null })
    const text = lr.result.text.trim()
    B.writeExclusive(path.join(p.results, pick.id + '.json'), { request_id: pick.id, kind: r.kind, commit: r.commit, exec_session_id: sid, verdict: expected, evidence, summary: text, started_at: startedAt, at: B.utcNow(nowFn()) })
    B.writeExclusive(path.join(p.outcomes, pick.id + '.json'), { request_id: pick.id, outcome: 'done', verdict: expected, exec_session_id: sid, summary_sha: sha(text).slice(0, 16), at: B.utcNow(nowFn()) })
    st.consecutive_fails = 0; writeAtomic(p.state, st)
    log('done', { request: pick.id, verdict: expected, exec_session: sid, summary_sha: sha(text).slice(0, 16), summary_chars: text.length })
    return { status: 'done', request_id: pick.id, verdict: expected, exec_session_id: sid }
  } finally { A.releaseLock(p.lock, lk.me) }
}
function bumpFail(p, st, log) {
  st.consecutive_fails = (st.consecutive_fails || 0) + 1; writeAtomic(p.state, st)
  if (st.consecutive_fails >= LIMITS.HALT_AFTER_FAILS && B.writeExclusive(p.halt, { reason: 'consecutive-fails', count: st.consecutive_fails, at: B.utcNow() })) log('halt-set', { count: st.consecutive_fails })
}

// 읽기 전용: 상태 / 자가 점검(쓰기 없음 — 임시 test unit 용)
function status(o) {
  const p = paths(o.base || DEFAULT_BASE)
  const ls = (d) => { try { return fs.readdirSync(d).filter((n) => n.endsWith('.json')) } catch (e) { return [] } }
  const outs = ls(p.outcomes).map((n) => readJson(path.join(p.outcomes, n)) || {})
  const count = (k) => outs.filter((x) => x.outcome === k).length
  const st = readJson(p.state) || {}
  return { status: 'ok', kill: fs.existsSync(p.kill), halt: fs.existsSync(p.halt), pinned: fs.existsSync(p.pin), pending: ls(p.queue).filter((n) => !fs.existsSync(path.join(p.outcomes, n))).length,
    done: count('done'), failed: count('failed'), rejected: count('rejected'), expired: count('expired'), revoked: count('revoked'), last_tick_at: st.last_tick_at || null, daily: st.daily || null, consecutive_fails: st.consecutive_fails || 0 }
}
function selftest(o) {
  const nowMs = (o.now || Date.now)(); const p = paths(o.base || DEFAULT_BASE)
  const pr = readPin(p)
  const c = approvalChain(o, nowMs)
  let excluded; try { excluded = new Set(fs.readdirSync(p.execSessions)) } catch (e) { excluded = new Set() }
  const g = G.ownerGate({ paths: o.ownerPaths, nowMs, excluded })
  return { status: 'ok', host: os.hostname(), node: process.version, pin: pr.err || (integrity(o, pr.pin) || 'match'), approval_chain: c.err || 'ok', gate: g.reason, gate_holds: g.holds, gate_counts: g.counts,
    claude_cli: A.resolveClaude(process.env) ? 'found' : 'not-found', pid_ns: (() => { try { return fs.readlinkSync('/proc/self/ns/pid') } catch (e) { return null } })() }
}

module.exports = { tick, pin, approve, revoke, status, selftest, integrity, approvalChain, validateRequest, checkSummary, verdictOf, runChecks, reqSha, specSha, paths, CATALOG, KINDS, LIMITS, ENABLE_ENV, APPROVE_ENV, REQ_FIELDS, DEFAULT_BASE }

// ---- CLI ----
// tick                                     (MAIA_LIVE_RUNNER_ENABLE=1 일 때만; unit 파일이 부른다)
// pin                                      (MAIA_LIVE_APPROVE=owner + 오늘의 대표님 증거 + 워렌 승인(같은 HEAD·manifest) 필요)
// approve --kind mc-verify-summary-v1 [--ttl-min 1..1440]   (위와 같음 + pin 일치)
// revoke  --request MC-LIVE-…             (MAIA_LIVE_APPROVE=owner)
// status · selftest                        (읽기 전용)
// 종료 코드: 0 idle·held·done·killed·pinned·approved·ok / 2 꺼짐·사용법 / 3 halted / 4 거부·실패
if (require.main === module) {
  const C = require('./slot-cli.cjs');
  (async () => {
    let res
    try {
      const a = C.parseArgs(process.argv.slice(2)); const cmd = a._[0]
      if (!['tick', 'pin', 'approve', 'revoke', 'status', 'selftest'].includes(cmd)) res = { status: 'usage', reason: 'command' }
      else if (cmd === 'status') res = status({})
      else if (cmd === 'selftest') res = selftest({})
      else if (cmd === 'tick') res = process.env[ENABLE_ENV] === '1' ? await tick({}) : { status: 'disabled', reason: ENABLE_ENV + '!=1' }
      else if (process.env[APPROVE_ENV] !== 'owner') res = { status: 'disabled', reason: APPROVE_ENV + '!=owner' }
      else if (cmd === 'pin') res = pin({})
      else if (cmd === 'approve') res = approve({ kind: a.kind, ttlMin: a['ttl-min'] == null ? null : Number(a['ttl-min']) })
      else res = revoke({ requestId: a.request })
    } catch (e) { res = { status: 'rejected', reason: 'error-' + String(e.message).slice(0, 40) } }
    console.log(JSON.stringify(res))
    process.exitCode = ['idle', 'held', 'done', 'killed', 'pinned', 'approved', 'revoked', 'ok'].includes(res.status) ? 0 : ['disabled', 'usage'].includes(res.status) ? 2 : res.status === 'halted' ? 3 : 4
  })()
}
