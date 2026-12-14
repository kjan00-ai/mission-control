#!/usr/bin/env node
// MC 사전 승인 로컬 작업 상시 runner (MC-LOCAL-LIVE-1326, 런북 §15). systemd --user 타이머가 주기적으로 `tick` 1회를 부른다.
// 한 tick = 대표님이 직접 승인한 로컬 요청 최대 1건 → (게이트 통과 시) runner 가 고정 검증을 직접 실행 → 도구 0개 Claude 에 최소 고정 증거만 주고 요약 1건.
// 경계(하지 않는 것):
//   - 요청은 `approve`(MAIA_LIVE_APPROVE=owner)가 쓴 큐 파일만. 엄격 스키마·authority·HEAD SHA 고정·카탈로그 해시·TTL·자체 해시. 어긋나면 Claude 실행 0.
//   - 실행 가능한 작업은 코드에 고정된 카탈로그(CATALOG)뿐. 임의 프롬프트·셸·GitHub·배포·타 프로젝트·운영 DB·권한 완화 없음.
//   - Claude 는 공식 CLI, 새 세션 ID, --tools "" (도구 0개), --strict-mcp-config. 프롬프트 = 고정 틀 + runner 가 만든 고정 필드 증거(JSON)뿐.
//   - 대표님 우선: MC 세션(MC_DESKTOP 등)이 최근 활동·진행 중·권한 대기·≥60%·측정 불가·세션 바뀜(미확인)이면 그 tick 은 아무것도 보내지 않는다.
//     대표님 세션·프로세스를 죽이거나 그 트랜스크립트에 쓰지 않는다.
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

const ENABLE_ENV = 'MAIA_LIVE_RUNNER_ENABLE' // tick 은 이것이 1 일 때만 (unit 파일에서만 켠다)
const APPROVE_ENV = 'MAIA_LIVE_APPROVE' // approve·revoke 는 이것이 owner 일 때만 (대표님 직접 입력)
const PROJECT = 'MC'
const AUTHORITY = 'owner-direct'
const SCHEMA = 'maia.live-request.v1'
const DEFAULT_BASE = path.join(os.homedir(), '.maia', 'live-runner')
const LIMITS = Object.freeze({
  DEFAULT_TTL_MIN: 360, MAX_TTL_MIN: 1440, FUTURE_TOL_MS: 5 * 60 * 1000, CLOCK_BACK_TOL_MS: 2 * 60 * 1000,
  MAX_DAILY_RUNS: 4, HALT_AFTER_FAILS: 2, MAX_QUEUE_SCAN: 50, MAX_REQ_BYTES: 4096,
  OWNER_IDLE_MS: 15 * 60 * 1000, OWNER_WINDOW_TOKENS: 200000,
  START_TIMEOUT_MS: 60 * 1000, RUN_TIMEOUT_MS: 150 * 1000, CHECK_TIMEOUT_MS: 240 * 1000, SUMMARY_MAX_CHARS: 600,
})

