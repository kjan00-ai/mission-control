'use strict'
// MC-LIFECYCLE-WIRE-2035 시험: 가역 장착(설치·원복·드리프트), 설치된 실제 명령 실행, 외부 상태점검, 시작 구성 판정(mc-queue), 워렌 영수증.
// 모든 쓰기는 임시 폴더에서만 한다(운영 설정·세션 불변).
const test = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const crypto = require('crypto')
const { spawnSync } = require('child_process')
const INS = require('./lifecycle-install.cjs')
const RC = require('./lifecycle-receipt.cjs')
const AD = require('./lifecycle-adapter.cjs')
const LC = require('./lifecycle.cjs')

const CWD = '/home/bestconsulting/mission-control'
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex')
const W = { [INS.WRITE_ENV]: '1' }
function tmp(t, p) { const d = fs.mkdtempSync(path.join(os.tmpdir(), p || 'lcins2035-')); t.after(() => fs.rmSync(d, { recursive: true, force: true })); return d }
// 기존 설정 = 권한 + 기존 훅(대표님 운영 훅 모양) — 보존 대상
const EXISTING = { permissions: { allow: ['Bash(git status)'], deny: [] }, hooks: { Stop: [{ hooks: [{ type: 'command', command: 'node "$HOME/.claude/hooks/post-task-l2.js"' }] }], PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'node existing.js' }] }] } }
function setup(t, content, mode) {
  const root = tmp(t)
  const target = path.join(root, 'proj', '.claude', 'settings.local.json'); fs.mkdirSync(path.dirname(target), { recursive: true })
  if (content !== undefined) { fs.writeFileSync(target, content); fs.chmodSync(target, mode || 0o644) }
  const qb = path.join(root, 'qbase'); fs.mkdirSync(qb)
  const cfg = { target, eventsDir: path.join(root, 'events'), stateDir: path.join(root, 'state'), adapter: path.join(__dirname, 'lifecycle-adapter.cjs'), node: process.execPath, name: 'MC_DESKTOP', cwd: CWD, regDir: path.join(root, 'reg'), queueBase: qb, remind: true }
  return { root, target, cfg }
}
const ORIG = JSON.stringify(EXISTING, null, 4) + '\n' // 원본은 다른 들여쓰기 — 바이트 복원이 재직렬화가 아님을 확인

test('설치: 기존 키·기존 훅 보존 + 7개 사건 끝에 우리 묶음 1개씩, 권한 보존, 원본 백업 바이트 동일 / 원복: 바이트·권한 그대로', (t) => {
  const { target, cfg } = setup(t, ORIG, 0o640)
  const r = INS.install(cfg, W, true, Date.parse('2026-12-15T12:00:00Z')); assert.ok(r.ok, JSON.stringify(r))
  const j = JSON.parse(fs.readFileSync(target, 'utf8'))
  assert.deepStrictEqual(j.permissions, EXISTING.permissions)
  assert.deepStrictEqual(j.hooks.Stop[0], EXISTING.hooks.Stop[0]); assert.deepStrictEqual(j.hooks.PreToolUse, EXISTING.hooks.PreToolUse) // PreToolUse 는 우리 사건 아님
  for (const ev of INS.EVENTS) { const ours = j.hooks[ev][j.hooks[ev].length - 1]; assert.ok(ours.hooks[0].command.includes(`MAIA_LIFECYCLE_INSTALL_ID='${r.install_id}'`)) }
  assert.strictEqual(j.hooks.Stop.length, 2)
  assert.strictEqual(fs.statSync(target).mode & 0o777, 0o640)
  const m = INS.readManifest(cfg.stateDir); assert.strictEqual(fs.readFileSync(m.backup, 'utf8'), ORIG); assert.strictEqual(m.pre_sha, sha(ORIG))
  assert.strictEqual(fs.statSync(path.join(cfg.stateDir, 'manifest.json')).mode & 0o777, 0o600)
  // 재설치 거부(중복 장착 금지)
  assert.strictEqual(INS.install(cfg, W, true).reason, 'manifest-exists')
  const v = INS.revert(cfg.stateDir, W, true); assert.deepStrictEqual(v, { ok: true, mode: 'restored-exact' })
  assert.strictEqual(fs.readFileSync(target, 'utf8'), ORIG); assert.strictEqual(fs.statSync(target).mode & 0o777, 0o640)
  assert.ok(!fs.existsSync(path.join(cfg.stateDir, 'manifest.json')) && fs.readdirSync(cfg.stateDir).some((n) => n.startsWith('manifest.reverted.')))
})

