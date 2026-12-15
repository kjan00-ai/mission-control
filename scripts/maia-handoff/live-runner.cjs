#!/usr/bin/env node
// MC 사전 승인 로컬 작업 상시 runner (MC-LOCAL-LIVE-1326 §15, 가드 MC-LIVE-GUARD-1349 §16). systemd --user 타이머가 주기적으로 `tick` 1회를 부른다.
// 한 tick = 승인 요청 최대 1건 → (무결성·승인 증거·대표님 세션 게이트 통과 시) runner 가 고정 검증을 직접 실행 → 도구 0개 Claude 에 최소 고정 증거만 주고 요약 1건.
// 경계(하지 않는 것):
//   - 요청은 `approve` 가 쓴 큐 파일만. approve 는 환경 변수만으로는 안 된다: 커밋된 오늘의 대표님 범위 증거 + 워렌 승인(같은 실행 커밋·manifest) + pin 이 있어야 한다.
//   - 실행 HEAD·runner·의존 코드·unit·증거 파일은 pin(manifest) 과 같아야 한다. 다르면 즉시 중지(HALT).
//   - 실행 가능한 작업은 코드에 고정된 카탈로그(CATALOG)뿐. 임의 프롬프트·셸·GitHub·배포·타 프로젝트·운영 DB·권한 완화 없음.
//   - Claude 는 공식 CLI, 새 세션 ID, --tools "" (도구 0개), --strict-mcp-config. 프롬프트 = 고정 틀 + runner 가 만든 고정 필드 증거(JSON)뿐.
//   - 대표님 우선: 살아 있거나 판정 불가인 MC 세션이 하나라도 있으면, 또는 세션 목록이 직전 tick 과 다르면 아무것도 보내지 않는다(live-guard).
//   - 같은 요청은 한 번만 보낸다(독점 claim). 실패는 다시 보내지 않고 이유만 남긴다. 하루 상한(대표님 증거가 '하루 상한 없음' 스키마면 상한 없이 세기만)·연속 실패 자동 정지(HALT)·kill switch(KILL).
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
  START_TIMEOUT_MS: 60 * 1000, RUN_TIMEOUT_MS: 150 * 1000, CHECK_TIMEOUT_MS: 240 * 1000, SUMMARY_MAX_CHARS: 600, GUARD_TIMEOUT_MS: 30 * 1000,
  REUSE_MAX_AGE_MS: 30 * 60 * 1000, MAX_EVIDENCE_BYTES: 65536,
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
// 존재 확인: true / false(ENOENT) / null(그 밖의 오류 = 판정 불가 → 호출자는 fail-closed)
const probe = (f) => { try { fs.lstatSync(f); return true } catch (e) { return e.code === 'ENOENT' ? false : null } }
// 디렉터리 항목 내구성: 파일 fsync 만으로는 전원 손실 시 디렉터리 항목이 사라질 수 있다 → 디렉터리 fd 를 fsync. 실패 = 내구성 미확인(false)
// MC-LOCAL-AIV-MD-1755: 호스트별(route-profile). posix = 위 설명 그대로, win32 = 디렉터리 fsync 불가(EPERM 실측) → 실재 디렉터리 확인 + 호출자의 존재 재확인(내구성 한 단계 낮음).
const fsyncDir = (dir) => require('./route-profile.cjs').active.fsyncDir(dir)
// 큐 요청 원문: 심볼릭 링크·비정규 파일·크기 초과·읽기 오류는 모두 null (O_NOFOLLOW 로 열어 검사와 읽기 사이 교체도 거부)
function readReq(file) {
  let fd = null
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW)
    const s = fs.fstatSync(fd); if (!s.isFile() || s.size > LIMITS.MAX_REQ_BYTES) return null
    return fs.readFileSync(fd, 'utf8')
  } catch (e) { return null } finally { if (fd != null) try { fs.closeSync(fd) } catch (e) {} }
}
// 독점 생성의 내구성(claim·보류·결과·종결 기록 공통): 기록(파일 fsync 포함) → 항목이 든 디렉터리 fsync → 그 상위(디렉터리를 이번에 만들었을 수 있는 자리) fsync → 존재 재확인.
// 하나라도 어긋나면 ok:false(내구성 미확인). created:false 는 이미 있는 항목(덮어쓰지 않음)이며 같은 절차로 내구성을 확인한다. hf: 시험용 주입 { write, fsyncDir }.
function createDurable(file, rec, hf) {
  hf = hf || {}
  let created
  try { created = (hf.write || B.writeExclusive)(file, rec) } catch (e) { return { ok: false } }
  const sync = (d) => { try { return !!(hf.fsyncDir || fsyncDir)(d) } catch (e) { return false } }
  const dir = path.dirname(file)
  if (!sync(dir) || !sync(path.dirname(dir))) return { ok: false }
  if (probe(file) !== true) return { ok: false }
  return { ok: true, created: !!created }
}
// 영구 보류 표지: 기존 보류는 언제나 존중하며 덮어쓰지 않는다.
const setHoldDurable = (p, rec, o) => createDurable(p.failHold, rec, o && o.holdFs)
// 상태 파일 내구 기록(일일 예산 예약용): 임시 파일 fsync → rename → 디렉터리 fsync → 다시 읽어 일일 횟수가 보이는지 확인. 하나라도 어긋나면 false. hf: 시험용 { state, fsyncDir }.
function writeStateDurable(file, obj, hf) {
  hf = hf || {}
  try {
    if (hf.state) hf.state(file, obj)
    else {
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
      const tmp = `${file}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`
      const fd = fs.openSync(tmp, 'wx', 0o600)
      try { fs.writeSync(fd, JSON.stringify(obj, null, 1)); fs.fsyncSync(fd) } finally { fs.closeSync(fd) }
      fs.renameSync(tmp, file)
    }
    if (!(hf.fsyncDir || fsyncDir)(path.dirname(file))) return false
    const back = readJson(file)
    return !!back && !!back.daily && !!obj.daily && back.daily.date === obj.daily.date && back.daily.runs === obj.daily.runs
  } catch (e) { return false }
}
// 마감 시각: 대표님 증거(상시형 valid_until / 날짜형은 그 KST 날의 끝). 해석 불가 = NaN → 호출자가 거부로 처리
const ownerEnd = (ev) => ev.valid_until ? Date.parse(ev.valid_until) : Date.parse(ev.valid_date + 'T00:00:00+09:00') + 24 * 3600e3

