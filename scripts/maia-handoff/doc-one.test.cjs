'use strict'
// MC-DOC-ONE-CAND-2234 시험: 임시 키·임시 저장소·합성 트랜스크립트만. 실제 채널·키·원장 접근 없음.
const test = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const crypto = require('crypto')
const { spawnSync } = require('child_process')
const C = require('./channel-delivery.cjs')
const H = require('./visible-handoff.cjs')
const D = require('./doc-one.cjs')

const SID = 'f838a308-836d-4cb6-97eb-7b9018fb27d2'
const SID_OLD = '99999999-2222-4333-8444-555555555555'
const MC = H.ROUTES.MC_DESKTOP.cwd
const PRE = 'MC-DOC-ONE-2234-PRE'
const ID = 'MC-DOC-20261215T140000-abcdef'
const NONCE = '0123456789ab'
const iso = (ms) => new Date(ms).toISOString()
const rid = (p) => p + crypto.randomBytes(6).toString('hex')
const git = (repo, ...a) => spawnSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { encoding: 'utf8' })

function world(opt) {
  opt = opt || {}
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'mcdoc-'))
  const base = path.join(d, 'base'); const appr = path.join(d, 'appr'); const tx = path.join(d, 'tx'); const repo = path.join(d, 'repo')
  for (const x of [base, path.join(appr, 'doc-one'), tx, repo]) fs.mkdirSync(x, { recursive: true, mode: 0o700 })
  git(repo, 'init', '-q'); fs.writeFileSync(path.join(repo, 'README.md'), 'x\n'); git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'init')
  const COMMIT = git(repo, 'rev-parse', 'HEAD').stdout.trim()
  const kp = crypto.generateKeyPairSync('ed25519'); const trust = { key: kp.publicKey, fpr: C.spkiFpr(kp.publicKey) }
  let now = Date.parse('2026-12-15T14:00:00Z')
  const entries = []
  const write = () => { const by = {}; for (const e of entries) (by[e.sessionId] = by[e.sessionId] || []).push(JSON.stringify(e)); for (const s of Object.keys(by)) fs.writeFileSync(path.join(tx, s + '.jsonl'), by[s].join('\n') + '\n') }
  const add = (e, sid) => { entries.push({ sessionId: sid || SID, cwd: MC, timestamp: iso(now), uuid: rid('u'), ...e }); write(); now += 1000; return entries[entries.length - 1] }
  const w = { d, base, appr, tx, repo, COMMIT, trust, kp, entries, add, delivered: [] }
  w.now = () => now; w.adv = (ms) => { now += ms }
  w.owner = (t, sid) => add({ type: 'user', message: { role: 'user', content: t } }, sid)
  w.end = (t, sid) => { const a = add({ type: 'assistant', message: { id: rid('msg_'), stop_reason: 'end_turn', content: [{ type: 'text', text: t }] } }, sid); add({ type: 'system', subtype: 'stop_hook_summary', isSidechain: false, preventedContinuation: false, parentUuid: a.uuid }, sid) }
  w.tool = (name, input, result) => { const tid = rid('toolu_'); add({ type: 'assistant', message: { id: rid('msg_'), stop_reason: 'tool_use', content: [{ type: 'tool_use', id: tid, name, input }] } }); add({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: tid, content: 'ok', ...(result || {}) }] } }); return tid }
  w.channel = (text) => add({ type: 'user', isMeta: true, origin: { kind: 'channel', server: C.SERVER }, message: { role: 'user', content: `<channel source="${C.SERVER}" request="${ID}">\n${text}\n</channel>` } })
  add({ type: 'custom-title', customTitle: 'MC_DESKTOP' })
  w.end('대기')
  // 선행 작업 실제 완료(같은 세션 MAIA-TASK-END + stop_hook_summary)
  w.predecessor = () => { w.owner(`[워렌 배정] [${PRE}] 선행 작업`); w.tool('Read', { file_path: path.join(repo, 'README.md') }); w.end(`완료\nMAIA-TASK-END ${PRE} ${COMMIT}`) }
  w.approve = (f, key) => { const a = D.signApproval({ request_id: ID, nonce: NONCE, predecessor_task_id: PRE, session_id: SID, repo, approved_at: iso(now - 5000), expires_at: iso(now + 3600 * 1000), ...(f || {}) }, key || kp.privateKey, trust); fs.writeFileSync(path.join(appr, 'doc-one', a.request_id + '.json'), JSON.stringify(a)); return a }
  // 경계 훅 등록(격리 설정 파일 — 실제 Claude 설정 아님)
  w.hookSettings = path.join(d, 'settings.json')
  fs.writeFileSync(w.hookSettings, JSON.stringify({ hooks: { PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: D.gateCommand(base, fs.realpathSync(repo)) }] }] } }))
  w.o = (x) => ({ base, approvalDir: appr, trust, repo, target: { session_id: SID }, txDir: tx, now: w.now, hookSettings: w.hookSettings, deliver: async (t) => { w.delivered.push(t); if (opt.deliverHook) opt.deliverHook(t); return { ok: true } }, ...(x || {}) })
  // 실제 작업 수행 흉내: 전달 레코드 → Read(착수) → Write(고정 경로) → 완료 줄
  w.work = (o) => {
    o = o || {}; const out = path.join(repo, D.outputRelFor(ID))
    const body = o.body || `# ${ID}\n\n본문\n\n${D.docEndLine(ID, NONCE)}\n`
    w.channel(w.delivered[0])
    w.tool('Read', { file_path: path.join(repo, 'README.md') })
    if (o.beforeWrite) o.beforeWrite()
    fs.mkdirSync(path.dirname(o.writePath || out), { recursive: true }); fs.writeFileSync(o.writePath || out, o.diskBody || body)
    w.tool('Write', { file_path: o.writePath || out, content: body })
    if (o.extra) o.extra()
    w.end(`작성 완료\n${D.doneLine(ID, NONCE)}`)
  }
  return w
}
const stopOf = (w, id) => { try { return JSON.parse(fs.readFileSync(path.join(D.dpaths(w.base).stops, (id || ID) + '.json'), 'utf8')).reason } catch (e) { return null } }

test('유효 1회: 선행 완료 → 1회 전달 → 착수 기록 → 문서 실물 PASS, 재전달 0', async () => {
  const w = world(); w.predecessor(); w.approve()
  const r1 = await D.tick(w.o()); assert.strictEqual(r1.status, 'sent', JSON.stringify(r1))
  assert.strictEqual(w.delivered.length, 1); assert.ok(w.delivered[0].includes(D.handoffMarker(ID, NONCE)))
  assert.strictEqual((await D.tick(w.o())).status, 'awaiting-start'); assert.strictEqual(w.delivered.length, 1)
  w.work()
  const r2 = await D.tick(w.o()); assert.strictEqual(r2.status, 'completed'); assert.strictEqual(r2.verdict, 'PASS', JSON.stringify(r2))
  const st = JSON.parse(fs.readFileSync(path.join(D.dpaths(w.base).starts, ID + '.json'), 'utf8')); assert.strictEqual(st.tool, 'Read')
  const doc = fs.readFileSync(path.join(w.repo, D.outputRelFor(ID)), 'utf8'); assert.ok(doc.startsWith('# ' + ID))
  const r3 = await D.tick(w.o()); assert.strictEqual(r3.status, 'idle'); assert.strictEqual(w.delivered.length, 1) // 완료 뒤 재전달 0
})

test('무승인·위조·mock 형식·다른 키 = 전달 0', async () => {
  const w = world(); w.predecessor()
  assert.strictEqual((await D.tick(w.o())).status, 'idle') // 승인 파일 없음
  const a = w.approve(); const forged = { ...a, predecessor_task_id: 'OTHER' } // 서명 뒤 필드 변조
  fs.writeFileSync(path.join(w.appr, 'doc-one', ID + '.json'), JSON.stringify(forged))
  await D.tick(w.o()); assert.strictEqual(stopOf(w), 'approval-sig-invalid'); assert.strictEqual(w.delivered.length, 0)
  const w2 = world(); w2.predecessor()
  fs.writeFileSync(path.join(w2.appr, 'doc-one', ID + '.json'), JSON.stringify({ request_id: ID, status: 'approved', approval_ref: 'mock-x' })) // next-link mock 형식
  await D.tick(w2.o()); assert.strictEqual(stopOf(w2), 'approval-invalid'); assert.strictEqual(w2.delivered.length, 0)
  const w3 = world(); w3.predecessor(); const other = crypto.generateKeyPairSync('ed25519')
  assert.throws(() => w3.approve({}, other.privateKey), /signer-not-pinned/)
  const fake = { ...w3.approve(), key_fpr: C.spkiFpr(other.publicKey) }; fake.sig = crypto.sign(null, Buffer.from('x'), other.privateKey).toString('base64')
  fs.writeFileSync(path.join(w3.appr, 'doc-one', ID + '.json'), JSON.stringify(fake))
  await D.tick(w3.o()); assert.strictEqual(stopOf(w3), 'approval-key-untrusted'); assert.strictEqual(w3.delivered.length, 0)
})

