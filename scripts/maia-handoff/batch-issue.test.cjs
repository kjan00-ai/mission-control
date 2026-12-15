'use strict'
// MC-READ-QUEUE-2203 시험(world 는 local-batch.test 복사): 발급자 추가 묶음 · 막힌 계획 해제 · fail-closed 구분.
// (원 주석) MC-LOCAL-BATCH-1706 시험: 신규 경로만 — 여러 건을 한 번 등록(턴 표지 → R1, R1 PASS → R2, R2 PASS → R3)하면 각 건의 실제 PASS 완료(완료 원장 + 재검증) 뒤에만 다음 건.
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
const BI = require('./batch-issue.cjs')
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
  const w = { base, appr, kp, fpr, sessions, proc, sent, entries, add, request, approve, link, link2, server, setTarget, tick: (ms) => { now += ms }, nowMs: () => now }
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

const trust = (w) => ({ key: w.kp.publicKey, fpr: w.fpr })
const A1 = 'MC-LIVE-20261215T090000-a1a1a1'; const A2 = 'MC-LIVE-20261215T090100-a2a2a2'
const B1 = 'MC-LIVE-20261215T091000-b1b1b1'; const B2 = 'MC-LIVE-20261215T091100-b2b2b2'
const iss = (w, pred, ids, o) => BI.addBatch({ base: w.base, approvalDir: w.appr, trust: trust(w), signKey: w.kp.privateKey, session: SID, predecessor: pred, ids, ttlMs: 20 * 60 * 1000, nowMs: w.nowMs(), sessionsDir: w.sessions, procDir: w.proc, ...(o || {}) })
const reg = (w, o) => fs.writeFileSync(path.join(w.sessions, PPID + '.json'), JSON.stringify({ pid: PPID, sessionId: SID, cwd: MC, procStart: '444215', kind: 'interactive', name: 'MC_DESKTOP', status: 'idle', ...(o || {}) }))
const firedIds = (w) => { try { return fs.readdirSync(LA.apaths(w.base).fired).map((n) => n.slice(0, -5)).sort() } catch (e) { return [] } }

test('2203 같은 채널 인스턴스: 실패 묶음 A(발송 전 승인 만료로 막힌 계획) 0건 → 해제 → 새로 서명한 독립 묶음 B 실제 시작·완료, 재발송 0', async () => {
  const w = world(); const s = w.server()
  assert.deepStrictEqual(iss(w, 'MC-SEED-A', [A1, A2]).ok, true)
  w.predecessor({ task: 'MC-SEED-A' }); reg(w, { status: 'busy' }) // 대표님 작업 중 = 발송 보류
  let r = await s.tick(); assert.match(r.reason, /^owner-active/); assert.deepStrictEqual(w.sent, [])
  w.tick(21 * 60 * 1000); reg(w) // A 승인 만료(발송 전)
  r = await s.tick(); assert.deepStrictEqual(r.release, { released: 'unsent-ineligible:link-expired', request_id: A1, plan_sha: r.release.plan_sha }, JSON.stringify(r))
  await s.tick(); assert.deepStrictEqual(w.stops()[A2], 'link-expired') // 뒤 건도 정지(되살리기 0)
  assert.deepStrictEqual(iss(w, 'MC-SEED-A', [B1]).reason, 'predecessor-in-use'); assert.deepStrictEqual(iss(w, 'MC-SEED-B', [A1]).reason, 'id-exists')
  assert.strictEqual(iss(w, 'MC-SEED-B', [B1, B2]).ok, true)
  await s.tick(); assert.deepStrictEqual(w.sent, []) // 뿌리 선행 전 = 0
  w.predecessor({ task: 'MC-SEED-B' }); await s.tick(); assert.deepStrictEqual(sentIds(w), [B1])
  r = await perform(w, s, B1); assert.strictEqual(r.status, 'completed', JSON.stringify(r))
  assert.strictEqual(w.toolStart(B1).tool, 'Read'); assert.strictEqual(w.toolStart(B1).result_ok, true) // 후속 실제 시작 증거
  await s.tick(); assert.deepStrictEqual(sentIds(w), [B1, B2])
  await perform(w, s, B2); await s.tick(); await s.tick()
  assert.deepStrictEqual(sentIds(w), [B1, B2]); assert.deepStrictEqual(firedIds(w), [A1, B1, B2].sort()) // A 발송 0 · 재발송 0
  assert.strictEqual(C.readCompletion(w.base, B2).rec.verdict, 'PASS')
})

