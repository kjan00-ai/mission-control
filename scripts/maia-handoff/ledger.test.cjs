'use strict'
// MAIA-A4-LEDGER-2 시험: 임시 폴더만. 동시성은 실제 자식 프로세스로, 장애는 실제 파일 손상·프로세스 강제 종료로 만든다.
const test = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { spawnSync, spawn } = require('child_process')
const LG = require('./ledger.cjs')

const H = 3600 * 1000
const T0 = Date.parse('2026-12-16T00:00:00.000Z')
const FPR = 'a'.repeat(64); const FPR2 = 'b'.repeat(64)
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'ledger-'))
function mk(dir, clock) { const c = clock || { t: T0 }; return { L: LG.openLedger(dir, { now: () => c.t, alive: () => false }), c } }
let n = 0
const q = (over) => { n++; return Object.assign({ task_id: 'T' + n, delegation_id: 'D1', sub_key_fpr: FPR, signal_id: 'S' + n, return_comment_id: 'C' + n, subject_kind: 'mc-doc-one-v1', subject_id: 'SUBJ' + n, max_tasks: 20, max_tasks_per_day: 5 }, over || {}) }
const rev = (seq, ds, ks, heads) => ({ ok: true, seq, head: heads[seq], heads, revokedDelegations: new Set(ds), revokedKeys: new Set(ks) })
const H64 = (c) => c.repeat(64)
const lines = (dir) => fs.readFileSync(path.join(dir, 'ledger.log'), 'utf8').trim().split('\n').map((x) => JSON.parse(x))
const state = (L, id) => L.snapshot().st.tasks.get(id).state
// v0.7 발사 요청(관리기가 원장 값과 대조): approval_sha 는 walk/issue 가 쓰는 H64('c') 와 같아야 한다
let pn = 0
const rq = (c, over) => { pn++; return Object.assign({ approval_sha: H64('c'), session_id: 'SESS-1', req_nonce: 'e'.repeat(32), permit_id: 'P' + pn, not_after: new Date(c.t + 10 * 60 * 1000).toISOString() }, over || {}) }
function walk(L, c, id, sig) {
  assert.strictEqual(L.issue(id, H64('c'), new Date(c.t + 3 * H).toISOString()).ok, true)
  assert.strictEqual(L.fire(id, sig, rq(c)).ok, true)
}

test('정상 수명: reserved→issued→fired→delivered→started→done, 체인 유효', () => {
  const d = tmp(); const { L, c } = mk(d); const x = q()
  const r = L.reserve(x); assert.strictEqual(r.ok, true, r.reason); assert.strictEqual(r.issuer_seq, 1)
  walk(L, c, x.task_id, x.signal_id)
  for (const f of ['delivered', 'started', 'done']) assert.strictEqual(L[f](x.task_id).ok, true, f)
  assert.strictEqual(state(L, x.task_id), 'done')
  const ld = LG.load(d, false); assert.strictEqual(ld.ok, true); assert.strictEqual(ld.lines.length, 6)
})

test('허용되지 않은 전이 거부', () => {
  const d = tmp(); const { L, c } = mk(d); const x = q(); L.reserve(x)
  assert.strictEqual(L.fire(x.task_id, x.signal_id, rq(c)).reason, 'transition-denied')
  assert.strictEqual(L.done(x.task_id).reason, 'transition-denied')
  walk(L, c, x.task_id, x.signal_id)
  assert.strictEqual(L.fail(x.task_id, 'timeout').ok, true)
  assert.strictEqual(L.started(x.task_id).reason, 'transition-denied') // 종결 뒤
  assert.strictEqual(L.fire('NOPE', 'S', rq(c)).reason, 'task-unknown')
})

test('신호당 1건: 두 번째 반환은 superseded 기록 후 거부(재기동·이중 경로 포함)', () => {
  const d = tmp(); const { L } = mk(d); const x = q()
  assert.strictEqual(L.reserve(x).ok, true)
  const again = L.reserve(q({ signal_id: x.signal_id, return_comment_id: 'C-LATE' })); assert.strictEqual(again.reason, 'signal-consumed')
  const L2 = LG.openLedger(d, { now: () => T0, alive: () => false }) // 재기동
  assert.strictEqual(L2.reserve(q({ signal_id: x.signal_id })).reason, 'signal-consumed')
  assert.strictEqual(lines(d).filter((l) => l.kind === 'superseded').length, 2)
  assert.strictEqual(lines(d).filter((l) => l.kind === 'reserved').length, 1)
})

