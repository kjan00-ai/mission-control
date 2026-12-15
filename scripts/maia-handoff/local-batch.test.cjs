'use strict'
// MC-LOCAL-BATCH-1706 시험: 신규 경로만 — 여러 건을 한 번 등록(턴 표지 → R1, R1 PASS → R2, R2 PASS → R3)하면 각 건의 실제 PASS 완료(완료 원장 + 재검증) 뒤에만 다음 건.
// 기존 local-auto(단건)·channel-delivery 시험은 반복하지 않는다. 자료는 임시 폴더의 합성 기록·합성 키다(local-auto.test 의 세계를 그대로 복사, v2 연결 도우미만 추가).
const test = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const crypto = require('crypto')
const { spawnSync } = require('child_process')
const { PassThrough } = require('stream')
const H = require('./visible-handoff.cjs')
const C = require('./channel-delivery.cjs')
const LA = require('./local-auto.cjs')
const L2K = (pred) => (/^MC-LIVE-/.test(pred) ? 'channel-pass' : 'turn-end')

const SID = 'f838a308-836d-4cb6-97eb-7b9018fb27d2'
const SID2 = '99999999-2222-4333-8444-555555555555'
const PPID = 36787
const MC = H.ROUTES.MC_DESKTOP.cwd
const REPO = path.resolve(__dirname, '..', '..')
const COMMIT = spawnSync('git', ['-C', REPO, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout.trim()
const PRE = 'MC-LOCAL-AUTO-1622-PRE'
const ID1 = 'MC-LIVE-20261215T070000-aaaaaa'
const ID2 = 'MC-LIVE-20261215T070100-bbbbbb'
const KIND = 'mc-docs-read-v1'
const BIG = 2147483000
const iso = (ms) => new Date(ms).toISOString()
const LIVE = new Set()
test.afterEach(() => { for (const i of LIVE) { try { i.end() } catch (e) {} } LIVE.clear() })
const rid = (p) => p + Math.random().toString(16).slice(2)

function world() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'mcla-'))
  const base = path.join(d, 'base'); const sessions = path.join(d, 'sessions'); const proc = path.join(d, 'proc'); const tx = path.join(d, 'tx')
  const appr = fs.mkdtempSync(path.join(os.tmpdir(), 'mcla-appr-'))
  const kp = crypto.generateKeyPairSync('ed25519'); const fpr = C.spkiFpr(kp.publicKey)
  const trustDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcla-trust-')); const trustKey = path.join(trustDir, 'k.pem')
  fs.writeFileSync(trustKey, kp.publicKey.export({ type: 'spki', format: 'pem' }), { mode: 0o600 })
  for (const x of [base, sessions, path.join(proc, String(PPID)), tx, path.join(appr, 'links')]) fs.mkdirSync(x, { recursive: true, mode: 0o700 })
  const setTarget = (sid) => fs.writeFileSync(path.join(base, 'handoff-target.json'), JSON.stringify({ schema: H.TARGET_SCHEMA, route: 'MC_DESKTOP', session_id: sid }), { mode: 0o600 })
  setTarget(SID)
  fs.writeFileSync(path.join(sessions, PPID + '.json'), JSON.stringify({ pid: PPID, sessionId: SID, cwd: MC, procStart: '444215', kind: 'interactive', name: 'MC_DESKTOP', status: 'idle' }))
  fs.writeFileSync(path.join(proc, String(PPID), 'stat'), `${PPID} (claude) S ` + Array.from({ length: 19 }, (_, i) => (i === 18 ? '444215' : '0')).join(' ') + '\n')
  let now = Date.parse('2026-12-15T07:00:00Z')
  const entries = []
  const write = () => fs.writeFileSync(path.join(tx, SID + '.jsonl'), entries.map((e) => JSON.stringify(e)).join('\n') + '\n')
  const add = (e) => { entries.push({ sessionId: SID, cwd: MC, timestamp: iso(now), uuid: rid('u'), ...e }); write(); return entries[entries.length - 1] }
  add({ type: 'custom-title', customTitle: 'MC_DESKTOP' }); add({ type: 'assistant', message: { id: rid('msg_'), stop_reason: 'end_turn', content: [{ type: 'text', text: '대기' }] } })
  now += 60000
  const request = (id, o) => {
    const r = { schema: C.VREQ_SCHEMA, project: 'MC', request_id: id, kind: KIND, spec_sha: C.visibleSpecSha(KIND), created_at: iso(now - 60000), expires_at: iso(now + 2 * 3600 * 1000), ...(o || {}) }
    r.request_sha = C.vreqSha(r)
    fs.mkdirSync(C.vpaths(base).queue, { recursive: true }); fs.writeFileSync(path.join(C.vpaths(base).queue, id + '.json'), JSON.stringify(r), { mode: 0o600 }); return r
  }
  const approve = (r) => {
    const a = { schema: C.VAPP_SCHEMA, request_id: r.request_id, kind: r.kind, spec_sha: r.spec_sha, request_sha: r.request_sha, project: 'MC', route: 'MC_DESKTOP', session_id: SID, approved_at: iso(now - 30000), expires_at: iso(now + 3600 * 1000), key_fpr: fpr }
    a.sig = crypto.sign(null, C.vappPayload(a), kp.privateKey).toString('base64')
    fs.writeFileSync(path.join(appr, r.request_id + '.json'), JSON.stringify(a), { mode: 0o600 }); return a
  }
  // 서명 연결(대표님 장전 키 대역). o._signer: 다른 키로 서명
  const link = (r, o) => {
    const { _signer, ...rest } = o || {}
    const k = { schema: LA.LINK_SCHEMA, project: 'MC', route: 'MC_DESKTOP', session_id: SID, predecessor_task_id: PRE, successor_request_id: r.request_id, successor_request_sha: r.request_sha,
      approved_at: iso(now - 30000), expires_at: iso(now + 3600 * 1000), key_fpr: fpr, ...rest }
    k.sig = crypto.sign(null, LA.linkPayload(k), _signer || kp.privateKey).toString('base64')
    fs.writeFileSync(path.join(appr, 'links', r.request_id + '.json'), JSON.stringify(k), { mode: 0o600 }); return k
  }
  // v2 연결: 선행 종류 명시(channel-pass = 이전 채널 요청 ID 의 완료 원장 PASS)
  const link2 = (r, pred, o) => {
    const { _signer, ...rest } = o || {}
    const k = { schema: LA.LINK2_SCHEMA, project: 'MC', route: 'MC_DESKTOP', session_id: SID, predecessor_task_id: pred, predecessor_kind: L2K(pred), successor_request_id: r.request_id, successor_request_sha: r.request_sha,
      approved_at: iso(now - 30000), expires_at: iso(now + 3600 * 1000), key_fpr: fpr, ...rest }
    k.sig = crypto.sign(null, LA.linkPayload(k), _signer || kp.privateKey).toString('base64')
    fs.writeFileSync(path.join(appr, 'links', r.request_id + '.json'), JSON.stringify(k), { mode: 0o600 }); return k
  }
  const sent = []
  const server = () => {
    const inp = new PassThrough(); const out = new PassThrough()
    out.on('data', (b) => String(b).split('\n').filter(Boolean).forEach((l) => { const m = JSON.parse(l); if (m.method === 'notifications/claude/channel') sent.push(m.params) }))
    const sv = C.serve({ in: inp, out, exitOnEnd: false, pollMs: BIG, enabled: true, base, approvalDir: appr, trustKey, trustFpr: fpr, ppid: PPID, sessionsDir: sessions, procDir: proc, txDir: tx, now: () => now,
      fire: (x) => LA.localAutoTick({ ...x, repoAllow: [MC, REPO] }) })
    inp.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }) + '\n'); inp.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n')
    LIVE.add(inp); return sv
  }
  const w = { base, appr, kp, fpr, sent, entries, add, request, approve, link, link2, server, setTarget, tick: (ms) => { now += ms }, nowMs: () => now }
  w.owner = (t) => add({ type: 'user', message: { role: 'user', content: t } })
  w.end = (t) => { const a = add({ type: 'assistant', message: { id: rid('msg_'), stop_reason: 'end_turn', content: [{ type: 'text', text: t }] } }); add({ type: 'system', subtype: 'stop_hook_summary', isSidechain: false, preventedContinuation: false, parentUuid: a.uuid }) }
  // 선행 작업: 워렌 배정 입력 → 도구 → 최종 end_turn 마지막 줄 MAIA-TASK-END
  w.predecessor = (o) => { o = o || {}; w.owner(`[워렌 배정] [${PRE}] 문서 작업`); w.tool('Bash'); w.end(`완료 보고\nMAIA-TASK-END ${o.task || PRE} ${o.commit || COMMIT}`); now += C.LIMITS.QUIET_MS + 1000 }
  w.tool = (name, input) => { const tid = rid('toolu_'); add({ type: 'assistant', message: { id: rid('msg_'), stop_reason: 'tool_use', content: [{ type: 'tool_use', id: tid, name, input: input || { command: 'true' } }] } }); add({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: tid, content: 'ok' }] } }) }
  w.inject = (p) => add({ type: 'user', isMeta: true, origin: { kind: 'channel', server: 'mc-queue' }, message: { role: 'user', content: `<channel source="mc-queue" request="${p.meta.request}">\n${p.content}\n</channel>` } })
  w.stops = () => { const d = LA.apaths(base).stops; try { return Object.fromEntries(fs.readdirSync(d).map((n) => [n.slice(0, -5), JSON.parse(fs.readFileSync(path.join(d, n), 'utf8')).reason])) } catch (e) { return {} } }
  w.toolStart = (id) => { try { return JSON.parse(fs.readFileSync(path.join(LA.apaths(base).toolStarts, id + '.json'), 'utf8')) } catch (e) { return null } }
  w.nonce = (id) => JSON.parse(fs.readFileSync(path.join(base, 'handoff', 'claims', id + '.json'), 'utf8')).nonce
  w.full = (id) => { const r = request(id); approve(r); link(r); return r }
  return w
}