test('2203 발급 fail-closed 구분: 키·기한·세션·살아있는 세션·잠금·정지표지·일부 가시·철회', async () => {
  const w = world(); const s = w.server()
  const other = crypto.generateKeyPairSync('ed25519').privateKey
  const R = (o, pred, ids) => iss(w, pred || 'MC-SEED-X', ids || [A1], o).reason
  assert.strictEqual(R({ signKey: other }), 'signer-not-pinned')
  assert.strictEqual(R({ ttlMs: C.LIMITS.MAX_APPROVAL_TTL_MS + 1 }), 'ttl-out-of-range')
  assert.strictEqual(R({}, A1, [A1]), 'predecessor-invalid'); assert.strictEqual(R({}, null, [A1, A1]), 'ids-invalid')
  assert.strictEqual(R({ session: SID2 }), 'session-mismatch')
  reg(w, { sessionId: SID2 }); assert.strictEqual(R({}), 'live-session-mismatch'); reg(w) // 세션 리셋·재부팅 뒤 = 대상 재지정 전 발급 0
  const AP = require('./autopilot.cjs'); const lock = H.hpaths(w.base).lock; const held = AP.acquireLock(lock); assert.ok(held.ok) // 조정기 step 이 잡은 것과 같은 잠금
  const rl = R({}); AP.releaseLock(lock, held.me); assert.strictEqual(rl, 'queue-locked')
  fs.writeFileSync(H.hpaths(w.base).halt, ''); assert.strictEqual(R({}), 'permanent-stop:halted'); fs.unlinkSync(H.hpaths(w.base).halt)
  assert.deepStrictEqual(fs.readdirSync(w.appr).filter((n) => n.endsWith('.json')), []) // 거부 = 쓰기 0
  // 일부만 보이는 시점: 뿌리 연결이 안 보이면 선행 완료여도 발사·정지 0
  assert.strictEqual(iss(w, 'MC-SEED-X', [A1, A2]).ok, true)
  const root = path.join(w.appr, 'links', A1 + '.json'); fs.renameSync(root, root + '.hide')
  w.predecessor({ task: 'MC-SEED-X' }); await s.tick(); assert.deepStrictEqual(w.sent, []); assert.deepStrictEqual(w.stops(), {})
  fs.renameSync(root + '.hide', root)
  // 철회(발사 전) → 고르지 않음·뒤 건 정지, 발사 뒤 철회 = 불가
  assert.deepStrictEqual(BI.revoke({ base: w.base }, A1, w.nowMs()).ok, true)
  await s.tick(); assert.deepStrictEqual(w.sent, []); assert.strictEqual(w.stops()[A2], 'predecessor-stopped')
  assert.strictEqual(iss(w, 'MC-SEED-Y', [B1]).ok, true); w.predecessor({ task: 'MC-SEED-Y' }); await s.tick(); assert.deepStrictEqual(sentIds(w), [B1])
  assert.strictEqual(BI.revoke({ base: w.base }, B1, w.nowMs()).reason, 'revoke-too-late')
})

test('2203 시작 미확인: 같은 세션이면 계속 막음(뒤 묶음 0) · 선점 세션이 사라지고 대상도 바뀐 세션 리셋이면 해제, 재발송 0', async () => {
  const w = world(); const s = w.server()
  assert.strictEqual(iss(w, 'MC-SEED-A', [A1]).ok, true); w.predecessor({ task: 'MC-SEED-A' }); await s.tick(); assert.deepStrictEqual(sentIds(w), [A1])
  w.tick(H.LIMITS.START_WINDOW_MS + 60000); let r = await s.tick(); assert.strictEqual(r.reason, 'start-unconfirmed-hold')
  assert.strictEqual(iss(w, 'MC-SEED-B', [B1]).ok, true); w.predecessor({ task: 'MC-SEED-B' })
  r = await s.tick(); assert.deepStrictEqual(r.release, { held: 'start-unconfirmed', request_id: A1 }); assert.deepStrictEqual(sentIds(w), [A1])
  reg(w, { sessionId: SID2 }); w.setTarget(SID2) // 재시작·/clear 뒤 재지정
  r = await s.tick(); assert.strictEqual(r.release.released, 'session-reset', JSON.stringify(r))
  r = await s.tick(); assert.strictEqual(r.reason, 'transcript-missing') // 새 세션 기록 확인 전 = 보류
  assert.deepStrictEqual(sentIds(w), [A1]); assert.deepStrictEqual(firedIds(w), [A1]) // A 재발송 0 · 예전 세션 서명 B 발사 0 // 예전 세션 서명 = 새 세션에서 0
})
