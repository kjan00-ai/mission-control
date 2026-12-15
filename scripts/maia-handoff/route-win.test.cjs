'use strict'
// MC-LOCAL-AIV-MD-1755 시험: 활성 경로(MC_QUEUE_ROUTE)별 로컬 자동 배정 사슬. 같은 시험을
//   - WSL(posix): 기본 MC_DESKTOP (가짜 /proc)
//   - Windows node.exe: MC_QUEUE_ROUTE=AIV_DESKTOP / MD_DESKTOP (진짜 pid = 이 시험 프로세스, 진짜 이름 있는 파이프, 진짜 NTFS 임시 폴더, 실제 작업 폴더 HEAD 커밋 읽기)
// 로 돌린다. 실제 세션·운영 run·승인·원장은 건드리지 않는다(모두 임시 폴더). 선행 커밋 확인만 실제 작업 폴더에서 git cat-file -e(읽기 전용).
const test = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const net = require('net')
const crypto = require('crypto')
const { spawnSync } = require('child_process')
const { PassThrough } = require('stream')
const RP = require('./route-profile.cjs').active
const H = require('./visible-handoff.cjs')
const C = require('./channel-delivery.cjs')
const LA = require('./local-auto.cjs')
const L = require('./live-runner.cjs')

const KINDS = { MC_DESKTOP: 'mc-docs-read-v1', AIV_DESKTOP: 'aiv-docs-read-v1', MD_DESKTOP: 'md-docs-read-v1', BC_DESKTOP: 'bc-docs-read-v1', SF_DESKTOP: 'sf-docs-read-v1' } // MAIA-ALLROUTES-2310: BC·SF
const KIND = KINDS[RP.route]
const CWD = RP.cwd
const SID = 'f838a308-836d-4cb6-97eb-7b9018fb27d2'
const PPID = RP.win ? process.pid : 36787
const REPO = RP.win ? CWD : path.resolve(__dirname, '..', '..')
const COMMIT = spawnSync('git', ['-C', REPO, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout.trim()
const PRE = 'AIVMD-1755-PRE'
const ID1 = 'MC-LIVE-20261215T090000-aaaaaa'
const ID2 = 'MC-LIVE-20261215T090100-bbbbbb'
const BIG = 2147483000
const iso = (ms) => new Date(ms).toISOString()
const rid = (p) => p + crypto.randomBytes(8).toString('hex')
const LIVE = new Set(); const PIPES = new Set()
test.afterEach(() => { for (const i of LIVE) { try { i.end() } catch (e) {} } LIVE.clear(); for (const p of PIPES) { try { p.close() } catch (e) {} } PIPES.clear() })
const listen = (name) => new Promise((res, rej) => { const s = net.createServer(); s.on('error', rej); s.listen('\\\\.\\pipe\\' + name, () => { PIPES.add(s); res(s) }) })

async function world() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'mcq-rw-'))
  const base = path.join(d, 'base'); const sessions = path.join(d, 'sessions'); const tx = path.join(d, 'tx'); const appr = path.join(d, 'appr'); const trustDir = path.join(d, 'trust')
  for (const x of [base, sessions, tx, path.join(appr, 'links'), trustDir]) fs.mkdirSync(x, { recursive: true, mode: 0o700 })
  const kp = crypto.generateKeyPairSync('ed25519'); const fpr = C.spkiFpr(kp.publicKey); const trustKey = path.join(trustDir, 'k.pem')
  fs.writeFileSync(trustKey, kp.publicKey.export({ type: 'spki', format: 'pem' }), { mode: 0o600 })
  fs.writeFileSync(path.join(base, 'handoff-target.json'), JSON.stringify({ schema: H.TARGET_SCHEMA, route: RP.route, session_id: SID }), { mode: 0o600 })
  let proc; let pipe = null; const reg = { pid: PPID, sessionId: SID, cwd: CWD, kind: 'interactive', name: RP.route, status: 'idle' }
  if (RP.win) {
    const pn = 'LOCAL\\cc-msg-' + crypto.randomBytes(16).toString('hex'); pipe = await listen(pn)
    Object.assign(reg, { procStart: '134417480997574465', pidDomain: 'win32:' + RP.host, messagingSocketPath: '\\\\.\\pipe\\' + pn }); proc = RP.PIPE_DIR
  } else {
    proc = path.join(d, 'proc'); fs.mkdirSync(path.join(proc, String(PPID)), { recursive: true })
    reg.procStart = '444215'; fs.writeFileSync(path.join(proc, String(PPID), 'stat'), `${PPID} (claude) S ` + Array.from({ length: 19 }, (_, i) => (i === 18 ? '444215' : '0')).join(' ') + '\n')
  }
  const writeReg = (o) => fs.writeFileSync(path.join(sessions, PPID + '.json'), JSON.stringify({ ...reg, ...(o || {}) }))
  writeReg()
  let now = Date.parse('2026-12-15T09:00:00Z')
  const entries = []
  const write = () => fs.writeFileSync(path.join(tx, SID + '.jsonl'), entries.map((e) => JSON.stringify(e)).join('\n') + '\n')
  const add = (e) => { entries.push({ sessionId: SID, cwd: CWD, timestamp: iso(now), uuid: rid('u'), ...e }); write(); return entries[entries.length - 1] }
  add({ type: 'custom-title', customTitle: RP.route }); add({ type: 'assistant', message: { id: rid('msg_'), stop_reason: 'end_turn', content: [{ type: 'text', text: '대기' }] } })
  now += 60000
  const request = (id) => {
    const r = { schema: C.VREQ_SCHEMA, project: RP.project, request_id: id, kind: KIND, spec_sha: C.visibleSpecSha(KIND), created_at: iso(now - 60000), expires_at: iso(now + 2 * 3600 * 1000) }
    r.request_sha = C.vreqSha(r); fs.mkdirSync(C.vpaths(base).queue, { recursive: true }); fs.writeFileSync(path.join(C.vpaths(base).queue, id + '.json'), JSON.stringify(r), { mode: 0o600 }); return r
  }
  const approve = (r) => {
    const a = { schema: C.VAPP_SCHEMA, request_id: r.request_id, kind: r.kind, spec_sha: r.spec_sha, request_sha: r.request_sha, project: RP.project, route: RP.route, session_id: SID, approved_at: iso(now - 30000), expires_at: iso(now + 3600 * 1000), key_fpr: fpr }
    a.sig = crypto.sign(null, C.vappPayload(a), kp.privateKey).toString('base64'); fs.writeFileSync(path.join(appr, r.request_id + '.json'), JSON.stringify(a), { mode: 0o600 }); return a
  }
  const link2 = (r, pred, o) => {
    const k = { schema: LA.LINK2_SCHEMA, project: RP.project, route: RP.route, session_id: SID, predecessor_task_id: pred, predecessor_kind: /^MC-LIVE-/.test(pred) ? 'channel-pass' : 'turn-end', successor_request_id: r.request_id, successor_request_sha: r.request_sha,
      approved_at: iso(now - 30000), expires_at: iso(now + 3600 * 1000), key_fpr: fpr, ...(o || {}) }
    k.sig = crypto.sign(null, LA.linkPayload(k), kp.privateKey).toString('base64'); fs.writeFileSync(path.join(appr, 'links', r.request_id + '.json'), JSON.stringify(k), { mode: 0o600 }); return k
  }
  const sent = []
  const server = (extra) => {
    const inp = new PassThrough(); const out = new PassThrough()
    out.on('data', (b) => String(b).split('\n').filter(Boolean).forEach((l) => { const m = JSON.parse(l); if (m.method === 'notifications/claude/channel') sent.push(m.params) }))
    const sv = C.serve({ in: inp, out, exitOnEnd: false, pollMs: BIG, enabled: true, base, approvalDir: appr, trustKey, trustFpr: fpr, ppid: PPID, sessionsDir: sessions, procDir: proc, txDir: tx, now: () => now,
      fire: (x) => LA.localAutoTick({ ...x, repoAllow: RP.win ? LA.reposFromEnv('') : LA.reposFromEnv(REPO), ...(extra || {}) }) }) // win32 = 실제 작업 폴더만, posix = MC + 이 저장소
    inp.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }) + '\n'); inp.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n')
    LIVE.add(inp); return sv
  }
  const w = { d, base, appr, sessions, kp, fpr, sent, entries, add, request, approve, link2, server, writeReg, pipe, tick: (ms) => { now += ms }, nowMs: () => now }
  w.owner = (t) => add({ type: 'user', message: { role: 'user', content: t } })
  w.end = (t) => { const a = add({ type: 'assistant', message: { id: rid('msg_'), stop_reason: 'end_turn', content: [{ type: 'text', text: t }] } }); add({ type: 'system', subtype: 'stop_hook_summary', isSidechain: false, preventedContinuation: false, parentUuid: a.uuid }) }
  w.tool = (name, input, result) => { const tid = rid('toolu_'); add({ type: 'assistant', message: { id: rid('msg_'), stop_reason: 'tool_use', content: [{ type: 'tool_use', id: tid, name, input }] } }); add({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: tid, content: result || 'ok', ...(result === 'ERR' ? { is_error: true } : {}) }] } }) }
  w.predecessor = () => { w.owner(`[워렌 배정] [${PRE}] 확인`); w.tool('Bash', { command: 'git rev-parse HEAD' }); w.end(`완료\nMAIA-TASK-END ${PRE} ${COMMIT}`); now += C.LIMITS.QUIET_MS + 1000 }
  w.inject = (p) => add({ type: 'user', isMeta: true, origin: { kind: 'channel', server: 'mc-queue' }, message: { role: 'user', content: `<channel source="mc-queue" request="${p.meta.request}">\n${p.content}\n</channel>` } })
  w.stops = () => { const dd = LA.apaths(base).stops; try { return Object.fromEntries(fs.readdirSync(dd).map((n) => [n.slice(0, -5), JSON.parse(fs.readFileSync(path.join(dd, n), 'utf8')).reason])) } catch (e) { return {} } }
  w.nonce = (id) => JSON.parse(fs.readFileSync(path.join(base, 'handoff', 'claims', id + '.json'), 'utf8')).nonce
  w.toolStart = (id) => { try { return JSON.parse(fs.readFileSync(path.join(LA.apaths(base).toolStarts, id + '.json'), 'utf8')) } catch (e) { return null } }
  w.chain2 = () => { const r1 = request(ID1); const r2 = request(ID2); approve(r1); approve(r2); link2(r1, PRE); link2(r2, ID1); return [r1, r2] }
  return w
}
// 발송된 1건을 대상 세션이 실제로 수행: 표지 주입 → ACK → (읽기 동작) → DONE → 완료 판정 tick
async function perform(w, s, id, reads, verdict) {
  const p = w.sent.find((x) => x.meta.request === id); assert.ok(p, 'not sent: ' + id)
  w.inject(p); w.add({ type: 'assistant', message: { id: rid('msg_'), content: [{ type: 'text', text: `MAIA-ACK ${id}` }] } })
  w.tick(1000); await s.tick()
  for (const fp of reads || C.VISIBLE_SPECS[KIND].files.map((f) => RP.P.join(CWD, f))) w.tool('Read', { file_path: fp })
  w.end(`MAIA-ACK ${id}\n` + C.doneLine(id, w.nonce(id), verdict || 'PASS')); w.tick(1000)
  const r = await s.tick(); w.tick(C.LIMITS.QUIET_MS + 1000); return r
}
const ids = (w) => w.sent.map((x) => x.meta.request)