const ID3 = 'MC-LIVE-20261215T070200-cccccc'

// 발송된 요청 1건을 MC_DESKTOP 이 실제로 수행: 표지 주입 → ACK → 사양 파일 Read 전부 → PASS(또는 지정 판정) 종료 → 완료 판정 tick
async function perform(w, s, id, verdict) {
  const p = w.sent.find((x) => x.meta.request === id); assert.ok(p, 'not sent: ' + id)
  w.inject(p); w.add({ type: 'assistant', message: { id: rid('msg_'), content: [{ type: 'text', text: `MAIA-ACK ${id}` }] } })
  w.tick(1000); await s.tick()
  for (const f of C.VISIBLE_SPECS[KIND].files) w.tool('Read', { file_path: MC + '/' + f })
  w.end(`MAIA-ACK ${id}\n` + C.doneLine(id, w.nonce(id), verdict || 'PASS')); w.tick(1000)
  const r = await s.tick(); w.tick(C.LIMITS.QUIET_MS + 1000); return r
}
const sentIds = (w) => w.sent.map((x) => x.meta.request)
function batch3() {
  const w = world(); const r1 = w.request(ID1); const r2 = w.request(ID2); const r3 = w.request(ID3)
  for (const r of [r1, r2, r3]) w.approve(r)
  w.link2(r1, PRE); w.link2(r2, ID1); w.link2(r3, ID2)
  return { w, r1, r2, r3 }
}
const trust = (w) => ({ key: w.kp.publicKey, fpr: w.fpr })

