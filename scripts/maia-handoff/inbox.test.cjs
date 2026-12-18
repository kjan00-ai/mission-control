'use strict'
// MAIA-A4 WSL→Windows 인계(inbox.cjs) 시험 — 사양 §3.1·U12 로컬 예비(같은 계정). 실제 두 계정 = U7 이후 최종.
// 교차 환경(WSL 송신 ↔ Windows node 수신, drvfs): INBOX_XENV=<Windows 경로 아래 WSL 경로> 로 마지막 시험만 실제 Windows node 를 부른다.
const test = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { spawnSync } = require('child_process')
const LG = require('./ledger.cjs')
const IB = require('./inbox.cjs')

const T0 = Date.parse('2026-12-17T03:00:00Z')
const claimOf = (id, o) => ({ schema: IB.SCHEMA, handoff_id: id, task_id: 'MC-DOC-20261217T020000-abcdef', commit: 'c'.repeat(40), session_id: 'sess-1', completed_at: new Date(T0 - 60e3).toISOString(), body_sha256: 'b'.repeat(64), ...(o || {}) })
function world(root) {
  const d = root || fs.mkdtempSync(path.join(os.tmpdir(), 'ib-')); const clock = { t: T0 }
  const w = { d, clock, inbox: path.join(d, 'inbox'), outbox: path.join(d, 'outbox'), ledger: LG.openLedger(path.join(d, 'ledger'), { now: () => clock.t }) }
  fs.mkdirSync(w.inbox, { recursive: true })
  w.s = IB.createSender({ inbox: w.inbox, outbox: w.outbox, now: () => clock.t })
  w.recv = () => IB.receiveTick({ inbox: w.inbox, ledger: w.ledger, now: () => clock.t })
  w.hand = () => w.ledger.snapshot().st.handoffs
  return w
}
const st = (rs, id) => rs.find((r) => r.id === id).status

