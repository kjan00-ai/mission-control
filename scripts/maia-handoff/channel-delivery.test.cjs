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
// MC-SNAPSHOT-1301 실측 형태(격리 시험 세션 faa2df59 의 최종 end_turn 직후 레코드): 최상위·attachment 키 이름만 실제와 같게, 값은 원문 없는 자리표시.
const SNAP_REAL = () => ({ isSidechain: false, type: 'attachment', session_id: SID, userType: 'external', entrypoint: 'cli', version: '2.1.347', gitBranch: '', dataFlowOn: false,
  attachment: { type: 'prompt_snapshot', systemPrompt: null, tools: null, cliPrefix: null, reminderFold: null, systemTurns: null, toolChangeHeader: null, inlineTools: null, keptReminders: null, cutAtBoundary: null, echoWireToolInputs: null, contextRendering: null } })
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
  // 실측 형태(2026-12-15): 도구 호출 레코드 stop_reason=tool_use, 결과는 user 레코드의 tool_result(tool_use_id 연결). Glob 결과 = cwd 기준 상대 경로 줄.
  const rid = (p) => p + Math.random().toString(16).slice(2)
  const SPEC_FILES = C.VISIBLE_SPECS[KIND].files; w.SPEC_FILES = SPEC_FILES
  const DEF = { Glob: () => ({ input: { pattern: 'scripts/maia-handoff/*.cjs' }, result: SPEC_FILES.join('\n') }), Read: () => ({ input: { file_path: MC + '/' + SPEC_FILES[0] }, result: "1\t'use strict'" }), Grep: () => ({ input: { pattern: 'x' }, result: 'No matches found' }) }
  w.tool = (name, o) => {
    o = { ...(DEF[name] ? DEF[name]() : { input: { file_path: MC + '/x' }, result: 'ok' }), ...(o || {}) }
    const tid = o.id || rid('toolu_')
    add({ type: 'assistant', message: { id: rid('msg_'), stop_reason: 'tool_use', content: [{ type: 'tool_use', id: tid, name, input: o.input }] } })
    if (!o.noResult) add({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: o.resultFor || tid, content: o.result, ...(o.isError ? { is_error: true } : {}) }] } })
    return tid
  }
  // 턴 종료: end_turn 메시지 + 그 uuid 를 부모로 둔 stop_hook_summary(실측 표지). o.noSummary/o.stop/o.parent/o.prevented 로 변형.
  w.end = (t, o) => {
    o = o || {}
    add({ type: 'assistant', message: { id: o.msgId || rid('msg_'), stop_reason: 'stop' in o ? o.stop : 'end_turn', content: [{ type: 'text', text: t }] } })
    let last = entries[entries.length - 1].uuid
    // o.bridges: 최종 메시지와 표지 사이에 끼울 레코드 목록(각 항목 = 덮어쓸 필드, parentUuid 기본 = 직전 레코드) — MC-SNAPSHOT-1301 실측 형태 재현용
    for (const b of o.bridges || []) { add({ ...SNAP_REAL(), parentUuid: last, ...b }); last = entries[entries.length - 1].uuid }
    if (!o.noSummary) add({ type: 'system', subtype: 'stop_hook_summary', isSidechain: false, hookCount: 1, preventedContinuation: !!o.prevented, parentUuid: 'parent' in o ? o.parent : last })
  }
  w.owner = (t) => add({ type: 'user', message: { role: 'user', content: t } })
  w.nonce = (id) => w.claim(id).nonce
  w.run = (p) => { w.inject(p); w.say(`MAIA-ACK ${p.meta.request}`) } // 세션이 채널 메시지를 받고 ACK
  w.finish = (id, verdict, tool) => { w.tool(tool || 'Glob'); w.end(C.doneLine(id, w.nonce(id), verdict || 'PASS')) }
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
  assert.ok(C.visibleKindOk(KIND)); assert.deepEqual(Object.keys(C.VISIBLE_TASKS), [KIND, 'mc-docs-read-v1'])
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

// ================= MC-OPS-CAND-0724: 발송 앵커(READY)·앵커 완료 기록·L2 영수증·워렌 BLOCK =================
const TXF = (w) => path.join(w.tx, SID + '.jsonl')
const anchorOf = (w, id) => C.readAnchor(w.base, id).anchor
const compOf = (w, id) => C.readCompletion(w.base, id).rec
const two = (w) => { w.approve(w.request(ID1)); w.approve(w.request(ID2)) }
const step = (w, ms) => { w.tick(ms || 1000) }

test('OPS 즉시 완료·재시작·늦은 감시: 감시 전 완료돼도 앵커 뒤 기록으로 1회 판정, 재시작 뒤 같은 결과, 다음 ID 는 앞 PASS 완료 해시에 결속', async () => {
  const w = world(); two(w)
  const s1 = w.server(); const t1 = await s1.tick(); assert.equal(t1.status, 'sent'); assert.equal(w.sent.length, 1)
  const a1 = anchorOf(w, ID1); assert.ok(a1); assert.equal(a1.prev_completion_sha, 'none'); assert.equal(a1.seq, 1)
  assert.equal(a1.offset, fs.statSync(TXF(w)).size); assert.equal(a1.ino, String(fs.statSync(TXF(w)).ino)) // 전송 직전 로그 위치
  s1.end() // 감시 프로세스 사라짐
  // 감시가 없는 동안 세션이 즉시 수신·ACK·도구·DONE
  step(w); w.run(w.sent[0]); step(w); w.finish(ID1, 'PASS')
  step(w, 20 * 60 * 1000) // 늦은 감시(20분 뒤, 시간 초과 30분 안)
  const s2 = w.server() // 재시작
  assert.equal((await s2.tick()).status, 'handed-off')
  const t2 = await s2.tick(); assert.equal(t2.status, 'sent'); assert.equal(t2.request_id, ID2) // 1 완료 판정 → 세션이 이미 조용 → 2 발송
  const c1 = compOf(w, ID1); assert.equal(c1.verdict, 'PASS'); assert.equal(c1.session_id, SID); assert.equal(c1.nonce, a1.nonce); assert.equal(c1.anchor_sha, C.anchorSha(a1))
  s2.end(); const s3 = w.server() // 또 재시작: 완료 기록 불변·재발송 0
  w.tick(C.LIMITS.QUIET_MS + 1000); assert.match((await s3.tick()).reason, /^awaiting-start/)
  assert.deepEqual(compOf(w, ID1), c1)
  assert.equal(anchorOf(w, ID2).prev_completion_sha, c1.completion_sha); assert.equal(anchorOf(w, ID2).seq, 2)
  assert.equal(w.sent.length, 2); s3.end()
})

test('OPS 단계 시각: 수신(채널 레코드)·첫 도구·첫 출력·착수 기록·DONE·감지가 따로 기록되고 순서가 맞다', async () => {
  const w = world(); w.approve(w.request(ID1))
  const s = w.server(); await s.tick()
  step(w, 2000); w.inject(w.sent[0]); step(w, 2000); w.tool('Glob'); step(w, 2000); w.say(`MAIA-ACK ${ID1}`)
  step(w, 1000); assert.equal((await s.tick()).status, 'handed-off')
  step(w, 2000); w.tool('Read'); step(w, 2000); w.end(C.doneLine(ID1, w.nonce(ID1), 'PASS'))
  step(w, 3000); const r = await s.tick(); assert.equal(r.status, 'completed')
  const c = compOf(w, ID1); const T = (k) => Date.parse(c[k])
  for (const k of ['ready_at', 'sent_at', 'received_at', 'first_tool_at', 'first_output_at', 'start_recorded_at', 'done_at', 'detected_at']) assert.ok(Number.isFinite(T(k)), k)
  assert.ok(T('ready_at') <= T('sent_at') && T('sent_at') < T('received_at')); assert.ok(T('received_at') < T('first_tool_at')); assert.ok(T('first_tool_at') < T('first_output_at'))
  assert.ok(T('first_output_at') < T('start_recorded_at') && T('start_recorded_at') < T('done_at') && T('done_at') < T('detected_at'))
  assert.notEqual(c.received_at, c.first_output_at) // 시작(수신) ≠ 실제 첫 출력
  assert.deepEqual(c.tools, ['Glob', 'Read']); s.end()
})

