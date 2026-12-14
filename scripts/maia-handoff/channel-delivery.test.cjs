'use strict'
// MC-QUEUE-CANDIDATE-0515 신규 시험(최소): 연결 실패 · 승인 범위 · 실제 착수/완료 증거. 기존 101+16건은 반복하지 않는다.
const test = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { PassThrough } = require('stream')
const L = require('./live-runner.cjs')
const H = require('./visible-handoff.cjs')
const C = require('./channel-delivery.cjs')

const SID = 'f838a308-836d-4cb6-97eb-7b9018fb27d2'
const PPID = 36787
const MC = H.ROUTES.MC_DESKTOP.cwd
const ID1 = 'MC-LIVE-20261215T050000-aaaaaa'
const ID2 = 'MC-LIVE-20261215T050100-bbbbbb'
const KIND = 'mc-visible-presence-v1' // 가시 전용 kind(headless CATALOG 밖)
const SUMMARY = 'mc-verify-summary-v1'
// 가시 승인 포트 대역: 요청의 kind·spec·해시를 그대로 확인해 주는 정상 승인(실제 승인 아님 — 시험 전용)
const echoApproval = (q) => ({ ok: true, kind: q.kind, spec_sha: q.spec_sha, request_sha: q.request_sha })
// 실측 채널 레코드 구조(9055421 고정 자료)를 틀로 쓴다: type=user · isMeta · origin{kind:channel,server} · uuid · 문자열 내용
const REAL = fs.readFileSync(path.join(__dirname, '..', 'mc-channel-proof', 'fixtures', 'real-proof1-cwd-20261215.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l))
const REAL_CH = REAL.find((e) => e.type === 'user' && e.origin && e.origin.kind === 'channel')

function ctx(opt) {
  opt = opt || {}
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'mcq-'))
  const base = path.join(d, 'base'); const sessions = path.join(d, 'sessions'); const proc = path.join(d, 'proc'); const tx = path.join(d, 'tx')
  for (const x of [base, sessions, path.join(proc, String(PPID)), tx]) fs.mkdirSync(x, { recursive: true, mode: 0o700 })
  // 승인된 요청(형식·해시만 — 승인 사슬 검증은 standing-batch.check 의 몫이며 여기서는 kind·spec·해시 결합만 본다)
  fs.mkdirSync(L.paths(base).queue, { recursive: true })
  for (const id of [ID1, ID2]) {
    const r = Object.fromEntries(L.REQ_FIELDS.map((k) => [k, 'x'])); Object.assign(r, { request_id: id, kind: opt.kind || KIND, spec_sha: opt.spec_sha || C.visibleSpecSha(KIND), approved_at: 'SECRET-APPROVAL-FIELD' })
    r.request_sha = L.reqSha(r); fs.writeFileSync(path.join(L.paths(base).queue, id + '.json'), JSON.stringify(r))
  }
  fs.writeFileSync(path.join(base, 'handoff-target.json'), JSON.stringify({ schema: H.TARGET_SCHEMA, route: 'MC_DESKTOP', session_id: SID }), { mode: 0o600 })
  const reg = (pid, o) => fs.writeFileSync(path.join(sessions, pid + '.json'), JSON.stringify({ pid, sessionId: SID, cwd: MC, procStart: '444215', kind: 'interactive', name: 'MC_DESKTOP', status: 'idle', ...(o || {}) }))
  const stat = (pid, start) => { fs.mkdirSync(path.join(proc, String(pid)), { recursive: true }); fs.writeFileSync(path.join(proc, String(pid), 'stat'), `${pid} (claude) S ` + Array.from({ length: 19 }, (_, i) => (i === 18 ? start : '0')).join(' ') + '\n') }
  reg(PPID, opt.reg); stat(PPID, '444215')
  let now = Date.now(); const entries = []; const sent = []; let init = opt.init !== false
  const write = () => fs.writeFileSync(path.join(tx, SID + '.jsonl'), entries.map((e) => JSON.stringify(e)).join('\n') + '\n')
  const add = (e) => { entries.push({ sessionId: SID, cwd: MC, timestamp: new Date(now).toISOString(), uuid: 'u' + entries.length + '-' + Math.random().toString(16).slice(2), ...e }); write() }
  add({ type: 'custom-title', customTitle: 'MC_DESKTOP' }); add({ type: 'assistant', message: { content: [{ type: 'text', text: '이전 답변' }] } })
  now += C.LIMITS.QUIET_MS + 1000
  const deps = C.makeDeps({ base, ppid: PPID, sessionsDir: sessions, procDir: proc, txDir: tx, now: () => now, initialized: () => init, notify: (p) => sent.push(p), visibleApproval: opt.approval === 'none' ? undefined : (opt.approval || echoApproval) })
  const plan = { plan_sha: 'a'.repeat(64), policy: H.POLICY_OFFLINE, jobs: [{ seq: 1, request_id: ID1 }, { seq: 2, request_id: ID2 }] }
  const c = {
    base, sessions, proc, tx, sent, entries, add, reg, stat, deps,
    tick: (ms) => { now += ms }, setInit: (v) => { init = v },
    step: () => H.step({ base, plan, now: () => now, transcriptsDir: tx, deps }),
    claim: (id) => { try { return JSON.parse(fs.readFileSync(path.join(base, 'handoff', 'claims', id + '.json'), 'utf8')) } catch (e) { return null } },
  }
  // 실측 구조의 채널 주입: enqueue 사본 + 채널 user 레코드(isMeta·origin) + blob 사본
  c.inject = (p, extra) => {
    add({ type: 'queue-operation', operation: 'enqueue', content: `<channel source="mc-queue">\n${p.content}\n</channel>`, uuid: undefined })
    add({ ...REAL_CH, sessionId: SID, cwd: MC, timestamp: new Date(now).toISOString(), uuid: 'ch-' + Math.random().toString(16).slice(2), origin: { kind: 'channel', server: 'mc-queue' }, message: { role: 'user', content: `<channel source="mc-queue" request="${p.meta.request}">\n${p.content}\n</channel>` }, ...(extra || {}) })
    add({ type: 'api-request-blob', message: { role: 'user', content: [{ type: 'text', text: p.content }] }, uuid: undefined })
  }
  c.say = (t) => add({ type: 'assistant', message: { content: [{ type: 'text', text: t }] } })
  c.tool = (name) => { add({ type: 'assistant', message: { content: [{ type: 'tool_use', name, input: {} }] } }); add({ type: 'user', message: { content: [{ type: 'tool_result', content: 'ok' }] } }) }
  c.owner = (t) => add({ type: 'user', message: { role: 'user', content: t } })
  return c
}
const nonceOf = (c, id) => c.claim(id).nonce