test('대상 점유: 진행 중·완료는 거부, 발사 후 실패는 해제 전까지 유지(v0.7 §2.5A-G), 해제 뒤 허용', () => {
  const d = tmp(); const { L, c } = mk(d); const x = q({ subject_id: 'SAME' })
  L.reserve(x); assert.strictEqual(L.reserve(q({ subject_id: 'SAME' })).reason, 'subject-occupied')
  walk(L, c, x.task_id, x.signal_id); L.fail(x.task_id, 'timeout')
  assert.strictEqual(L.reserve(q({ subject_id: 'SAME' })).reason, 'subject-occupied') // 발사 후 실패 = 점유 유지
  assert.strictEqual(L.releaseSubject(x.task_id).reason, 'session-not-released') // 세션 해제가 먼저
  assert.strictEqual(L.releaseSession(x.task_id, 'turn-end').ok, true); assert.strictEqual(L.releaseSubject(x.task_id).ok, true)
  const y = q({ subject_id: 'SAME' }); assert.strictEqual(L.reserve(y).ok, true)
  walk(L, c, y.task_id, y.signal_id); L.delivered(y.task_id); L.started(y.task_id); L.done(y.task_id)
  assert.strictEqual(L.reserve(q({ subject_id: 'SAME' })).reason, 'subject-occupied')
  assert.strictEqual(L.reserve(q({ subject_id: 'SAME', subject_kind: 'bc-doc-one-v1' })).ok, true) // 종류가 다르면 다른 대상
})

test('수량: 누적 상한(종결 포함)·직전 24시간 일일 상한, issuer_seq 위임별 증가', () => {
  const d = tmp(); const { L, c } = mk(d)
  for (let k = 1; k <= 3; k++) assert.strictEqual(L.reserve(q({ max_tasks: 4, max_tasks_per_day: 3 })).issuer_seq, k)
  assert.strictEqual(L.reserve(q({ max_tasks: 4, max_tasks_per_day: 3 })).reason, 'quota-day')
  c.t += 24 * H // 24시간 지나면 일일 수 초기화, 누적은 유지
  assert.strictEqual(L.reserve(q({ max_tasks: 4, max_tasks_per_day: 3 })).issuer_seq, 4)
  assert.strictEqual(L.reserve(q({ max_tasks: 4, max_tasks_per_day: 3 })).reason, 'quota-total')
  assert.strictEqual(L.reserve(q({ delegation_id: 'D2', max_tasks: 4, max_tasks_per_day: 3 })).issuer_seq, 1)
  c.t += 31 * 60 * 1000; L.sweep() // 만료돼도 수량에서 빠지지 않음
  assert.strictEqual(L.reserve(q({ max_tasks: 4, max_tasks_per_day: 3 })).reason, 'quota-total')
})

test('발사: 신호 소유권·승인 만료', () => {
  const d = tmp(); const { L, c } = mk(d); const x = q(); const y = q(); L.reserve(x); L.reserve(y)
  L.issue(x.task_id, H64('c'), new Date(c.t + H).toISOString())
  assert.strictEqual(L.fire(x.task_id, y.signal_id, rq(c)).reason, 'signal-not-owned')
  assert.strictEqual(L.fire(x.task_id, 'S-NONE', rq(c)).reason, 'signal-not-owned')
  c.t += H; assert.strictEqual(L.fire(x.task_id, x.signal_id, rq(c)).reason, 'expired'); assert.strictEqual(state(L, x.task_id), 'expired')
})

test('철회: 수입 시 reserved/issued 는 revoked, 발사는 원장 기준 거부, 발사 뒤 철회는 영향 없음', () => {
  const d = tmp(); const { L, c } = mk(d)
  const a = q(); const b = q(); const e = q({ delegation_id: 'D9', sub_key_fpr: FPR2 }); const f = q({ delegation_id: 'D9', sub_key_fpr: FPR2 })
  for (const x of [a, b, e, f]) L.reserve(x)
  walk(L, c, a.task_id, a.signal_id) // a 는 이미 발사됨
  L.issue(b.task_id, H64('c'), new Date(c.t + H).toISOString())
  L.issue(f.task_id, H64('c'), new Date(c.t + H).toISOString())
  const heads = [LG.GENESIS, H64('1'), H64('2')]
  assert.strictEqual(L.importRevocations(rev(1, ['D1'], [], heads)).ok, true)
  assert.strictEqual(state(L, b.task_id), 'revoked'); assert.strictEqual(state(L, a.task_id), 'fired')
  assert.strictEqual(L.delivered(a.task_id).ok, true)
  assert.strictEqual(L.reserve(q()).reason, 'revoked')
  assert.strictEqual(L.importRevocations(rev(2, ['D1'], [FPR2], heads)).ok, true) // 하위 키 철회
  assert.strictEqual(state(L, e.task_id), 'revoked'); assert.strictEqual(state(L, f.task_id), 'revoked')
  assert.strictEqual(L.checkpoint().seq, 2)
})

test('철회 수입: 원장이 짧아지거나 갈라지면 정지', () => {
  const d = tmp(); const { L } = mk(d); const heads = [LG.GENESIS, H64('1'), H64('2')]
  L.importRevocations(rev(2, [], [], heads))
  assert.strictEqual(L.importRevocations(rev(1, [], [], heads)).reason, 'rev-rollback')
  assert.ok(L.snapshot().st.halted)
  const d2 = tmp(); const L2 = mk(d2).L; L2.importRevocations(rev(1, [], [], heads))
  assert.strictEqual(L2.importRevocations(rev(2, [], [], [LG.GENESIS, H64('9'), H64('2')])).reason, 'rev-rollback')
  assert.strictEqual(L2.reserve(q()).reason, 'halted')
  assert.strictEqual(L2.importRevocations({ ok: false }).reason, 'rev-unverified')
})