test('OPS 잘린·교체·다시 쓴 로그: 앵커 뒤 판정 불가 → LOG-* 완료 기록·정지, 다음 ID 발송 0', async () => {
  const cases = [
    ['LOG-TRUNCATED', (w) => { const f = TXF(w); fs.truncateSync(f, anchorOf(w, ID1).offset - 10) }],
    ['LOG-ROTATED', (w) => { const f = TXF(w); fs.renameSync(f, f + '.1'); fs.copyFileSync(f + '.1', f) }], // 이름 바꾸기 회전(다른 inode)
    ['LOG-ROTATED', (w) => { const f = TXF(w); const raw = fs.readFileSync(f); fs.unlinkSync(f); fs.writeFileSync(f, raw) }], // 지우고 재생성(inode 재사용 가능 → 생성 시각으로 검출)
    ['LOG-REWRITTEN', (w) => { w.entries[1].message.content[0].text = '이전 답변(수정됨)'; w.add({ type: 'system', content: 'x' }) }],
  ]
  for (const [want, damage] of cases) {
    const w = world(); two(w); const s = w.server(); await s.tick()
    step(w); w.run(w.sent[0]); step(w); assert.equal((await s.tick()).status, 'handed-off'); w.finish(ID1, 'PASS')
    damage(w); step(w, C.LIMITS.QUIET_MS + 1000)
    const r = await s.tick(); assert.equal(r.status, 'stopped', want); assert.equal(r.reason, 'completed-not-pass')
    assert.equal(compOf(w, ID1).verdict, want)
    step(w, 60000); await s.tick(); assert.equal(w.sent.length, 1, want + ': 다음 발송 0'); assert.equal(w.claim(ID2), null); s.end()
  }
})

test('OPS 재생·다른 세션·수동 입력: 앵커 이전/다른 세션 기록은 증거 아님, 대표님 입력 = 정지, 재생된 DONE 은 판정을 바꾸지 않음', async () => {
  // (a) 다른 세션의 같은 표지·DONE 은 무시 → 시간 초과 전까지 대기
  const a = world(); two(a); const sa = a.server(); await sa.tick()
  step(a); a.run(a.sent[0]); step(a); assert.equal((await sa.tick()).status, 'handed-off')
  a.add({ type: 'assistant', sessionId: OTHER_SID, message: { content: [{ type: 'text', text: C.doneLine(ID1, a.nonce(ID1), 'PASS') }] } })
  step(a, C.LIMITS.QUIET_MS + 1000); assert.equal((await sa.tick()).reason, 'awaiting-completion'); assert.equal(compOf(a, ID1), undefined); sa.end()
  // (b) 대표님 수동 입력 뒤 DONE → OWNER-INTERRUPTED, 다음 0
  const b = world(); two(b); const sb = b.server(); await sb.tick()
  step(b); b.run(b.sent[0]); step(b); await sb.tick(); b.owner('잠깐, 다른 거 먼저'); step(b); b.finish(ID1, 'PASS')
  step(b, C.LIMITS.QUIET_MS + 1000); const rb = await sb.tick(); assert.equal(rb.status, 'stopped'); assert.equal(compOf(b, ID1).verdict, 'OWNER-INTERRUPTED')
  step(b, 60000); await sb.tick(); assert.equal(b.sent.length, 1); sb.end()
  // (c) 재생: 완료 기록 뒤 같은 채널 레코드·DONE 을 다시 써도 기록·발송 불변
  const c = world(); c.approve(c.request(ID1)); const sc = c.server(); await sc.tick()
  step(c); c.run(c.sent[0]); step(c); await sc.tick(); c.finish(ID1, 'PASS'); step(c, C.LIMITS.QUIET_MS + 1000)
  assert.equal((await sc.tick()).status, 'completed'); const before = compOf(c, ID1)
  c.inject(c.sent[0]); c.say(C.doneLine(ID1, c.nonce(ID1), 'FAIL')); step(c, 60000); await sc.tick()
  assert.deepEqual(compOf(c, ID1), before); assert.equal(c.sent.length, 1); sc.end()
  // (d) 앵커 이전 기록: 발송 전에 이미 있던 ACK·DONE 모양 줄은 착수 증거가 아니다
  const d = world(); d.approve(d.request(ID1)); d.say(`MAIA-ACK ${ID1}`); step(d, C.LIMITS.QUIET_MS + 1000)
  const sd = d.server(); await sd.tick(); const ad = C.readAnchored(anchorOf(d, ID1)); assert.equal(ad.entries.length, 0)
  step(d, 60000); assert.match((await sd.tick()).reason, /^awaiting-start:handoff-not-received/); sd.end()
})

test('OPS 훅 중복·전송 여부 불명확: 같은 ID 두 번째 전송 거부(앵커 배타), 앵커 기록 실패 = 전송 0·보류, 앵커 뒤 전송 불명 = 재발송 0', async () => {
  // (a) 같은 선점으로 deliver 두 번(훅·인스턴스 중복)
  const w = world(); w.approve(w.request(ID1)); const s = w.server(); await s.tick(); assert.equal(w.sent.length, 1)
  const tr = C.loadTrust(w.trustKey, w.fpr, w.base, w.appr).trust
  const plan = fs.readdirSync(C.vpaths(w.base).plans)[0].slice(0, -5)
  const pl = JSON.parse(fs.readFileSync(path.join(C.vpaths(w.base).plans, plan + '.json'), 'utf8'))
  const extra = []
  const deps = C.makeDeps({ ppid: PPID, sessionsDir: w.sessions, procDir: w.proc, txDir: w.tx, notify: (p) => extra.push(p), initialized: () => true, base: w.base, approvalDir: w.appr, trust: tr,
    bound: { [ID1]: { request_sha: pl.jobs[0].request_sha, approval_sha: pl.jobs[0].approval_sha, seq: 1, prev: null } }, planSha: plan, now: () => w.nowMs() })
  const dr = await deps.adapter.deliver({ target: { route: 'MC_DESKTOP', session_id: SID }, request_id: ID1, nonce: w.nonce(ID1), text: 'x' })
  assert.equal(dr.ok, false); assert.equal(dr.reason, 'anchor-exists'); assert.equal(extra.length, 0); s.end()
  // (b) 앵커를 쓸 수 없으면 전송 0 → 전송 불명 보류, 재발송 0
  const b = world(); b.approve(b.request(ID1)); fs.mkdirSync(path.join(b.base, 'visible'), { recursive: true }); fs.writeFileSync(C.vpaths(b.base).anchors, 'not-a-dir')
  const sb = b.server(); const rb = await sb.tick(); assert.equal(rb.reason, 'delivery-unconfirmed-hold'); assert.equal(b.sent.length, 0)
  step(b, 60000); await sb.tick(); assert.equal(b.sent.length, 0); sb.end()
  // (c) 앵커 뒤 전송이 실제로 안 갔는지 모름(채널 레코드 없음) → 착수 창 지나면 보류, 재발송 0
  const c = world(); two(c); const sc = c.server(); await sc.tick(); assert.ok(anchorOf(c, ID1))
  step(c, 16 * 60 * 1000); assert.equal((await sc.tick()).reason, 'start-unconfirmed-hold')
  step(c, 60000); await sc.tick(); assert.equal(c.sent.length, 1); assert.equal(c.claim(ID2), null); sc.end()
})

