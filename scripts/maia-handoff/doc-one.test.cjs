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
  w.o = (x) => ({ base, approvalDir: appr, trust, repo, target: { session_id: SID }, txDir: tx, now: w.now, deliver: async (t) => { w.delivered.push(t); if (opt.deliverHook) opt.deliverHook(t); return { ok: true } }, ...(x || {}) })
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
  fs.mkdirSync(D.dpaths(w3.base).fired, { recursive: true }); fs.writeFileSync(path.join(D.dpaths(w3.base).fired, ID + '.json'), '{}') // 발사 기록만 있고 전달 기록 없음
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
