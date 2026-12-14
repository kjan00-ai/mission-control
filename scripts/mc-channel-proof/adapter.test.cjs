'use strict'
const test = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { spawn } = require('child_process')
const P = require('./adapter.cjs')
const { arm } = require('./arm.cjs')

const SID = '11111111-2222-4333-8444-555555555555'
const T0 = Date.now() - 5 * 60 * 1000 // 트랜스크립트 mtime(실제 시계) 필터와 맞도록 과거 기준
function ctx() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'mcproof-'))
  const root = path.join(d, 'run'); const txDir = path.join(d, 'tx'); fs.mkdirSync(txDir)
  const a = arm(root, T0); assert.ok(a.ok, JSON.stringify(a))
  const sent = []; let now = T0 + 1000; const entries = []
  const c = {
    root, txDir, sent, run: a.run_id,
    setNow: (ms) => { now = ms },
    step: () => P.step({ root, txDir, now: () => now, log: () => {}, notify: (p) => sent.push(p) }),
    token: (n) => /TOKEN=([0-9a-f]+)/.exec(fs.readFileSync(P.fixtureOf(root, n), 'utf8'))[1],
    nonce: (n) => JSON.parse(fs.readFileSync(path.join(root, `sent-${n}.json`), 'utf8')).nonce,
    add: (e, sid) => { entries.push({ sessionId: sid || SID, cwd: P.MC_CWD, uuid: 'u' + entries.length, timestamp: new Date(now).toISOString(), ...e }); fs.writeFileSync(path.join(txDir, (sid || SID) + '.jsonl'), entries.filter((x) => x.sessionId === (sid || SID)).map((x) => JSON.stringify(x)).join('\n') + '\n') },
  }
  c.add({ type: 'custom-title', customTitle: 'MC_DESKTOP' })
  c.inject = (n, sid) => c.add({ type: 'user', message: { role: 'user', content: `<channel source="mc-proof" task="MC_CHANNEL_PROOF_${n}">\n${P.markerOf(n, c.nonce(n))}\n…\n</channel>` } }, sid)
  c.read = () => c.add({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', name: 'Read', input: {} }] } })
  c.say = (t, sid) => c.add({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: t }] } }, sid)
  c.owner = (t) => c.add({ type: 'user', message: { role: 'user', content: t } })
  c.tick = (ms) => { now += ms }
  return c
}
const result = (c) => JSON.parse(fs.readFileSync(path.join(c.root, 'result.json'), 'utf8'))

test('정상: 1 발송 → 실제 완료 증거 → 조용할 때 2 발송(같은 세션) → 2 완료 → PASS, 발송은 정확히 2회', () => {
  const c = ctx()
  assert.equal(c.step().state, 'sent'); assert.equal(c.sent.length, 1)
  const p1 = c.sent[0]
  assert.deepEqual(Object.keys(p1.meta).sort(), ['run', 'task']); assert.equal(p1.meta.task, 'MC_CHANNEL_PROOF_1')
  assert.ok(p1.content.startsWith(P.markerOf(1, c.nonce(1)))); assert.ok(!p1.content.includes(c.token(1)), 'TOKEN 은 발송 내용에 없다')
  assert.equal(c.step().reason, '1:not-injected-yet')
  c.tick(1000); c.inject(1); c.tick(1000); c.read(); assert.equal(c.step().reason, '1:not-done-yet')
  c.tick(1000); c.say(P.doneLine(1, c.token(1))); assert.equal(c.step().state, 'done')
  assert.equal(c.step().reason, '2:waiting-quiet'); assert.equal(c.sent.length, 1)
  c.tick(P.LIMITS.QUIET_MS); assert.equal(c.step().state, 'sent'); assert.equal(c.sent.length, 2); assert.equal(c.sent[1].meta.task, 'MC_CHANNEL_PROOF_2')
  c.tick(1000); c.inject(2); c.read(); c.say(P.doneLine(2, c.token(2))); assert.equal(c.step().state, 'done')
  const r = c.step(); assert.equal(r.verdict, 'PASS'); assert.equal(result(c).session_id, SID)
  for (let i = 0; i < 3; i++) c.step(); assert.equal(c.sent.length, 2)
})