test('OPS 시간 초과: 착수 뒤 COMPLETION_TIMEOUT_MS 안에 DONE 없음 → TIMEOUT 기록·정지, 다음 0 / 그 전에는 대기', async () => {
  const w = world(); two(w); const s = w.server(); await s.tick()
  step(w); w.run(w.sent[0]); step(w); await s.tick()
  step(w, C.LIMITS.COMPLETION_TIMEOUT_MS - 60000); assert.equal((await s.tick()).reason, 'awaiting-completion')
  step(w, 61000); const r = await s.tick(); assert.equal(r.status, 'stopped'); assert.equal(compOf(w, ID1).verdict, 'TIMEOUT')
  w.finish(ID1, 'PASS'); step(w, C.LIMITS.QUIET_MS + 1000); await s.tick() // 늦게 온 DONE 은 판정을 바꾸지 않는다
  assert.equal(compOf(w, ID1).verdict, 'TIMEOUT'); assert.equal(w.sent.length, 1); s.end()
})

test('OPS 앵커 조각 줄: 앵커 시점에 쓰는 중이던 줄과 아직 안 끝난 끝 줄은 판정에서 제외', () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'mcq-anc-')); const f = path.join(d, 'tx.jsonl')
  fs.writeFileSync(f, '{"a":1}\n{"b":', { mode: 0o600 }); const st = C.txState(f)
  const an = { schema: C.ANCHOR_SCHEMA, request_id: ID1, seq: 1, plan_sha: 'x', session_id: SID, nonce: 'n', tx: f, dev: st.dev, ino: st.ino, btime: st.btime, offset: st.size, tail_sha: st.tail_sha, prev_completion_sha: 'none', at: iso(0) }
  fs.appendFileSync(f, '2}\n{"c":3}\n{"d":'); const r = C.readAnchored(an); assert.deepEqual(r.entries, [{ c: 3 }])
  fs.appendFileSync(f, '4}\n'); assert.deepEqual(C.readAnchored(an).entries, [{ c: 3 }, { d: 4 }])
})

test('OPS 다음 ID 결속: 앞 작업 완료 기록이 없거나 PASS 가 아니거나 다른 세션이면 어댑터가 전송 거부(단계 우회 방어)', async () => {
  const w = world(); two(w); const s = w.server(); await s.tick(); s.end()
  const tr = C.loadTrust(w.trustKey, w.fpr, w.base, w.appr).trust
  const planSha = fs.readdirSync(C.vpaths(w.base).plans)[0].slice(0, -5)
  const pl = JSON.parse(fs.readFileSync(path.join(C.vpaths(w.base).plans, planSha + '.json'), 'utf8'))
  const notes = []
  const deps = C.makeDeps({ ppid: PPID, sessionsDir: w.sessions, procDir: w.proc, txDir: w.tx, notify: (p) => notes.push(p), initialized: () => true, base: w.base, approvalDir: w.appr, trust: tr, planSha, now: () => w.nowMs(),
    bound: { [ID1]: { request_sha: pl.jobs[0].request_sha, approval_sha: pl.jobs[0].approval_sha, seq: 1, prev: null }, [ID2]: { request_sha: pl.jobs[1].request_sha, approval_sha: pl.jobs[1].approval_sha, seq: 2, prev: ID1 } } })
  // ID2 선점을 직접 만들어도(단계 우회 흉내) 앞 완료 기록이 없으면 전송 0
  const cl = { request_id: ID2, plan_sha: planSha, route: 'MC_DESKTOP', session_id: SID, nonce: 'abcdefabcdef', at: iso(w.nowMs()) }
  fs.mkdirSync(path.join(w.base, 'handoff', 'claims'), { recursive: true }); fs.writeFileSync(path.join(w.base, 'handoff', 'claims', ID2 + '.json'), JSON.stringify(cl), { mode: 0o600 })
  const r = await deps.adapter.deliver({ target: { route: 'MC_DESKTOP', session_id: SID }, request_id: ID2, nonce: cl.nonce, text: 'x' })
  assert.equal(r.ok, false); assert.equal(r.reason, 'predecessor-completion-missing'); assert.equal(notes.length, 0); assert.equal(anchorOf(w, ID2), undefined)
  const r2 = await deps.adapter.deliver({ target: { route: 'MC_DESKTOP', session_id: SID }, request_id: ID2, nonce: 'ffffffffffff', text: 'x' })
  assert.equal(r2.reason, 'claim-binding-mismatch'); assert.equal(notes.length, 0)
})

test('OPS 정적: 새 코드에도 프로세스 실행·네트워크·워렌 깨우기 송신 없음, 기본 꺼짐 유지', () => {
  const src = fs.readFileSync(path.join(__dirname, 'channel-delivery.cjs'), 'utf8')
  for (const bad of ['child_process', "require('http", "require('https", "require('net')", 'fetch(', 'gh api', 'spawn(', 'execFile', 'MAIA-WAKE']) assert.equal(src.includes(bad), false, bad)
  assert.match(src, /process\.env\[ENABLE_ENV\] === '1'/)
})

test('OPS 남의 완료 기록: 다른 nonce·세션으로 만든 완료 기록이 미리 있으면 완료로 세지 않고 다음 ID 0', async () => {
  for (const o of [{ nonce: '000000000000' }, { session_id: OTHER_SID }]) {
    const w = world(); two(w); const s = w.server(); await s.tick()
    step(w); w.run(w.sent[0]); step(w); assert.equal((await s.tick()).status, 'handed-off')
    const a = anchorOf(w, ID1)
    const fake = { schema: C.COMP_SCHEMA, request_id: ID1, seq: 1, plan_sha: a.plan_sha, session_id: SID, nonce: a.nonce, anchor_sha: C.anchorSha(a), verdict: 'PASS', ready_at: a.at, sent_at: null, received_at: null, start_recorded_at: null, first_output_at: null, first_tool_at: null, done_at: null, detected_at: iso(w.nowMs()), tools: [], ...o }
    fake.completion_sha = C.compSha(fake)
    fs.mkdirSync(C.vpaths(w.base).completions, { recursive: true }); fs.writeFileSync(path.join(C.vpaths(w.base).completions, ID1 + '.json'), JSON.stringify(fake), { mode: 0o600 })
    step(w, C.LIMITS.QUIET_MS + 1000); const r = await s.tick(); assert.equal(r.reason, 'completion-unknown', JSON.stringify(o))
    assert.equal(w.sent.length, 1); assert.equal(w.claim(ID2), null); s.end()
  }
})

