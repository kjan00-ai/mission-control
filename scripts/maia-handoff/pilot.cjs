#!/usr/bin/env node
// 합성 AIV·MD 2종 로컬 시범: Stop 신호(별도 프로세스 = 훅 모사) → 근거 있는 완료 → 워렌 수신 → 독립 검증 → 승인 → 다음 착수.
// 기동은 MOCK 이다(실제 워렌/데스크톱 기동 경로 없음 — REAL_LAUNCH 는 항상 launched:false 를 낸다).
// 모든 데이터는 임시 루트(test 영역)에만 쓴다. 외부 발신·토큰·네트워크 없음.
'use strict'
const fs = require('fs'); const os = require('os'); const path = require('path')
const { spawnSync } = require('child_process')
const B = require('./handoff-bus.cjs')
const CLI = path.join(__dirname, 'handoff-bus.cjs')

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'maia-pilot-'))
const REPOS = []
const ms = () => Number(process.hrtime.bigint() / 1000000n)
function repo(tag) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), `maia-pilot-${tag}-`))
  const g = (...a) => spawnSync('git', ['-C', d, ...a], { encoding: 'utf8' })
  g('init', '-q'); fs.writeFileSync(path.join(d, 'f.txt'), d); g('add', 'f.txt')
  g('-c', 'user.name=pilot', '-c', 'user.email=pilot@example.invalid', 'commit', '-q', '-m', 'synthetic')
  REPOS.push(d)
  return { dir: d, sha: g('rev-parse', 'HEAD').stdout.trim() }
}
const MOCK_LAUNCH = (route, rec) => ({ launched: true, mode: 'MOCK' }) // 실기동 아님
const REAL_LAUNCH = () => ({ launched: false, reason: 'NO_SUPPORTED_LAUNCH_PATH' })

function scenario(project, launcher) {
  const r = repo(project.toLowerCase()); const sess = `pilot-${project.toLowerCase()}`; const t1 = `${project}-P1`; const t2 = `${project}-P2`
  const tl = {}
  const t0 = ms()
  // 1) Stop 훅 모사: 별도 프로세스가 stdin 으로 훅 입력을 받아 STOP_SIGNAL 기록 (2회 = 중복 발화)
  const hook = () => JSON.parse(spawnSync(process.execPath, [CLI, 'hook', '--root', root, '--area', 'test', '--project', project, '--task', t1, '--turn', 'u1'],
    { input: JSON.stringify({ hook_event_name: 'Stop', session_id: sess, stop_hook_active: false }), encoding: 'utf8' }).stdout)
  const h1 = hook(); const h2 = hook(); tl.stop_ms = ms() - t0
  // 2) 증거가 있는 완료(작업 세션이 커밋+시험 결과로 명시 기록) + 다음 작업 제안
  const done = B.promoteCompletion({ project, session_id: sess, task_id: t1, synthetic: true, commit: r.sha, evidence: ['synthetic tests 3 passed'] }, r.dir)
  B.writeEvent(root, 'test', done.event)
  B.writeEvent(root, 'test', B.makeEvent({ project, session_id: sess, task_id: t1, kind: 'NEXT_TASK', next_task_id: t2, after_event_id: done.event.event_id, synthetic: true }))
  tl.completed_ms = ms() - t0
  // 3) 워렌 1주기 — 승인 전: 보류여야 함
  const c1 = B.warrenCycle({ root, area: 'test', project, consumer: 'warren', repoDir: r.dir, launcher, deliveryRef: 'mock-pilot' })
  tl.first_cycle_ms = ms() - t0
  // 4) 대표 승인(모의 채널) → 워렌 2주기: 독립 검증 → 인계 → (모의)기동
  B.recordApproval(root, 'test', project, 'task', t2, 'approved', 'mock-owner-pilot')
  const tA = ms()
  const c2 = B.warrenCycle({ root, area: 'test', project, consumer: 'warren', repoDir: r.dir, launcher, deliveryRef: 'mock-pilot' })
  tl.approval_to_dispatch_ms = ms() - tA
  tl.total_ms = ms() - t0
  return {
    project, route: B.ROUTES[project], stop_writes: [h1.status, h2.status],
    before_approval: { dispatched: c1.dispatched.length, held: c1.held.map(h => h.reason), launches: c1.launches.length },
    after_approval: { verified_in_cycle: c2.verified.length, dispatched: c2.dispatched.map(d => d.route), launches: c2.launches, acked: c2.acked.length },
    timings_ms: tl,
  }
}

const out = {
  root_kind: 'tmp (test area only)',
  mock: [scenario('AIV', MOCK_LAUNCH), scenario('MD', MOCK_LAUNCH)],
  real_launch_probe: scenario('MC', REAL_LAUNCH).after_approval,
  cross_check: { aiv_unread_after: B.read(root, 'test', 'AIV', 'warren').unread.length, md_unread_after: B.read(root, 'test', 'MD', 'warren').unread.length },
}
console.log(JSON.stringify(out, null, 1))
if (!process.argv.includes('--keep')) for (const d of [root, ...REPOS]) fs.rmSync(d, { recursive: true, force: true })