test('만료 쓸기: reserved 30분, issued 승인 만료, 전달 미확인 72시간', () => {
  const d = tmp(); const { L, c } = mk(d); const a = q(); const b = q(); const u = q()
  L.reserve(a); L.reserve(b); L.reserve(u)
  L.issue(b.task_id, H64('c'), new Date(c.t + 30 * 60 * 1000).toISOString()); walk(L, c, u.task_id, u.signal_id); L.unconfirmed(u.task_id)
  c.t += 29 * 60 * 1000; assert.strictEqual(L.sweep().expired, 0)
  c.t += 60 * 1000; assert.strictEqual(L.sweep().expired, 2)
  assert.strictEqual(state(L, a.task_id), 'expired'); assert.strictEqual(state(L, b.task_id), 'expired'); assert.strictEqual(state(L, u.task_id), 'delivery-unconfirmed')
  c.t += 72 * H; assert.strictEqual(L.sweep().expired, 1); assert.strictEqual(state(L, u.task_id), 'expired')
})

test('전달 미확인 → 착수 기록 발견 시 started 로 회복', () => {
  const d = tmp(); const { L, c } = mk(d); const x = q(); L.reserve(x); walk(L, c, x.task_id, x.signal_id)
  L.unconfirmed(x.task_id); assert.strictEqual(L.started(x.task_id).ok, true); assert.strictEqual(L.done(x.task_id).ok, true)
})

test('정지: 경계 위반 실패는 정지, STOP 파일, resume 규칙', () => {
  const d = tmp(); const { L, c } = mk(d); const x = q(); L.reserve(x); walk(L, c, x.task_id, x.signal_id); L.delivered(x.task_id); L.started(x.task_id)
  assert.strictEqual(L.fail(x.task_id, 'boundary').ok, true)
  assert.strictEqual(L.reserve(q()).reason, 'halted')
  assert.strictEqual(L.resume('owner').ok, true); assert.strictEqual(L.reserve(q()).ok, true)
  fs.writeFileSync(path.join(d, 'STOP'), '')
  assert.strictEqual(L.reserve(q()).reason, 'halted'); assert.strictEqual(L.resume('owner').reason, 'stop-file-present')
  fs.unlinkSync(path.join(d, 'STOP')); assert.strictEqual(L.reserve(q()).ok, true)
  const y = q(); L.reserve(y); walk(L, c, y.task_id, y.signal_id)
  assert.strictEqual(L.fail(y.task_id, 'timeout').ok, true); assert.strictEqual(L.reserve(q()).ok, true) // 일반 실패는 정지 안 함
})

test('잘린 마지막 줄: torn/ 에 보관 후 잘라내고 계속', () => {
  const d = tmp(); const { L } = mk(d); L.reserve(q()); L.reserve(q())
  const f = path.join(d, 'ledger.log'); fs.appendFileSync(f, '{"seq":3,"at":"2026-')
  assert.strictEqual(LG.load(d, false).reason, 'ledger-torn')
  assert.strictEqual(L.reserve(q()).ok, true)
  const ls = lines(d); assert.strictEqual(ls.length, 3); assert.strictEqual(ls[2].seq, 3)
  const torn = fs.readdirSync(path.join(d, 'torn')); assert.strictEqual(torn.length, 1)
  assert.strictEqual(fs.readFileSync(path.join(d, 'torn', torn[0]), 'utf8'), '{"seq":3,"at":"2026-')
})

test('마지막 완결 줄 해시 불일치는 손상(잘린 쓰기 아님) — 자동 복구 안 함', () => {
  const d = tmp(); const { L } = mk(d); L.reserve(q()); L.reserve(q())
  const f = path.join(d, 'ledger.log'); const t = fs.readFileSync(f, 'utf8').split('\n'); t[1] = t[1].replace('"T', '"X'); fs.writeFileSync(f, t.join('\n'))
  assert.strictEqual(L.reserve(q()).reason, 'ledger-corrupt'); assert.strictEqual(fs.readFileSync(f, 'utf8'), t.join('\n'))
})

test('중간 줄 손상·분기 = ledger-corrupt, 자동 복구 안 함', () => {
  const d = tmp(); const { L } = mk(d); L.reserve(q()); L.reserve(q()); L.reserve(q())
  const f = path.join(d, 'ledger.log'); const orig = fs.readFileSync(f, 'utf8'); const t = orig.split('\n')
  t[0] = t[0].replace('"T', '"X'); fs.writeFileSync(f, t.join('\n'))
  assert.strictEqual(L.reserve(q()).reason, 'ledger-corrupt'); assert.strictEqual(fs.readFileSync(f, 'utf8'), t.join('\n'))
  // 분기: 2번째 줄을 같은 prev 를 가진 다른 줄로 바꿔치기(해시는 올바르게 다시 계산)
  const u = orig.split('\n'); const x1 = JSON.parse(u[1]); x1.f.task_id = 'FORK'; x1.line_sha = LG.lineSha(x1.seq, x1.at, x1.kind, x1.f, x1.prev_sha); u[1] = JSON.stringify(x1)
  fs.writeFileSync(f, u.join('\n')); assert.strictEqual(L.reserve(q()).reason, 'ledger-corrupt') // 3번째 줄의 prev 가 맞지 않음
})