test('연결 실패: 초기화 전·등록 없음·pid 재사용·부모 세션≠대상·MC_DESKTOP 둘·이름/cwd 불일치 → adapter-unverified, 발송·선점 0', async () => {
  const cases = [
    ['channel-not-initialized', (c) => c.setInit(false)],
    ['parent-registry-missing', (c) => fs.unlinkSync(path.join(c.sessions, PPID + '.json'))],
    ['parent-registry-stale-pid', (c) => c.stat(PPID, '999999')],
    ['parent-session-not-target', (c) => c.reg(PPID, { sessionId: '99999999-2222-4333-8444-555555555555' })],
    ['parent-name-mismatch', (c) => c.reg(PPID, { name: 'OTHER' })],
    ['parent-cwd-mismatch', (c) => c.reg(PPID, { cwd: '/home/bestconsulting/mc-queue-candidate-20261215' })],
    ['target-ambiguous', (c) => { c.reg(4242, {}); c.stat(4242, '444215') }],
  ]
  for (const [reason, mut] of cases) {
    const c = ctx(); mut(c)
    const r = await c.step(); assert.equal(r.status, 'held', reason); assert.equal(r.reason, 'adapter-unverified:' + reason)
    assert.equal(c.sent.length, 0); assert.equal(c.claim(ID1), null)
  }
})

test('대표님 우선·권한 대기·정지 표지: busy·대기 중 도구 호출·대표님 입력 직후·KILL → 발송 0', async () => {
  const busy = ctx({ reg: { status: 'busy' } }); assert.equal((await busy.step()).reason, 'owner-active:session-busy')
  const perm = ctx(); perm.add({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input: {} }] } }); perm.tick(60000) // 권한 응답 대기(결과 없음)
  assert.equal((await perm.step()).reason, 'owner-active:session-not-quiet')
  const typed = ctx(); typed.owner('대표님 입력'); typed.tick(60000); assert.equal((await typed.step()).reason, 'owner-active:session-not-quiet')
  const kill = ctx(); fs.writeFileSync(L.paths(kill.base).kill, ''); assert.equal((await kill.step()).status, 'held')
  for (const c of [busy, perm, typed, kill]) { assert.equal(c.sent.length, 0); assert.equal(c.claim(ID1), null) }
})