// ---- 고정 작업 카탈로그 (초기 허용: MC 자신 검증 결과 요약 1개) ----
// 검증은 runner 가 직접 한다(파일 읽기·문법 검사·고정 시험 실행 = 저장소 무변경). Claude 는 그 결과의 고정 필드만 받는다.
const CATALOG = Object.freeze({
  'mc-verify-summary-v1': Object.freeze({
    project: PROJECT, tools: '', model: 'haiku',
    syntax: Object.freeze(['autopilot.cjs', 'handoff-bus.cjs', 'next-link.cjs', 'slot-cli.cjs', 'slot-waiter.cjs', 'stall-reconcile.cjs', 'wake-adapter.cjs', 'live-runner.cjs'].map((f) => 'scripts/maia-handoff/' + f)),
    tests: Object.freeze(['handoff-bus', 'next-link', 'slot-cli', 'slot-cli-aiv', 'slot-waiter', 'stall-reconcile', 'wake-adapter', 'autopilot', 'live-runner'].map((f) => `scripts/maia-handoff/${f}.test.cjs`)),
    header: 'MAIA-SUMMARY {TASK}',
    template: 'MAIA 로컬 검증 요약 작업 {TASK}. 도구를 쓰지 말고 어떤 파일도 읽거나 바꾸지 말라. 아래 EVIDENCE JSON 만 근거로 답하라.\n' +
      '판정 규칙: tracked_clean 이 true 이고 syntax.ok 가 syntax.total 과 같고 tests 의 모든 항목이 exit 0 이며 fail 0 이면 PASS, 하나라도 아니면 FAIL.\n' +
      '출력 형식(정확히, 다른 말·코드블록 없이): 1행 MAIA-SUMMARY {TASK} / 2행 판정: PASS 또는 판정: FAIL / 3행(필요하면 4행) 한국어 요약 1~2줄, 각 120자 이내, 숫자는 EVIDENCE 그대로.\n' +
      'EVIDENCE: {EVIDENCE}',
  }),
})
const specSha = (id) => crypto.createHash('sha256').update(JSON.stringify({ id, ...CATALOG[id] })).digest('hex')
const fill = (t, m) => Object.keys(m).reduce((s, k) => s.split('{' + k + '}').join(m[k]), t)
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex')
const REQ_RE = /^MC-LIVE-\d{8}T\d{6}-[0-9a-f]{6}$/
const REQ_FIELDS = ['approved_at', 'authority', 'commit', 'expires_at', 'kind', 'project', 'repo', 'request_id', 'request_sha', 'schema', 'spec_sha']
const reqSha = (r) => sha(JSON.stringify(REQ_FIELDS.filter((k) => k !== 'request_sha').map((k) => [k, r[k]])))
const readJson = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')) } catch (e) { return e.code === 'ENOENT' ? undefined : null } }
const realOr = (p) => { try { return fs.realpathSync(p) } catch (e) { return null } }
const ymd = (ms) => { const d = new Date(ms); return `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}` }