test(`[${RP.route}] 경로 고정: 이 경로의 kind 만 켜짐 · 다른 경로 kind 꺼짐 · 승인/연결의 project·route 가 활성 경로`, () => {
  assert.ok(COMMIT && /^[0-9a-f]{40}$/.test(COMMIT), 'commit of ' + REPO)
  for (const [r, k] of Object.entries(KINDS)) assert.strictEqual(C.visibleKindOk(k), r === RP.route, k)
  assert.ok(Object.keys(C.VISIBLE_TASKS).includes(KIND)); assert.deepStrictEqual(Object.keys(H.ROUTES), [RP.route])
  assert.strictEqual(C.VISIBLE_L2_POLICY[KIND], H.POLICY_OFFLINE)
  assert.ok(C.VISIBLE_TASKS[KIND]('X', 'n').includes(CWD))
})

test(`[${RP.route}] 사슬 정상: 선행 턴 전 0 → R1 → 실제 Read 성공 결과로 착수 기록 → R1 PASS 뒤에만 R2 → 끝, 재발송 0`, async () => {
  const w = await world(); w.chain2(); const s = w.server()
  let r = await s.tick(); assert.strictEqual(r.reason, 'awaiting-predecessor'); assert.strictEqual(w.sent.length, 0)
  w.predecessor(); await s.tick(); assert.deepStrictEqual(ids(w), [ID1])
  const msg = w.sent[0].content; assert.ok(msg.startsWith(`[워렌 배정] ${ID1}\n`), msg.slice(0, 60)); assert.ok(msg.includes(`사전 승인된 ${RP.project} 사슬 작업`)); assert.ok(msg.includes(CWD))
  await s.tick(); assert.deepStrictEqual(ids(w), [ID1])
  r = await perform(w, s, ID1); assert.strictEqual(r.status, 'completed', JSON.stringify(r))
  const ts = w.toolStart(ID1); assert.ok(ts && ts.result_ok === true && ts.tool === 'Read', JSON.stringify(ts))
  assert.strictEqual(C.readCompletion(w.base, ID1).rec.verdict, 'PASS')
  await s.tick(); assert.deepStrictEqual(ids(w), [ID1, ID2])
  await perform(w, s, ID2); await s.tick(); await s.tick()
  assert.deepStrictEqual(ids(w), [ID1, ID2]); assert.deepStrictEqual(w.stops(), {})
})