test('OPS L2(0743): require-l2 계획은 대기가 아니라 발송 전 명시적 정지(사유 기록), 요청은 보류 표시로 재선택 0, 포트·영수증은 서명·출처 검증 없이는 언제나 거부', async () => {
  assert.equal(C.WARREN_WAKE.supported, false); assert.equal(C.L2_SOURCE.verified, false)
  assert.equal(C.planPolicyFor([KIND]), H.POLICY_OFFLINE); assert.equal(C.planPolicyFor(['unknown-kind']), H.POLICY_L2); assert.equal(C.planPolicyFor([]), H.POLICY_L2)
  const w = world(); two(w)
  const tr = C.loadTrust(w.trustKey, w.fpr, w.base, w.appr).trust
  const target = { route: 'MC_DESKTOP', session_id: SID }
  const jobs = [ID1, ID2].map((id, i) => { const e = C.eligible({ base: w.base, approvalDir: w.appr, trust: tr }, id, target, w.nowMs()); return { seq: i + 1, request_id: id, request_sha: e.req.request_sha, approval_sha: e.approval.approval_sha } })
  const pl = { schema: 'maia.mc-visible-plan.v1', policy: H.POLICY_L2, jobs, at: iso(w.nowMs()) }; pl.plan_sha = C.vplanSha(pl)
  fs.mkdirSync(C.vpaths(w.base).plans, { recursive: true }); fs.writeFileSync(path.join(C.vpaths(w.base).plans, pl.plan_sha + '.json'), JSON.stringify(pl), { mode: 0o600 })
  const s = w.server(); const r = await s.tick()
  assert.equal(r.status, 'stopped'); assert.equal(r.reason, 'l2-source-unverified'); assert.equal(r.plan_sha, pl.plan_sha)
  const closed = JSON.parse(fs.readFileSync(path.join(C.vpaths(w.base).closed, pl.plan_sha + '.json'), 'utf8')); assert.equal(closed.status, 'stopped'); assert.equal(closed.reason, 'l2-source-unverified')
  zero(w, 'l2-stop'); assert.equal(w.reserved().length, 0); assert.equal(anchorOf(w, ID1), undefined)
  for (let i = 0; i < 3; i++) { w.tick(60000); const t = await s.tick(); assert.notEqual(t.status, 'sent'); assert.equal(w.sent.length, 0) } // 같은 요청 재선택·발송 0
  s.end()
  // 포트: 유효 서명 영수증·신뢰키가 있어도 출처 검증 전 = 거부
  const l2 = fs.mkdtempSync(path.join(os.tmpdir(), 'mcq-l2-')); const lk = crypto.generateKeyPairSync('ed25519'); const l2Trust = { key: lk.publicKey, fpr: C.spkiFpr(lk.publicKey) }
  const deps = C.makeDeps({ ppid: PPID, sessionsDir: w.sessions, procDir: w.proc, txDir: w.tx, notify: () => {}, initialized: () => true, base: w.base, approvalDir: w.appr, trust: tr, l2Dir: l2, l2Trust, bound: {}, planSha: pl.plan_sha, now: () => w.nowMs() })
  const x = { plan_sha: pl.plan_sha, predecessor_id: ID1, successor_id: ID2 }
  const rc = (o) => { const { _signer, ...rest } = o || {}; const q = { schema: C.L2R_SCHEMA, project: 'MC', reviewer: 'warren', author: 'claude-mc-desktop', independent: true, verdict: 'PASS', plan_sha: pl.plan_sha, predecessor_id: ID1, successor_id: ID2, completion_sha: 'c'.repeat(64), session_id: SID, issued_at: iso(w.nowMs()), valid_until: iso(w.nowMs() + 10 * 60 * 1000), key_fpr: l2Trust.fpr, ...rest }; q.receipt_sha = C.l2rSha(q); if (!('sig' in rest)) q.sig = crypto.sign(null, C.l2rPayload(q), _signer || lk.privateKey).toString('base64'); fs.writeFileSync(path.join(l2, ID2 + '.json'), JSON.stringify(q), { mode: 0o600 }) }
  rc(); assert.equal((await deps.l2Receipt(x)).reason, 'l2-source-unverified')
  // 영수증 검사기(미래 경로 단위 시험): 신뢰키 없음·서명 없음·다른 키·지문 불일치·변조 = 거부, 유효 서명만 통과
  const xx = { ...x, completion_sha: 'c'.repeat(64), session_id: SID, detected_at: iso(w.nowMs() - 1000) }
  const chk = () => C.checkL2Receipt(l2, w.base, xx, w.nowMs(), l2Trust)
  rc(); assert.equal(C.checkL2Receipt(l2, w.base, xx, w.nowMs(), null).reason, 'l2-source-unverified')
  rc({ sig: '' }); assert.equal(chk().reason, 'l2-sig-missing')
  const atk = crypto.generateKeyPairSync('ed25519')
  rc({ _signer: atk.privateKey }); assert.equal(chk().reason, 'l2-sig-invalid')
  rc({ key_fpr: C.spkiFpr(atk.publicKey), _signer: atk.privateKey }); assert.equal(chk().reason, 'l2-key-untrusted')
  { rc(); const f = path.join(l2, ID2 + '.json'); const q = JSON.parse(fs.readFileSync(f, 'utf8')); delete q.sig; fs.writeFileSync(f, JSON.stringify(q), { mode: 0o600 }); assert.equal(chk().reason, 'l2-receipt-invalid') } // 서명 칸 없는 옛 형식
  { rc(); const f = path.join(l2, ID2 + '.json'); const q = JSON.parse(fs.readFileSync(f, 'utf8')); q.session_id = OTHER_SID; q.receipt_sha = C.l2rSha(q); fs.writeFileSync(f, JSON.stringify(q), { mode: 0o600 }); assert.equal(chk().reason, 'l2-sig-invalid') } // 서명 뒤 변조(해시는 다시 맞춤)
  rc(); assert.equal(chk().ok, true)
})

// ================= MC-OPS-L2-FIX-0743: 실제 최종 end_turn · 연결된 성공 결과 · 이미 남은 기록 재검증 =================
// 1건 발송·착수까지 진행한 세계를 만들고, 세션 행동(act)을 기록한 뒤 판정을 본다. 2건 계획이므로 PASS 가 아니면 2번 발송 0 을 함께 확인한다.
async function judged(act, o) {
  o = o || {}
  const w = world(); two(w); const s = w.server(); await s.tick()
  step(w); w.run(w.sent[0]); step(w); assert.equal((await s.tick()).status, 'handed-off')
  act(w); step(w, o.wait || C.LIMITS.QUIET_MS + 1000)
  const r = await s.tick()
  return { w, s, r, c: compOf(w, ID1) }
}
const mustStop = async (label, act, want) => {
  const { w, s, r, c } = await judged(act)
  assert.equal(r.status, 'stopped', label + ' ' + JSON.stringify(r)); assert.equal(r.reason, 'completed-not-pass', label)
  assert.equal(c.verdict, want, label); assert.equal(c.schema, C.COMP_SCHEMA)
  step(w, 60000); await s.tick(); assert.equal(w.sent.length, 1, label + ': 후속 발송 0'); assert.equal(w.claim(ID2), null, label); s.end()
  return c
}
const mustWait = async (label, act) => {
  const { w, s, r, c } = await judged(act)
  assert.equal(r.reason, 'awaiting-completion', label); assert.equal(c, undefined, label + ': 완료 기록 0')
  step(w, C.LIMITS.COMPLETION_TIMEOUT_MS); const t = await s.tick(); assert.equal(t.status, 'stopped', label); assert.equal(compOf(w, ID1).verdict, 'TIMEOUT', label)
  assert.equal(w.sent.length, 1, label + ': 후속 발송 0'); s.end()
}
const D = (w, v) => C.doneLine(ID1, w.nonce(ID1), v || 'PASS')
const OUTSIDE = '/home/bestconsulting/other-project/x.cjs'

