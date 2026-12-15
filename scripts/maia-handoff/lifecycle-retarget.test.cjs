'use strict'
// MC-ROTATION-2057 재지정 후보 시험: 세션 독립 검증(이름만으로 불신)·연결 unknown·진행 중/정지/잠금 거부·가역 재지정. 임시 폴더·가짜 /proc 만 쓴다.
const test = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const crypto = require('crypto')
const RT = require('./lifecycle-retarget.cjs')

const CWD = '/home/bestconsulting/mission-control'
const OLD = '66f54d95-588b-4c32-98fd-90168a403448'
const NEW = '00629502-3679-43c8-8501-9dc853f74f5f'
const W = { [RT.WRITE_ENV]: '1' }
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex')

function world(t, o) {
  o = o || {}
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lcrt2057-')); t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const d = { root, proc: path.join(root, 'proc'), reg: path.join(root, 'reg'), tx: path.join(root, 'tx'), base: path.join(root, 'base'), appr: path.join(root, 'appr'), state: path.join(root, 'state'), mcp: path.join(root, 'mcp-live.json') }
  for (const k of ['proc', 'reg', 'tx', 'base', 'appr']) fs.mkdirSync(d[k], { recursive: true })
  fs.mkdirSync(path.join(d.appr, 'links'))
  const script = path.join(root, 'src', 'channel-delivery.cjs')
  fs.writeFileSync(d.mcp, JSON.stringify({ mcpServers: { 'mc-queue': { command: 'node', args: [script], env: { MC_QUEUE_CHANNEL_ENABLE: '1', MC_QUEUE_BASE: d.base } } } }))
  const stat = (pid, ppid, start) => `${pid} (x) S ${ppid} ` + Array(17).fill('0').join(' ') + ` ${start} 0 0\n`
  d.mk = (pid, ppid, start, argv, x) => {
    const pd = path.join(d.proc, String(pid)); fs.mkdirSync(pd, { recursive: true })
    fs.writeFileSync(path.join(pd, 'stat'), stat(pid, ppid, start)); fs.writeFileSync(path.join(pd, 'cmdline'), argv.join('\0') + '\0')
    if (x && x.env) fs.writeFileSync(path.join(pd, 'environ'), Object.entries(x.env).map(([k, v]) => `${k}=${v}`).join('\0') + '\0')
    fs.symlinkSync((x && x.cwd) || CWD, path.join(pd, 'cwd'))
  }
  d.reg1 = (pid, sid, x) => fs.writeFileSync(path.join(d.reg, pid + '.json'), JSON.stringify({ pid, sessionId: sid, cwd: CWD, kind: 'interactive', name: 'MC_DESKTOP', procStart: '9001', ...(x || {}) }))
  const argv = o.argv || ['claude', '-n', 'MC_DESKTOP', '--strict-mcp-config', '--mcp-config', d.mcp, '--dangerously-load-development-channels', 'server:mc-queue']
  d.mk(500, 1, '9001', argv, { cwd: o.sessionCwd })
  if (!o.noServer) d.mk(501, o.serverParent || 500, '9002', ['node', script], { env: { MC_QUEUE_BASE: o.serverBase || d.base } })
  d.reg1(500, NEW, o.reg)
  fs.writeFileSync(path.join(d.tx, NEW + '.jsonl'), [
    ...(o.noDelta ? [] : [{ type: 'attachment', sessionId: NEW, attachment: { type: 'mcp_instructions_delta', addedNames: ['mc-queue'] } }]),
    { type: 'user', sessionId: NEW, cwd: o.txCwd || CWD, message: { content: 'x' } }].map((x) => JSON.stringify(x)).join('\n') + '\n')
  if (!o.noLog) fs.writeFileSync(path.join(d.base, 'mc-queue-channel.log'), JSON.stringify({ at: 'x', pid: o.logPid || 501, ev: 'initialized', enabled: true }) + '\n')
  fs.writeFileSync(path.join(d.base, 'handoff-target.json'), JSON.stringify({ schema: 'maia.handoff-target.v1', route: 'MC_DESKTOP', session_id: o.target || OLD }, null, 2) + '\n', { mode: 0o600 })
  // 예전 세션 승인·연결(복사·재서명 금지 대상)
  fs.writeFileSync(path.join(d.appr, 'MC-LIVE-OLD-1.json'), JSON.stringify({ session_id: OLD, sig: 'old' }))
  fs.writeFileSync(path.join(d.appr, 'links', 'MC-LIVE-OLD-1.json'), JSON.stringify({ session_id: OLD, sig: 'old' }))
  d.o = { base: d.base, mcpConfig: d.mcp, procDir: d.proc, regDir: d.reg, txDir: d.tx, approvalDir: d.appr, stateDir: d.state }
  return d
}
const snapAppr = (d) => fs.readdirSync(d.appr, { recursive: true }).sort().map((n) => { const p = path.join(d.appr, n); return fs.statSync(p).isFile() ? n + ':' + sha(fs.readFileSync(p)) : n }).join('|')