test(`[${RP.route}] 경로 경계: 다른 폴더 Read → OUT-OF-SCOPE · 착수 기록 0 · R2 predecessor-not-pass 정지`, async () => {
  const w = await world(); w.chain2(); const s = w.server(); w.predecessor(); await s.tick()
  const other = RP.win ? (RP.route === 'AIV_DESKTOP' ? 'D:\\Projects\\Ai-Insight\\ModuCare\\package.json' : 'D:\\Projects\\Ai-Insight\\AIV-SYSTEM\\AGENTS.md') : '/etc/hostname'
  await perform(w, s, ID1, [other]); await s.tick()
  assert.strictEqual(C.readCompletion(w.base, ID1).rec.verdict, 'OUT-OF-SCOPE'); assert.strictEqual(w.toolStart(ID1), null)
  assert.deepStrictEqual(ids(w), [ID1]); assert.strictEqual(w.stops()[ID2], 'predecessor-not-pass')
})

test(`[${RP.route}] 부분 읽기 → PASS-UNVERIFIED(다음 0) · Read 오류 결과 → 착수 기록 0`, async () => {
  const w = await world(); w.chain2(); const s = w.server(); w.predecessor(); await s.tick()
  await perform(w, s, ID1, [RP.P.join(CWD, C.VISIBLE_SPECS[KIND].files[0])]); await s.tick()
  assert.strictEqual(C.readCompletion(w.base, ID1).rec.verdict, 'PASS-UNVERIFIED'); assert.deepStrictEqual(ids(w), [ID1])
  const w2 = await world(); w2.chain2(); const s2 = w2.server(); w2.predecessor(); await s2.tick()
  const p = w2.sent[0]; w2.inject(p); w2.add({ type: 'assistant', message: { id: rid('msg_'), content: [{ type: 'text', text: `MAIA-ACK ${ID1}` }] } }); w2.tick(1000); await s2.tick()
  w2.tool('Read', { file_path: RP.P.join(CWD, C.VISIBLE_SPECS[KIND].files[0]) }, 'ERR'); await s2.tick()
  assert.strictEqual(w2.toolStart(ID1), null)
})

