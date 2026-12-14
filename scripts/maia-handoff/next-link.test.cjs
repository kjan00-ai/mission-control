// node --test scripts/maia-handoff/next-link.test.cjs — 합성 저장소·임시 폴더·합성 트랜스크립트만. 실제 슬롯·세션·발송 없음.
'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs'); const os = require('os'); const path = require('path')
const { spawnSync, spawn } = require('child_process')
const B = require('./handoff-bus.cjs')
const S = require('./slot-waiter.cjs')
const N = require('./next-link.cjs')

const TMP = []
test.after(() => { for (const d of TMP) fs.rmSync(d, { recursive: true, force: true }) })
const tmp = (p) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), p)); TMP.push(d); return d }
const g = (d, ...a) => spawnSync('git', ['-C', d, ...a], { encoding: 'utf8' })
function repo() {
  const d = tmp('maia-nl-repo-'); g(d, 'init', '-q'); fs.writeFileSync(path.join(d, 'f'), d); g(d, 'add', 'f'); g(d, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '-m', 'c')
  const first = g(d, 'rev-parse', 'HEAD').stdout.trim()
  fs.appendFileSync(path.join(d, 'f'), 'x'); g(d, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-qam', 'n')
  return { dir: d, old: first, sha: g(d, 'rev-parse', 'HEAD').stdout.trim() }
}
const R = repo()
const VERIFY = (c) => B.verifyCommit(R.dir, c)
const SID = '84c4f4a8-0000-4000-8000-000000000001'
const T0 = Date.parse('2026-12-13T05:00:00Z')
const iso = (ms) => new Date(ms).toISOString()
let n = 0
const slotId = (p) => `${p || 'MC'}-SLOT-20261213-nl${String(++n).padStart(2, '0')}`
const ENV = { ...process.env, [N.ENABLE_ENV]: '1' }

// 합성 트랜스크립트: 지시(사람) → 도구 → 끝난 턴. over 로 꼬리를 바꾼다.
function transcript(dir, sid, o) {
  o = o || {}
  const rec = (type, message, ts, extra) => JSON.stringify({ type, message, timestamp: iso(ts), sessionId: sid, uuid: 'u' + Math.random().toString(16).slice(2, 10), ...(extra || {}) })
  const usage = { input_tokens: 10, cache_read_input_tokens: o.usedTokens || 1000, cache_creation_input_tokens: 0, output_tokens: 10 }
  const lines = [
    rec('user', { role: 'user', content: '[MC-SLOT] 지시' }, T0 - 60000, { origin: { kind: 'human' } }),
    rec('assistant', { role: 'assistant', content: [{ type: 'tool_use' }], stop_reason: 'tool_use', usage }, T0 - 50000),
    rec('user', { role: 'user', content: [{ type: 'tool_result' }] }, T0 - 40000),
    rec('assistant', { role: 'assistant', content: [{ type: 'text', text: '완료' }], stop_reason: 'end_turn', usage }, T0 + 12000),
    ...(o.tail || []).map((t) => rec(t.type, t.message, t.ts, t.extra)),
  ]
  if (o.noUsage) for (let i = 0; i < lines.length; i++) lines[i] = lines[i].replace(/,"usage":\{[^}]*\}/, '')
  const f = path.join(dir, sid + '.jsonl'); fs.writeFileSync(f, lines.join('\n') + '\n' + (o.partial ? '{"type":"assi' : ''))
  return f
}
// 한 세트: 엄격 무장된 MC 슬롯 + 창 안 게시 완료 + 트랜스크립트 폴더 + 인계 루트
function fixture(o) {
  o = o || {}
  const project = o.project || 'MC'
  const slotRoot = tmp(project === 'MC' ? 'maia-mc-' : 'maia-aiv-'); const root = tmp('maia-nl-root-'); const tdir = tmp('maia-nl-tx-')
  const slot = slotId(project); const armAt = o.armAt || T0; const pubAt = o.pubAt || armAt + 10000
  assert.equal(S.armSlot(slotRoot, slot, { project, taskId: 'T-DONE', approvalRef: 'mock-owner', windowSec: 150, armedAtMs: armAt, sessionId: SID, commit: R.sha, repo: R.dir }).status, 'armed')
  const ev = B.promoteCompletion({ project, session_id: SID, task_id: 'T-DONE', synthetic: false, commit: R.sha, evidence: ['tests 1 of 1'], at: B.utcNow(pubAt - 1000) }, R.dir).event
  if (!o.noPublish) assert.equal(S.publishToSlot(slotRoot, slot, ev, pubAt).status, 'published')
  transcript(tdir, SID, o.tx)
  return { project, slotRoot, root, tdir, slot, ev, pubAt }
}
const reg = (f, over) => N.register({ root: f.root, project: f.project, nextTaskId: 'T-NEXT-1', afterSlotId: f.slot, sessionId: SID, commit: R.sha, approvalRef: 'mock-warren-next', nowMs: T0 - 30000, ...(over || {}) })
const prep = (f, over) => N.prepare({ root: f.root, project: f.project, nextTaskId: 'T-NEXT-1', slotRoot: f.slotRoot, repo: R.dir, verifyCommit: VERIFY, transcriptsDir: f.tdir, windowTokens: 100000, nowMs: f.pubAt + 20000, ...(over || {}) })
const dispatchFiles = (f) => { try { return fs.readdirSync(B.dispatchDir(f.root, 'test', B.ROUTES[f.project])).filter((x) => x.endsWith('.json')) } catch (e) { return [] } }