test('0743 end_turn: 최종 end_turn 메시지의 마지막 줄 DONE + 턴 종료 표지 연결일 때만 PASS, 근거가 완료 기록에 남는다', async () => {
  const { w, s, r, c } = await judged((x) => { x.tool('Glob'); x.end(D(x)) })
  assert.equal(r.status, 'sent'); assert.equal(r.request_id, ID2); assert.equal(c.verdict, 'PASS')
  assert.deepEqual(Object.keys(c.evidence).sort(), C.EVIDENCE_FIELDS.slice().sort())
  assert.equal(c.evidence.criteria, C.CRITERIA); assert.equal(c.evidence.tool_calls, 1); assert.equal(c.evidence.tool_results_ok, 1); assert.equal(c.evidence.files_required, 9); assert.equal(c.evidence.files_confirmed, 9)
  const fin = w.entries.filter((e) => e.type === 'assistant').pop(); const sum = w.entries.filter((e) => e.subtype === 'stop_hook_summary').pop()
  assert.equal(c.evidence.final_uuid, fin.uuid); assert.equal(c.evidence.turn_end_uuid, sum.uuid); assert.equal(c.done_at, fin.timestamp)
  s.end()
})

test('0743 end_turn 부정: 중간 DONE·다른 턴 DONE·턴 종료 비정상·도구 섞인 최종 메시지·DONE 뒤 군말·PASS/FAIL 동시 → 정지, 후속 0', async () => {
  await mustStop('중간 DONE 뒤 도구 계속', (x) => { x.add({ type: 'assistant', message: { id: 'm-mid', stop_reason: 'tool_use', content: [{ type: 'text', text: D(x) }] } }); x.tool('Glob'); x.end('확인을 마쳤습니다') }, 'DONE-NOT-FINAL')
  await mustStop('첫 턴이 DONE 없이 종료(다른 턴의 DONE 무효)', (x) => { x.tool('Glob'); x.end('중간 보고'); x.tool('Glob'); x.end(D(x)) }, 'ENDED-WITHOUT-DONE')
  await mustStop('end_turn 아닌 ACK 메시지에 종료 표지', (x) => { x.add({ type: 'system', subtype: 'stop_hook_summary', isSidechain: false, preventedContinuation: false, parentUuid: x.entries[x.entries.length - 1].uuid }) }, 'TURN-NOT-END-TURN')
  await mustStop('max_tokens 로 끝남', (x) => { x.tool('Glob'); x.end(D(x), { stop: 'max_tokens' }) }, 'TURN-NOT-END-TURN')
  await mustStop('같은 메시지에 도구 호출', (x) => { x.tool('Glob'); x.add({ type: 'assistant', message: { id: 'm-fin', stop_reason: 'end_turn', content: [{ type: 'tool_use', id: 'toolu_late', name: 'Glob', input: { pattern: '*' } }] } }); x.end(D(x), { msgId: 'm-fin' }) }, 'TURN-END-WITH-TOOL')
  await mustStop('DONE 뒤 군말', (x) => { x.tool('Glob'); x.end(D(x) + '\n추가 설명') }, 'DONE-NOT-FINAL')
  await mustStop('PASS·FAIL 동시', (x) => { x.tool('Glob'); x.end(D(x, 'FAIL') + '\n' + D(x)) }, 'DONE-AMBIGUOUS')
  await mustStop('모델 FAIL', (x) => { x.tool('Glob'); x.end(D(x, 'FAIL')) }, 'FAIL')
})

test('0743 턴 종료 불명 = 대기 → 시간 초과 = 정지: 표지 없음·표지 부모 불일치·Stop 훅이 종료를 막음', async () => {
  await mustWait('표지 없음', (x) => { x.tool('Glob'); x.end(D(x), { noSummary: true }) })
  await mustWait('표지 부모 불일치', (x) => { x.tool('Glob'); x.end(D(x), { parent: 'someone-else' }) })
  await mustWait('Stop 훅 차단(턴 계속)', (x) => { x.tool('Glob'); x.end(D(x), { prevented: true }) })
  // 차단 뒤 실제로 이어진 턴이 정상 종료하면 그 최종 메시지로 판정
  const { w, s, c } = await judged((x) => { x.tool('Glob'); x.end('계속합니다', { prevented: true }); x.end(D(x)) })
  assert.equal(c.verdict, 'PASS'); assert.equal(w.sent.length, 2); s.end()
})

test('0743 읽기 성공: 도구 오류·결과 누락·연결 안 된 결과·중복 결과·도구 0·부분 확인·범위 밖·사양 밖 도구 → PASS 아님, 후속 0', async () => {
  const all = (x) => x.SPEC_FILES.join('\n')
  await mustStop('is_error', (x) => { x.tool('Glob', { isError: true }); x.end(D(x)) }, 'TOOL-ERROR')
  await mustStop('<tool_use_error>', (x) => { x.tool('Glob', { result: '<tool_use_error>Path does not exist</tool_use_error>' }); x.end(D(x)) }, 'TOOL-ERROR')
  await mustStop('성공 1 + 오류 1', (x) => { x.tool('Glob'); x.tool('Read', { isError: true }); x.end(D(x)) }, 'TOOL-ERROR')
  await mustStop('결과 누락', (x) => { x.tool('Glob'); x.tool('Read', { noResult: true }); x.end(D(x)) }, 'TOOL-RESULT-MISSING')
  await mustStop('연결 안 된 결과', (x) => { x.tool('Glob', { resultFor: 'toolu_nobody' }); x.end(D(x)) }, 'TOOL-RESULT-UNLINKED')
  await mustStop('중복 결과', (x) => { const id = x.tool('Glob'); x.add({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: all(x) }] } }); x.end(D(x)) }, 'TOOL-RESULT-DUPLICATE')
  await mustStop('도구 0', (x) => { x.end(D(x)) }, 'NO-TOOL-EVIDENCE')
  await mustStop('부분 확인(8/9)', (x) => { x.tool('Glob', { result: x.SPEC_FILES.slice(1).join('\n') }); x.end(D(x)) }, 'PASS-UNVERIFIED')
  await mustStop('파일 없음 결과', (x) => { x.tool('Glob', { result: 'No files found' }); x.end(D(x)) }, 'PASS-UNVERIFIED')
  await mustStop('다른 폴더 목록', (x) => { x.tool('Glob', { input: { pattern: '*.cjs', path: MC + '/scripts' }, result: x.SPEC_FILES.map((f) => f.replace('scripts/maia-handoff/', 'other/')).join('\n') }); x.end(D(x)) }, 'PASS-UNVERIFIED')
  await mustStop('범위 밖 Read', (x) => { x.tool('Read', { input: { file_path: OUTSIDE } }); x.end(D(x)) }, 'OUT-OF-SCOPE')
  await mustStop('범위 밖 Glob path', (x) => { x.tool('Glob', { input: { pattern: '*', path: path.dirname(OUTSIDE) } }); x.end(D(x)) }, 'OUT-OF-SCOPE')
  await mustStop('.. 패턴', (x) => { x.tool('Glob', { input: { pattern: '../other/**' } }); x.end(D(x)) }, 'OUT-OF-SCOPE')
  await mustStop('.. 로 빠지는 Read', (x) => { x.tool('Read', { input: { file_path: MC + '/../other-project/x.cjs' } }); x.end(D(x)) }, 'OUT-OF-SCOPE')
  await mustStop('사양 밖 도구', (x) => { x.tool('Bash', { input: { command: 'ls' } }); x.end(D(x)) }, 'NOT-READ-ONLY')
  await mustStop('id 없는 tool_use', (x) => { x.add({ type: 'assistant', message: { id: 'm1', stop_reason: 'tool_use', content: [{ type: 'tool_use', name: 'Glob', input: { pattern: '*' } }] } }); x.end(D(x)) }, 'TOOL-USE-INVALID')
})

