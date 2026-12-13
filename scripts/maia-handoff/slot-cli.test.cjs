// node --test scripts/maia-handoff/slot-cli.test.cjs — 합성·임시 폴더만. 외부 통신·Codex·실제 슬롯(/tmp/maia-mc-*) 사용 없음.
'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs'); const os = require('os'); const path = require('path')
const { spawnSync, spawn } = require('child_process')
const B = require('./handoff-bus.cjs')
const S = require('./slot-waiter.cjs')
const C = require('./slot-cli.cjs')

const TMP = []
test.after(() => { for (const d of TMP) fs.rmSync(d, { recursive: true, force: true }) })
const tmp = (p) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), p)); TMP.push(d); return d }
function repo() {
  const d = tmp('maia-cli-repo-'); const g = (...a) => spawnSync('git', ['-C', d, ...a], { encoding: 'utf8' })
  g('init', '-q'); fs.writeFileSync(path.join(d, 'f'), d); g('add', 'f'); g('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '-m', 'c')
  return { dir: d, sha: g('rev-parse', 'HEAD').stdout.trim() }
}
const R = repo()
const ON = { [C.ENABLE_ENV]: '1', PATH: process.env.PATH }
const T0 = Date.parse('2026-12-13T05:00:00Z')
const SLOT = 'MC-SLOT-20261213-cl01'
const SID = '11111111-2222-4333-8444-555555555555'
const CLI = path.join(__dirname, 'slot-cli.cjs')
const WAITER = path.join(__dirname, 'slot-waiter.cjs')
const arm = (root, slot, env, now, extra) => C.run(['arm', '--root', root, '--slot', slot || SLOT, '--task', 'MC-PKG-1', '--window-sec', '150', '--approval-ref', 'mock-owner-cl', ...(extra || [])], env || ON, now || T0, process.execPath)
const pub = (root, now, extra) => C.run(['publish', '--root', root, '--slot', SLOT, '--repo', R.dir, '--session', SID, '--evidence', 'synthetic tests 1 of 1', ...(extra || [])], ON, now || T0 + 10000, process.execPath)
const files = (root) => { try { return fs.readdirSync(path.join(root, 'slots')).sort() } catch (e) { return [] } }

test('기본 꺼짐: 환경변수 없으면 arm·publish·close 모두 disabled, 파일 0개', () => {
  const root = tmp('maia-mc-')
  for (const env of [{}, { [C.ENABLE_ENV]: 'true' }, { [C.ENABLE_ENV]: '0' }]) assert.equal(arm(root, SLOT, env).status, 'disabled')
  assert.equal(C.run(['publish', '--root', root, '--slot', SLOT], {}, T0, process.execPath).status, 'disabled')
  assert.equal(C.run(['close', '--root', root, '--slot', SLOT, '--reason', 'x'], {}, T0, process.execPath).status, 'disabled')
  assert.deepEqual(files(root), [])
  const p = spawnSync(process.execPath, [CLI, 'arm', '--root', root, '--slot', SLOT], { encoding: 'utf8', env: { PATH: '' } })
  assert.equal(p.status, 2); assert.equal(JSON.parse(p.stdout).status, 'disabled')
})

test('MC 전용·한 슬롯만: 다른 프로젝트 거부, 열린 슬롯 있으면 두 번째 arm 거부, 닫힘·게시·만료 뒤엔 허용', () => {
  const root = tmp('maia-mc-')
  assert.equal(arm(root, SLOT, ON, T0, ['--project', 'BC']).reason, 'project-not-allowed')
  assert.equal(S.armSlot(root, SLOT, { project: 'BC', taskId: 'T', approvalRef: 'mock-o', windowSec: 60, armedAtMs: T0 }).reason, 'target') // 라이브러리도 허용 목록만
  assert.equal(S.armSlot(root, SLOT, { project: 'AIV', taskId: 'T', approvalRef: 'mock-o', windowSec: 60, armedAtMs: T0 }).reason, 'slot-project-mismatch')
  assert.equal(arm(root).status, 'armed')
  const r2 = arm(root, 'MC-SLOT-20261213-cl02', ON, T0 + 1000)
  assert.equal(r2.reason, 'another-slot-open'); assert.deepEqual(r2.open, [SLOT])
  assert.equal(arm(root).status, 'exists') // 같은 슬롯 재무장 없음
  assert.equal(C.run(['close', '--root', root, '--slot', SLOT, '--reason', 'owner-cancel'], ON, T0 + 2000, process.execPath).status, 'closed')
  assert.equal(arm(root, 'MC-SLOT-20261213-cl02', ON, T0 + 3000).status, 'armed')
  assert.equal(arm(root, 'MC-SLOT-20261213-cl03', ON, T0 + 3000 + 151000).status, 'armed') // cl02 만료 뒤
  assert.equal(arm('relative/root').reason, 'root-not-absolute')
  assert.equal(arm(root, 'MC-SLOT-bad').reason, 'slot-id')
})

test('publish: 실제 HEAD·검증된 완료만, --commit 불일치·증거 없음·무장 안 됨 거부, 두 번째는 exists', () => {
  const root = tmp('maia-mc-')
  assert.equal(pub(root).reason, 'not-armed')
  arm(root)
  assert.equal(pub(root, T0 + 1000, ['--commit', 'a'.repeat(40)]).reason, 'head-mismatch')
  assert.equal(C.run(['publish', '--root', root, '--slot', SLOT, '--repo', R.dir, '--session', SID], ON, T0 + 1000, process.execPath).reason, 'evidence-count')
  assert.equal(C.run(['publish', '--root', root, '--slot', SLOT, '--repo', R.dir, '--session', 'bad id!', '--evidence', 'x'], ON, T0 + 1000, process.execPath).status, 'rejected')
  const ok = pub(root, T0 + 10000, ['--commit', R.sha])
  assert.equal(ok.status, 'published'); assert.equal(ok.commit, R.sha)
  assert.equal(ok.event_id, B.eventIdOf('MC', 'TASK_COMPLETED', [SID, 'MC-PKG-1', R.sha]))
  assert.equal(pub(root, T0 + 11000).status, 'exists')
  assert.equal(S.checkSlot(root, SLOT, T0 + 12000, (c) => B.verifyCommit(R.dir, c)).status, 'verified')
  assert.equal(C.run(['close', '--root', root, '--slot', SLOT, '--reason', 'late'], ON, T0 + 13000, process.execPath).reason, 'already-published') // 완료 사실은 지우지 않음
  assert.equal(pub(tmp('maia-mc-'), T0).reason, 'not-armed')
  const late = tmp('maia-mc-'); arm(late); assert.equal(pub(late, T0 + 151000).reason, 'window-closed') // 만료 뒤 발행 없음
})

test('명시 종료: 닫힌 슬롯은 게시 거부, 대기자는 마감까지 기다리지 않고 즉시 closed', () => {
  const root = tmp('maia-mc-'); arm(root)
  assert.equal(C.run(['close', '--root', root, '--slot', SLOT, '--reason', 'Bad Reason'], ON, T0, process.execPath).reason, 'close-reason')
  assert.equal(C.run(['close', '--root', root, '--slot', SLOT, '--reason', 'owner-cancel'], ON, T0 + 1000, process.execPath).status, 'closed')
  assert.equal(C.run(['close', '--root', root, '--slot', SLOT, '--reason', 'owner-cancel'], ON, T0 + 2000, process.execPath).status, 'exists')
  assert.equal(pub(root).reason, 'closed')
  let n = 0
  const res = S.waitForSlot({ root, slotId: SLOT, verifyCommit: () => true, clock: () => T0 + 5000, sleep: () => { if (++n > 3) throw new Error('runaway') } })
  assert.equal(res.status, 'rejected'); assert.equal(res.reason, 'closed'); assert.equal(res.polls, 1)
  assert.ok(files(root).includes(SLOT + '.arm.json')) // 닫기는 아무것도 지우지 않는다
})

test('원자적 게시: 최종 이름은 완전한 내용으로만 나타나고 임시 파일이 남지 않는다', () => {
  const root = tmp('maia-mc-'); arm(root)
  const recPath = S.slotPaths(root, SLOT).rec
  const orig = fs.fsyncSync; let sawDuringWrite = null
  fs.fsyncSync = function (fd) { sawDuringWrite = fs.existsSync(recPath); return orig.apply(this, arguments) }
  try { assert.equal(pub(root).status, 'published') } finally { fs.fsyncSync = orig }
  assert.equal(sawDuringWrite, false) // 내용을 쓰는 동안 최종 이름은 아직 없다
  assert.deepEqual(files(root).filter((f) => f.endsWith('.tmp')), [])
  JSON.parse(fs.readFileSync(recPath, 'utf8'))
})

test('부분 JSON 수신: 대기 중 한 번 잘린 레코드를 읽어도 거부하지 않고 다음 확인에서 verified, 계속 깨져 있으면 거부', () => {
  const root = tmp('maia-mc-'); arm(root)
  const ev = B.promoteCompletion({ project: 'MC', session_id: SID, task_id: 'MC-PKG-1', synthetic: false, commit: R.sha, evidence: ['x'] }, R.dir).event
  const full = JSON.stringify({ schema: B.SCHEMA + '.slot', slot_id: SLOT, published_at: '2026-12-13T05:00:10Z', event: ev })
  const rec = S.slotPaths(root, SLOT).rec
  let now = T0 + 10000; let n = 0
  fs.writeFileSync(rec, full.slice(0, 40)) // 비원자적 쓰기와 겹친 순간을 흉내
  const res = S.waitForSlot({ root, slotId: SLOT, verifyCommit: (c) => B.verifyCommit(R.dir, c), clock: () => now, intervalMs: 1000,
    sleep: (ms) => { if (++n > 50) throw new Error('runaway'); now += ms; if (n === 1) fs.writeFileSync(rec, full) } })
  assert.equal(res.status, 'verified'); assert.equal(res.polls, 2)
  const bad = tmp('maia-mc-'); arm(bad); fs.writeFileSync(S.slotPaths(bad, SLOT).rec, '{bad')
  let now2 = T0 + 10000; let m = 0
  const res2 = S.waitForSlot({ root: bad, slotId: SLOT, verifyCommit: () => true, clock: () => now2, intervalMs: 1000, sleep: (ms) => { if (++m > 50) throw new Error('runaway'); now2 += ms } })
  assert.equal(res2.status, 'rejected'); assert.equal(res2.reason, 'json'); assert.equal(res2.polls, 2)
})

test('중복 발행 경합: 별도 프로세스 6개가 동시에 publish → 정확히 1개만 published, 나머지 exists', async () => {
  const root = tmp('maia-mc-'); arm(root, SLOT, ON, Date.now())
  const one = () => new Promise((resolve) => {
    const ch = spawn(process.execPath, [CLI, 'publish', '--root', root, '--slot', SLOT, '--repo', R.dir, '--session', SID, '--evidence', 'race'], { env: { ...process.env, ...ON } })
    let out = ''; ch.stdout.on('data', (d) => { out += d }); ch.on('close', (code) => resolve({ code, res: JSON.parse(out) }))
  })
  const rs = await Promise.all(Array.from({ length: 6 }, one))
  assert.equal(rs.filter((r) => r.res.status === 'published').length, 1)
  assert.equal(rs.filter((r) => r.res.status === 'exists').length, 5)
  assert.equal(rs.find((r) => r.res.status === 'published').code, 0)
  assert.deepEqual(files(root).filter((f) => f.endsWith('.tmp')), [])
})

test('preflight(읽기 전용): 절대 Node 경로·버전·대기 명령 생성, 파일 변화 없음, 상대·없는 node 거부', () => {
  const root = tmp('maia-mc-'); arm(root)
  const before = files(root).join()
  const r = C.run(['preflight', '--root', root, '--slot', SLOT, '--repo', R.dir], { PATH: process.env.PATH }, T0, process.execPath) // 꺼져 있어도 읽기는 가능
  assert.equal(r.status, 'ok', r.reason); assert.ok(path.isAbsolute(r.node_path)); assert.equal(r.version_ok, true); assert.ok(path.isAbsolute(r.git_path))
  assert.deepEqual(r.wait_argv, [process.execPath, WAITER, 'wait', '--root', root, '--slot', SLOT, '--repo', R.dir, '--git', r.git_path, '--max-sec', '150'])
  assert.match(C.run(['preflight', '--root', root, '--slot', SLOT, '--repo', R.dir], { PATH: '' }, T0, process.execPath).reason, /git-not-found/)
  assert.equal(files(root).join(), before)
  assert.match(C.run(['preflight', '--root', root, '--slot', SLOT, '--repo', R.dir], {}, T0, 'node').reason, /node-not-absolute/)
  assert.match(C.run(['preflight', '--root', root, '--slot', SLOT, '--repo', R.dir], {}, T0, '/nonexistent/node').reason, /node-not-executable/)
  assert.match(C.run(['preflight', '--root', root, '--slot', SLOT, '--repo', R.dir, '--max-sec', '181'], {}, T0, process.execPath).reason, /max-sec/)
  assert.match(C.run(['preflight', '--root', tmp('maia-mc-'), '--slot', SLOT, '--repo', R.dir], {}, T0, process.execPath).reason, /not-armed/)
  // 생성된 대기 명령을 PATH 없이 그대로 실행 → 절대 경로만으로 동작(q8n4 PATH 실패 재발 방지)
  const live = tmp('maia-mc-'); arm(live, SLOT, ON, Date.now())
  assert.equal(C.run(['publish', '--root', live, '--slot', SLOT, '--repo', R.dir, '--session', SID, '--evidence', 'x'], ON, Date.now(), process.execPath).status, 'published')
  const pf = C.run(['preflight', '--root', live, '--slot', SLOT, '--repo', R.dir, '--max-sec', '5'], { PATH: process.env.PATH }, Date.now(), process.execPath)
  const w = spawnSync(pf.wait_argv[0], pf.wait_argv.slice(1), { encoding: 'utf8', env: { PATH: '' } })
  assert.equal(w.status, 0, w.stdout + w.stderr); assert.equal(JSON.parse(w.stdout).status, 'verified')
  const noGit = pf.wait_argv.filter((x, i, arr) => x !== '--git' && arr[i - 1] !== '--git') // --git 빼면 PATH 없는 곳에서 실패(이번에 찾은 결함의 회귀)
  assert.equal(JSON.parse(spawnSync(noGit[0], noGit.slice(1), { encoding: 'utf8', env: { PATH: '' } }).stdout).reason, 'commit-unverified')
  assert.equal(JSON.parse(spawnSync(pf.wait_argv[0], pf.wait_argv.slice(1).map((x) => (x === pf.git_path ? 'git' : x)), { encoding: 'utf8' }).stdout).reason, 'error-git-not-absolute')
})

test('status(읽기 전용)·사용법: 상태 표시, 알 수 없는 명령·중복 인자·값 없는 인자 거부', () => {
  const root = tmp('maia-mc-'); arm(root)
  const st = C.run(['status', '--root', root, '--slot', SLOT], {}, T0, process.execPath)
  assert.deepEqual({ a: st.armed, p: st.published, c: st.closed, o: st.open_slots }, { a: true, p: false, c: false, o: [SLOT] })
  assert.equal(C.run(['rm', '--root', root, '--slot', SLOT], ON, T0, process.execPath).status, 'usage')
  assert.equal(C.run(['arm', '--root', root, '--root', '/x'], ON, T0, process.execPath).reason, 'dup-root')
  assert.equal(C.run(['arm', '--root'], ON, T0, process.execPath).reason, 'arg-root')
})

test('정적: 대기·검증 경로에 쓰기 API 없음(원자적 게시 도입 뒤에도), CLI 에 외부 통신 없음', () => {
  const src = fs.readFileSync(WAITER, 'utf8')
  const readPath = src.slice(src.indexOf('function checkSlot'), src.indexOf('module.exports'))
  assert.ok(!/writeFileSync|writeSync|openSync|linkSync|renameSync|unlinkSync|mkdirSync|appendFile|excl\(/.test(readPath))
  const cli = fs.readFileSync(CLI, 'utf8')
  assert.ok(!/require\(['"](https?|net|tls|dgram)['"]\)|\bfetch\(/.test(cli))
  assert.deepEqual([...cli.matchAll(/spawnSync\(([^)]*)\)/g)].map((m) => m[1].replace(/\s+/g, ' ')), ["git, ['-C', repo, 'rev-parse', '--verify', 'HEAD^{commit}'], { encoding: 'utf8' }"]) // 프로세스 실행은 git rev-parse 하나(argv, 셸 없음)
  assert.ok(!/shell:\s*true|execSync|execFile|[^.]\bexec\(/.test(cli)) // regex.exec 는 허용, child_process.exec 는 금지
})