test('배치 정상: 3건 한 번 등록 → 선행 완료 전 0 → R1 → R1 PASS 뒤에만 R2 → R2 PASS 뒤 R3 → 끝, 재발송 0·재등록 0', async () => {
  const { w } = batch3(); const s = w.server()
  let r = await s.tick(); assert.strictEqual(r.reason, 'awaiting-predecessor'); assert.strictEqual(w.sent.length, 0)
  w.predecessor(); await s.tick(); assert.deepStrictEqual(sentIds(w), [ID1])
  await s.tick(); assert.deepStrictEqual(sentIds(w), [ID1]) // R1 진행 중(완료 전) = R2 0
  r = await perform(w, s, ID1); assert.strictEqual(r.status, 'completed', JSON.stringify(r))
  await s.tick(); assert.deepStrictEqual(sentIds(w), [ID1, ID2])
  const f2 = JSON.parse(fs.readFileSync(path.join(LA.apaths(w.base).fired, ID2 + '.json'), 'utf8'))
  assert.strictEqual(f2.predecessor_kind, 'channel-pass'); assert.strictEqual(f2.predecessor_commit, null); assert.strictEqual(f2.predecessor_end_evidence, 'completion-pass-revalidated')
  assert.strictEqual(f2.predecessor_completion_sha, C.readCompletion(w.base, ID1).rec.completion_sha)
  await perform(w, s, ID2); await s.tick(); assert.deepStrictEqual(sentIds(w), [ID1, ID2, ID3])
  await perform(w, s, ID3); await s.tick(); await s.tick()
  assert.deepStrictEqual(sentIds(w), [ID1, ID2, ID3]); assert.deepStrictEqual(w.stops(), {})
  const rep = LA.batchReport({ base: w.base, approvalDir: w.appr, trust: trust(w), now: w.nowMs })
  assert.strictEqual(rep.permanent_stop, null); assert.deepStrictEqual(rep.links.map((x) => [x.request_id, x.state, x.verdict]), [[ID1, 'completed', 'PASS'], [ID2, 'completed', 'PASS'], [ID3, 'completed', 'PASS']])
})