function paths(base) {
  return { base, queue: path.join(base, 'queue'), claims: path.join(base, 'claims'), outcomes: path.join(base, 'outcomes'), results: path.join(base, 'results'),
    execSessions: path.join(base, 'exec-sessions'), log: path.join(base, 'log'), state: path.join(base, 'state.json'), lock: path.join(base, 'tick.lock'),
    kill: path.join(base, 'KILL'), halt: path.join(base, 'HALT'), failHold: path.join(base, 'FAIL-HOLD'), pin: path.join(base, 'pin.json'), pinSums: path.join(base, 'pin.sha256'), pinHead: path.join(base, 'pin.head'),
    reserved: path.join(base, 'reserved'), chainPointer: path.join(base, 'chain-pointer.json'), chainPointerPin: path.join(base, 'chain-pointer.sha256'), chainRuns: path.join(base, 'chain-runs') }
}
// ---- 사슬 예약 (MC-HANDOFF-0326): 일반 tick 이 사슬 작업을 가져가지 않게 한다 ----
// 판정은 모두 tick 잠금(tick.lock) 안에서 한다 — 사슬 경로(visible-handoff)도 같은 잠금 안에서 예약·선택·선점하므로 두 경로의 "최종 선택 → 선점" 이 직렬화된다.
// chainHold: 사슬 포인터가 놓여 있고 아직 소비(chain-runs/<포인터 sha>.json)되지 않았으면 일반 tick 은 아무것도 고르지 않는다. 판정 불가 = 정지(fail-closed).
//   포인터의 유효성은 여기서 보지 않는다(무효 포인터도 '사슬 의도'로 존중 — 치우는 것은 대표님).
function chainHold(p) {
  const a = probe(p.chainPointer); const b = probe(p.chainPointerPin)
  if (a === null || b === null) return 'chain-state-unprobeable'
  if (!a && !b) return null
  if (!a) return 'chain-active' // 해시 고정 파일만 있음 = 불완전한 사슬 의도 → 정지
  let fd = null; let raw = null
  try {
    fd = fs.openSync(p.chainPointer, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW)
    const s = fs.fstatSync(fd); if (s.isFile() && s.size <= 1024) raw = fs.readFileSync(fd, 'utf8')
  } catch (e) { raw = null } finally { if (fd != null) try { fs.closeSync(fd) } catch (e) {} }
  if (raw == null) return 'chain-pointer-unreadable'
  const used = probe(path.join(p.chainRuns, sha(raw) + '.json'))
  if (used === null) return 'chain-state-unprobeable'
  return used ? null : 'chain-active'
}
// 예약된 요청 ID: reserved/<id>.json 이 있거나 판정 불가면 일반 tick 은 그 요청을 읽지도, 거부·만료 기록도 만들지 않는다(디스크에 미처리로 남는다).
const isReserved = (p, n) => probe(path.join(p.reserved, n)) !== false
// 정지 표지: KILL·HALT·FAIL-HOLD. ownId 와 같은 작업이 스스로 만든 검증된-FAIL 보류만 그 작업의 요약 1회 발송을 막지 않는다(다른 작업·손상 표지는 모두 정지).
// 표지 존재 확인 오류(ENOENT 외)는 '표지 없음'이 아니라 정지: 'stop-marker-unprobeable'.
function stopMarker(p, ownId) {
  const k = probe(p.kill); if (k === null) return 'stop-marker-unprobeable'; if (k) return 'kill-switch'
  const h0 = probe(p.halt); if (h0 === null) return 'stop-marker-unprobeable'; if (h0) return 'halted'
  const f = probe(p.failHold); if (f === null) return 'stop-marker-unprobeable'
  if (f) { const h = readJson(p.failHold); return h && ownId && h.reason === 'verified-fail' && h.request_id === ownId ? null : 'verified-fail-hold' }
  return null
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
const checkLists = (spec, o) => ({ syntax: (o.checksOverride && o.checksOverride.syntax) || spec.syntax, tests: (o.checksOverride && o.checksOverride.tests) || spec.tests })
function runChecks(repo, spec, o) {
  const { syntax: syntaxList, tests: testList } = checkLists(spec, o)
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

// ---- 고정 검증 결과 재사용 (standing-batch 의 offline 무변경 2건 배치 둘째 작업 전용) ----
// 둘째 작업이 같은 pin(실행 HEAD·manifest 파일 해시) 위에서 고정 검증 10개를 다시 돌리지 않도록, 바로 앞 작업이 "새로 실행해 PASS 로 끝낸" 검증 결과만 그대로 쓴다.
// 호출자 입력은 근거가 아니다: { request_id, result_sha, outcome_sha } 는 어느 파일을 볼지·어떤 해시여야 하는지만 정하고, 실제 근거는 이 함수가 results/outcomes/claims 를
// 직접 다시 읽어(링크 거부·크기 상한) 해시 일치·필드 정확성·같은 커밋·같은 종류·done+PASS+착수·요약 결속·실행 세션 표지·새 검증(재사용본이 아님)·
// 지금 돌릴 검증 목록과의 정확한 일치·pin 이후·최근(REUSE_MAX_AGE_MS)을 모두 확인한 것이다. 하나라도 어긋나면 이유를 돌려주고 재사용하지 않는다(발송 0).
const REUSE_FIELDS = ['outcome_sha', 'request_id', 'result_sha']
const RS_FIELDS = ['at', 'commit', 'evidence', 'exec_session_id', 'kind', 'request_id', 'started_at', 'summary', 'verdict']
const OC_FIELDS = ['at', 'completed', 'exec_session_id', 'outcome', 'request_id', 'start_kind', 'started', 'summary_sha', 'verdict']
const CL_FIELDS = ['at', 'commit', 'exec_session_id', 'request_id']
const EV_FIELDS = ['commit12', 'syntax', 'task', 'tests', 'tracked_clean'] // 재사용 표지(checks_from)가 있는 결과는 다시 재사용할 수 없다 = 새로 돌린 첫 결과만
const isObj = (x) => !!x && typeof x === 'object' && !Array.isArray(x)
const keysAre = (x, list) => isObj(x) && Object.keys(x).sort().join() === list.join()
const validReuse = (q, selfId) => keysAre(q, REUSE_FIELDS) && REQ_RE.test(q.request_id) && q.request_id !== selfId && HEX64.test(q.result_sha) && HEX64.test(q.outcome_sha)
function readBounded(file) {
  let fd = null
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW)
    const s = fs.fstatSync(fd); if (!s.isFile() || s.size > LIMITS.MAX_EVIDENCE_BYTES) return null
    return fs.readFileSync(fd, 'utf8')
  } catch (e) { return null } finally { if (fd != null) try { fs.closeSync(fd) } catch (e) {} }
}
const isoMs = (s) => (typeof s === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z$/.test(s) ? Date.parse(s) : NaN)
// x: { selfId, kind, lists:{syntax,tests}, nowMs }
function verifiedReuse(p, pinRec, q, x) {
  if (!validReuse(q, x.selfId)) return { reason: 'reuse-invalid' }
  const id = q.request_id
  const rsRaw = readBounded(path.join(p.results, id + '.json')); const ocRaw = readBounded(path.join(p.outcomes, id + '.json')); const clRaw = readBounded(path.join(p.claims, id + '.json'))
  if (rsRaw == null || ocRaw == null || clRaw == null) return { reason: 'reuse-evidence-missing' }
  if (sha(rsRaw) !== q.result_sha || sha(ocRaw) !== q.outcome_sha) return { reason: 'reuse-digest-mismatch' }
  let rs = null; let oc = null; let cl = null; try { rs = JSON.parse(rsRaw); oc = JSON.parse(ocRaw); cl = JSON.parse(clRaw) } catch (e) {}
  if (!keysAre(rs, RS_FIELDS) || !keysAre(oc, OC_FIELDS) || !keysAre(cl, CL_FIELDS)) return { reason: 'reuse-evidence-shape' }
  if (rs.request_id !== id || oc.request_id !== id || cl.request_id !== id) return { reason: 'reuse-id-mismatch' }
  if (oc.outcome !== 'done' || oc.verdict !== 'PASS' || oc.started !== true || oc.completed !== true || (oc.start_kind !== 'ack-exact' && oc.start_kind !== 'task-id')) return { reason: 'reuse-not-done-pass' }
  if (rs.verdict !== 'PASS' || rs.kind !== x.kind || !CATALOG[rs.kind] || rs.commit !== pinRec.exec_commit || cl.commit !== pinRec.exec_commit) return { reason: 'reuse-scope-mismatch' }
  if (typeof rs.exec_session_id !== 'string' || oc.exec_session_id !== rs.exec_session_id || cl.exec_session_id !== rs.exec_session_id || probe(path.join(p.execSessions, rs.exec_session_id)) !== true) return { reason: 'reuse-session-mismatch' }
  if (typeof rs.summary !== 'string' || checkSummary(rs.summary, 'MAIA-SUMMARY ' + id, 'PASS') || oc.summary_sha !== sha(rs.summary).slice(0, 16)) return { reason: 'reuse-summary-invalid' }
  const ev = rs.evidence
  if (!keysAre(ev, EV_FIELDS) || ev.task !== id || ev.commit12 !== pinRec.exec_commit.slice(0, 12) || ev.tracked_clean !== true) return { reason: 'reuse-evidence-not-fresh' }
  const sl = x.lists.syntax; const tl = x.lists.tests
  if (!keysAre(ev.syntax, ['ok', 'total']) || ev.syntax.total !== sl.length || ev.syntax.ok !== sl.length) return { reason: 'reuse-checks-mismatch' }
  if (!Array.isArray(ev.tests) || ev.tests.length !== tl.length || ev.tests.some((t, i) => !keysAre(t, ['exit', 'fail', 'file', 'pass']) || t.file !== path.basename(tl[i]) || t.exit !== 0 || t.fail !== 0 || !Number.isInteger(t.pass) || t.pass < 0)) return { reason: 'reuse-checks-mismatch' }
  if (verdictOf(ev) !== 'PASS') return { reason: 'reuse-checks-mismatch' }
  const at = isoMs(rs.at); const started = isoMs(rs.started_at); const pinnedAt = Date.parse(pinRec.pinned_at)
  if (!Number.isFinite(at) || !Number.isFinite(started) || !Number.isFinite(pinnedAt) || started < pinnedAt || started > at || at > x.nowMs + LIMITS.FUTURE_TOL_MS || x.nowMs - at > LIMITS.REUSE_MAX_AGE_MS) return { reason: 'reuse-stale' }
  return { ok: true, request_id: id, result_sha: q.result_sha, outcome_sha: q.outcome_sha, syntax: { ok: ev.syntax.ok, total: ev.syntax.total }, tests: ev.tests.map((t) => ({ file: t.file, exit: t.exit, pass: t.pass, fail: t.fail })) }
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
  if (probe(path.join(p.claims, o.requestId + '.json')) !== false) return { status: 'rejected', reason: 'already-claimed' }
  return B.writeExclusive(path.join(p.outcomes, o.requestId + '.json'), { request_id: o.requestId, outcome: 'revoked', at: B.utcNow() }) ? { status: 'revoked' } : { status: 'rejected', reason: 'outcome-exists' }
}

