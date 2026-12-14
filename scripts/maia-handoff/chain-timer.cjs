#!/usr/bin/env node
// MC-CHAIN-TIMER — 타이머 진입점 "후보": 미래의 사전 승인된 정확히 2건짜리 MC 사슬(standing-batch)을 타이머가 이어서 진행하게 한다. 후보 파일이며 unit 설치·pin 등재·활성화는 하지 않는다.
// 한 번 호출(타이머 1회 발화) = 고정 경로의 로컬 신뢰 포인터를 읽고 → 유효하면 standing-batch.check(읽기 전용) → visible-handoff.step(지정 가시 세션 인계 한 걸음)을 각 최대 1회.
//   (MC-HANDOFF-0326) 기본 실행기는 더 이상 standing-batch.runApprovedBatch(headless Claude 기동)가 아니다. 이 진입점에서 Claude 프로세스를 띄우는 길은 없다.
//   - 포인터는 고정 경로 2개뿐: <base>/chain-pointer.json (계획 해시·유효기간) + <base>/chain-pointer.sha256 (포인터 원문의 정확한 sha256, 따로 고정).
//     둘 다 대표님이 직접 둔다. 이 도구는 포인터·승인·요청·계획을 만들지 않는다(자동 승인 생성 없음). 명령줄·환경변수로 경로·해시를 바꾸는 길 없음.
//   - 포인터가 없으면 아무것도 부르지 않는다(idle). 포인터가 있으나 무효·만료·불완전·신뢰 불가면 아무것도 부르지 않는다(held). 평소 tick 으로 떨어지는 폴백 없음.
//   - 이 파일은 live-runner.tick 을 직접 부르지 않는다. 선택·선점은 visible-handoff.step 이 tick.lock 안에서 하고, 계획 작업은 reserved/ 로 예약돼 일반 tick 이 가로채지 못한다.
//   - 배타 잠금(<base>/chain-timer.lock, pid·boot 검증): 동시에 두 번 돌면 뒤의 것은 호출 0 으로 held.
//   - 재생 방지: 끝난(completed·already-complete·stopped) 포인터는 <base>/chain-runs/<포인터 sha>.json 으로 표시하고, 같은 포인터로는 다시 아무것도 부르지 않는다.
//     held(대표님 활동·진행 중·마감 등)는 표시하지 않는다 → 다음 발화가 standing-batch 의 재개 규칙(closed 재검증·fresh 만 정확 선택)으로 이어 간다.
//   - 대표님 활동 우선·정지 표지(KILL/HALT/FAIL-HOLD)·독점 claim·정확한 커밋/manifest·하루 상한 없음(대표님 증거 스키마) 동작은 standing-batch/live-runner 그대로다. 이 파일은 횟수 상한을 더하지 않는다.
// 하지 않는 것: systemd·서비스 설치/전환, 셸 도구, 배포, GitHub, 타 프로젝트, 승인/요청/계획/포인터 생성, 재시도 루프·폴링.
// 신뢰의 한계(정직하게): 포인터와 그 해시 고정 파일은 같은 로컬 사용자 쓰기 권한에 기댄다(서명 없음). 그래서 소유자 일치·그룹/기타 쓰기 금지·심볼릭 링크 거부·크기 상한을 요구하고,
//   포인터는 권한이 아니라 "어느 계획을 이어 갈지" 가리킬 뿐이다 — 실제 권한은 standing-batch 의 계획 해시·pin·워렌/대표님 승인 사슬이 매 단계 다시 확인한다.
'use strict'
const fs = require('fs')
const path = require('path')
const G = require('./live-guard.cjs')
const L = require('./live-runner.cjs')
const A = require('./autopilot.cjs')
const B = require('./handoff-bus.cjs')
const S = require('./standing-batch.cjs')
const H = require('./visible-handoff.cjs')

const ENABLE_ENV = 'MAIA_CHAIN_TIMER_ENABLE'
const POINTER_SCHEMA = 'maia.chain-pointer.v1'
const POINTER_FIELDS = ['created_at', 'expires_at', 'plan_sha', 'project', 'schema']
const HOUR = 3600 * 1000
const LIMITS = Object.freeze({ MAX_POINTER_BYTES: 1024, MAX_PIN_BYTES: 80, MAX_POINTER_TTL_MS: 24 * HOUR, FUTURE_TOL_MS: 5 * 60 * 1000 })
const HEX64 = /^[0-9a-f]{64}$/
const TERMINAL = Object.freeze(['completed', 'already-complete', 'stopped'])

