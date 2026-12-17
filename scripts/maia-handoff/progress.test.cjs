'use strict'
// MAIA-A4-PROGRESS-1 시험: 실제 git 위임 폴더(브랜치 maia/doc-one) + 실제 원장 + 합성 전사(채널 레코드·도구 호출·턴 끝).
const test = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const crypto = require('crypto')
const { spawnSync } = require('child_process')
const LG = require('./ledger.cjs')
const D = require('./doc-one.cjs')
const C = require('./channel-delivery.cjs')
const PR = require('./progress.cjs')
const RC = require('./receipt.cjs')

const H64 = (c) => c.repeat(64)
const iso = (ms) => new Date(ms).toISOString()
const rid = (p) => p + crypto.randomBytes(6).toString('hex')
const git = (repo, ...a) => spawnSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { encoding: 'utf8' })
const SID = 'SESS-PG-1'
const NONCE = 'f'.repeat(32)
const digestOf = (a) => crypto.createHash('sha256').update(JSON.stringify(a)).digest('hex')

function world(opt) {
  opt = opt || {}
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'prog-'))
  const repo = path.join(d, 'repo'); fs.mkdirSync(repo)
  git(repo, 'init', '-q'); git(repo, 'symbolic-ref', 'HEAD', 'refs/heads/maia/doc-one')
  fs.writeFileSync(path.join(repo, 'README.md'), 'x\n'); git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'init')
  const rr = fs.realpathSync(repo)
  const clock = { t: Date.parse('2026-12-18T01:00:00.000Z') }
  const L = LG.openLedger(path.join(d, 'ledger'), { now: () => clock.t, alive: () => false })
  const id = 'MC-DOC-20261218T010000-' + crypto.randomBytes(3).toString('hex')
  const a = { request_id: id, nonce: NONCE, output_rel: D.outputRelFor(id), l2_policy: opt.l2 || 'none' }
  const asha = digestOf(a)
  assert.ok(L.reserve({ task_id: id, delegation_id: 'D-1', sub_key_fpr: H64('a'), signal_id: 'SIG-1', return_comment_id: 'RC-1', subject_kind: 'mc-doc-one-v1', subject_id: '20261218-1', max_tasks: 20, max_tasks_per_day: 5 }).ok)
  assert.ok(L.issue(id, asha, iso(clock.t + 3600e3)).ok)
  const base = PR.baselineOf(rr, 'maia/doc-one'); assert.ok(base.head, JSON.stringify(base))
  const f = L.fire(id, 'SIG-1', { approval_sha: asha, session_id: SID, req_nonce: 'e'.repeat(32), permit_id: 'P-1', not_after: iso(clock.t + 120e3), baseline_head: base.head }); assert.ok(f.ok, f.reason)
  const entries = []
  const add = (e) => { const x = { sessionId: SID, cwd: rr, timestamp: iso(clock.t), uuid: rid('u'), ...e }; entries.push(x); clock.t += 1000; return x }
  const w = { d, repo: rr, clock, L, id, a, asha, base: base.head, entries, add, receipts: new Map(), stateDir: path.join(d, 'state') }
  w.channel = () => add({ type: 'user', isMeta: true, origin: { kind: 'channel', server: C.SERVER }, message: { role: 'user', content: `<channel source="${C.SERVER}" request="${id}">\n${D.handoffMarker(id, NONCE)}\n</channel>` } })
  w.tool = (name, input, res) => { const tid = rid('toolu_'); add({ type: 'assistant', message: { id: rid('msg_'), stop_reason: 'tool_use', content: [{ type: 'tool_use', id: tid, name, input }] } }); add({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: tid, content: 'ok', ...(res || {}) }] } }) }
  w.end = (text) => { const m = add({ type: 'assistant', message: { id: rid('msg_'), stop_reason: 'end_turn', content: [{ type: 'text', text }] } }); return add({ type: 'system', subtype: 'stop_hook_summary', isSidechain: false, preventedContinuation: false, parentUuid: m.uuid }) }
  w.owner = (t) => add({ type: 'user', message: { role: 'user', content: t } })
  w.body = `# ${id}\n\n현황 본문\n\n${D.docEndLine(id, NONCE)}\n`
  // 정상 작업: 수신 → Read(착수) → Write(산출) → 완료 줄
  w.work = (o) => {
    o = o || {}; const out = path.join(rr, a.output_rel)
    w.channel(); if (o.gap) clock.t += o.gap
    w.tool('Read', { file_path: path.join(rr, 'README.md') })
    const body = o.body || w.body
    fs.mkdirSync(path.dirname(out), { recursive: true }); fs.writeFileSync(out, o.disk || body)
    w.tool('Write', { file_path: out, content: body })
    if (o.extra) o.extra()
    return w.end(`작성 완료\n${D.doneLine(id, NONCE)}`)
  }
  w.o = (over) => ({
    ledger: L, c: { project: 'MC', repoRead: rr, repoSession: rr, branch: 'maia/doc-one', stateDir: w.stateDir, evidenceVerified: true }, now: () => clock.t,
    readTranscript: () => ({ entries }), probe: PR.repoProbe, readApproval: () => a, digest: digestOf, subPriv: KP.privateKey,
    receiptOut: (tid, raw) => { const cur = w.receipts.get(tid); if (cur === undefined) { w.receipts.set(tid, raw); return 'published' } return cur === raw ? 'exists-same' : 'exists-different' }, ...(over || {}),
  })
  w.tick = (over) => PR.tick(w.o(over))
  w.state = () => L.snapshot().st.tasks.get(id)
  return w
}
const KP = crypto.generateKeyPairSync('ed25519')
const dvFor = (project) => ({ ok: true, d: { delegation_id: 'D-1', project }, subKey: KP.publicKey })