test('낡은 세션·만료·철회·저장소 불일치 = 전달 0', async () => {
  const w = world(); w.predecessor(); w.approve({ session_id: SID_OLD })
  await D.tick(w.o()); assert.strictEqual(stopOf(w), 'session-mismatch'); assert.strictEqual(w.delivered.length, 0)
  const w2 = world(); w2.predecessor(); w2.approve(); w2.adv(2 * 3600 * 1000)
  await D.tick(w2.o()); assert.strictEqual(stopOf(w2), 'approval-expired')
  const w3 = world(); w3.predecessor(); w3.approve(); assert.deepStrictEqual(D.revoke(w3.o(), ID, w3.now()), { ok: true })
  await D.tick(w3.o()); assert.strictEqual(stopOf(w3), 'revoked'); assert.strictEqual(w3.delivered.length, 0)
  const w4 = world(); w4.predecessor(); w4.approve({ repo: w.repo })
  await D.tick(w4.o()); assert.strictEqual(stopOf(w4), 'approval-repo-mismatch')
})

test('선행 미완료 = 대기, 대표님 사용 중 = 보류, 완료 뒤 대표님 입력 = 정지', async () => {
  const w = world(); w.approve()
  const r = await D.tick(w.o()); assert.strictEqual(r.reason, 'awaiting-predecessor'); assert.strictEqual(stopOf(w), null)
  w.predecessor(); w.owner('대표님 직접 지시')
  await D.tick(w.o()); assert.strictEqual(stopOf(w), 'owner-intervened'); assert.strictEqual(w.delivered.length, 0)
  // 세션 턴 진행 중(대표님 입력 없이 도구 대기): 기록 없이 보류, 끝나면 전달
  const w2 = world(); w2.predecessor(); w2.approve()
  w2.add({ type: 'assistant', message: { id: rid('msg_'), stop_reason: 'tool_use', content: [{ type: 'tool_use', id: rid('toolu_'), name: 'Read', input: {} }] } })
  const h = await D.tick(w2.o()); assert.strictEqual(h.reason, 'session-busy'); assert.strictEqual(stopOf(w2), null); assert.strictEqual(w2.delivered.length, 0)
})

test('중복·재기동: 동시 tick 1회만, 전달 기록 전 끊김 = 재전달 0', async () => {
  const w = world(); w.predecessor(); w.approve()
  const [a, b] = await Promise.all([D.tick(w.o()), D.tick(w.o())])
  assert.strictEqual([a.status, b.status].filter((s) => s === 'sent').length, 1); assert.strictEqual(w.delivered.length, 1)
  // 검사와 배타 생성 사이에 다른 인스턴스가 먼저 발사 기록을 만든 경우 = 전달 0
  const wr = world(); wr.predecessor(); wr.approve()
  const LR = require('./live-runner.cjs'); const orig = LR.createDurable
  LR.createDurable = (f, rec, hf) => { if (f.includes(path.sep + 'fired' + path.sep)) { orig(f, { request_id: ID, by: 'other' }, hf) } return orig(f, rec, hf) }
  let rr; try { rr = await D.tick(wr.o()) } finally { LR.createDurable = orig }
  assert.strictEqual(rr.reason, 'concurrent-fire'); assert.strictEqual(wr.delivered.length, 0)
  const w2 = world(); w2.predecessor(); w2.approve()
  const r = await D.tick(w2.o({ deliver: async () => { throw new Error('crash') } })); assert.strictEqual(r.reason, 'delivery-failed')
  await D.tick(w2.o()); assert.strictEqual(w2.delivered.length, 0) // 재기동 뒤에도 재전달 없음
  const w3 = world(); w3.predecessor(); w3.approve()
  fs.mkdirSync(D.dpaths(w3.base).fired, { recursive: true }); fs.writeFileSync(path.join(D.dpaths(w3.base).fired, ID + '.json'), JSON.stringify({ decision: 'fire', request_id: ID, deliver_by_real: Date.now() - 1 })) // 발송 결정만 있고 기한 지나도록 전달 기록 없음
  await D.tick(w3.o()); assert.strictEqual(stopOf(w3), 'delivery-unconfirmed'); assert.strictEqual(w3.delivered.length, 0)
})

test('경계: 다른 경로 Write·명령·저장소 다른 변경·문서 계약 위반 = FAIL', async () => {
  const cases = [
    ['out-of-boundary:Write', (w) => ({ writePath: path.join(w.repo, 'docs', 'other.md') })],
    ['out-of-boundary:Bash', (w) => ({ extra: () => w.tool('Bash', { command: 'touch x' }) })],
    ['repo-changed-outside-output', (w) => ({ beforeWrite: () => fs.writeFileSync(path.join(w.repo, 'side.txt'), 'x') })],
    ['file-content-contract', () => ({ body: '# wrong\n' })],
    ['file-differs-from-write', () => ({ diskBody: `# ${ID}\n변조\n${D.docEndLine(ID, NONCE)}\n` })],
  ]
  for (const [want, mk] of cases) {
    const w = world(); w.predecessor(); w.approve(); await D.tick(w.o()); w.work(mk(w))
    const r = await D.tick(w.o()); assert.strictEqual(r.verdict, 'FAIL', want); assert.strictEqual(r.reason, want)
  }
})

test('L2 필요: 통과 전 완료 기록 없음, 통과 뒤 PASS', async () => {
  const w = world(); w.predecessor(); w.approve({ l2_policy: 'require-l2' }); await D.tick(w.o()); w.work()
  assert.strictEqual((await D.tick(w.o())).status, 'awaiting-l2')
  assert.strictEqual(fs.existsSync(path.join(D.dpaths(w.base).completions, ID + '.json')), false)
  let seen = null
  const r = await D.tick(w.o({ l2Pass: (x) => { seen = x; return true } })); assert.strictEqual(r.verdict, 'PASS'); assert.strictEqual(seen.request_id, ID)
})

test('실행 전 경계 판정(toolGate): 진행 중이면 고정 경로 밖 Write·Bash 거부', async () => {
  const w = world(); w.predecessor(); w.approve(); await D.tick(w.o())
  const out = path.join(fs.realpathSync(w.repo), D.outputRelFor(ID))
  assert.strictEqual(D.toolGate(w.o(), { name: 'Write', input: { file_path: out, content: 'x' } }).allow, true)
  assert.strictEqual(D.toolGate(w.o(), { name: 'Write', input: { file_path: out + '.bak', content: 'x' } }).allow, false)
  assert.strictEqual(D.toolGate(w.o(), { name: 'Bash', input: { command: 'ls' } }).allow, false)
  assert.strictEqual(D.toolGate(w.o(), { name: 'Read', input: { file_path: '/etc/passwd' } }).allow, false)
})

// ---- MC-DOC-ONE-HARDEN-2247 회귀 ----
const LR = require('./live-runner.cjs')
const LA = require('./local-auto.cjs')
const firedPath = (w) => path.join(D.dpaths(w.base).fired, ID + '.json')

test('철회↔발송 경합: 같은 결정 파일 하나 — 어느 순서든 한쪽만 성공', async () => {
  // 발송 쪽 배타 생성 직전에 철회가 끼어듦 → 철회 성공, 전달 0
  const w = world(); w.predecessor(); w.approve()
  const orig = LR.createDurable; let rv = null
  LR.createDurable = (f, rec, hf) => { if (f === firedPath(w) && rec.decision === 'fire' && !rv) rv = D.revoke(w.o(), ID, w.now()); return orig(f, rec, hf) }
  let r; try { r = await D.tick(w.o()) } finally { LR.createDurable = orig }
  assert.deepStrictEqual(rv, { ok: true }); assert.strictEqual(r.reason, 'revoked'); assert.strictEqual(w.delivered.length, 0)
  await D.tick(w.o()); assert.strictEqual(stopOf(w), 'revoked'); assert.strictEqual(w.delivered.length, 0)
  // 발송 결정 뒤 철회 → 철회 실패, 전달 1
  const w2 = world(); w2.predecessor(); w2.approve()
  let rv2 = null
  const w2o = w2.o({ deliver: async (t) => { rv2 = D.revoke(w2.o(), ID, w2.now()); w2.delivered.push(t); return { ok: true } } })
  assert.strictEqual((await D.tick(w2o)).status, 'sent'); assert.deepStrictEqual(rv2, { ok: false, reason: 'revoke-too-late' }); assert.strictEqual(w2.delivered.length, 1)
})

test('전달 진행 중인 결정을 후속 tick 이 재기동 손실로 오판하지 않음', async () => {
  const w = world(); w.predecessor(); w.approve()
  let release; const gate = new Promise((res) => { release = res })
  const p1 = D.tick(w.o({ deliver: async (t) => { await gate; w.delivered.push(t); return { ok: true } } }))
  await new Promise((res) => setImmediate(res))
  const mid = await D.tick(w.o()); assert.strictEqual(mid.status, 'delivering'); assert.strictEqual(stopOf(w), null)
  release(); assert.strictEqual((await p1).status, 'sent'); assert.strictEqual(w.delivered.length, 1)
  assert.strictEqual((await D.tick(w.o())).status, 'awaiting-start'); assert.strictEqual(stopOf(w), null)
})