const files = (base) => ({ base, pointer: path.join(base, 'chain-pointer.json'), pointerPin: path.join(base, 'chain-pointer.sha256'), lock: path.join(base, 'chain-timer.lock'), runs: path.join(base, 'chain-runs') })
const ts = (s) => (typeof s === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(s) && Number.isFinite(Date.parse(s)) ? Date.parse(s) : null)
const uid = () => (typeof process.getuid === 'function' ? process.getuid() : -1)
const trustedStat = (s) => s.uid === uid() && (s.mode & 0o022) === 0

// 신뢰 파일 읽기: 정규 파일·심볼릭 링크 아님(O_NOFOLLOW)·같은 소유자·그룹/기타 쓰기 금지·크기 상한. { missing } / { raw } / { err }
function readTrusted(file, max) {
  let fd = null
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW)
    const s = fs.fstatSync(fd)
    if (!s.isFile() || s.size > max || !trustedStat(s)) return { err: true }
    return { raw: fs.readFileSync(fd, 'utf8') }
  } catch (e) { return e.code === 'ENOENT' ? { missing: true } : { err: true } } finally { if (fd != null) try { fs.closeSync(fd) } catch (e) {} }
}
// 존재만 본다(쓰기 없음): 두 포인터 파일이 모두 없으면 사슬 모드가 아니다. true / false / null(판정 불가)
function pointerPresent(f) {
  const a = L.probe(f.pointer); const b = L.probe(f.pointerPin)
  if (a === null || b === null) return null
  return a || b
}

// 포인터 검증(읽기 전용): 기준 폴더 신뢰 → 두 파일 신뢰 → 고정 해시 일치 → 엄격 필드 → 시간(미래 생성·TTL·만료)
function readPointer(f, nowMs) {
  let d; try { d = fs.lstatSync(f.base) } catch (e) { return e.code === 'ENOENT' ? { none: true } : { err: 'pointer-dir-unreadable' } }
  if (!d.isDirectory() || d.isSymbolicLink() || !trustedStat(d)) return { err: 'pointer-dir-untrusted' }
  const pt = readTrusted(f.pointer, LIMITS.MAX_POINTER_BYTES); const pn = readTrusted(f.pointerPin, LIMITS.MAX_PIN_BYTES)
  if (pt.missing && pn.missing) return { none: true }
  if (pt.missing || pn.missing) return { err: 'pointer-incomplete' }
  if (pt.err || pn.err) return { err: 'pointer-untrusted' }
  const pin = pn.raw.endsWith('\n') ? pn.raw.slice(0, -1) : pn.raw
  if (!HEX64.test(pin)) return { err: 'pointer-pin-invalid' }
  if (G.sha(pt.raw) !== pin) return { err: 'pointer-pin-mismatch' }
  let j = null; try { j = JSON.parse(pt.raw) } catch (e) {}
  if (!j || typeof j !== 'object' || Array.isArray(j) || Object.keys(j).sort().join() !== POINTER_FIELDS.join()) return { err: 'pointer-invalid' }
  if (j.schema !== POINTER_SCHEMA || j.project !== 'MC' || typeof j.plan_sha !== 'string' || !HEX64.test(j.plan_sha)) return { err: 'pointer-invalid' }
  const c = ts(j.created_at); const x = ts(j.expires_at)
  if (c == null || x == null || x <= c || x - c > LIMITS.MAX_POINTER_TTL_MS || c > nowMs + LIMITS.FUTURE_TOL_MS) return { err: 'pointer-time' }
  if (!(nowMs < x)) return { err: 'pointer-expired' }
  return { pointer: j, sha: pin }
}