test('재발송 0: 증거 없이 반복·재시작해도 1회뿐, 시간 창이 지나면 HELD 기록 후 끝', () => {
  const c = ctx(); c.step(); for (let i = 0; i < 5; i++) { c.tick(60000); c.step() }
  assert.equal(c.sent.length, 1)
  c.tick(P.LIMITS.TASK_WINDOW_MS); const r = c.step(); assert.equal(r.verdict, 'HELD'); assert.match(r.reason, /timeout/)
  c.step(); assert.equal(c.sent.length, 1)
})

test('대표님 우선: 작업 중 대표님 입력 → superseded(HELD, 2 미발송) / 1 완료 뒤 대표님 활동 중이면 조용해질 때까지 2 대기', () => {
  const c = ctx(); c.step(); c.inject(1); c.owner('잠깐, 다른 것 먼저'); c.say(P.doneLine(1, c.token(1)))
  const r = c.step(); assert.equal(r.verdict, 'HELD'); assert.equal(r.reason, '1:superseded-by-owner'); assert.equal(c.sent.length, 1)
  const d = ctx(); d.step(); d.inject(1); d.read(); d.say(P.doneLine(1, d.token(1))); d.step()
  d.tick(1000); d.owner('대표님 새 질문'); d.tick(P.LIMITS.QUIET_MS * 3); assert.equal(d.step().reason, '2:waiting-quiet'); assert.equal(d.sent.length, 1)
  d.say('답변'); assert.equal(d.step().reason, '2:waiting-quiet'); d.tick(P.LIMITS.QUIET_MS); assert.equal(d.step().state, 'sent'); assert.equal(d.sent.length, 2)
})

test('실패 판정: 틀린 TOKEN → FAIL / 읽기 전용 아닌 도구(Bash) → FAIL / 다른 이름 세션 → HELD, 모두 2 미발송', () => {
  const a = ctx(); a.step(); a.inject(1); a.say(P.doneLine(1, '0000000000000000')); assert.deepEqual([a.step().verdict, result(a).reason], ['FAIL', '1:token-mismatch'])
  const b = ctx(); b.step(); b.inject(1); b.add({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input: {} }] } }); b.say(P.doneLine(1, b.token(1)))
  assert.equal(b.step().reason, '1:not-read-only:Bash')
  const o = '99999999-2222-4333-8444-555555555555'; const x = ctx(); x.step(); x.add({ type: 'custom-title', customTitle: 'OTHER' }, o); x.inject(1, o); x.say(P.doneLine(1, x.token(1)), o)
  assert.equal(x.step().reason, '1:target-name-mismatch')
  for (const k of [a, b, x]) assert.equal(k.sent.length, 1)
})

test('2 는 1 과 같은 세션만: 다른 MC_DESKTOP 세션의 주입·완료는 증거로 안 쓰고 시간 창 뒤 HELD', () => {
  const c = ctx(); c.step(); c.inject(1); c.say(P.doneLine(1, c.token(1))); c.step(); c.tick(P.LIMITS.QUIET_MS); c.step()
  const o = '99999999-2222-4333-8444-555555555555'; c.add({ type: 'custom-title', customTitle: 'MC_DESKTOP' }, o); c.inject(2, o); c.say(P.doneLine(2, c.token(2)), o)
  assert.equal(c.step().reason, '2:not-injected-yet') // 1 의 세션 파일만 본다 → 다른 세션 주입은 증거로 안 씀
  c.tick(P.LIMITS.TASK_WINDOW_MS + 1); const r = c.step(); assert.equal(r.verdict, 'HELD'); assert.equal(r.reason, '2:timeout-not-injected-yet'); assert.ok(!fs.existsSync(path.join(c.root, 'done-2.json'))); assert.equal(c.sent.length, 2)
})