test('없던 설정 파일: 설치가 만들고 원복이 지운다', (t) => {
  const { target, cfg } = setup(t)
  assert.ok(INS.install(cfg, W, true).ok); assert.ok(fs.existsSync(target))
  assert.deepStrictEqual(INS.revert(cfg.stateDir, W, true), { ok: true, mode: 'restored-exact' }); assert.ok(!fs.existsSync(target))
})

test('설치 뒤 다른 변경이 생기면: 우리 묶음만 빼고 그 사이 추가된 키·훅·기존 훅 보존 / 우리 묶음이 바뀌었거나 없으면 손대지 않고 drift', (t) => {
  const { target, cfg } = setup(t, ORIG)
  assert.ok(INS.install(cfg, W, true).ok)
  const j = JSON.parse(fs.readFileSync(target, 'utf8')); j.model = 'added-later'; j.hooks.Stop.push({ hooks: [{ type: 'command', command: 'node later.js' }] }); fs.writeFileSync(target, JSON.stringify(j))
  assert.deepStrictEqual(INS.revert(cfg.stateDir, W, true), { ok: true, mode: 'removed-ours-only' })
  const k = JSON.parse(fs.readFileSync(target, 'utf8'))
  assert.deepStrictEqual(k, { ...EXISTING, model: 'added-later', hooks: { ...EXISTING.hooks, Stop: [EXISTING.hooks.Stop[0], { hooks: [{ type: 'command', command: 'node later.js' }] }] } })
  // 우리 묶음 수정
  const s2 = setup(t, ORIG); assert.ok(INS.install(s2.cfg, W, true).ok)
  const j2 = JSON.parse(fs.readFileSync(s2.target, 'utf8')); const last = j2.hooks.Stop[j2.hooks.Stop.length - 1]; last.hooks[0].command += ' --x'; fs.writeFileSync(s2.target, JSON.stringify(j2))
  const before = fs.readFileSync(s2.target)
  assert.strictEqual(INS.revert(s2.cfg.stateDir, W, true).reason, 'drift:our-entry-modified'); assert.ok(fs.readFileSync(s2.target).equals(before))
  // 우리 묶음 제거됨
  const s3 = setup(t, ORIG); assert.ok(INS.install(s3.cfg, W, true).ok); fs.writeFileSync(s3.target, JSON.stringify({ permissions: {} }))
  assert.strictEqual(INS.revert(s3.cfg.stateDir, W, true).reason, 'drift:our-entry-missing')
  assert.ok(fs.existsSync(path.join(s3.cfg.stateDir, 'manifest.json'))) // 실패 원복은 명세를 남긴다
})

test('쓰기 관문·거부 조건: env·--confirm 없으면 무변경, 깨진 JSON·hooks 모양 이상·disableAllHooks·이미 장착 = 거부, 원복 백업 변조 = 거부', (t) => {
  const { target, cfg } = setup(t, ORIG)
  for (const [env, c] of [[{}, true], [W, false], [{ [INS.WRITE_ENV]: 'yes' }, true]]) assert.strictEqual(INS.install(cfg, env, c).reason, 'write-not-authorized')
  assert.strictEqual(fs.readFileSync(target, 'utf8'), ORIG); assert.ok(!fs.existsSync(cfg.stateDir))
  const bad = [['{ not json', 'target-invalid-json'], [JSON.stringify({ hooks: [] }), 'target-hooks-not-object'], [JSON.stringify({ disableAllHooks: true }), 'target-disables-hooks'], [JSON.stringify({ hooks: { Stop: {} } }), 'target-hook-not-array:Stop']]
  for (const [c, reason] of bad) { const s = setup(t, c); assert.strictEqual(INS.install(s.cfg, W, true).reason, reason); assert.strictEqual(fs.readFileSync(s.target, 'utf8'), c) }
  const s = setup(t, ORIG); assert.ok(INS.install(s.cfg, W, true).ok)
  const s2 = { ...s.cfg, stateDir: path.join(s.root, 'state2') }; assert.strictEqual(INS.install(s2, W, true).reason, 'already-installed')
  assert.strictEqual(INS.revert(s.cfg.stateDir, {}, true).reason, 'write-not-authorized')
  const m = INS.readManifest(s.cfg.stateDir); fs.chmodSync(m.backup, 0o600); fs.writeFileSync(m.backup, '{}')
  assert.strictEqual(INS.revert(s.cfg.stateDir, W, true).reason, 'backup-tampered')
  assert.strictEqual(INS.planInstall({ ...cfg, eventsDir: 'rel' }).reason, 'arg-eventsDir')
  // 계획과 쓰기 사이에 대상이 바뀌면 쓰지 않고 명세도 남기지 않는다
  const s3 = setup(t, ORIG)
  const r3 = INS.install({ ...s3.cfg, onPlanned: () => fs.writeFileSync(s3.target, '{"changed":true}') }, W, true)
  assert.strictEqual(r3.reason, 'target-changed-during-install'); assert.strictEqual(fs.readFileSync(s3.target, 'utf8'), '{"changed":true}'); assert.ok(!fs.existsSync(path.join(s3.cfg.stateDir, 'manifest.json')))
})

