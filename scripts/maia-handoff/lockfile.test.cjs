'use strict'
// 공용 잠금(lockfile.cjs) 시험 — 경합 2종(빈 잠금 노출·회수 경합) 회귀. 실제 자식 프로세스 경합 포함.
const test = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { spawn } = require('child_process')
const LF = require('./lockfile.cjs')

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'lockf-'))
const DEAD = { pid: 2 ** 22 + 12345, start: '1', nonce: 'dead' } // 존재할 수 없는 pid(리눅스 pid_max 기본 4194304 초과)
const deadAlive = (pid) => pid === process.pid

test('기본: 획득·사용 중 null·해제, 잠금은 처음부터 내용이 완전(배타 생성 없음), 임시 파일 안 남음', () => {
  const d = tmp(); const f = path.join(d, 'x.lock'); const realOpen = fs.openSync
  fs.openSync = (p, fl, m) => { if (String(p) === f && fl === 'wx') throw new Error('lock-created-empty'); return realOpen(p, fl, m) }
  try {
    const rel = LF.acquire(f); assert.ok(rel); const h = LF.readHolder(f); assert.strictEqual(h.pid, process.pid); assert.match(h.nonce, /^[0-9a-f]{16}$/)
    assert.strictEqual(LF.acquire(f), null); rel(); assert.ok(!fs.existsSync(f)); assert.deepStrictEqual(fs.readdirSync(d), [])
  } finally { fs.openSync = realOpen }
})
test('회수: 죽은 보유자·예전 pid 형식은 회수, 손상 잠금·살아있는 회수 파일이면 포기, 죽은 회수 흔적은 막힘(대표 명령으로만 치움)', () => {
  const d = tmp(); const f = path.join(d, 'x.lock')
  fs.writeFileSync(f, JSON.stringify(DEAD)); const r1 = LF.acquire(f, { alive: deadAlive }); assert.ok(r1); assert.strictEqual(LF.readHolder(f).pid, process.pid); r1()
  fs.writeFileSync(f, String(DEAD.pid)); const r2 = LF.acquire(f, { alive: deadAlive }); assert.ok(r2); r2()
  fs.writeFileSync(f, ''); assert.strictEqual(LF.acquire(f, { alive: deadAlive }), null); fs.writeFileSync(f, '{"pid":"x"}'); assert.strictEqual(LF.acquire(f, { alive: deadAlive }), null)
  fs.writeFileSync(f, JSON.stringify(DEAD)); fs.writeFileSync(f + '.recover', JSON.stringify({ pid: process.pid, start: null, nonce: 'other' }))
  assert.strictEqual(LF.acquire(f, { alive: deadAlive }), null); assert.ok(fs.existsSync(f + '.recover')) // 살아있는 회수자 = 직렬화
  fs.writeFileSync(f + '.recover', JSON.stringify(DEAD)); assert.strictEqual(LF.acquire(f, { alive: deadAlive }), null); assert.ok(fs.existsSync(f + '.recover')) // 죽은 회수 흔적 = 자동 삭제 없음
  assert.strictEqual(LF.acquire(f, { alive: deadAlive }), null); assert.strictEqual(LF.recoverStuck(f, deadAlive), true)
  assert.strictEqual(LF.clearStuckRecover(f, 'other', deadAlive).reason, 'recover-not-as-confirmed')
  fs.writeFileSync(f + '.clear', '{}'); assert.strictEqual(LF.clearStuckRecover(f, DEAD.nonce, deadAlive).reason, 'clear-busy'); fs.unlinkSync(f + '.clear')
  assert.ok(fs.existsSync(f)); assert.strictEqual(LF.clearStuckRecover(f, DEAD.nonce, deadAlive).ok, true); assert.strictEqual(LF.recoverStuck(f, deadAlive), false)
  assert.ok(!fs.existsSync(f)) // 죽은 본 잠금을 회수 파일보다 먼저 치운다
  const r3 = LF.acquire(f, { alive: deadAlive }); assert.ok(r3); r3(); assert.deepStrictEqual(fs.readdirSync(d), [])
  fs.writeFileSync(f, '{'); fs.writeFileSync(f + '.recover', JSON.stringify(DEAD)); assert.strictEqual(LF.clearStuckRecover(f, DEAD.nonce, deadAlive).reason, 'main-lock-unreadable'); assert.ok(fs.existsSync(f + '.recover'))
})
test('회수 경합(코드 L2 재현 시나리오, 결정적): A 가 죽었다고 판정한 직후 B 가 회수·획득 → A 는 B 의 잠금을 빼앗지 못한다', () => {
  const d = tmp(); const f = path.join(d, 'x.lock'); fs.writeFileSync(f, JSON.stringify(DEAD))
  let relB = null; let fired = false
  const aliveA = (pid, start) => { if (!fired) { fired = true; relB = LF.acquire(f, { alive: deadAlive }) } return deadAlive(pid, start) } // A 의 판정 순간에 B 가 끼어든다
  const relA = LF.acquire(f, { alive: aliveA })
  assert.ok(relB, 'B 는 회수해야 한다'); assert.strictEqual(relA, null, 'A 가 B 의 잠금을 빼앗았다(둘 다 보유)')
  const nb = LF.readHolder(f).nonce; relB(); assert.ok(!fs.existsSync(f)); assert.ok(nb)
})
test('해제 명령 경합(코드 L2 r3 시나리오, 결정적): A 해제 직후 새 회수자 C 가 회수 파일을 만들어도 B 해제는 C 의 파일을 지우지 않는다', () => {
  const d = tmp(); const f = path.join(d, 'x.lock'); fs.writeFileSync(f, JSON.stringify(DEAD)); fs.writeFileSync(f + '.recover', JSON.stringify(DEAD))
  assert.strictEqual(LF.clearStuckRecover(f, DEAD.nonce, deadAlive).ok, true) // A
  const C = { pid: process.pid, start: null, nonce: 'live-recoverer' }; fs.writeFileSync(f + '.recover', JSON.stringify(C)) // 새 회수자 C(살아있음)
  assert.strictEqual(LF.clearStuckRecover(f, DEAD.nonce, deadAlive).reason, 'recover-not-as-confirmed') // B: 예전에 확인한 내용으로는 못 지움
  assert.strictEqual(LF.readHolder(f + '.recover').nonce, 'live-recoverer')
})
test('해제는 내 잠금만: 내가 놓친 뒤 남이 잡은 잠금은 지우지 않는다', () => {
  const d = tmp(); const f = path.join(d, 'x.lock'); const rel = LF.acquire(f); fs.writeFileSync(f, JSON.stringify({ pid: process.pid, start: null, nonce: 'someone-else' }))
  rel(); assert.strictEqual(LF.readHolder(f).nonce, 'someone-else')
})
test('실제 경합(연기 시험 — 경합 창이 좁아 결함 검출을 보장하지 않음, 결정적 검사는 위 시험): 12개 프로세스 동시 회수 → 동시 보유 최대 1', async () => {
  for (let round = 0; round < 3; round++) {
    const d = tmp(); const f = path.join(d, 'x.lock'); const log = path.join(d, 'log'); fs.writeFileSync(f, JSON.stringify(DEAD)); fs.writeFileSync(log, '')
    const child = `const LF = require(${JSON.stringify(path.join(__dirname, 'lockfile.cjs'))}); const fs = require('fs')
      const go = Date.now() + 300; while (Date.now() < go) {}
      const rel = LF.acquire(${JSON.stringify(f)}); if (rel) { fs.appendFileSync(${JSON.stringify(log)}, 'in ' + process.pid + '\\n'); const t = Date.now() + 150; while (Date.now() < t) {} fs.appendFileSync(${JSON.stringify(log)}, 'out ' + process.pid + '\\n'); rel() }`
    await Promise.all([...Array(12)].map(() => new Promise((res) => spawn(process.execPath, ['-e', child]).on('close', res))))
    let cur = 0; let max = 0; let got = 0
    for (const l of fs.readFileSync(log, 'utf8').split('\n').filter(Boolean)) { if (l.startsWith('in ')) { cur++; got++ } else cur--; max = Math.max(max, cur) }
    assert.ok(max <= 1, `round ${round}: 동시 보유 ${max}`); assert.ok(got >= 1, `round ${round}: 아무도 회수 못함`)
  }
})