// ---- 2.5) 정확 선택 (MC-STANDING-ENTRY-1722, standing-batch 전용) ----
// tick({ only }): 큐를 훑지 않고 계획이 못 박은 요청 1건만 본다. 호출자가 큐를 걸러 주는 방식이 아니라 tick 잠금 안에서 요청 ID·원문 sha·승인 필드가 같을 때만 통과한다.
// 어긋나면 outcome 을 만들지 않고 held 로만 돌려준다(요청은 소비되지 않는다). 다른 큐 항목은 읽지도 거부·만료 기록도 만들지 않는다.
const SEL_FIELDS = ['commit', 'kind', 'manifest_sha', 'owner_evidence_sha', 'raw_sha', 'request_id', 'request_sha', 'spec_sha', 'warren_approval_sha']
const HEX64 = /^[0-9a-f]{64}$/
function validSelection(s) {
  return !!s && typeof s === 'object' && !Array.isArray(s) && Object.keys(s).sort().join() === SEL_FIELDS.join() && REQ_RE.test(s.request_id) && !!CATALOG[s.kind] && /^[0-9a-f]{40}$/.test(s.commit) &&
    ['manifest_sha', 'owner_evidence_sha', 'raw_sha', 'request_sha', 'spec_sha', 'warren_approval_sha'].every((k) => HEX64.test(s[k]))
}
function selectionMismatch(s, raw) {
  if (raw == null) return 'selected-unreadable'
  if (sha(raw) !== s.raw_sha) return 'selected-digest-mismatch'
  let r = null; try { r = JSON.parse(raw) } catch (e) {}
  if (!r || typeof r !== 'object') return 'selected-unreadable'
  for (const k of ['request_id', 'request_sha', 'kind', 'commit', 'manifest_sha', 'owner_evidence_sha', 'warren_approval_sha', 'spec_sha']) if (r[k] !== s[k]) return 'plan-mismatch'
  return null
}