test(`[${RP.route}] 대표님 직접 입력 우선: 선행 완료 뒤 입력 → owner-intervened 정지·발송 0`, async () => {
  const w = await world(); w.chain2(); const s = w.server(); w.predecessor()
  w.owner('잠깐'); w.end('네'); w.tick(C.LIMITS.QUIET_MS + 1000)
  await s.tick(); assert.deepStrictEqual(ids(w), []); assert.strictEqual(w.stops()[ID1], 'owner-intervened')
})

test(`[${RP.route}] L2 보류: kind 정책이 offline 아니면 l2-required 정지·발송 0`, async () => {
  const w = await world(); w.chain2(); const s = w.server({ l2Policy: { [KIND]: H.POLICY_L2 } }); w.predecessor()
  await s.tick(); assert.deepStrictEqual(ids(w), []); assert.strictEqual(w.stops()[ID1], 'l2-required')
})

test(`[${RP.route}] 중복 0: 서버 2개 동시 tick 에도 R1 1회`, async () => {
  const w = await world(); w.chain2(); const a = w.server(); const b = w.server(); w.predecessor()
  await Promise.all([a.tick(), b.tick()]); await a.tick(); await b.tick()
  assert.strictEqual(ids(w).filter((x) => x === ID1).length, 1)
})