test('정상: fired → delivered → started → done 한 주기, 영수증 필드가 원장 done 줄에 남고 서명 영수증 게시', () => {
  const w = world(); const end = w.work()
  const r = w.tick(); const x = r.results.find((y) => y.task_id === w.id)
  assert.deepStrictEqual(x.applied, ['delivered', 'started', 'done'], JSON.stringify(x))
  const t = w.state(); assert.strictEqual(t.state, 'done'); assert.strictEqual(t.end_uuid, end.uuid)
  assert.strictEqual(t.receipt.baseline_head, w.base); assert.strictEqual(t.receipt.output_rel, w.a.output_rel)
  assert.strictEqual(t.receipt.file_sha, crypto.createHash('sha256').update(fs.readFileSync(path.join(w.repo, w.a.output_rel))).digest('hex'))
  assert.match(t.receipt.completed_at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/)
  const raw = w.receipts.get(w.id); const v = RC.verify(raw, dvFor('MC'), { task_id: w.id }); assert.ok(v.ok, v.reason)
  assert.strictEqual(v.r.approval_sha, w.asha); assert.strictEqual(v.r.session_id, SID); assert.strictEqual(v.r.end_uuid, end.uuid)
  // 재실행: 원장 불변, 영수증 같은 바이트(결정적 서명)
  const n = LG.load(path.join(w.d, 'ledger'), false).lines.length
  const r2 = w.tick(); assert.strictEqual(LG.load(path.join(w.d, 'ledger'), false).lines.length, n); assert.ok(!r2.results.some((y) => y.receipt))
})

test('진행 중: 착수만 했으면 started 까지, 수신 전이면 기록 없음', () => {
  const w = world()
  assert.deepStrictEqual(w.tick().results.map((x) => x.wait), ['awaiting-delivery']); assert.strictEqual(w.state().state, 'fired')
  w.channel(); w.tool('Read', { file_path: path.join(w.repo, 'README.md') })
  const x = w.tick().results[0]; assert.deepStrictEqual(x.applied, ['delivered', 'started']); assert.strictEqual(x.wait, 'running')
})

test('delivery-unconfirmed 에서도 증거가 맞으면 곧바로 started → done(원장 전이표)', () => {
  // 수신·작업은 제때 있었는데 관리기가 그동안 판정하지 못함(정지·재시작) → sweep 가 먼저 delivery-unconfirmed 로
  const w = world(); w.work(); w.clock.t += 8 * 60e3; assert.ok(w.L.sweep().ok !== false); assert.strictEqual(w.state().state, 'delivery-unconfirmed')
  const x = w.tick().results[0]; assert.deepStrictEqual(x.applied, ['started', 'done'], JSON.stringify(x))
})

test('예비 모드(U10 전): 판정은 shadow 에만, 원장·영수증 0', () => {
  const w = world(); w.work()
  const o = w.o(); o.c.evidenceVerified = false
  const r = PR.tick(o); assert.strictEqual(r.results[0].shadow, true); assert.deepStrictEqual(r.results[0].to, ['delivered', 'started', 'done'])
  assert.strictEqual(w.state().state, 'fired'); assert.strictEqual(w.receipts.size, 0)
  assert.ok(fs.existsSync(path.join(w.stateDir, 'shadow', w.id + '.json')))
})

