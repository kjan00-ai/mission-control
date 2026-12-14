'use strict'
// MC-QUEUE-APPROVAL 시험: 서버 진입점(serve().tick) 하나로 — 가시 전용 큐 선택 → 별도 가시 승인 증거 → 검증된 Channels 발송(모의 전송 = 출력 스트림) → 시작·완료 증거.
// 모든 자료는 시험 전용 임시 폴더의 합성 기록이다(운영 base·승인 폴더·세션 미사용). 기존 101+16건은 반복하지 않는다.
const test = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const crypto = require('crypto')
const { PassThrough } = require('stream')
const L = require('./live-runner.cjs')
const H = require('./visible-handoff.cjs')
const C = require('./channel-delivery.cjs')

const SID = 'f838a308-836d-4cb6-97eb-7b9018fb27d2'
const OTHER_SID = '99999999-2222-4333-8444-555555555555'
const PPID = 36787
const MC = H.ROUTES.MC_DESKTOP.cwd
const ID1 = 'MC-LIVE-20261215T050000-aaaaaa'
const ID2 = 'MC-LIVE-20261215T050100-bbbbbb'
const ID3 = 'MC-LIVE-20261215T050200-cccccc'
const KIND = 'mc-visible-presence-v1'
const SUMMARY = 'mc-verify-summary-v1'
const BIG = 2147483000 // 타이머가 시험 중 스스로 돌지 않게(직접 tick 호출)
const REAL = fs.readFileSync(path.join(__dirname, '..', 'mc-channel-proof', 'fixtures', 'real-proof1-cwd-20261215.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l))
const REAL_CH = REAL.find((e) => e.type === 'user' && e.origin && e.origin.kind === 'channel')
const iso = (ms) => new Date(ms).toISOString()
// 시험이 만든 서버는 전부 등록해 두고, 단언이 실패해도 afterEach 에서 입력을 닫아 타이머를 정리한다(남은 타이머로 프로세스가 끝나지 않는 것 방지)
const LIVE = new Set()
const closeAll = () => { for (const inp of LIVE) { try { inp.end() } catch (e) {} } LIVE.clear() }
test.afterEach(closeAll)
const dirHash = (d) => { const h = crypto.createHash('sha256'); for (const n of fs.readdirSync(d).sort()) { const f = path.join(d, n); const st = fs.lstatSync(f); h.update(n + ':' + st.mode + ':' + (st.isFile() ? fs.readFileSync(f, 'utf8') : '-')) } return h.digest('hex') }

function world(opt) {
  opt = opt || {}
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'mcq-'))
  const base = path.join(d, 'base'); const sessions = path.join(d, 'sessions'); const proc = path.join(d, 'proc'); const tx = path.join(d, 'tx')
  const appr = fs.mkdtempSync(path.join(os.tmpdir(), 'mcq-appr-')) // 기준 폴더 밖·0700
  // 합성 서명키(시험 전용): 공개키는 별도 신뢰 폴더, 개인키는 메모리에만
  const kp = crypto.generateKeyPairSync('ed25519'); const fpr = C.spkiFpr(kp.publicKey)
  const trustDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcq-trust-')); const trustKey = path.join(trustDir, 'visible-approval.pub.pem')
  fs.writeFileSync(trustKey, kp.publicKey.export({ type: 'spki', format: 'pem' }), { mode: 0o600 })
  for (const x of [base, sessions, path.join(proc, String(PPID)), tx]) fs.mkdirSync(x, { recursive: true, mode: 0o700 })
  fs.writeFileSync(path.join(base, 'handoff-target.json'), JSON.stringify({ schema: H.TARGET_SCHEMA, route: 'MC_DESKTOP', session_id: SID }), { mode: 0o600 })
  const reg = (pid, o) => fs.writeFileSync(path.join(sessions, pid + '.json'), JSON.stringify({ pid, sessionId: SID, cwd: MC, procStart: '444215', kind: 'interactive', name: 'MC_DESKTOP', status: 'idle', ...(o || {}) }))
  const stat = (pid, start) => { fs.mkdirSync(path.join(proc, String(pid)), { recursive: true }); fs.writeFileSync(path.join(proc, String(pid), 'stat'), `${pid} (claude) S ` + Array.from({ length: 19 }, (_, i) => (i === 18 ? start : '0')).join(' ') + '\n') }
  reg(PPID, opt.reg); stat(PPID, '444215')
  let now = Date.parse('2026-12-15T06:00:00Z')
  const entries = []
  const write = () => fs.writeFileSync(path.join(tx, SID + '.jsonl'), entries.map((e) => JSON.stringify(e)).join('\n') + '\n')
  const add = (e) => { entries.push({ sessionId: SID, cwd: MC, timestamp: iso(now), uuid: 'u' + entries.length + '-' + Math.random().toString(16).slice(2), ...e }); write() }
  add({ type: 'custom-title', customTitle: 'MC_DESKTOP' }); add({ type: 'assistant', message: { content: [{ type: 'text', text: '이전 답변' }] } })
  now += C.LIMITS.QUIET_MS + 1000
  // 합성 가시 요청(시험 전용)
  const request = (id, o) => {
    const r = { schema: C.VREQ_SCHEMA, project: 'MC', request_id: id, kind: KIND, spec_sha: C.visibleSpecSha(KIND), created_at: iso(now - 60000), expires_at: iso(now + 2 * 3600 * 1000), ...(o || {}) }
    if (!('request_sha' in (o || {}))) r.request_sha = C.vreqSha(r)
    fs.mkdirSync(C.vpaths(base).queue, { recursive: true }); fs.writeFileSync(path.join(C.vpaths(base).queue, id + '.json'), JSON.stringify(r), { mode: 0o600 })
    return r
  }
  // 합성 가시 승인 증거(시험 전용 — 대표님 서명 대역). _file: 다른 이름으로, _signer: 다른 개인키로 서명, _after: 서명 뒤 변조
  const approve = (r, o, dir) => {
    const { _file, _signer, _after, ...rest } = o || {}
    const a = { schema: C.VAPP_SCHEMA, request_id: r.request_id, kind: r.kind, spec_sha: r.spec_sha, request_sha: r.request_sha, project: 'MC', route: 'MC_DESKTOP', session_id: SID, approved_at: iso(now - 30000), expires_at: iso(now + 3600 * 1000), key_fpr: fpr, ...rest }
    if (!('sig' in rest)) a.sig = crypto.sign(null, C.vappPayload(a), _signer || kp.privateKey).toString('base64')
    Object.assign(a, _after || {})
    fs.writeFileSync(path.join(dir || appr, _file || r.request_id + '.json'), JSON.stringify(a), { mode: 0o600 }); return a
  }
  const sent = []
  const server = (o) => {
    o = o || {}
    const inp = new PassThrough(); const out = new PassThrough()
    out.on('data', (b) => String(b).split('\n').filter(Boolean).forEach((l) => { const m = JSON.parse(l); if (m.method === 'notifications/claude/channel') sent.push(m.params) })) // 모의 전송 콜백
    const sv = C.serve({ in: inp, out, exitOnEnd: false, pollMs: BIG, enabled: o.enabled !== false, base, approvalDir: 'approvalDir' in o ? o.approvalDir : appr,
      trustKey: 'trustKey' in o ? o.trustKey : trustKey, trustFpr: 'trustFpr' in o ? o.trustFpr : fpr,
      ppid: PPID, sessionsDir: sessions, procDir: proc, txDir: tx, now: () => now })
    if (o.init !== false) { inp.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }) + '\n'); inp.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n') }
    LIVE.add(inp)
    return { tick: sv.tick, end: () => { LIVE.delete(inp); inp.end() } }
  }
  const w = {
    base, appr, kp, fpr, trustDir, trustKey, sessions, proc, tx, sent, entries, add, reg, stat, request, approve, server,
    tick: (ms) => { now += ms }, nowMs: () => now,
    claim: (id) => { try { return JSON.parse(fs.readFileSync(path.join(base, 'handoff', 'claims', id + '.json'), 'utf8')) } catch (e) { return null } },
    plans: () => { try { return fs.readdirSync(C.vpaths(base).plans) } catch (e) { return [] } },
    reserved: () => { try { return fs.readdirSync(L.paths(base).reserved) } catch (e) { return [] } },
  }
  w.inject = (p) => {
    add({ type: 'queue-operation', operation: 'enqueue', content: `<channel source="mc-queue">\n${p.content}\n</channel>`, uuid: undefined })
    add({ ...REAL_CH, sessionId: SID, cwd: MC, timestamp: iso(now), uuid: 'ch-' + Math.random().toString(16).slice(2), origin: { kind: 'channel', server: 'mc-queue' }, message: { role: 'user', content: `<channel source="mc-queue" request="${p.meta.request}">\n${p.content}\n</channel>` } })
    add({ type: 'api-request-blob', message: { role: 'user', content: [{ type: 'text', text: p.content }] }, uuid: undefined })
  }
  w.say = (t) => add({ type: 'assistant', message: { content: [{ type: 'text', text: t }] } })
  w.tool = (name) => { add({ type: 'assistant', message: { content: [{ type: 'tool_use', name, input: {} }] } }); add({ type: 'user', message: { content: [{ type: 'tool_result', content: 'ok' }] } }) }
  w.owner = (t) => add({ type: 'user', message: { role: 'user', content: t } })
  w.nonce = (id) => w.claim(id).nonce
  w.run = (p) => { w.inject(p); w.say(`MAIA-ACK ${p.meta.request}`) } // 세션이 채널 메시지를 받고 ACK
  w.finish = (id, verdict, tool) => { w.tool(tool || 'Glob'); w.say(C.doneLine(id, w.nonce(id), verdict || 'PASS')) }
  return w
}
const zero = (w, label) => { assert.equal(w.sent.length, 0, label + ': 발송 0'); assert.equal(w.claim(ID1), null, label + ': 선점 0') }

