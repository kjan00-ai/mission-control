// node --test scripts/maia-handoff/slot-cli-aiv.test.cjs — AIV 경로 회귀. 합성 저장소·임시 폴더만 쓰고,
// 실제 AIV worktree 는 Windows git.exe 로 "읽기만" 한다(없으면 그 시험만 건너뜀). 실제 슬롯·발행 없음.
'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs'); const os = require('os'); const path = require('path')
const { spawnSync } = require('child_process')
const B = require('./handoff-bus.cjs')
const S = require('./slot-waiter.cjs')
const C = require('./slot-cli.cjs')

const TMP = []
test.after(() => { for (const d of TMP) fs.rmSync(d, { recursive: true, force: true }) })
const tmp = (p) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), p)); TMP.push(d); return d }
const GIT = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim()
function repo() {
  const d = tmp('maia-aiv-repo-'); const g = (...a) => spawnSync('git', ['-C', d, ...a], { encoding: 'utf8' })
  g('init', '-q'); fs.writeFileSync(path.join(d, 'f'), d); g('add', 'f'); g('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '-m', 'c')
  return { dir: d, sha: () => g('rev-parse', 'HEAD').stdout.trim(), commit: () => { fs.appendFileSync(path.join(d, 'f'), 'x'); g('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-qam', 'n') } }
}
const R = repo()
// 시험 전용 표: AIV 와 같은 규칙(고정 저장소·고정 git·바인딩 필수)이지만 합성 저장소를 가리킨다. CLI 진입점은 이 주입을 받지 않는다.
const TABLE = Object.freeze({ MC: C.PROJECTS.MC, AIV: Object.freeze({ ...C.PROJECTS.AIV, repo: R.dir, git: GIT }) })
const AON = { MAIA_AIV_SLOT_ENABLE: '1', PATH: process.env.PATH }
const MON = { MAIA_MC_SLOT_ENABLE: '1', PATH: process.env.PATH }
const SLOT = 'AIV-SLOT-20261213-av01'
const SID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
const T0 = Date.parse('2026-12-13T05:00:00Z')
const run = (args, env, now) => C.run(args, env || AON, now == null ? T0 : now, process.execPath, TABLE)
const arm = (root, extra, now) => run(['arm', '--project', 'AIV', '--root', root, '--slot', SLOT, '--task', 'AIV-PKG-1', '--window-sec', '120', '--approval-ref', 'mock-owner-av', ...(extra || ['--session', SID, '--head', R.sha()])], AON, now)
const pub = (root, extra, now) => run(['publish', '--project', 'AIV', '--root', root, '--slot', SLOT, '--session', SID, '--evidence', 'aiv tests 3 of 3', ...(extra || [])], AON, now == null ? T0 + 10000 : now)
const files = (root) => { try { return fs.readdirSync(path.join(root, 'slots')).sort() } catch (e) { return [] } }
const VERIFY = (c) => B.verifyCommit(R.dir, c, GIT)
const wait = (root, repoArg, now) => S.waitForSlot({ root, slotId: SLOT, repo: repoArg, verifyCommit: VERIFY, clock: () => now || T0 + 20000, sleep: () => { throw new Error('runaway') }, maxWaitSec: 1 })

test('기본 꺼짐은 프로젝트별: MC 스위치로 AIV 가 켜지지 않고 AIV 스위치로 MC 가 켜지지 않는다', () => {
  const aroot = tmp('maia-aiv-'); const mroot = tmp('maia-mc-')
  assert.equal(run(['arm', '--project', 'AIV', '--root', aroot, '--slot', SLOT, '--task', 'T', '--window-sec', '60', '--approval-ref', 'mock-o', '--session', SID, '--head', R.sha()], MON).status, 'disabled')
  assert.equal(run(['arm', '--root', mroot, '--slot', 'MC-SLOT-20261213-mc01', '--task', 'T', '--window-sec', '60', '--approval-ref', 'mock-o'], AON).status, 'disabled')
  assert.equal(run(['close', '--project', 'AIV', '--root', aroot, '--slot', SLOT, '--reason', 'x'], {}).status, 'disabled')
  assert.deepEqual([files(aroot), files(mroot)], [[], []])
})

test('교차 프로젝트 분리: 루트 이름·슬롯 접두·프로젝트가 서로 맞아야 한다, 허용 목록 밖은 거부', () => {
  const aroot = tmp('maia-aiv-'); const mroot = tmp('maia-mc-')
  assert.equal(arm(mroot).reason, 'root-project-mismatch') // AIV 를 MC 루트에
  assert.equal(run(['arm', '--root', aroot, '--slot', 'MC-SLOT-20261213-mc01', '--task', 'T', '--window-sec', '60', '--approval-ref', 'mock-o'], MON).reason, 'root-project-mismatch') // MC 를 AIV 루트에
  assert.equal(run(['arm', '--project', 'AIV', '--root', aroot, '--slot', 'MC-SLOT-20261213-mc01', '--task', 'T', '--window-sec', '60', '--approval-ref', 'mock-o', '--session', SID, '--head', R.sha()]).reason, 'slot-project-mismatch')
  for (const p of ['BC', 'SF', 'MD', 'aiv', '__proto__', 'constructor']) assert.equal(run(['status', '--project', p, '--root', aroot, '--slot', SLOT]).reason, 'project-not-allowed')
  assert.equal(arm(aroot).status, 'armed')
  assert.equal(run(['publish', '--root', aroot, '--slot', SLOT, '--session', SID, '--evidence', 'x'], MON).reason, 'root-project-mismatch') // MC 로 AIV 슬롯 발행 시도
  const mcEv = B.promoteCompletion({ project: 'MC', session_id: SID, task_id: 'AIV-PKG-1', synthetic: false, commit: R.sha(), evidence: ['x'], at: '2026-12-13T05:00:05Z' }, R.dir, GIT).event
  assert.equal(S.publishToSlot(aroot, SLOT, mcEv, T0 + 5000).reason, 'target-mismatch') // MC 이벤트를 AIV 슬롯에
})

test('AIV 바인딩 필수·승인 HEAD=현재 HEAD·저장소 오버라이드 금지', () => {
  const root = tmp('maia-aiv-')
  assert.equal(arm(root, []).reason, 'binding-required')
  assert.equal(arm(root, ['--session', SID]).reason, 'head-not-current')
  assert.equal(arm(root, ['--session', SID, '--head', 'a'.repeat(40)]).reason, 'head-not-current')
  assert.equal(arm(root, ['--session', SID, '--head', R.sha(), '--repo', '/home/bestconsulting/mc-maia-handoff']).reason, 'repo-override-not-allowed')
  assert.equal(arm(root, ['--session', 'bad id!', '--head', R.sha()]).reason, 'binding')
  assert.deepEqual(files(root), [])
  const ok = arm(root)
  assert.equal(ok.status, 'armed'); assert.equal(ok.route, 'AIV_DESKTOP'); assert.equal(ok.session_id, SID); assert.equal(ok.commit, R.sha())
  const a = JSON.parse(fs.readFileSync(S.slotPaths(root, SLOT).arm, 'utf8'))
  assert.deepEqual([a.project, a.route, a.repo], ['AIV', 'AIV_DESKTOP', R.dir])
  assert.equal(pub(root, ['--repo', '/tmp']).reason, 'repo-override-not-allowed')
})

test('AIV 발행·대기: 승인 세션·HEAD 정확히 일치할 때만, 대기는 같은 저장소일 때만 verified(라우트 포함)', () => {
  const root = tmp('maia-aiv-'); arm(root)
  assert.equal(run(['publish', '--project', 'AIV', '--root', root, '--slot', SLOT, '--session', 'ffffffff-0000-4000-8000-000000000000', '--evidence', 'x'], AON, T0 + 5000).reason, 'session-mismatch')
  assert.equal(pub(root, ['--commit', 'b'.repeat(40)]).reason, 'head-mismatch')
  const r = pub(root)
  assert.equal(r.status, 'published'); assert.equal(r.route, 'AIV_DESKTOP')
  assert.equal(r.event_id, B.eventIdOf('AIV', 'TASK_COMPLETED', [SID, 'AIV-PKG-1', R.sha()]))
  const v = wait(root, R.dir)
  assert.equal(v.status, 'verified'); assert.deepEqual([v.project, v.route, v.session_id, v.commit], ['AIV', 'AIV_DESKTOP', SID, R.sha()])
  assert.equal(wait(root, '/home/bestconsulting/mc-maia-handoff').reason, 'repo-mismatch') // 교차 저장소
  assert.equal(wait(root, undefined).reason, 'repo-mismatch')
  assert.equal(pub(root, [], T0 + 11000).status, 'exists') // 중복
})

test('승인 뒤 HEAD 가 움직이면 발행 거부(다른 커밋을 완료로 보내지 않음), preflight 도 head-moved', () => {
  const r2 = repo(); const T2 = Object.freeze({ MC: C.PROJECTS.MC, AIV: Object.freeze({ ...C.PROJECTS.AIV, repo: r2.dir, git: GIT }) })
  const root = tmp('maia-aiv-')
  assert.equal(C.run(['arm', '--project', 'AIV', '--root', root, '--slot', SLOT, '--task', 'AIV-PKG-1', '--window-sec', '120', '--approval-ref', 'mock-o', '--session', SID, '--head', r2.sha()], AON, T0, process.execPath, T2).status, 'armed')
  r2.commit()
  assert.equal(C.run(['publish', '--project', 'AIV', '--root', root, '--slot', SLOT, '--session', SID, '--evidence', 'x'], AON, T0 + 5000, process.execPath, T2).reason, 'head-mismatch')
  assert.equal(C.run(['publish', '--project', 'AIV', '--root', root, '--slot', SLOT, '--session', SID, '--evidence', 'x', '--commit', r2.sha()], AON, T0 + 5000, process.execPath, T2).reason, 'head-mismatch')
  assert.match(C.run(['preflight', '--project', 'AIV', '--root', root, '--slot', SLOT], AON, T0 + 5000, process.execPath, T2).reason, /head-moved/)
  assert.deepEqual(files(root), [SLOT + '.arm.json'])
})

test('old record·손상·만료: 손으로 넣은 과거 이벤트·다른 세션·깨진 JSON 은 거부, 마감 뒤 발행 없음', () => {
  const put = (root, ev, at) => fs.writeFileSync(S.slotPaths(root, SLOT).rec, JSON.stringify({ schema: B.SCHEMA + '.slot', slot_id: SLOT, published_at: at || '2026-12-13T05:00:10Z', event: ev }))
  const ev = (over) => B.promoteCompletion({ project: 'AIV', session_id: SID, task_id: 'AIV-PKG-1', synthetic: false, commit: R.sha(), evidence: ['x'], at: '2026-12-13T05:00:05Z', ...(over || {}) }, R.dir, GIT).event
  let root = tmp('maia-aiv-'); arm(root); put(root, ev({ at: '2026-12-13T04:59:00Z' })) // arm 이전에 만들어진 완료(이전 작업 기록 재사용)
  assert.equal(wait(root, R.dir).reason, 'stale-event')
  root = tmp('maia-aiv-'); arm(root); put(root, ev({ at: '2026-12-13T05:00:11Z' })) // 게시 시각보다 나중에 만들어졌다고 주장
  assert.equal(wait(root, R.dir).reason, 'stale-event')
  root = tmp('maia-aiv-'); arm(root); put(root, ev({ session_id: 'other-session' }))
  assert.equal(wait(root, R.dir).reason, 'session-mismatch')
  root = tmp('maia-aiv-'); arm(root); fs.writeFileSync(S.slotPaths(root, SLOT).rec, '{"schema":')
  const j = S.waitForSlot({ root, slotId: SLOT, repo: R.dir, verifyCommit: VERIFY, clock: () => T0 + 20000, sleep: () => {}, maxWaitSec: 1 })
  assert.equal(j.status, 'rejected'); assert.equal(j.reason, 'json')
  root = tmp('maia-aiv-'); arm(root)
  assert.equal(pub(root, [], T0 + 121000).reason, 'window-closed')
  assert.equal(S.publishToSlot(root, SLOT, ev({ at: '2026-12-13T04:00:00Z' }), T0 + 5000).reason, 'stale-event') // 라이브러리 게시도 같은 규칙
})

test('preflight(AIV, 읽기 전용): 고정 git·저장소로 대기 명령, Windows 게시자용 좁은 명령, git 없으면 명확히 실패', () => {
  const root = tmp('maia-aiv-'); arm(root)
  const before = files(root).join()
  const pf = run(['preflight', '--project', 'AIV', '--root', root, '--slot', SLOT, '--max-sec', '110'], {})
  assert.equal(pf.status, 'ok', pf.reason); assert.equal(pf.route, 'AIV_DESKTOP')
  assert.deepEqual(pf.wait_argv.slice(2), ['wait', '--root', root, '--slot', SLOT, '--repo', R.dir, '--git', GIT, '--max-sec', '110'])
  const w = pf.publish_argv_windows
  assert.deepEqual(w.slice(0, 2), ['wsl.exe', '-d']); assert.equal(w[w.indexOf('--') + 1], '/usr/bin/env'); assert.equal(w[w.indexOf('--') + 2], 'MAIA_AIV_SLOT_ENABLE=1')
  assert.ok(!w.includes('--repo')) // 저장소 지정 인자 없음
  assert.deepEqual([w[w.indexOf('--project') + 1], w[w.indexOf('--session') + 1], w[w.indexOf('--commit') + 1], w[w.indexOf('--slot') + 1]], ['AIV', SID, R.sha(), SLOT])
  assert.equal(files(root).join(), before)
  const noGit = Object.freeze({ MC: C.PROJECTS.MC, AIV: Object.freeze({ ...TABLE.AIV, git: '/nonexistent/git.exe' }) })
  assert.match(C.run(['preflight', '--project', 'AIV', '--root', root, '--slot', SLOT], {}, T0, process.execPath, noGit).reason, /git-not-found/)
  assert.equal(C.run(['publish', '--project', 'AIV', '--root', root, '--slot', SLOT, '--session', SID, '--evidence', 'x'], AON, T0 + 1000, process.execPath, noGit).reason, 'git-not-found')
  // 실제 대기 CLI(별도 프로세스, PATH 없음)로 끝까지: 실시간 슬롯
  const live = tmp('maia-aiv-'); assert.equal(arm(live, undefined, Date.now()).status, 'armed')
  assert.equal(pub(live, [], Date.now()).status, 'published')
  const lp = run(['preflight', '--project', 'AIV', '--root', live, '--slot', SLOT, '--max-sec', '5'], {}, Date.now())
  const out = spawnSync(lp.wait_argv[0], lp.wait_argv.slice(1), { encoding: 'utf8', env: { PATH: '' } })
  assert.equal(out.status, 0, out.stdout); assert.equal(JSON.parse(out.stdout).route, 'AIV_DESKTOP')
  const cross = lp.wait_argv.map((x) => (x === R.dir ? '/home/bestconsulting/mc-maia-handoff' : x))
  assert.equal(JSON.parse(spawnSync(cross[0], cross.slice(1), { encoding: 'utf8' }).stdout).reason, 'repo-mismatch')
})

test('CLI 진입점은 시험용 표를 받지 않는다: 실제 AIV 표는 고정 저장소, --repo 로 다른 저장소 불가', () => {
  const root = tmp('maia-aiv-')
  const p = spawnSync(process.execPath, [path.join(__dirname, 'slot-cli.cjs'), 'preflight', '--project', 'AIV', '--root', root, '--slot', SLOT, '--repo', R.dir], { encoding: 'utf8' })
  assert.equal(p.status, 4); assert.match(JSON.parse(p.stdout).reason, /repo-override-not-allowed/)
  assert.equal(C.PROJECTS.AIV.repo, 'D:/Projects/Ai-Insight/AIV-SYSTEM-total-return')
  assert.equal(C.PROJECTS.AIV.git, '/mnt/c/Program Files/Git/cmd/git.exe')
  assert.ok(Object.isFrozen(C.PROJECTS) && Object.isFrozen(C.PROJECTS.AIV))
})

const WIN_GIT = C.PROJECTS.AIV.git
test('실제 AIV worktree 읽기 전용 확인: Windows git 은 읽고 MC 커밋은 거부, Linux git 은 이 worktree 를 못 읽는다', { skip: !fs.existsSync(WIN_GIT) && 'Windows git 없음' }, () => {
  const g = (...a) => spawnSync(WIN_GIT, ['-C', C.PROJECTS.AIV.repo, ...a], { encoding: 'utf8' })
  const head = g('rev-parse', 'HEAD').stdout.trim()
  assert.match(head, /^[0-9a-f]{40}$/)
  assert.equal(B.verifyCommit(C.PROJECTS.AIV.repo, head, WIN_GIT), true)
  assert.equal(B.verifyCommit(C.PROJECTS.AIV.repo, 'a6c574293e26d261fefb326ea74f531de17731ef', WIN_GIT), true) // 워렌이 읽은 커밋
  assert.equal(B.verifyCommit(C.PROJECTS.AIV.repo, '220b81149bd6ca29170d1ab6a5d1175bf816c5c4', WIN_GIT), false) // MC 커밋은 AIV 에 없다
  assert.equal(B.verifyCommit('/mnt/d/Projects/Ai-Insight/AIV-SYSTEM-total-return', head, GIT), false) // Linux git + gitfile(D:/…) 실패
  const root = tmp('maia-aiv-')
  const pf = C.run(['preflight', '--project', 'AIV', '--root', root, '--slot', SLOT], {}, Date.now(), process.execPath) // 실제 표, 무장 전
  assert.equal(pf.reason, 'not-armed'); assert.equal(pf.head, head); assert.deepEqual(files(root), [])
})

test('변이 보강: 이전 HEAD 커밋 레코드·손으로 고친 arm·바인딩 없는 AIV arm·MC 엄격 교차 저장소', () => {
  // 저장소에 실재하지만 승인 HEAD 가 아닌 이전 커밋으로 만든 완료 레코드 → head-mismatch
  const r2 = repo(); const old = r2.sha(); r2.commit()
  const T2 = Object.freeze({ MC: C.PROJECTS.MC, AIV: Object.freeze({ ...C.PROJECTS.AIV, repo: r2.dir, git: GIT }) })
  let root = tmp('maia-aiv-')
  assert.equal(C.run(['arm', '--project', 'AIV', '--root', root, '--slot', SLOT, '--task', 'AIV-PKG-1', '--window-sec', '120', '--approval-ref', 'mock-o', '--session', SID, '--head', r2.sha()], AON, T0, process.execPath, T2).status, 'armed')
  const oldEv = B.promoteCompletion({ project: 'AIV', session_id: SID, task_id: 'AIV-PKG-1', synthetic: false, commit: old, evidence: ['x'], at: '2026-12-13T05:00:05Z' }, r2.dir, GIT).event
  fs.writeFileSync(S.slotPaths(root, SLOT).rec, JSON.stringify({ schema: B.SCHEMA + '.slot', slot_id: SLOT, published_at: '2026-12-13T05:00:10Z', event: oldEv }))
  assert.equal(S.checkSlot(root, SLOT, T0 + 20000, (c) => B.verifyCommit(r2.dir, c, GIT), { repo: r2.dir }).reason, 'head-mismatch')
  // arm 파일의 project 를 손으로 바꿈(AIV 슬롯에 MC) → 대기자 거부
  root = tmp('maia-aiv-'); arm(root); assert.equal(pub(root).status, 'published'); const af = S.slotPaths(root, SLOT).arm
  fs.writeFileSync(af, JSON.stringify({ ...JSON.parse(fs.readFileSync(af, 'utf8')), project: 'MC', route: 'MC_DESKTOP' }))
  assert.equal(S.checkSlot(root, SLOT, T0 + 20000, VERIFY, { repo: R.dir }).reason, 'slot-project-mismatch')
  // 읽기 명령도 슬롯 접두와 프로젝트가 맞아야 한다
  assert.equal(run(['status', '--project', 'AIV', '--root', root, '--slot', 'MC-SLOT-20261213-mc01']).reason, 'slot-project-mismatch')
  // 라이브러리로 바인딩 없이 만든 AIV arm → CLI 는 발행하지 않는다(AIV 는 바인딩 필수)
  root = tmp('maia-aiv-')
  assert.equal(S.armSlot(root, SLOT, { project: 'AIV', taskId: 'AIV-PKG-1', approvalRef: 'mock-o', windowSec: 60, armedAtMs: T0 }).status, 'armed')
  assert.equal(pub(root, [], T0 + 1000).reason, 'binding-required')
  // MC 엄격 arm: 같은 HEAD 를 가진 다른 저장소(클론)로 발행 → repo-mismatch
  const clone = tmp('maia-mc-clone-'); spawnSync('git', ['clone', '-q', R.dir, clone])
  const mroot = tmp('maia-mc-'); const MS = 'MC-SLOT-20261213-mc02'
  assert.equal(run(['arm', '--root', mroot, '--slot', MS, '--task', 'MC-PKG-2', '--window-sec', '60', '--approval-ref', 'mock-o', '--repo', R.dir, '--session', SID, '--head', R.sha()], MON).status, 'armed')
  assert.equal(run(['publish', '--root', mroot, '--slot', MS, '--repo', clone, '--session', SID, '--evidence', 'x'], MON, T0 + 1000).reason, 'repo-mismatch')
  assert.equal(run(['publish', '--root', mroot, '--slot', MS, '--repo', R.dir, '--session', SID, '--evidence', 'x'], MON, T0 + 1000).status, 'published')
})