test('배치 FAIL: R1 이 FAIL 로 끝남 → R2 predecessor-not-pass 정지 → R3 predecessor-stopped 정지, 발송 R1 만', async () => {
  const { w } = batch3(); const s = w.server(); w.predecessor(); await s.tick()
  await perform(w, s, ID1, 'FAIL'); await s.tick(); await s.tick()
  assert.deepStrictEqual(sentIds(w), [ID1]); assert.deepStrictEqual(w.stops(), { [ID2]: 'predecessor-not-pass', [ID3]: 'predecessor-stopped' })
  const rep = LA.batchReport({ base: w.base, approvalDir: w.appr, trust: trust(w), now: w.nowMs })
  assert.deepStrictEqual(rep.links.map((x) => x.state), ['completed', 'stopped', 'stopped'])
})

test('완료 원장만으로는 부족: R1 완료 기록의 근거 턴을 지운 트랜스크립트 재작성 → 재검증 실패 = predecessor-pass-unverified 정지, R2 0', async () => {
  const { w } = batch3(); const s = w.server(); w.predecessor(); await s.tick(); await perform(w, s, ID1)
  // 완료 원장은 PASS 그대로 두고 트랜스크립트 끝(최종 메시지·턴 종료)을 다른 내용으로 바꿔 쓴다 → 앵커 꼬리 해시는 같고 재계산은 PASS 아님
  const rec = C.readCompletion(w.base, ID1).rec; const i = w.entries.findIndex((e) => e.uuid === rec.evidence.final_uuid)
  w.entries.splice(i); w.end('아무 말'); w.tick(1000)
  await s.tick(); assert.deepStrictEqual(sentIds(w), [ID1]); assert.strictEqual(w.stops()[ID2], 'predecessor-pass-unverified')
})

test('사용자 직접 작업 우선: R1 PASS 뒤 대표님 입력 → R2 owner-intervened 정지(발송 0) → R3 도 predecessor-stopped', async () => {
  const { w } = batch3(); const s = w.server(); w.predecessor(); await s.tick(); await perform(w, s, ID1)
  w.owner('잠깐 다른 것 먼저'); w.end('네'); w.tick(C.LIMITS.QUIET_MS + 1000)
  await s.tick(); await s.tick()
  assert.deepStrictEqual(sentIds(w), [ID1]); assert.deepStrictEqual(w.stops(), { [ID2]: 'owner-intervened', [ID3]: 'predecessor-stopped' })
})

test('승인 만료 보고: R2 연결이 R1 진행 중 만료 → link-expired 정지·보고, 발송 R1 만 · 만료 전 보고는 expired 상태', async () => {
  const w = world(); const r1 = w.request(ID1); const r2 = w.request(ID2); w.approve(r1); w.approve(r2)
  w.link2(r1, PRE); w.link2(r2, ID1, { expires_at: iso(w.nowMs() + 5 * 60 * 1000) })
  const s = w.server(); w.predecessor(); await s.tick(); w.tick(6 * 60 * 1000)
  let rep = LA.batchReport({ base: w.base, approvalDir: w.appr, trust: trust(w), now: w.nowMs })
  assert.deepStrictEqual(rep.links.map((x) => [x.state, x.reason || null]), [['dispatched', null], ['expired', 'approval-expired']]) // 보고는 쓰지 않는다
  assert.deepStrictEqual(w.stops(), {})
  await perform(w, s, ID1); await s.tick()
  assert.deepStrictEqual(sentIds(w), [ID1]); assert.strictEqual(w.stops()[ID2], 'link-expired')
})

test('영구 정지 보고: KILL 표지 → tick held·발송 0, 보고에 permanent_stop=kill-switch', async () => {
  const { w } = batch3(); const s = w.server(); w.predecessor()
  const p = H.hpaths(w.base); fs.mkdirSync(path.dirname(p.kill), { recursive: true }); fs.writeFileSync(p.kill, '{}')
  const r = await s.tick(); assert.strictEqual(r.status, 'held'); assert.strictEqual(w.sent.length, 0)
  const rep = LA.batchReport({ base: w.base, approvalDir: w.appr, trust: trust(w), now: w.nowMs }); assert.strictEqual(rep.permanent_stop, 'kill-switch')
})