test('정상: 청구 → 게시 → 접수 기록 → ack → 송신 해소', () => {
  const w = world(); assert.ok(w.s.claim(claimOf('H1')).ok)
  assert.strictEqual(st(w.s.tick(), 'H1'), 'published')
  const r = w.recv(); assert.deepStrictEqual([st(r, 'H1'), r[0].recorded], ['acked', true])
  assert.strictEqual(w.hand().get('H1'), JSON.parse(fs.readFileSync(path.join(w.inbox, 'H1.json'), 'utf8')).sha256)
  assert.strictEqual(st(w.s.tick(), 'H1'), 'acked'); assert.ok(fs.existsSync(path.join(w.outbox, 'acked', 'H1.json')))
  assert.deepStrictEqual(w.s.tick(), []) // 해소 뒤 할 일 없음
  assert.strictEqual(w.s.claim(claimOf('H1')).reason, 'already-closed')
})
test('재게시 멱등: ack 전 재기동·반복 tick = pending, 청구 재등록 = 이미 있음', () => {
  const w = world(); w.s.claim(claimOf('H1')); w.s.tick()
  assert.strictEqual(st(w.s.tick(), 'H1'), 'pending'); assert.ok(w.s.claim(claimOf('H1')).already)
  assert.strictEqual(w.s.claim(claimOf('H1', { commit: 'd'.repeat(40) })).reason, 'outbox-conflict')
  const w2 = IB.createSender({ inbox: w.inbox, outbox: w.outbox, now: () => w.clock.t }); assert.strictEqual(st(w2.tick(), 'H1'), 'pending') // 재기동한 송신기
})
test('게시 중 종료(임시 파일만 남음): 수신은 읽지 않고 1시간 뒤 stale/ 로, 송신 재게시는 정상', () => {
  const w = world(); w.s.claim(claimOf('H1')); const tf = path.join(w.inbox, '.tmp-999-abc'); fs.writeFileSync(tf, '{"partial'); fs.utimesSync(tf, new Date(T0), new Date(T0))
  w.clock.t += 59 * 60e3; assert.deepStrictEqual(w.recv(), []) // 1시간 전 = 그대로
  w.clock.t += 2 * 60e3
  assert.strictEqual(w.recv()[0].status, 'stale'); assert.ok(fs.existsSync(path.join(w.inbox, 'stale', '.tmp-999-abc')))
  w.s.tick(); assert.strictEqual(st(w.recv(), 'H1'), 'acked')
})
test('접수 후 ack 전 종료: 다음 주기에 같은 해시면 기록 없이 ack', () => {
  const w = world(); w.s.claim(claimOf('H1')); w.s.tick()
  const raw = fs.readFileSync(path.join(w.inbox, 'H1.json'), 'utf8'); assert.ok(w.ledger.receiveHandoff('H1', JSON.parse(raw).sha256).ok) // 원장만 쓰고 죽음
  const r = w.recv(); assert.deepStrictEqual([st(r, 'H1'), r[0].recorded], ['acked', false])
  assert.deepStrictEqual([st(w.recv(), 'H1')], ['already-acked']) // 반복 = 무해
  assert.strictEqual(w.ledger.receiveHandoff('H1', JSON.parse(raw).sha256).already, true)
})
test('같은 ID 다른 내용: 송신 = conflict 보류, 원장에 다른 해시가 있으면 수신도 ack 없이 보류', () => {
  const w = world(); w.s.claim(claimOf('H1')); fs.writeFileSync(path.join(w.inbox, 'H1.json'), IB.encodeClaim(claimOf('H1', { commit: 'e'.repeat(40) })).raw)
  assert.strictEqual(st(w.s.tick(), 'H1'), 'conflict')
  const w2 = world(); w2.s.claim(claimOf('H1')); w2.s.tick(); assert.ok(w2.ledger.receiveHandoff('H1', 'f'.repeat(64)).ok)
  assert.strictEqual(st(w2.recv(), 'H1'), 'conflict'); assert.ok(!fs.existsSync(path.join(w2.inbox, 'H1.ack')))
  assert.strictEqual(st(w2.s.tick(), 'H1'), 'pending')
})
test('검증 실패 = rejected/ + 사유(해시·키·정규형·파일명·크기), 같은 바이트 재게시는 송신이 멈춤', () => {
  const w = world(); const good = IB.encodeClaim(claimOf('H1')).raw
  const cases = {
    H2: good.replace('"H1"', '"H2"'), // 해시 불일치(handoff_id 바뀜)
    H3: JSON.stringify(JSON.parse(IB.encodeClaim(claimOf('H3')).raw), null, 1), // 정규형 아님
    H4: IB.encodeClaim(claimOf('H1')).raw, // 파일명과 ID 불일치
    H5: JSON.stringify({ ...JSON.parse(IB.encodeClaim(claimOf('H5')).raw), extra: 1 }),
    H6: 'x'.repeat(5000),
  }
  for (const [id, raw] of Object.entries(cases)) fs.writeFileSync(path.join(w.inbox, id + '.json'), raw)
  const r = w.recv(); const why = Object.fromEntries(r.map((x) => [x.id, x.reason]))
  assert.deepStrictEqual(why, { H2: 'sha-mismatch', H3: 'not-canonical', H4: 'name-mismatch', H5: 'claim-keys', H6: 'too-large' })
  assert.ok(fs.existsSync(path.join(w.inbox, 'rejected', 'H2.json.reason'))); assert.strictEqual(w.hand().size, 0)
  assert.strictEqual(JSON.parse(fs.readFileSync(path.join(w.inbox, 'rejected', 'H2.json.reason'), 'utf8')).raw_sha, require('crypto').createHash('sha256').update(cases.H2).digest('hex')) // 수신이 검사한 바이트의 해시
  // 송신이 거부된 것과 같은 바이트를 들고 있으면 다시 내지 않는다
  const h7 = IB.encodeClaim(claimOf('H7')).raw; const shaOf = (x) => require('crypto').createHash('sha256').update(x).digest('hex')
  fs.writeFileSync(path.join(w.inbox, 'rejected', 'H7.json-2.reason'), JSON.stringify({ reason: 'x', raw_sha: shaOf(h7) })) // 접미사 사본의 사유도 본다
  w.s.claim(claimOf('H7')); assert.strictEqual(st(w.s.tick(), 'H7'), 'rejected')
  fs.writeFileSync(path.join(w.inbox, 'rejected', 'H7.json-2.reason'), JSON.stringify({ reason: 'x', raw_sha: shaOf('{"partial') })) // 잘린 바이트가 거부됐던 것 = 내 완성본은 재게시
  assert.strictEqual(st(w.s.tick(), 'H7'), 'published')
})
test('ack 내용이 다르면 송신은 해소하지 않음, 72h 지나면 expired', () => {
  const w = world(); w.s.claim(claimOf('H1')); w.s.tick(); fs.writeFileSync(path.join(w.inbox, 'H1.ack'), JSON.stringify({ handoff_id: 'H1', sha256: '0'.repeat(64) }))
  assert.strictEqual(st(w.s.tick(), 'H1'), 'ack-mismatch'); assert.ok(fs.existsSync(path.join(w.outbox, 'H1.json')))
  const w2 = world(); w2.s.claim(claimOf('H9')); w2.clock.t += 72 * 3600e3 + 120e3
  assert.strictEqual(st(w2.s.tick(), 'H9'), 'expired'); assert.ok(fs.existsSync(path.join(w2.outbox, 'expired', 'H9.json')))
})
test('청구 필드 검증: 잘못된 커밋·시각·ID 는 outbox 에도 쓰지 않음', () => {
  const w = world()
  for (const [o, why] of [[{ commit: 'xyz' }, 'claim-commit'], [{ completed_at: '2026-12-17 03:00' }, 'claim-time'], [{ handoff_id: '../x' }, 'claim-id'], [{ body_sha256: 'B'.repeat(64) }, 'claim-body-sha']]) assert.strictEqual(w.s.claim(claimOf('H1', o)).reason, why)
  assert.ok(!fs.existsSync(w.outbox) || fs.readdirSync(w.outbox).length === 0)
})
test('교차 환경(U12 예비): WSL 송신 → drvfs → Windows node 수신 → ack → WSL 해소', { skip: !process.env.INBOX_XENV }, () => {
  const root = fs.mkdtempSync(path.join(process.env.INBOX_XENV, 'ibx-')); const w = world(root)
  w.s.claim(claimOf('HX1')); assert.strictEqual(st(w.s.tick(), 'HX1'), 'published')
  const win = (p) => spawnSync('wslpath', ['-w', p], { encoding: 'utf8' }).stdout.trim()
  const script = `const IB=require(${JSON.stringify(win(path.join(__dirname, 'inbox.cjs')))});const LG=require(${JSON.stringify(win(path.join(__dirname, 'ledger.cjs')))});` +
    `const L=LG.openLedger(${JSON.stringify(win(path.join(root, 'ledger-win')))});console.log(JSON.stringify(IB.receiveTick({inbox:${JSON.stringify(win(w.inbox))},ledger:L})))`
  const r = spawnSync('/mnt/c/Program Files/nodejs/node.exe', ['-e', script], { encoding: 'utf8', cwd: '/mnt/c/Windows' })
  assert.strictEqual(r.status, 0, r.stderr); assert.strictEqual(JSON.parse(r.stdout.trim().split('\n').pop())[0].status, 'acked')
  w.clock.t = Date.now(); assert.strictEqual(st(w.s.tick(), 'HX1'), 'acked')
})
test('수신: 이미 있는 ack 가 다른 해시면 already-acked 가 아니라 ack-mismatch 보류', () => {
  const w = world(); w.s.claim(claimOf('H1')); w.s.tick(); fs.writeFileSync(path.join(w.inbox, 'H1.ack'), JSON.stringify({ handoff_id: 'H1', sha256: '0'.repeat(64) }))
  assert.strictEqual(st(w.recv(), 'H1'), 'ack-mismatch')
})