test('순차 2건: 같은 진입점에서 승인된 가시 요청 2건이 1건씩 발송·착수·완료되고, 반복 tick·계획 종료 뒤에도 재발송 0', async () => {
  const w = world(); w.approve(w.request(ID1)); w.approve(w.request(ID2))
  const apprBefore = dirHash(w.appr)
  const s = w.server()
  const t1 = await s.tick(); assert.equal(t1.status, 'sent'); assert.equal(t1.request_id, ID1); assert.equal(w.sent.length, 1)
  assert.equal(w.plans().length, 1); assert.deepEqual(w.reserved().sort(), [ID1 + '.json', ID2 + '.json'])
  const n1 = w.nonce(ID1)
  assert.equal(w.sent[0].content, H.handoffText(ID1, n1) + '\n' + C.VISIBLE_TASKS[KIND](ID1, n1)); assert.deepEqual(w.sent[0].meta, { request: ID1 })
  for (let i = 0; i < 3; i++) { w.tick(30000); assert.match((await s.tick()).reason, /^awaiting-start/) }
  w.run(w.sent[0]); const h1 = await s.tick(); assert.equal(h1.status, 'handed-off'); assert.equal(h1.request_id, ID1)
  assert.equal((await s.tick()).reason, 'awaiting-completion')
  w.finish(ID1, 'PASS'); assert.equal((await s.tick()).reason, 'owner-active:session-not-quiet')
  w.tick(C.LIMITS.QUIET_MS + 1000); const t2 = await s.tick(); assert.equal(t2.status, 'sent'); assert.equal(t2.request_id, ID2); assert.equal(w.sent.length, 2)
  w.run(w.sent[1]); assert.equal((await s.tick()).status, 'handed-off'); w.finish(ID2, 'PASS'); w.tick(C.LIMITS.QUIET_MS + 1000)
  const done = await s.tick(); assert.equal(done.status, 'completed'); assert.ok(fs.existsSync(path.join(C.vpaths(w.base).closed, done.plan_sha + '.json')))
  for (let i = 0; i < 3; i++) { w.tick(60000); const r = await s.tick(); assert.equal(r.status, 'idle'); assert.equal(r.reason, 'no-approved-visible-request') }
  assert.equal(w.sent.length, 2); assert.equal(w.plans().length, 1)
  assert.equal(dirHash(w.appr), apprBefore) // 승인 폴더는 읽기만
  s.end()
})