test('정상: 등록 → 준비 1회 → 발송 기록 → 착수 확인, 각 단계 멱등·구분된 수신 기록', () => {
  const f = fixture()
  assert.equal(reg(f).status, 'registered')
  const p = prep(f)
  assert.equal(p.status, 'prepared'); assert.equal(p.route, 'MC_DESKTOP'); assert.equal(p.after_event_id, f.ev.event_id)
  assert.equal(p.link_id, B.eventIdOf('MC', 'DISPATCH', ['T-NEXT-1', f.ev.event_id])) // 기존 dispatch ID 그대로
  assert.equal(N.linkState(f.root, 'MC', p.link_id).state, 'prepared')
  assert.equal(prep(f).status, 'already-prepared'); assert.equal(dispatchFiles(f).length, 1)
  const d = JSON.parse(fs.readFileSync(path.join(B.dispatchDir(f.root, 'test', 'MC_DESKTOP'), p.link_id + '.json'), 'utf8'))
  assert.deepEqual(Object.keys(d).sort(), ['after_event_id', 'at', 'dispatch_id', 'project', 'route', 'schema', 'synthetic', 'task_id']) // 프롬프트·명령 필드 없음
  assert.equal(N.confirmStart({ root: f.root, project: 'MC', linkId: p.link_id, startedTaskId: 'T-NEXT-1', startRef: 'mock-s', nowMs: T0 }).reason, 'not-sent')
  assert.equal(N.markSent({ root: f.root, project: 'MC', linkId: p.link_id, sendRef: 'mock-warren-send', nowMs: T0 + 40000 }).status, 'sent-recorded')
  assert.equal(N.markSent({ root: f.root, project: 'MC', linkId: p.link_id, sendRef: 'mock-warren-send', nowMs: T0 + 41000 }).status, 'already-sent') // 재발송 금지
  const st = N.linkState(f.root, 'MC', p.link_id); assert.equal(st.state, 'sent-unconfirmed'); assert.match(st.recovery, /do-not-resend/)
  assert.equal(prep(f).status, 'already-sent-unconfirmed') // 준비를 다시 불러도 되돌리지 않는다
  assert.equal(N.confirmStart({ root: f.root, project: 'MC', linkId: p.link_id, startedTaskId: 'T-OTHER', startRef: 'mock-s', nowMs: T0 }).reason, 'started-task-mismatch')
  assert.equal(N.confirmStart({ root: f.root, project: 'MC', linkId: p.link_id, startedTaskId: 'T-NEXT-1', startRef: 'mock-mc-session-ack', nowMs: T0 + 60000 }).status, 'start-confirmed')
  assert.equal(N.confirmStart({ root: f.root, project: 'MC', linkId: p.link_id, startedTaskId: 'T-NEXT-1', startRef: 'mock-mc-session-ack', nowMs: T0 + 61000 }).status, 'already-confirmed')
  assert.equal(N.linkState(f.root, 'MC', p.link_id).state, 'started')
})