test('설치된 실제 명령 실행(sh): 범위 세션이면 이벤트 기록·라벨 배정이면 안내 출력, 다른 세션 이름이면 무기록·무출력, 항상 exit 0', (t) => {
  const { target, cfg } = setup(t, ORIG)
  fs.mkdirSync(cfg.regDir, { recursive: true })
  // 이 시험 프로세스를 MC_DESKTOP 세션으로 등록(sh → node 훅의 조상)
  const st = fs.readFileSync(`/proc/${process.pid}/stat`, 'utf8'); const start = st.slice(st.lastIndexOf(')') + 2).split(' ')[19]
  const reg = (name) => fs.writeFileSync(path.join(cfg.regDir, process.pid + '.json'), JSON.stringify({ pid: process.pid, sessionId: 'sess-2035', cwd: CWD, kind: 'interactive', name, procStart: start }))
  reg('MC_DESKTOP')
  assert.ok(INS.install(cfg, W, true).ok)
  const cmd = JSON.parse(fs.readFileSync(target, 'utf8')).hooks.UserPromptSubmit.slice(-1)[0].hooks[0].command
  const run = (payload) => spawnSync('/bin/sh', ['-c', cmd], { input: JSON.stringify(payload), encoding: 'utf8' })
  let r = run({ session_id: 'sess-2035', hook_event_name: 'UserPromptSubmit', prompt: '[워렌 배정] [MC-X-2035]\n본문' })
  assert.strictEqual(r.status, 0); assert.ok(JSON.parse(r.stdout).hookSpecificOutput.additionalContext.includes('MC-X-2035'))
  r = run({ session_id: 'sess-2035', hook_event_name: 'Stop' }); assert.deepStrictEqual([r.status, r.stdout], [0, ''])
  let evs = AD.readEvents(cfg.eventsDir, 'sess-2035').events; assert.deepStrictEqual(evs.map((e) => [e.event, e.reg_session_match, e.install_id]), [['received', true, INS.readManifest(cfg.stateDir).install_id], ['turn-end', true, INS.readManifest(cfg.stateDir).install_id]])
  reg('VSCODE_OTHER')
  r = run({ session_id: 'sess-2035', hook_event_name: 'UserPromptSubmit', prompt: '[워렌 배정] [MC-X-2035]\n본문' }); assert.deepStrictEqual([r.status, r.stdout], [0, ''])
  evs = AD.readEvents(cfg.eventsDir, 'sess-2035').events; assert.strictEqual(evs.length, 2)
  r = spawnSync('/bin/sh', ['-c', cmd], { input: 'not json', encoding: 'utf8' }); assert.deepStrictEqual([r.status, r.stdout], [0, ''])
})

