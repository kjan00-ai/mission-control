#!/usr/bin/env node
'use strict'
// MC-LIFECYCLE-WIRE-2035 — 기존 MC_DESKTOP 세션에 수명주기 어댑터를 가역적으로 장착하는 패키지(후보).
// 발송·승인·L2·대표님 우선 관문에는 손대지 않는다. 이 파일은 어떤 작업도 배정·발송하지 않는다.
//
// discover (읽기 전용): 세션 등록 → 살아있는 MC_DESKTOP 의 실제 시작 인자(/proc/<pid>/cmdline) → --mcp-config 파일의 mc-queue 항목·env
//   → 채널 서버 자식 프로세스·handoff-target 세션 → mc-queue 구성 판정(configured | unconfigured + 사유). 설치 명세의 입력값.
// plan    (읽기 전용): 대상 설정 파일(기본 = 프로젝트 .claude/settings.local.json)에 더할 훅 묶음과 결과 지문을 계산만 한다.
// install (쓰기, MAIA_LIFECYCLE_INSTALL=1 + --confirm 일 때만): 원본 바이트 백업·명세(manifest) 먼저 fsync → 대상 파일 원자 교체(권한 보존).
//   기존 키·기존 훅은 그대로 두고 각 사건 배열 끝에 우리 묶음 1개만 덧붙인다. 우리 묶음 = 명령에 MAIA_LIFECYCLE_INSTALL_ID=<id> 가 든 것.
// revert  (쓰기, 같은 관문): 설치 뒤 대상이 안 바뀌었으면 원본 바이트 그대로 복원(없던 파일이면 삭제) + 지문 대조.
//   바뀌었으면 우리 묶음만 정확히 빼고 나머지(그 사이 추가된 키·훅 포함)를 보존. 우리 묶음이 없거나 모양이 다르면 손대지 않고 drift 로 멈춘다.
//   이벤트 기록 폴더는 증거라 지우지 않는다.
// health  (읽기 전용, 감지기 밖에서 부른다): 설치 명세·설정 잔존·어댑터 지문·살아있는 세션·트랜스크립트 최신 입력 대비 이벤트 최신성.
//   exit 0 = ok, 3 = 비정상(사유 코드), 4 = 대상 세션 꺼짐, 2 = 사용법.
const fs = require('fs')
const os = require('os')
const path = require('path')
const crypto = require('crypto')
const AD = require('./lifecycle-adapter.cjs')
const RT = require('./lifecycle-retarget.cjs') // MC-ROTATION-2057: 채널 연결 근거·대상 판정 공용