test('입력 통로: ARM 권한 0644·폴더 0755·STOP·스키마 외 키 → 발송 0, 장전 재실행은 already-used', () => {
  const a = ctx(); fs.chmodSync(path.join(a.root, 'ARM'), 0o644); assert.equal(a.step().reason, 'arm-private-file-invalid')
  const b = ctx(); fs.chmodSync(b.root, 0o755); assert.equal(b.step().reason, 'root-not-private')
  const s = ctx(); fs.writeFileSync(path.join(s.root, 'STOP'), ''); assert.equal(s.step().state, 'stopped')
  const k = ctx(); const f = path.join(k.root, 'ARM'); const j = JSON.parse(fs.readFileSync(f, 'utf8')); fs.unlinkSync(f)
  fs.writeFileSync(f, JSON.stringify({ ...j, prompt: 'rm -rf /' }), { mode: 0o600 }); assert.equal(k.step().reason, 'arm-invalid')
  for (const x of [a, b, s, k]) assert.equal(x.sent.length, 0)
  assert.match(arm(a.root, T0).reason, /^already-used/)
})

test('stdio MCP: channel capability 만(권한 중계·tools 없음), 2026-07-28 미협상, 장전 시 notifications/claude/channel 1건', async () => {
  const c = ctx(); fs.writeFileSync(path.join(c.root, 'ARM'), fs.readFileSync(path.join(c.root, 'ARM'), 'utf8').replace(/"armed_at":"[^"]+"/, `"armed_at":"${new Date().toISOString()}"`))
  const ch = spawn(process.execPath, [path.join(__dirname, 'adapter.cjs')], { env: { PATH: process.env.PATH, MC_PROOF_TEST: '1', MC_PROOF_ROOT: c.root, MC_PROOF_TX_DIR: c.txDir } })
  const msgs = []; let buf = ''
  ch.stdout.on('data', (d) => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { msgs.push(JSON.parse(buf.slice(0, i))); buf = buf.slice(i + 1) } })
  const w = (m) => ch.stdin.write(JSON.stringify(m) + '\n')
  w({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2026-07-28', capabilities: {}, clientInfo: { name: 't', version: '0' } } })
  w({ jsonrpc: '2.0', id: 2, method: 'tools/list' }); w({ jsonrpc: '2.0', method: 'notifications/initialized' })
  await new Promise((r) => setTimeout(r, 900)); ch.stdin.end(); await new Promise((r) => ch.on('close', r))
  const init = msgs.find((m) => m.id === 1).result
  assert.deepEqual(init.capabilities, { experimental: { 'claude/channel': {} } })
  assert.notEqual(init.protocolVersion, '2026-07-28'); assert.ok(init.instructions)
  assert.equal(msgs.find((m) => m.id === 2).error.code, -32601)
  const n = msgs.filter((m) => m.method === 'notifications/claude/channel'); assert.equal(n.length, 1); assert.equal(n[0].params.meta.task, 'MC_CHANNEL_PROOF_1')
  assert.equal(msgs.filter((m) => /permission/.test(m.method || '')).length, 0)
})

test('정적: 프로세스 실행·네트워크·권한 중계 선언·답장 도구가 어댑터 소스에 없다', () => {
  const src = fs.readFileSync(path.join(__dirname, 'adapter.cjs'), 'utf8').split('\n').filter((l) => !l.trim().startsWith('//')).join('\n')
  for (const bad of [/require\(['"](child_process|net|http|https|dgram|tls)['"]\)/, /claude\/channel\/permission/, /tools\s*:\s*\{/, /CallTool|tools\/call/, /writeFileSync|unlinkSync|renameSync/]) assert.ok(!bad.test(src), String(bad))
})