// ---------------- health ----------------
function healthEnv(t, x) {
  const s = setup(t, ORIG); fs.mkdirSync(s.cfg.regDir, { recursive: true })
  const ports = { procStart: (p) => (p === 4242 ? '777' : null) }
  if (!(x && x.off)) fs.writeFileSync(path.join(s.cfg.regDir, '4242.json'), JSON.stringify({ pid: 4242, sessionId: 'sid-h', cwd: CWD, kind: 'interactive', name: 'MC_DESKTOP', procStart: '777' }))
  const tx = path.join(s.root, 'tx'); fs.mkdirSync(tx)
  fs.writeFileSync(path.join(s.cfg.queueBase, 'handoff-target.json'), JSON.stringify({ schema: 'maia.handoff-target.v1', route: 'MC_DESKTOP', session_id: (x && x.targetSid) || 'sid-h' }))
  return { ...s, ports, tx }
}
const T0 = Date.parse('2026-12-15T12:00:00Z')
const txLine = (type, ms, x) => JSON.stringify({ type, sessionId: 'sid-h', isSidechain: false, timestamp: new Date(ms).toISOString(), message: { role: type, content: 'x' }, ...(x || {}) })
const evWrite = (h, event, ms) => { const d = path.join(h.cfg.eventsDir, 'sid-h'); fs.mkdirSync(d, { recursive: true }); fs.writeFileSync(path.join(d, `${String(ms).padStart(14, '0')}-1-abcdef.json`), JSON.stringify({ schema: AD.SCHEMA, session_id: 'sid-h', event, at: new Date(ms).toISOString() })) }
const H = (h, now) => INS.health({ stateDir: h.cfg.stateDir, txDir: h.tx, ports: h.ports, nowMs: now })

test('외부 상태점검(읽기 전용): not-installed / ok / adapter-not-firing / received-missed / adapter-silent / settings-drift / adapter-changed / session-off', (t) => {
  let h = healthEnv(t); assert.strictEqual(H(h, T0).health, 'not-installed')
  assert.ok(INS.install(h.cfg, W, true, T0).ok)
  fs.writeFileSync(path.join(h.tx, 'sid-h.jsonl'), '')
  assert.strictEqual(H(h, T0 + 1000).health, 'ok')
  // 설치 뒤 입력이 들어왔는데 이벤트가 하나도 없다(훅 미발화·장착 미반영)
  fs.writeFileSync(path.join(h.tx, 'sid-h.jsonl'), txLine('user', T0 + 10000) + '\n')
  assert.strictEqual(H(h, T0 + 10000 + 60000).health, 'ok') // 유예 안
  assert.strictEqual(H(h, T0 + 10000 + 130000).health, 'adapter-not-firing')
  // 이벤트는 있지만 마지막 입력의 received 가 없다
  evWrite(h, 'received', T0 + 10000); evWrite(h, 'turn-end', T0 + 20000)
  fs.appendFileSync(path.join(h.tx, 'sid-h.jsonl'), txLine('assistant', T0 + 20000) + '\n' + txLine('user', T0 + 400000) + '\n')
  assert.strictEqual(H(h, T0 + 400000 + 130000).health, 'received-missed')
  evWrite(h, 'received', T0 + 400000)
  fs.appendFileSync(path.join(h.tx, 'sid-h.jsonl'), txLine('assistant', T0 + 800000) + '\n')
  const r = H(h, T0 + 800000 + 130000); assert.deepStrictEqual(r.reasons, ['adapter-silent'])
  evWrite(h, 'turn-end', T0 + 800000); assert.strictEqual(H(h, T0 + 800000 + 130000).health, 'ok')
  // 도구 결과·사이드체인은 입력으로 세지 않는다
  fs.appendFileSync(path.join(h.tx, 'sid-h.jsonl'), txLine('user', T0 + 900000, { message: { role: 'user', content: [{ type: 'tool_result', content: 'x' }] } }) + '\n' + txLine('user', T0 + 900000, { isSidechain: true }) + '\n')
  assert.ok(!H(h, T0 + 900000 + 130000).reasons.includes('received-missed'))
  // 설정 드리프트·어댑터 변경
  const j = JSON.parse(fs.readFileSync(h.target, 'utf8')); j.hooks.Stop = j.hooks.Stop.slice(0, 1); fs.writeFileSync(h.target, JSON.stringify(j))
  let x = H(h, T0 + 900000); assert.deepStrictEqual([x.health, x.missing_events], ['settings-drift', ['Stop']])
  const h2 = healthEnv(t); const ad = path.join(h2.root, 'adapter-copy.cjs'); fs.copyFileSync(h2.cfg.adapter, ad)
  assert.ok(INS.install({ ...h2.cfg, adapter: ad }, W, true, T0).ok); fs.writeFileSync(path.join(h2.tx, 'sid-h.jsonl'), '')
  fs.appendFileSync(ad, '\n// changed'); assert.strictEqual(H(h2, T0).health, 'adapter-changed')
  const h3 = healthEnv(t, { off: true }); assert.ok(INS.install(h3.cfg, W, true, T0).ok); assert.strictEqual(H(h3, T0).health, 'session-off')
})