// ================= 코드 L2 r1 반영 =================
test('L2: handoff_id 는 대문자·끝 점 없음·Windows 장치 예약어 아님(수신 파일명도 같은 규칙)', () => {
  const w = world()
  for (const id of ['CON', 'NUL', 'COM1', 'LPT9', 'CON.X', 'h1', 'H1.', 'H1-']) assert.strictEqual(w.s.claim(claimOf(id)).reason, 'claim-id', id)
  fs.writeFileSync(path.join(w.inbox, 'h2.json'), '{}'); assert.strictEqual(w.recv().find((r) => r.id === 'h2').reason, 'name-invalid')
})
test('L2: 문자열이 아닌 필드는 해시가 맞아도 거부(정규식 강제 변환 차단)', () => {
  const w = world(); const c = { ...claimOf('H1'), task_id: ['MC-DOC-20261217T020000-abcdef'] }
  assert.strictEqual(w.s.claim(c).reason, 'claim-type')
  const canonRaw = JSON.stringify(Object.fromEntries(IB.FIELDS.map((k) => [k, c[k]]))); const shaOf = (x) => require('crypto').createHash('sha256').update(x).digest('hex')
  fs.writeFileSync(path.join(w.inbox, 'H1.json'), JSON.stringify({ ...JSON.parse(canonRaw), sha256: shaOf(canonRaw) }))
  assert.strictEqual(w.recv()[0].reason, 'claim-type'); assert.strictEqual(w.hand().size, 0)
})
test('L2: ack 가 어긋나거나 읽히지 않아도 72h 지나면 expired', () => {
  const w = world(); w.s.claim(claimOf('H1')); w.s.tick(); fs.writeFileSync(path.join(w.inbox, 'H1.ack'), JSON.stringify({ handoff_id: 'H1', sha256: '0'.repeat(64) }))
  w.clock.t += 73 * 3600e3; assert.strictEqual(st(w.s.tick(), 'H1'), 'expired')
})
test('L2: 송신이 충돌을 보면 표지를 남기고, 수신은 표지가 있는 ID 를 접수하지 않음', () => {
  const w = world(); w.s.claim(claimOf('H1')); fs.writeFileSync(path.join(w.inbox, 'H1.json'), IB.encodeClaim(claimOf('H1', { commit: 'e'.repeat(40) })).raw)
  assert.strictEqual(st(w.s.tick(), 'H1'), 'conflict'); assert.ok(fs.existsSync(path.join(w.inbox, 'H1.conflict')))
  assert.strictEqual(st(w.recv(), 'H1'), 'conflict-marked'); assert.strictEqual(w.hand().size, 0); assert.ok(!fs.existsSync(path.join(w.inbox, 'H1.ack')))
})
test('L2: 해소 뒤 수신함의 청구·ack 는 done/ 으로(삭제 없음) — 수신은 다시 읽지 않음', () => {
  const w = world(); w.s.claim(claimOf('H1')); w.s.tick(); w.recv(); assert.strictEqual(st(w.s.tick(), 'H1'), 'acked')
  assert.deepStrictEqual(fs.readdirSync(path.join(w.inbox, 'done')).sort(), ['H1.ack', 'H1.json']); assert.deepStrictEqual(w.recv(), [])
  assert.strictEqual(w.hand().size, 1)
})

