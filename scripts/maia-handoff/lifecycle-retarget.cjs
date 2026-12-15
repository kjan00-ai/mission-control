#!/usr/bin/env node
'use strict'
// MC-ROTATION-2057 — /clear·재시작 뒤 "현재 세션 ≠ 발송 대상(handoff-target.json)" 을 판정하고, 같은 기존 MC 경로임을 독립 검증한 새 세션으로
//   대상 파일 1개만 가역적으로 다시 지정하는 후보. 발송·승인·서명·L2·대표님 우선 관문은 그대로이고 이 파일은 아무것도 발송하지 않는다.
//
// 세션 독립 검증(verifySession) — 이름 일치만으로 신뢰하지 않는다. 기준점은 세션 이름이 아니라 "이미 떠 있는 mc-queue 채널 서버 프로세스" 다:
//   ① 채널 서버 = 명령줄에 기대 mcp-config 의 mc-queue 스크립트가 있고, environ 의 MC_QUEUE_BASE 가 이 큐 폴더인 프로세스가 정확히 하나
//   ② 그 부모 P 의 명령줄에 `--mcp-config <기대 파일>` 과 `server:mc-queue` 채널 플래그가 있다(같은 기동 구성)
//   ③ P 의 세션 등록 = channel-delivery.readRegistry(심링크 거부·같은 uid·interactive·procStart 일치) 이고 이름·cwd 가 경로 고정값과 같다
//   ④ /proc/P/cwd 실제 경로 = 경로 cwd (등록 파일과 독립)
//   ⑤ 살아있는 같은 이름 세션이 정확히 하나(channel-delivery.liveNamed — 조정기 자신의 발송 전 판정과 같은 함수) 이고 그것이 P
//   ⑥ 채널 실제 연결 근거: 그 세션 트랜스크립트에 mc-queue 가 실린 mcp_instructions_delta 기록 + 채널 로그의 마지막 initialized pid = ①.
//      둘 중 하나라도 없으면 연결은 unknown(확인 불가) 이고 재지정하지 않는다.
// 재지정(apply, MAIA_LIFECYCLE_RETARGET=1 + --confirm): 진행 중 계획·tick 잠금·정지 표지가 있으면 하지 않는다. 원본 바이트 백업·명세 먼저 → 직전 재검증·원본 지문 재확인
//   → handoff-target.json 원자 교체(권한 보존, 키 3개 그대로). 예전 세션의 승인·연결·발송 기록은 읽기(개수)만 하고 복사·재서명·재발행하지 않는다.
//   예전 세션에 묶인 승인·연결은 기존 조정기가 범위 불일치(visible-approval-scope / link-session-mismatch)로 스스로 멈춘다 — 새 세션 범위로 새로 서명된 승인만 실행된다.
// 되돌리기(revert): 대상이 재지정 직후 그대로면 원본 바이트 복원, 아니면 drift 로 멈춤.
const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const H = require('./visible-handoff.cjs')
const C = require('./channel-delivery.cjs') // 읽기 함수만 사용(readRegistry·liveNamed·activePlan). serve·visibleTick 은 부르지 않는다.
const L = require('./live-runner.cjs')

const WRITE_ENV = 'MAIA_LIFECYCLE_RETARGET'
const MANIFEST_SCHEMA = 'maia.lifecycle.retarget.v1'
const ROUTE = 'MC_DESKTOP'
const CWD = H.ROUTES[ROUTE].cwd
const isObj = (x) => !!x && typeof x === 'object' && !Array.isArray(x)
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex')
const uid = () => (typeof process.getuid === 'function' ? process.getuid() : null)