test('무승인: 승인 파일 없음·승인 폴더 미설정·꺼짐·초기화 전 → 발송·선점·계획 0', async () => {
  const a = world(); a.request(ID1); a.request(ID2); const s = a.server(); const r = await s.tick()
  assert.equal(r.status, 'idle'); assert.deepEqual(r.skipped.map((x) => x.reason), ['visible-approval-missing', 'visible-approval-missing']); zero(a, 'no-file'); assert.equal(a.plans().length, 0); assert.equal(a.reserved().length, 0); s.end()
  const b = world(); b.approve(b.request(ID1)); const sb = b.server({ approvalDir: null }); assert.equal((await sb.tick()).reason, 'visible-approval-missing'); zero(b, 'no-dir'); sb.end()
  const c = world(); c.approve(c.request(ID1)); const sc = c.server({ enabled: false }); assert.equal((await sc.tick()).status, 'disabled'); zero(c, 'disabled'); sc.end()
  const d = world(); d.approve(d.request(ID1)); const sd = d.server({ init: false }); assert.equal((await sd.tick()).reason, 'not-initialized'); zero(d, 'not-init'); sd.end()
})

test('기존 승인 재사용 0: 시험 요약 kind·요약 사양 해시·다른 요청의 승인·기존 승인 형식·공용 큐의 요약 요청 → 발송 0', async () => {
  const cases = [
    ['kind-headless-scope', (w) => w.approve(w.request(ID1, { kind: SUMMARY, spec_sha: L.specSha(SUMMARY) }))],
    ['kind-headless-scope', (w) => w.approve(w.request(ID1, { kind: SUMMARY }))], // 요약 kind + 가시 해시
    ['spec-mismatch', (w) => w.approve(w.request(ID1, { spec_sha: L.specSha(SUMMARY) }))],
    ['visible-approval-mismatch', (w) => { w.request(ID1); w.approve({ ...w.request(ID2), request_id: ID2 }, { _file: ID1 + '.json' }); fs.unlinkSync(path.join(C.vpaths(w.base).queue, ID2 + '.json')) }], // 다른 요청의 승인을 이 이름으로
    ['visible-approval-mismatch', (w) => w.approve(w.request(ID1), { spec_sha: L.specSha(SUMMARY) })],
    ['visible-approval-invalid', (w) => { w.request(ID1); fs.writeFileSync(path.join(w.appr, ID1 + '.json'), JSON.stringify({ kinds: [SUMMARY], sha: 'x', approved_at: iso(w.nowMs()) }), { mode: 0o600 }) }], // 기존 승인 형식 흉내
  ]
  for (const [reason, set] of cases) {
    const w = world(); set(w); const s = w.server(); const r = await s.tick()
    assert.equal(r.status, 'idle', reason); assert.equal(r.skipped[0].reason, reason); zero(w, reason); s.end()
  }
  // 공용 큐에만 있는 headless 요청(요약 승인 사슬 형식): 가시 선택은 보지 않는다
  const w = world(); fs.mkdirSync(L.paths(w.base).queue, { recursive: true })
  const q = Object.fromEntries(L.REQ_FIELDS.map((k) => [k, 'x'])); Object.assign(q, { request_id: ID1, kind: SUMMARY, spec_sha: L.specSha(SUMMARY) }); q.request_sha = L.reqSha(q)
  fs.writeFileSync(path.join(L.paths(w.base).queue, ID1 + '.json'), JSON.stringify(q)); w.approve({ ...q })
  const s = w.server(); const r = await s.tick(); assert.equal(r.status, 'idle'); assert.deepEqual(r.skipped, []); zero(w, 'shared-queue'); s.end()
})