test('잠금: 살아 있는 소유자 = locked, 죽은 소유자 = 회수(기록), 내용 없는 잠금 = locked', () => {
  const d = tmp(); fs.writeFileSync(path.join(d, 'ledger.lock'), JSON.stringify({ pid: 999999, start: 'x' }))
  const live = LG.openLedger(d, { now: () => T0, alive: () => true }); assert.strictEqual(live.reserve(q()).reason, 'locked')
  const dead = LG.openLedger(d, { now: () => T0, alive: () => false }); assert.strictEqual(dead.reserve(q()).ok, true)
  assert.strictEqual(lines(d)[0].kind, 'lock-recovered'); assert.ok(!fs.existsSync(path.join(d, 'ledger.lock')))
  fs.writeFileSync(path.join(d, 'ledger.lock'), ''); assert.strictEqual(dead.reserve(q()).reason, 'locked')
})

test('실제 프로세스 강제 종료로 남은 잠금을 다음 프로세스가 회수(Linux 시작 시각 대조)', { skip: process.platform !== 'linux' }, () => {
  const d = tmp()
  const child = `const LG=require(${JSON.stringify(path.join(__dirname, 'ledger.cjs'))});const L=LG.openLedger(${JSON.stringify(d)});` +
    `L.snapshot=L.snapshot;const fs=require('fs');const P=LG.P(${JSON.stringify(d)});` +
    `fs.writeFileSync(P.lock,JSON.stringify({pid:process.pid,start:LG.procStart(process.pid),nonce:'x'}));process.exit(9)`
  assert.strictEqual(spawnSync(process.execPath, ['-e', child]).status, 9)
  assert.ok(fs.existsSync(path.join(d, 'ledger.lock')))
  const L = LG.openLedger(d); assert.strictEqual(L.reserve(q()).ok, true); assert.strictEqual(lines(d)[0].kind, 'lock-recovered')
})

test('동시성: 8개 프로세스가 동시에 예약해도 상한 3건·체인 유효·issuer_seq 중복 없음', async () => {
  const d = tmp()
  const code = (k) => `const LG=require(${JSON.stringify(path.join(__dirname, 'ledger.cjs'))});const L=LG.openLedger(${JSON.stringify(d)});` +
    `const sl=new Int32Array(new SharedArrayBuffer(4));let r;for(let i=0;i<4000;i++){r=L.reserve({task_id:'P${k}',delegation_id:'D1',sub_key_fpr:'${FPR}',signal_id:'S${k}',return_comment_id:'C${k}',subject_kind:'k',subject_id:'J${k}',max_tasks:3,max_tasks_per_day:3});` +
    `if(r.reason!=='locked')break;Atomics.wait(sl,0,0,1+Math.floor(Math.random()*3))}process.stdout.write(JSON.stringify(r))`
  const runs = await Promise.all([...Array(8).keys()].map((k) => new Promise((res) => { let out = ''; const p = spawn(process.execPath, ['-e', code(k)]); p.stdout.on('data', (b) => { out += b }); p.on('close', () => res(JSON.parse(out || '{}'))) })))
  const ok = runs.filter((r) => r.ok); assert.strictEqual(ok.length, 3, JSON.stringify(runs))
  assert.ok(runs.filter((r) => !r.ok).every((r) => r.reason === 'quota-total' || r.reason === 'quota-day'), JSON.stringify(runs))
  assert.deepStrictEqual(ok.map((r) => r.issuer_seq).sort(), [1, 2, 3])
  const ld = LG.load(d, false); assert.strictEqual(ld.ok, true); assert.strictEqual(ld.lines.filter((l) => l.kind === 'reserved').length, 3)
})

// ---- 변이 생존 보강(2026-12-16) ----
// 해시·연결은 맞지만 줄 번호를 건너뛴 줄(직접 작성) = 손상
function appendRaw(dir, kind, f, seqOverride) {
  const ld = LG.load(dir, false); const seq = seqOverride || ld.lines.length + 1; const at = new Date(T0).toISOString()
  const ls = LG.lineSha(seq, at, kind, f, ld.head)
  fs.appendFileSync(path.join(dir, 'ledger.log'), JSON.stringify({ seq, at, kind, f: Object.fromEntries(Object.keys(f).sort().map((k) => [k, f[k]])), prev_sha: ld.head, line_sha: ls }) + '\n')
}
test('줄 번호 건너뜀(해시·연결은 유효) = ledger-corrupt', () => {
  const d = tmp(); const { L } = mk(d); L.reserve(q()); appendRaw(d, 'halt', { reason: 'x' }, 5)
  assert.strictEqual(LG.load(d, false).reason, 'ledger-corrupt'); assert.strictEqual(L.reserve(q()).reason, 'ledger-corrupt')
})
test('철회 수입 줄만 남고 revoked 전이 줄이 빠진 중단 상태에서도 발사 거부', () => {
  const d = tmp(); const { L, c } = mk(d); const x = q(); L.reserve(x); L.issue(x.task_id, H64('c'), new Date(c.t + H).toISOString())
  appendRaw(d, 'revocations-imported', { seq: 1, head: H64('1'), delegations: ['D1'], keys: [] }) // 전이 줄 없이 중단된 것과 같은 원장
  assert.strictEqual(state(L, x.task_id), 'issued')
  assert.strictEqual(L.fire(x.task_id, x.signal_id, rq(c)).reason, 'revoked')
})

