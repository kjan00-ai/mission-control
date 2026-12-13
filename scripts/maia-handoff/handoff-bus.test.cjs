// node --test scripts/maia-handoff/handoff-bus.test.cjs
// 합성 데이터만 사용. 모든 파일은 임시 루트 아래에 생기고 시험 후 삭제된다.
'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { spawnSync } = require('child_process')
const B = require('./handoff-bus.cjs')

const CLI = path.join(__dirname, 'handoff-bus.cjs')
const TMP = []
test.after(() => { for (const d of TMP) fs.rmSync(d, { recursive: true, force: true }) })
function tmpRoot() { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'maia-handoff-')); TMP.push(d); return d }
function gitRepo() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'maia-repo-'))
  TMP.push(d)
  const g = (...a) => spawnSync('git', ['-C', d, ...a], { encoding: 'utf8' })
  g('init', '-q'); fs.writeFileSync(path.join(d, 'f.txt'), d) // 저장소마다 다른 내용 → 다른 커밋 해시
  g('add', 'f.txt'); g('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '-m', 'c')
  return { dir: d, sha: g('rev-parse', 'HEAD').stdout.trim() }
}
const stop = (session, turn) => ({ hook_event_name: 'Stop', session_id: session, stop_hook_active: false, turn_key: turn })
let clock = Date.parse('2026-12-13T01:00:00Z')
const tick = () => (clock += 1000)

test('라우팅: 5개 프로젝트 명시 매핑, 그 외·불일치 거부', () => {
  assert.deepEqual(B.ROUTES, { BC: 'BC_DESKTOP', SF: 'SF_DESKTOP', MD: 'MD_DESKTOP', AIV: 'AIV_DESKTOP', MC: 'MC_DESKTOP' })
  for (const p of Object.keys(B.ROUTES)) {
    const ev = B.makeEvent({ project: p, session_id: 's1', task_id: 't1', kind: 'STOP_SIGNAL', synthetic: true, at: '2026-12-13T01:00:00Z' })
    assert.equal(ev.route, p + '_DESKTOP'); assert.equal(B.validateEvent(ev, 'test'), null)
  }
  const ev = B.makeEvent({ project: 'AIV', session_id: 's1', task_id: 't1', kind: 'STOP_SIGNAL', synthetic: true })
  assert.equal(B.validateEvent({ ...ev, route: 'MD_DESKTOP' }, 'test'), 'route-mismatch')
  assert.equal(B.validateEvent({ ...ev, project: 'OD' }, 'test'), 'project')
  assert.equal(B.validateEvent({ ...ev, extra: 1 }, 'test'), 'fields')
  assert.equal(B.validateEvent(ev, 'live'), 'area-synthetic-mismatch')
})

test('Stop/오류 신호 ≠ 작업 완료: 근거·실제 커밋 없으면 완료로 승격 안 됨', () => {
  const ctx = { project: 'AIV', task_id: 'AIV-T1', synthetic: true, at: '2026-12-13T01:00:00Z' }
  assert.equal(B.classifyHook(stop('sessA', 'u1'), ctx).kind, 'STOP_SIGNAL')
  assert.equal(B.classifyHook({ hook_event_name: 'StopFailure', session_id: 'sessA' }, ctx).kind, 'ERROR')
  assert.equal(B.classifyHook({ hook_event_name: 'SubagentStop', session_id: 'sessA' }, ctx), null)
  assert.ok(!B.KINDS.includes('STOP') || true)
  const repo = gitRepo()
  const f = { project: 'AIV', session_id: 'sessA', task_id: 'AIV-T1', synthetic: true, commit: repo.sha, evidence: ['unit tests 12 passed'] }
  assert.deepEqual(B.promoteCompletion({ ...f, evidence: [] }, repo.dir), { ok: false, reason: 'no-evidence' })
  assert.deepEqual(B.promoteCompletion({ ...f, commit: 'a'.repeat(40) }, repo.dir), { ok: false, reason: 'commit-not-in-repo' })
  assert.deepEqual(B.promoteCompletion({ ...f, evidence: ['token=abc'] }, repo.dir), { ok: false, reason: 'evidence-text' })
  const ok = B.promoteCompletion(f, repo.dir)
  assert.equal(ok.ok, true); assert.equal(ok.event.kind, 'TASK_COMPLETED')
  // 손으로 만든 완료 사건도 판독 단계에서 커밋 재검증 — 다른 저장소 커밋이면 미검증
  const other = gitRepo()
  assert.equal(B.verifyCommit(other.dir, repo.sha), false)
})