test('승인 범위: kind 가 고정 읽기 전용 목록 밖·요청 해시 불일치 → 발송 0 / 발송 내용은 고정 문구뿐(요청 필드 미포함), 재호출에도 재발송 0', async () => {
  const k = ctx({ kind: 'mc-other-v1' }); assert.equal((await k.step()).reason, 'adapter-unverified:task-kind-not-visible'); assert.equal(k.sent.length, 0)
  const h = ctx(); const f = path.join(L.paths(h.base).queue, ID1 + '.json'); const r = JSON.parse(fs.readFileSync(f, 'utf8')); r.repo = 'changed'; fs.writeFileSync(f, JSON.stringify(r))
  assert.equal((await h.step()).reason, 'adapter-unverified:task-request-invalid'); assert.equal(h.sent.length, 0)
  const c = ctx(); const s = await c.step(); assert.equal(s.status, 'sent'); assert.equal(c.sent.length, 1)
  const n = nonceOf(c, ID1); const p = c.sent[0]
  assert.equal(p.content, H.handoffText(ID1, n) + '\n' + C.VISIBLE_TASKS[KIND](ID1, n)); assert.deepEqual(p.meta, { request: ID1 })
  assert.ok(!p.content.includes('SECRET-APPROVAL-FIELD'))
  for (let i = 0; i < 3; i++) { c.tick(60000); const r2 = await c.step(); assert.match(r2.reason, /^awaiting-start/) }
  assert.equal(c.sent.length, 1)
})

test('실제 착수·완료 증거: 채널 레코드 1개 + ACK → 인계 완료, 읽기 전용 도구 + 정확한 DONE PASS → 조용할 때 2번 1회 발송', async () => {
  const c = ctx(); await c.step(); c.tick(1000)
  c.inject(c.sent[0]); c.tick(1000); assert.match((await c.step()).reason, /awaiting-start:start-not-observed/)
  c.say(`MAIA-ACK ${ID1}`); const r = await c.step(); assert.equal(r.status, 'handed-off'); assert.equal(r.request_id, ID1)
  assert.equal((await c.step()).reason, 'awaiting-completion')
  c.tool('Glob'); c.say(C.doneLine(ID1, nonceOf(c, ID1), 'PASS'))
  assert.equal((await c.step()).reason, 'owner-active:session-not-quiet') // 완료 직후 조용해질 때까지 대기
  c.tick(C.LIMITS.QUIET_MS + 1000); const s2 = await c.step(); assert.equal(s2.status, 'sent'); assert.equal(s2.request_id, ID2); assert.equal(c.sent.length, 2)
})

test('착수·완료 증거 거부: 다른 출처 표지·주입 뒤 대표님 입력 → 인계 아님 / 쓰기 도구·대표님 개입 완료 → stopped, 2번 0', async () => {
  const f = ctx(); await f.step(); f.owner(f.sent[0].content); f.say(`MAIA-ACK ${ID1}`); assert.equal((await f.step()).reason, 'awaiting-start:marker-foreign-source')
  const o = ctx(); await o.step(); o.inject(o.sent[0]); o.owner('잠깐'); o.say(`MAIA-ACK ${ID1}`); assert.equal((await o.step()).reason, 'awaiting-start:superseded-before-start')
  const w = ctx(); await w.step(); w.inject(w.sent[0]); w.say(`MAIA-ACK ${ID1}`); await w.step(); w.tool('Edit'); w.say(C.doneLine(ID1, nonceOf(w, ID1), 'PASS')); w.tick(60000)
  assert.deepEqual([(await w.step()).status], ['stopped'])
  const i = ctx(); await i.step(); i.inject(i.sent[0]); i.say(`MAIA-ACK ${ID1}`); await i.step(); i.owner('중단'); i.say(C.doneLine(ID1, nonceOf(i, ID1), 'PASS')); i.tick(60000)
  assert.equal((await i.step()).status, 'stopped')
  for (const c of [f, o, w, i]) assert.equal(c.sent.length, 1)
})