// ---- 코드 L2(2026-12-16) 지적 회귀 ----
function patchOnce(obj, name, impl) { const orig = obj[name]; let used = false; obj[name] = function (...a) { if (!used) { used = true; return impl.call(this, orig, ...a) } return orig.apply(this, a) }; return () => { obj[name] = orig } }
test('L2 회귀: 부분 쓰기는 끝까지 이어 쓴다', () => {
  const d = tmp(); const { L } = mk(d); L.reserve(q())
  const orig = fs.writeSync; let hit = 0
  fs.writeSync = function (fd, buf, off, len) { if (!hit && Buffer.isBuffer(buf) && buf.includes('"kind":"reserved"')) { hit++; return orig(fd, buf, off, Math.max(1, Math.floor(len / 2))) } return orig.apply(this, arguments) }
  const un = () => { fs.writeSync = orig }
  try { assert.strictEqual(L.reserve(q()).ok, true) } finally { un() }
  assert.strictEqual(hit, 1); assert.strictEqual(LG.load(d, false).lines.length, 2)
})
test('L2 회귀: 쓰기 오류 = 실패 보고, 신호 미소비, 남은 조각은 다음 거래에서 정리', () => {
  const d = tmp(); const { L } = mk(d); const x = q()
  const orig = fs.writeSync; let hit = 0 // 원장 줄 쓰기에만(잠금 파일 쓰기는 통과)
  fs.writeSync = function (fd, buf, off, len) { if (!hit && Buffer.isBuffer(buf) && buf.includes('"kind":"reserved"')) { hit++; orig(fd, buf, off, 10); const e = new Error('EIO'); e.code = 'EIO'; throw e } return orig.apply(this, arguments) }
  const un = () => { fs.writeSync = orig }
  let r; try { r = L.reserve(x) } finally { un() }
  assert.strictEqual(r.reason, 'ledger-write-failed')
  assert.strictEqual(L.reserve(x).ok, true) // 같은 신호로 다시 예약 가능(앞 거래는 기록된 적 없음)
  assert.strictEqual(fs.readdirSync(path.join(d, 'torn')).length, 1)
})
test('L2 회귀: 경계 위반 실패와 정지가 한 줄', () => {
  const d = tmp(); const { L, c } = mk(d); const x = q(); L.reserve(x); walk(L, c, x.task_id, x.signal_id)
  L.fail(x.task_id, 'boundary'); const ls = lines(d)
  assert.strictEqual(ls.filter((l) => l.kind === 'halt').length, 0); assert.ok(ls[ls.length - 1].f.halt)
  assert.strictEqual(L.reserve(q()).reason, 'halted')
})
test('L2 회귀: 철회 검증 실패는 정상 수입 전까지 발급·발사·예약 차단', () => {
  const d = tmp(); const { L, c } = mk(d); const x = q(); L.reserve(x); L.issue(x.task_id, H64('c'), new Date(c.t + H).toISOString())
  assert.strictEqual(L.importRevocations({ ok: false, reason: 'rev-fork' }).reason, 'rev-unverified')
  assert.strictEqual(L.fire(x.task_id, x.signal_id, rq(c)).reason, 'revocation-blocked')
  assert.strictEqual(L.reserve(q()).reason, 'revocation-blocked')
  assert.strictEqual(L.importRevocations(rev(0, [], [], [LG.GENESIS])).ok, true)
  assert.strictEqual(L.fire(x.task_id, x.signal_id, rq(c)).ok, true)
})
test('L2 회귀: 생존 판정 — 죽음이 확인될 때만 false', () => {
  assert.strictEqual(LG.defaultAlive(2 ** 22 + 12345, 'x'), false)
  if (process.platform === 'linux') { assert.strictEqual(LG.defaultAlive(process.pid, LG.procStart(process.pid)), true); assert.strictEqual(LG.defaultAlive(process.pid, 'other-start'), false) }
  else assert.strictEqual(LG.defaultAlive(process.pid, 'x'), true)
})
test('L2 회귀(2026-12-17 r2 로 바뀜): 회수 도중 죽은 회수자의 회수 파일은 자동으로 지우지 않고 recover-stuck, 대표님 명령으로 확인한 내용만 치운다', () => {
  const d = tmp(); fs.mkdirSync(d, { recursive: true })
  fs.writeFileSync(path.join(d, 'ledger.lock'), JSON.stringify({ pid: 999998, start: 'a' })); fs.writeFileSync(path.join(d, 'ledger.lock.recover'), JSON.stringify({ pid: 999997, start: 'b' }))
  const L = LG.openLedger(d, { now: () => T0, alive: () => false })
  assert.strictEqual(L.reserve(q()).reason, 'recover-stuck'); assert.ok(fs.existsSync(path.join(d, 'ledger.lock.recover')))
  assert.strictEqual(L.reserve(q()).reason, 'recover-stuck') // 반복해도 스스로 풀리지 않는다
  assert.strictEqual(LG.clearStuckRecover(d, { pid: 999997, start: 'x' }, () => false).reason, 'recover-not-as-confirmed') // 확인한 내용과 다르면 안 지움
  assert.strictEqual(LG.clearStuckRecover(d, { pid: 999997, start: 'b' }, () => true).reason, 'recover-not-as-confirmed') // 살아있으면 안 지움
  fs.writeFileSync(path.join(d, 'ledger.lock.recover.clear'), '{}'); assert.strictEqual(LG.clearStuckRecover(d, { pid: 999997, start: 'b' }, () => false).reason, 'clear-busy') // 해제 명령끼리 직렬화
  fs.unlinkSync(path.join(d, 'ledger.lock.recover.clear'))
  assert.strictEqual(LG.clearStuckRecover(d, { pid: 999997, start: 'b' }, () => false).ok, true)
  assert.ok(!fs.existsSync(path.join(d, 'ledger.lock')) && !fs.existsSync(path.join(d, 'ledger.lock.recover'))) // 죽은 본 잠금까지 치워 회수 경로 자체가 없다
  assert.strictEqual(L.reserve(q()).ok, true)
})
test('L2 회귀: 잠금 해제 실패는 보고되고 같은 관리기는 계속 진행', () => {
  const d = tmp(); const L = LG.openLedger(d, { now: () => T0, alive: () => true }) // 소유자가 살아 있다고 보는 환경: 회수 경로로 우회 불가
  const un = patchOnce(fs, 'unlinkSync', () => { const e = new Error('EPERM'); e.code = 'EPERM'; throw e })
  try { assert.strictEqual(L.reserve(q()).ok, true) } finally { un() }
  assert.strictEqual(L.releaseFailed, true); assert.strictEqual(L.reserve(q()).ok, true)
  const other = LG.openLedger(d, { now: () => T0, alive: () => true }); void other
})
test('L2 회귀: 대량 철회 수입은 여러 줄로 나뉘어도 원장을 읽을 수 있고 체크포인트는 마지막 줄', () => {
  const d = tmp(); const { L } = mk(d); const ds = [...Array(100).keys()].map((k) => 'D-' + 'x'.repeat(80) + '-' + String(k).padStart(3, '0'))
  assert.strictEqual(L.importRevocations(rev(1, ds, [], [LG.GENESIS, H64('1')])).ok, true)
  const sn = L.snapshot(); assert.strictEqual(sn.ok, true); assert.strictEqual(sn.st.revoked.delegations.size, 100); assert.strictEqual(sn.st.revCk.seq, 1)
  assert.ok(lines(d).filter((l) => l.kind === 'revocations-imported').length > 1)
})
test('L2 회귀: 만료는 sweep 없이도 전이에서 판정·기록', () => {
  const d = tmp(); const { L, c } = mk(d); const x = q(); L.reserve(x)
  c.t += 31 * 60 * 1000; assert.strictEqual(L.issue(x.task_id, H64('c'), new Date(c.t + H).toISOString()).reason, 'expired'); assert.strictEqual(state(L, x.task_id), 'expired')
  const y = q(); L.reserve(y); walk(L, c, y.task_id, y.signal_id); L.unconfirmed(y.task_id)
  c.t += 72 * H; assert.strictEqual(L.started(y.task_id).reason, 'expired'); assert.strictEqual(state(L, y.task_id), 'expired')
})
test('L2 회귀: 빈 정지 사유 거부', () => {
  const d = tmp(); const { L } = mk(d); assert.strictEqual(L.halt('').reason, 'halt-reason'); assert.strictEqual(L.halt('  ').reason, 'halt-reason')
  assert.strictEqual(L.reserve(q()).ok, true)
})