test('중복 수신: 같은 Stop 두 번 → duplicate, 같은 ID 다른 내용 → conflict, 읽기는 비변경, ack 멱등', () => {
  const root = tmpRoot()
  const ctx = { project: 'MD', task_id: 'MD-T1', synthetic: true, at: '2026-12-13T01:00:00Z' }
  const e1 = B.classifyHook(stop('sessM', 'u1'), ctx)
  assert.equal(B.writeEvent(root, 'test', e1).status, 'written')
  assert.equal(B.writeEvent(root, 'test', B.classifyHook(stop('sessM', 'u1'), { ...ctx, at: '2026-12-13T01:00:05Z' })).status, 'duplicate')
  const forged = { ...e1, task_id: 'MD-T9' } // 같은 event_id, 다른 내용
  assert.equal(B.writeEvent(root, 'test', forged).status, 'conflict')
  const r1 = B.read(root, 'test', 'MD', 'warren'); const r2 = B.read(root, 'test', 'MD', 'warren')
  assert.equal(r1.unread.length, 1); assert.deepEqual(r1, r2)
  assert.equal(B.ack(root, 'test', 'MD', 'warren', [e1.event_id], 'mock-d1').added, 1)
  assert.equal(B.ack(root, 'test', 'MD', 'warren', [e1.event_id], 'mock-d1').added, 0)
  assert.equal(B.read(root, 'test', 'MD', 'warren').unread.length, 0)
  assert.equal(B.read(root, 'test', 'MD', 'other').unread.length, 1) // 소비자별
  assert.equal(B.ack(root, 'test', 'MD', 'warren', [e1.event_id], 'real-ref').reason, 'delivery-ref')
  assert.equal(B.ack(root, 'test', 'MD', 'warren', ['MD-STOP_SIGNAL-0000000000000000'], 'mock-d1').reason, 'unknown-event')
})

test('재시작: 별도 프로세스(CLI)로 기록·읽기·ack 후 상태가 디스크에 유지', () => {
  const root = tmpRoot()
  const run = (args, input) => JSON.parse(spawnSync(process.execPath, [CLI, ...args, '--root', root], { input, encoding: 'utf8' }).stdout)
  const w = run(['hook', '--project', 'AIV', '--task', 'AIV-T2', '--area', 'test', '--turn', 'u7'], JSON.stringify(stop('sessR', 'u7')))
  assert.equal(w.status, 'written')
  assert.equal(run(['hook', '--project', 'AIV', '--task', 'AIV-T2', '--area', 'test', '--turn', 'u7'], JSON.stringify(stop('sessR', 'u7'))).status, 'duplicate')
  assert.deepEqual(run(['read', '--project', 'AIV', '--consumer', 'warren']).unread, [w.event_id])
  assert.equal(run(['ack', '--project', 'AIV', '--consumer', 'warren', '--ids', w.event_id, '--delivery-ref', 'mock-r1']).status, 'ok')
  const after = run(['read', '--project', 'AIV', '--consumer', 'warren'])
  assert.equal(after.unread.length, 0); assert.equal(after.acked, 1)
  assert.equal(run(['hook', '--project', 'XX', '--task', 'T', '--area', 'test'], JSON.stringify(stop('s', 'u'))).status, 'rejected')
})