test('승인 범위·만료·위조: 다른 세션·프로젝트·경로, 만료·과도한 기간·요청보다 긴 승인·미래 승인, 해시 위조·쓰기 가능 파일·심링크·폴더 위치 → 발송 0', async () => {
  const cases = [
    ['visible-approval-scope', { session_id: OTHER_SID }], ['visible-approval-scope', { project: 'BC' }], ['visible-approval-scope', { route: 'BC_DESKTOP' }],
    ['visible-approval-expired', { approved_at: '2026-12-15T04:00:00.000Z', expires_at: '2026-12-15T05:00:00.000Z' }],
    ['visible-approval-time', { approved_at: '2026-12-14T00:00:00.000Z', expires_at: '2026-12-15T07:00:00.000Z' }], // 24시간 초과
    ['visible-approval-time', { expires_at: '2026-12-15T09:00:00.000Z' }], // 요청 만료(08:00:11)보다 길다
    ['visible-approval-time', { approved_at: '2026-12-15T07:00:00.000Z', expires_at: '2026-12-15T07:30:00.000Z' }], // 미래 승인
    ['visible-approval-sig-invalid', { _after: { expires_at: '2026-12-15T07:30:00.000Z' } }], // 서명 뒤 기간 연장
    ['visible-approval-invalid', { _after: { public_key: 'x' } }], // 승인이 자기 키를 지정
  ]
  for (const [reason, o] of cases) {
    const w = world(); w.approve(w.request(ID1), o); const s = w.server(); const r = await s.tick()
    assert.equal(r.skipped[0].reason, reason, JSON.stringify(o)); zero(w, reason); s.end()
  }
  const mode = world(); mode.approve(mode.request(ID1)); fs.chmodSync(path.join(mode.appr, ID1 + '.json'), 0o666)
  const sm = mode.server(); assert.equal((await sm.tick()).skipped[0].reason, 'visible-approval-invalid'); zero(mode, 'mode'); sm.end()
  const ln = world(); const other = fs.mkdtempSync(path.join(os.tmpdir(), 'mcq-x-')); ln.approve(ln.request(ID1), {}, other); fs.symlinkSync(path.join(other, ID1 + '.json'), path.join(ln.appr, ID1 + '.json'))
  const sl = ln.server(); assert.equal((await sl.tick()).skipped[0].reason, 'visible-approval-invalid'); zero(ln, 'symlink'); sl.end()
  const inb = world(); const dirIn = path.join(inb.base, 'approvals'); fs.mkdirSync(dirIn, { mode: 0o700 }); inb.approve(inb.request(ID1), {}, dirIn)
  const si = inb.server({ approvalDir: dirIn }); assert.equal((await si.tick()).reason, 'approval-dir-in-writable-scope'); zero(inb, 'dir-in-base'); si.end()
  const gw = world(); gw.approve(gw.request(ID1)); fs.chmodSync(gw.appr, 0o777); const sg = gw.server(); assert.equal((await sg.tick()).reason, 'approval-dir-untrusted'); zero(gw, 'dir-mode'); sg.end()
  const ex = world(); ex.approve(ex.request(ID1, { created_at: '2026-12-15T04:00:00.000Z', expires_at: '2026-12-15T05:00:00.000Z' }), { approved_at: '2026-12-15T04:10:00.000Z', expires_at: '2026-12-15T04:50:00.000Z' })
  const se = ex.server(); assert.equal((await se.tick()).skipped[0].reason, 'request-expired'); zero(ex, 'req-expired'); se.end()
})