// ---- 변이 생존 보강 2 ----
test('나뉜 철회 수입이 중간에 끊겨도 체크포인트는 바뀌지 않는다', () => {
  const d = tmp(); const { L } = mk(d); L.reserve(q())
  appendRaw(d, 'revocations-imported', { seq: -1, head: '', delegations: ['D-PART'], keys: [], final: 'no' })
  const ck = L.checkpoint(); assert.strictEqual(ck.seq, 0); assert.strictEqual(ck.head, LG.GENESIS)
  assert.ok(L.snapshot().st.revoked.delegations.has('D-PART'))
  assert.strictEqual(L.importRevocations(rev(1, ['D-PART', 'D-REST'], [], [LG.GENESIS, H64('1')])).ok, true); assert.strictEqual(L.checkpoint().seq, 1)
})
test('/proc 조회 오류(ENOENT 아님)는 생존으로 본다', { skip: process.platform !== 'linux' }, () => {
  const orig = fs.readFileSync
  fs.readFileSync = function (f, ...a) { if (String(f).startsWith('/proc/')) { const e = new Error('EACCES'); e.code = 'EACCES'; throw e } return orig.call(this, f, ...a) }
  try { assert.strictEqual(LG.procStart(process.pid), null); assert.strictEqual(LG.defaultAlive(process.pid, 'whatever'), true) } finally { fs.readFileSync = orig }
})
test('검증 안 된 큰 철회 항목이 들어와도 읽을 수 없는 줄을 쓰지 않는다(쓰기 전 줄 길이 거부, 원장은 계속 읽힘)', () => {
  // 정상 경로(delegation.verifyRevocations)는 대상 길이를 묶지만, 원장은 호출자를 믿지 않는다 — 방어 계층 고정
  const d = tmp(); const { L } = mk(d); const x = q(); assert.strictEqual(L.reserve(x).ok, true)
  const heads = [LG.GENESIS, H64('1')]; const big = 'D' + 'x'.repeat(LG.LIMITS.MAX_LINE)
  const r = L.importRevocations(rev(1, [big], [], heads)); assert.strictEqual(r.ok, false); assert.strictEqual(r.reason, 'line-too-long')
  assert.strictEqual(L.snapshot().ok, true); assert.strictEqual(state(L, x.task_id), 'reserved') // 원장이 계속 읽히고 상태 불변
  assert.ok(lines(d).every((l) => Buffer.byteLength(JSON.stringify(l)) <= LG.LIMITS.MAX_LINE))
})
// U8(사양 §4.1): 실제 프로세스·기본 생존 판정(defaultAlive)으로 잠금 회수를 확인한다. 모의 alive 를 쓰지 않는다.
//   죽은 소유자 = 정상 회수(모든 OS). 재사용 PID(살아 있는 다른 프로세스가 같은 PID) = Linux 는 시작 시각 불일치로 회수,
//   Windows 등 시작 시각을 모르는 OS 는 막힘만(fail-closed, 자동 회수 없음 — 대표님 확인 후 수동 해소).
test('U8: 실제 죽은 소유자 잠금은 기본 생존 판정으로 회수된다', () => {
  const d = tmp(); const r = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' })
  const pid = Number(r.stdout); assert.ok(Number.isSafeInteger(pid) && pid > 0)
  fs.writeFileSync(path.join(d, 'ledger.lock'), JSON.stringify({ pid, start: LG.procStart(pid) === null ? null : 'gone', nonce: 'x' }))
  const L = LG.openLedger(d, { now: () => T0 }); const x = q(); const out = L.reserve(x)
  assert.strictEqual(out.ok, true, out.reason); assert.strictEqual(lines(d)[0].kind, 'lock-recovered')
})
test('U8: 재사용 PID 모의(살아 있는 다른 프로세스 + 다른 시작 시각) — Linux 회수, 그 밖 OS 막힘만', async () => {
  const d = tmp(); const ch = spawn(process.execPath, ['-e', 'setTimeout(()=>{},60000)'], { stdio: 'ignore', windowsHide: true })
  try {
    await new Promise((res) => setTimeout(res, 300))
    fs.writeFileSync(path.join(d, 'ledger.lock'), JSON.stringify({ pid: ch.pid, start: 'reused-' + Date.now(), nonce: 'x' }))
    const L = LG.openLedger(d, { now: () => T0 }); const r = L.reserve(q())
    if (process.platform === 'linux') { assert.strictEqual(r.ok, true, r.reason); assert.strictEqual(lines(d)[0].kind, 'lock-recovered') } else {
      assert.strictEqual(r.reason, 'locked'); assert.ok(!fs.existsSync(path.join(d, 'ledger.log')), '막힘만: 원장에 아무것도 쓰지 않음')
      assert.strictEqual(L.reserve(q()).reason, 'locked') // 반복해도 회수 없음
    }
  } finally { ch.kill() }
})