test('확인된 성공 완료만: 없음·Stop·창 밖·닫힘·다른 저장소·손상 → 보류, 인계함 0', () => {
  let f = fixture({ noPublish: true }); reg(f); assert.equal(prep(f).reason, 'completion-missing')
  f = fixture({ noPublish: true }); reg(f)
  fs.writeFileSync(S.slotPaths(f.slotRoot, f.slot).rec, JSON.stringify({ schema: B.SCHEMA + '.slot', slot_id: f.slot, published_at: B.utcNow(f.pubAt), event: B.makeEvent({ project: 'MC', session_id: SID, task_id: 'T-DONE', kind: 'STOP_SIGNAL', synthetic: false, at: B.utcNow(f.pubAt) }) }))
  assert.equal(prep(f).reason, 'completion-not-completion')
  f = fixture({ noPublish: true }); reg(f)
  fs.writeFileSync(S.slotPaths(f.slotRoot, f.slot).rec, JSON.stringify({ schema: B.SCHEMA + '.slot', slot_id: f.slot, published_at: B.utcNow(T0 + 151000), event: f.ev }))
  assert.equal(prep(f).reason, 'completion-outside-window') // 만료 뒤 게시
  f = fixture({ noPublish: true }); reg(f); S.closeSlot(f.slotRoot, f.slot, T0 + 5000, 'owner-cancel'); assert.equal(prep(f).reason, 'completion-closed')
  f = fixture(); reg(f); assert.equal(prep(f, { repo: '/home/bestconsulting/mc-maia-handoff' }).reason, 'completion-repo-mismatch')
  f = fixture({ noPublish: true }); reg(f); fs.writeFileSync(S.slotPaths(f.slotRoot, f.slot).rec, '{"schema":'); assert.equal(prep(f).reason, 'completion-json')
  assert.equal(dispatchFiles(f).length, 0)
})

test('프로젝트·세션·커밋 일치: 등록과 다른 세션·이전 커밋 → 보류, MC·AIV 외·교차 프로젝트 슬롯 거부', () => {
  let f = fixture(); assert.equal(reg(f, { sessionId: 'aaaaaaaa-0000-4000-8000-000000000009' }).status, 'registered')
  assert.equal(prep(f).reason, 'completion-session-mismatch')
  f = fixture(); reg(f, { commit: R.old }); assert.equal(prep(f).reason, 'completion-commit-mismatch')
  f = fixture()
  assert.equal(reg(f, { project: 'AIV' }).reason, 'ids') // AIV 등록이 MC 슬롯을 가리킬 수 없다
  for (const p of ['BC', 'SF', 'MD']) assert.throws(() => reg(f, { project: p }), /project-not-allowed/)
  assert.throws(() => prep(f, { project: 'MD' }), /project-not-allowed/)
  const a = fixture({ project: 'AIV' }) // AIV 도 같은 규칙으로 동작(합성 저장소)
  assert.equal(reg(a).status, 'registered'); const p = prep(a)
  assert.equal(p.status, 'prepared'); assert.equal(p.route, 'AIV_DESKTOP')
})