test(`[${RP.route}] 세션 증거: 등록 파일의 프로세스 증거가 어긋나면 발송 0(대조군 = 정상 발송)`, async () => {
  const bad = RP.win ? [{ pidDomain: 'win32:other-pc' }, { messagingSocketPath: '\\\\.\\pipe\\LOCAL\\cc-msg-' + '0'.repeat(32) }, { procStart: 'abc' }, { pid: 4 }] : [{ procStart: '1' }]
  for (const o of bad) {
    const w = await world(); w.chain2(); w.writeReg(o); const s = w.server(); w.predecessor()
    await s.tick(); assert.deepStrictEqual(ids(w), [], JSON.stringify(o))
  }
  const w = await world(); w.chain2(); const s = w.server(); w.predecessor(); await s.tick(); assert.deepStrictEqual(ids(w), [ID1])
})

if (RP.win) {
  test('[win32] 세션 파이프가 사라지면(세션 종료) 같은 pid 라도 stale — 발송 0', async () => {
    const w = await world(); w.chain2(); const s = w.server(); w.predecessor()
    await new Promise((r) => w.pipe.close(r)); PIPES.delete(w.pipe)
    await s.tick(); assert.deepStrictEqual(ids(w), [])
    assert.strictEqual(C.readRegistry(w.sessions, RP.PIPE_DIR, PPID).err, 'registry-stale-pid')
  })
  test('[win32] 재분석 지점: 정션 경유 승인 폴더·신뢰 파일 = untrusted · 직접 경로 대조군 = 정상', async () => {
    const w = await world()
    const j = path.join(w.d, 'appr-j'); fs.symlinkSync(w.appr, j, 'junction')
    assert.strictEqual(C.approvalDirErr(j, w.base), 'approval-dir-untrusted'); assert.strictEqual(C.approvalDirErr(w.appr, w.base), null)
    const f = path.join(w.appr, 'x.json'); fs.writeFileSync(f, '{}')
    assert.ok(C.readTrusted(path.join(j, 'x.json'), 100).err); assert.strictEqual(C.readTrusted(f, 100).raw, '{}')
  })
  test('[win32] 내구 기록: 디렉터리 fsync 없이도 배타 생성·재생성 거부·존재 재확인', async () => {
    const w = await world(); const f = path.join(w.d, 'dur', 'a.json')
    assert.deepStrictEqual(L.createDurable(f, { a: 1 }), { ok: true, created: true }); assert.deepStrictEqual(L.createDurable(f, { a: 2 }), { ok: true, created: false })
    assert.strictEqual(JSON.parse(fs.readFileSync(f, 'utf8')).a, 1)
  })
}

test(`[${RP.route}] 연결 범위: 다른 프로젝트·경로로 서명된 연결 = link-scope 정지·발송 0(대조군 = 정상 발송)`, async () => {
  const other = RP.route === 'MC_DESKTOP' ? { project: 'AIV', route: 'AIV_DESKTOP' } : { project: 'MC', route: 'MC_DESKTOP' }
  for (const o of [other, { project: other.project }, { route: other.route }]) {
    const w = await world(); const r1 = w.request(ID1); w.approve(r1); w.link2(r1, PRE, o); const s = w.server(); w.predecessor()
    await s.tick(); assert.deepStrictEqual(ids(w), [], JSON.stringify(o)); assert.strictEqual(w.stops()[ID1], 'link-scope')
  }
})