test('0743 읽기 성공 긍정: 절대 경로 Glob 결과·파일별 Read·하위 path 기준 상대 결과·배열 결과·사이드체인 무시', async () => {
  for (const [label, act] of [
    ['절대 경로', (x) => { x.tool('Glob', { result: x.SPEC_FILES.map((f) => MC + '/' + f).join('\n') }) }],
    ['파일별 Read', (x) => { for (const f of x.SPEC_FILES) x.tool('Read', { input: { file_path: MC + '/' + f } }) }],
    ['하위 path 기준', (x) => { x.tool('Glob', { input: { pattern: '*.cjs', path: MC + '/scripts/maia-handoff' }, result: x.SPEC_FILES.map((f) => path.basename(f)).join('\n') }) }],
    ['배열 결과·사이드체인', (x) => { x.add({ type: 'assistant', isSidechain: true, message: { id: 'sc', stop_reason: 'end_turn', content: [{ type: 'text', text: D(x, 'FAIL') }] } }); const id = 'toolu_arr'; x.add({ type: 'assistant', message: { id: 'ma', stop_reason: 'tool_use', content: [{ type: 'tool_use', id, name: 'Glob', input: { pattern: '**/*.cjs' } }] } }); x.add({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: [{ type: 'text', text: x.SPEC_FILES.join('\n') }] }] } }) }],
  ]) {
    const { w, s, c } = await judged((x) => { act(x); x.end(`MAIA-ACK ${ID1}\n확인 완료\n` + D(x)) })
    assert.equal(c.verdict, 'PASS', label); assert.equal(c.evidence.files_confirmed, 9, label); assert.equal(w.sent.length, 2, label); s.end()
  }
})

test('0743 이미 남은 기록: v1 완료 기록·v1 앵커 = 정지, 위조 v2 PASS = 재검증 실패 정지, 바꾼 PASS 기록으로 다음 ID 전송 거부', async () => {
  // (a) v1 완료 기록(같은 nonce·세션)
  {
    const { w, s, r, c } = await judged((x) => { const a = anchorOf(x, ID1); const v1 = { schema: 'maia.mc-visible-completion.v1', request_id: ID1, seq: 1, plan_sha: a.plan_sha, session_id: SID, nonce: a.nonce, anchor_sha: C.anchorSha(a), verdict: 'PASS', completion_sha: 'a'.repeat(64) }; fs.mkdirSync(C.vpaths(x.base).completions, { recursive: true }); fs.writeFileSync(path.join(C.vpaths(x.base).completions, ID1 + '.json'), JSON.stringify(v1), { mode: 0o600 }) })
    assert.equal(r.status, 'stopped'); assert.equal(c, undefined); assert.equal(C.readCompletion(w.base, ID1).legacy, true); assert.equal(w.sent.length, 1); s.end()
  }
  // (b) v1 앵커(강화 전 발송분): 완료 판정 대신 정지
  {
    const { w, s, r } = await judged((x) => { x.tool('Glob'); x.end(D(x)); const f = path.join(C.vpaths(x.base).anchors, ID1 + '.json'); const a = JSON.parse(fs.readFileSync(f, 'utf8')); delete a.kind; a.schema = 'maia.mc-visible-anchor.v1'; fs.chmodSync(f, 0o600); fs.writeFileSync(f, JSON.stringify(a)) })
    assert.equal(r.status, 'stopped'); assert.equal(compOf(w, ID1), undefined); assert.equal(w.sent.length, 1); s.end()
  }
  // (c) 위조 v2 PASS(같은 nonce·세션·앵커 해시·자기 해시) — 로그에는 완료 근거 없음
  {
    const { w, s, r } = await judged((x) => {
      const a = anchorOf(x, ID1)
      const fake = { schema: C.COMP_SCHEMA, request_id: ID1, seq: 1, plan_sha: a.plan_sha, session_id: SID, nonce: a.nonce, anchor_sha: C.anchorSha(a), verdict: 'PASS', ready_at: a.at, sent_at: null, received_at: null, start_recorded_at: null, first_output_at: null, first_tool_at: null, done_at: null, detected_at: iso(x.nowMs()), tools: ['Glob'],
        evidence: { criteria: C.CRITERIA, turn_end_uuid: 'x', final_uuid: 'y', tool_calls: 1, tool_results_ok: 1, files_required: 9, files_confirmed: 9 } }
      fake.completion_sha = C.compSha(fake); fs.mkdirSync(C.vpaths(x.base).completions, { recursive: true }); fs.writeFileSync(path.join(C.vpaths(x.base).completions, ID1 + '.json'), JSON.stringify(fake), { mode: 0o600 })
    })
    assert.equal(r.status, 'stopped'); assert.equal(w.sent.length, 1); s.end()
  }
  // (d) 정상 PASS 기록의 근거 uuid 를 바꾸고 해시를 다시 맞춰도: 재검증 실패 + 어댑터 직접 전송도 거부
  {
    const w = world(); two(w); const s = w.server(); await s.tick()
    step(w); w.run(w.sent[0]); step(w); await s.tick(); w.tool('Glob'); w.end(D(w)); step(w, C.LIMITS.QUIET_MS + 1000)
    const planSha = fs.readdirSync(C.vpaths(w.base).plans)[0].slice(0, -5)
    const tr = C.loadTrust(w.trustKey, w.fpr, w.base, w.appr).trust
    const pl = JSON.parse(fs.readFileSync(path.join(C.vpaths(w.base).plans, planSha + '.json'), 'utf8'))
    const notes = []
    const deps = C.makeDeps({ ppid: PPID, sessionsDir: w.sessions, procDir: w.proc, txDir: w.tx, notify: (p) => notes.push(p), initialized: () => true, base: w.base, approvalDir: w.appr, trust: tr, planSha, now: () => w.nowMs(),
      bound: { [ID1]: { request_sha: pl.jobs[0].request_sha, approval_sha: pl.jobs[0].approval_sha, seq: 1, prev: null }, [ID2]: { request_sha: pl.jobs[1].request_sha, approval_sha: pl.jobs[1].approval_sha, seq: 2, prev: ID1 } } })
    const claim = w.claim(ID1); assert.equal((await deps.completion({ request_id: ID1, claim })).verdict, 'PASS')
    const f = path.join(C.vpaths(w.base).completions, ID1 + '.json'); const rec = JSON.parse(fs.readFileSync(f, 'utf8'))
    assert.equal(C.passRevalidated(w.base, rec, planSha, w.tx), true)
    rec.evidence.final_uuid = 'forged'; rec.completion_sha = C.compSha(rec); fs.chmodSync(f, 0o600); fs.writeFileSync(f, JSON.stringify(rec))
    assert.equal((await deps.completion({ request_id: ID1, claim })).verdict, 'PASS-REVALIDATION-FAILED')
    const cl2 = { request_id: ID2, plan_sha: planSha, route: 'MC_DESKTOP', session_id: SID, nonce: 'abcdefabcdef', at: iso(w.nowMs()) }
    fs.mkdirSync(path.join(w.base, 'handoff', 'claims'), { recursive: true }); fs.writeFileSync(path.join(w.base, 'handoff', 'claims', ID2 + '.json'), JSON.stringify(cl2), { mode: 0o600 })
    const dr = await deps.adapter.deliver({ target: { route: 'MC_DESKTOP', session_id: SID }, request_id: ID2, nonce: cl2.nonce, text: 'x' })
    assert.equal(dr.ok, false); assert.equal(dr.reason, 'predecessor-revalidation-failed'); assert.equal(notes.length, 0)
    fs.unlinkSync(path.join(w.base, 'handoff', 'claims', ID2 + '.json'))
    const r = await s.tick(); assert.equal(r.status, 'stopped'); assert.equal(w.sent.length, 1); s.end()
  }
})