// ---- 3) tick ----
async function tick(o) {
  const nowFn = o.now || Date.now
  const p = paths(o.base || DEFAULT_BASE)
  const only = o.only == null ? null : o.only
  if (only && !validSelection(only)) return { status: 'held', reason: 'selection-invalid' } // 쓰기·잠금 이전에 닫힘
  // 정확 선택 모드는 기동 직전 재검증 훅(preLaunchGuard)이 없으면 시작하지 않는다(가드를 생략하는 길 없음). 쓰기·잠금 이전에 닫힘.
  if (only && typeof o.preLaunchGuard !== 'function') return { status: 'held', reason: 'selection-guard-missing' }
  // 검증 결과 재사용 요청은 정확 선택(가드 필수) 모드에서만, 형식이 정확할 때만 받는다. 평소 tick·첫 작업은 언제나 새로 검증한다. 쓰기·잠금 이전에 닫힘.
  const reuseReq = o.reuseChecks == null ? null : o.reuseChecks
  if (reuseReq && (!only || !validReuse(reuseReq, only.request_id))) return { status: 'held', reason: 'reuse-invalid' }
  const tickId = 'TICK-' + crypto.randomBytes(5).toString('hex')
  fs.mkdirSync(p.base, { recursive: true, mode: 0o700 })
  const log = logger(p, tickId, nowFn)
  // 검증된 FAIL 뒤의 영구 보류: 대표님이 FAIL-HOLD 파일을 직접 치우기 전에는 큐에 승인 요청이 남아 있어도 다음 작업을 시작하지 않는다. 표지 확인 오류는 정지.
  { const sm = stopMarker(p, null)
    if (sm === 'kill-switch') { log('kill-switch'); return { status: 'killed' } }
    if (sm === 'halted') { log('halted'); return { status: 'halted' } }
    if (sm) { log('hold', { reason: sm }); return { status: 'held', reason: sm } } }
  const e = envOf(o)
  if (!e.hosts.includes(e.host)) { log('host-not-allowed'); return { status: 'rejected', reason: 'host-not-allowed' } }
  // 무결성: pin 없음 = 아무것도 안 함. HEAD·파일이 pin 과 다르면 즉시 HALT.
  const pr = readPin(p); if (pr.err) { log('hold', { reason: pr.err }); return { status: 'held', reason: pr.err } }
  const pinRec = pr.pin
  const halt = (why) => { B.writeExclusive(p.halt, { reason: 'integrity-' + why, at: B.utcNow(nowFn()) }); log('halt-set', { reason: 'integrity-' + why }); return { status: 'halted', reason: 'integrity-' + why } }
  let bad = integrity(o, pinRec); if (bad) return halt(bad)
  const lk = A.acquireLock(p.lock); if (!lk.ok) { log('concurrent-tick'); return { status: 'held', reason: 'concurrent-tick' } }
  try {
    // 잠금을 잡은 뒤 정지 표지 재확인(잠금 전 확인과 사이에 생긴 KILL·HALT·FAIL-HOLD)
    const sm0 = stopMarker(p, null); if (sm0) { log('hold', { reason: sm0 }); return { status: 'held', reason: sm0 } }
    // 사슬 진행 중이면 일반 tick 은 선택 자체를 하지 않는다(정확 선택 only 는 사슬 경로의 것이라 제외).
    if (!only) { const ch = chainHold(p); if (ch) { log('hold', { reason: ch }); return { status: 'held', reason: ch } } }
    // 상태 파일이 있는데 읽을 수 없으면(손상·잘림) 일일 예산을 0 으로 되돌리지 않고 정지한다
    const st0 = readJson(p.state); if (st0 === null) { log('hold', { reason: 'state-unreadable' }); return { status: 'held', reason: 'state-unreadable' } }
    const st = st0 || {}
    const nowMs = nowFn()
    if (st.last_tick_at && nowMs < Date.parse(st.last_tick_at) - LIMITS.CLOCK_BACK_TOL_MS) { log('hold', { reason: 'clock-regressed' }); return { status: 'held', reason: 'clock-regressed' } }
    st.last_tick_at = B.utcNow(Math.max(nowMs, st.last_tick_at ? Date.parse(st.last_tick_at) : 0))
    // 중단된 claim 복구(큐 스캔과 무관, claims/ 직접): 보류 표지를 내구적으로 남기고 확인한 뒤에만 종결 기록. 읽기 오류·보류 미확인은 이 tick 정지.
    const rc = recoverOrphans(p, st, nowMs, log, o)
    if (!rc.ok) { writeAtomic(p.state, st); log('hold', { reason: rc.reason }); return { status: 'held', reason: rc.reason, ...(rc.request_id ? { request_id: rc.request_id } : {}) } }
    const orphan = rc.orphans > 0
    // 승인 사슬이 지금도 유효하고 pin 과 같은가(오늘의 대표님 증거·워렌 승인 철회·변경 감지). 아니면 보류.
    const c = approvalChain({ ...o, repo: pinRec.repo }, nowMs)
    const chainBad = c.err || (c.warren.sha !== pinRec.warren_approval_sha || c.owner.sha !== pinRec.owner_evidence_sha ? 'approval-not-pinned' : null)
    // 대표님 세션 게이트: 매 tick 측정, 전체 목록 지문이 직전과 다르면 그 tick 은 미확인 정지
    let excluded; try { excluded = new Set(fs.readdirSync(p.execSessions)) } catch (err) { excluded = new Set() }
    let gate = G.ownerGate({ paths: o.ownerPaths, nowMs, excluded, pidNs: o.pidNs, startTicks: o.startTicks, pidExists: o.pidExists })
    if (st.owner_fp !== gate.fp) { const prev = st.owner_fp; st.owner_fp = gate.fp; if (gate.ok) gate = { ok: false, reason: prev ? 'owner-list-changed' : 'owner-list-unconfirmed' } }
    writeAtomic(p.state, st)
    // 큐
    // 정확 선택(only)이면 그 한 파일만 본다(큐 디렉터리를 읽지 않음). 평소(only 없음)는 기존 그대로.
    let names
    if (only) names = [only.request_id + '.json']
    else { try { names = fs.readdirSync(p.queue).filter((n) => n.endsWith('.json')).sort().slice(0, LIMITS.MAX_QUEUE_SCAN) } catch (err) { names = [] } }
    let pick = null; let selReason = null
    const heldSel = (reason) => { log('hold', { request: only.request_id, reason }); return { status: 'held', reason, request_id: only.request_id } }
    for (const n of names) {
      const id = n.slice(0, -5)
      if (!only && isReserved(p, n)) continue // 사슬 예약 요청: 일반 tick 은 건드리지 않는다(기록도 만들지 않음)
      // outcome·claim 이 이미 있거나 판정 불가이면 건너뜀(중단 claim 은 위 recoverOrphans 가 처리 — 여기서는 어떤 경우에도 재발송 대상이 되지 않는다)
      if (probe(path.join(p.outcomes, n)) !== false || probe(path.join(p.claims, n)) !== false) { if (only) return heldSel('selected-consumed'); continue }
      const raw = readReq(path.join(p.queue, n))
      if (only) { const mm = selectionMismatch(only, raw); if (mm) return heldSel(mm) }
      let r = null; try { r = raw && JSON.parse(raw) } catch (err) {}
      const vb = validateRequest(r, n, pinRec, nowMs)
      if (vb) { const oc = vb === 'expired' ? 'expired' : 'rejected'; if (B.writeExclusive(path.join(p.outcomes, n), { request_id: id, outcome: oc, reason: vb, at: B.utcNow(nowMs) })) log(oc, { request: id, reason: vb }); selReason = vb; continue }
      if (!pick) pick = { id, r, raw }
    }
    if (!pick && only) return heldSel('selected-' + (selReason || 'not-dispatchable'))
    if (!pick) { log('idle', { reason: 'queue-empty', gate: gate.reason, chain: chainBad || 'ok' }); return { status: 'idle', reason: 'queue-empty', gate: gate.reason } }
    if (orphan || probe(p.failHold) !== false) { log('hold', { request: pick.id, reason: 'verified-fail-hold' }); return { status: 'held', reason: 'verified-fail-hold', request_id: pick.id } }
    if (chainBad) { log('hold', { request: pick.id, reason: chainBad }); return { status: 'held', reason: chainBad, request_id: pick.id } }
    if (!gate.ok) { log('hold', { request: pick.id, reason: gate.reason, holds: (gate.holds || []).length }); return { status: 'held', reason: gate.reason, request_id: pick.id } }
    const day = ymd(nowMs); if (!st.daily || st.daily.date !== day) st.daily = { date: day, runs: 0 }
    // 하루 상한: 대표님 증거가 정한다(숫자 상한 = 기존대로, 하루 상한 없음 스키마 = 막지 않음, 해석 불가 = 0). 실행 횟수는 어느 경우든 계속 세어 기록한다(감사용).
    const cap0 = G.dailyCapOf(c.owner.ev, LIMITS.MAX_DAILY_RUNS)
    if (st.daily.runs >= cap0) { log('hold', { request: pick.id, reason: 'daily-cap' }); return { status: 'held', reason: 'daily-cap', request_id: pick.id } }
    const r = pick.r; const repo = realOr(r.repo)
    const tr0 = trackedState(repo)
    if (!tr0) { log('hold', { request: pick.id, reason: 'repo-unreadable' }); return { status: 'held', reason: 'repo-unreadable', request_id: pick.id } }
    if (!tr0.clean) { log('hold', { request: pick.id, reason: 'repo-tracked-dirty' }); return { status: 'held', reason: 'repo-tracked-dirty', request_id: pick.id } }
    bad = integrity(o, pinRec); if (bad) return halt(bad)
    // 재사용 근거 확인: 예산 예약·claim 전에 한다(어긋나면 요청을 소비하지 않고 held). 무결성(pin 과 같은 HEAD·파일)이 방금 확인된 뒤라야 의미가 있다.
    let reused = null
    if (reuseReq) {
      const rv = verifiedReuse(p, pinRec, reuseReq, { selfId: pick.id, kind: r.kind, lists: checkLists(CATALOG[r.kind], o), nowMs: nowFn() })
      if (!rv.ok) return heldSel(rv.reason)
      reused = rv
    }
    const claudeBin = o.claudeBin === undefined ? A.resolveClaude(process.env) : o.claudeBin
    if (!claudeBin) { log('hold', { request: pick.id, reason: 'claude-cli-not-found' }); return { status: 'held', reason: 'claude-cli-not-found', request_id: pick.id } }
    const sid = crypto.randomUUID()
    const txDir = o.execTranscriptsDir || A.transcriptsDirFor(repo)
    if (fs.existsSync(path.join(txDir, sid + '.jsonl'))) { log('hold', { request: pick.id, reason: 'exec-session-exists' }); return { status: 'held', reason: 'exec-session-exists', request_id: pick.id } }
    // 선점 직전 재확인(잠금 안, 이후 claim 까지 await 없음): 잠금 밖에서 놓일 수 있는 사슬 포인터·예약을 다시 본다. 걸리면 예산·claim 0.
    if (!only) { const ch2 = chainHold(p) || (isReserved(p, pick.id + '.json') ? 'chain-reserved' : null); if (ch2) { log('hold', { request: pick.id, reason: ch2 }); return { status: 'held', reason: ch2, request_id: pick.id } } }
    // ① 일일 예산 예약(내구) — 검사·claim·발송보다 먼저. 파일·디렉터리 fsync 후 다시 읽어 확인하지 못하면 아무것도 보내지 않고 종결 기록도 만들지 않는다(예약은 소비된 것으로 본다 = 보수적).
    st.daily.runs++
    if (!writeStateDurable(p.state, st, o.durFs)) { log('hold', { request: pick.id, reason: 'budget-unwritable' }); return { status: 'held', reason: 'budget-unwritable', request_id: pick.id } }
    // ② 재발송 방지 claim(내구) — 파일 fsync + claims 디렉터리 + 그 상위(이번에 만들었을 수 있는 항목) fsync + 재확인이 끝나야만 발송한다. 확인 못 하면 발송 0·종결 기록 없음
    //    (파일이 남아 있으면 다음 tick 의 recoverOrphans 가 보류로 복구, 전원 손실로 사라졌어도 발송은 한 번도 없었다).
    const cl = createDurable(path.join(p.claims, pick.id + '.json'), { request_id: pick.id, exec_session_id: sid, commit: r.commit, at: B.utcNow(nowMs) }, o.durFs)
    if (!cl.ok) { log('hold', { request: pick.id, reason: 'claim-unwritable' }); return { status: 'held', reason: 'claim-unwritable', request_id: pick.id } }
    if (!cl.created) { log('hold', { request: pick.id, reason: 'do-not-resend' }); return { status: 'held', reason: 'do-not-resend', request_id: pick.id } }
    B.writeExclusive(path.join(p.execSessions, sid), { request_id: pick.id })
    log('claim', { request: pick.id, kind: r.kind, commit: r.commit.slice(0, 12), exec_session: sid, daily_runs: st.daily.runs, daily_cap: cap0 === Infinity ? 'none' : cap0 })
    let staged = false // 이 작업이 검증된 FAIL 보류를 이미 남겼는가(발송 실패와 구분하기 위한 표지)
    const fail = (reason, x) => {
      B.writeExclusive(path.join(p.outcomes, pick.id + '.json'), { request_id: pick.id, outcome: 'failed', reason, exec_session_id: sid, ...(staged ? { verified_verdict: 'FAIL' } : {}), ...(x || {}), at: B.utcNow(nowFn()) })
      bumpFail(p, st, log); log('fail', { request: pick.id, reason }); return { status: 'failed', reason, request_id: pick.id, exec_session_id: sid }
    }
    const spec = CATALOG[r.kind]
    log('verify-start', { request: pick.id, reuse: reused ? reused.request_id : null })
    let ck
    if (reused) { // claim 뒤 다시 읽어 같은 해시·같은 판정인지 확인(그 사이 교체 = 실패 종결, 발송 0)
      const rv2 = verifiedReuse(p, pinRec, reuseReq, { selfId: pick.id, kind: r.kind, lists: checkLists(spec, o), nowMs: nowFn() })
      if (!rv2.ok || rv2.result_sha !== reused.result_sha || rv2.outcome_sha !== reused.outcome_sha) return fail('reuse-changed-' + (rv2.reason || 'digest'))
      ck = { syntax: rv2.syntax, tests: rv2.tests }
    } else ck = runChecks(repo, spec, o)
    const tr1 = trackedState(repo)
    bad = integrity(o, pinRec); if (bad) { fail('integrity-' + bad); return halt(bad) }
    if (!tr1 || tr1.hash !== tr0.hash) return fail('repo-changed-during-verify')
    const evidence = { task: pick.id, commit12: r.commit.slice(0, 12), tracked_clean: tr0.clean, syntax: ck.syntax, tests: ck.tests, ...(reused ? { checks_from: { request_id: reused.request_id, result_sha: reused.result_sha } } : {}) }
    const expected = verdictOf(evidence)
    const evJson = JSON.stringify(evidence)
    log('verify-done', { request: pick.id, verdict: expected, evidence_sha: sha(evJson).slice(0, 16), syntax_ok: ck.syntax.ok, syntax_total: ck.syntax.total, tests: ck.tests.length })
    // 검증된 FAIL 은 발송 전에 영구 보류를 먼저 남긴다(done 게시·요약 발송보다 앞). 이후 중단돼도 다음 작업은 시작되지 않는다. 쓰기 실패 = 발송 없음(fail-closed).
    // 보류의 파일·디렉터리 내구성을 확인하지 못하면 종결 기록을 게시하지 않는다(claim 만 남김 → 다음 tick 의 recoverOrphans 가 fail-closed 로 복구; 보류가 있으면 그대로 존중). 발송 0.
    if (expected === 'FAIL') {
      const hd = setHoldDurable(p, { reason: 'verified-fail', request_id: pick.id, exec_session_id: sid, staged: true, at: B.utcNow(nowFn()) }, o)
      if (!hd.ok) { bumpFail(p, st, log); log('fail', { request: pick.id, reason: 'fail-hold-unwritable', terminal: 'no' }); return { status: 'failed', reason: 'fail-hold-unwritable', request_id: pick.id, exec_session_id: sid } }
      const h = readJson(p.failHold)
      if (h && h.reason === 'verified-fail' && h.request_id === pick.id) { staged = true; log('fail-hold-set', { request: pick.id, stage: 'before-send' }) } // 남의 보류·손상 보류면 staged 아님 → 아래 정지 표지 확인이 발송을 막는다
    }
    // 보내기 직전 재확인(검증 수 분 사이의 변화): 정지 표지(자기 보류 제외)·시계·승인 사슬 해시(pin 과 동일)·큐 요청 원문 해시와 유효기간. 하나라도 어긋나면 Claude 기동 0.
    const nowS = nowFn()
    const sm = stopMarker(p, pick.id); if (sm) return fail('before-send-' + sm)
    if (st.last_tick_at && nowS < Date.parse(st.last_tick_at) - LIMITS.CLOCK_BACK_TOL_MS) return fail('before-send-clock-regressed')
    const c2 = approvalChain({ ...o, repo: pinRec.repo }, nowS); if (c2.err) return fail('before-send-' + c2.err)
    if (c2.head !== pinRec.exec_commit || c2.manifest.manifest_sha !== pinRec.manifest_sha || c2.owner.sha !== pinRec.owner_evidence_sha || c2.warren.sha !== pinRec.warren_approval_sha) return fail('before-send-approval-not-pinned')
    const raw2 = readReq(path.join(p.queue, pick.id + '.json'))
    if (raw2 == null) return fail('before-send-request-unreadable')
    if (raw2 !== pick.raw) return fail('before-send-request-changed')
    let r2 = null; try { r2 = JSON.parse(raw2) } catch (err) {}
    const vb2 = validateRequest(r2, pick.id + '.json', pinRec, nowS); if (vb2) return fail('before-send-' + vb2)
    // 보내기 직전 마지막 확인: 대표님 세션이 그 사이(검증 수 분) 열렸으면 보내지 않는다
    const g2 = G.ownerGate({ paths: o.ownerPaths, nowMs: nowFn(), excluded, pidNs: o.pidNs, startTicks: o.startTicks, pidExists: o.pidExists })
    if (!g2.ok || g2.fp !== gate.fp) return fail('owner-changed-before-send', { gate: g2.reason })
    if (o.afterOwnerGate) o.afterOwnerGate() // 시험 전용 seam: 대표님 세션 게이트 직후~최종 재확인 사이에 상태를 바꾼다
    // 최종 경계(대표님 세션 게이트 뒤): 가장 새 시계로 대표님 증거·워렌 승인(평가자)·요청 유효기간·KST 하루 상한을 다시 보고, 요청은 링크·교체·읽기 오류까지 거부. 마지막은 정지 표지.
    const nowF = nowFn()
    if (st.last_tick_at && nowF < Date.parse(st.last_tick_at) - LIMITS.CLOCK_BACK_TOL_MS) return fail('before-send-clock-regressed')
    const c3 = approvalChain({ ...o, repo: pinRec.repo }, nowF); if (c3.err) return fail('before-send-' + c3.err)
    if (c3.head !== pinRec.exec_commit || c3.manifest.manifest_sha !== pinRec.manifest_sha || c3.owner.sha !== pinRec.owner_evidence_sha || c3.warren.sha !== pinRec.warren_approval_sha) return fail('before-send-approval-not-pinned')
    const raw3 = readReq(path.join(p.queue, pick.id + '.json'))
    if (raw3 == null) return fail('before-send-request-unreadable')
    if (raw3 !== pick.raw) return fail('before-send-request-changed')
    let r3 = null; try { r3 = JSON.parse(raw3) } catch (err) {}
    const vb3 = validateRequest(r3, pick.id + '.json', pinRec, nowF); if (vb3) return fail('before-send-' + vb3)
    // 검사 도중 KST 날짜가 바뀌었거나 상한이 줄었으면 발송하지 않고 보류한다(요청은 소비됨 — 재발송 없음, 연속 실패 HALT 로 세지 않는다. 다시 하려면 새 승인 요청)
    const deferLaunch = (reason) => {
      B.writeExclusive(path.join(p.outcomes, pick.id + '.json'), { request_id: pick.id, outcome: 'failed', reason, deferred: true, exec_session_id: sid, ...(staged ? { verified_verdict: 'FAIL' } : {}), at: B.utcNow(nowFn()) })
      log('defer', { request: pick.id, reason }); return { status: 'held', reason, request_id: pick.id, exec_session_id: sid }
    }
    if (ymd(nowF) !== st.daily.date) return deferLaunch('before-send-date-changed')
    if (st.daily.runs > G.dailyCapOf(c3.owner.ev, LIMITS.MAX_DAILY_RUNS)) return deferLaunch('before-send-daily-cap')
    bad = integrity(o, pinRec); if (bad) { fail('integrity-' + bad); return halt(bad) }
    const header = fill(spec.header, { TASK: pick.id })
    const prompt = fill(spec.template, { TASK: pick.id, EVIDENCE: evJson })
    const smF = stopMarker(p, pick.id); if (smF) return fail('before-send-' + smF)
    // 정확 선택 모드: tick 잠금 안에서, 느린 검증이 모두 끝난 뒤 · 시계 재측정 직전에 호출자 가드를 부른다. { ok: true } 외의 모든 결과(거부·예외·형식 오류)는 발송 0.
    let cLast = c3 // 이후 마감 계산에 쓰는 가장 최근에 확인된 승인 사슬(정확 선택 모드는 가드 직후 재평가본)
    if (only) {
      // 가드 호출은 시간 상한이 있다(멈춘 검증기가 잠금을 영원히 쥐지 않게). 시간 초과·예외·형식 오류 = 발송 0. 늦게 도착한 결과는 무시한다.
      const gms = Number.isFinite(o.guardTimeoutMs) && o.guardTimeoutMs > 0 ? o.guardTimeoutMs : LIMITS.GUARD_TIMEOUT_MS
      let gr = null; let tm = null
      try { gr = await Promise.race([Promise.resolve().then(() => o.preLaunchGuard({ request_id: pick.id })), new Promise((resolve) => { tm = setTimeout(() => resolve({ ok: false, reason: 'timeout' }), gms) })]) } catch (err) { gr = null } finally { if (tm) clearTimeout(tm) }
      if (!gr || gr.ok !== true) return fail('before-send-guard-' + (gr && typeof gr.reason === 'string' && gr.reason ? gr.reason.slice(0, 48) : 'rejected'))
      // 가드가 돌아온 직후(가드 await 동안 대표님 세션·정지 표지·요청이 바뀔 수 있다): 이 아래로는 기동 전까지 await 없음.
      const smG = stopMarker(p, pick.id); if (smG) return fail('before-send-' + smG)
      const g3 = G.ownerGate({ paths: o.ownerPaths, nowMs: nowFn(), excluded, pidNs: o.pidNs, startTicks: o.startTicks, pidExists: o.pidExists })
      if (!g3.ok || g3.fp !== gate.fp) return fail('owner-changed-before-send', { gate: g3.reason })
      const rawG = readReq(path.join(p.queue, pick.id + '.json'))
      if (rawG == null) return fail('before-send-request-unreadable')
      if (rawG !== pick.raw) return fail('before-send-request-changed')
      // 가드 await 동안 대표님 증거·워렌 승인이 철회·변경됐을 수 있다: 승인 사슬을 직접 다시 평가해 pin 과 같은 커밋·manifest·두 증거 해시인지 확인한다(await 없음).
      const cG = approvalChain({ ...o, repo: pinRec.repo }, nowFn()); if (cG.err) return fail('before-send-' + cG.err)
      if (cG.head !== pinRec.exec_commit || cG.manifest.manifest_sha !== pinRec.manifest_sha || cG.owner.sha !== pinRec.owner_evidence_sha || cG.warren.sha !== pinRec.warren_approval_sha) return fail('before-send-approval-not-pinned')
      cLast = cG
    }
    // 기동 직전 마지막 확인(이후 spawn 까지 다른 입출력 없음): 느린 무결성 검사 뒤에 시계를 새로 읽는다. 요청·대표님 증거·워렌 승인 중 가장 이른 마감이
    // (기동+실행 한도) 안에 들면 보수적으로 보내지 않는다(해석 불가 = NaN 도 거부). 날짜가 바뀌었으면 보류.
    const nowL = nowFn()
    if (st.last_tick_at && nowL < Date.parse(st.last_tick_at) - LIMITS.CLOCK_BACK_TOL_MS) return fail('before-send-clock-regressed')
    const deadline = Math.min(Date.parse(r3.expires_at), ownerEnd(cLast.owner.ev), Date.parse(cLast.warren.w.valid_until))
    if (!(nowL + (o.startTimeoutMs || LIMITS.START_TIMEOUT_MS) + (o.runTimeoutMs || LIMITS.RUN_TIMEOUT_MS) < deadline)) return fail('before-send-near-deadline')
    if (ymd(nowL) !== st.daily.date) return deferLaunch('before-send-date-changed')
    let startedAt = null; let startKind = null
    const lr = await A.launch({ claudeBin, argv: A.claudeArgv(spec, sid), repo, env: o.env || process.env, sessionId: sid, prompt, ack: header, toolsCount: 0, taskId: pick.id,
      startTimeoutMs: o.startTimeoutMs || LIMITS.START_TIMEOUT_MS, runTimeoutMs: o.runTimeoutMs || LIMITS.RUN_TIMEOUT_MS, captureResultChars: LIMITS.SUMMARY_MAX_CHARS + 1,
      onStart: (init, out) => { startedAt = out.observed_at; startKind = out.kind; log('started', { request: pick.id, exec_session: init.session_id, model: init.model, cli: init.claude_code_version, tools: init.tools_count, output_kind: out.kind }) } })
    if (!startedAt) return fail(lr.fail || 'start-unconfirmed', { trace: lr.trace.map((t) => t.t + (t.s ? '/' + t.s : '')).slice(0, 20) })
    if (lr.fail) return fail(lr.fail)
    if (startKind !== 'ack-exact' && startKind !== 'task-id') return fail('start-kind-invalid') // 착수 종류는 정확히 두 값만
    if (lr.exit_code !== 0) return fail('cli-close-nonzero', { cli_exit_code: Number.isInteger(lr.exit_code) ? lr.exit_code : null }) // 실제 CLI 종료 코드 0 이 아니면(신호 종료·미관측 포함) 결과·done 을 게시하지 않는다
    if (!lr.result || lr.result.subtype !== 'success' || lr.result.is_error || !lr.result.session_ok || lr.foreign) return fail('result-not-ok')
    const tr2 = trackedState(repo)
    bad = integrity(o, pinRec); if (bad) { fail('integrity-' + bad); return halt(bad) }
    if (!tr2 || tr2.hash !== tr0.hash) return fail('repo-changed-during-claude')
    const sb = checkSummary(lr.result.text, header, expected)
    if (sb) return fail(sb, { summary_sha: lr.result.text ? sha(lr.result.text).slice(0, 16) : null })
    // 완료 게시 직전: 방금 끝난 실행이 여전히 '지금 승인된 정확한 범위' 안인가(정지 표지·승인 사슬·요청 원문). 아니면 결과·done 을 게시하지 않는다(거짓 완료 방지).
    const smP = stopMarker(p, pick.id); if (smP) return fail('after-run-' + smP)
    const c4 = approvalChain({ ...o, repo: pinRec.repo }, nowFn()); if (c4.err) return fail('after-run-' + c4.err)
    if (c4.head !== pinRec.exec_commit || c4.manifest.manifest_sha !== pinRec.manifest_sha || c4.owner.sha !== pinRec.owner_evidence_sha || c4.warren.sha !== pinRec.warren_approval_sha) return fail('after-run-approval-not-pinned')
    if (readReq(path.join(p.queue, pick.id + '.json')) !== pick.raw) return fail('after-run-request-changed')
    const text = lr.result.text.trim()
    // 게시 순서: 결과(내구) → done(내구). 결과가 내구적으로 새로 만들어지지 않았으면(쓰기 실패·이미 존재) done 은 없다 — 종결 기록 없이 claim 만 남겨 다음 tick 이 보류로 복구한다.
    const unpub = (reason) => { bumpFail(p, st, log); log('fail', { request: pick.id, reason, terminal: 'no' }); return { status: 'failed', reason, request_id: pick.id, exec_session_id: sid } }
    const rs = createDurable(path.join(p.results, pick.id + '.json'), { request_id: pick.id, kind: r.kind, commit: r.commit, exec_session_id: sid, verdict: expected, evidence, summary: text, started_at: startedAt, at: B.utcNow(nowFn()) }, o.durFs)
    if (!rs.ok) return unpub('result-unwritable')
    if (!rs.created) return unpub('result-exists')
    // 착수(started: 이 작업의 모델 출력이 실제 세션에 묶임 — init 만으로는 아님)와 완료(completed)는 판정(PASS/FAIL)과 별개 증거로 남긴다
    const dn = createDurable(path.join(p.outcomes, pick.id + '.json'), { request_id: pick.id, outcome: 'done', verdict: expected, started: true, start_kind: startKind, completed: true, exec_session_id: sid, summary_sha: sha(text).slice(0, 16), at: B.utcNow(nowFn()) }, o.durFs)
    if (!dn.ok || !dn.created) return unpub('outcome-unwritable')
    st.consecutive_fails = 0; writeAtomic(p.state, st)
    log('done', { request: pick.id, verdict: expected, exec_session: sid, summary_sha: sha(text).slice(0, 16), summary_chars: text.length })
    if (staged) return { status: 'done', request_id: pick.id, verdict: expected, exec_session_id: sid, hold: 'verified-fail-hold' } // 보류는 발송 전에 이미 남겨졌다(해제는 대표님이 파일 삭제)
    return { status: 'done', request_id: pick.id, verdict: expected, exec_session_id: sid }
  } finally { A.releaseLock(p.lock, lk.me) }
}
// 중단된 claim 복구: 큐 스캔(상한 MAX_QUEUE_SCAN·큐 파일 유실)과 무관하게 claims/ 전체를 직접 본다. 읽기 오류·판정 불가는 fail-closed(ok:false).
// 순서: ① 보류 표지 기록 + 디렉터리 fsync + 재확인 ② 그 뒤에만 종결 outcome 게시. 보류 내구성을 확인하지 못하면 outcome 을 게시하지 않는다(claim 은 그대로 남아 다음 tick 이 다시 복구).
function recoverOrphans(p, st, nowMs, log, o) {
  let names
  try { names = fs.readdirSync(p.claims).filter((n) => n.endsWith('.json')).sort() } catch (e) { return e.code === 'ENOENT' ? { ok: true, orphans: 0 } : { ok: false, reason: 'claims-unreadable' } }
  let orphans = 0
  for (const n of names) {
    const id = n.slice(0, -5)
    if (!REQ_RE.test(id)) return { ok: false, reason: 'claims-unrecognized' }
    const has = probe(path.join(p.outcomes, n)); if (has === null) return { ok: false, reason: 'outcomes-unreadable' }
    if (has) continue
    orphans++
    const hd = setHoldDurable(p, { reason: 'interrupted-claim', request_id: id, at: B.utcNow(nowMs) }, o)
    if (!hd.ok) { log('fail-hold-unwritable', { request: id, stage: 'orphan-recovery' }); return { ok: false, reason: 'fail-hold-unwritable', request_id: id } }
    const h = readJson(p.failHold); const ours = !!h && h.reason === 'verified-fail' && h.request_id === id
    try {
      if (B.writeExclusive(path.join(p.outcomes, n), { request_id: id, outcome: 'failed', reason: 'interrupted-unconfirmed', ...(ours ? { verified_verdict: 'FAIL' } : {}), at: B.utcNow(nowMs) })) fsyncDir(p.outcomes)
    } catch (e) { return { ok: false, reason: 'outcome-unwritable', request_id: id } } // 보류는 이미 남았다 — 종결 기록만 미게시
    if (hd.created) { bumpFail(p, st, log); log('fail-hold-set', { request: id, reason: 'interrupted-claim' }) }
    log('fail', { request: id, reason: 'interrupted-unconfirmed' })
  }
  return { ok: true, orphans }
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
  return { status: 'ok', kill: fs.existsSync(p.kill), halt: fs.existsSync(p.halt), fail_hold: fs.existsSync(p.failHold), pinned: fs.existsSync(p.pin), pending: ls(p.queue).filter((n) => !fs.existsSync(path.join(p.outcomes, n))).length,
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

module.exports = { chainHold, isReserved, createDurable, fsyncDir, verifiedReuse, tick, pin, approve, revoke, status, selftest, stopMarker, integrity, approvalChain, validateRequest, checkSummary, verdictOf, runChecks, reqSha, specSha, paths, CATALOG, KINDS, LIMITS, ENABLE_ENV, APPROVE_ENV, REQ_FIELDS, DEFAULT_BASE, readPin, readJson, readReq, probe, REQ_RE }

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