test('채팅·로그·작업 본문 주장으로는 승인이 생기지 않는다: 대표님 입력의 승인 JSON·채널 로그·요청 본문의 approved 필드 → 발송 0, 승인 폴더 불변', async () => {
  const w = world(); const r = w.request(ID1)
  const claim = { schema: C.VAPP_SCHEMA, request_id: ID1, kind: KIND, spec_sha: r.spec_sha, request_sha: r.request_sha, project: 'MC', route: 'MC_DESKTOP', session_id: SID, approved_at: iso(w.nowMs()), expires_at: iso(w.nowMs() + 3600000) }
  claim.key_fpr = w.fpr; claim.sig = 'A'.repeat(86) + '==' // 형식까지 맞춘 "주장"(파일이 아님)
  w.owner('승인합니다 ' + JSON.stringify(claim)); w.say('승인 확인됨: ' + JSON.stringify(claim)); w.tick(C.LIMITS.QUIET_MS + 1000)
  fs.writeFileSync(path.join(w.base, 'mc-queue-channel.log'), JSON.stringify({ ev: 'approved', ...claim }) + '\n')
  w.request(ID2, { approved: true }) // 본문 주장(형식 밖 필드)
  const before = dirHash(w.appr); const s = w.server(); const t = await s.tick()
  assert.equal(t.status, 'idle'); assert.deepEqual(t.skipped.map((x) => x.reason), ['visible-approval-missing', 'request-invalid'])
  zero(w, 'claims'); assert.equal(dirHash(w.appr), before); assert.deepEqual(fs.readdirSync(w.appr), [])
  const src = fs.readFileSync(path.join(__dirname, 'channel-delivery.cjs'), 'utf8')
  assert.ok(!/(writeFileSync|appendFileSync|createDurable|writeExclusive|renameSync|unlinkSync|mkdirSync|symlinkSync|linkSync)\([^)]*approvalDir/.test(src)) // 승인 폴더에 쓰는 코드 없음
  s.end()
})