function cmdline(procDir, pid) { try { return fs.readFileSync(path.join(procDir, String(pid), 'cmdline'), 'utf8').split('\0').filter((x) => x !== '') } catch (e) { return null } }
function environ(procDir, pid) { try { const o = {}; for (const kv of fs.readFileSync(path.join(procDir, String(pid), 'environ'), 'utf8').split('\0')) { const i = kv.indexOf('='); if (i > 0) o[kv.slice(0, i)] = kv.slice(i + 1) } return o } catch (e) { return null } }
function ppidOf(procDir, pid) { try { const s = fs.readFileSync(path.join(procDir, String(pid), 'stat'), 'utf8'); const n = parseInt(s.slice(s.lastIndexOf(')') + 2).split(' ')[1], 10); return Number.isInteger(n) && n > 0 ? n : null } catch (e) { return null } }
function cwdOf(procDir, pid) { try { return fs.readlinkSync(path.join(procDir, String(pid), 'cwd')) } catch (e) { return null } }
const flagVals = (argv, flag) => argv.flatMap((a, i) => (a === flag && i + 1 < argv.length ? [argv[i + 1]] : a.startsWith(flag + '=') ? [a.slice(flag.length + 1)] : []))
function readOwnJson(f, max) {
  try { const st = fs.lstatSync(f); if (!st.isFile() || st.size > (max || 65536) || (uid() !== null && st.uid !== uid())) return null; const j = JSON.parse(fs.readFileSync(f, 'utf8')); return isObj(j) ? j : null } catch (e) { return null }
}
// 채널 로그의 마지막 initialized 줄(상태 변화만 기록 — 서버가 뜰 때 1회)
function lastInitialized(base) {
  const f = path.join(base, 'mc-queue-channel.log')
  try { const st = fs.statSync(f); const n = Math.min(st.size, 1 << 20); const fd = fs.openSync(f, 'r'); const b = Buffer.alloc(n); try { fs.readSync(fd, b, 0, n, st.size - n) } finally { fs.closeSync(fd) }
    const ls = b.toString('utf8').split('\n').filter(Boolean); for (let i = ls.length - 1; i >= 0; i--) { let j = null; try { j = JSON.parse(ls[i]) } catch (e) {} if (j && j.ev === 'initialized') return { pid: j.pid, at: j.at, enabled: j.enabled === true } }
  } catch (e) {}
  return null
}
// 트랜스크립트: mc-queue 지시문 적재 기록 + 마지막 대화 기록 cwd
function txEvidence(txDir, sid) {
  const f = path.join(txDir, sid + '.jsonl'); let raw
  try { const st = fs.lstatSync(f); if (!st.isFile() || (uid() !== null && st.uid !== uid())) return { err: 'transcript-untrusted' }; raw = fs.readFileSync(f, 'utf8') } catch (e) { return { err: 'transcript-missing' } }
  let loaded = false; let lastCwd = null
  for (const l of raw.split('\n')) {
    if (!l) continue; let e; try { e = JSON.parse(l) } catch (x) { continue }
    if (!isObj(e) || e.sessionId !== sid || e.isSidechain === true) continue
    if (e.type === 'attachment' && isObj(e.attachment) && e.attachment.type === 'mcp_instructions_delta' && Array.isArray(e.attachment.addedNames) && e.attachment.addedNames.includes('mc-queue')) loaded = true
    if ((e.type === 'user' || e.type === 'assistant') && typeof e.cwd === 'string') lastCwd = e.cwd
  }
  return { loaded, lastCwd }
}

// o: { base, mcpConfig(기대 --mcp-config 절대 경로), procDir='/proc', regDir, txDir }
// 반환: { state:'verified', session_id, pid, server_pid, evidence[] } | { state:'unknown'|'refused', reason }
function verifySession(o) {
  const procDir = o.procDir || '/proc'
  for (const k of ['base', 'mcpConfig', 'regDir', 'txDir']) if (typeof o[k] !== 'string' || !path.isAbsolute(o[k])) return { state: 'refused', reason: 'arg-' + k }
  const cfg = readOwnJson(o.mcpConfig, 1 << 20); const entry = cfg && isObj(cfg.mcpServers) ? cfg.mcpServers['mc-queue'] : null
  if (!isObj(entry) || !Array.isArray(entry.args)) return { state: 'refused', reason: 'mcp-config-entry' }
  const script = entry.args.find((a) => typeof a === 'string' && /channel-delivery\.cjs$/.test(a)); if (!script) return { state: 'refused', reason: 'mcp-config-script' }
  if (!isObj(entry.env) || entry.env.MC_QUEUE_BASE !== o.base) return { state: 'refused', reason: 'mcp-config-base-mismatch' }
  // ① 채널 서버
  let pids = []; try { pids = fs.readdirSync(procDir).filter((n) => /^\d+$/.test(n)).map(Number) } catch (e) { return { state: 'unknown', reason: 'proc-unreadable' } }
  const servers = pids.filter((p) => { const c = cmdline(procDir, p); if (!c || !c.includes(script)) return false; const en = environ(procDir, p); return !!en && en.MC_QUEUE_BASE === o.base })
  if (servers.length !== 1) return { state: servers.length ? 'refused' : 'unknown', reason: servers.length ? 'channel-server-duplicate' : 'channel-server-not-found' }
  const S = servers[0]; const P = ppidOf(procDir, S); if (!P) return { state: 'unknown', reason: 'channel-server-parent' }
  // ② 같은 기동 구성
  const argv = cmdline(procDir, P); if (!argv) return { state: 'unknown', reason: 'session-cmdline' }
  if (!flagVals(argv, '--mcp-config').includes(o.mcpConfig)) return { state: 'refused', reason: 'session-mcp-config-mismatch' }
  if (!flagVals(argv, '--dangerously-load-development-channels').concat(flagVals(argv, '--channels')).includes('server:mc-queue')) return { state: 'refused', reason: 'session-channel-flag' }
  // ③ 등록(심링크·uid·procStart)
  const r = C.readRegistry(o.regDir, procDir, P); if (r.err) return { state: 'refused', reason: 'session-' + r.err }
  if (r.name !== ROUTE || r.cwd !== CWD) return { state: 'refused', reason: 'session-route-mismatch' }
  // ④ 실제 cwd
  if (cwdOf(procDir, P) !== CWD) return { state: 'refused', reason: 'session-proc-cwd' }
  // ⑤ 같은 이름 살아있는 세션이 정확히 하나
  const live = C.liveNamed(o.regDir, procDir, ROUTE)
  if (!live || live.length !== 1 || live[0].session_id !== r.session_id) return { state: 'refused', reason: 'session-ambiguous' }
  if (!/^[0-9a-f-]{36}$/.test(r.session_id)) return { state: 'refused', reason: 'session-id-format' }
  // ⑥ 채널 연결 근거
  const tx = txEvidence(o.txDir, r.session_id)
  if (tx.err) return { state: 'unknown', reason: tx.err, session_id: r.session_id }
  if (tx.lastCwd !== null && tx.lastCwd !== CWD) return { state: 'refused', reason: 'transcript-cwd' }
  const ini = lastInitialized(o.base)
  if (!tx.loaded) return { state: 'unknown', reason: 'channel-link-unverified:no-mcp-delta', session_id: r.session_id }
  if (!ini || ini.pid !== S || !ini.enabled) return { state: 'unknown', reason: 'channel-link-unverified:server-log', session_id: r.session_id }
  return { state: 'verified', session_id: r.session_id, pid: P, server_pid: S, evidence: ['server-env-base', 'parent-mcp-config', 'registry-procstart', 'proc-cwd', 'single-live', 'transcript-mcp-delta', 'server-log-initialized'] }
}