// ---- 진입점: 타이머 1회 발화 ----
// o: { enabled:true(필수), base?(시험 전용), now?, deps?:{check,run}(시험 전용), batchOptions?(시험 전용, standing-batch 로 전달) }
// 반환: { status: idle|held|completed|already-complete|stopped|disabled, reason, calls:{check,run}, mode:'chain', ... }
async function fire(o) {
  o = o || {}
  const nowFn = o.now || Date.now
  const f = files(o.base || L.DEFAULT_BASE)
  const deps = o.deps || {}
  const doCheck = typeof deps.check === 'function' ? deps.check : S.check
  const doRun = typeof deps.run === 'function' ? deps.run : H.step
  const calls = { check: 0, run: 0 }
  const out = (status, reason, extra) => ({ status, reason, calls: { ...calls }, mode: 'chain', ...(extra || {}) })
  if (o.enabled !== true) return out('disabled', 'not-enabled') // 기본값 = 정지
  // 포인터가 하나도 없으면 잠금 파일조차 만들지 않고 끝(사슬 모드 아님 = 할 일 없음). 판정 불가는 정지.
  const pres = pointerPresent(f)
  if (pres === null) return out('held', 'pointer-unprobeable')
  if (!pres) return out('idle', 'no-chain-pointer')
  let lk; try { lk = A.acquireLock(f.lock) } catch (e) { return out('held', 'lock-error') }
  if (!lk.ok) return out('held', 'concurrent-chain-timer')
  try {
    const now = nowFn(); if (!Number.isFinite(now)) return out('held', 'clock-invalid')
    const pr = readPointer(f, now)
    if (pr.none) return out('idle', 'no-chain-pointer')
    if (pr.err) return out('held', pr.err)
    const marker = path.join(f.runs, pr.sha + '.json')
    const used = L.probe(marker)
    if (used === null) return out('held', 'replay-state-unprobeable')
    if (used) return out('idle', 'pointer-consumed', { pointer_sha: pr.sha }) // 재생: 같은 포인터로는 다시 부르지 않는다
    const sm = L.stopMarker(L.paths(f.base), null); if (sm) return out('held', sm) // 정지 표지가 있으면 check 조차 부르지 않는다
    const plan = pr.pointer.plan_sha
    const bo = isPlain(o.batchOptions) ? o.batchOptions : {}
    let ck; try { calls.check++; ck = await doCheck({ ...bo, expectedPlanSha: plan }) } catch (e) { ck = null }
    if (!ck || ck.status !== 'ok') return out('held', 'check-' + String((ck && ck.reason) || 'failed').slice(0, 48))
    if (ck.plan_sha !== plan) return out('held', 'check-plan-mismatch')
    const vu = ts(ck.valid_until); if (vu == null || ts(pr.pointer.expires_at) > vu) return out('held', 'pointer-outlives-plan')
    // 실행 직전: 포인터가 그 사이 바뀌지 않았고 여전히 유효한가(같은 고정 해시)
    const pr2 = readPointer(f, nowFn())
    if (!pr2.pointer || pr2.sha !== pr.sha) return out('held', 'pointer-changed')
    if (L.stopMarker(L.paths(f.base), null)) return out('held', 'stop-marker-before-run')
    const jobs = Array.isArray(ck.jobs) ? ck.jobs.map((j) => ({ seq: j && j.seq, request_id: j && j.request_id })) : []
    // 계획 해시·enabled·기준 폴더·계획 내용(check 가 확인한 것)은 덮어쓸 수 없다
    let r; try { calls.run++; r = await doRun({ ...bo, enabled: true, expectedPlanSha: plan, base: f.base, plan: { plan_sha: plan, policy: ck.policy, jobs } }) } catch (e) { r = { status: 'stopped', reason: 'run-error' } }
    if (!r || typeof r.status !== 'string') r = { status: 'stopped', reason: 'run-result-invalid' }
    const res = { batch_status: r.status, batch_reason: r.reason, dispatched: Number.isInteger(r.dispatched) ? r.dispatched : null, pointer_sha: pr.sha, ...(typeof r.request_id === 'string' ? { request_id: r.request_id } : {}), ...(Number.isInteger(r.stage) ? { stage: r.stage } : {}) }
    if (TERMINAL.includes(r.status)) {
      let rec = false
      try { rec = B.writeExclusive(marker, { pointer_sha: pr.sha, plan_sha: plan, batch_status: r.status, batch_reason: String(r.reason || '').slice(0, 96), at: B.utcNow(nowFn()) }) } catch (e) { rec = false }
      return out(r.status, String(r.reason || ''), { ...res, consumed: rec })
    }
    return out('held', 'batch-' + r.status + (r.reason ? ':' + String(r.reason).slice(0, 96) : ''), res) // held 등 = 다음 발화가 이어 간다
  } finally { A.releaseLock(f.lock, lk.me) }
}
const isPlain = (x) => !!x && typeof x === 'object' && !Array.isArray(x)

module.exports = { fire, readPointer, readTrusted, pointerPresent, files, ENABLE_ENV, POINTER_SCHEMA, POINTER_FIELDS, LIMITS, TERMINAL }

// ---- CLI ----  fire: MAIA_CHAIN_TIMER_ENABLE=1 일 때만. 인자 없음(경로·해시를 명령줄로 받지 않는다).
// 종료 코드: 0 idle·held·completed·already-complete / 2 꺼짐·사용법 / 4 stopped
if (require.main === module) {
  (async () => {
    let res
    try {
      if (process.argv.length !== 3 || process.argv[2] !== 'fire') res = { status: 'usage', reason: 'command' }
      else if (process.env[ENABLE_ENV] !== '1') res = { status: 'disabled', reason: ENABLE_ENV + '!=1' }
      else res = await fire({ enabled: true })
    } catch (e) { res = { status: 'stopped', reason: 'error-' + String(e.message).slice(0, 40) } }
    console.log(JSON.stringify(res))
    process.exitCode = ['idle', 'held', 'completed', 'already-complete'].includes(res.status) ? 0 : ['disabled', 'usage'].includes(res.status) ? 2 : 4
  })()
}