test('교차 종류: 가시 읽기 큐가 열려 있으면 보류, 문서 작업이 열려 있으면 local-auto 가 고르지 않음', async () => {
  const w = world(); w.predecessor(); w.approve()
  const fd = LA.apaths(w.base).fired; fs.mkdirSync(fd, { recursive: true }); fs.writeFileSync(path.join(fd, 'MC-LIVE-20261215T140000-aaaaaa.json'), '{}')
  const r = await D.tick(w.o()); assert.strictEqual(r.reason, 'other-kind-active'); assert.strictEqual(w.delivered.length, 0); assert.strictEqual(fs.existsSync(firedPath(w)), false)
  const w2 = world(); w2.predecessor(); w2.approve(); assert.strictEqual((await D.tick(w2.o())).status, 'sent')
  assert.deepStrictEqual(LA.linkedSelect({ base: w2.base, approvalDir: w2.appr }, { session_id: SID }, w2.now()), { reason: 'other-kind-active' })
})

test('경계 판단 불가 = 거부, 발송 전 경계 활성 증거 없음 = 기록 없이 보류', async () => {
  const w = world(); w.predecessor(); w.approve(); await D.tick(w.o())
  fs.writeFileSync(firedPath(w), '{not json')
  assert.deepStrictEqual(D.toolGate(w.o(), { name: 'Read', input: { file_path: path.join(w.repo, 'README.md') } }), { allow: false, reason: 'state-unknown' })
  const cmd = D.gateCommand(w.base, fs.realpathSync(w.repo))
  assert.strictEqual(spawnSync('/bin/sh', ['-c', cmd], { input: JSON.stringify({ tool_name: 'Read', tool_input: { file_path: path.join(w.repo, 'README.md') } }) }).status, 2) // 훅 실행 경로도 거부
  assert.strictEqual(spawnSync('/bin/sh', ['-c', cmd], { input: 'garbage' }).status, 2)
  for (const [want, set] of [['boundary-settings-missing', () => null], ['boundary-not-registered', (x) => { fs.writeFileSync(x, JSON.stringify({ hooks: { PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: 'true' }] }] } })); return x }]]) {
    const v = world(); v.predecessor(); v.approve()
    const r = await D.tick(v.o({ hookSettings: set(v.hookSettings) })); assert.strictEqual(r.reason, want); assert.strictEqual(v.delivered.length, 0); assert.strictEqual(fs.existsSync(path.join(D.dpaths(v.base).fired, ID + '.json')), false)
  }
})

// 격리 수송 하네스: 실제 채널 서버(serve, MCP stdio 를 PassThrough 로) → 완료 → 제약 확인 → 1건 전달 → 훅을 거친 첫 도구 착수 → 실물 검증
test('하네스: serve 경유 완료→제약→전달→훅 경유 착수→실물 PASS (재전달 0)', async () => {
  const { PassThrough } = require('stream')
  const w = world(); const PPID = 36787
  const sessions = path.join(w.d, 'sessions'); const proc = path.join(w.d, 'proc')
  fs.mkdirSync(sessions, { recursive: true }); fs.mkdirSync(path.join(proc, String(PPID)), { recursive: true })
  fs.writeFileSync(path.join(sessions, PPID + '.json'), JSON.stringify({ pid: PPID, sessionId: SID, cwd: MC, procStart: '444215', kind: 'interactive', name: 'MC_DESKTOP', status: 'idle' }))
  fs.writeFileSync(path.join(proc, String(PPID), 'stat'), `${PPID} (claude) S ` + Array.from({ length: 19 }, (_, i) => (i === 18 ? '444215' : '0')).join(' ') + '\n')
  fs.writeFileSync(path.join(w.base, 'handoff-target.json'), JSON.stringify({ schema: H.TARGET_SCHEMA, route: 'MC_DESKTOP', session_id: SID }), { mode: 0o600 })
  const trustDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcdoc-trust-')); const trustKey = path.join(trustDir, 'k.pem')
  fs.writeFileSync(trustKey, w.kp.publicKey.export({ type: 'spki', format: 'pem' }), { mode: 0o600 })
  fs.chmodSync(w.appr, 0o700)
  const sent = []; const inp = new PassThrough(); const out = new PassThrough()
  out.on('data', (b) => String(b).split('\n').filter(Boolean).forEach((l) => { const m = JSON.parse(l); if (m.method === 'notifications/claude/channel') sent.push(m.params) }))
  const sv = C.serve({ in: inp, out, exitOnEnd: false, pollMs: 2147483000, enabled: true, base: w.base, approvalDir: w.appr, trustKey, trustFpr: w.trust.fpr, ppid: PPID, sessionsDir: sessions, procDir: proc, txDir: w.tx, now: w.now,
    fire: (x) => D.serveFire(x, { repo: w.repo, hookSettings: w.hookSettings }) })
  inp.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }) + '\n'); inp.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n')
  await new Promise((res) => setImmediate(res))
  try {
    // 승인은 있으나 선행 미완료 → 전달 0
    w.approve(); assert.strictEqual((await sv.tick()).reason, 'awaiting-predecessor'); assert.strictEqual(sent.length, 0)
    // 선행 실제 완료 → 제약 확인 → 1건 전달(채널 알림)
    w.predecessor()
    const r1 = await sv.tick(); assert.strictEqual(r1.status, 'sent', JSON.stringify(r1)); assert.strictEqual(sent.length, 1)
    assert.strictEqual(sent[0].meta.request, ID); assert.ok(sent[0].content.split('\n').includes(D.handoffMarker(ID, NONCE)))
    // Claude Code 쪽 흉내: 알림 → 채널 레코드, 도구마다 등록된 훅 명령을 실제 실행해 허용된 것만 수행
    w.add({ type: 'user', isMeta: true, origin: { kind: 'channel', server: C.SERVER }, message: { role: 'user', content: `<channel source="${C.SERVER}" request="${ID}">\n${sent[0].content}\n</channel>` } })
    const settings = JSON.parse(fs.readFileSync(w.hookSettings, 'utf8')); const hookCmd = settings.hooks.PreToolUse[0].hooks[0].command
    const hook = (name, input) => spawnSync('/bin/sh', ['-c', hookCmd], { input: JSON.stringify({ tool_name: name, tool_input: input }) }).status
    const out1 = path.join(w.repo, D.outputRelFor(ID))
    assert.strictEqual(hook('Bash', { command: 'touch /tmp/x' }), 2) // 진행 중 경계 밖 = 실행 전 거부
    assert.strictEqual(hook('Write', { file_path: path.join(w.repo, 'other.md'), content: 'x' }), 2)
    assert.strictEqual(hook('Read', { file_path: path.join(w.repo, 'README.md') }), 0)
    w.tool('Read', { file_path: path.join(w.repo, 'README.md') }, { content: fs.readFileSync(path.join(w.repo, 'README.md'), 'utf8') })
    assert.strictEqual((await sv.tick()).status, 'started')
    const st = JSON.parse(fs.readFileSync(path.join(D.dpaths(w.base).starts, ID + '.json'), 'utf8')); assert.strictEqual(st.tool, 'Read')
    const body = `# ${ID}\n\n연결 현황 정리\n\n${D.docEndLine(ID, NONCE)}\n`
    assert.strictEqual(hook('Write', { file_path: out1, content: body }), 0)
    fs.mkdirSync(path.dirname(out1), { recursive: true }); fs.writeFileSync(out1, body); w.tool('Write', { file_path: out1, content: body })
    w.end(`작성 완료\n${D.doneLine(ID, NONCE)}`)
    const r2 = await sv.tick(); assert.strictEqual(r2.status, 'completed'); assert.strictEqual(r2.verdict, 'PASS', JSON.stringify(r2))
    assert.strictEqual(fs.readFileSync(out1, 'utf8'), body)
    assert.strictEqual(hook('Bash', { command: 'true' }), 0) // 작업이 닫히면 경계 해제
    await sv.tick(); assert.strictEqual(sent.length, 1) // 재전달 0
  } finally { inp.end() }
})