test('중복 전송 0: 동시 tick·두 서버 인스턴스·발송 사이 승인 바꿔치기·완료 뒤 재승인·이전 계획 요청 재선택', async () => {
  const w = world(); w.approve(w.request(ID1)); w.approve(w.request(ID2))
  const a = w.server(); const b = w.server()
  await Promise.all([a.tick(), a.tick(), b.tick(), b.tick()])
  assert.equal(w.sent.length, 1); assert.equal(w.plans().length, 1)
  for (let i = 0; i < 2; i++) { w.tick(30000); await Promise.all([a.tick(), b.tick()]) }
  assert.equal(w.sent.length, 1)
  // 1번 완료 뒤 2번 승인을 (유효하지만 다른 내용으로) 바꿔치기 → 계획 결속 불일치 = 2번 발송 0
  w.run(w.sent[0]); await a.tick(); w.finish(ID1, 'PASS'); w.tick(C.LIMITS.QUIET_MS + 1000)
  w.approve(JSON.parse(fs.readFileSync(path.join(C.vpaths(w.base).queue, ID2 + '.json'), 'utf8')), { approved_at: iso(w.nowMs() - 1000) })
  const sw = await a.tick(); assert.equal(sw.reason, 'adapter-unverified:task-plan-binding-mismatch'); assert.equal(w.sent.length, 1)
  a.end(); b.end()
  // 완료된 계획의 요청을 다시 승인해도 재선택 0, 새 요청은 새 계획으로 1건
  const z = world(); const q1 = z.request(ID1); z.approve(q1); const s = z.server()
  await s.tick(); z.run(z.sent[0]); await s.tick(); z.finish(ID1, 'PASS'); z.tick(C.LIMITS.QUIET_MS + 1000)
  assert.equal((await s.tick()).status, 'completed')
  z.approve(q1, { approved_at: iso(z.nowMs() - 1000) })
  z.tick(60000); assert.equal((await s.tick()).reason, 'no-approved-visible-request'); assert.equal(z.sent.length, 1)
  z.approve(z.request(ID3)); const n = await s.tick(); assert.equal(n.status, 'sent'); assert.equal(n.request_id, ID3); assert.equal(z.sent.length, 2); assert.equal(z.plans().length, 2)
  s.end()
})

test('공용 live-runner 경로: 공용 큐의 가시 kind 는 kind-not-allowed(일반 tick 이 rejected 로 소비) → 가시 큐는 분리, 같은 ID 가 공용 쪽에 있으면 가시 발송 0', async () => {
  const w = world()
  const q = Object.fromEntries(L.REQ_FIELDS.map((k) => [k, 'x'])); Object.assign(q, { schema: 'maia.live-request.v1', project: 'MC', authority: 'owner-direct', request_id: ID1, kind: KIND, spec_sha: C.visibleSpecSha(KIND) }); q.request_sha = L.reqSha(q)
  assert.equal(L.validateRequest(q, ID1 + '.json', {}, Date.now()), 'kind-not-allowed')
  assert.ok(!Object.prototype.hasOwnProperty.call(L.CATALOG, KIND)); assert.deepEqual(L.KINDS, [SUMMARY])
  const vq = C.vpaths(w.base).queue; const sq = L.paths(w.base).queue
  assert.ok(!vq.startsWith(sq + path.sep) && vq !== sq) // 일반 tick 은 <base>/queue 의 *.json 만 본다
  for (const where of ['queue', 'claims', 'outcomes']) {
    const x = world(); x.approve(x.request(ID1)); fs.mkdirSync(L.paths(x.base)[where], { recursive: true }); fs.writeFileSync(path.join(L.paths(x.base)[where], ID1 + '.json'), '{}')
    const s = x.server(); const r = await s.tick(); assert.equal(r.skipped[0].reason, 'id-collides-headless', where); zero(x, where); s.end()
  }
})