test('재생·중복 등록·만료: 완료 뒤 등록 거부, 한 슬롯 한 다음 작업, 같은 다음 작업 재등록 불가, 15분 지나면 연결 안 함', () => {
  let f = fixture(); assert.equal(reg(f, { nowMs: f.pubAt + 5000 }).status, 'registered')
  assert.equal(prep(f).reason, 'registered-after-completion') // 오래된(이미 끝난) 완료에 새 작업을 붙이는 재생 차단
  f = fixture(); assert.equal(reg(f).status, 'registered'); assert.equal(reg(f).status, 'exists')
  assert.equal(reg(f, { nextTaskId: 'T-NEXT-2' }).reason, 'slot-already-registered')
  const f2 = fixture(); f2.root = f.root
  assert.equal(reg(f2).reason, 'next-already-registered') // 같은 다음 작업 ID 를 다른 슬롯에
  f = fixture(); reg(f); assert.equal(prep(f, { nowMs: f.pubAt + N.LINK_TTL_MS + 1000 }).reason, 'link-expired')
  assert.equal(dispatchFiles(f).length, 0)
  // 이미 다른 다음 작업에 묶인 완료(손으로 등록 우회)도 거부
  f = fixture(); reg(f)
  const by = path.join(B.areaDir(f.root, 'test', 'MC'), 'next', 'link-by-after', f.ev.event_id + '.json'); fs.mkdirSync(path.dirname(by), { recursive: true }); fs.writeFileSync(by, JSON.stringify({ next_task_id: 'T-OTHER' }))
  assert.equal(prep(f).reason, 'completion-already-linked')
})

test('승인: 거부(veto)면 중단, 승인 파일 손상·없음이면 보류', () => {
  let f = fixture(); B.recordApproval(f.root, 'test', 'MC', 'task', 'T-NEXT-1', 'vetoed', 'mock-owner-veto', T0)
  assert.equal(reg(f).status, 'registered'); assert.equal(prep(f).status, 'stopped')
  f = fixture(); reg(f); const af = path.join(B.areaDir(f.root, 'test', 'MC'), 'approvals', 'task', 'T-NEXT-1.json')
  fs.writeFileSync(af, JSON.stringify({ ...JSON.parse(fs.readFileSync(af, 'utf8')), approved_by: 'warren' })); assert.equal(prep(f).reason, 'approval-invalid')
  fs.unlinkSync(af); assert.equal(prep(f).reason, 'approval-pending')
})

