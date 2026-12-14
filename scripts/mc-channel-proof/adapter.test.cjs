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
  // 실측 구조(2026-12-15): 같은 내용이 queue-operation enqueue(uuid 없음) + 채널 user 레코드(isMeta·origin channel) + api-request-blob 에 함께 기록된다
  c.chText = (n, nonce) => `<channel source="mc-proof" task="MC_CHANNEL_PROOF_${n}">\n${P.markerOf(n, nonce || c.nonce(n))}\n…\n</channel>`
  c.rawAdd = (e, sid) => { const x = { sessionId: sid || SID, timestamp: new Date(now).toISOString(), ...e }; entries.push(x); fs.writeFileSync(path.join(txDir, (sid || SID) + '.jsonl'), entries.filter((y) => y.sessionId === (sid || SID)).map((y) => JSON.stringify(y)).join('\n') + '\n') }
  c.chRec = (n, sid, extra) => c.add({ type: 'user', isMeta: true, origin: { kind: 'channel', server: 'mc-proof' }, message: { role: 'user', content: c.chText(n) }, ...(extra || {}) }, sid)
  c.inject = (n, sid) => { c.rawAdd({ type: 'queue-operation', operation: 'enqueue', content: c.chText(n) }, sid); c.chRec(n, sid); c.rawAdd({ type: 'api-request-blob', message: { role: 'user', content: [{ type: 'text', text: c.chText(n) }] } }, sid) }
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

// ---- MC-CHANNELS-FIX: 실측 레코드 재현 ----
function realCtx() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'mcproof-real-'))
  const root = path.join(d, 'run'); const txDir = path.join(d, 'tx'); fs.mkdirSync(txDir); fs.mkdirSync(path.join(root, 'fixtures'), { recursive: true, mode: 0o700 }); fs.chmodSync(root, 0o700)
  const run = 'c544072f2511'; const sid = 'f838a308-836d-4cb6-97eb-7b9018fb27d2'
  const w = (n, o) => fs.writeFileSync(path.join(root, n), typeof o === 'string' ? o : JSON.stringify(o), { mode: 0o600 })
  w('ARM', { schema: P.ARM_SCHEMA, run_id: run, armed_at: '2026-12-14T19:44:50.000Z' })
  w('fixtures/proof-1.txt', `RUN=${run}\nTOKEN=b8b2058584be4865\n`); w('fixtures/proof-2.txt', `RUN=${run}\nTOKEN=0123456789abcdef\n`)
  w('sent-1.json', { run_id: run, n: 1, nonce: '643d81680a15', at: '2026-12-14T19:45:08.200Z', session_id: sid }) // 새 어댑터는 sent-1 에 지정 세션을 고정한다
  const tx = path.join(txDir, sid + '.jsonl'); fs.copyFileSync(path.join(__dirname, 'fixtures', 'real-proof1-20261215.jsonl'), tx)
  const sent = []; let now = Date.parse('2026-12-14T19:46:30.000Z')
  return { root, tx, sid, sent, step: () => P.step({ root, txDir, now: () => now, log: () => {}, notify: (p) => sent.push(p) }) }
}
const appendRec = (f, e) => fs.appendFileSync(f, JSON.stringify(e) + '\n')