test('경계: 위임 폴더에 다른 변경 = boundary(정지), HEAD 이동 = boundary, 비밀 = secret(정지)', () => {
  { const w = world(); w.work({ extra: () => fs.writeFileSync(path.join(w.repo, 'other.txt'), 'x') })
    const x = w.tick().results[0]; assert.strictEqual(x.fail, 'boundary'); assert.strictEqual(x.detail, 'repo-changed-outside-output'); assert.ok(w.L.snapshot().st.halted) }
  { const w = world(); w.work({ extra: () => { fs.writeFileSync(path.join(w.repo, 'README.md'), 'y\n'); git(w.repo, 'commit', '-qam', 'm') } })
    const x = w.tick().results[0]; assert.strictEqual(x.fail, 'boundary', JSON.stringify(x)); assert.strictEqual(x.detail, 'head-moved') }
  { const w = world(); const body = `# ${'X'}\n`.replace('X', '') + `# ${w.id}\n\nkey: AKIA${'A'.repeat(16)}\n\n${D.docEndLine(w.id, NONCE)}\n`; w.work({ body })
    const x = w.tick().results[0]; assert.strictEqual(x.fail, 'secret', JSON.stringify(x)); assert.ok(w.L.snapshot().st.halted) }
})

test('산출 계약 위반 = post-check(정지): 디스크 ≠ Write 내용, 끝 줄 누락', () => {
  { const w = world(); w.work({ disk: w.body.replace('현황', '변조') }); assert.strictEqual(w.tick().results[0].detail, 'file-differs-from-write') }
  { const w = world(); w.work({ body: `# ${w.id}\n\n끝 줄 없음\n` }); const x = w.tick().results[0]; assert.strictEqual(x.fail, 'post-check'); assert.strictEqual(x.detail, 'file-content-contract') }
})

test('경계 밖 도구 = boundary, 대표님 개입 = owner-intervened, 완료 줄 없음 = done-line-missing', () => {
  { const w = world(); w.channel(); w.tool('Bash', { command: 'ls' }); const x = w.tick().results[0]; assert.strictEqual(x.fail, 'boundary'); assert.match(x.detail, /^out-of-boundary/) }
  { const w = world(); w.channel(); w.tool('Read', { file_path: path.join(w.repo, 'README.md') }); w.owner('잠깐 멈춰'); assert.strictEqual(w.tick().results[0].fail, 'owner-intervened') }
  { const w = world(); w.channel(); w.tool('Read', { file_path: path.join(w.repo, 'README.md') }); w.end('끝'); assert.strictEqual(w.tick().results[0].fail, 'done-line-missing') }
})

test('시간: 늦은 수신(not_after + 60초 초과) = late-receipt, 착수 창 15분 초과 = start-timeout', () => {
  { const w = world(); w.clock.t += 3 * 60e3 + 1; w.channel(); const x = w.tick().results[0]; assert.strictEqual(x.fail, 'late-receipt'); assert.deepStrictEqual(x.applied, ['failed:late-receipt']) }
  { const w = world(); w.work({ gap: 15 * 60e3 + 1000 }); assert.strictEqual(w.tick().results[0].fail, 'start-timeout') }
  { const w = world(); w.channel(); w.clock.t += 15 * 60e3 + 2000; const x = w.tick().results[0]; assert.strictEqual(x.fail, 'start-timeout'); assert.deepStrictEqual(x.applied, ['delivered', 'failed:start-timeout']) }
})

test('보류: 전사·저장소·산출 읽기 불능 = 기록 없음, 30분 넘으면 알림, 증거 회복 뒤 정상 판정', () => {
  const w = world(); w.work()
  const r1 = w.tick({ readTranscript: () => ({ err: 'EACCES' }) }); assert.strictEqual(r1.results[0].hold, 'transcript-EACCES'); assert.strictEqual(w.state().state, 'fired'); assert.strictEqual(r1.alerts.length, 0)
  w.clock.t += 30 * 60e3
  const r2 = w.tick({ probe: () => ({ err: 'repo-unreadable' }) }); assert.strictEqual(r2.results[0].hold, 'repo-unreadable'); assert.strictEqual(r2.results[0].applied, undefined); assert.strictEqual(w.state().state, 'fired') // 보류 = 기록 없음(코드 L2 r1)
  assert.strictEqual(r2.alerts.length, 1); assert.match(r2.alerts[0].key, /^progress-hold:/)
  const r3 = w.tick(); assert.deepStrictEqual(r3.results[0].applied, ['delivered', 'started', 'done']); assert.ok(!fs.existsSync(path.join(w.stateDir, 'holds', w.id + '.json')))
})