// ---- v0.7 §2.5A (U27 원장 측) ----
test('U27 발사: 요청 필드 누락·승인 해시 불일치·시한 범위 밖은 거부, 줄에 허가·세션·nonce 기록', () => {
  const d = tmp(); const { L, c } = mk(d); const x = q(); L.reserve(x); L.issue(x.task_id, H64('c'), new Date(c.t + H).toISOString())
  assert.strictEqual(L.fire(x.task_id, x.signal_id).reason, 'fire-field')
  assert.strictEqual(L.fire(x.task_id, x.signal_id, rq(c, { req_nonce: 'zz' })).reason, 'fire-field')
  assert.strictEqual(L.fire(x.task_id, x.signal_id, rq(c, { approval_sha: H64('d') })).reason, 'approval-mismatch')
  assert.strictEqual(L.fire(x.task_id, x.signal_id, rq(c, { not_after: new Date(c.t).toISOString() })).reason, 'not-after-invalid') // 이미 지남
  assert.strictEqual(L.fire(x.task_id, x.signal_id, rq(c, { not_after: new Date(c.t + 2 * H).toISOString() })).reason, 'not-after-invalid') // 승인 만료 뒤
  assert.strictEqual(state(L, x.task_id), 'issued')
  assert.strictEqual(L.fire(x.task_id, x.signal_id, rq(c, { permit_id: 'PERMIT-A', session_id: 'SESS-9' })).ok, true)
  const f = lines(d).filter((l) => l.kind === 'transition' && l.f.to === 'fired'); assert.strictEqual(f.length, 1)
  assert.strictEqual(f[0].f.permit_id, 'PERMIT-A'); assert.strictEqual(f[0].f.session_id, 'SESS-9'); assert.strictEqual(f[0].f.req_nonce, 'e'.repeat(32))
  assert.strictEqual(L.fire(x.task_id, x.signal_id, rq(c)).reason, 'transition-denied') // 작업당 허가 1개
})
test('U27 허가 시한 + 5분까지 수신 증거 없으면 sweep 이 delivery-unconfirmed(만료 아님)', () => {
  const d = tmp(); const { L, c } = mk(d); const x = q(); L.reserve(x); walk(L, c, x.task_id, x.signal_id)
  c.t += 10 * 60 * 1000 + LG.LIMITS.FIRE_GRACE_MS - 1; assert.strictEqual(L.sweep().expired, 0); assert.strictEqual(state(L, x.task_id), 'fired')
  c.t += 1; assert.strictEqual(L.sweep().expired, 1); assert.strictEqual(state(L, x.task_id), 'delivery-unconfirmed')
})
test('U27 stateView: 세션 미해제 발사 작업만 active(완료·실패 포함), 해제 뒤 빠짐, 미해제 4건이면 release-backlog', () => {
  const d = tmp(); const { L, c } = mk(d); const ids = []
  for (let i = 0; i < 4; i++) { const x = q(); L.reserve(x); walk(L, c, x.task_id, x.signal_id); ids.push(x.task_id) }
  L.delivered(ids[0]); L.started(ids[0]); L.done(ids[0]); L.fail(ids[1], 'timeout')
  let v = L.stateView(); assert.strictEqual(v.active.length, 4); assert.ok(v.active.some((a) => a.startsWith(ids[0] + ':SESS-1:') && a.endsWith(':done')))
  const y = q(); L.reserve(y); L.issue(y.task_id, H64('c'), new Date(c.t + H).toISOString())
  assert.strictEqual(L.fire(y.task_id, y.signal_id, rq(c)).reason, 'release-backlog')
  assert.strictEqual(L.releaseSession(ids[2], 'turn-end').reason, 'release-too-early') // 진행 중(fired)은 세션 소멸일 때만
  assert.strictEqual(L.releaseSession(ids[0], 'turn-end').ok, true); assert.strictEqual(L.releaseSession(ids[0], 'turn-end').already, true)
  v = L.stateView(); assert.strictEqual(v.active.length, 3); assert.strictEqual(v.ledger_seq, lines(d).length); assert.strictEqual(v.ledger_head, lines(d).at(-1).line_sha)
  assert.strictEqual(L.fire(y.task_id, y.signal_id, rq(c)).ok, true)
  assert.strictEqual(L.releaseSession(ids[2], 'session-gone').ok, true)
})
test('U27 대상 해제: 발사 전 종결은 즉시 자유, done 은 해제 불가, 대표 강제는 기록', () => {
  const d = tmp(); const { L, c } = mk(d); const x = q({ subject_id: 'S1' }); L.reserve(x); c.t += 31 * 60 * 1000; L.sweep()
  assert.strictEqual(state(L, x.task_id), 'expired'); assert.strictEqual(L.reserve(q({ subject_id: 'S1' })).ok, true) // 발사 없음 = 즉시 해제
  const y = q({ subject_id: 'S2' }); L.reserve(y); walk(L, c, y.task_id, y.signal_id); L.delivered(y.task_id); L.started(y.task_id); L.done(y.task_id)
  L.releaseSession(y.task_id, 'turn-end'); assert.strictEqual(L.releaseSubject(y.task_id).reason, 'subject-not-held')
  const z = q({ subject_id: 'S3' }); L.reserve(z); walk(L, c, z.task_id, z.signal_id); L.fail(z.task_id, 'start-timeout'); L.releaseSession(z.task_id, 'turn-end')
  assert.strictEqual(L.releaseSubject(z.task_id, { force: true }).ok, true); assert.strictEqual(lines(d).at(-1).f.by, 'owner')
})
test('U27 pub-epoch: 재기동마다 ledger_seq 가 커진다', () => {
  const d = tmp(); const { L } = mk(d); const a = L.stateView().ledger_seq; L.pubEpoch()
  const L2 = LG.openLedger(d, { now: () => T0, alive: () => false }); L2.pubEpoch(); assert.strictEqual(L2.stateView().ledger_seq, a + 2)
})
test('U27 done 에 완료 턴 끝 결합(end_uuid), 형식 오류 거부', () => {
  const d = tmp(); const { L, c } = mk(d); const x = q(); L.reserve(x); walk(L, c, x.task_id, x.signal_id); L.delivered(x.task_id); L.started(x.task_id)
  assert.strictEqual(L.done(x.task_id, 'bad uuid!').reason, 'done-field'); assert.strictEqual(state(L, x.task_id), 'started')
  assert.strictEqual(L.done(x.task_id, '0b9f3c1e-1111-2222-3333-444455556666').ok, true)
  assert.strictEqual(L.snapshot().st.tasks.get(x.task_id).end_uuid, '0b9f3c1e-1111-2222-3333-444455556666')
})
