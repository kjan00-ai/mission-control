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
function walk(L, c, id, sig) {
  assert.strictEqual(L.issue(id, H64('c'), new Date(c.t + 3 * H).toISOString()).ok, true)
  assert.strictEqual(L.fire(id, sig).ok, true)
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
  assert.strictEqual(L.fire(x.task_id, x.signal_id).reason, 'transition-denied')
  assert.strictEqual(L.done(x.task_id).reason, 'transition-denied')
  walk(L, c, x.task_id, x.signal_id)
  assert.strictEqual(L.fail(x.task_id, 'timeout').ok, true)
  assert.strictEqual(L.started(x.task_id).reason, 'transition-denied') // 종결 뒤
  assert.strictEqual(L.fire('NOPE', 'S').reason, 'task-unknown')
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

test('대상 점유: 진행 중·완료는 거부, 실패·만료 뒤에는 허용', () => {
  const d = tmp(); const { L, c } = mk(d); const x = q({ subject_id: 'SAME' })
  L.reserve(x); assert.strictEqual(L.reserve(q({ subject_id: 'SAME' })).reason, 'subject-occupied')
  walk(L, c, x.task_id, x.signal_id); L.fail(x.task_id, 'timeout')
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
  assert.strictEqual(L.fire(x.task_id, y.signal_id).reason, 'signal-not-owned')
  assert.strictEqual(L.fire(x.task_id, 'S-NONE').reason, 'signal-not-owned')
  c.t += H; assert.strictEqual(L.fire(x.task_id, x.signal_id).reason, 'approval-expired')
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
  assert.strictEqual(L.fire(x.task_id, x.signal_id).reason, 'revoked')
})