test('승인 다이제스트 불일치·기준 없음 = 보류, require-l2 = 보류', () => {
  { const w = world(); w.work(); assert.strictEqual(w.tick({ readApproval: () => ({ ...w.a, nonce: 'x' }) }).results[0].hold, 'approval-unreadable') }
  { const w = world({ l2: 'require-l2' }); w.work(); assert.strictEqual(w.tick().results[0].hold, 'l2-unsupported') }
})

test('발사 기준: dirty·HEAD 분리·다른 브랜치 = 거부, clean = HEAD', () => {
  const w = world()
  assert.strictEqual(PR.baselineOf(w.repo, 'maia/doc-one').head, w.base)
  fs.writeFileSync(path.join(w.repo, 'z'), 'z'); assert.strictEqual(PR.baselineOf(w.repo, 'maia/doc-one').reason, 'worktree-dirty'); fs.unlinkSync(path.join(w.repo, 'z'))
  assert.strictEqual(PR.baselineOf(w.repo, 'main').reason, 'repo-unreadable')
  git(w.repo, 'checkout', '-q', '--detach'); assert.strictEqual(PR.baselineOf(w.repo, 'maia/doc-one').reason, 'head-not-branch')
})

test('원장 done 영수증 필드: 기준 불일치·형식 위반 거부', () => {
  const w = world(); w.work(); w.L.delivered(w.id); w.L.started(w.id)
  const rc = { baseline_head: w.base, output_rel: w.a.output_rel, file_sha: H64('d'), completed_at: '2026-12-18T01:00:00Z' }
  assert.strictEqual(w.L.done(w.id, 'u1', { ...rc, baseline_head: 'b'.repeat(40) }).reason, 'baseline-mismatch')
  assert.strictEqual(w.L.done(w.id, 'u1', { ...rc, completed_at: '2026-12-18T01:00:00.000Z' }).reason, 'done-field')
  assert.strictEqual(w.L.done(w.id, 'u1', { ...rc, output_rel: '../x.md' }).reason, 'done-field')
  assert.strictEqual(w.L.done(w.id, undefined, rc).reason, 'done-field')
  assert.ok(w.L.done(w.id, 'u1', rc).ok)
})

test('영수증 검증: 서명 위조·다른 위임서·필드 바꿔치기 거부', () => {
  const w = world(); w.work(); w.tick(); const raw = w.receipts.get(w.id)
  assert.ok(RC.verify(raw, dvFor('MC')).ok)
  assert.strictEqual(RC.verify(raw, dvFor('BC')).reason, 'r-delegation')
  const j = JSON.parse(raw); j.file_sha = H64('9'); assert.strictEqual(RC.verify(RC.toJson(j), dvFor('MC')).reason, 'r-sig-invalid')
  const other = crypto.generateKeyPairSync('ed25519'); assert.strictEqual(RC.verify(raw, { ...dvFor('MC'), subKey: other.publicKey }).reason, 'r-sig-invalid')
  assert.strictEqual(RC.verify(raw, dvFor('MC'), { task_id: 'OTHER' }).reason, 'r-binding:task_id')
})