test('승인·서명 경계: v1 서명을 v2 로 고쳐 쓰면 무효 · channel-pass 선행이 요청 ID 형식 아님 · 자기 자신 선행 = link-invalid · 다른 키 = link-sig-invalid', async () => {
  const w = world(); const r1 = w.request(ID1); w.approve(r1)
  const v1 = w.link(r1); const forged = { ...v1, schema: LA.LINK2_SCHEMA, predecessor_kind: 'turn-end' } // 서명은 v1 도메인 그대로
  fs.writeFileSync(path.join(w.appr, 'links', ID1 + '.json'), JSON.stringify(forged), { mode: 0o600 })
  assert.strictEqual(LA.readLink(path.join(w.appr, 'links'), ID1 + '.json', trust(w), w.nowMs()).reason, 'link-sig-invalid')
  w.link2(r1, PRE, { predecessor_kind: 'channel-pass' }); assert.strictEqual(LA.readLink(path.join(w.appr, 'links'), ID1 + '.json', trust(w), w.nowMs()).reason, 'link-invalid')
  w.link2(r1, ID1); assert.strictEqual(LA.readLink(path.join(w.appr, 'links'), ID1 + '.json', trust(w), w.nowMs()).reason, 'link-invalid')
  w.link2(r1, PRE, { predecessor_kind: 'anything' }); assert.strictEqual(LA.readLink(path.join(w.appr, 'links'), ID1 + '.json', trust(w), w.nowMs()).reason, 'link-invalid')
  w.link2(r1, PRE, { _signer: crypto.generateKeyPairSync('ed25519').privateKey }); assert.strictEqual(LA.readLink(path.join(w.appr, 'links'), ID1 + '.json', trust(w), w.nowMs()).reason, 'link-sig-invalid')
  w.link2(r1, PRE); assert.ok(LA.readLink(path.join(w.appr, 'links'), ID1 + '.json', trust(w), w.nowMs()).link) // 대조군
})

test('재전송 0: R2 발송 뒤 같은 R1 완료가 그대로여도 R2 다시 안 보냄 · 서버 2개 동시 tick 에도 R2 1회', async () => {
  const { w } = batch3(); const a = w.server(); const b = w.server(); w.predecessor(); await a.tick()
  await perform(w, a, ID1)
  await Promise.all([a.tick(), b.tick()]); await a.tick(); await b.tick()
  assert.deepStrictEqual(sentIds(w).filter((x) => x === ID2).length, 1)
})

test('연결 승인 전 완료: R1 PASS 가 R2 연결 승인보다 앞섬 → predecessor-end-before-claim(과거 완료로 다음 건 열지 않음)', async () => {
  const w = world(); const r1 = w.request(ID1); const r2 = w.request(ID2); w.approve(r1); w.approve(r2); w.link2(r1, PRE)
  const s = w.server(); w.predecessor(); await s.tick(); await perform(w, s, ID1)
  w.tick(120000); w.approve(r2); w.link2(r2, ID1) // 완료 2분 뒤에 연결 승인(approved_at = now-30s)
  await s.tick(); assert.deepStrictEqual(sentIds(w), [ID1]); assert.strictEqual(w.stops()[ID2], 'predecessor-end-before-claim')
})

test('완료 원장 세션 불일치: R1 완료 기록을 다른 세션으로 고쳐 자기 해시까지 맞춰도 → predecessor-session-mismatch 정지, R2 0', async () => {
  const { w } = batch3(); const s = w.server(); w.predecessor(); await s.tick(); await perform(w, s, ID1)
  const f = path.join(C.vpaths(w.base).completions, ID1 + '.json'); const rec = { ...C.readCompletion(w.base, ID1).rec, session_id: SID2 }
  rec.completion_sha = C.compSha(rec); fs.chmodSync(f, 0o600); fs.writeFileSync(f, JSON.stringify(rec), { mode: 0o600 })
  assert.ok(C.readCompletion(w.base, ID1).rec) // 원장 형식·자기 해시는 유효
  await s.tick(); assert.deepStrictEqual(sentIds(w), [ID1]); assert.strictEqual(w.stops()[ID2], 'predecessor-session-mismatch')
})