// ================= MAIA-A4 v2(사양 v0.6 §2.11) =================
const X = require('./delegation.cjs')
const TS = require('./fixtures/a4-test-signer.cjs')
const LG = require('./ledger.cjs')
const IS = require('./issuer.cjs')
const PM = require('./permit.cjs')
const sha256 = (t) => crypto.createHash('sha256').update(t).digest('hex')
const utc = (ms) => new Date(ms).toISOString().slice(0, 19) + 'Z'
// 선행 완료 뒤 v2 체인 준비. 완료 턴 끝(ID·시각) 을 트랜스크립트에서 읽어 둔다.
function v2world(opt) {
  opt = opt || {}; const w = world(); w.predecessor()
  const endE = [...w.entries].reverse().find((e) => e.type === 'assistant' && JSON.stringify(e.message.content).includes('MAIA-TASK-END'))
  w.tc = utc(Date.parse(endE.timestamp)); w.endUuid = endE.uuid; w.tcMs = Date.parse(w.tc)
  w.c = TS.chain(); w.rr = fs.realpathSync(w.repo)
  w.dRaw = w.c.delegation({ repo: w.rr, issued_at: iso(w.tcMs - 3600e3), expires_at: iso(w.tcMs + 6 * 86400e3), ...(opt.d || {}) })
  w.revs = opt.revs || []
  w.dv = () => X.verifyDelegation(w.dRaw, { rootFpr: w.c.rootFpr, rev: X.verifyRevocations(w.c.revocations([]), w.c.rootFpr, null), now: w.now() })
  w.v2 = () => ({ rootFpr: w.c.rootFpr, delegationRaw: w.dRaw, revEntries: w.c.revocations(w.revs) })
  fs.mkdirSync(path.join(w.appr, 'doc-one-v2'), { recursive: true, mode: 0o700 })
  w.approve2 = (f, id) => {
    id = id || ID; const ap = w.now() - 5000; const dv = w.dv(); assert.ok(dv.ok, dv.reason)
    const a = { approved_at: iso(ap), candidate_id: 'CAND-1', candidate_list_sha: 'a'.repeat(64), delegation_id: dv.d.delegation_id, delegation_sha: dv.sha,
      expires_at: iso(ap + 3600e3), issuer_seq: 1, key_fpr: w.c.subFpr, kind: D.SPEC.kind, l2_policy: 'none', nonce: NONCE, output_rel: D.outputRelFor(id),
      predecessor_commit: w.COMMIT, predecessor_completed_at: w.tc, predecessor_end_uuid: w.endUuid, predecessor_task_id: PRE, project: D.SPEC.project, repo: w.rr,
      request_id: id, route: D.SPEC.route, session_id: SID, signal_id: 'MC-SIG-1', spec_sha: D.SPEC_SHA, text_sha: sha256(D.renderText(id, NONCE)), ...(f || {}) }
    const raw = w.c.approve(a); fs.writeFileSync(path.join(w.appr, 'doc-one-v2', id + '.json'), raw); return JSON.parse(raw)
  }
  // U27(사양 v0.7 §2.5A): 교환 폴더 + 모의 관리기(실제 원장·issuer.cjs·시험 Kp). 채널은 허가 없이 주입하지 않는다.
  w.ex = path.join(w.d, IS.EX_NAME); w.ledger = LG.openLedger(path.join(w.d, 'ledger'), { now: w.now })
  w.hookSettings2 = path.join(w.d, 'settings-v2.json') // v2 판정표 모드 명령(--a4 --appr)을 등록한 격리 설정
  fs.writeFileSync(w.hookSettings2, JSON.stringify({ hooks: { PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: D.gateCommand(w.base, w.rr, undefined, undefined, undefined, { exDir: w.ex, approvalDir: w.appr }) }] }] } }))
  w.o2 = (x) => w.o({ trust: undefined, v2: w.v2(), a4: { exDir: w.ex }, hookSettings: w.hookSettings2, ...(x || {}) })
  w.issuer = () => { if (!w._is) w._is = IS.createIssuer({ ledger: w.ledger, ex: w.ex, project: 'MC', subPriv: w.c.KP.privateKey, now: w.now }); return w._is }
  // 관리기 1주기: 요청이 있으면 (예약·발급이 아직이면 해 두고) 허가 발급. 반환 = handleRequest 결과들
  w.mgr = (opt2) => {
    const P = IS.exPaths(w.ex); let names = []; try { names = fs.readdirSync(P.requests).filter((n) => n.endsWith('.json')) } catch (e) { return [] }
    return names.map((n) => {
      const id = n.slice(0, -5); const raw = fs.readFileSync(path.join(P.requests, n), 'utf8')
      const ap = JSON.parse(fs.readFileSync(path.join(w.appr, 'doc-one-v2', id + '.json'), 'utf8'))
      if (!w.ledger.snapshot().st.tasks.has(id)) {
        const rv = w.ledger.reserve({ task_id: id, delegation_id: ap.delegation_id, sub_key_fpr: w.c.subFpr, signal_id: ap.signal_id, return_comment_id: 'C1', subject_kind: 'mc-doc-one-v1', subject_id: 'SUBJ-' + id.slice(-6), max_tasks: 20, max_tasks_per_day: 10 }); assert.ok(rv.ok, rv.reason)
        const iv = w.ledger.issue(id, X.digest(X.DOMAIN.aDigest, X.A_FIELDS, ap), ap.expires_at); assert.ok(iv.ok, iv.reason)
      }
      return (opt2 && opt2.handle ? opt2.handle : (r, a) => w.issuer().handleRequest(r, a, ap.delegation_id))(raw, ap)
    })
  }
  return w
}
// v2 tick: 요청 게시 → 관리기 허가 → 다시 tick(소비·주입). 첫 결과가 awaiting-permit 일 때만 관리기를 돌린다.
async function tick2(w, o) { const r = await D.tick(o); if (r.status === 'held' && r.reason === 'awaiting-permit') { w.mgr(); return D.tick(o) } return r }