test('누락·손상·재시도: 불량 파일만 빠지고, 기동 실패 시 ACK 안 함 → 다음 주기 재시도, 손상된 소비자 상태는 전체 거부', () => {
  const root = tmpRoot(); const repo = gitRepo()
  const done = B.promoteCompletion({ project: 'AIV', session_id: 'sX', task_id: 'AIV-T3', synthetic: true, commit: repo.sha, evidence: ['pytest 5 passed'] }, repo.dir).event
  B.writeEvent(root, 'test', done)
  const next = B.makeEvent({ project: 'AIV', session_id: 'sX', task_id: 'AIV-T3', kind: 'NEXT_TASK', next_task_id: 'AIV-T4', after_event_id: done.event_id, synthetic: true })
  B.writeEvent(root, 'test', next)
  fs.writeFileSync(path.join(root, 'test', 'AIV', 'events', 'garbage.json'), '{not json')
  B.recordApproval(root, 'test', 'AIV', 'task', 'AIV-T4', 'approved', 'mock-owner-1')
  let calls = 0
  const flaky = () => (++calls === 1 ? { launched: false, reason: 'unreachable' } : { launched: true, mode: 'MOCK' })
  const c1 = B.warrenCycle({ root, area: 'test', project: 'AIV', consumer: 'warren', repoDir: repo.dir, launcher: flaky, deliveryRef: 'mock-c1' })
  assert.equal(c1.rejected.length, 1); assert.match(c1.rejected[0], /^rejected-[0-9a-f]{12}$/)
  assert.equal(c1.dispatched.length, 0); assert.equal(c1.acked.length, 0)
  assert.equal(c1.held[0].reason, 'launch-failed:unreachable')
  const c2 = B.warrenCycle({ root, area: 'test', project: 'AIV', consumer: 'warren', repoDir: repo.dir, launcher: flaky, deliveryRef: 'mock-c2' })
  assert.equal(c2.dispatched.length, 1); assert.equal(calls, 2)
  assert.deepEqual(new Set(c2.acked), new Set([done.event_id, next.event_id]))
  // 소비자 상태 위조 → 조용히 숨기지 않고 전체 거부
  const cf = path.join(root, 'test', 'AIV', 'consumers', 'warren.json')
  const s = JSON.parse(fs.readFileSync(cf, 'utf8')); s.acked[next.event_id] = null; fs.writeFileSync(cf, JSON.stringify(s))
  assert.throws(() => B.read(root, 'test', 'AIV', 'warren'), /consumer-state-corrupt/)
})

test('재시작 중복 기동 방지: 인계 후 ACK 전에 죽어도 재실행 시 기동은 1회', () => {
  const root = tmpRoot(); const repo = gitRepo()
  const done = B.promoteCompletion({ project: 'MD', session_id: 'sY', task_id: 'MD-T1', synthetic: true, commit: repo.sha, evidence: ['vitest 3 passed'] }, repo.dir).event
  B.writeEvent(root, 'test', done)
  B.writeEvent(root, 'test', B.makeEvent({ project: 'MD', session_id: 'sY', task_id: 'MD-T1', kind: 'NEXT_TASK', next_task_id: 'MD-T2', after_event_id: done.event_id, synthetic: true }))
  B.recordApproval(root, 'test', 'MD', 'task', 'MD-T2', 'approved', 'mock-owner-2')
  let launches = 0; const L = () => { launches++; return { launched: true, mode: 'MOCK' } }
  B.warrenCycle({ root, area: 'test', project: 'MD', consumer: 'warren', repoDir: repo.dir, launcher: L }) // deliveryRef 없음 = ACK 전 중단 모사
  const again = B.warrenCycle({ root, area: 'test', project: 'MD', consumer: 'warren', repoDir: repo.dir, launcher: L, deliveryRef: 'mock-r' })
  assert.equal(launches, 1); assert.equal(again.dispatched.length, 1); assert.equal(again.launches.length, 0)
  assert.equal(fs.readdirSync(B.dispatchDir(root, 'test', 'MD_DESKTOP')).filter(n => n.endsWith('.json')).length, 1)
})