// ================= MC-SNAPSHOT-1301: 최종 end_turn 과 턴 종료 표지 사이의 네이티브 prompt_snapshot(정확히 1개)만 허용 =================
test('1301 실측 형태: 최종 end_turn 뒤 prompt_snapshot 1개를 거친 턴 종료 표지 → PASS, 근거·후속 결속 유지', async () => {
  const { w, s, r, c } = await judged((x) => { x.tool('Glob'); x.end(D(x), { bridges: [{}] }) })
  assert.equal(c.verdict, 'PASS'); assert.equal(r.status, 'sent'); assert.equal(r.request_id, ID2); assert.equal(w.sent.length, 2)
  const fin = w.entries.filter((e) => e.type === 'assistant').pop(); const snap = w.entries.filter((e) => e.type === 'attachment').pop(); const sum = w.entries.filter((e) => e.subtype === 'stop_hook_summary').pop()
  assert.equal(sum.parentUuid, snap.uuid); assert.equal(snap.parentUuid, fin.uuid) // 실제 사슬 형태 그대로
  assert.equal(c.evidence.final_uuid, fin.uuid); assert.equal(c.evidence.turn_end_uuid, sum.uuid); assert.equal(c.evidence.files_confirmed, 9)
  assert.equal(C.readAnchor(w.base, ID2).anchor.prev_completion_sha, c.completion_sha) // 다음 ID 는 이 PASS 완료 해시에 결속
  s.end()
})
test('1301 부정: 다른 종류 attachment·2단·다른 세션·사이드체인·다른 폴더·부모 불일치·이전 턴·누락·uuid 중복·메시지 위장·메타 user → 대기(→TIMEOUT), 후속 0', async () => {
  const snapAt = (x) => x.entries.filter((e) => e.type === 'attachment').pop()
  await mustWait('알 수 없는 attachment(hook_success)', (x) => { x.tool('Glob'); x.end(D(x), { bridges: [{ attachment: { type: 'hook_success' } }] }) })
  await mustWait('알 수 없는 attachment(type 없음)', (x) => { x.tool('Glob'); x.end(D(x), { bridges: [{ attachment: {} }] }) })
  await mustWait('prompt_snapshot 2단', (x) => { x.tool('Glob'); x.end(D(x), { bridges: [{}, {}] }) })
  await mustWait('다른 세션의 snapshot(sessionId)', (x) => { x.tool('Glob'); x.end(D(x), { bridges: [{ sessionId: OTHER_SID }] }) })
  await mustWait('session_id 칸 불일치', (x) => { x.tool('Glob'); x.end(D(x), { bridges: [{ session_id: OTHER_SID }] }) })
  await mustWait('사이드체인 snapshot', (x) => { x.tool('Glob'); x.end(D(x), { bridges: [{ isSidechain: true }] }) })
  await mustWait('다른 작업 폴더 snapshot', (x) => { x.tool('Glob'); x.end(D(x), { bridges: [{ cwd: '/home/bestconsulting/other-project' }] }) })
  await mustWait('cwd 누락 snapshot', (x) => { x.tool('Glob'); x.end(D(x), { bridges: [{ cwd: undefined }] }) })
  await mustWait('snapshot 부모 = 최종 메시지 아님(도구 결과)', (x) => { x.tool('Glob'); const tr = x.entries[x.entries.length - 1].uuid; x.end(D(x), { bridges: [{ parentUuid: tr }] }) })
  await mustWait('snapshot 부모 누락', (x) => { x.tool('Glob'); x.end(D(x), { bridges: [{ parentUuid: null }] }) })
  await mustWait('표지 부모 = 없는 uuid', (x) => { x.tool('Glob'); x.end(D(x), { parent: 'missing-uuid' }) })
  await mustWait('표지 부모 = 이전 턴의 snapshot', (x) => {
    x.tool('Glob'); x.add({ ...SNAP_REAL(), parentUuid: x.entries[x.entries.length - 1].uuid }); const old = snapAt(x).uuid
    x.end(D(x), { parent: old })
  })
  await mustWait('snapshot uuid 중복', (x) => { x.tool('Glob'); x.end(D(x), { bridges: [{}] }); const sn = snapAt(x); x.entries.splice(x.entries.length - 1, 0, { ...sn, parentUuid: 'elsewhere' }); x.add({ type: 'custom-title', customTitle: 'MC_DESKTOP' }) })
  await mustWait('message 칸을 가진 위장 attachment', (x) => { x.tool('Glob'); x.end(D(x), { bridges: [{ message: { role: 'user', content: 'x' } }] }) })
  await mustWait('메타 user 레코드 경유', (x) => { x.tool('Glob'); x.end(D(x), { bridges: [{ type: 'user', isMeta: true, attachment: undefined, message: { role: 'user', content: [{ type: 'text', text: 'meta' }] } }] }) })
  await mustWait('도구 호출 assistant 경유', (x) => { x.tool('Glob'); x.end(D(x), { bridges: [{ type: 'attachment', attachment: { type: 'prompt_snapshot' }, parentUuid: 'x' }] }) })
  await mustWait('snapshot 경유 + Stop 훅 차단', (x) => { x.tool('Glob'); x.end(D(x), { bridges: [{}], prevented: true }) })
})
test('1301 부정(정지 유지): snapshot 이 있어도 대표님 입력·쓰기 도구·도구 결과 누락·DONE 뒤 군말은 기존대로 정지', async () => {
  await mustStop('snapshot 뒤 대표님 입력', (x) => { x.tool('Glob'); x.add({ type: 'assistant', message: { id: 'm-x', stop_reason: 'end_turn', content: [{ type: 'text', text: D(x) }] } }); x.add({ ...SNAP_REAL(), parentUuid: x.entries[x.entries.length - 1].uuid }); x.owner('잠깐') }, 'OWNER-INTERRUPTED')
  await mustStop('쓰기 도구', (x) => { x.tool('Write'); x.end(D(x), { bridges: [{}] }) }, 'NOT-READ-ONLY')
  await mustStop('도구 결과 누락', (x) => { x.tool('Glob', { noResult: true }); x.end(D(x), { bridges: [{}] }) }, 'TOOL-RESULT-MISSING')
  await mustStop('DONE 뒤 군말', (x) => { x.tool('Glob'); x.end(D(x) + '\n추가', { bridges: [{}] }) }, 'DONE-NOT-FINAL')
  await mustStop('부분 확인', (x) => { x.tool('Read'); x.end(D(x), { bridges: [{}] }) }, 'PASS-UNVERIFIED')
})
test('1301 단위: turnEndLinked 는 직접 연결 또는 허용 1단만 참, 허용 목록은 prompt_snapshot 하나', () => {
  assert.deepEqual([...C.TURN_END_BRIDGE], ['prompt_snapshot'])
  const a = { uuid: 'a1', type: 'assistant' }; const sn = { ...SNAP_REAL(), uuid: 's1', parentUuid: 'a1', sessionId: SID, cwd: MC }
  const e1 = { type: 'system', subtype: 'stop_hook_summary', parentUuid: 'a1' }; const e2 = { ...e1, parentUuid: 's1' }
  assert.equal(C.turnEndLinked([a, e1], 1, a, 0, SID), true)
  assert.equal(C.turnEndLinked([a, sn, e2], 2, a, 0, SID), true)
  assert.equal(C.turnEndLinked([sn, a, e2], 2, a, 1, SID), false) // snapshot 이 최종 메시지 앞
  assert.equal(C.turnEndLinked([a, e2, sn], 1, a, 0, SID), false) // snapshot 이 표지 뒤
  assert.equal(C.turnEndLinked([a, sn, e2], 2, a, 0, OTHER_SID), false)
  assert.equal(C.turnEndLinked([a, sn, e2], 2, null, -1, SID), false)
})