test('v2 정상: 완료 1시간 뒤 승인 → 1회 전달(결정 기록 v=2) → 착수 → 문서 PASS', async () => {
  const w = v2world(); w.adv(3600e3); w.approve2()
  const r = await tick2(w, w.o2()); assert.strictEqual(r.status, 'sent', JSON.stringify(r)); assert.strictEqual(w.delivered.length, 1)
  const f = JSON.parse(fs.readFileSync(path.join(D.dpaths(w.base).fired, ID + '.json'), 'utf8')); assert.strictEqual(f.v, 2)
  w.work(); const r2 = await tick2(w, w.o2()); assert.strictEqual(r2.verdict, 'PASS', JSON.stringify(r2))
})
test('v2 지연 반환(예약 폴백 2h50m)·72h 경계: 72h−1분 통과, 72h+1분 영구 정지', async () => {
  const a = v2world(); a.adv(2 * 3600e3 + 50 * 60e3); a.approve2(); assert.strictEqual((await tick2(a, a.o2())).status, 'sent')
  const b = v2world(); b.adv(72 * 3600e3 - 60e3); b.approve2(); assert.strictEqual((await tick2(b, b.o2())).status, 'sent')
  const c = v2world(); c.adv(72 * 3600e3 + 65e3); c.approve2(); const r = await tick2(c, c.o2())
  assert.strictEqual(c.delivered.length, 0); assert.strictEqual(stopOf(c), 'v2-a-completion-stale', JSON.stringify(r))
})
test('v2 승인이 완료보다 앞섬·비정규 시각 = 영구 정지, 전달 0', async () => {
  const a = v2world(); a.adv(3600e3); a.approve2({ approved_at: iso(a.tcMs - 5 * 60e3) }); await tick2(a, a.o2())
  assert.strictEqual(a.delivered.length, 0); assert.strictEqual(stopOf(a), 'v2-a-before-completion')
  const b = v2world(); b.adv(3600e3); b.approve2({ predecessor_completed_at: iso(b.tcMs) }); await tick2(b, b.o2()) // 밀리초 포함
  assert.strictEqual(b.delivered.length, 0); assert.strictEqual(stopOf(b), 'v2-a-completed-at-form')
})
test('v2 선행 완료 결합: 턴 끝 ID·커밋·시각 하나라도 다르면 정지, 완료 자체가 없으면 정지', async () => {
  for (const f of [{ predecessor_end_uuid: 'other-turn-uuid' }, { predecessor_commit: 'f'.repeat(40) }, { predecessor_completed_at: null }]) {
    const w = v2world(); w.adv(3600e3); if (f.predecessor_completed_at === null) f.predecessor_completed_at = utc(w.tcMs + 1000)
    w.approve2(f); await tick2(w, w.o2())
    assert.strictEqual(w.delivered.length, 0, JSON.stringify(f)); assert.match(String(stopOf(w)), /^predecessor-binding-(mismatch|missing)/, JSON.stringify(f) + ' ' + stopOf(w))
  }
  const w = v2world(); w.adv(3600e3); w.approve2({ predecessor_task_id: 'MC-DOC-ONE-2234-NEVER' }); await tick2(w, w.o2())
  assert.strictEqual(w.delivered.length, 0); assert.match(String(stopOf(w)), /^predecessor-binding-missing/)
})
test('v2 전달 창: 승인 기산 20분 — 19분 통과, 21분 정지, 보류 중 창 만료도 정지', async () => {
  const a = v2world(); a.adv(3600e3); a.approve2({ approved_at: iso(a.now() - 19 * 60e3) }); assert.strictEqual((await tick2(a, a.o2())).status, 'sent')
  const b = v2world(); b.adv(3600e3); b.approve2({ approved_at: iso(b.now() - 21 * 60e3) }); await tick2(b, b.o2()); assert.strictEqual(stopOf(b), 'dispatch-window-expired'); assert.strictEqual(b.delivered.length, 0)
  const c = v2world(); c.adv(3600e3); c.approve2()
  c.add({ type: 'assistant', message: { id: rid('msg_'), stop_reason: 'tool_use', content: [{ type: 'tool_use', id: rid('toolu_'), name: 'Read', input: { file_path: path.join(c.repo, 'README.md') } }] } }) // 턴 진행 중
  assert.strictEqual((await tick2(c, c.o2())).reason, 'session-busy'); assert.strictEqual(stopOf(c), null)
  c.adv(21 * 60e3); await tick2(c, c.o2()); assert.strictEqual(stopOf(c), 'dispatch-window-expired'); assert.strictEqual(c.delivered.length, 0)
})
test('v2 대표 개입(완료 뒤 대표 입력) = 정지', async () => {
  const w = v2world(); w.adv(3600e3); w.owner('다른 일 해 줘'); w.end('네'); w.approve2(); await tick2(w, w.o2())
  assert.strictEqual(w.delivered.length, 0); assert.strictEqual(stopOf(w), 'owner-intervened')
})
test('v2 철회: 위임·하위 키 철회 = 영구 정지, 철회 원장 위조 = 보류(기록 없음), 전달 0', async () => {
  const a = v2world({ revs: [['delegation', 'D-MC-TEST-01']] }); a.adv(3600e3); a.approve2(); await tick2(a, a.o2())
  assert.strictEqual(a.delivered.length, 0); assert.strictEqual(stopOf(a), 'v2-d-revoked')
  const b = v2world(); b.revs = [['sub-key', b.c.subFpr]]; b.adv(3600e3); b.approve2(); await tick2(b, b.o2()); assert.strictEqual(stopOf(b), 'v2-d-sub-key-revoked')
  const c = v2world(); c.adv(3600e3); c.approve2(); const v2 = c.v2(); v2.revEntries = TS.chain().revocations([['delegation', 'x-1']]) // 다른 루트가 서명
  const r = await tick2(c, c.o2({ v2 })); assert.strictEqual(c.delivered.length, 0); assert.strictEqual(stopOf(c), null); assert.strictEqual(r.status, 'idle'); assert.match(r.skipped[0].reason, /^v2-rev-/)
})
test('v2 위임 범위: 다른 하위 키 서명·다른 종류·다른 저장소 = 정지, 전달 0', async () => {
  const a = v2world(); a.adv(3600e3); const ap = a.approve2(); const other = crypto.generateKeyPairSync('ed25519')
  fs.writeFileSync(path.join(a.appr, 'doc-one-v2', ID + '.json'), a.c.approve({ ...ap, sig: undefined }, other.privateKey)); await tick2(a, a.o2())
  assert.strictEqual(a.delivered.length, 0); assert.strictEqual(stopOf(a), 'v2-a-sig-invalid')
  const b = v2world(); b.adv(3600e3); b.approve2({ route: 'BC_DESKTOP' }); await tick2(b, b.o2()); assert.strictEqual(stopOf(b), 'v2-a-scope-project'); assert.strictEqual(b.delivered.length, 0)
  const e = v2world(); e.adv(3600e3); e.approve2({ repo: e.d }); await tick2(e, e.o2()); assert.strictEqual(stopOf(e), 'v2-a-scope-repo'); assert.strictEqual(e.delivered.length, 0)
  const c = v2world(); c.adv(3600e3); c.approve2({ spec_sha: 'e'.repeat(64) }); await tick2(c, c.o2()); assert.strictEqual(stopOf(c), 'approval-spec-mismatch')
})
test('v2·v1 승인 폴더 분리: v2 모드는 v1 승인을, v1 모드는 v2 승인을 읽지 않는다(정지 기록도 없음)', async () => {
  const w = v2world(); w.adv(3600e3); w.approve() // v1 승인만
  const r = await tick2(w, w.o2()); assert.strictEqual(r.reason, 'no-eligible'); assert.strictEqual(stopOf(w), null); assert.strictEqual(w.delivered.length, 0)
  const u = v2world(); u.adv(3600e3); u.approve2() // v2 승인만, v1 모드로
  fs.rmSync(path.join(u.appr, 'doc-one'), { recursive: true }); const r2 = await D.tick(u.o()); assert.strictEqual(r2.reason, 'no-approval'); assert.strictEqual(stopOf(u), null)
})
test('v2 발송 뒤 승인 파일 변조 = 정지(approval-changed-after-fire)', async () => {
  const w = v2world(); w.adv(3600e3); const ap = w.approve2(); assert.strictEqual((await tick2(w, w.o2())).status, 'sent')
  fs.writeFileSync(path.join(w.appr, 'doc-one-v2', ID + '.json'), JSON.stringify({ ...ap, candidate_id: 'CAND-2' })); w.work()
  await tick2(w, w.o2()); assert.strictEqual(stopOf(w), 'approval-changed-after-fire')
})
test('v2 설정 적재(loadV2): 루트 지문 고정 파일·위임서·연속 철회만', () => {
  const w = v2world(); const fprFile = path.join(w.d, 'root.fpr'); const a4 = D.a4Dir(w.appr)
  assert.strictEqual(D.loadV2(w.appr, path.join(w.d, 'none.fpr')).reason, 'root-fpr-unpinned')
  fs.writeFileSync(fprFile, 'not-hex\n'); assert.strictEqual(D.loadV2(w.appr, fprFile).reason, 'root-fpr-unpinned')
  fs.writeFileSync(fprFile, w.c.rootFpr + '\n'); assert.strictEqual(D.loadV2(w.appr, fprFile).reason, 'delegation-missing')
  fs.mkdirSync(path.join(a4, 'revocations'), { recursive: true }); fs.writeFileSync(path.join(a4, 'delegation.json'), w.dRaw)
  const ok = D.loadV2(w.appr, fprFile); assert.ok(ok.v2, ok.reason); assert.strictEqual(ok.v2.rootFpr, w.c.rootFpr); assert.deepStrictEqual(ok.v2.revEntries, [])
  const revs = w.c.revocations([['delegation', 'x-1'], ['delegation', 'x-2']])
  fs.writeFileSync(path.join(a4, 'revocations', '000001.json'), revs[0]); fs.writeFileSync(path.join(a4, 'revocations', '000003.json'), revs[1])
  assert.strictEqual(D.loadV2(w.appr, fprFile).reason, 'revocations-gap')
  fs.renameSync(path.join(a4, 'revocations', '000003.json'), path.join(a4, 'revocations', '000002.json')); assert.strictEqual(D.loadV2(w.appr, fprFile).v2.revEntries.length, 2)
  assert.strictEqual(D.ROOT_FPR_FILE, path.join(__dirname, 'a4-root.fpr')) // 설치본 고정 위치(환경변수 아님)
})
test('종류 표 단일 출처: delegation KINDS 산출 폴더 = doc-one 고정 사양표(MC·BC·SF)', () => {
  for (const [route, k] of [['MC_DESKTOP', 'mc-doc-one-v1'], ['BC_DESKTOP', 'bc-doc-one-v1'], ['SF_DESKTOP', 'sf-doc-one-v1']]) assert.strictEqual(X.KINDS[k].out_dir_rel, D.DOC_TABLE[route].out_dir_rel, route)
})

// ---- 코드 L2(4단계) 지적 반영 시험 ----
test('착수 창(§2.11-5): 전달 뒤 15분이 지나 첫 도구 = 착수 아님 정지, 메시지만 받고 도구 없이 15분 = 정지', async () => {
  const a = v2world(); a.adv(3600e3); a.approve2(); assert.strictEqual((await tick2(a, a.o2())).status, 'sent')
  a.channel(a.delivered[0]); a.adv(16 * 60e3); a.tool('Read', { file_path: path.join(a.repo, 'README.md') })
  await tick2(a, a.o2()); assert.strictEqual(stopOf(a), 'start-timeout')
  const b = v2world(); b.adv(3600e3); b.approve2(); await tick2(b, b.o2()); b.channel(b.delivered[0])
  b.adv(14 * 60e3); assert.strictEqual((await tick2(b, b.o2())).status, 'awaiting-start'); assert.strictEqual(stopOf(b), null)
  b.adv(2 * 60e3); await tick2(b, b.o2()); assert.strictEqual(stopOf(b), 'start-timeout')
  const c = v2world(); c.adv(3600e3); c.approve2(); await tick2(c, c.o2()); c.adv(14 * 60e3); c.work() // 창 안 착수 = 정상
  assert.strictEqual((await tick2(c, c.o2())).verdict, 'PASS')
})
test('발사 직전 기한 재확인: tick 도중 20분 창을 넘기면 전달 0·정지', async () => {
  const w = v2world(); w.adv(3600e3); const T = w.now(); w.approve2({ approved_at: iso(T - 19 * 60e3 - 30e3) })
  let calls = 0; const late = () => (calls++ === 0 ? T : T + 60e3) // 첫 판정은 19분 30초, 그 뒤 시계는 20분 30초
  const r = await tick2(w, w.o2({ now: late })); assert.strictEqual(w.delivered.length, 0, JSON.stringify(r)); assert.strictEqual(stopOf(w), 'dispatch-window-expired')
})
test('철회 영구 정지는 승인이 묶인 위임·키일 때만: 다른 위임의 철회·위임 만료 = 보류, 승인 자체 만료 뒤 = 영구', async () => {
  const a = v2world({ revs: [['delegation', 'D-MC-TEST-01']] }); a.adv(3600e3); a.approve2({ delegation_id: 'D-MC-OTHER-02' })
  const r = await tick2(a, a.o2()); assert.strictEqual(a.delivered.length, 0); assert.strictEqual(stopOf(a), null); assert.strictEqual(r.skipped[0].reason, 'v2-d-revoked')
  const b = v2world({ d: { expires_at: null } }); b.dRaw = b.c.delegation({ repo: b.rr, issued_at: iso(b.tcMs - 3600e3), expires_at: iso(b.tcMs + 3600e3 + 60e3) })
  b.adv(3600e3); b.approve2(); b.adv(2 * 60e3)
  const r2 = await tick2(b, b.o2()); assert.strictEqual(b.delivered.length, 0); assert.strictEqual(stopOf(b), null); assert.strictEqual(r2.skipped[0].reason, 'v2-d-expired')
  b.adv(3600e3); await tick2(b, b.o2()); assert.strictEqual(stopOf(b), 'approval-expired')
})
test('훅 설정 위치 고정: 프로젝트 .claude 두 곳만(환경변수 경로 없음)', () => {
  assert.deepStrictEqual(D.HOOK_SETTINGS_FOR('/r'), [path.join('/r', '.claude', 'settings.local.json'), path.join('/r', '.claude', 'settings.json')])
  assert.strictEqual(require('./channel-delivery.cjs').DOC_ONE_HOOK_ENV, undefined)
})
test('착수 창 기산 = 실제 수신 시각(코드 L2 r2): 발송 1분 뒤 수신, 수신 14분 30초 뒤 첫 도구 = 정상 착수', async () => {
  const w = v2world(); w.adv(3600e3); w.approve2(); await tick2(w, w.o2()); w.adv(60e3)
  w.channel(w.delivered[0]); w.adv(14 * 60e3 + 30e3); w.tool('Read', { file_path: path.join(w.repo, 'README.md') })
  const r = await tick2(w, w.o2()); assert.strictEqual(stopOf(w), null, JSON.stringify(r)); assert.strictEqual(r.status, 'started')
})
test('훅 등록 판정(gateRegistered): 전체 matcher 의 고정 명령만 — 제한 matcher·다른 명령·형식 오류 = 미등록', () => {
  const cmd = 'node /x/gate.cjs'; const reg = (m, c) => ({ hooks: { PreToolUse: [{ matcher: m, hooks: [{ type: 'command', command: c }] }] } })
  for (const m of ['*', '', undefined]) assert.strictEqual(D.gateRegistered(reg(m, cmd), cmd), true, String(m))
  assert.strictEqual(D.gateRegistered(reg('Bash', cmd), cmd), false); assert.strictEqual(D.gateRegistered(reg('*', cmd + ' '), cmd), false)
  assert.strictEqual(D.gateRegistered(null, cmd), false); assert.strictEqual(D.gateRegistered({ hooks: {} }, cmd), false)
})