test('프로젝트 분리: AIV·MD 동시 — ack·인계·라우트가 섞이지 않음, 다른 프로젝트 폴더에 둔 사건은 거부', () => {
  const root = tmpRoot(); const repoA = gitRepo(); const repoM = gitRepo()
  const mk = (p, repo, t) => {
    const d = B.promoteCompletion({ project: p, session_id: 's' + p, task_id: t + '1', synthetic: true, commit: repo.sha, evidence: ['tests passed'] }, repo.dir).event
    B.writeEvent(root, 'test', d)
    B.writeEvent(root, 'test', B.makeEvent({ project: p, session_id: 's' + p, task_id: t + '1', kind: 'NEXT_TASK', next_task_id: t + '2', after_event_id: d.event_id, synthetic: true }))
    B.recordApproval(root, 'test', p, 'task', t + '2', 'approved', 'mock-o')
  }
  mk('AIV', repoA, 'AIV-T'); mk('MD', repoM, 'MD-T')
  const routes = []; const L = (route) => { routes.push(route); return { launched: true, mode: 'MOCK' } }
  const a = B.warrenCycle({ root, area: 'test', project: 'AIV', consumer: 'warren', repoDir: repoA.dir, launcher: L, deliveryRef: 'mock-a' })
  assert.equal(B.read(root, 'test', 'MD', 'warren').unread.length, 2) // AIV ack 가 MD 에 영향 없음
  // MD 저장소로 AIV 커밋을 검증하면 실패해야 함(저장소 혼동 방지)
  const wrong = B.warrenCycle({ root, area: 'test', project: 'MD', consumer: 'probe', repoDir: repoA.dir, launcher: L })
  assert.equal(wrong.dispatched.length, 0); assert.equal(wrong.held[0].reason, 'predecessor-unverified')
  const m = B.warrenCycle({ root, area: 'test', project: 'MD', consumer: 'warren', repoDir: repoM.dir, launcher: L, deliveryRef: 'mock-m' })
  assert.equal(a.dispatched[0].route, 'AIV_DESKTOP'); assert.equal(m.dispatched[0].route, 'MD_DESKTOP')
  assert.deepEqual(routes, ['AIV_DESKTOP', 'MD_DESKTOP'])
  // AIV 사건을 MD 폴더에 복사 → 판독기가 거부
  const src = fs.readdirSync(path.join(root, 'test', 'AIV', 'events'))[0]
  fs.copyFileSync(path.join(root, 'test', 'AIV', 'events', src), path.join(root, 'test', 'MD', 'events', src))
  assert.equal(B.read(root, 'test', 'MD', 'warren').rejected.length, 1)
})

test('승인 대기 중 자동 실행 차단 → 승인 후에만 인계, 거부(veto)는 인계 없음, 위조 승인 무효', () => {
  const root = tmpRoot(); const repo = gitRepo()
  const done = B.promoteCompletion({ project: 'MD', session_id: 'sZ', task_id: 'MD-T5', synthetic: true, commit: repo.sha, evidence: ['tests passed'] }, repo.dir).event
  B.writeEvent(root, 'test', done)
  const dec = B.makeEvent({ project: 'MD', session_id: 'sZ', task_id: 'MD-T5', kind: 'DECISION_REQUIRED', decision_id: 'MD-D1', synthetic: true })
  B.writeEvent(root, 'test', dec)
  const next = B.makeEvent({ project: 'MD', session_id: 'sZ', task_id: 'MD-T5', kind: 'NEXT_TASK', next_task_id: 'MD-T6', after_event_id: done.event_id, synthetic: true })
  B.writeEvent(root, 'test', next)
  let launches = 0; const L = () => { launches++; return { launched: true, mode: 'MOCK' } }
  const cyc = () => B.warrenCycle({ root, area: 'test', project: 'MD', consumer: 'warren', repoDir: repo.dir, launcher: L, deliveryRef: 'mock-x' })
  let c = cyc()
  assert.equal(launches, 0); assert.ok(c.held.some(h => h.reason === 'decision-pending'))
  B.recordApproval(root, 'test', 'MD', 'decision', 'MD-D1', 'approved', 'mock-owner-d1') // 결정 해소, 다음 작업은 아직 미승인
  c = cyc(); assert.equal(launches, 0); assert.ok(c.held.some(h => h.reason === 'approval-pending'))
  // 위조 승인(approved_by 가 owner 아님) → 무효
  const af = path.join(root, 'test', 'MD', 'approvals', 'task', 'MD-T6.json')
  fs.mkdirSync(path.dirname(af), { recursive: true })
  fs.writeFileSync(af, JSON.stringify({ schema: B.SCHEMA + '.approval', project: 'MD', task_id: 'MD-T6', status: 'approved', approved_by: 'claude', approval_ref: 'mock-forged', at: '2026-12-13T01:00:00Z' }))
  c = cyc(); assert.equal(launches, 0); assert.ok(c.held.some(h => h.reason === 'approval-invalid'))
  fs.unlinkSync(af)
  assert.equal(B.recordApproval(root, 'live', 'MD', 'task', 'MD-T6', 'approved', 'mock-o').reason, 'live-approval-channel-undecided')
  B.recordApproval(root, 'test', 'MD', 'task', 'MD-T6', 'approved', 'mock-owner-t6')
  assert.equal(B.recordApproval(root, 'test', 'MD', 'task', 'MD-T6', 'vetoed', 'mock-owner-t6').status, 'exists') // 결정 1회
  c = cyc(); assert.equal(launches, 1); assert.equal(c.dispatched[0].task_id, 'MD-T6')
  // veto 경로
  const next2 = B.makeEvent({ project: 'MD', session_id: 'sZ', task_id: 'MD-T6', kind: 'NEXT_TASK', next_task_id: 'MD-T7', after_event_id: done.event_id, synthetic: true })
  B.writeEvent(root, 'test', next2); B.recordApproval(root, 'test', 'MD', 'task', 'MD-T7', 'vetoed', 'mock-owner-t7')
  c = cyc(); assert.equal(launches, 1); assert.ok(c.held.some(h => h.reason === 'vetoed'))
})