test('독립 검증 통과(채널 서버 → 부모 기동 구성 → 등록·procStart → 실제 cwd → 단일 세션 → 연결 근거) = mismatch 계획, 예전 범위는 개수만', (t) => {
  const d = world(t)
  const p = RT.plan(d.o)
  assert.deepStrictEqual([p.verify.state, p.status, p.from, p.to], ['verified', 'mismatch', OLD, NEW])
  assert.deepStrictEqual(p.old_scope, { approvals: 1, links: 1 })
  assert.deepStrictEqual(p.next, { schema: 'maia.handoff-target.v1', route: 'MC_DESKTOP', session_id: NEW })
  assert.strictEqual(RT.plan({ ...d.o }).status, 'mismatch')
  const cur = world(t, { target: NEW }); assert.strictEqual(RT.plan(cur.o).status, 'current')
})

test('이름 일치만으로 불신: 등록 이름·cwd 가 맞아도 채널 서버 부모가 아니거나 기동 구성·실제 cwd·procStart·단일성이 어긋나면 거부', (t) => {
  const cases = [
    [{ argv: ['claude', '-n', 'MC_DESKTOP'] }, 'refused', 'session-mcp-config-mismatch'],
    [{ argv: (() => null)() || ['claude', '-n', 'MC_DESKTOP', '--mcp-config', '/other/mcp.json', '--dangerously-load-development-channels', 'server:mc-queue'] }, 'refused', 'session-mcp-config-mismatch'],
    [{ sessionCwd: '/tmp' }, 'refused', 'session-proc-cwd'],
    [{ reg: { procStart: '1234' } }, 'refused', 'session-registry-stale-pid'],
    [{ reg: { cwd: '/tmp' } }, 'refused', 'session-route-mismatch'],
    [{ reg: { name: 'OTHER' } }, 'refused', 'session-route-mismatch'],
    [{ noServer: true }, 'unknown', 'channel-server-not-found'],
    [{ serverBase: '/elsewhere' }, 'unknown', 'channel-server-not-found'],
    [{ noDelta: true }, 'unknown', 'channel-link-unverified:no-mcp-delta'],
    [{ noLog: true }, 'unknown', 'channel-link-unverified:server-log'],
    [{ logPid: 777 }, 'unknown', 'channel-link-unverified:server-log'],
    [{ txCwd: '/tmp' }, 'refused', 'transcript-cwd'],
  ]
  for (const [o, state, reason] of cases) {
    const d = world(t, o); const v = RT.verifySession(d.o)
    assert.deepStrictEqual([v.state, v.reason], [state, reason], JSON.stringify(o))
    assert.strictEqual(RT.plan(d.o).status, state, JSON.stringify(o)) // unknown·refused 는 재지정 계획이 아니다
  }
  // 채널 서버가 다른(이름만 같은) 세션의 자식: 그 부모는 기대 구성이 아님
  const d = world(t, { serverParent: 600 }); d.mk(600, 1, '9003', ['claude', '-n', 'MC_DESKTOP']); d.reg1(600, '11111111-2222-4333-8444-555555555555', { procStart: '9003' })
  assert.deepStrictEqual(RT.verifySession(d.o).reason, 'session-mcp-config-mismatch')
  // 같은 이름 살아있는 세션 둘 = 모호
  const d2 = world(t); d2.mk(700, 1, '9004', ['claude', '-n', 'MC_DESKTOP']); d2.reg1(700, '22222222-2222-4333-8444-555555555555', { procStart: '9004' })
  assert.strictEqual(RT.verifySession(d2.o).reason, 'session-ambiguous')
  // 등록 파일 심링크 = 불신
  const d3 = world(t); const real = path.join(d3.root, 'elsewhere.json'); fs.renameSync(path.join(d3.reg, '500.json'), real); fs.symlinkSync(real, path.join(d3.reg, '500.json'))
  assert.strictEqual(RT.verifySession(d3.o).state, 'refused')
})

test('조정기 상태 보호: 정지 표지·tick 잠금 = 재지정 거부', (t) => {
  const d = world(t); fs.writeFileSync(path.join(d.base, 'HALT'), '')
  assert.deepStrictEqual([RT.plan(d.o).status, RT.plan(d.o).reason], ['refused', 'stop-marker:halted'])
  const d2 = world(t); fs.writeFileSync(path.join(d2.base, 'tick.lock'), '')
  assert.strictEqual(RT.plan(d2.o).reason, 'coordinator-busy')
})