// ================= U27 채널 측(사양 v0.7 §2.5A-C·D) =================
const exP = (w) => IS.exPaths(w.ex)
const ls = (d) => { try { return fs.readdirSync(d).filter((n) => n.endsWith('.json')).sort() } catch (e) { return [] } }
test('U27 관리기 없음 = 요청 1개만 내구 게시하고 무한 보류, 주입 0', async () => {
  const w = v2world(); w.adv(3600e3); w.approve2()
  for (let i = 0; i < 3; i++) { const r = await D.tick(w.o2()); assert.strictEqual(r.reason, 'awaiting-permit') }
  assert.strictEqual(w.delivered.length, 0); assert.deepStrictEqual(ls(exP(w).requests), [ID + '.json'])
  const q = JSON.parse(fs.readFileSync(path.join(exP(w).requests, ID + '.json'), 'utf8')); assert.deepStrictEqual(Object.keys(q), IS.REQ_FIELDS.slice()); assert.match(q.req_nonce, /^[0-9a-f]{32}$/)
  { const r = await D.tick(w.o2({ a4: undefined })); assert.strictEqual(r.status, 'held'); assert.strictEqual(w.delivered.length, 0) } // 교환 폴더 설정 없음 = 보류(경계 명령도 v2 형식과 달라 먼저 걸림)
  { const r = await D.tick(w.o2({ a4: undefined, hookSettings: w.hookSettings })); assert.strictEqual(r.reason, 'a4-exchange-missing'); assert.strictEqual(w.delivered.length, 0) } // v1 명령 경계여도 v2 는 교환 폴더 없이 주입하지 않음
})
test('U27 정상: 요청 → 원장 fired → 상태 → 허가 → 소비 기록(허가 결합) → 주입 1회 → 보고', async () => {
  const w = v2world(); w.adv(3600e3); w.approve2(); const r = await tick2(w, w.o2())
  assert.strictEqual(r.status, 'sent', JSON.stringify(r)); assert.strictEqual(w.delivered.length, 1)
  const rec = JSON.parse(fs.readFileSync(path.join(D.dpaths(w.base).fired, ID + '.json'), 'utf8'))
  const pm = JSON.parse(fs.readFileSync(path.join(exP(w).permits, ID + '.json'), 'utf8'))
  assert.strictEqual(rec.permit_id, pm.permit_id); assert.strictEqual(rec.fired_seq, pm.fired_seq); assert.match(rec.permit_sha, /^[0-9a-f]{64}$/)
  assert.strictEqual(w.ledger.snapshot().st.tasks.get(ID).state, 'fired')
  assert.ok(fs.existsSync(path.join(exP(w).state, 'MC.json'))); assert.deepStrictEqual(ls(exP(w).reports), [ID + '-consumed.json', ID + '-injected.json'])
  assert.strictEqual((await tick2(w, w.o2())).status, 'awaiting-start'); assert.strictEqual(w.delivered.length, 1) // 재주입 없음
  assert.strictEqual(w.mgr()[0].reason, 'permit-exists') // 관리기 재처리 = 허가 재발급 없음
})
test('U27 허가 변조·다른 키·만료·미결 요청 nonce 불일치 = 주입 0(정지)', async () => {
  const bad = async (mut, expect) => {
    const w = v2world(); w.adv(3600e3); w.approve2(); assert.strictEqual((await D.tick(w.o2())).reason, 'awaiting-permit'); w.mgr()
    mut(w); const r = await D.tick(w.o2()); assert.strictEqual(w.delivered.length, 0, JSON.stringify(r)); assert.match(stopOf(w) || '', expect)
  }
  const pf = (w) => path.join(exP(w).permits, ID + '.json')
  const rewrite = (w, f, key) => { const p = JSON.parse(fs.readFileSync(pf(w), 'utf8')); f(p); const s2 = PM.signPermit({ ...p, sig: undefined }, key || w.c.KP.privateKey); fs.writeFileSync(pf(w), X.toJson(PM.P_FIELDS, s2)) }
  await bad((w) => { const p = JSON.parse(fs.readFileSync(pf(w), 'utf8')); p.session_id = 'other'; fs.writeFileSync(pf(w), JSON.stringify(p)) }, /^permit-invalid:p-sig-invalid$/)
  await bad((w) => rewrite(w, () => {}, crypto.generateKeyPairSync('ed25519').privateKey), /^permit-invalid:p-sig-invalid$/)
  await bad((w) => rewrite(w, (p) => { p.req_nonce = '0'.repeat(32) }), /^permit-invalid:p-binding:req_nonce$/)
  await bad((w) => w.adv(3 * 60e3), /^permit-expired$/)
  await bad((w) => { fs.unlinkSync(path.join(exP(w).requests, ID + '.json')) }, /^$/) // 미결 요청 유실 → 새 요청(새 nonce)만 내고 옛 허가는 소비하지 않음
})
test('U27 주입 직전 전사에 같은 표지가 이미 있으면 주입하지 않는다(소비 기록 삭제 대비 이중 방어)', async () => {
  const w = v2world(); w.adv(3600e3); w.approve2(); assert.strictEqual((await D.tick(w.o2())).reason, 'awaiting-permit'); w.mgr()
  const real = w.o2(); const o = { ...real, deliver: async (t) => { w.delivered.push(t); return { ok: true } } }
  w.channel(D.renderText(ID, NONCE)); w.end('대기') // 누군가 이미 주입하고 턴이 끝난 상태(기록이 지워진 재시도 모사)
  const r = await D.tick(o); assert.strictEqual(w.delivered.length, 0, JSON.stringify(r)); assert.strictEqual(stopOf(w), 'marker-already-present')
})
test('U27 소비 기록 뒤 주입 전 종료 모사 → 재시작 tick 은 주입하지 않음(delivery-unconfirmed)', async () => {
  const w = v2world(); w.adv(3600e3); w.approve2(); assert.strictEqual((await D.tick(w.o2())).reason, 'awaiting-permit'); w.mgr()
  const r1 = await D.tick(w.o2({ deliver: () => new Promise(() => {}) })) // 주입이 끝나지 않는 채널(프로세스 정지 모사) — 시한 초과
  assert.strictEqual(r1.status, 'stopped'); assert.strictEqual(w.delivered.length, 0)
  assert.strictEqual((await D.tick(w.o2())).status !== 'sent', true); assert.strictEqual(w.delivered.length, 0)
})
test('U27 철회 체크포인트: 허가가 본 철회 머리가 승인 폴더 체인보다 앞서면 보류, 같으면 올림', async () => {
  const w = v2world(); w.adv(3600e3); w.approve2(); assert.strictEqual((await D.tick(w.o2())).reason, 'awaiting-permit')
  w.mgr({ handle: (raw, ap) => { // 관리기가 철회 1건을 이미 수입한 원장(채널 폴더엔 아직 없음)
    w.ledger.importRevocations({ ok: true, seq: 1, head: 'f'.repeat(64), heads: [X.GENESIS, 'f'.repeat(64)], revokedDelegations: new Set(), revokedKeys: new Set() })
    return w.issuer().handleRequest(raw, ap, ap.delegation_id) } })
  const r = await D.tick(w.o2()); assert.strictEqual(r.reason, 'revocations-behind'); assert.strictEqual(w.delivered.length, 0)
})