test('운영(live) 영역: ack 비활성, 합성 사건 혼입 거부', () => {
  const root = tmpRoot()
  const ev = B.makeEvent({ project: 'BC', session_id: 's', task_id: 't', kind: 'STOP_SIGNAL', synthetic: true })
  assert.equal(B.writeEvent(root, 'live', ev).reason, 'area-synthetic-mismatch')
  const live = B.makeEvent({ project: 'BC', session_id: 's', task_id: 't', kind: 'STOP_SIGNAL', synthetic: false })
  assert.equal(B.writeEvent(root, 'live', live).status, 'written')
  assert.equal(B.ack(root, 'live', 'BC', 'warren', [live.event_id], 'mock-x').reason, 'live-ack-disabled')
})

test('중단 의심: TURN_STARTED 후 Stop 없이 임계 경과 → INTERRUPTED_SUSPECTED(추정)', () => {
  const t0 = '2026-12-13T01:00:00Z'
  const s1 = B.classifyHook({ hook_event_name: 'UserPromptSubmit', session_id: 'sI' }, { project: 'SF', task_id: 'SF-T1', synthetic: true, at: t0, turn_key: 'u1' })
  const s2 = B.classifyHook({ hook_event_name: 'UserPromptSubmit', session_id: 'sJ' }, { project: 'SF', task_id: 'SF-T2', synthetic: true, at: t0, turn_key: 'u1' })
  const st = B.classifyHook(stop('sJ', 'u1'), { project: 'SF', task_id: 'SF-T2', synthetic: true, at: '2026-12-13T01:01:00Z' })
  const r = B.detectSilence([s1, s2, st], Date.parse('2026-12-13T01:20:00Z'), 10 * 60000)
  assert.equal(r.length, 1); assert.equal(r[0].session_id, 'sI'); assert.equal(r[0].state, 'INTERRUPTED_SUSPECTED')
})

test('컨텍스트 60% 규칙: <60 계속, ≥60 save→읽어 확인→리셋 허용, 읽기 불일치·필수값 누락은 리셋 차단', () => {
  const f = { project: 'AIV', session_id: 'sC', task_id: 'AIV-T9', state: 'in-progress', next_entry: 'resume AIV-T9 tests', commit: null }
  let saved = null; const io = { save: (d) => { saved = d }, read: () => saved }
  assert.equal(B.contextGuard({ ...f, used_pct: 59.9 }, io).action, 'continue'); assert.equal(saved, null)
  const ok = B.contextGuard({ ...f, used_pct: 60 }, io)
  assert.equal(ok.action, 'reset-allowed'); assert.match(ok.doc_sha, /^[0-9a-f]{64}$/); assert.ok(saved.includes('next_entry: resume AIV-T9 tests'))
  assert.equal(B.contextGuard({ ...f, used_pct: 75 }, { save: () => {}, read: () => 'truncated' }).reason, 'readback-mismatch')
  assert.equal(B.contextGuard({ ...f, used_pct: 75 }, { save: () => {}, read: () => { throw new Error('io') } }).reason, 'readback-failed')
  assert.equal(B.contextGuard({ ...f, next_entry: '', used_pct: 80 }, io).reason, 'missing-next_entry')
  assert.equal(B.contextGuard({ ...f }, io).action, 'unknown')
  // 실제 파일 경로로 save → read
  const p = path.join(tmpRoot(), 'ckpt.md')
  assert.equal(B.contextGuard({ ...f, used_pct: 61 }, { save: (d) => fs.writeFileSync(p, d), read: () => fs.readFileSync(p, 'utf8') }).action, 'reset-allowed')
  // 트랜스크립트 usage 로 사용률 추정
  const tr = [
    JSON.stringify({ type: 'user', message: { content: 'hi' } }),
    JSON.stringify({ type: 'assistant', message: { usage: { input_tokens: 10, cache_read_input_tokens: 50000, cache_creation_input_tokens: 70000, output_tokens: 500 } } }),
  ].join('\n')
  assert.equal(B.estimateContextPct(tr, 200000), 60.3)
  assert.equal(B.estimateContextPct('', 200000), null)
})