test('L2 r1: 해석 불가·쓰는 중인 전사 줄 = 보류(엄격 읽기), 정상 전사 = 읽음', () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'tx-')); const f = path.join(d, 's.jsonl')
  fs.writeFileSync(f, '{"a":1}\n{"b":2}\n'); assert.strictEqual(PR.readTranscriptStrict(f).entries.length, 2)
  fs.writeFileSync(f, '{"a":1}\n{broken\n{"b":2}\n'); assert.strictEqual(PR.readTranscriptStrict(f).err, 'corrupt-line')
  fs.writeFileSync(f, '{"a":1}\n{"b":'); assert.strictEqual(PR.readTranscriptStrict(f).err, 'partial-line')
  fs.writeFileSync(f, '{"a":1}\n[1]\n'); assert.strictEqual(PR.readTranscriptStrict(f).err, 'corrupt-line')
  assert.strictEqual(PR.readTranscriptStrict(path.join(d, 'none.jsonl')).err, 'missing')
  // 관리기 경로: 깨진 줄이 섞인 정상 완료 전사 → done 아님
  const w = world(); w.work(); const tf = path.join(w.d, SID + '.jsonl')
  fs.writeFileSync(tf, w.entries.map((e, i) => (i === 3 ? '{not json' : JSON.stringify(e))).join('\n') + '\n')
  const x = w.tick({ readTranscript: () => PR.readTranscriptStrict(tf) }).results[0]; assert.strictEqual(x.hold, 'transcript-corrupt-line'); assert.strictEqual(w.state().state, 'fired')
})
test('L2 r1: 세션 cwd ≠ 위임 폴더 = boundary(정지), cwd 기록 없음 = 보류', () => {
  { const w = world(); w.work(); for (const e of w.entries) e.cwd = '/outside'; const x = w.tick().results[0]; assert.strictEqual(x.fail, 'boundary'); assert.strictEqual(x.detail, 'session-cwd'); assert.ok(w.L.snapshot().st.halted) }
  { const w = world(); w.work(); w.entries[w.entries.length - 3].cwd = '/elsewhere'; assert.strictEqual(w.tick().results[0].detail, 'session-cwd') }
  { const w = world(); w.work(); for (const e of w.entries) delete e.cwd; assert.strictEqual(w.tick().results[0].hold, 'session-cwd-unknown') }
})
test('L2 r1: 완료 직전 재확인 — 판정 뒤 저장소·산출이 바뀌면 기록 없이 다음 주기', () => {
  { const w = world(); w.work(); let n = 0; const real = PR.repoProbe
    const x = w.tick({ probe: (r, b) => { const p = real(r, b); if (++n === 2) p.status = [...p.status, ' M README.md'].sort(); return p } }).results[0]
    assert.strictEqual(x.hold, 'repo-changing'); assert.strictEqual(w.state().state, 'fired') }
  { const w = world(); w.work(); let n = 0; const real = PR.repoProbe; const out = path.join(w.repo, w.a.output_rel)
    const x = w.tick({ probe: (r, b) => { if (++n === 2) fs.appendFileSync(out, 'x'); return real(r, b) } }).results[0]
    assert.strictEqual(x.hold, 'repo-changing') }
})
test('L2 r1: Write 2회 = boundary(정지), 전사 무결성 이상 = post-check(정지)', () => {
  { const w = world(); w.work({ extra: () => w.tool('Write', { file_path: path.join(w.repo, w.a.output_rel), content: w.body }) }); const x = w.tick().results[0]; assert.strictEqual(x.fail, 'boundary'); assert.strictEqual(x.detail, 'write-duplicate'); assert.ok(w.L.snapshot().st.halted) }
  assert.strictEqual(PR.mapFail('tool-result-unlinked'), 'post-check'); assert.strictEqual(PR.mapFail('tool-use-invalid'), 'post-check'); assert.strictEqual(PR.mapFail('done-line-missing'), 'done-line-missing')
})
test('L2 r1: 승인 읽기 실패도 보류 기록·30분 알림', () => {
  const w = world(); w.work()
  assert.strictEqual(w.tick({ readApproval: () => { throw new Error('x') } }).results[0].hold, 'approval-unreadable')
  w.clock.t += 31 * 60e3; const r = w.tick({ readApproval: () => null }); assert.strictEqual(r.alerts.length, 1)
})
test('L2 r1: 키 교체 뒤 다른 키 작업 영수증은 재서명하지 않음', () => {
  const w = world(); w.work(); const r = w.tick({ subFpr: 'b'.repeat(64) })
  assert.ok(r.results.some((x) => x.receipt === 'key-rotated')); assert.strictEqual(w.receipts.size, 0)
  w.tick({ subFpr: 'a'.repeat(64) }); assert.strictEqual(w.receipts.size, 1)
})

test('L2 r2: Write 2회는 완료 표지가 없어도 boundary, 둘째 이후 도구의 결과 중복 = post-check', () => {
  { const w = world(); w.channel(); w.tool('Read', { file_path: path.join(w.repo, 'README.md') }); const out = path.join(w.repo, w.a.output_rel)
    fs.mkdirSync(path.dirname(out), { recursive: true }); fs.writeFileSync(out, w.body); w.tool('Write', { file_path: out, content: w.body }); w.tool('Write', { file_path: out, content: w.body }); w.end('끝')
    const x = w.tick().results[0]; assert.strictEqual(x.fail, 'boundary'); assert.strictEqual(x.detail, 'write-duplicate') }
  { const w = world(); w.channel(); w.tool('Read', { file_path: path.join(w.repo, 'README.md') })
    const tid = 'toolu_dup'; w.add({ type: 'assistant', message: { id: 'm1', stop_reason: 'tool_use', content: [{ type: 'tool_use', id: tid, name: 'Read', input: { file_path: path.join(w.repo, 'README.md') } }] } })
    for (let k = 0; k < 2; k++) w.add({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: tid, content: 'ok' }] } })
    const x = w.tick().results[0]; assert.strictEqual(x.fail, 'post-check'); assert.strictEqual(x.detail, 'tool-result-duplicate'); assert.ok(w.L.snapshot().st.halted) }
})