// ================= U27 훅 판정표(사양 v0.7 §2.5A-F) =================
async function firedWorld() {
  const w = v2world(); w.adv(3600e3); w.approve2(); const r = await tick2(w, w.o2()); assert.strictEqual(r.status, 'sent', JSON.stringify(r))
  w.g = (tool, sid, x) => D.toolGate({ base: w.base, repo: w.repo, a4: { exDir: w.ex }, approvalDir: w.appr, rootFprFile: w.rootFile, now: w.now, ...(x || {}) }, tool, null, sid)
  w.rootFile = path.join(w.d, 'a4-root.fpr'); fs.writeFileSync(w.rootFile, w.c.rootFpr + '\n')
  fs.mkdirSync(D.a4Dir(w.appr), { recursive: true, mode: 0o700 }); fs.writeFileSync(path.join(D.a4Dir(w.appr), 'delegation.json'), w.dRaw) // 훅은 승인 폴더 a4/ 에서 위임서를 읽는다
  w.read = { name: 'Read', input: { file_path: path.join(w.repo, 'README.md') } }; w.bash = { name: 'Bash', input: { command: 'true' } }
  w.pub = () => { const p = w.issuer().publishState(); assert.ok(p.ok, p.reason) }
  return w
}
test('U27 훅: 9행 화이트리스트·2행 다른 세션 무제한', async () => {
  const w = await firedWorld()
  assert.deepStrictEqual([w.g(w.read, SID).allow, w.g(w.read, SID).row], [true, 9]); assert.deepStrictEqual([w.g(w.bash, SID).allow, w.g(w.bash, SID).row], [false, 9])
  assert.deepStrictEqual([w.g(w.bash, 'other-session').allow, w.g(w.bash, 'other-session').row], [true, 2])
  assert.strictEqual(w.g(w.bash, '').allow, false) // 세션 불명 = 거부
})
test('U27 훅: 게시 없음·신선도 경과·후퇴 = 3행(대상 세션만 거부, 다른 세션 무영향)', async () => {
  const w = await firedWorld(); const sf = path.join(exP(w).state, 'MC.json'); const keep = fs.readFileSync(sf)
  fs.unlinkSync(sf); assert.deepStrictEqual([w.g(w.read, SID).allow, w.g(w.read, SID).row], [false, 3]); assert.strictEqual(w.g(w.bash, 'other-session').allow, true)
  fs.writeFileSync(sf, keep); w.adv(2 * 60e3 + 11e3); assert.strictEqual(w.g(w.read, SID).row, 3); assert.match(w.g(w.read, SID).reason, /s-stale/)
  const w2 = await firedWorld(); const cp = D.readCheckpoint(w2.base) || {}
  fs.writeFileSync(path.join(path.dirname(D.dpaths(w2.base).fired), 'a4-checkpoint.json'), JSON.stringify({ rev_seq: 0, rev_head: X.GENESIS, ...cp, ledger_seq: 999, pub_n: 0 }))
  assert.match(w2.g(w2.read, SID).reason, /s-rollback/)
})
test('U27 훅: 발사 전 게시(ledger_seq < fired_seq) = 4행 거부', async () => {
  const w = await firedWorld(); const rec = JSON.parse(fs.readFileSync(path.join(D.dpaths(w.base).fired, ID + '.json'), 'utf8'))
  const t = w.now(); const s = PM.signState({ project: 'MC', ledger_seq: rec.fired_seq - 1, pub_n: 1, ledger_head: 'c'.repeat(64), rev_seq: 0, rev_head: X.GENESIS, halted: 'no', active: [], at: new Date(t).toISOString(), next_by: new Date(t + 60e3).toISOString() }, w.c.KP.privateKey)
  fs.writeFileSync(path.join(exP(w).state, 'MC.json'), X.toJson(PM.S_FIELDS, s))
  assert.deepStrictEqual([w.g(w.bash, SID).allow, w.g(w.bash, SID).row], [false, 4])
})
test('U27 훅: 실패 미해제 = 8행 전면 거부 → 관리기 해제 게시 뒤 5행 무제한', async () => {
  const w = await firedWorld(); assert.ok(w.ledger.fail(ID, 'start-timeout').ok); w.pub()
  assert.deepStrictEqual([w.g(w.read, SID).allow, w.g(w.read, SID).row], [false, 8]) // 화이트리스트 도구도 거부
  assert.ok(w.ledger.releaseSession(ID, 'turn-end').ok); assert.deepStrictEqual([w.g(w.bash, SID).allow, w.g(w.bash, SID).row], [false, 8]) // 재게시 전 = 여전히 거부
  w.pub(); assert.deepStrictEqual([w.g(w.bash, SID).allow, w.g(w.bash, SID).row], [true, 5])
})
test('U27 훅: 채널 정지 기록 = 8행, 정지(halt) = 7행, 완료 미해제 = 9행 화이트리스트', async () => {
  const a = await firedWorld(); fs.mkdirSync(D.dpaths(a.base).stops, { recursive: true }); fs.writeFileSync(path.join(D.dpaths(a.base).stops, ID + '.json'), '{}')
  assert.strictEqual(a.g(a.read, SID).row, 8); assert.strictEqual(a.g(a.read, SID).allow, false)
  const b = await firedWorld(); b.ledger.halt('test'); b.pub(); assert.deepStrictEqual([b.g(b.read, SID).allow, b.g(b.read, SID).row], [false, 7])
  const c = await firedWorld(); c.ledger.delivered(ID); c.ledger.started(ID); c.ledger.done(ID); c.pub()
  assert.deepStrictEqual([c.g(c.read, SID).allow, c.g(c.bash, SID).allow], [true, false])
})
test('U27 훅: 소비 기록 손상 = 1행 거부, 소비 기록 없이 게시에만 있음 = 게시 작업 경계, 출처 불일치 = 6행', async () => {
  const a = await firedWorld(); const f = path.join(D.dpaths(a.base).fired, ID + '.json'); const keep = fs.readFileSync(f)
  fs.writeFileSync(f, '{"decision":"fire"'); assert.deepStrictEqual([a.g(a.read, SID).allow, a.g(a.read, SID).row], [false, 1])
  fs.unlinkSync(f); assert.deepStrictEqual([a.g(a.read, SID).allow, a.g(a.read, SID).row, a.g(a.bash, SID).allow], [false, 9, false]) // 소비 기록 없음 = 허용 목록 없음 = 전면 거부(더 좁게)
  const j = JSON.parse(keep); j.approval_sha = 'd'.repeat(64); fs.writeFileSync(f, JSON.stringify(j)); assert.deepStrictEqual([a.g(a.read, SID).allow, a.g(a.read, SID).row], [false, 6])
})
test('U27 훅: 실제 훅 프로세스(doc-one-gate.cjs)가 stdin session_id 로 판정 — 인자 한쪽만 있으면 거부', async () => {
  const w = await firedWorld()
  // 실제 진입점은 설치본 고정 루트 지문(a4-root.fpr)을 읽는다 — 시험 사본 폴더에 시험 지문을 둔 사본으로 실행
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-')); const cp = path.join(root, 'maia-handoff'); fs.mkdirSync(cp)
  for (const n of fs.readdirSync(__dirname)) if (n.endsWith('.cjs')) fs.copyFileSync(path.join(__dirname, n), path.join(cp, n))
  fs.cpSync(path.join(__dirname, '..', 'mc-channel-proof'), path.join(root, 'mc-channel-proof'), { recursive: true })
  fs.writeFileSync(path.join(cp, 'a4-root.fpr'), w.c.rootFpr + '\n')
  const run = (payload, args) => { const r = spawnSync(process.execPath, [path.join(cp, 'doc-one-gate.cjs'), ...args], { input: JSON.stringify(payload), encoding: 'utf8' }); if (process.env.GATE_DEBUG) console.log(r.stderr); return r.status }
  // 실제 프로세스는 벽시계를 쓴다 — 위임서(기본값 = 지금 기준 유효)와 같은 원장 상태를 지금 시각으로 다시 서명해 게시(pub_n 증가). 시험 날짜 고정 시계와 무관하게 계속 통과
  fs.writeFileSync(path.join(D.a4Dir(w.appr), 'delegation.json'), w.c.delegation({ repo: w.rr }))
  { const v = w.ledger.stateView(); const t = Date.now(); const s = PM.signState({ project: 'MC', ledger_seq: v.ledger_seq, pub_n: 1000, ledger_head: v.ledger_head, rev_seq: v.rev_seq, rev_head: v.rev_head, halted: 'no', active: v.active, at: new Date(t).toISOString(), next_by: new Date(t + 60e3).toISOString() }, w.c.KP.privateKey)
    fs.writeFileSync(path.join(exP(w).state, 'MC.json'), X.toJson(PM.S_FIELDS, s)) }
  const A = ['--base', w.base, '--repo', w.repo, '--a4', w.ex, '--appr', w.appr]
  assert.strictEqual(run({ session_id: SID, tool_name: 'Bash', tool_input: { command: 'true' } }, A), 2)
  assert.strictEqual(run({ session_id: 'other-session', tool_name: 'Bash', tool_input: { command: 'true' } }, A), 0)
  assert.strictEqual(run({ session_id: SID, tool_name: 'Read', tool_input: { file_path: path.join(w.repo, 'README.md') } }, A), 0)
  assert.strictEqual(run({ session_id: 'other-session', tool_name: 'Bash', tool_input: { command: 'true' } }, A.slice(0, 6)), 2) // --a4 만 있고 --appr 없음
})