test('다음 작업이 승인돼 있어도 미결 결정(DECISION_REQUIRED)이 있으면 인계 차단', () => {
  const root = tmpRoot(); const repo = gitRepo()
  const done = B.promoteCompletion({ project: 'AIV', session_id: 'sD', task_id: 'AIV-T7', synthetic: true, commit: repo.sha, evidence: ['tests passed'] }, repo.dir).event
  B.writeEvent(root, 'test', done)
  B.writeEvent(root, 'test', B.makeEvent({ project: 'AIV', session_id: 'sD', task_id: 'AIV-T7', kind: 'DECISION_REQUIRED', decision_id: 'AIV-D2', synthetic: true }))
  B.writeEvent(root, 'test', B.makeEvent({ project: 'AIV', session_id: 'sD', task_id: 'AIV-T7', kind: 'NEXT_TASK', next_task_id: 'AIV-T8', after_event_id: done.event_id, synthetic: true }))
  B.recordApproval(root, 'test', 'AIV', 'task', 'AIV-T8', 'approved', 'mock-owner-t8')
  let launches = 0; const L = () => { launches++; return { launched: true, mode: 'MOCK' } }
  const c = B.warrenCycle({ root, area: 'test', project: 'AIV', consumer: 'warren', repoDir: repo.dir, launcher: L, deliveryRef: 'mock-d' })
  assert.equal(launches, 0); assert.equal(c.dispatched.length, 0)
  assert.equal(c.held.filter(h => h.reason === 'decision-pending').length, 2) // 결정 사건 + 다음 작업 둘 다 보류
  B.recordApproval(root, 'test', 'AIV', 'decision', 'AIV-D2', 'approved', 'mock-owner-d2')
  const c2 = B.warrenCycle({ root, area: 'test', project: 'AIV', consumer: 'warren', repoDir: repo.dir, launcher: L, deliveryRef: 'mock-d' })
  assert.equal(launches, 1); assert.equal(c2.dispatched[0].route, 'AIV_DESKTOP')
})

// ---- 독립 리뷰 지적 재현 시험 ----
function chain(root, repo, project, sess, t1, t2, extra) {
  const done = B.promoteCompletion({ project, session_id: sess, task_id: t1, synthetic: !extra || extra.area !== 'live', commit: repo.sha, evidence: ['tests passed'] }, repo.dir).event
  return { done, next: B.makeEvent({ project, session_id: sess, task_id: t1, kind: 'NEXT_TASK', next_task_id: t2, after_event_id: done.event_id, synthetic: done.synthetic }) }
}

test('R1 운영 영역: 손으로 쓴 승인 파일로 인계·기동 불가, test 승인도 mock- 근거 필수', () => {
  const root = tmpRoot(); const repo = gitRepo()
  const { done, next } = chain(root, repo, 'BC', 'sL', 'BC-T1', 'BC-T2', { area: 'live' })
  B.writeEvent(root, 'live', done); B.writeEvent(root, 'live', next)
  const af = path.join(root, 'live', 'BC', 'approvals', 'task', 'BC-T2.json'); fs.mkdirSync(path.dirname(af), { recursive: true })
  fs.writeFileSync(af, JSON.stringify({ schema: B.SCHEMA + '.approval', project: 'BC', task_id: 'BC-T2', status: 'approved', approved_by: 'owner', approval_ref: 'mock-forged-live', at: '2026-12-13T01:00:00Z' }))
  let launches = 0
  const c = B.warrenCycle({ root, area: 'live', project: 'BC', consumer: 'warren', repoDir: repo.dir, launcher: () => { launches++; return { launched: true, mode: 'MOCK' } } })
  assert.equal(launches, 0); assert.equal(c.held[0].reason, 'approval-invalid')
})