// ================= MC-LOCAL-1458: 실제 MC 추적 문서 읽기 고정 작업(mc-docs-read-v1) =================
// 운영 cwd 의 문서 4개를 Read 로만 읽는다. 기존 서명·세션 결속·앵커·완료 판정 경로를 그대로 쓰고, 사양만 다르다.
const DOCS = 'mc-docs-read-v1'
const DOCS_FILES = ['CONTRIBUTING.md', 'SECURITY.md', 'docs/cli-agent-control.md', 'docs/cli-integration.md']
async function docsJudged(act, o) {
  o = o || {}
  const w = world()
  for (const id of [ID1, ID2]) w.approve(w.request(id, { kind: o.kind1 && id === ID1 ? o.kind1 : DOCS, spec_sha: C.visibleSpecSha(o.kind1 && id === ID1 ? o.kind1 : DOCS) }))
  const s = w.server(); const t = await s.tick(); assert.equal(t.status, 'sent'); assert.equal(t.request_id, ID1)
  step(w); w.run(w.sent[0]); step(w); assert.equal((await s.tick()).status, 'handed-off')
  act(w); step(w, C.LIMITS.QUIET_MS + 1000)
  const r = await s.tick()
  return { w, s, r, c: compOf(w, ID1) }
}
const readAll = (x, files) => { for (const f of files || DOCS_FILES) x.tool('Read', { input: { file_path: MC + '/' + f }, result: '1\t# doc' }) }

test('1458 사양: 문서 kind 는 고정 해시·운영 cwd·Read 하나·추적 문서 4개, offline 정책, 헤드리스 카탈로그와 분리, 표지 형식 동일', () => {
  const s = C.VISIBLE_SPECS[DOCS]
  assert.equal(C.VISIBLE_SPEC_PINNED[DOCS], C.visibleSpecSha(DOCS)); assert.equal(C.VISIBLE_SPEC_PINNED[DOCS], 'b3a28e7f247b1e68c9e65726244b5f21ef9beb7fde01605d04e16411a8bc5763')
  assert.ok(C.visibleKindOk(DOCS)); assert.equal(s.cwd, MC); assert.equal(MC, '/home/bestconsulting/mission-control'); assert.deepEqual([...s.tools], ['Read']); assert.deepEqual([...s.files], DOCS_FILES)
  assert.ok(!Object.prototype.hasOwnProperty.call(L.CATALOG, DOCS)); assert.equal(C.VISIBLE_L2_POLICY[DOCS], H.POLICY_OFFLINE); assert.equal(C.planPolicyFor([DOCS, DOCS]), H.POLICY_OFFLINE)
  assert.equal(s.done, C.VISIBLE_SPECS[KIND].done); assert.equal(s.ack, C.VISIBLE_SPECS[KIND].ack)
  assert.notEqual(C.visibleSpecSha(DOCS), C.visibleSpecSha(KIND)); assert.ok(!s.files.some((f) => f.split('/').includes('..') || path.isAbsolute(f)))
  const t = C.VISIBLE_TASKS[DOCS]('X-1', 'n0'); for (const f of DOCS_FILES) assert.ok(t.includes(f)); assert.ok(t.includes(C.doneLine('X-1', 'n0', 'PASS')))
})

test('1458 정상: 승인된 문서 kind 2건이 기존 경로로 1건씩 발송, 4개 Read 성공 → PASS·근거 4/4, 2번째는 1번 완료 해시에 결속', async () => {
  const { w, s, r, c } = await docsJudged((x) => { readAll(x); x.end(D(x)) })
  assert.equal(c.verdict, 'PASS'); assert.equal(c.evidence.files_required, 4); assert.equal(c.evidence.files_confirmed, 4); assert.equal(c.evidence.tool_calls, 4); assert.equal(c.evidence.tool_results_ok, 4)
  assert.equal(r.status, 'sent'); assert.equal(r.request_id, ID2); assert.equal(w.sent.length, 2)
  const n1 = w.nonce(ID1); assert.equal(w.sent[0].content, H.handoffText(ID1, n1) + '\n' + C.VISIBLE_TASKS[DOCS](ID1, n1))
  const a2 = C.readAnchor(w.base, ID2); assert.equal(a2.anchor.kind, DOCS); assert.equal(a2.anchor.prev_completion_sha, c.completion_sha)
  s.end()
})

test('1458 부정: 문서 kind 에서 Glob·Grep(사양 밖)·쓰기 도구·범위 밖 Read·3/4 Read·다른 파일 Read·Read 오류·대표님 개입 → PASS 아님, 후속 0', async () => {
  const stop = async (label, act, want) => {
    const { w, s, r, c } = await docsJudged(act)
    assert.equal(r.status, 'stopped', label); assert.equal(c.verdict, want, label); step(w, 60000); await s.tick(); assert.equal(w.sent.length, 1, label + ': 후속 0'); s.end()
  }
  await stop('Glob', (x) => { x.tool('Glob', { result: DOCS_FILES.join('\n') }); x.end(D(x)) }, 'NOT-READ-ONLY')
  await stop('Grep', (x) => { readAll(x); x.tool('Grep'); x.end(D(x)) }, 'NOT-READ-ONLY')
  await stop('Write', (x) => { x.tool('Write', { input: { file_path: MC + '/SECURITY.md', content: 'x' } }); x.end(D(x)) }, 'NOT-READ-ONLY')
  await stop('범위 밖 Read', (x) => { x.tool('Read', { input: { file_path: OUTSIDE } }); x.end(D(x)) }, 'OUT-OF-SCOPE')
  await stop('3/4', (x) => { readAll(x, DOCS_FILES.slice(1)); x.end(D(x)) }, 'PASS-UNVERIFIED')
  await stop('다른 문서', (x) => { readAll(x, ['README.md', 'CLAUDE.md', 'SECURITY.md', 'docs/quickstart.md']); x.end(D(x)) }, 'PASS-UNVERIFIED')
  await stop('Read 오류', (x) => { readAll(x, DOCS_FILES.slice(1)); x.tool('Read', { input: { file_path: MC + '/' + DOCS_FILES[0] }, isError: true }); x.end(D(x)) }, 'TOOL-ERROR')
  await stop('FAIL 보고', (x) => { readAll(x); x.end(D(x, 'FAIL')) }, 'FAIL')
  await stop('대표님 개입', (x) => { readAll(x); x.owner('잠깐'); x.end(D(x)) }, 'OWNER-INTERRUPTED')
})

test('1458 서명·결속 유지: 문서 kind 도 서명 없음·다른 키·다른 세션·사양 해시 위조·kind 바꿔치기 승인 → 발송 0', async () => {
  const cases = [
    ['무서명', (w, r) => w.approve(r, { sig: '' })],
    ['다른 키', (w, r) => w.approve(r, { _signer: crypto.generateKeyPairSync('ed25519').privateKey })],
    ['다른 세션', (w, r) => w.approve(r, { session_id: OTHER_SID })],
    ['사양 해시 위조', (w, r) => w.approve(r, { spec_sha: C.visibleSpecSha(KIND) })],
    ['kind 바꿔치기', (w, r) => w.approve(r, { kind: KIND })],
  ]
  for (const [label, ap] of cases) {
    const w = world(); const r = w.request(ID1, { kind: DOCS, spec_sha: C.visibleSpecSha(DOCS) }); ap(w, r)
    const s = w.server(); await s.tick(); zero(w, label); s.end()
  }
  const w = world(); w.approve(w.request(ID1, { kind: DOCS, spec_sha: C.visibleSpecSha(KIND) })); const s = w.server(); await s.tick(); zero(w, '요청 사양 해시 위조'); s.end()
})