const MANIFEST_SCHEMA = 'maia.lifecycle.install.v1'
const WRITE_ENV = 'MAIA_LIFECYCLE_INSTALL'
const EVENTS = Object.freeze(['UserPromptSubmit', 'PostToolUse', 'Notification', 'Stop', 'StopFailure', 'SessionStart', 'SubagentStop'])
const DEFAULTS = Object.freeze({ name: 'MC_DESKTOP', cwd: '/home/bestconsulting/mission-control', server: 'mc-queue' })
const TOL_MS = 120000
const isObj = (x) => !!x && typeof x === 'object' && !Array.isArray(x)
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex')
const q = (s) => "'" + String(s).replace(/'/g, "'\\''") + "'"
const home = () => os.homedir()

// ---------------- discover(읽기 전용) ----------------
function readJsonFile(f, max) {
  try { const st = fs.lstatSync(f); if (!st.isFile() || st.size > (max || 1 << 20)) return { err: 'untrusted' }; const j = JSON.parse(fs.readFileSync(f, 'utf8')); return isObj(j) ? { rec: j } : { err: 'invalid' } } catch (e) { return { err: e.code === 'ENOENT' ? 'missing' : e instanceof SyntaxError ? 'invalid-json' : 'unreadable' } }
}
function liveSessions(o) {
  const reg = o.regDir || path.join(home(), '.claude', 'sessions'); const P = o.ports || AD.procPorts(o.procDir)
  let names = []; try { names = fs.readdirSync(reg).filter((n) => /^\d+\.json$/.test(n)) } catch (e) { return { err: 'registry-missing' } }
  const out = []
  for (const n of names) {
    try { const st = fs.lstatSync(path.join(reg, n)); if (typeof process.getuid === 'function' && st.uid !== process.getuid()) continue } catch (e) { continue } // 남의 등록 파일 불신
    const r = readJsonFile(path.join(reg, n), 65536); const j = r.rec; if (!j) continue
    if (j.name !== (o.name || DEFAULTS.name) || j.kind !== 'interactive' || j.cwd !== (o.cwd || DEFAULTS.cwd) || j.pid !== parseInt(n, 10)) continue
    const ps = P.procStart(j.pid); if (!ps || String(j.procStart) !== ps) continue
    out.push({ pid: j.pid, session_id: j.sessionId, status: j.status || null })
  }
  return { sessions: out }
}
function cmdlineOf(procDir, pid) { try { return fs.readFileSync(path.join(procDir || '/proc', String(pid), 'cmdline'), 'utf8').split('\0').filter((x) => x !== '') } catch (e) { return null } }
function flagVals(argv, flag) { const out = []; argv.forEach((a, i) => { if (a === flag && i + 1 < argv.length) out.push(argv[i + 1]); else if (a.startsWith(flag + '=')) out.push(a.slice(flag.length + 1)) }); return out }
function childrenOf(procDir, ppid) {
  const pd = procDir || '/proc'; const out = []
  let names = []; try { names = fs.readdirSync(pd).filter((n) => /^\d+$/.test(n)) } catch (e) { return out }
  for (const n of names) { try { const s = fs.readFileSync(path.join(pd, n, 'stat'), 'utf8'); if (parseInt(s.slice(s.lastIndexOf(')') + 2).split(' ')[1], 10) === ppid) out.push(parseInt(n, 10)) } catch (e) {} }
  return out
}
function lastLogLine(f) {
  try { const st = fs.statSync(f); const fd = fs.openSync(f, 'r'); const n = Math.min(st.size, 8192); const b = Buffer.alloc(n); fs.readSync(fd, b, 0, n, st.size - n); fs.closeSync(fd); const ls = b.toString('utf8').split('\n').filter(Boolean); const j = JSON.parse(ls[ls.length - 1]); return { at: j.at, ev: j.ev, status: j.status || null, reason: j.reason || null, mtime: st.mtime.toISOString() } } catch (e) { return null }
}
// o: { regDir, procDir, ports, name, cwd, server, txDir? }
function discover(o) {
  o = o || {}
  const server = o.server || DEFAULTS.server
  const ls = liveSessions(o); if (ls.err) return { status: 'unknown', reason: ls.err }
  if (ls.sessions.length !== 1) return { status: ls.sessions.length ? 'ambiguous' : 'session-off', sessions: ls.sessions.length }
  const s = ls.sessions[0]
  const argv = cmdlineOf(o.procDir, s.pid); if (!argv) return { status: 'unknown', reason: 'cmdline-unreadable', session_id: s.session_id }
  const mcpFiles = flagVals(argv, '--mcp-config'); const settingsFlags = flagVals(argv, '--settings'); const sources = flagVals(argv, '--setting-sources')
  const strict = argv.includes('--strict-mcp-config')
  const chan = flagVals(argv, '--dangerously-load-development-channels').concat(flagVals(argv, '--channels'))
  const reasons = []; const notes = []
  let entry = null; let entryFile = null
  if (!mcpFiles.length) reasons.push(strict ? 'strict-without-mcp-config' : 'no-mcp-config-flag')
  for (const f of mcpFiles) {
    const r = readJsonFile(f); if (!r.rec) { reasons.push('mcp-config-' + r.err); continue }
    const e = isObj(r.rec.mcpServers) ? r.rec.mcpServers[server] : null
    if (isObj(e)) { if (entry) reasons.push('mc-queue-entry-duplicate'); entry = e; entryFile = f }
  }
  if (mcpFiles.length && !entry) reasons.push('mc-queue-entry-missing')
  if (!chan.some((c) => c === 'server:' + server)) reasons.push('channel-flag-missing')
  const env = entry && isObj(entry.env) ? entry.env : {}
  const base = typeof env.MC_QUEUE_BASE === 'string' && path.isAbsolute(env.MC_QUEUE_BASE) ? env.MC_QUEUE_BASE : null
  if (entry && env.MC_QUEUE_CHANNEL_ENABLE !== '1') reasons.push('channel-enable-off')
  if (entry && !base) reasons.push('queue-base-missing')
  const script = entry && Array.isArray(entry.args) ? entry.args.find((a) => typeof a === 'string' && /channel-delivery\.cjs$/.test(a)) || null : null
  const kids = childrenOf(o.procDir, s.pid).filter((k) => { const c = cmdlineOf(o.procDir, k); return !!c && !!script && c.includes(script) })
  if (entry && kids.length !== 1) reasons.push(kids.length ? 'channel-server-duplicate' : 'channel-server-not-running')
  let target = null
  if (base) {
    const t = readJsonFile(path.join(base, 'handoff-target.json'), 4096)
    target = t.rec ? { session_id: t.rec.session_id || null, route: t.rec.route || null, matches_live: t.rec.session_id === s.session_id } : { err: t.err }
    if (!t.rec) reasons.push('handoff-target-' + t.err)
    // MC-ROTATION-2057: 발송 범위가 현재 세션과 다름(/clear·재시작 뒤 미갱신) = 구성 불완전. 참고가 아니라 사유로 올려 configured 로 보이지 않게 한다.
    else if (t.rec.session_id !== s.session_id) reasons.push('target-session-mismatch')
  }
  // 채널 실제 연결 근거(현재 세션 트랜스크립트의 mc-queue 지시문 적재 + 채널 로그 initialized pid = 실행 중 서버). 없으면 unknown.
  let link = 'unknown'; let linkReason = null
  if (entry && base && kids.length === 1) {
    const tx = RT.txEvidence(o.txDir || path.join(home(), '.claude', 'projects', '-home-bestconsulting-mission-control'), s.session_id); const ini = RT.lastInitialized(base)
    if (tx.err) linkReason = tx.err; else if (!tx.loaded) linkReason = 'no-mcp-delta'; else if (!ini || ini.pid !== kids[0] || !ini.enabled) linkReason = 'server-log'; else link = 'evidenced'
  } else linkReason = 'no-server'
  // 상태줄 MCP 수: ~/.claude/statusline.py 는 ~/.claude.json·~/.claude/.mcp.json·<cwd>/.mcp.json 만 센다 → --mcp-config 로만 띄운 mc-queue 는 0 으로 보인다.
  if (mcpFiles.length) notes.push('statusline-ignores-mcp-config-flag')
  if (sources.length && !sources.some((x) => x.split(',').includes('local'))) notes.push('setting-sources-excludes-local') // settings.local.json 장착이 이 세션에 안 먹는다
  return {
    status: reasons.length ? 'unconfigured' : link !== 'evidenced' ? 'unknown' : 'configured', reasons, notes, channel_link: link, ...(linkReason ? { channel_link_reason: linkReason } : {}),
    session: { pid: s.pid, session_id: s.session_id, state: s.status },
    start: { mcp_config: mcpFiles, strict_mcp_config: strict, channels: chan, settings: settingsFlags, setting_sources: sources.length ? sources : null },
    queue: entry ? { config_file: entryFile, enable: env.MC_QUEUE_CHANNEL_ENABLE === '1', local_auto: env.MC_QUEUE_LOCAL_AUTO === '1', base, approval_dir: env.MC_QUEUE_VISIBLE_APPROVAL_DIR || null, trust_key: env.MC_QUEUE_VISIBLE_TRUST_KEY ? 'set' : null, route: env.MC_QUEUE_ROUTE || 'MC_DESKTOP(default)', server_pid: kids[0] || null, last_log: base ? lastLogLine(path.join(base, 'mc-queue-channel.log')) : null } : null,
    target,
  }
}

// ---------------- plan / install / revert ----------------
function hookCommand(c) {
  const envs = [[AD.ENABLE_ENV, '1'], [AD.DIR_ENV, c.eventsDir], [AD.SCOPE_NAME_ENV, c.name], [AD.SCOPE_CWD_ENV, c.cwd], [AD.REG_DIR_ENV, c.regDir], [AD.INSTALL_ID_ENV, c.installId]]
  if (c.remind) envs.push([AD.REMIND_ENV, '1'])
  return envs.map(([k, v]) => `${k}=${q(v)}`).join(' ') + ` ${q(c.node)} ${q(c.adapter)} hook`
}
const ourGroup = (c) => ({ hooks: [{ type: 'command', command: hookCommand(c), timeout: 10 }] })
const isOurs = (g, id) => isObj(g) && Array.isArray(g.hooks) && g.hooks.some((h) => isObj(h) && typeof h.command === 'string' && h.command.includes(`${AD.INSTALL_ID_ENV}='${id}'`))
const isAnyOurs = (g) => isObj(g) && Array.isArray(g.hooks) && g.hooks.some((h) => isObj(h) && typeof h.command === 'string' && h.command.includes(AD.INSTALL_ID_ENV + '='))
function readTarget(f) {
  let st = null; try { st = fs.lstatSync(f) } catch (e) { if (e.code === 'ENOENT') return { absent: true, bytes: null, json: {} }; return { err: 'target-unreadable' } }
  if (!st.isFile()) return { err: 'target-not-regular' }
  const bytes = fs.readFileSync(f); let json
  try { json = JSON.parse(bytes.toString('utf8')) } catch (e) { return { err: 'target-invalid-json' } }
  if (!isObj(json)) return { err: 'target-not-object' }
  return { absent: false, bytes, json, mode: st.mode & 0o777 }
}
// c: { target, eventsDir, stateDir, adapter, node, name, cwd, regDir, remind, installId? }
function planInstall(c) {
  for (const k of ['target', 'eventsDir', 'stateDir', 'adapter', 'node', 'cwd', 'regDir', 'queueBase']) if (typeof c[k] !== 'string' || !path.isAbsolute(c[k])) return { ok: false, reason: 'arg-' + k }
  if (!c.name) return { ok: false, reason: 'arg-name' }
  const t = readTarget(c.target); if (t.err) return { ok: false, reason: t.err }
  if (isObj(t.json.hooks) && Object.values(t.json.hooks).some((a) => Array.isArray(a) && a.some(isAnyOurs))) return { ok: false, reason: 'already-installed' }
  if (t.json.hooks !== undefined && !isObj(t.json.hooks)) return { ok: false, reason: 'target-hooks-not-object' }
  if (t.json.disableAllHooks === true) return { ok: false, reason: 'target-disables-hooks' }
  let adapterSha; try { adapterSha = sha(fs.readFileSync(c.adapter)) } catch (e) { return { ok: false, reason: 'adapter-unreadable' } }
  const installId = c.installId || crypto.randomBytes(8).toString('hex')
  const cc = { ...c, installId }
  const next = JSON.parse(JSON.stringify(t.json)); next.hooks = isObj(next.hooks) ? next.hooks : {}
  for (const ev of EVENTS) { if (next.hooks[ev] !== undefined && !Array.isArray(next.hooks[ev])) return { ok: false, reason: 'target-hook-not-array:' + ev }; next.hooks[ev] = (next.hooks[ev] || []).concat([ourGroup(cc)]) }
  const out = Buffer.from(JSON.stringify(next, null, 2) + '\n')
  return { ok: true, installId, adapterSha, pre: { absent: t.absent, sha: t.bytes ? sha(t.bytes) : null, mode: t.absent ? 0o600 : t.mode, bytes: t.bytes }, post: { sha: sha(out), bytes: out }, command: hookCommand(cc), events: EVENTS.slice() }
}
function writeExcl(f, buf, mode) { const fd = fs.openSync(f, 'wx', mode); try { fs.writeSync(fd, buf); fs.fsyncSync(fd) } finally { fs.closeSync(fd) } }
function atomicReplace(f, buf, mode) {
  const tmp = path.join(path.dirname(f), `.${path.basename(f)}.maia-${process.pid}-${crypto.randomBytes(3).toString('hex')}.tmp`)
  writeExcl(tmp, buf, mode); try { fs.chmodSync(tmp, mode); fs.renameSync(tmp, f) } catch (e) { try { fs.unlinkSync(tmp) } catch (x) {} throw e }
}
const writeGate = (env, confirm) => (env[WRITE_ENV] === '1' && confirm === true ? null : 'write-not-authorized')
const mpath = (stateDir) => path.join(stateDir, 'manifest.json')
function install(c, env, confirm, nowMs) {
  const g = writeGate(env, confirm); if (g) return { ok: false, reason: g }
  if (fs.existsSync(mpath(c.stateDir))) return { ok: false, reason: 'manifest-exists' }
  const p = planInstall(c); if (!p.ok) return p
  fs.mkdirSync(path.join(c.stateDir, 'backup'), { recursive: true, mode: 0o700 })
  const backup = p.pre.absent ? null : path.join(c.stateDir, 'backup', `settings.pre.${p.pre.sha.slice(0, 16)}.json`)
  if (backup) writeExcl(backup, p.pre.bytes, 0o600)
  const man = { schema: MANIFEST_SCHEMA, install_id: p.installId, target: c.target, pre_absent: p.pre.absent, pre_sha: p.pre.sha, pre_mode: p.pre.mode, backup, post_sha: p.post.sha, events: p.events, command: p.command, events_dir: c.eventsDir, adapter: c.adapter, adapter_sha: p.adapterSha, scope: { name: c.name, cwd: c.cwd, reg_dir: c.regDir }, queue_base: c.queueBase, remind: c.remind === true, installed_at: new Date(nowMs || Date.now()).toISOString() }
  writeExcl(mpath(c.stateDir), Buffer.from(JSON.stringify(man, null, 1) + '\n'), 0o600)
  if (typeof c.onPlanned === 'function') c.onPlanned() // 시험 전용 지점(경합 재현)
  // 설치 직전 재확인(그 사이 대상이 바뀌었으면 쓰지 않는다)
  const again = readTarget(c.target); const nowSha = again.bytes ? sha(again.bytes) : null
  if (again.err || again.absent !== p.pre.absent || nowSha !== p.pre.sha) { fs.unlinkSync(mpath(c.stateDir)); return { ok: false, reason: 'target-changed-during-install' } }
  try { fs.mkdirSync(c.eventsDir, { recursive: true, mode: 0o700 }); atomicReplace(c.target, p.post.bytes, p.pre.mode) } catch (e) { try { fs.unlinkSync(mpath(c.stateDir)) } catch (x) {} return { ok: false, reason: 'target-write-failed' } }
  return { ok: true, install_id: p.installId, manifest: mpath(c.stateDir), post_sha: p.post.sha }
}
function readManifest(stateDir) { const r = readJsonFile(mpath(stateDir), 65536); return r.rec && r.rec.schema === MANIFEST_SCHEMA ? r.rec : null }
function revert(stateDir, env, confirm, nowMs) {
  const g = writeGate(env, confirm); if (g) return { ok: false, reason: g }
  const m = readManifest(stateDir); if (!m) return { ok: false, reason: 'manifest-missing' }
  const t = readTarget(m.target)
  const curSha = t.bytes ? sha(t.bytes) : null
  let mode
  if (!t.err && !t.absent && curSha === m.post_sha) {
    if (m.pre_absent) fs.unlinkSync(m.target)
    else { let pre; try { pre = fs.readFileSync(m.backup) } catch (e) { return { ok: false, reason: 'backup-unreadable' } } if (sha(pre) !== m.pre_sha) return { ok: false, reason: 'backup-tampered' }; atomicReplace(m.target, pre, m.pre_mode) }
    const v = readTarget(m.target); if (m.pre_absent ? !v.absent : sha(v.bytes || Buffer.alloc(0)) !== m.pre_sha) return { ok: false, reason: 'restore-verify-failed' }
    mode = 'restored-exact'
  } else {
    if (t.err) return { ok: false, reason: 'drift:' + t.err }
    if (t.absent) return { ok: false, reason: 'drift:target-removed' }
    const next = JSON.parse(JSON.stringify(t.json)); const hooks = isObj(next.hooks) ? next.hooks : {}
    let removed = 0
    for (const ev of Object.keys(hooks)) {
      if (!Array.isArray(hooks[ev])) continue
      const keep = hooks[ev].filter((gr) => !isOurs(gr, m.install_id))
      const gone = hooks[ev].filter((gr) => isOurs(gr, m.install_id))
      // 우리 묶음의 모양이 설치 때와 같은지(명령 전체 일치) — 다르면 누군가 고친 것이므로 손대지 않는다
      if (gone.some((gr) => !(gr.hooks.length === 1 && gr.hooks[0].command === m.command))) return { ok: false, reason: 'drift:our-entry-modified', event: ev }
      removed += gone.length; hooks[ev] = keep; if (!keep.length) delete hooks[ev]
    }
    if (removed === 0) return { ok: false, reason: 'drift:our-entry-missing' }
    if (isObj(next.hooks) && !Object.keys(next.hooks).length) { const pre = m.pre_absent ? {} : (() => { try { return JSON.parse(fs.readFileSync(m.backup, 'utf8')) } catch (e) { return {} } })(); if (!isObj(pre.hooks)) delete next.hooks }
    atomicReplace(m.target, Buffer.from(JSON.stringify(next, null, 2) + '\n'), t.mode)
    mode = 'removed-ours-only'
  }
  const left = readTarget(m.target); if (!left.absent && !left.err && isObj(left.json.hooks) && Object.values(left.json.hooks).some((a) => Array.isArray(a) && a.some((gr) => isOurs(gr, m.install_id)))) return { ok: false, reason: 'revert-verify-failed' }
  fs.renameSync(mpath(stateDir), path.join(stateDir, `manifest.reverted.${nowMs || Date.now()}.json`))
  return { ok: true, mode }
}

// ---------------- health(읽기 전용, 외부 호출) ----------------
function tailEntries(f, maxBytes) {
  const st = fs.statSync(f); const n = Math.min(st.size, maxBytes || 4 << 20); const fd = fs.openSync(f, 'r'); const b = Buffer.alloc(n)
  try { fs.readSync(fd, b, 0, n, st.size - n) } finally { fs.closeSync(fd) }
  const ls = b.toString('utf8').split('\n'); if (n < st.size) ls.shift()
  const out = []; for (const l of ls) { if (!l) continue; try { const e = JSON.parse(l); if (isObj(e)) out.push(e) } catch (e) {} }
  return { entries: out, mtimeMs: st.mtimeMs }
}
const isPrompt = (e, sid) => e.type === 'user' && e.sessionId === sid && e.isSidechain !== true && e.isMeta !== true && !(Array.isArray(e.message && e.message.content) && e.message.content.some((x) => x && x.type === 'tool_result'))
// o: { stateDir, txDir, regDir, procDir, ports, nowMs, tolMs }
function health(o) {
  const now = o.nowMs || Date.now(); const tol = o.tolMs || TOL_MS
  const res = { health: 'ok', reasons: [], checked_at: new Date(now).toISOString() }
  const bad = (r) => { if (!res.reasons.includes(r)) res.reasons.push(r) }
  const m = readManifest(o.stateDir); if (!m) { res.health = 'not-installed'; res.reasons.push('not-installed'); return res }
  res.install_id = m.install_id
  const t = readTarget(m.target)
  const present = !t.err && !t.absent && isObj(t.json.hooks) ? EVENTS.filter((ev) => Array.isArray(t.json.hooks[ev]) && t.json.hooks[ev].some((g) => isOurs(g, m.install_id))) : []
  if (present.length !== EVENTS.length) { bad('settings-drift'); res.missing_events = EVENTS.filter((e) => !present.includes(e)) }
  if (!t.err && !t.absent && t.json.disableAllHooks === true) bad('hooks-disabled')
  try { if (sha(fs.readFileSync(m.adapter)) !== m.adapter_sha) bad('adapter-changed') } catch (e) { bad('adapter-missing') }
  const ls = liveSessions({ regDir: m.scope.reg_dir || o.regDir, procDir: o.procDir, ports: o.ports, name: m.scope.name, cwd: m.scope.cwd })
  if (ls.err || ls.sessions.length !== 1) { res.session = ls.err || (ls.sessions.length ? 'ambiguous' : 'off'); if (!ls.err && !ls.sessions.length) { res.health = res.reasons[0] || 'session-off'; if (!res.reasons.length) res.reasons.push('session-off'); return res } bad(ls.err || 'session-ambiguous'); res.health = res.reasons[0]; return res }
  const sid = ls.sessions[0].session_id; res.session = { session_id: sid }
  // MC-ROTATION-2057: 발송 대상이 현재 세션과 다르면(/clear·재시작) 건강하지 않다. 대상을 읽을 수 없으면 unknown 사유.
  if (typeof m.queue_base !== 'string' || !path.isAbsolute(m.queue_base)) bad('target-unknown')
  else { const tg = readJsonFile(path.join(m.queue_base, 'handoff-target.json'), 4096); if (!tg.rec) bad('target-unknown'); else { res.target_session_id = tg.rec.session_id || null; if (tg.rec.session_id !== sid) bad('target-session-mismatch') } }
  const evs = AD.readEvents(m.events_dir, sid).events.filter((e) => !e.invalid)
  const lastEv = evs.length ? Math.max(...evs.map((e) => Date.parse(e.at))) : null
  const lastRecv = evs.filter((e) => e.event === 'received').map((e) => Date.parse(e.at)).sort((a, b) => b - a)[0] || null
  let tx = null; try { tx = tailEntries(path.join(o.txDir, sid + '.jsonl')) } catch (e) { bad('transcript-unreadable') }
  const installedAt = Date.parse(m.installed_at)
  if (tx) {
    const prompts = tx.entries.filter((e) => isPrompt(e, sid)).map((e) => Date.parse(e.timestamp)).filter((x) => Number.isFinite(x) && x >= installedAt)
    const lastPrompt = prompts.length ? Math.max(...prompts) : null
    const act = tx.entries.filter((e) => e.sessionId === sid && e.isSidechain !== true && (e.type === 'user' || e.type === 'assistant')).map((e) => Date.parse(e.timestamp)).filter(Number.isFinite)
    const lastAct = act.length ? Math.max(...act) : null
    res.last = { event_at: lastEv && new Date(lastEv).toISOString(), received_at: lastRecv && new Date(lastRecv).toISOString(), prompt_at: lastPrompt && new Date(lastPrompt).toISOString(), activity_at: lastAct && new Date(lastAct).toISOString() }
    if (lastPrompt && now - lastPrompt > tol) {
      if (!evs.length) bad('adapter-not-firing')
      else if (!lastRecv || lastPrompt > lastRecv + tol) bad('received-missed')
    }
    if (evs.length && lastAct && lastAct >= installedAt && lastAct > lastEv + tol && now - lastAct > tol) bad('adapter-silent')
  }
  if (res.reasons.length) res.health = res.reasons[0]
  return res
}

module.exports = { MANIFEST_SCHEMA, WRITE_ENV, EVENTS, DEFAULTS, discover, liveSessions, planInstall, install, revert, health, hookCommand, readManifest }

if (require.main === module) {
  const a = process.argv.slice(2); const cmd = a[0]
  const opt = (k) => { const i = a.indexOf(k); return i > 0 ? a[i + 1] : undefined }
  const out = (x, code) => { process.stdout.write(JSON.stringify(x, null, 1) + '\n'); process.exitCode = code }
  const cfg = () => ({ target: opt('--target') || path.join(opt('--cwd') || DEFAULTS.cwd, '.claude', 'settings.local.json'), eventsDir: opt('--events-dir'), stateDir: opt('--state-dir'), adapter: opt('--adapter') || path.join(__dirname, 'lifecycle-adapter.cjs'), node: opt('--node') || process.execPath, name: opt('--name') || DEFAULTS.name, cwd: opt('--cwd') || DEFAULTS.cwd, regDir: opt('--reg-dir') || path.join(home(), '.claude', 'sessions'), queueBase: opt('--queue-base'), remind: a.includes('--remind') })
  if (cmd === 'discover') { const r = discover({ regDir: opt('--reg-dir'), procDir: opt('--proc-dir'), name: opt('--name'), cwd: opt('--cwd'), txDir: opt('--tx-dir') }); out(r, r.status === 'configured' ? 0 : 3) }
  else if (cmd === 'plan') { const p = planInstall(cfg()); if (!p.ok) out(p, 3); else out({ ok: true, target: cfg().target, pre: { absent: p.pre.absent, sha: p.pre.sha }, post_sha: p.post.sha, events: p.events, command: p.command, adapter_sha: p.adapterSha, preview: JSON.parse(p.post.bytes.toString('utf8')) }, 0) }
  else if (cmd === 'install') { const r = install(cfg(), process.env, a.includes('--confirm')); out(r, r.ok ? 0 : 3) }
  else if (cmd === 'revert') { const r = revert(opt('--state-dir'), process.env, a.includes('--confirm')); out(r, r.ok ? 0 : 3) }
  else if (cmd === 'health') { if (!opt('--state-dir') || !opt('--tx-dir')) out({ status: 'usage' }, 2); else { const r = health({ stateDir: opt('--state-dir'), txDir: opt('--tx-dir'), regDir: opt('--reg-dir'), tolMs: opt('--tol-ms') ? Number(opt('--tol-ms')) : undefined }); out(r, r.health === 'ok' ? 0 : r.health === 'session-off' ? 4 : 3) } }
  else out({ status: 'usage', usage: 'discover|plan|install|revert|health' }, 2)
}