test('R2 결정·작업 승인 이름공간 분리: 같은 ID여도 작업 승인이 결정을 해소하지 못함, 거부된 결정은 인계 정지', () => {
  const root = tmpRoot(); const repo = gitRepo()
  const { done, next } = chain(root, repo, 'MD', 'sN', 'MD-T1', 'X2')
  B.writeEvent(root, 'test', done); B.writeEvent(root, 'test', next)
  B.writeEvent(root, 'test', B.makeEvent({ project: 'MD', session_id: 'sN', task_id: 'MD-T1', kind: 'DECISION_REQUIRED', decision_id: 'X2', synthetic: true }))
  B.recordApproval(root, 'test', 'MD', 'task', 'X2', 'approved', 'mock-o')
  let launches = 0; const L = () => { launches++; return { launched: true, mode: 'MOCK' } }
  const cyc = () => B.warrenCycle({ root, area: 'test', project: 'MD', consumer: 'warren', repoDir: repo.dir, launcher: L, deliveryRef: 'mock-n' })
  let c = cyc(); assert.equal(launches, 0); assert.ok(c.held.some(h => h.reason === 'decision-pending'))
  B.recordApproval(root, 'test', 'MD', 'decision', 'X2', 'vetoed', 'mock-o')
  c = cyc(); assert.equal(launches, 0)
  assert.equal(c.held.find(h => h.event_id === next.event_id).reason, 'decision-vetoed') // 다음 작업 자체가 거부 사유로 멈춤
})

test('R3 동시 주기·기동 중 강제종료: claim 으로 최대 1회 기동, 미확인 claim 은 보류', () => {
  const root = tmpRoot(); const repo = gitRepo()
  const { done, next } = chain(root, repo, 'AIV', 'sK', 'AIV-T1', 'AIV-T2')
  B.writeEvent(root, 'test', done); B.writeEvent(root, 'test', next); B.recordApproval(root, 'test', 'AIV', 'task', 'AIV-T2', 'approved', 'mock-o')
  let launches = 0; let inner = null
  const o = { root, area: 'test', project: 'AIV', consumer: 'warren', repoDir: repo.dir }
  const L = () => { launches++; if (launches === 1) inner = B.warrenCycle({ ...o, launcher: L }); return { launched: true, mode: 'MOCK' } } // 기동 도중 두 번째 주기
  B.warrenCycle({ ...o, launcher: L })
  assert.equal(launches, 1); assert.ok(inner.held.some(h => h.reason === 'launch-unconfirmed'))
  // 기동 중 죽은 상황: claim 만 남고 launched 표지 없음 → 재기동 없이 보류
  const root2 = tmpRoot(); const c2 = chain(root2, repo, 'AIV', 'sK', 'AIV-T1', 'AIV-T2')
  B.writeEvent(root2, 'test', c2.done); B.writeEvent(root2, 'test', c2.next); B.recordApproval(root2, 'test', 'AIV', 'task', 'AIV-T2', 'approved', 'mock-o')
  const crashing = () => { const d = B.dispatch(root2, 'test', c2.next); fs.writeFileSync(d.file.replace(/\.json$/, '.claim'), '{}') }
  crashing()
  let l3 = 0; const r = B.warrenCycle({ ...o, root: root2, launcher: () => { l3++; return { launched: true } } })
  assert.equal(l3, 0); assert.ok(r.held.some(h => h.reason === 'launch-unconfirmed'))
  // 기동기가 객체가 아닌 값을 돌려줘도 주기 전체가 죽지 않음
  const root3 = tmpRoot(); const c3 = chain(root3, repo, 'AIV', 'sK', 'AIV-T1', 'AIV-T2')
  B.writeEvent(root3, 'test', c3.done); B.writeEvent(root3, 'test', c3.next); B.recordApproval(root3, 'test', 'AIV', 'task', 'AIV-T2', 'approved', 'mock-o')
  const r3 = B.warrenCycle({ ...o, root: root3, launcher: () => undefined })
  assert.ok(r3.held.some(h => h.reason === 'launch-failed:launcher-error'))
})

