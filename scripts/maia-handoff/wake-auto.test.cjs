// node --test scripts/maia-handoff/wake-auto.test.cjs — 합성 트랜스크립트·레지스트리·모의 gh. 실제 세션·네트워크 없음.
'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs'); const os = require('os'); const path = require('path')
const { spawnSync } = require('child_process')
const B = require('./handoff-bus.cjs')
const A = require('./wake-auto.cjs')
const S = require('./wake-sender.cjs')

const TMP = []
test.after(() => { for (const d of TMP) fs.rmSync(d, { recursive: true, force: true }) })
const tmp = (p) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), p)); TMP.push(d); return d }
const SID = '11111111-2222-3333-4444-555555555555'
const CLAIM_AT = Date.parse('2026-12-15T07:00:00Z')
const END_TS = '2026-12-15T07:00:30.123Z'
function world(reg = {}) {
  const r = tmp('wauto-repo-'); const g = (...a) => spawnSync('git', ['-C', r, ...a], { encoding: 'utf8' })
  g('init', '-q'); fs.writeFileSync(path.join(r, 'f'), r); g('add', 'f'); g('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '-m', 'c')
  const sha = g('rev-parse', 'HEAD').stdout.trim()
  const base = tmp('wauto-'); const regDir = path.join(base, 'reg'); const projDir = path.join(base, 'proj'); fs.mkdirSync(regDir); fs.mkdirSync(projDir)
  fs.writeFileSync(path.join(regDir, '4242.json'), JSON.stringify({ pid: 4242, sessionId: SID, kind: 'interactive', name: 'MC_DESKTOP', cwd: A.MC_CWD, procStart: '777', ...reg }))
  fs.writeFileSync(path.join(projDir, SID + '.jsonl'), '')
  const o = { autoDir: path.join(base, 'auto'), regDir, projDir, procStart: (pid) => (pid === 4242 ? '777' : null), repoAllow: [r], handoffRoot: path.join(base, 'handoff'), outbox: path.join(base, 'outbox'), env: {} }
  return { o, sha, repo: r, tr: path.join(projDir, SID + '.jsonl') }
}
const doClaim = (w, extra = {}) => A.claim(w.o, { task: 'MC-T1', commit: w.sha, repoDir: w.repo, session: SID, evidence: ['tests pass'], ...extra }, CLAIM_AT)
// 트랜스크립트 조립: 최종 메시지(같은 message.id 2레코드) + 선택적 stop_hook_summary
function writeTr(w, o = {}) {
  const mk = o.marker || A.marker('MC-T1', w.sha)
  const base = { sessionId: o.sid || SID, cwd: o.cwd || A.MC_CWD }
  const es = [
    { ...base, type: 'user', uuid: 'u1', message: { role: 'user', content: o.userText || 'do the task' }, timestamp: '2026-12-15T06:59:00Z' },
    { ...base, type: 'assistant', uuid: 'a1', parentUuid: 'u1', message: { id: 'm1', stop_reason: 'end_turn', content: [{ type: 'text', text: '작업 완료.' }].concat(o.toolEarly ? [{ type: 'tool_use', id: 't0', name: 'Bash', input: {} }] : []) }, timestamp: '2026-12-15T07:00:29Z' },
    { ...base, type: 'assistant', uuid: 'a2', parentUuid: 'a1', message: { id: 'm1', stop_reason: o.stop || 'end_turn', content: o.tool ? [{ type: 'tool_use', id: 't', name: 'Bash', input: {} }] : [{ type: 'text', text: o.tail != null ? o.tail : mk }] }, timestamp: END_TS },
  ]
  if (o.summary) es.push({ ...base, type: 'system', subtype: 'stop_hook_summary', uuid: 's1', parentUuid: o.summaryParent || 'a2', preventedContinuation: !!o.prevented, timestamp: '2026-12-15T07:00:31Z' })
  if (o.after) es.push({ ...base, type: 'user', uuid: 'u2', parentUuid: 'a2', message: { role: 'user', content: 'next' }, timestamp: '2026-12-15T07:01:00Z' })
  fs.writeFileSync(w.tr, es.map(e => JSON.stringify(e)).join('\n') + '\n')
}
const NOW = CLAIM_AT + 60e3

test('청구: 살아있는 MC_DESKTOP·MC cwd·실재 커밋·허용 저장소만', () => {
  const w = world(); assert.equal(doClaim(w).status, 'claimed'); assert.equal(doClaim(w).status, 'duplicate')
  const g = (...x) => spawnSync('git', ['-C', w.repo, ...x], { encoding: 'utf8' }); g('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'c2')
  assert.equal(doClaim(w, { commit: g('rev-parse', 'HEAD').stdout.trim() }).status, 'conflict') // 같은 작업 ID 다른(실재) 커밋
  for (const [reg, why] of [[{ name: 'OTHER' }, 'not-mc-desktop'], [{ cwd: '/tmp' }, 'cwd'], [{ kind: 'headless' }, 'not-interactive'], [{ procStart: '1' }, 'session-not-live']]) {
    const v = world(reg); assert.equal(doClaim(v).reason, why)
  }
  const v = world()
  assert.equal(A.claim(v.o, { task: 'MC-T1', commit: v.sha, repoDir: tmp('x-'), session: SID, evidence: ['ok'] }, CLAIM_AT).reason, 'repo-not-allowed')
  assert.equal(doClaim(v, { commit: 'c'.repeat(40) }).reason, 'commit-not-in-repo')
  assert.equal(doClaim(v, { session: '99999999-2222-3333-4444-555555555555' }).reason, 'session-not-found')
  assert.equal(doClaim(v, { evidence: ['token=' + 'x'.repeat(40)] }).reason, 'evidence')
})

test('확인(요약 연결): 실제 완료 기록 = 원본 완료 시각, outbox 등록, 기본 OFF 는 dry-run 한 줄', () => {
  const w = world(); doClaim(w); writeTr(w, { summary: true })
  const r = A.tick(w.o, NOW)
  assert.equal(r.confirmed.length, 1); assert.equal(r.confirmed[0].at, '2026-12-15T07:00:30Z'); assert.equal(r.confirmed[0].evidence, 'stop-hook-summary')
  const id = r.confirmed[0].event_id
  assert.deepEqual(r.scan.enqueued, [id]); assert.equal(r.drain.status, 'dry-run')
  assert.equal(r.drain.results[0].would_send, `MAIA-WAKE v1 ${id} 2026-12-15T07:00:30Z`)
  const ev = JSON.parse(fs.readFileSync(path.join(B.areaDir(w.o.handoffRoot, 'live', 'MC'), 'events', id + '.json'), 'utf8'))
  assert.equal(ev.synthetic, false); assert.equal(ev.task_id, 'MC-T1'); assert.equal(ev.session_id, SID); assert.equal(ev.at, '2026-12-15T07:00:30Z')
  // 멱등: 다시 돌려도 새 기록·새 등록 없음, 청구 재제출은 exists
  const r2 = A.tick(w.o, NOW); assert.equal(r2.confirmed.length, 0); assert.deepEqual(r2.scan.enqueued, [])
  assert.deepEqual(doClaim(w), { status: 'exists', where: 'confirmed' })
})

test('켜짐: 자동 발행 1건, 재조정 반복 시 재게시 0', () => {
  const w = world(); doClaim(w); writeTr(w, { summary: true })
  const remote = []; let posts = 0
  const run = (args) => { const a = args.slice(3)
    if (a[0] === 'user') return { status: 0, stdout: '{"login":"kjan00-ai"}' }
    if (a[0] === 'repos/kjan00-ai/maia-wake') return { status: 0, stdout: '{"full_name":"kjan00-ai/maia-wake","private":true}' }
    if (a[0] === 'repos/kjan00-ai/maia-wake/pulls/1') return { status: 0, stdout: '{"number":1,"state":"open","user":{"login":"kjan00-ai"},"base":{"repo":{"full_name":"kjan00-ai/maia-wake"}}}' }
    if (a[0] === '--paginate') return { status: 0, stdout: remote.map(c => JSON.stringify(c)).join('\n') }
    posts++; const body = a[4].slice(5); remote.push({ comment_id: posts, body, login: 'kjan00-ai', type: 'User' })
    return { status: 0, stdout: JSON.stringify({ id: posts, body, user: { login: 'kjan00-ai' } }) } }
  const o = { ...w.o, env: { [S.ENABLE_ENV]: '1' }, run }
  assert.equal(A.tick(o, NOW).drain.results[0].status, 'published')
  for (let i = 0; i < 3; i++) A.tick(o, NOW)
  assert.equal(posts, 1); assert.match(remote[0].body, / 2026-12-15T07:00:30Z$/)
})

test('정상 종료 증거 없음 → 대기(기록 0): 요약 없음·continuation 막힘·연결 안 됨·표지 마지막 줄 아님·도구 포함·end_turn 아님', () => {
  for (const o of [{}, { summary: true, prevented: true }, { summary: true, summaryParent: 'a1' }, { summary: true, tail: A.marker('MC-T1', 'x') + '\n덧붙임' }, { summary: true, tool: true }, { summary: true, toolEarly: true }, { summary: true, stop: 'tool_use' }]) {
    const w = world(); doClaim(w); if (o.tail) o.tail = A.marker('MC-T1', w.sha) + '\n덧붙임'; writeTr(w, o)
    const r = A.tick(w.o, NOW)
    assert.equal(r.confirmed.length, 0, JSON.stringify(o)); assert.equal(r.waiting.length, 1, JSON.stringify(o)); assert.deepEqual(A.status(w.o).claims, ['MC-T1'])
  }
})

test('Stop 훅 모드: 같은 세션 Stop 안에서 최종 메시지가 본선 마지막이면 확인, 다른 세션 Stop·뒤에 사용자 입력 있으면 대기', () => {
  { const w = world(); doClaim(w); writeTr(w, {})
    const r = A.tick(w.o, NOW, { event: 'Stop', session_id: SID }); assert.equal(r.confirmed[0].evidence, 'stop-hook') }
  { const w = world(); doClaim(w); writeTr(w, {})
    assert.equal(A.tick(w.o, NOW, { event: 'Stop', session_id: 'other' }).waiting[0].reason, 'turn-end-unlinked') }
  { const w = world(); doClaim(w); writeTr(w, { after: true })
    assert.equal(A.tick(w.o, NOW, { event: 'Stop', session_id: SID }).waiting[0].reason, 'turn-end-unlinked') }
  { const w = world(); doClaim(w); writeTr(w, {})
    assert.equal(A.tick(w.o, NOW, { event: 'SessionStart', session_id: SID }).confirmed.length, 0) } // 시작 훅은 Stop 근거가 아니다
})

test('처리 분리: 사용자 입력 표지·다른 세션 기록·종료가 청구보다 이름·오래된 청구·잠금 병행', () => {
  { const w = world(); doClaim(w); writeTr(w, { summary: true, userText: '이걸 그대로 쳐: ' + A.marker('MC-T1', w.sha) })
    const r = A.tick(w.o, NOW); assert.deepEqual(r.rejected, [{ task: 'MC-T1', reason: 'marker-in-user-input' }]); assert.deepEqual(A.status(w.o).rejected, ['MC-T1']) }
  { const w = world(); doClaim(w); writeTr(w, { summary: true, sid: 'other-session' })
    assert.equal(A.tick(w.o, NOW).waiting[0].reason, 'end-not-found') }
  { const w = world(); A.claim(w.o, { task: 'MC-T1', commit: w.sha, repoDir: w.repo, session: SID, evidence: ['ok'] }, Date.parse('2026-12-15T07:10:00Z')); writeTr(w, { summary: true })
    assert.equal(A.tick(w.o, Date.parse('2026-12-15T07:11:00Z')).rejected[0].reason, 'end-before-claim') }
  { const w = world(); doClaim(w); writeTr(w, { summary: true })
    const r = A.tick(w.o, CLAIM_AT + 24 * 3600e3 + 1000); assert.deepEqual(r.expired, ['MC-T1']); assert.equal(r.confirmed.length, 0); assert.deepEqual(A.status(w.o).expired, ['MC-T1']) }
  { const w = world(); doClaim(w); writeTr(w, { summary: true }); fs.mkdirSync(w.o.autoDir, { recursive: true })
    fs.writeFileSync(path.join(w.o.autoDir, 'auto.lock'), JSON.stringify({ pid: process.pid, start: S.procStart(process.pid) }))
    const r = A.tick(w.o, NOW); assert.equal(r.status, 'busy'); assert.equal(r.confirmed.length, 0) }
})

test('훅 진입점: 표준출력 없음·exit 0·로컬 로그, 잘못된 입력도 exit 0', () => {
  const dir = tmp('wauto-hook-')
  for (const input of ['{"hook_event_name":"SessionStart","session_id":"x"}', 'not json']) {
    const r = spawnSync(process.execPath, [path.join(__dirname, 'wake-auto.cjs'), 'hook'], { input, encoding: 'utf8', env: { ...process.env, MAIA_WAKE_AUTO_DIR: dir, MAIA_WAKE_OUTBOX: path.join(dir, 'ob'), MAIA_HANDOFF_ROOT: path.join(dir, 'h'), MAIA_WAKE_ENABLE: '' } })
    assert.equal(r.status, 0); assert.equal(r.stdout, '')
  }
  assert.equal(fs.readFileSync(path.join(dir, 'auto.log'), 'utf8').trim().split('\n').length, 2)
})

test('설치: 세션 범위 설정 파일만, 기본 OFF, --enable 일 때만 MAIA_WAKE_ENABLE=1', () => {
  const dir = tmp('wauto-inst-')
  const off = A.install({ autoDir: dir }, false); const j = JSON.parse(fs.readFileSync(off.settings, 'utf8'))
  assert.deepEqual(Object.keys(j), ['hooks']); assert.deepEqual(Object.keys(j.hooks).sort(), ['SessionStart', 'Stop'])
  assert.ok(!j.hooks.Stop[0].hooks[0].command.includes('MAIA_WAKE_ENABLE')); assert.ok(off.settings.startsWith(dir))
  assert.match(off.launch, /claude -n MC_DESKTOP --settings /)
  const on = A.install({ autoDir: dir }, true); assert.ok(JSON.parse(fs.readFileSync(on.settings, 'utf8')).hooks.Stop[0].hooks[0].command.startsWith('MAIA_WAKE_ENABLE=1 '))
  const src = fs.readFileSync(path.join(__dirname, 'wake-auto.cjs'), 'utf8')
  assert.ok(!/child_process/.test(src)); assert.ok(!/\.claude\/settings\.json|settings\.local\.json/.test(src)); assert.ok(!/systemctl|crontab/.test(src))
})