test('연결 실패·대표님 우선: pid 재사용·부모 세션≠대상·cwd·MC_DESKTOP 둘·busy·권한 대기·KILL → 발송 0 (승인은 유효)', async () => {
  const cases = [
    ['adapter-unverified:parent-registry-stale-pid', (w) => w.stat(PPID, '999999')],
    ['adapter-unverified:parent-session-not-target', (w) => w.reg(PPID, { sessionId: OTHER_SID })],
    ['adapter-unverified:parent-cwd-mismatch', (w) => w.reg(PPID, { cwd: '/home/bestconsulting/mc-queue-candidate-20261215' })],
    ['adapter-unverified:target-ambiguous', (w) => { w.reg(4242, {}); w.stat(4242, '444215') }],
    ['owner-active:session-busy', (w) => w.reg(PPID, { status: 'busy' })],
    ['owner-active:session-not-quiet', (w) => { w.add({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input: {} }] } }); w.tick(60000) }],
    ['kill-switch', (w) => fs.writeFileSync(L.paths(w.base).kill, '')],
  ]
  for (const [reason, mut] of cases) {
    const w = world(); w.approve(w.request(ID1)); mut(w); const s = w.server(); const r = await s.tick()
    assert.equal(r.reason, reason); zero(w, reason); s.end()
  }
})

test('착수·완료 거부: 다른 출처 표지·주입 뒤 대표님 입력 → 인계 아님 / 쓰기 도구·대표님 개입 완료 → stopped·계획 닫힘, 2번 0', async () => {
  const mk = async () => { const w = world(); w.approve(w.request(ID1)); w.approve(w.request(ID2)); const s = w.server(); await s.tick(); return [w, s] }
  let [w, s] = await mk(); w.owner(w.sent[0].content); w.say(`MAIA-ACK ${ID1}`); assert.equal((await s.tick()).reason, 'awaiting-start:marker-foreign-source'); s.end()
  ;[w, s] = await mk(); w.inject(w.sent[0]); w.owner('잠깐'); w.say(`MAIA-ACK ${ID1}`); assert.equal((await s.tick()).reason, 'awaiting-start:superseded-before-start'); s.end()
  for (const bad of [(x) => x.finish(ID1, 'PASS', 'Edit'), (x) => { x.owner('중단'); x.say(C.doneLine(ID1, x.nonce(ID1), 'PASS')) }]) {
    ;[w, s] = await mk(); w.run(w.sent[0]); await s.tick(); bad(w); w.tick(60000)
    const r = await s.tick(); assert.equal(r.status, 'stopped'); assert.ok(fs.existsSync(path.join(C.vpaths(w.base).closed, r.plan_sha + '.json')))
    w.tick(60000); assert.equal((await s.tick()).reason, 'no-approved-visible-request'); assert.equal(w.sent.length, 1); s.end()
  }
})