// ---- 분리 배치(Windows 이전 설계 v0.3 §3.2): 수신은 청구 폴더를 읽기만, ack·거부 기록은 ackDir ----
function splitWorld() {
  const w = world(); w.ack = path.join(w.d, 'claims-ack'); fs.mkdirSync(w.ack)
  w.s = IB.createSender({ inbox: w.inbox, outbox: w.outbox, ackDir: w.ack, now: () => w.clock.t })
  w.recv = () => IB.receiveTick({ inbox: w.inbox, ackDir: w.ack, ledger: w.ledger, now: () => w.clock.t })
  w.snap = () => fs.readdirSync(w.inbox).sort().map((n) => [n, fs.statSync(path.join(w.inbox, n)).isFile() ? fs.readFileSync(path.join(w.inbox, n), 'utf8') : 'dir'])
  return w
}
test('분리 배치 정상: ack 는 ackDir 에만, 수신은 청구 폴더를 바꾸지 않음, 송신 해소 후 청구는 done/', () => {
  const w = splitWorld(); w.s.claim(claimOf('H1')); w.s.tick()
  const before = w.snap(); const r = w.recv(); assert.deepStrictEqual([st(r, 'H1'), r[0].recorded], ['acked', true])
  assert.deepStrictEqual(w.snap(), before); assert.ok(fs.existsSync(path.join(w.ack, 'H1.ack'))); assert.ok(!fs.existsSync(path.join(w.inbox, 'H1.ack')))
  assert.strictEqual(st(w.s.tick(), 'H1'), 'acked'); assert.ok(fs.existsSync(path.join(w.inbox, 'done', 'H1.json'))); assert.ok(fs.existsSync(path.join(w.ack, 'H1.ack')))
  assert.deepStrictEqual(w.recv(), [])
})
test('분리 배치 거부: 원본은 그대로, 거부 기록(사유·해시만, 내용 없음)은 ackDir/rejected, 같은 바이트 재검사 = 기록 1건 유지, 송신은 rejected', () => {
  const w = splitWorld(); w.s.claim(claimOf('H1')); w.s.tick()
  const bad = fs.readFileSync(path.join(w.inbox, 'H1.json'), 'utf8').replace('"sess-1"', '"sess-2"') // 해시 불일치
  fs.unlinkSync(path.join(w.inbox, 'H1.json')); fs.writeFileSync(path.join(w.inbox, 'H1.json'), bad)
  const tf = path.join(w.inbox, '.tmp-1-x'); fs.writeFileSync(tf, 'p'); fs.utimesSync(tf, new Date(0), new Date(0))
  const before = w.snap(); assert.strictEqual(st(w.recv(), 'H1'), 'rejected'); assert.deepStrictEqual(w.snap(), before) // 임시 파일도 그대로
  const rs = fs.readdirSync(path.join(w.ack, 'rejected')); assert.deepStrictEqual(rs, ['H1.json.reason'])
  const rec = fs.readFileSync(path.join(w.ack, 'rejected', rs[0]), 'utf8'); assert.ok(!rec.includes('sess-2')); assert.deepStrictEqual(Object.keys(JSON.parse(rec)).sort(), ['at', 'raw_sha', 'reason'])
  assert.strictEqual(st(w.recv(), 'H1'), 'rejected-known'); assert.strictEqual(fs.readdirSync(path.join(w.ack, 'rejected')).length, 1)
  fs.unlinkSync(path.join(w.inbox, 'H1.json')); fs.writeFileSync(path.join(w.inbox, 'H1.json'), bad)
  assert.ok(['rejected', 'conflict'].includes(st(w.s.tick(), 'H1')))
})
test('분리 배치: 이름이 규칙 밖인 파일도 기록 이름은 고정 형식(원래 이름 반사 없음)', () => {
  const w = splitWorld(); fs.writeFileSync(path.join(w.inbox, 'bad name.json'), '{}')
  assert.strictEqual(w.recv()[0].status, 'rejected')
  assert.ok(fs.readdirSync(path.join(w.ack, 'rejected')).every((n) => /^INVALID-[0-9a-f]{16}\.json\.reason$/.test(n)))
})