// 예전 범위 산출물(읽기 전용 개수 — 복사·재서명 대상 아님)
function oldScopeCounts(approvalDir, sid) {
  const out = { approvals: 0, links: 0 }; if (!approvalDir) return out
  for (const [dir, k] of [[approvalDir, 'approvals'], [path.join(approvalDir, 'links'), 'links']]) {
    let ns = []; try { ns = fs.readdirSync(dir).filter((n) => n.endsWith('.json')) } catch (e) { continue }
    for (const n of ns) { const j = readOwnJson(path.join(dir, n), 8192); if (j && j.session_id === sid) out[k]++ }
  }
  return out
}
// o: verifySession 인자 + { approvalDir? }
function plan(o, verify) {
  const v = (verify || verifySession)(o)
  const p = H.hpaths(o.base); const t = H.readTarget(p)
  const res = { verify: v, target: t.err ? { err: t.err } : t.target }
  if (t.err) return { ...res, status: 'target-' + t.err }
  if (v.state !== 'verified') return { ...res, status: v.state === 'unknown' ? 'unknown' : 'refused', reason: v.reason }
  if (t.target.session_id === v.session_id) return { ...res, status: 'current' }
  const ap = C.activePlan(o.base); if (ap.reason) return { ...res, status: 'refused', reason: ap.reason }
  if (ap.plan) return { ...res, status: 'refused', reason: 'plan-in-flight' }
  const sm = L.stopMarker(p, null); if (sm) return { ...res, status: 'refused', reason: 'stop-marker:' + sm }
  const lk = L.probe(p.lock); if (lk === null || lk) return { ...res, status: 'refused', reason: 'coordinator-busy' }
  const next = { schema: H.TARGET_SCHEMA, route: ROUTE, session_id: v.session_id }
  return { ...res, status: 'mismatch', from: t.target.session_id, to: v.session_id, next, old_scope: oldScopeCounts(o.approvalDir, t.target.session_id) }
}
const mpath = (stateDir) => path.join(stateDir, 'retarget-manifest.json')
function atomicReplace(f, buf, mode) {
  const tmp = path.join(path.dirname(f), `.${path.basename(f)}.maia-${process.pid}-${crypto.randomBytes(3).toString('hex')}.tmp`)
  const fd = fs.openSync(tmp, 'wx', mode); try { fs.writeSync(fd, buf); fs.fsyncSync(fd) } finally { fs.closeSync(fd) }
  try { fs.chmodSync(tmp, mode); fs.renameSync(tmp, f) } catch (e) { try { fs.unlinkSync(tmp) } catch (x) {} throw e }
}
// o: plan 인자 + { stateDir }
function apply(o, env, confirm, nowMs, verify) {
  if (env[WRITE_ENV] !== '1' || confirm !== true) return { ok: false, reason: 'write-not-authorized' }
  if (typeof o.stateDir !== 'string' || !path.isAbsolute(o.stateDir)) return { ok: false, reason: 'arg-stateDir' }
  if (fs.existsSync(mpath(o.stateDir))) return { ok: false, reason: 'manifest-exists' }
  const pl = plan(o, verify); if (pl.status !== 'mismatch') return { ok: false, reason: pl.status === 'current' ? 'already-current' : pl.reason || pl.status, plan: pl.status }
  const f = H.hpaths(o.base).target; const pre = fs.readFileSync(f); const mode = fs.statSync(f).mode & 0o777
  const post = Buffer.from(JSON.stringify(pl.next, null, 2) + '\n')
  fs.mkdirSync(o.stateDir, { recursive: true, mode: 0o700 })
  const backup = path.join(o.stateDir, `handoff-target.pre.${sha(pre).slice(0, 16)}.json`)
  for (const [file, buf] of [[backup, pre], [mpath(o.stateDir), Buffer.from(JSON.stringify({ schema: MANIFEST_SCHEMA, target: f, from: pl.from, to: pl.to, pre_sha: sha(pre), post_sha: sha(post), mode, backup, evidence: pl.verify.evidence, applied_at: new Date(nowMs || Date.now()).toISOString() }, null, 1) + '\n')]]) {
    const fd = fs.openSync(file, 'wx', 0o600); try { fs.writeSync(fd, buf); fs.fsyncSync(fd) } finally { fs.closeSync(fd) }
  }
  if (typeof o.onPlanned === 'function') o.onPlanned() // 시험 전용(경합 재현)
  // 직전 재검증: 같은 세션·대상 원본 지문 그대로
  const again = plan(o, verify); let cur = null; try { cur = fs.readFileSync(f) } catch (e) {}
  if (again.status !== 'mismatch' || again.to !== pl.to || !cur || sha(cur) !== sha(pre)) { fs.unlinkSync(mpath(o.stateDir)); return { ok: false, reason: 'changed-before-write' } }
  atomicReplace(f, post, mode)
  const v = H.readTarget(H.hpaths(o.base)); if (v.err || v.target.session_id !== pl.to) return { ok: false, reason: 'write-verify-failed' }
  return { ok: true, from: pl.from, to: pl.to, old_scope: pl.old_scope }
}
function revert(o, env, confirm, nowMs) {
  if (env[WRITE_ENV] !== '1' || confirm !== true) return { ok: false, reason: 'write-not-authorized' }
  const m = readOwnJson(mpath(o.stateDir)); if (!m || m.schema !== MANIFEST_SCHEMA) return { ok: false, reason: 'manifest-missing' }
  let cur = null; try { cur = fs.readFileSync(m.target) } catch (e) { return { ok: false, reason: 'drift:target-missing' } }
  if (sha(cur) !== m.post_sha) return { ok: false, reason: 'drift:target-changed' }
  let pre; try { pre = fs.readFileSync(m.backup) } catch (e) { return { ok: false, reason: 'backup-unreadable' } }
  if (sha(pre) !== m.pre_sha) return { ok: false, reason: 'backup-tampered' }
  atomicReplace(m.target, pre, m.mode)
  if (sha(fs.readFileSync(m.target)) !== m.pre_sha) return { ok: false, reason: 'restore-verify-failed' }
  fs.renameSync(mpath(o.stateDir), path.join(o.stateDir, `retarget-manifest.reverted.${nowMs || Date.now()}.json`))
  return { ok: true, restored: m.from }
}