test('2057 상태점검: /clear·재시작 뒤 발송 대상 ≠ 현재 세션 = target-session-mismatch(비정상), 대상 없음·큐 폴더 미기록 = target-unknown', (t) => {
  const h = healthEnv(t, { targetSid: 'old-sid' }); assert.ok(INS.install(h.cfg, W, true, T0).ok); fs.writeFileSync(path.join(h.tx, 'sid-h.jsonl'), '')
  let r = H(h, T0 + 1000); assert.deepStrictEqual([r.health, r.target_session_id], ['target-session-mismatch', 'old-sid'])
  fs.unlinkSync(path.join(h.cfg.queueBase, 'handoff-target.json')); assert.strictEqual(H(h, T0 + 1000).health, 'target-unknown')
  assert.strictEqual(INS.planInstall({ ...h.cfg, queueBase: undefined }).reason, 'arg-queueBase')
})

test('상태점검 CLI 는 아무것도 쓰지 않는다(폴더 지문 전후 동일) + exit 코드(0 ok / 3 비정상 / 2 사용법)', (t) => {
  const h = healthEnv(t); assert.ok(INS.install(h.cfg, W, true, T0).ok)
  fs.writeFileSync(path.join(h.tx, 'sid-h.jsonl'), txLine('user', T0 + 1000) + '\n')
  const snap = () => fs.readdirSync(h.root, { recursive: true }).map((n) => { const p = path.join(h.root, n); const s = fs.lstatSync(p); return `${n}:${s.size}:${s.mtimeMs}:${s.mode}` }).sort().join('|')
  const before = snap()
  const r = spawnSync(process.execPath, [path.join(__dirname, 'lifecycle-install.cjs'), 'health', '--state-dir', h.cfg.stateDir, '--tx-dir', h.tx, '--reg-dir', h.cfg.regDir], { encoding: 'utf8' })
  // CLI 는 실제 /proc 를 쓰므로 pid 4242 는 꺼짐 → 4(session-off)
  assert.strictEqual(r.status, 4); assert.strictEqual(JSON.parse(r.stdout).health, 'session-off')
  assert.strictEqual(spawnSync(process.execPath, [path.join(__dirname, 'lifecycle-install.cjs'), 'health'], { encoding: 'utf8' }).status, 2)
  assert.strictEqual(snap(), before)
})