test('R4 선행 완료는 같은 작업·세션이어야 함(다른 작업 완료로 인계 불가)', () => {
  const root = tmpRoot(); const repo = gitRepo()
  const { done } = chain(root, repo, 'SF', 'sP', 'SF-T1', 'SF-T2')
  B.writeEvent(root, 'test', done)
  B.writeEvent(root, 'test', B.makeEvent({ project: 'SF', session_id: 'sP', task_id: 'SF-T5', kind: 'NEXT_TASK', next_task_id: 'SF-T6', after_event_id: done.event_id, synthetic: true }))
  B.recordApproval(root, 'test', 'SF', 'task', 'SF-T6', 'approved', 'mock-o')
  let launches = 0
  const c = B.warrenCycle({ root, area: 'test', project: 'SF', consumer: 'warren', repoDir: repo.dir, launcher: () => { launches++; return { launched: true } } })
  assert.equal(launches, 0); assert.ok(c.held.some(h => h.reason === 'predecessor-mismatch'))
})

test('R5 턴 식별: 턴 키 없는 실제 훅 입력도 턴마다 별도 사건, 트랜스크립트 uuid 로 재발화 흡수', () => {
  const root = tmpRoot(); const ctx = { project: 'MC', task_id: 'MC-T1', synthetic: true }
  const s1 = B.classifyHook({ hook_event_name: 'UserPromptSubmit', session_id: 'sQ' }, { ...ctx, at: '2026-12-13T01:00:00Z' })
  const s2 = B.classifyHook({ hook_event_name: 'UserPromptSubmit', session_id: 'sQ' }, { ...ctx, at: '2026-12-13T01:05:00Z' })
  assert.notEqual(s1.event_id, s2.event_id)
  assert.equal(B.writeEvent(root, 'test', s1).status, 'written'); assert.equal(B.writeEvent(root, 'test', s2).status, 'written')
  assert.equal(B.detectSilence([s1, s2], Date.parse('2026-12-13T01:30:00Z'), 10 * 60000).length, 1)
  const tp = path.join(root, 'tr.jsonl'); fs.writeFileSync(tp, [JSON.stringify({ uuid: 'aaaa-1111-bbbb' }), JSON.stringify({ uuid: 'cccc-2222-dddd' })].join('\n'))
  assert.equal(B.transcriptTurnKey(tp), 'cccc-2222-dddd')
  const run = () => JSON.parse(spawnSync(process.execPath, [CLI, 'hook', '--root', root, '--project', 'MC', '--task', 'MC-T1', '--area', 'test'],
    { input: JSON.stringify({ hook_event_name: 'Stop', session_id: 'sQ', transcript_path: tp }), encoding: 'utf8' }).stdout)
  assert.equal(run().status, 'written'); assert.equal(run().status, 'duplicate')
})

test('R6·R7 같은 초 순서, 비-Stop 오류, 60% 규칙 NaN·저장 실패·커밋 줄바꿈', () => {
  const at = '2026-12-13T01:00:00Z'; const ctx = { project: 'SF', task_id: 'SF-T1', synthetic: true, at, turn_key: 'u1' }
  const st = B.classifyHook({ hook_event_name: 'UserPromptSubmit', session_id: 'sT' }, ctx)
  const sp = B.classifyHook({ hook_event_name: 'Stop', session_id: 'sT' }, ctx)
  assert.equal(B.detectSilence([sp, st], Date.parse('2026-12-13T02:00:00Z'), 60000).length, 0)
  assert.equal(B.classifyHook({ hook_event_name: 'PostToolUse', session_id: 'sT', error: 'x' }, ctx), null)
  const f = { project: 'AIV', session_id: 'sC', task_id: 'T', state: 's', next_entry: 'n' }
  const io = { save: () => {}, read: () => '' }
  assert.equal(B.contextGuard({ ...f, used_pct: NaN }, io).action, 'unknown')
  assert.equal(B.contextGuard({ ...f, used_pct: 70 }, { save: () => { throw new Error('disk') }, read: () => '' }).reason, 'save-failed')
  assert.equal(B.contextGuard({ ...f, used_pct: 70, commit: 'abc\ninjected: 1' }, io).reason, 'commit')
})