function paths(base) {
  return { base, queue: path.join(base, 'queue'), claims: path.join(base, 'claims'), outcomes: path.join(base, 'outcomes'), results: path.join(base, 'results'),
    execSessions: path.join(base, 'exec-sessions'), log: path.join(base, 'log'), state: path.join(base, 'state.json'), lock: path.join(base, 'tick.lock'),
    kill: path.join(base, 'KILL'), halt: path.join(base, 'HALT') }
}
function writeAtomic(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  const tmp = `${file}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 1), { mode: 0o600, flag: 'wx' }); fs.renameSync(tmp, file)
}
// 로그: 원문 없음. 허용 필드만 짧게.
function logger(p, tickId, nowFn) {
  return (ev, f) => {
    const rec = { ts: B.utcNow(nowFn()), tick: tickId, ev }
    for (const [k, v] of Object.entries(f || {})) if (v != null) rec[k] = typeof v === 'string' ? v.slice(0, 96) : v
    try { fs.mkdirSync(p.log, { recursive: true, mode: 0o700 }); fs.appendFileSync(path.join(p.log, `runner-${ymd(nowFn())}.jsonl`), JSON.stringify(rec) + '\n', { mode: 0o600 }) } catch (e) {}
  }
}

const gitOut = (repo, args) => { const r = spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8' }); return r.status === 0 ? r.stdout : null }
const headOf = (repo) => { const s = gitOut(repo, ['rev-parse', '--verify', 'HEAD^{commit}']); return s && /^[0-9a-f]{40}$/.test(s.trim()) ? s.trim() : null }
// 추적 파일 변경만 본다(미추적 인계 문서 등은 보존 대상이라 허용). null = 읽기 실패.
const trackedState = (repo) => { const s = gitOut(repo, ['status', '--porcelain=v1', '--untracked-files=no']); return s == null ? null : { clean: s.trim() === '', hash: sha(s) } }

// ---- 요청 검증 (엄격) ----
function validateRequest(r, file, o, nowMs) {
  if (!r) return 'unreadable'
  if (Object.keys(r).sort().join() !== REQ_FIELDS.join()) return 'fields'
  if (r.schema !== SCHEMA || r.project !== PROJECT || r.authority !== AUTHORITY) return 'schema-authority'
  if (!REQ_RE.test(r.request_id) || path.basename(file) !== r.request_id + '.json') return 'request-id'
  if (r.request_sha !== reqSha(r)) return 'request-changed'
  if (!CATALOG[r.kind]) return 'kind-not-allowed'
  if (r.spec_sha !== specSha(r.kind)) return 'spec-changed'
  if (!/^[0-9a-f]{40}$/.test(r.commit || '')) return 'commit'
  const repos = o.allowedRepos || A.ALLOWED_REPOS
  if (!repos.some((x) => realOr(x) && realOr(x) === realOr(r.repo))) return 'repo-not-allowed'
  const ap = Date.parse(r.approved_at); const ex = Date.parse(r.expires_at)
  if (isNaN(ap) || isNaN(ex)) return 'time-format'
  if (ap > nowMs + LIMITS.FUTURE_TOL_MS) return 'approved-in-future'
  if (ex - ap <= 0 || ex - ap > LIMITS.MAX_TTL_MIN * 60000) return 'ttl-out-of-range'
  if (nowMs >= ex) return 'expired'
  return null
}

// ---- 대표님 우선 게이트 (fail closed) ----
// 대상: MC Claude 세션 트랜스크립트 폴더(WSL 의 mission-control·mc-* 저장소 + Windows 사용자 쪽 mission-control). runner 자신의 실행 세션은 제외.
function defaultOwnerDirs() {
  const root = path.join(os.homedir(), '.claude', 'projects')
  let names; try { names = fs.readdirSync(root) } catch (e) { return null }
  return names.filter((n) => n === '-home-bestconsulting-mission-control' || n.startsWith('-home-bestconsulting-mission-control-') || n.startsWith('-home-bestconsulting-mc-')).map((n) => path.join(root, n))
}
function windowsOwnerDirs(usersDir) {
  let users; try { users = fs.readdirSync(usersDir) } catch (e) { return null } // /mnt/c 를 못 읽으면 측정 불가
  const out = []
  for (const u of users) {
    const pr = path.join(usersDir, u, '.claude', 'projects'); let ns
    try { ns = fs.readdirSync(pr) } catch (e) { continue } // 그 사용자에게 Claude 기록 없음
    for (const n of ns) if (/mission-control/i.test(n)) out.push(path.join(pr, n))
  }
  return out
}
const isToolResult = (m) => Array.isArray(m.content) && m.content.some((x) => x && x.type === 'tool_result')
function ownerGate(o, excluded, nowMs) {
  const hold = (reason, x) => ({ ok: false, reason, ...(x || {}) })
  const dirs = o.ownerDirs || defaultOwnerDirs()
  if (!dirs) return hold('owner-unmeasurable', { where: 'wsl-projects' })
  const usersDir = o.windowsUsersDir === undefined ? '/mnt/c/Users' : o.windowsUsersDir
  let all = dirs
  if (usersDir) { const w = windowsOwnerDirs(usersDir); if (!w) return hold('owner-unmeasurable', { where: 'windows-users' }); all = dirs.concat(w) }
  const files = []
  for (const d of all) {
    let ns; try { ns = fs.readdirSync(d) } catch (e) { return hold('owner-unmeasurable', { where: 'dir' }) }
    for (const n of ns) {
      if (!n.endsWith('.jsonl')) continue
      const id = n.slice(0, -6); if (excluded.has(id)) continue
      let st; try { st = fs.statSync(path.join(d, n)) } catch (e) { return hold('owner-unmeasurable', { where: 'stat' }) }
      files.push({ id, file: path.join(d, n), mtime: st.mtimeMs, size: st.size })
    }
  }
  if (!files.length) return { ok: true, reason: 'no-owner-session', fp: 'none' }
  files.sort((a, b) => b.mtime - a.mtime)
  const last = files[0]; const fp = `${last.id}:${Math.round(last.mtime)}:${last.size}`
  if (last.mtime > nowMs + LIMITS.FUTURE_TOL_MS) return hold('owner-clock-suspect', { fp })
  if (nowMs - last.mtime < LIMITS.OWNER_IDLE_MS) return hold('owner-active', { fp, idle_sec: Math.max(0, Math.round((nowMs - last.mtime) / 1000)) })
  let text; try { text = fs.readFileSync(last.file, 'utf8') } catch (e) { return hold('owner-unmeasurable', { where: 'read', fp }) }
  const conv = []
  for (const line of text.split('\n')) {
    if (!line.trim()) continue
    let r; try { r = JSON.parse(line) } catch (e) { continue }
    if ((r.type === 'user' || r.type === 'assistant') && r.message && !r.isSidechain) conv.push(r)
  }
  if (!conv.length) return hold('owner-unmeasurable', { where: 'empty', fp })
  const lr = conv[conv.length - 1]
  if (lr.type === 'user') return hold(isToolResult(lr.message) ? 'owner-tool-running' : 'owner-in-progress', { fp })
  const stop = lr.message.stop_reason
  if (stop === 'tool_use') return hold('owner-permission-wait', { fp })
  if (stop !== 'end_turn') return hold('owner-state-unknown', { fp })
  const pct = B.estimateContextPct(text, o.ownerWindowTokens || LIMITS.OWNER_WINDOW_TOKENS)
  if (pct == null) return hold('owner-context-unknown', { fp })
  if (pct >= B.CONTEXT_RESET_PCT) return hold('owner-context-60', { fp, used_pct: pct })
  return { ok: true, reason: 'owner-idle', fp, used_pct: pct }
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

// ---- 1) approve: 대표님이 직접 승인한 로컬 요청 1건을 큐에 쓴다 (HEAD 고정·TTL) ----
function approve(o) {
  const nowMs = (o.now || Date.now)()
  const p = paths(o.base || DEFAULT_BASE)
  if (!CATALOG[o.kind]) return { status: 'rejected', reason: 'kind-not-allowed' }
  const host = o.hostname || os.hostname()
  if (!(o.allowedHosts || A.ALLOWED_HOSTS).includes(host)) return { status: 'rejected', reason: 'host-not-allowed' }
  const repo = realOr(o.repo || (o.allowedRepos || A.ALLOWED_REPOS)[0])
  if (!repo || !(o.allowedRepos || A.ALLOWED_REPOS).some((x) => realOr(x) === repo)) return { status: 'rejected', reason: 'repo-not-allowed' }
  const ttl = o.ttlMin == null ? LIMITS.DEFAULT_TTL_MIN : Number(o.ttlMin)
  if (!Number.isInteger(ttl) || ttl < 1 || ttl > LIMITS.MAX_TTL_MIN) return { status: 'rejected', reason: 'ttl-out-of-range' }
  const commit = headOf(repo); if (!commit) return { status: 'rejected', reason: 'repo-head' }
  const d = new Date(nowMs).toISOString().replace(/[-:]/g, '').slice(0, 15)
  const r = { approved_at: B.utcNow(nowMs), authority: AUTHORITY, commit, expires_at: B.utcNow(nowMs + ttl * 60000), kind: o.kind, project: PROJECT, repo,
    request_id: `MC-LIVE-${d}-${crypto.randomBytes(3).toString('hex')}`, request_sha: null, schema: SCHEMA, spec_sha: specSha(o.kind) }
  r.request_sha = reqSha(r)
  fs.mkdirSync(p.base, { recursive: true, mode: 0o700 })
  if (!B.writeExclusive(path.join(p.queue, r.request_id + '.json'), r)) return { status: 'rejected', reason: 'request-exists' }
  return { status: 'approved', request_id: r.request_id, kind: r.kind, commit, expires_at: r.expires_at }
}
// revoke: 보내기 전이면 그 요청을 다시는 보내지 않게 결과(revoked)를 먼저 쓴다.
function revoke(o) {
  const p = paths(o.base || DEFAULT_BASE)
  if (!REQ_RE.test(o.requestId || '')) return { status: 'rejected', reason: 'request-id' }
  if (fs.existsSync(path.join(p.claims, o.requestId + '.json'))) return { status: 'rejected', reason: 'already-claimed' }
  return B.writeExclusive(path.join(p.outcomes, o.requestId + '.json'), { request_id: o.requestId, outcome: 'revoked', at: B.utcNow() }) ? { status: 'revoked' } : { status: 'rejected', reason: 'outcome-exists' }
}

// ---- 2) tick: 주기 호출 1회 ----
async function tick(o) {
  const nowFn = o.now || Date.now
  const p = paths(o.base || DEFAULT_BASE)
  const tickId = 'TICK-' + crypto.randomBytes(5).toString('hex')
  fs.mkdirSync(p.base, { recursive: true, mode: 0o700 })
  const log = logger(p, tickId, nowFn)
  if (fs.existsSync(p.kill)) { log('kill-switch'); return { status: 'killed' } }
  if (fs.existsSync(p.halt)) { log('halted'); return { status: 'halted' } }
  const host = o.hostname || os.hostname()
  if (!(o.allowedHosts || A.ALLOWED_HOSTS).includes(host)) { log('host-not-allowed'); return { status: 'rejected', reason: 'host-not-allowed' } }
  const lk = A.acquireLock(p.lock); if (!lk.ok) { log('concurrent-tick'); return { status: 'held', reason: 'concurrent-tick' } }
  try {
    const st = readJson(p.state) || {}
    const nowMs = nowFn()
    // 시계: 직전 tick 보다 크게 뒤로 가면 아무것도 보내지 않는다(TTL·순서 판단을 믿을 수 없음)
    if (st.last_tick_at && nowMs < Date.parse(st.last_tick_at) - LIMITS.CLOCK_BACK_TOL_MS) { log('hold', { reason: 'clock-regressed' }); return { status: 'held', reason: 'clock-regressed' } }
    st.last_tick_at = B.utcNow(Math.max(nowMs, st.last_tick_at ? Date.parse(st.last_tick_at) : 0))
    // 대표님 우선 게이트: 매 tick 측정하고 지문을 남긴다(세션이 바뀌었으면 그 tick 은 미확인 → 정지)
    let excluded; try { excluded = new Set(fs.readdirSync(p.execSessions)) } catch (e) { excluded = new Set() }
    let gate = ownerGate(o, excluded, nowMs)
    if (gate.fp && st.owner_fp !== gate.fp) { const prev = st.owner_fp; st.owner_fp = gate.fp; if (gate.ok) gate = { ok: false, reason: prev ? 'owner-session-changed' : 'owner-session-unconfirmed' } }
    writeAtomic(p.state, st)
    // 큐: 결과가 없는 요청만. 검증 실패·만료는 결과(rejected/expired)를 남기고 다시 보지 않는다. claim 만 있고 결과 없음 = 이전 실행 중단 → 재발송 없이 실패 기록.
    let names; try { names = fs.readdirSync(p.queue).filter((n) => n.endsWith('.json')).sort().slice(0, LIMITS.MAX_QUEUE_SCAN) } catch (e) { names = [] }
    let pick = null
    for (const n of names) {
      const id = n.slice(0, -5)
      if (fs.existsSync(path.join(p.outcomes, n))) continue
      if (fs.existsSync(path.join(p.claims, n))) {
        if (B.writeExclusive(path.join(p.outcomes, n), { request_id: id, outcome: 'failed', reason: 'interrupted-unconfirmed', at: B.utcNow(nowMs) })) { bumpFail(p, st, log); log('fail', { request: id, reason: 'interrupted-unconfirmed' }) }
        continue
      }
      let raw = null; try { const s = fs.lstatSync(path.join(p.queue, n)); if (s.isFile() && s.size <= LIMITS.MAX_REQ_BYTES) raw = fs.readFileSync(path.join(p.queue, n), 'utf8') } catch (e) {}
      let r = null; try { r = raw && JSON.parse(raw) } catch (e) {}
      const bad = validateRequest(r, n, o, nowMs)
      if (bad) { const oc = bad === 'expired' ? 'expired' : 'rejected'; if (B.writeExclusive(path.join(p.outcomes, n), { request_id: id, outcome: oc, reason: bad, at: B.utcNow(nowMs) })) log(oc, { request: id, reason: bad }); continue }
      if (!pick) pick = { id, r }
    }
    if (!pick) { log('idle', { reason: 'queue-empty', gate: gate.reason }); return { status: 'idle', reason: 'queue-empty', gate: gate.reason } }
    if (!gate.ok) { log('hold', { request: pick.id, reason: gate.reason }); return { status: 'held', reason: gate.reason, request_id: pick.id } }
    const day = ymd(nowMs); if (!st.daily || st.daily.date !== day) st.daily = { date: day, runs: 0 }
    if (st.daily.runs >= LIMITS.MAX_DAILY_RUNS) { log('hold', { request: pick.id, reason: 'daily-cap' }); return { status: 'held', reason: 'daily-cap', request_id: pick.id } }
    // 저장소: HEAD 가 승인 때 고정한 SHA 와 다르면 그 요청은 끝(stale). 추적 파일 변경 중이면 대표님 작업으로 보고 보류.
    const r = pick.r; const repo = realOr(r.repo)
    const head0 = headOf(repo); const tr0 = trackedState(repo)
    if (!head0 || !tr0) { log('hold', { request: pick.id, reason: 'repo-unreadable' }); return { status: 'held', reason: 'repo-unreadable', request_id: pick.id } }
    if (head0 !== r.commit) { B.writeExclusive(path.join(p.outcomes, pick.id + '.json'), { request_id: pick.id, outcome: 'rejected', reason: 'commit-moved', at: B.utcNow(nowMs) }); log('rejected', { request: pick.id, reason: 'commit-moved' }); return { status: 'rejected', reason: 'commit-moved', request_id: pick.id } }
    if (!tr0.clean) { log('hold', { request: pick.id, reason: 'repo-tracked-dirty' }); return { status: 'held', reason: 'repo-tracked-dirty', request_id: pick.id } }
    const claudeBin = o.claudeBin === undefined ? A.resolveClaude(process.env) : o.claudeBin
    if (!claudeBin) { log('hold', { request: pick.id, reason: 'claude-cli-not-found' }); return { status: 'held', reason: 'claude-cli-not-found', request_id: pick.id } }
    // 실행 세션: 새 UUID, 그 트랜스크립트가 이미 있으면 쓰지 않는다. 게이트 제외 목록에 먼저 등록.
    const sid = crypto.randomUUID()
    const txDir = o.execTranscriptsDir || A.transcriptsDirFor(repo)
    if (fs.existsSync(path.join(txDir, sid + '.jsonl'))) { log('hold', { request: pick.id, reason: 'exec-session-exists' }); return { status: 'held', reason: 'exec-session-exists', request_id: pick.id } }
    // 보내기 전 독점 claim — 이것이 있으면 이 요청은 어떤 경우에도 다시 보내지 않는다.
    if (!B.writeExclusive(path.join(p.claims, pick.id + '.json'), { request_id: pick.id, exec_session_id: sid, commit: r.commit, at: B.utcNow(nowMs) })) { log('hold', { request: pick.id, reason: 'do-not-resend' }); return { status: 'held', reason: 'do-not-resend', request_id: pick.id } }
    B.writeExclusive(path.join(p.execSessions, sid), { request_id: pick.id })
    st.daily.runs++; writeAtomic(p.state, st)
    log('claim', { request: pick.id, kind: r.kind, commit: r.commit.slice(0, 12), exec_session: sid })
    const fail = (reason, x) => {
      B.writeExclusive(path.join(p.outcomes, pick.id + '.json'), { request_id: pick.id, outcome: 'failed', reason, exec_session_id: sid, ...(x || {}), at: B.utcNow(nowFn()) })
      bumpFail(p, st, log); log('fail', { request: pick.id, reason }); return { status: 'failed', reason, request_id: pick.id, exec_session_id: sid }
    }
    // 고정 검증(runner 직접)
    const spec = CATALOG[r.kind]
    log('verify-start', { request: pick.id })
    const ck = runChecks(repo, spec, o)
    const head1 = headOf(repo); const tr1 = trackedState(repo)
    if (head1 !== r.commit || !tr1 || tr1.hash !== tr0.hash) return fail('repo-changed-during-verify')
    const evidence = { task: pick.id, commit12: r.commit.slice(0, 12), tracked_clean: tr0.clean, syntax: ck.syntax, tests: ck.tests }
    const expected = verdictOf(evidence)
    const evJson = JSON.stringify(evidence)
    log('verify-done', { request: pick.id, verdict: expected, evidence_sha: sha(evJson).slice(0, 16), syntax_ok: ck.syntax.ok, syntax_total: ck.syntax.total, tests: ck.tests.length })
    // Claude: 도구 0개, 고정 틀 + 고정 필드 증거뿐
    const header = fill(spec.header, { TASK: pick.id })
    const prompt = fill(spec.template, { TASK: pick.id, EVIDENCE: evJson })
    let startedAt = null
    const lr = await A.launch({ claudeBin, argv: A.claudeArgv(spec, sid), repo, env: o.env || process.env, sessionId: sid, prompt, ack: header, toolsCount: 0, taskId: pick.id,
      startTimeoutMs: o.startTimeoutMs || LIMITS.START_TIMEOUT_MS, runTimeoutMs: o.runTimeoutMs || LIMITS.RUN_TIMEOUT_MS, captureResultChars: LIMITS.SUMMARY_MAX_CHARS + 1,
      onStart: (init, out) => { startedAt = out.observed_at; log('started', { request: pick.id, exec_session: init.session_id, model: init.model, cli: init.claude_code_version, tools: init.tools_count, output_kind: out.kind }) } })
    if (!startedAt) return fail(lr.fail || 'start-unconfirmed', { trace: lr.trace.map((t) => t.t + (t.s ? '/' + t.s : '')).slice(0, 20) })
    if (lr.fail) return fail(lr.fail)
    if (!lr.result || lr.result.subtype !== 'success' || lr.result.is_error || !lr.result.session_ok || lr.foreign) return fail('result-not-ok')
    const head2 = headOf(repo); const tr2 = trackedState(repo)
    if (head2 !== r.commit || !tr2 || tr2.hash !== tr0.hash) return fail('repo-changed-during-claude')
    const bad = checkSummary(lr.result.text, header, expected)
    if (bad) return fail(bad, { summary_sha: lr.result.text ? sha(lr.result.text).slice(0, 16) : null })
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

// 읽기 전용 상태
function status(o) {
  const p = paths(o.base || DEFAULT_BASE)
  const ls = (d) => { try { return fs.readdirSync(d).filter((n) => n.endsWith('.json')) } catch (e) { return [] } }
  const outs = ls(p.outcomes).map((n) => readJson(path.join(p.outcomes, n)) || {})
  const count = (k) => outs.filter((x) => x.outcome === k).length
  const q = ls(p.queue).filter((n) => !fs.existsSync(path.join(p.outcomes, n)))
  const st = readJson(p.state) || {}
  return { status: 'ok', kill: fs.existsSync(p.kill), halt: fs.existsSync(p.halt), pending: q.length, done: count('done'), failed: count('failed'), rejected: count('rejected'), expired: count('expired'), revoked: count('revoked'),
    last_tick_at: st.last_tick_at || null, daily: st.daily || null, consecutive_fails: st.consecutive_fails || 0 }
}

module.exports = { tick, approve, revoke, status, ownerGate, validateRequest, checkSummary, verdictOf, runChecks, reqSha, specSha, paths, CATALOG, LIMITS, ENABLE_ENV, APPROVE_ENV, REQ_FIELDS, DEFAULT_BASE }

// ---- CLI ----
// tick                                      (MAIA_LIVE_RUNNER_ENABLE=1 일 때만; unit 파일이 부른다)
// approve --kind mc-verify-summary-v1 [--ttl-min 1..1440]   (MAIA_LIVE_APPROVE=owner 일 때만; 대표님 직접)
// revoke  --request MC-LIVE-…              (MAIA_LIVE_APPROVE=owner)
// status                                    (읽기 전용)
// 종료 코드: 0 idle·held·done·killed·approved·ok / 2 꺼짐·사용법 / 3 halted / 4 거부·실패
if (require.main === module) {
  const C = require('./slot-cli.cjs');
  (async () => {
    let res
    try {
      const a = C.parseArgs(process.argv.slice(2)); const cmd = a._[0]
      if (!['tick', 'approve', 'revoke', 'status'].includes(cmd)) res = { status: 'usage', reason: 'command' }
      else if (cmd === 'status') res = status({})
      else if (cmd === 'tick') res = process.env[ENABLE_ENV] === '1' ? await tick({}) : { status: 'disabled', reason: ENABLE_ENV + '!=1' }
      else if (process.env[APPROVE_ENV] !== 'owner') res = { status: 'disabled', reason: APPROVE_ENV + '!=owner' }
      else if (cmd === 'approve') res = approve({ kind: a.kind, ttlMin: a['ttl-min'] == null ? null : Number(a['ttl-min']) })
      else res = revoke({ requestId: a.request })
    } catch (e) { res = { status: 'rejected', reason: 'error-' + String(e.message).slice(0, 40) } }
    console.log(JSON.stringify(res))
    process.exitCode = ['idle', 'held', 'done', 'killed', 'approved', 'revoked', 'ok'].includes(res.status) ? 0 : ['disabled', 'usage'].includes(res.status) ? 2 : res.status === 'halted' ? 3 : 4
  })()
}