test('실측 재현: enqueue·blob 사본이 있어도 채널 user 레코드 1개 + Read + 정확 DONE 이면 1 완료, 이어 조용할 때 2 를 1회 발송', () => {
  const c = realCtx()
  const lines = fs.readFileSync(c.tx, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
  assert.equal(lines.filter((e) => JSON.stringify(e).includes('643d81680a15')).length, 3, '실측: 같은 nonce 가 3개 레코드에')
  assert.equal(lines.filter((e) => P.isChannelRecord(e)).length, 1)
  const r = c.step(); assert.equal(r.state, 'done', JSON.stringify(r))
  const d1 = JSON.parse(fs.readFileSync(path.join(c.root, 'done-1.json'), 'utf8')); assert.deepEqual(d1.tools, ['Read']); assert.equal(d1.session_id, c.sid)
  assert.equal(c.step().state, 'sent'); assert.equal(c.sent.length, 1); assert.equal(c.sent[0].meta.task, 'MC_CHANNEL_PROOF_2')
})

test('진짜 중복 전달: 같은 표지의 채널 user 레코드가 uuid 2개 → marker-duplicate HELD, 2 미발송', () => {
  const c = ctx(); c.step(); c.inject(1); c.chRec(1); c.read(); c.say(P.doneLine(1, c.token(1)))
  const r = c.step(); assert.equal(r.verdict, 'HELD'); assert.equal(r.reason, '1:marker-duplicate'); assert.equal(c.sent.length, 1)
  const x = realCtx(); const e = JSON.parse(fs.readFileSync(x.tx, 'utf8').split('\n').find((l) => l.includes('"origin"') && l.includes('643d81680a15')))
  appendRec(x.tx, { ...e, uuid: 'aaaaaaaa-0000-4000-8000-000000000000' }); assert.equal(x.step().reason, '1:marker-duplicate')
})

test('다른 출처: 표지 줄을 담은 타이핑 입력·다른 채널 서버·사이드체인·origin 없는 메타 → marker-foreign-source HELD', () => {
  const variants = [
    (c) => c.add({ type: 'user', message: { role: 'user', content: c.chText(1) } }),
    (c) => c.chRec(1, undefined, { origin: { kind: 'channel', server: 'other' } }),
    (c) => c.chRec(1, undefined, { isSidechain: true }),
    (c) => c.add({ type: 'user', isMeta: true, message: { role: 'user', content: c.chText(1) } }),
  ]
  for (const v of variants) {
    const c = ctx(); c.step(); c.inject(1); v(c); c.read(); c.say(P.doneLine(1, c.token(1)))
    const r = c.step(); assert.equal(r.reason, '1:marker-foreign-source'); assert.equal(r.verdict, 'HELD'); assert.equal(c.sent.length, 1)
  }
})

test('enqueue·blob 사본만 있고 채널 user 레코드가 없으면 증거 아님(not-injected-yet), 실측 레코드 뒤 대표님 입력 → superseded', () => {
  const c = ctx(); c.step(); c.rawAdd({ type: 'queue-operation', operation: 'enqueue', content: c.chText(1) }); c.rawAdd({ type: 'api-request-blob', message: { role: 'user', content: [{ type: 'text', text: c.chText(1) }] } })
  c.say(P.doneLine(1, c.token(1))); assert.equal(c.step().reason, '1:not-injected-yet')
  const x = realCtx(); const all = fs.readFileSync(x.tx, 'utf8').trim().split('\n'); const iDone = all.findIndex((l) => l.includes('MC-CHANNEL-PROOF-1 DONE b8b2'))
  const owner = { ...JSON.parse(all[iDone]), type: 'user', uuid: 'bbbbbbbb-0000-4000-8000-000000000000', message: { role: 'user', content: '대표님 입력' } }
  fs.writeFileSync(x.tx, [...all.slice(0, iDone), JSON.stringify(owner), ...all.slice(iDone)].join('\n') + '\n')
  assert.equal(x.step().reason, '1:superseded-by-owner')
})

// ---- MC-CHANNELS-CWD-FIX: 지정 세션 범위(과거 cwd 제외) 실측 재현 ----
const H = require('../maia-handoff/visible-handoff.cjs')
const REAL_SID = 'f838a308-836d-4cb6-97eb-7b9018fb27d2'
function cwdCtx(mutate) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'mcproof-cwd-'))
  const root = path.join(d, 'run'); const txDir = path.join(d, 'tx'); fs.mkdirSync(txDir); fs.mkdirSync(path.join(root, 'fixtures'), { recursive: true, mode: 0o700 }); fs.chmodSync(root, 0o700)
  const run = 'e60281aca7af'
  const w = (n, o) => fs.writeFileSync(path.join(root, n), typeof o === 'string' ? o : JSON.stringify(o), { mode: 0o600 })
  w('ARM', { schema: P.ARM_SCHEMA, run_id: run, armed_at: '2026-12-14T19:57:08.882Z' })
  w('fixtures/proof-1.txt', `RUN=${run}\nTOKEN=1f86454de8b8a1df\n`); w('fixtures/proof-2.txt', `RUN=${run}\nTOKEN=0123456789abcdef\n`)
  w('sent-1.json', { run_id: run, n: 1, nonce: '819602036ebf', at: '2026-12-14T19:57:09.964Z', session_id: REAL_SID })
  let lines = fs.readFileSync(path.join(__dirname, 'fixtures', 'real-proof1-cwd-20261215.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l))
  if (mutate) lines = mutate(lines)
  const tx = path.join(txDir, REAL_SID + '.jsonl'); fs.writeFileSync(tx, lines.map((x) => JSON.stringify(x)).join('\n') + '\n')
  const sent = []; const now = Date.parse('2026-12-14T19:58:30.000Z')
  return { root, lines, sent, step: () => P.step({ root, txDir, now: () => now, log: () => {}, notify: (p) => sent.push(p) }) }
}
const OTHER_CWD = '/home/bestconsulting/mc-channels-proof-20261215/scripts/mc-channel-proof'

test('실측 재현(cwd): 장전 전 과거 격리 cwd 기록이 있어도 장전 이후 채널·Read·DONE 이 mission-control 이면 1 완료 → 2 를 1회 발송', () => {
  const c = cwdCtx()
  assert.ok(c.lines.some((e) => e.type === 'user' && e.cwd === OTHER_CWD), '실측: 과거 cwd 기록 포함')
  assert.equal(H.verifyTarget(c.lines, { route: 'MC_DESKTOP', session_id: REAL_SID }), 'target-cwd-mismatch', '공용 검사로는 막힘(이번 HELD 재현)')
  assert.equal(P.verifyTargetScoped(c.lines, Date.parse('2026-12-14T19:57:08.882Z')), null)
  const r = c.step(); assert.equal(r.state, 'done', JSON.stringify(r))
  assert.equal(c.step().state, 'sent'); assert.equal(c.sent.length, 1); assert.equal(c.sent[0].meta.task, 'MC_CHANNEL_PROOF_2')
})

test('이번 건의 다른 cwd 는 계속 차단: 장전 이후 대화 레코드 하나라도 다른 cwd → target-cwd-mismatch, 2 미발송', () => {
  const at = (lines, pred) => lines.findIndex(pred)
  const variants = [
    (L) => { const i = at(L, (e) => e.type === 'assistant' && e.cwd === P.MC_CWD); L[i] = { ...L[i], cwd: OTHER_CWD }; return L }, // 현재 작업 레코드
    (L) => { const i = at(L, (e) => P.isChannelRecord(e)); L[i] = { ...L[i], cwd: OTHER_CWD }; return L }, // 채널 레코드 자체
    (L) => { const i = at(L, (e) => P.isChannelRecord(e)); const p = L.find((e) => e.type === 'assistant' && e.cwd === OTHER_CWD); L.splice(i + 1, 0, { ...p, uuid: 'cccccccc-0000-4000-8000-000000000000', timestamp: '2026-12-14T19:57:20.000Z', message: { role: 'assistant', content: [{ type: 'text', text: '...' }] } }); return L },
  ]
  for (const v of variants) { const c = cwdCtx(v); const r = c.step(); assert.equal(r.reason, '1:target-cwd-mismatch'); assert.equal(r.verdict, 'HELD'); assert.equal(c.sent.length, 0) }
  const n = cwdCtx((L) => { for (const e of L) if (e.type === 'custom-title' || e.type === 'agent-name') { e.customTitle = e.customTitle && 'OTHER'; e.agentName = e.agentName && 'OTHER' } return L })
  assert.equal(n.step().reason, '1:target-name-mismatch')
})

test('첫 주입 전 지정 세션: 없음=대기, 둘=HELD, 이름이 바뀐 세션·오래된 세션 제외, 마지막 cwd 다르면 대기 — 모두 발송 0, 하나면 sent-1 에 세션 고정', () => {
  const mk = (sessions) => {
    const c = ctx(); fs.rmSync(path.join(c.txDir, SID + '.jsonl'))
    for (const s of sessions) fs.writeFileSync(path.join(c.txDir, s.sid + '.jsonl'), s.recs.map((x) => JSON.stringify({ sessionId: s.sid, ...x })).join('\n') + '\n')
    return c
  }
  const iso = (ms) => new Date(ms).toISOString(); const nowish = Date.now() - 4 * 60 * 1000
  const live = (sid, name, cwd, ts) => ({ sid, recs: [{ type: 'custom-title', customTitle: name }, { type: 'user', cwd: cwd || P.MC_CWD, timestamp: iso(ts || nowish), message: { content: 'x' } }] })
  const S2 = '22222222-2222-4333-8444-555555555555'
  const none = mk([]); assert.equal(none.step().reason, '1:target-none')
  const two = mk([live(SID, 'MC_DESKTOP'), live(S2, 'MC_DESKTOP')]); const r2 = two.step(); assert.equal(r2.verdict, 'HELD'); assert.equal(r2.reason, '1:target-ambiguous')
  const renamed = mk([{ sid: SID, recs: [...live(SID, 'MC_DESKTOP').recs, { type: 'custom-title', customTitle: 'OTHER' }] }]); assert.equal(renamed.step().reason, '1:target-none')
  const stale = mk([live(SID, 'MC_DESKTOP', null, nowish - 2 * P.LIMITS.TARGET_RECENT_MS)]); assert.equal(stale.step().reason, '1:target-none')
  const elsewhere = mk([live(SID, 'MC_DESKTOP', OTHER_CWD)]); assert.equal(elsewhere.step().reason, '1:target-cwd-not-current')
  for (const c of [none, two, renamed, stale, elsewhere]) { assert.equal(c.sent.length, 0); assert.ok(!fs.existsSync(path.join(c.root, 'sent-1.json'))) }
  const one = mk([live(SID, 'MC_DESKTOP'), live(S2, 'OTHER')]); assert.equal(one.step().state, 'sent')
  assert.equal(JSON.parse(fs.readFileSync(path.join(one.root, 'sent-1.json'), 'utf8')).session_id, SID)
})

test('지정 세션 고정: 고정된 세션이 아닌 다른 MC_DESKTOP 세션에 주입·완료되면 session-changed HELD', () => {
  const c = ctx(); c.step(); const o = '99999999-2222-4333-8444-555555555555'
  c.add({ type: 'custom-title', customTitle: 'MC_DESKTOP' }, o); c.inject(1, o); c.read(); c.say(P.doneLine(1, c.token(1)), o)
  const r = c.step(); assert.equal(r.verdict, 'HELD'); assert.equal(r.reason, '1:session-changed'); assert.equal(c.sent.length, 1)
})