test('세션 상태(fail closed): 직접 지시·진행 중·권한 불명·상태 불명·60%·사용률 불명·더 최신 세션·못 읽음·다른 세션 기록 → 이유만, 인계함 0', () => {
  const cases = [
    [{ tail: [{ type: 'user', message: { role: 'user', content: '이거 말고 다른 걸 해' }, ts: T0 + 15000, extra: { origin: { kind: 'human' } } }] }, 'user-directed'],
    [{ tail: [{ type: 'user', message: { role: 'user', content: [{ type: 'text', text: '추가 지시' }] }, ts: T0 + 15000 }] }, 'user-directed'],
    [{ tail: [{ type: 'user', message: { role: 'user', content: [{ type: 'tool_result' }] }, ts: T0 + 15000 }] }, 'session-in-progress'],
    [{ tail: [{ type: 'user', message: { role: 'user', content: [{ type: 'tool_result' }, { type: 'text', text: '<system-reminder>' }] }, ts: T0 + 15000 }] }, 'session-in-progress'], // 도구 결과에 붙은 글은 사람 지시가 아니다
    [{ tail: [{ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use' }], stop_reason: 'tool_use' }, ts: T0 + 15000 }] }, 'permission-unknown'],
    [{ tail: [{ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text' }], stop_reason: null }, ts: T0 + 15000 }] }, 'state-unknown'],
    [{ usedTokens: 60000 }, 'context-60'],
    [{ noUsage: true }, 'context-unknown'],
  ]
  for (const [tx, want] of cases) { const f = fixture({ tx }); reg(f); const r = prep(f); assert.equal(r.status, 'held', want); assert.equal(r.reason, want); assert.equal(dispatchFiles(f).length, 0) }
  let f = fixture({ tx: { usedTokens: 59000 } }); reg(f); assert.equal(prep(f).status, 'prepared') // 59.0% 는 계속
  f = fixture({ tx: { partial: true } }); reg(f); assert.equal(prep(f).status, 'prepared') // 쓰는 중인 마지막 줄은 버리고 읽힌 기록으로 판정
  f = fixture(); reg(f); assert.equal(prep(f, { windowTokens: null }).reason, 'context-unknown')
  f = fixture(); reg(f); const newer = path.join(f.tdir, 'bbbbbbbb-0000-4000-8000-000000000002.jsonl'); fs.writeFileSync(newer, '{}\n'); fs.utimesSync(newer, new Date(), new Date(Date.now() + 5000))
  const r = prep(f); assert.equal(r.reason, 'newer-session'); assert.equal(r.received, true)
  f = fixture(); reg(f); assert.equal(prep(f, { transcriptsDir: path.join(f.tdir, 'nope') }).reason, 'session-unreadable')
  assert.equal(prep(f, { transcriptsDir: 'relative/dir' }).reason, 'session-unreadable')
  fs.unlinkSync(path.join(f.tdir, SID + '.jsonl')); assert.equal(prep(f).reason, 'session-unreadable')
  f = fixture(); reg(f); fs.appendFileSync(path.join(f.tdir, SID + '.jsonl'), JSON.stringify({ type: 'assistant', sessionId: 'other', message: { stop_reason: 'end_turn' } }) + '\n')
  assert.equal(prep(f).reason, 'session-mismatch')
  f = fixture(); reg(f); fs.writeFileSync(path.join(f.tdir, SID + '.jsonl'), 'garbage\n'); assert.equal(prep(f).reason, 'session-unreadable')
  // 보류 뒤 세션이 끝나면(근거가 생기면) 같은 연결은 준비된다 — 보내지 않았으므로 재시도 안전
  f = fixture({ tx: { tail: [{ type: 'user', message: { role: 'user', content: [{ type: 'tool_result' }] }, ts: T0 + 15000 }] } }); reg(f)
  const h = prep(f); assert.equal(h.reason, 'session-in-progress'); assert.equal(N.linkState(f.root, 'MC', h.link_id).state, 'received')
  transcript(f.tdir, SID, { tail: [{ type: 'user', message: { role: 'user', content: [{ type: 'tool_result' }] }, ts: T0 + 15000 }, { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text' }], stop_reason: 'end_turn', usage: { input_tokens: 10, output_tokens: 10 } }, ts: T0 + 16000 }] })
  assert.equal(prep(f).status, 'prepared')
})

test('sessionGate settled: 끝난 자기 선행 세션은 종료 지문과 바이트 단위로 같을 때만 "더 최신" 비교에서 빠진다(그 밖은 모두 newer-session)', () => {
  const crypto = require('crypto')
  const dir = tmp('maia-nl-settled-'); transcript(dir, SID)
  const P = '84c4f4a8-0000-4000-8000-0000000000a1'; const fp = transcript(dir, P) // 이미 끝난 선행 세션
  const fut = new Date(Date.now() + 5000); fs.utimesSync(fp, fut, fut) // 벽시계 역행으로 선행 세션이 '더 최신'으로 찍힌 상황
  const buf = fs.readFileSync(fp); const good = { [P]: { sha256: crypto.createHash('sha256').update(buf).digest('hex'), size: buf.length } }
  const gate = (settled) => N.sessionGate(dir, SID, T0, 100000, settled)
  assert.deepEqual([gate(undefined).reason, gate(undefined).newer], ['newer-session', P]) // 기존 거동(지문 없음)
  assert.equal(gate(good).ok, true, JSON.stringify(gate(good)))
  assert.equal(gate({ [P]: { ...good[P], size: good[P].size + 1 } }).reason, 'newer-session')
  assert.equal(gate({ [P]: { ...good[P], sha256: 'f'.repeat(64) } }).reason, 'newer-session')
  for (const bad of [{ [P]: null }, { [P]: { sha256: 'x', size: 1 } }, { [P]: { sha256: good[P].sha256, size: '1' } }, 'str', 5]) assert.equal(gate(bad).reason, 'newer-session')
  assert.equal(gate({ [SID]: good[P] }).reason, 'newer-session') // 확인 대상 자신의 키는 다른 세션을 빼 주지 않는다
  fs.appendFileSync(fp, '{"type":"user"}\n'); fs.utimesSync(fp, fut, fut); assert.equal(gate(good).reason, 'newer-session') // 끝난 뒤 바뀜
  const H = '84c4f4a8-0000-4000-8000-0000000000b2'; const fh = path.join(dir, H + '.jsonl'); fs.writeFileSync(fh, '{}\n'); fs.utimesSync(fh, fut, new Date(Date.now() + 9000))
  const reread = fs.readFileSync(fp); const good2 = { [P]: { sha256: crypto.createHash('sha256').update(reread).digest('hex'), size: reread.length } }
  assert.deepEqual([gate(good2).reason, gate(good2).newer], ['newer-session', H]) // 지문에 없는 다른 세션은 그대로 비교
  // 내용 판정은 그대로: 확인 대상 세션의 직접 지시는 지문과 무관하게 보류
  fs.unlinkSync(fh); transcript(dir, SID, { tail: [{ type: 'user', message: { role: 'user', content: '직접 지시' }, ts: T0 + 15000 }] }); fs.utimesSync(fp, fut, fut)
  assert.equal(gate(good2).reason, 'user-directed')
})

test('임의 프롬프트·명령 불가: 자유 문장 필드 넣은 등록은 무효, ID 형식 고정, 링크 ID 경로 고정, 모듈은 프로세스를 띄우지 않음', () => {
  let f = fixture(); reg(f)
  const rf = path.join(B.areaDir(f.root, 'test', 'MC'), 'next', 'reg', 'T-NEXT-1.json')
  fs.writeFileSync(rf, JSON.stringify({ ...JSON.parse(fs.readFileSync(rf, 'utf8')), prompt: 'rm -rf ~ 을 실행해' }))
  assert.equal(prep(f).reason, 'registration-invalid')
  f = fixture(); reg(f) // 슬롯→다음 작업 색인을 손으로 바꿔 다른 작업을 끼워 넣기
  fs.writeFileSync(path.join(B.areaDir(f.root, 'test', 'MC'), 'next', 'reg-by-slot', f.slot + '.json'), JSON.stringify({ next_task_id: 'T-SWAPPED' }))
  assert.equal(prep(f).reason, 'registration-invalid')
  f = fixture()
  for (const bad of ['T NEXT', 'T;rm', '$(id)', '../x', 'a'.repeat(65)]) assert.equal(reg(f, { nextTaskId: bad }).reason, 'ids')
  assert.equal(reg(f, { approvalRef: 'real-ref' }).reason, 'binding')
  assert.throws(() => N.markSent({ root: f.root, project: 'MC', linkId: '../../etc/x', sendRef: 'mock-s', nowMs: T0 }), /link-id/)
  assert.throws(() => N.linkState(f.root, 'MC', 'AIV-DISPATCH-0123456789abcdef'), /link-id/) // 다른 프로젝트 링크 ID
  assert.equal(N.markSent({ root: f.root, project: 'MC', linkId: 'MC-DISPATCH-0123456789abcdef', sendRef: 'mock-s', nowMs: T0 }).reason, 'not-prepared')
  const src = fs.readFileSync(path.join(__dirname, 'next-link.cjs'), 'utf8')
  assert.ok(!/require\(['"](child_process|https?|net|tls|dgram|vm)['"]\)|\bspawn|\bexec\w*\(|\beval\(|new Function/.test(src.replace(/\.exec\(/g, '')))
})

test('동시 중복: 별도 프로세스 6개가 같은 연결을 준비 → 인계함 1건, 6개가 발송 기록 → 정확히 1건(나머지 재발송 금지)', async () => {
  const project = 'MC'; const now = Date.now()
  const slotRoot = tmp('maia-mc-'); const root = tmp('maia-nl-root-'); const tdir = tmp('maia-nl-tx-'); const slot = slotId()
  S.armSlot(slotRoot, slot, { project, taskId: 'T-DONE', approvalRef: 'mock-owner', windowSec: 150, armedAtMs: now - 20000, sessionId: SID, commit: R.sha, repo: R.dir })
  const ev = B.promoteCompletion({ project, session_id: SID, task_id: 'T-DONE', synthetic: false, commit: R.sha, evidence: ['x'], at: B.utcNow(now - 10000) }, R.dir).event
  assert.equal(S.publishToSlot(slotRoot, slot, ev, now - 9000).status, 'published')
  fs.writeFileSync(path.join(tdir, SID + '.jsonl'), [
    { type: 'user', message: { role: 'user', content: '지시' }, timestamp: iso(now - 60000), sessionId: SID },
    { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text' }], stop_reason: 'end_turn', usage: { input_tokens: 100, output_tokens: 10 } }, timestamp: iso(now - 8000), sessionId: SID },
  ].map((x) => JSON.stringify(x)).join('\n') + '\n')
  assert.equal(N.register({ root, project, nextTaskId: 'T-NEXT-RACE', afterSlotId: slot, sessionId: SID, commit: R.sha, approvalRef: 'mock-w', nowMs: now - 30000 }).status, 'registered')
  const CLI = path.join(__dirname, 'next-link.cjs')
  const runCli = (args) => new Promise((resolve) => { const ch = spawn(process.execPath, [CLI, ...args], { env: ENV }); let out = ''; ch.stdout.on('data', (d) => { out += d }); ch.on('close', (code) => resolve({ code, res: JSON.parse(out) })) })
  const ps = await Promise.all(Array.from({ length: 6 }, () => runCli(['prepare', '--root', root, '--project', 'MC', '--next', 'T-NEXT-RACE', '--slot-root', slotRoot, '--repo', R.dir, '--transcripts-dir', tdir, '--window-tokens', '100000'])))
  assert.equal(ps.filter((p) => p.res.status === 'prepared').length, 1, JSON.stringify(ps.map((p) => p.res)))
  assert.equal(ps.filter((p) => p.res.status === 'already-prepared').length, 5)
  const linkId = ps[0].res.link_id
  const ss = await Promise.all(Array.from({ length: 6 }, () => runCli(['mark-sent', '--root', root, '--project', 'MC', '--link', linkId, '--send-ref', 'mock-warren'])))
  assert.equal(ss.filter((p) => p.res.status === 'sent-recorded').length, 1); assert.equal(ss.filter((p) => p.res.status === 'already-sent' && p.code === 3).length, 5)
  const st = spawnSync(process.execPath, [CLI, 'status', '--root', root, '--project', 'MC', '--link', linkId], { encoding: 'utf8', env: { PATH: process.env.PATH } }) // 상태는 스위치 없이 읽기
  assert.equal(JSON.parse(st.stdout).state, 'sent-unconfirmed')
})

test('CLI 기본 꺼짐·허용 목록: 스위치 없으면 쓰기 0, MD 거부, 상대 루트 거부, AIV 저장소 오버라이드 불가', () => {
  const root = tmp('maia-nl-root-'); const CLI = path.join(__dirname, 'next-link.cjs')
  const run = (args, env) => { const p = spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', env: env || { PATH: process.env.PATH } }); return { code: p.status, res: JSON.parse(p.stdout) } }
  let r = run(['register', '--root', root, '--project', 'MC', '--next', 'T', '--after-slot', 'MC-SLOT-20261213-zz01', '--session', SID, '--commit', R.sha, '--approval-ref', 'mock-w'])
  assert.deepEqual([r.code, r.res.status], [2, 'disabled']); assert.deepEqual(fs.readdirSync(root), [])
  r = run(['register', '--root', root, '--project', 'MD', '--next', 'T'], ENV); assert.equal(r.res.reason, 'project-not-allowed')
  r = run(['status', '--root', 'rel', '--project', 'MC', '--link', 'MC-DISPATCH-0123456789abcdef']); assert.equal(r.res.reason, 'root-not-absolute')
  r = run(['prepare', '--root', root, '--project', 'AIV', '--next', 'T', '--slot-root', '/tmp/maia-aiv-x', '--repo', R.dir, '--transcripts-dir', '/tmp', '--window-tokens', '1'], ENV)
  assert.equal(r.res.reason, 'repo-override-not-allowed')
  r = run(['prepare', '--root', root, '--project', 'MC', '--next', 'T', '--slot-root', '/tmp/maia-aiv-x', '--repo', R.dir, '--transcripts-dir', '/tmp', '--window-tokens', '1'], ENV)
  assert.equal(r.res.reason, 'slot-root') // MC 준비가 AIV 슬롯 루트를 읽지 않는다
  r = run(['mail', '--root', root], ENV); assert.equal(r.code, 2)
})