test('재지정·원복: 관문(env+confirm), 대상 1개 파일만 바뀜(권한 0600·키 3개), 예전 승인·연결 바이트 불변, 정확 복원, 드리프트·경합·변조 거부', (t) => {
  const d = world(t); const tf = path.join(d.base, 'handoff-target.json'); const pre = fs.readFileSync(tf); const ap0 = snapAppr(d)
  for (const [env, c] of [[{}, true], [W, false]]) assert.strictEqual(RT.apply(d.o, env, c).reason, 'write-not-authorized')
  assert.ok(fs.readFileSync(tf).equals(pre) && !fs.existsSync(d.state))
  const r = RT.apply(d.o, W, true); assert.deepStrictEqual([r.ok, r.from, r.to], [true, OLD, NEW])
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(tf, 'utf8')), { schema: 'maia.handoff-target.v1', route: 'MC_DESKTOP', session_id: NEW })
  assert.strictEqual(fs.statSync(tf).mode & 0o777, 0o600)
  assert.strictEqual(snapAppr(d), ap0) // 복사·재서명·재발행 0
  assert.strictEqual(RT.apply(d.o, W, true).reason, 'manifest-exists')
  assert.strictEqual(RT.plan(d.o).status, 'current')
  assert.deepStrictEqual(RT.revert(d.o, W, true), { ok: true, restored: OLD }); assert.ok(fs.readFileSync(tf).equals(pre))
  // 드리프트
  const d2 = world(t); assert.ok(RT.apply(d2.o, W, true).ok); const tf2 = path.join(d2.base, 'handoff-target.json')
  fs.writeFileSync(tf2, JSON.stringify({ schema: 'maia.handoff-target.v1', route: 'MC_DESKTOP', session_id: OLD })); const b2 = fs.readFileSync(tf2)
  assert.strictEqual(RT.revert(d2.o, W, true).reason, 'drift:target-changed'); assert.ok(fs.readFileSync(tf2).equals(b2))
  // 경합: 계획 뒤·쓰기 전에 대상이 바뀌면 쓰지 않고 명세 제거
  const d3 = world(t); const tf3 = path.join(d3.base, 'handoff-target.json')
  const r3 = RT.apply({ ...d3.o, onPlanned: () => fs.writeFileSync(tf3, fs.readFileSync(tf3, 'utf8') + ' ') }, W, true)
  assert.strictEqual(r3.reason, 'changed-before-write'); assert.ok(!fs.existsSync(path.join(d3.state, 'retarget-manifest.json')))
  // 백업 변조
  const d4 = world(t); assert.ok(RT.apply(d4.o, W, true).ok); const m = JSON.parse(fs.readFileSync(path.join(d4.state, 'retarget-manifest.json'), 'utf8')); fs.chmodSync(m.backup, 0o600); fs.writeFileSync(m.backup, '{}')
  assert.strictEqual(RT.revert(d4.o, W, true).reason, 'backup-tampered')
  // 검증 unknown 이면 쓰기 없음
  const d5 = world(t, { noDelta: true }); const b5 = fs.readFileSync(path.join(d5.base, 'handoff-target.json'))
  assert.strictEqual(RT.apply(d5.o, W, true).reason, 'channel-link-unverified:no-mcp-delta'); assert.ok(fs.readFileSync(path.join(d5.base, 'handoff-target.json')).equals(b5))
})

test('기동 구성: --mcp-config 가 맞아도 실제 채널 플래그(server:mc-queue)가 없거나 다른 서버면 거부', (t) => {
  for (const flag of [[], ['--dangerously-load-development-channels', 'server:other'], ['--channels', 'server:other']]) {
    const d = world(t)
    // d.mcp 경로는 world 안에서 정해지므로 세션(500) 명령줄을 그 경로로 다시 기록
    fs.writeFileSync(path.join(d.proc, '500', 'cmdline'), ['claude', '-n', 'MC_DESKTOP', '--strict-mcp-config', '--mcp-config', d.mcp, ...flag].join('\0') + '\0')
    const v = RT.verifySession(d.o)
    assert.deepStrictEqual([v.state, v.reason], ['refused', 'session-channel-flag'], JSON.stringify(flag))
    assert.strictEqual(RT.plan(d.o).status, 'refused')
  }
  // 대조군: --channels 형식의 올바른 플래그는 통과
  const ok = world(t); fs.writeFileSync(path.join(ok.proc, '500', 'cmdline'), ['claude', '-n', 'MC_DESKTOP', '--mcp-config', ok.mcp, '--channels', 'server:mc-queue'].join('\0') + '\0')
  assert.strictEqual(RT.verifySession(ok.o).state, 'verified')
})

test('예전 범위 개수: 다른 세션(새 세션·제3 세션)의 승인·연결은 세지 않는다', (t) => {
  const d = world(t)
  const OTHER = '33333333-2222-4333-8444-555555555555'
  for (const [sid, n] of [[NEW, 'MC-LIVE-NEW-1'], [OTHER, 'MC-LIVE-OTH-1'], [OTHER, 'MC-LIVE-OTH-2']]) {
    fs.writeFileSync(path.join(d.appr, n + '.json'), JSON.stringify({ session_id: sid, sig: 'x' }))
    fs.writeFileSync(path.join(d.appr, 'links', n + '.json'), JSON.stringify({ session_id: sid, sig: 'x' }))
  }
  const p = RT.plan(d.o)
  assert.strictEqual(p.status, 'mismatch')
  assert.deepStrictEqual(p.old_scope, { approvals: 1, links: 1 })
})