test('서버: env 없으면 비활성(fire 0), capability 는 claude/channel 하나뿐 / 소스에 프로세스 실행·네트워크·권한 중계·답장 도구 없음', async () => {
  const inp = new PassThrough(); const out = new PassThrough(); const msgs = []; out.on('data', (d) => String(d).trim().split('\n').forEach((l) => msgs.push(JSON.parse(l))))
  let fired = 0
  C.serve({ in: inp, out, enabled: false, exitOnEnd: false, fire: async () => { fired++; return { status: 'idle' } }, pollMs: 20 })
  inp.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2026-07-28' } }) + '\n')
  inp.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n')
  await new Promise((r) => setTimeout(r, 120)); inp.end()
  assert.deepEqual(msgs[0].result.capabilities, { experimental: { 'claude/channel': {} } }); assert.notEqual(msgs[0].result.protocolVersion, '2026-07-28'); assert.equal(fired, 0)
  const src = fs.readFileSync(path.join(__dirname, 'channel-delivery.cjs'), 'utf8').split('\n').filter((l) => !l.trim().startsWith('//')).join('\n')
  for (const bad of [/require\(['"](child_process|net|http|https|dgram|tls)['"]\)/, /claude\/channel\/permission/, /tools\s*:\s*\{/, /tools\/call/]) assert.ok(!bad.test(src), String(bad))
})

test('가시 전용 종류 분리: 시험 요약 승인 재사용·사양/해시 불일치·가시 승인 포트 없음/불일치 → 발송·선점 0 / headless 경로는 가시 kind 를 모른다', async () => {
  const held = async (c, reason) => { const r = await c.step(); assert.equal(r.status, 'held', reason); assert.equal(r.reason, 'adapter-unverified:' + reason); assert.equal(c.sent.length, 0, reason); assert.equal(c.claim(ID1), null, reason) }
  const summaryApproval = () => ({ ok: true, kind: SUMMARY, spec_sha: L.specSha(SUMMARY), request_sha: 'x' }) // 기존 시험 요약 승인이 그대로 돌아오는 경우
  await held(ctx({ kind: SUMMARY, spec_sha: L.specSha(SUMMARY), approval: summaryApproval }), 'task-kind-headless-scope') // 시험 요약 요청(정상 요약 사양) = 존재 확인 발송 0
  await held(ctx({ kind: SUMMARY, spec_sha: C.visibleSpecSha(KIND) }), 'task-kind-headless-scope') // 요약 kind 에 가시 해시를 붙여도 거부
  await held(ctx({ spec_sha: L.specSha(SUMMARY) }), 'task-spec-mismatch') // 가시 kind 에 요약 사양 해시
  await held(ctx({ spec_sha: 'f'.repeat(64) }), 'task-spec-mismatch')
  await held(ctx({ approval: 'none' }), 'task-visible-approval-missing') // 가시 승인 검증 경로가 없으면 0
  await held(ctx({ approval: summaryApproval }), 'task-visible-approval-mismatch') // 요약 승인을 가시 승인 자리에 넣어도 0
  await held(ctx({ approval: (q) => ({ ...echoApproval(q), request_sha: '0'.repeat(64) }) }), 'task-visible-approval-mismatch')
  await held(ctx({ approval: () => { throw new Error('x') } }), 'task-visible-approval-mismatch')
  // 정확한 사양: 고정 해시 = 계산 해시, 요약 사양 해시와 다름, ACK·DONE 형식은 인계 표지와 일치, 문구는 사양에서만
  assert.equal(C.VISIBLE_SPEC_PINNED[KIND], C.visibleSpecSha(KIND)); assert.notEqual(C.visibleSpecSha(KIND), L.specSha(SUMMARY)); assert.equal(C.visibleSpecSha(SUMMARY), null)
  assert.ok(C.visibleKindOk(KIND)); assert.ok(!C.visibleKindOk(SUMMARY)); assert.deepEqual(Object.keys(C.VISIBLE_TASKS), [KIND])
  const t = C.VISIBLE_TASKS[KIND](ID1, 'n1'); assert.ok(t.includes(`"${H.ackOf(ID1)}"`)); assert.ok(t.includes(`"${C.doneLine(ID1, 'n1', 'PASS')}"`)); for (const f of C.VISIBLE_SPECS[KIND].files) assert.ok(t.includes(f))
  assert.ok(C.VISIBLE_SPECS[KIND].tools.every((x) => C.READ_ONLY_TOOLS.includes(x)))
  // headless: 가시 kind 는 카탈로그에 없고, live-runner 요청 검증이 kind 단계에서 거부한다
  assert.ok(!Object.prototype.hasOwnProperty.call(L.CATALOG, KIND)); assert.deepEqual(L.KINDS, [SUMMARY])
  const q = Object.fromEntries(L.REQ_FIELDS.map((k) => [k, 'x'])); Object.assign(q, { schema: 'maia.live-request.v1', project: 'MC', authority: 'owner-direct', request_id: ID1, kind: KIND, spec_sha: C.visibleSpecSha(KIND) }); q.request_sha = L.reqSha(q)
  assert.equal(L.validateRequest(q, ID1 + '.json', {}, Date.now()), 'kind-not-allowed')
  // 기본(서버 진입점): 승인 포트를 받는 길이 없다 → 정상 대상·정상 요청이어도 가시 승인 없음
  const c = ctx(); const inp = new PassThrough(); const out = new PassThrough(); out.on('data', () => {})
  const sv = C.serve({ in: inp, out, enabled: false, exitOnEnd: false, base: c.base, ppid: PPID, sessionsDir: c.sessions, procDir: c.proc, txDir: c.tx, visibleApproval: echoApproval })
  inp.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }) + '\n'); inp.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n')
  await new Promise((r) => setImmediate(r)); inp.end()
  assert.deepEqual(await sv.deps.adapter.probe({ target: { route: 'MC_DESKTOP', session_id: SID }, request_id: ID1 }), { ok: false, reason: 'task-visible-approval-missing' })
})
