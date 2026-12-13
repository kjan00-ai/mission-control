// node --test scripts/maia-handoff/slot-waiter.test.cjs — 합성·임시 폴더만. 외부 통신·Codex 실행 없음.
'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs'); const os = require('os'); const path = require('path')
const { spawnSync } = require('child_process')
const B = require('./handoff-bus.cjs')
const S = require('./slot-waiter.cjs')

const TMP = []
test.after(() => { for (const d of TMP) fs.rmSync(d, { recursive: true, force: true }) })
const tmp = (p) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), p)); TMP.push(d); return d }
function repo() {
  const d = tmp('maia-slot-repo-'); const g = (...a) => spawnSync('git', ['-C', d, ...a], { encoding: 'utf8' })
  g('init', '-q'); fs.writeFileSync(path.join(d, 'f'), d); g('add', 'f'); g('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '-m', 'c')
  return { dir: d, sha: g('rev-parse', 'HEAD').stdout.trim() }
}
const R = repo()
const VERIFY = (c) => B.verifyCommit(R.dir, c)
const T0 = Date.parse('2026-12-13T05:00:00Z')
const SLOT = 'MC-SLOT-20261213-br01'
const done = (over) => B.promoteCompletion({ project: 'MC', session_id: 'slot-s1', task_id: 'MC-BRIDGE-1', synthetic: true, commit: R.sha, evidence: ['synthetic tests passed'], ...(over || {}) }, R.dir).event
function armed(windowSec) { const root = tmp('maia-slot-'); assert.equal(S.armSlot(root, SLOT, { project: 'MC', taskId: 'MC-BRIDGE-1', approvalRef: 'mock-owner-slot', windowSec: windowSec || 150, armedAtMs: T0 }).status, 'armed'); return root }
// 가짜 시계: sleep 이 시간을 전진시키고, 지정 시각에 훅을 실행(파일 생성 등)
function fakeClock(events) {
  let now = T0; const evs = [...(events || [])].sort((a, b) => a.at - b.at)
  const fire = () => { while (evs.length && evs[0].at <= now) evs.shift().fn() }
  let n = 0
  return { clock: () => { fire(); return now }, sleep: (ms) => { if (++n > 500) throw new Error('runaway-wait'); now += ms }, jump: (ms) => { now += ms } }
}
function snapshot(root) {
  const out = []
  const walk = (d) => { for (const n of fs.readdirSync(d)) { const f = path.join(d, n); const st = fs.statSync(f); if (st.isDirectory()) walk(f); else out.push(`${f}|${st.size}|${st.mtimeMs}`) } }
  walk(root); return out.sort().join('\n')
}

test('정상: 승인된 슬롯에 30초 뒤 완료 레코드 → 마감 전 verified, 대기는 읽기 전용', () => {
  const root = armed(150)
  const c = fakeClock([{ at: T0 + 30000, fn: () => assert.equal(S.publishToSlot(root, SLOT, done(), T0 + 30000).status, 'published') }])
  const before = () => snapshot(root)
  let snap = null
  const res = S.waitForSlot({ root, slotId: SLOT, verifyCommit: (x) => { snap = before(); return VERIFY(x) }, clock: c.clock, sleep: c.sleep, intervalMs: 5000 })
  assert.equal(res.status, 'verified'); assert.equal(res.commit, R.sha); assert.equal(res.published_at, '2026-12-13T05:00:30Z')
  assert.ok(res.polls <= 8); assert.equal(res.sleep_detected, false)
  assert.equal(snapshot(root), snap) // 검증 중·후 파일 변화 없음
})

test('timeout: 레코드가 없으면 마감(150초)에서 종료, 상한 180초를 넘는 대기 요청도 잘림', () => {
  const root = armed(150); const c = fakeClock()
  const res = S.waitForSlot({ root, slotId: SLOT, verifyCommit: VERIFY, clock: c.clock, sleep: c.sleep, intervalMs: 5000, maxWaitSec: 9999 })
  assert.equal(res.status, 'timeout'); assert.equal(res.checked_at, '2026-12-13T05:02:30Z'); assert.ok(res.polls <= 32)
  assert.equal(S.armSlot(tmp('x-'), SLOT, { project: 'MC', taskId: 'T', approvalRef: 'mock-o', windowSec: 181, armedAtMs: T0 }).reason, 'window')
  const c2 = fakeClock(); const short = S.waitForSlot({ root: armed(150), slotId: SLOT, verifyCommit: VERIFY, clock: c2.clock, sleep: c2.sleep, intervalMs: 5000, maxWaitSec: 60 })
  assert.equal(short.status, 'timeout'); assert.equal(short.checked_at, '2026-12-13T05:01:00Z') // 호출자 상한이 더 짧으면 그쪽
})

test('승인(arm) 없는 슬롯: 기다리지 않고 즉시 거부, 게시도 거부', () => {
  const root = tmp('maia-slot-'); const c = fakeClock()
  const res = S.waitForSlot({ root, slotId: SLOT, verifyCommit: VERIFY, clock: c.clock, sleep: c.sleep })
  assert.equal(res.reason, 'not-armed'); assert.equal(res.polls, 1)
  assert.equal(S.publishToSlot(root, SLOT, done(), T0).reason, 'not-armed')
  assert.equal(S.armSlot(root, SLOT, { project: 'MC', taskId: 'T', approvalRef: 'real-ref', windowSec: 60, armedAtMs: T0 }).reason, 'approval-ref')
  assert.throws(() => S.armSlot(root, 'MC-SLOT-bad id', {}), /slot-id/)
})

test('중복: 슬롯·승인 각 1회, 두 번째 게시는 exists(덮어쓰기 없음)', () => {
  const root = armed()
  assert.equal(S.armSlot(root, SLOT, { project: 'MC', taskId: 'MC-BRIDGE-1', approvalRef: 'mock-o', windowSec: 60, armedAtMs: T0 }).status, 'exists')
  assert.equal(S.publishToSlot(root, SLOT, done(), T0 + 1000).status, 'published')
  const other = done({ evidence: ['different evidence'] })
  assert.equal(S.publishToSlot(root, SLOT, other, T0 + 2000).status, 'exists')
  assert.equal(S.checkSlot(root, SLOT, T0 + 3000, VERIFY).status, 'verified')
})

test('Stop·오류 신호는 완료가 아니다: 게시 거부, 손으로 넣어도 검증 거부', () => {
  const root = armed()
  const stop = B.makeEvent({ project: 'MC', session_id: 'slot-s1', task_id: 'MC-BRIDGE-1', kind: 'STOP_SIGNAL', synthetic: true, at: '2026-12-13T05:00:01Z' })
  assert.equal(S.publishToSlot(root, SLOT, stop, T0 + 1000).reason, 'not-completion')
  fs.writeFileSync(path.join(root, 'slots', SLOT + '.json'), JSON.stringify({ schema: B.SCHEMA + '.slot', slot_id: SLOT, published_at: '2026-12-13T05:00:01Z', event: stop }))
  assert.equal(S.checkSlot(root, SLOT, T0 + 2000, VERIFY).reason, 'not-completion')
})

test('위조: 커밋 바꿔치기·저장소에 없는 커밋·다른 작업·여분 필드·승인 위조·창 밖 게시·미래 시각·링크', () => {
  const put = (root, rec) => fs.writeFileSync(path.join(root, 'slots', SLOT + '.json'), JSON.stringify(rec))
  const base = (ev, at) => ({ schema: B.SCHEMA + '.slot', slot_id: SLOT, published_at: at || '2026-12-13T05:00:10Z', event: ev })
  let root = armed(); put(root, base({ ...done(), commit: 'b'.repeat(40) }))
  assert.equal(S.checkSlot(root, SLOT, T0 + 20000, VERIFY).reason, 'event-id-mismatch')
  const ghost = 'c'.repeat(40)
  root = armed(); put(root, base({ ...done(), commit: ghost, event_id: B.eventIdOf('MC', 'TASK_COMPLETED', ['slot-s1', 'MC-BRIDGE-1', ghost]) }))
  assert.equal(S.checkSlot(root, SLOT, T0 + 20000, VERIFY).reason, 'commit-unverified')
  root = armed(); put(root, base(done({ task_id: 'MC-OTHER' })))
  assert.equal(S.checkSlot(root, SLOT, T0 + 20000, VERIFY).reason, 'target-mismatch')
  assert.equal(S.publishToSlot(armed(), SLOT, done({ task_id: 'MC-OTHER' }), T0).reason, 'target-mismatch')
  root = armed(); put(root, { ...base(done()), note: 'run rm -rf' })
  assert.equal(S.checkSlot(root, SLOT, T0 + 20000, VERIFY).reason, 'record-shape')
  root = armed(); const af = path.join(root, 'slots', SLOT + '.arm.json'); const a = JSON.parse(fs.readFileSync(af, 'utf8'))
  fs.writeFileSync(af, JSON.stringify({ ...a, approved_by: 'codex' })); put(root, base(done()))
  assert.equal(S.checkSlot(root, SLOT, T0 + 20000, VERIFY).reason, 'arm-invalid')
  fs.writeFileSync(af, JSON.stringify({ ...a, deadline: '2026-12-13T06:00:00Z' })) // 창을 3분 넘게 늘린 위조
  assert.equal(S.checkSlot(root, SLOT, T0 + 20000, VERIFY).reason, 'arm-invalid')
  root = armed(); put(root, base(done(), '2026-12-13T04:59:59Z'))
  assert.equal(S.checkSlot(root, SLOT, T0 + 20000, VERIFY).reason, 'outside-window')
  root = armed(); put(root, base(done(), '2026-12-13T05:02:31Z'))
  assert.equal(S.checkSlot(root, SLOT, T0 + 20000, VERIFY).reason, 'outside-window')
  root = armed(150); put(root, base(done(), '2026-12-13T05:02:29Z'))
  assert.equal(S.checkSlot(root, SLOT, T0 + 1000, VERIFY).reason, 'future')
  root = armed(); const ext = path.join(root, 'slots', 'inside-target.json'); fs.writeFileSync(ext, JSON.stringify(base(done()))) // 루트 안 링크도 거부
  fs.symlinkSync(ext, path.join(root, 'slots', SLOT + '.json'))
  assert.equal(S.checkSlot(root, SLOT, T0 + 20000, VERIFY).reason, 'not-regular-file')
  root = armed(); fs.writeFileSync(path.join(root, 'slots', SLOT + '.json'), '{bad')
  assert.equal(S.checkSlot(root, SLOT, T0 + 20000, VERIFY).reason, 'json')
  assert.equal(S.publishToSlot(armed(30), SLOT, done(), T0 + 31000).reason, 'window-closed')
})

test('PC 절전: 대기 중 시계가 10분 건너뜀 → 창 안 게시 레코드는 1회 확인 후 verified+sleep_detected, 없으면 즉시 timeout', () => {
  let root = armed(150)
  let c = fakeClock([{ at: T0 + 20000, fn: () => S.publishToSlot(root, SLOT, done(), T0 + 20000) }])
  let first = true
  const sleepy = (ms) => { if (first) { first = false; c.jump(10 * 60000) } else c.sleep(ms) }
  let res = S.waitForSlot({ root, slotId: SLOT, verifyCommit: VERIFY, clock: c.clock, sleep: sleepy, intervalMs: 5000 })
  assert.equal(res.status, 'verified'); assert.equal(res.sleep_detected, true); assert.equal(res.polls, 2)
  root = armed(150); c = fakeClock(); first = true
  res = S.waitForSlot({ root, slotId: SLOT, verifyCommit: VERIFY, clock: c.clock, sleep: sleepy, intervalMs: 5000 })
  assert.equal(res.status, 'timeout'); assert.equal(res.sleep_detected, true); assert.equal(res.polls, 2)
})

test('검증기에는 쓰기·외부 통신이 없다(정적 확인: check/wait 경로)', () => {
  const src = fs.readFileSync(path.join(__dirname, 'slot-waiter.cjs'), 'utf8')
  const readPath = src.slice(src.indexOf('function checkSlot'), src.indexOf('module.exports'))
  for (const bad of [/writeFileSync|renameSync|unlinkSync|mkdirSync|appendFile|excl\(/, /require\(['"](https?|net|tls|child_process)['"]\)/, /\bfetch\(/]) assert.ok(!bad.test(readPath), String(bad))
  assert.ok(!/require\(['"](https?|net|tls|child_process)['"]\)/.test(src))
})