module.exports = { WRITE_ENV, MANIFEST_SCHEMA, verifySession, plan, apply, revert, txEvidence, lastInitialized }

if (require.main === module) {
  const a = process.argv.slice(2); const cmd = a[0]
  const opt = (k) => { const i = a.indexOf(k); return i > 0 ? a[i + 1] : undefined }
  const home = require('os').homedir()
  const o = { base: opt('--base'), mcpConfig: opt('--mcp-config'), approvalDir: opt('--approval-dir'), procDir: opt('--proc-dir') || '/proc', regDir: opt('--reg-dir') || path.join(home, '.claude', 'sessions'), txDir: opt('--tx-dir') || path.join(home, '.claude', 'projects', '-home-bestconsulting-mission-control'), stateDir: opt('--state-dir') }
  const out = (x, code) => { process.stdout.write(JSON.stringify(x, null, 1) + '\n'); process.exitCode = code }
  if (cmd === 'plan') { const r = plan(o); out(r, r.status === 'current' ? 0 : r.status === 'mismatch' ? 5 : 3) }
  else if (cmd === 'apply') { const r = apply(o, process.env, a.includes('--confirm')); out(r, r.ok ? 0 : 3) }
  else if (cmd === 'revert') { const r = revert(o, process.env, a.includes('--confirm')); out(r, r.ok ? 0 : 3) }
  else out({ status: 'usage', usage: 'plan|apply|revert --base B --mcp-config F [--approval-dir A] [--state-dir S]' }, 2)
}