// ---------------- discover(시작 구성 판정) ----------------
function fakeProc(t, o) {
  const root = tmp(t, 'lcdisc2035-'); const proc = path.join(root, 'proc'); const reg = path.join(root, 'reg'); const base = path.join(root, 'base'); const tx = path.join(root, 'tx'); fs.mkdirSync(reg); fs.mkdirSync(base); fs.mkdirSync(tx)
  fs.writeFileSync(path.join(tx, 'live-sid.jsonl'), JSON.stringify(o.noDelta ? { type: 'user', sessionId: 'live-sid', cwd: CWD, message: { content: 'x' } } : { type: 'attachment', sessionId: 'live-sid', attachment: { type: 'mcp_instructions_delta', addedNames: ['mc-queue'] } }) + '\n')
  if (!o.noLog) fs.writeFileSync(path.join(base, 'mc-queue-channel.log'), JSON.stringify({ at: 'x', pid: o.logPid || 501, ev: 'initialized', enabled: true }) + '\n')
  const statLine = (pid, ppid, start) => `${pid} (x) S ${ppid} ` + Array(17).fill('0').join(' ') + ` ${start} 0 0`
  const mk = (pid, ppid, start, argv) => { fs.mkdirSync(path.join(proc, String(pid)), { recursive: true }); fs.writeFileSync(path.join(proc, String(pid), 'stat'), statLine(pid, ppid, start)); fs.writeFileSync(path.join(proc, String(pid), 'cmdline'), argv.join('\0') + '\0') }
  const script = '/opt/x/scripts/maia-handoff/channel-delivery.cjs'
  const mcp = path.join(root, 'mcp-live.json')
  fs.writeFileSync(mcp, JSON.stringify(o.mcp !== undefined ? o.mcp : { mcpServers: { 'mc-queue': { command: 'node', args: [script], env: { MC_QUEUE_CHANNEL_ENABLE: '1', MC_QUEUE_BASE: base, MC_QUEUE_LOCAL_AUTO: '1' } } } }))
  const argv = o.argv ? o.argv(mcp) : ['claude', '-n', 'MC_DESKTOP', '--strict-mcp-config', '--mcp-config', mcp, '--dangerously-load-development-channels', 'server:mc-queue']
  mk(500, 1, '9001', argv)
  if (!o.noServer) mk(501, 500, '9002', ['node', script])
  fs.writeFileSync(path.join(reg, '500.json'), JSON.stringify({ pid: 500, sessionId: 'live-sid', cwd: CWD, kind: 'interactive', name: 'MC_DESKTOP', procStart: '9001' }))
  fs.writeFileSync(path.join(base, 'handoff-target.json'), JSON.stringify({ schema: 'maia.handoff-target.v1', route: 'MC_DESKTOP', session_id: o.targetSid || 'live-sid' }))
  return { proc, reg, tx }
}
const disc = (f) => INS.discover({ procDir: f.proc, regDir: f.reg, txDir: f.tx })

test('시작 구성 판정: 실제 MC 기동 모양 = configured / --mcp-config 없음·strict 단독·항목 없음·채널 플래그 없음·ENABLE 꺼짐·서버 미기동 = unconfigured(사유) / 대상 세션 낡음 = unconfigured · 연결 근거 없음 = unknown', (t) => {
  let r = disc(fakeProc(t, {})); assert.deepStrictEqual([r.status, r.reasons, r.notes], ['configured', [], ['statusline-ignores-mcp-config-flag']])
  assert.strictEqual(r.channel_link, 'evidenced')
  // 2057: 대상 낡음 = configured 아님 / 채널 연결 근거 없음 = unknown
  r = disc(fakeProc(t, { targetSid: 'old-sid' })); assert.deepStrictEqual([r.status, r.reasons, r.target.matches_live], ['unconfigured', ['target-session-mismatch'], false])
  for (const [o, why] of [[{ noDelta: true }, 'no-mcp-delta'], [{ noLog: true }, 'server-log'], [{ logPid: 999 }, 'server-log']]) { const x = disc(fakeProc(t, o)); assert.deepStrictEqual([x.status, x.channel_link, x.channel_link_reason], ['unknown', 'unknown', why]) }
  const cases = [
    [{ argv: () => ['claude', '-n', 'MC_DESKTOP'] }, ['no-mcp-config-flag', 'channel-flag-missing']],
    [{ argv: () => ['claude', '-n', 'MC_DESKTOP', '--strict-mcp-config', '--dangerously-load-development-channels', 'server:mc-queue'] }, ['strict-without-mcp-config']],
    [{ mcp: { mcpServers: {} } }, ['mc-queue-entry-missing']],
    [{ argv: (m) => ['claude', '--mcp-config', m] }, ['channel-flag-missing']],
    [{ mcp: { mcpServers: { 'mc-queue': { command: 'node', args: ['/opt/x/scripts/maia-handoff/channel-delivery.cjs'], env: { MC_QUEUE_BASE: '/abs-missing-2035' } } } }, noServer: true }, ['channel-enable-off', 'channel-server-not-running', 'handoff-target-missing']],
    [{ noServer: true }, ['channel-server-not-running']],
  ]
  for (const [o, reasons] of cases) { const x = disc(fakeProc(t, o)); assert.deepStrictEqual([x.status, x.reasons], ['unconfigured', reasons], JSON.stringify(o.argv ? o.argv('M') : o)) }
  r = disc(fakeProc(t, { argv: (m) => ['claude', '--mcp-config', m, '--dangerously-load-development-channels', 'server:mc-queue', '--setting-sources', 'user,project'] }))
  assert.ok(r.notes.includes('setting-sources-excludes-local'))
  const f = fakeProc(t, {}); fs.unlinkSync(path.join(f.reg, '500.json')); assert.strictEqual(disc(f).status, 'session-off')
})