test('U27 훅(코드 L2): 다른 세션의 불완전 기록 "{}" 도 1행 거부 — 세션 필터 전에 모양 검사', async () => {
  const w = await firedWorld(); fs.writeFileSync(path.join(D.dpaths(w.base).fired, 'MC-DOC-20261215T000000-ffffff.json'), '{}')
  assert.deepStrictEqual([w.g(w.bash, 'other-session').allow, w.g(w.bash, 'other-session').row], [false, 1])
})
test('U27 훅(코드 L2): 9행은 소비 시 고정한 허용 목록(pathguard)만 — 저장소 안 링크·미추적 파일·Glob·상위 이동 거부', async () => {
  const w = await firedWorld(); const out = fs.mkdtempSync(path.join(os.tmpdir(), 'outside-')); fs.writeFileSync(path.join(out, 'secret.txt'), 'x')
  fs.symlinkSync(out, path.join(w.repo, 'link'))
  fs.writeFileSync(path.join(w.repo, 'untracked.md'), 'u')
  const deny = (t) => assert.strictEqual(w.g(t, SID).allow, false, JSON.stringify(t))
  deny({ name: 'Read', input: { file_path: path.join(w.repo, 'link', 'secret.txt') } })
  deny({ name: 'Read', input: { file_path: path.join(w.repo, 'untracked.md') } })
  deny({ name: 'Glob', input: { path: w.repo, pattern: '../../../../etc/*' } })
  deny({ name: 'Glob', input: { pattern: '*' } })
  deny({ name: 'Grep', input: { pattern: 'x', path: w.repo } }) // 디렉터리 검색 = 거부
  assert.strictEqual(w.g({ name: 'Grep', input: { pattern: 'x', path: path.join(w.repo, 'README.md') } }, SID).allow, true)
  // 허용 목록 파일을 바꾸면(지문 불일치) 거부
  const af = path.join(path.dirname(D.dpaths(w.base).fired), 'allow', ID + '.json'); const keep = fs.readFileSync(af, 'utf8')
  fs.writeFileSync(af, keep.replace('README.md', 'untracked.md')); deny(w.read); fs.writeFileSync(af, keep); assert.strictEqual(w.g(w.read, SID).allow, true)
})
test('U27 체크포인트(코드 L2): 병합은 필드별 최고값 — 늦게 온 낮은 값이 덮지 못함, 훅 관측도 남김', async () => {
  const w = await firedWorld(); assert.strictEqual(D.readCheckpoint(w.base), null) // 철회 없음 = 아직 체크포인트 없음
  w.pub(); w.pub(); assert.strictEqual(w.g(w.read, SID).allow, true); const hi = D.readCheckpoint(w.base)
  const st = JSON.parse(fs.readFileSync(path.join(exP(w).state, 'MC.json'), 'utf8')); assert.deepStrictEqual([hi.ledger_seq, hi.pub_n], [st.ledger_seq, st.pub_n], '훅이 관측 최고값을 남김')
  const cp0 = { ...hi, pub_n: hi.pub_n - 1 }
  assert.strictEqual(D.writeCheckpoint(w.base, { ...cp0 }), true); assert.deepStrictEqual(D.readCheckpoint(w.base), hi) // 낮은 값 쓰기 = 유지
  assert.strictEqual(D.writeCheckpoint(w.base, { ...hi, rev_head: 'e'.repeat(64) }), false) // 같은 seq 다른 머리 = 분기 거부
})
test('U27 훅(코드 L2): 게시의 철회 머리가 승인 폴더 체인과 다르면 3행 거부', async () => {
  const w = await firedWorld(); const v = w.ledger.stateView(); const t = w.now()
  const s = PM.signState({ project: 'MC', ledger_seq: v.ledger_seq, pub_n: 999, ledger_head: v.ledger_head, rev_seq: 0, rev_head: 'b'.repeat(64), halted: 'no', active: v.active, at: new Date(t).toISOString(), next_by: new Date(t + 60e3).toISOString() }, w.c.KP.privateKey)
  fs.writeFileSync(path.join(exP(w).state, 'MC.json'), X.toJson(PM.S_FIELDS, s))
  assert.deepStrictEqual([w.g(w.read, SID).row, w.g(w.read, SID).reason], [3, 'state-state-rev-mismatch'])
})

// ================= U27 변이 생존분 고정(mutate-u27 r1: 7종) =================
async function primed() { const w = v2world(); w.adv(3600e3); w.approve2(); const r = await D.tick(w.o2()); assert.strictEqual(r.reason, 'awaiting-permit'); w.mgr(); return w }
// 소비 기록이 생긴 직후 한 번 끼어드는 시계(t1 호출 = 기록 직후 첫 now())
const afterConsume = (w, fn) => { const f = path.join(D.dpaths(w.base).fired, ID + '.json'); let hit = false; return () => { if (!hit && fs.existsSync(f)) { hit = true; return fn(f) } return w.now() } }
test('U27 변이고정: 소비 기록이 주입 직전에 다른 허가로 바뀌면 consume-record-mismatch, 주입 0', async () => {
  const w = await primed()
  const r = await D.tick(w.o2({ now: afterConsume(w, (f) => { const j = JSON.parse(fs.readFileSync(f, 'utf8')); j.permit_id = 'X'.repeat(8); fs.writeFileSync(f, JSON.stringify(j)); return w.now() }) }))
  assert.deepStrictEqual([r.status, r.reason || r.stop], ['stopped', 'consume-record-mismatch'], JSON.stringify(r)); assert.strictEqual(w.delivered.length, 0)
})
test('U27 변이고정: 관문 통과 뒤 주입 직전에 허가 시한이 지나면 permit-expired, 주입 0', async () => {
  const w = await primed(); const r = await D.tick(w.o2({ now: afterConsume(w, () => w.now() + 3 * 60e3) }))
  assert.deepStrictEqual([r.status, r.reason || r.stop], ['stopped', 'permit-expired'], JSON.stringify(r)); assert.strictEqual(w.delivered.length, 0)
})
test('U27 변이고정: 미결 요청이 다른 세션에 묶여 있으면 request-mismatch, 주입 0', async () => {
  const w = await primed(); const f = path.join(w.ex, 'requests', ID + '.json'); const j = JSON.parse(fs.readFileSync(f, 'utf8')); j.session_id = 'other-session'; fs.writeFileSync(f, JSON.stringify(j))
  const r = await D.tick(w.o2()); assert.deepStrictEqual([r.status, r.reason || r.stop], ['stopped', 'request-mismatch'], JSON.stringify(r)); assert.strictEqual(w.delivered.length, 0)
})
test('U27 변이고정: 교환 폴더 경로가 없거나 상대 경로면 허가 관문 보류(tick 경로는 경계 등록 검사가 먼저 막음 — 관문 자체의 심층 방어)', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-'))
  for (const a4 of [undefined, {}, { exDir: 'rel/ex' }, { exDir: path.join(base, 'ex') }, { exDir: 'rel/maia-a4-exchange' }]) assert.strictEqual(D.permitGate({ base, a4 }, ID, {}, {}, Date.now()).reason, 'a4-exchange-missing')
})
test('U27 변이고정: 철회 체크포인트 상향은 체인 머리와 같을 때만', () => {
  const rev = { heads: ['0'.repeat(64), 'a'.repeat(64)] }
  assert.strictEqual(D.raiseRev(null, rev, 1, 'b'.repeat(64)).reason, 'revocations-behind')
  assert.strictEqual(D.raiseRev(null, rev, 2, 'a'.repeat(64)).reason, 'revocations-behind')
  const ok = D.raiseRev(null, rev, 1, 'a'.repeat(64)); assert.deepStrictEqual([ok.changed, ok.cp.rev_seq, ok.cp.rev_head], [true, 1, 'a'.repeat(64)])
})
test('U27 변이고정: 훅 인자가 상대 경로면 거부(다른 세션도)', async () => {
  const w = await firedWorld(); const gate = path.join(__dirname, 'doc-one-gate.cjs')
  for (const args of [['--a4', w.ex, '--appr', 'rel/appr'], ['--a4', path.join(w.d, 'ex'), '--appr', w.appr]]) { // 상대 경로 · 교환 폴더 이름이 고정값 아님
    const r = spawnSync(process.execPath, [gate, '--base', w.base, '--repo', w.repo, ...args], { input: JSON.stringify({ session_id: 'other-session', tool_name: 'Bash', tool_input: { command: 'true' } }), encoding: 'utf8' })
    assert.strictEqual(r.status, 2, r.stderr)
  }
})
test('U27 변이고정: 허용 목록 파일에 항목을 덧붙이면(지문 불일치) 그 파일도 거부', async () => {
  const w = await firedWorld(); fs.writeFileSync(path.join(w.repo, 'untracked.md'), 'u')
  const af = path.join(path.dirname(D.dpaths(w.base).fired), 'allow', ID + '.json'); const j = JSON.parse(fs.readFileSync(af, 'utf8'))
  j.files.push(['untracked.md', require('crypto').createHash('sha256').update('u').digest('hex')]); fs.writeFileSync(af, JSON.stringify(j))
  assert.strictEqual(w.g({ name: 'Read', input: { file_path: path.join(w.repo, 'untracked.md') } }, SID).allow, false)
})