test('사양·서버: 고정 사양 해시·도메인 분리, capability 는 claude/channel 하나, 소스에 프로세스 실행·네트워크·권한 중계·답장 도구·요약 승인 사슬 없음', async () => {
  assert.equal(C.VISIBLE_SPEC_PINNED[KIND], C.visibleSpecSha(KIND)); assert.notEqual(C.visibleSpecSha(KIND), L.specSha(SUMMARY)); assert.equal(C.visibleSpecSha(SUMMARY), null)
  assert.ok(C.visibleKindOk(KIND)); assert.deepEqual(Object.keys(C.VISIBLE_TASKS), [KIND])
  const inp = new PassThrough(); const out = new PassThrough(); const msgs = []; out.on('data', (d) => String(d).trim().split('\n').forEach((l) => msgs.push(JSON.parse(l))))
  LIVE.add(inp); C.serve({ in: inp, out, enabled: false, exitOnEnd: false, pollMs: 20 })
  inp.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2026-07-28' } }) + '\n')
  await new Promise((r) => setTimeout(r, 30)); inp.end()
  assert.deepEqual(msgs[0].result.capabilities, { experimental: { 'claude/channel': {} } })
  const src = fs.readFileSync(path.join(__dirname, 'channel-delivery.cjs'), 'utf8').split('\n').filter((l) => !l.trim().startsWith('//')).join('\n')
  for (const bad of [/require\(['"](child_process|net|http|https|dgram|tls)['"]\)/, /claude\/channel\/permission/, /tools\s*:\s*\{/, /tools\/call/, /require\([^)]*(chain-timer|standing-batch)/]) assert.ok(!bad.test(src), String(bad))
})

test('승인 서명·신뢰키: 신뢰 설정 없음·지문 불일치·다른 키 서명·키 바꿔치기(시작 뒤 파일 교체 포함)·쓰기 가능한 위치의 키 → 발송 0', async () => {
  const held = async (w, so, reason) => { const s = w.server(so); const r = await s.tick(); assert.equal(r.status, 'held', reason); assert.equal(r.reason, reason); zero(w, reason); s.end() }
  const skip = async (w, reason) => { const s = w.server(); const r = await s.tick(); assert.equal(r.skipped[0].reason, reason); zero(w, reason); s.end() }
  let w = world(); w.approve(w.request(ID1)); await held(w, { trustKey: null, trustFpr: null }, 'visible-trust-missing') // 기본(신뢰 설정 없음) = 0
  w = world(); w.approve(w.request(ID1)); await held(w, { trustFpr: 'a'.repeat(64) }, 'trust-fpr-mismatch')
  const atk = crypto.generateKeyPairSync('ed25519'); const atkFpr = C.spkiFpr(atk.publicKey)
  w = world(); w.approve(w.request(ID1), { _signer: atk.privateKey }); await skip(w, 'visible-approval-sig-invalid') // 신뢰 지문을 적고 다른 키로 서명
  w = world(); w.approve(w.request(ID1), { _signer: atk.privateKey, key_fpr: atkFpr }); await skip(w, 'visible-approval-key-untrusted') // 자기 키를 밝힌 승인
  // 서버 시작 뒤 신뢰 키 파일을 공격자 키로 교체: 시작 때 고정한 키만 쓴다
  w = world(); w.approve(w.request(ID1), { _signer: atk.privateKey, key_fpr: atkFpr }); const s = w.server()
  fs.writeFileSync(w.trustKey, atk.publicKey.export({ type: 'spki', format: 'pem' })); assert.equal((await s.tick()).skipped[0].reason, 'visible-approval-key-untrusted'); zero(w, 'swap-after-start'); s.end()
  await held(w, {}, 'trust-fpr-mismatch') // 교체 뒤 새로 시작해도 env 지문과 어긋나 0
  await held(w, { trustFpr: atkFpr, trustKey: path.join(w.base, 'k.pem') }, 'trust-key-in-writable-scope') // 기준 폴더 안 키(지문까지 맞춰도)
  fs.writeFileSync(path.join(w.base, 'k.pem'), atk.publicKey.export({ type: 'spki', format: 'pem' }), { mode: 0o600 })
  await held(w, { trustFpr: atkFpr, trustKey: path.join(w.appr, 'k.pem') }, 'trust-key-in-writable-scope') // 승인 폴더 안 키
  w = world(); w.approve(w.request(ID1)); fs.chmodSync(w.trustKey, 0o666); await held(w, {}, 'trust-key-untrusted')
  w = world(); w.approve(w.request(ID1)); await held(w, { trustKey: 'relative.pem' }, 'trust-config-invalid')
})

test('오래된 큐: 앞 25건 완료(손댐)·25건 무효/무승인이어도 뒤의 승인 요청에 도달해 1건 발송, 재발송 0', async () => {
  const w = world(); const id = (i) => `MC-LIVE-20261214T${String(100000 + i).slice(-6)}-${(0xa00000 + i).toString(16)}`
  fs.mkdirSync(L.paths(w.base).reserved, { recursive: true })
  for (let i = 0; i < 25; i++) { const r = w.request(id(i)); w.approve(r); fs.writeFileSync(path.join(L.paths(w.base).reserved, id(i) + '.json'), JSON.stringify({ request_id: id(i), plan_sha: 'b'.repeat(64) })) } // 이전 계획이 처리한 것
  for (let i = 25; i < 50; i++) { const r = w.request(id(i)); if (i % 2) w.approve(r, { _signer: crypto.generateKeyPairSync('ed25519').privateKey }) } // 무승인·위조
  const last = w.request(ID3); w.approve(last)
  const s = w.server(); const t0 = Date.now(); const r = await s.tick()
  assert.equal(r.status, 'sent'); assert.equal(r.request_id, ID3); assert.equal(w.sent.length, 1); assert.ok(Date.now() - t0 < 10000)
  for (let i = 0; i < 3; i++) { w.tick(30000); await s.tick() }
  assert.equal(w.sent.length, 1); for (let i = 0; i < 25; i++) assert.equal(w.claim(id(i)), null)
  s.end()
})