// ---------------- 워렌 영수증 ----------------
test('워렌 영수증: 보내기 직전 같은 바이트로 sha 만 기록(원문 미저장·0600·배타), 등록 이름으로 현재 세션 추적, channel 거부 → 어댑터 출처 warren', (t) => {
  const root = tmp(t); const rd = path.join(root, 'receipts'); const reg = path.join(root, 'reg'); fs.mkdirSync(reg)
  fs.writeFileSync(path.join(reg, '4242.json'), JSON.stringify({ pid: 4242, sessionId: 'after-clear-sid', cwd: CWD, kind: 'interactive', name: 'MC_DESKTOP', procStart: '777' }))
  const ports = { procStart: (p) => (p === 4242 ? '777' : null) }
  const text = '[워렌 배정] [MC-Y-2035]\nRAW-SECRET'
  const r = RC.writeReceipt({ receiptsDir: rd, task: 'MC-Y-2035', mode: 'auto', transport: 'rc', sessionName: 'MC_DESKTOP', cwd: CWD, regDir: reg }, text, T0, { ports })
  assert.ok(r.ok, JSON.stringify(r)); assert.strictEqual(r.receipt.session_id, 'after-clear-sid'); assert.strictEqual(r.receipt.prompt_sha, sha(text))
  assert.ok(!fs.readFileSync(r.file, 'utf8').includes('RAW-SECRET')); assert.strictEqual(fs.statSync(r.file).mode & 0o777, 0o600)
  assert.strictEqual(RC.writeReceipt({ receiptsDir: rd, task: 'MC-Y-2035', mode: 'auto', transport: 'rc', session: 'after-clear-sid' }, text, T0).reason, 'receipt-exists')
  assert.strictEqual(RC.writeReceipt({ receiptsDir: rd, task: 'MC-Y-2035', mode: 'auto', transport: 'channel', session: 's' }, text, T0).reason, 'transport')
  assert.strictEqual(RC.writeReceipt({ receiptsDir: rd, task: 'MC-Y-2035', mode: 'auto', transport: 'rc', sessionName: 'MC_DESKTOP', cwd: CWD, regDir: reg }, text + 'x', T0, { ports: { procStart: () => null } }).reason, 'session-off')
  // 어댑터 출처 판정에 그대로 쓰인다
  const rcpt = LC.readReceipts(rd); assert.strictEqual(rcpt.length, 1)
  const tx = new Map([[sha(text), [{ uuid: 'u', origin_kind: 'human' }]]])
  assert.deepStrictEqual(AD.sourceOf({ task_id: 'MC-Y-2035', session_id: 'after-clear-sid', prompt_sha: sha(text), received_at: new Date(T0 + 1000).toISOString() }, tx, rcpt, null).source, 'warren')
  // 문구가 한 글자라도 다르면 미확인
  assert.strictEqual(AD.sourceOf({ task_id: 'MC-Y-2035', session_id: 'after-clear-sid', prompt_sha: sha(text + ' '), received_at: new Date(T0 + 1000).toISOString() }, new Map([[sha(text + ' '), [{ origin_kind: 'human' }]]]), rcpt, null).source, 'unconfirmed')
})

test('정적: 새 장착 파일은 발송·승인·큐 쓰기 모듈을 직접 부르지 않는다(관측 전용)', () => {
  for (const f of ['lifecycle-install.cjs', 'lifecycle-receipt.cjs', 'lifecycle-adapter.cjs', 'lifecycle-retarget.cjs']) {
    const s = fs.readFileSync(path.join(__dirname, f), 'utf8')
    // 2057: 읽기 함수 재사용(require)은 허용하되 발송·조정 진입점은 부르지 않는다
    for (const call of ['serve(', 'visibleTick(', 'localAutoTick(', '.deliver(', 'H.step(', 'notifications/claude/channel', "require('./wake-sender", "require('./local-auto"]) assert.ok(!s.includes(call), f + ':' + call)
  }
})
