'use strict'
// MC-LIFECYCLE-INTEGRATION-2006 ② 이벤트 어댑터 시험: 훅 입력 → 이벤트 기록 → state 접기. 실기록 재현은 메타데이터만(19:27 직접·17:42 자동).
const test = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const crypto = require('crypto')
const { spawnSync } = require('child_process')
const AD = require('./lifecycle-adapter.cjs')
const LC = require('./lifecycle.cjs')
const W = require('./wake-auto.cjs')

const CWD = '/home/bestconsulting/mission-control'
const RAW = 'RAW-SECRET-TEXT-should-never-persist'
const C40 = (c) => c.repeat(40)
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex')
let seq = 0
const uid = () => `00000000-0000-4000-8000-${(++seq).toString(16).padStart(12, '0')}`
const at = (b, s) => new Date(Date.parse(b) + s * 1000).toISOString()
const REAL = {
  direct1927: { sid: '2b30afe6-9d31-4f61-9c31-6363493b8fd1', uuid: 'd1297bce-1d4e-44f1-93b7-2fa1b8c0bc9f', promptId: 'ef43b8bf-6c8a-4ae9-adcc-0072807c6fee', t: '2026-12-15T10:27:02.887Z', pos: { promptIndex: 3, turnIndex: 3 }, task: 'MC-WIN-STOP-2HOP-1926' },
  auto1742: { sid: '66f54d95-588b-4c32-98fd-90168a403448', uuid: '818bb94a-8c46-4cac-a542-b45f66149363', promptId: '383ba8a8-31d6-4466-a471-0428f4e06686', t: '2026-12-15T08:41:44.096Z', pos: { promptIndex: 1, turnIndex: 1 }, task: 'MC-BATCH-READY-1738' },
}
const labelText = (task) => `[워렌 배정] [${task}]\n${RAW}`
const rec = (sid, type, x) => ({ type, sessionId: sid, cwd: CWD, isSidechain: false, uuid: uid(), ...x })
const userRec = (sid, t, text, x) => rec(sid, 'user', { timestamp: t, promptId: uid(), origin: { kind: 'human' }, promptSource: 'typed', message: { role: 'user', content: text }, ...(x || {}) })
const realUser = (r) => ({ ...userRec(r.sid, r.t, labelText(r.task)), uuid: r.uuid, promptId: r.promptId, turnPromptId: r.promptId, turnPosition: r.pos, permissionMode: 'auto', entrypoint: 'cli', version: '2.1.347' })
function turn(sid, p, t0, task, commit, noMarker) {
  const tu = 'toolu_' + uid()
  const a1 = rec(sid, 'assistant', { timestamp: at(t0, 2), parentUuid: p.uuid, message: { id: 'm' + uid(), stop_reason: 'tool_use', content: [{ type: 'tool_use', id: tu, name: 'Bash', input: { command: RAW } }] } })
  const r1 = rec(sid, 'user', { timestamp: at(t0, 3), parentUuid: a1.uuid, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: tu, content: 'ok' }] } })
  const a2 = rec(sid, 'assistant', { timestamp: at(t0, 4), parentUuid: r1.uuid, message: { id: 'm' + uid(), stop_reason: 'end_turn', content: [{ type: 'text', text: `${RAW}\n${noMarker ? 'done' : `MAIA-TASK-END ${task} ${commit}`}` }] } })
  const s = rec(sid, 'system', { timestamp: at(t0, 5), parentUuid: a2.uuid, subtype: 'stop_hook_summary', preventedContinuation: false, hookErrors: [], toolUseID: uid() })
  return [p, a1, r1, a2, s]
}
function env(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lcad2006-'))
  const d = { root, events: path.join(root, 'events'), tx: path.join(root, 'tx'), receipts: path.join(root, 'receipts'), base: path.join(root, 'base') }
  for (const k of ['events', 'tx', 'receipts']) fs.mkdirSync(d[k], { recursive: true })
  fs.mkdirSync(path.join(d.base, 'handoff', 'sent'), { recursive: true })
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  return d
}
const writeTx = (d, sid, recs) => fs.writeFileSync(path.join(d.tx, sid + '.jsonl'), recs.map((x) => JSON.stringify(x)).join('\n') + '\n')
const ENV = (d) => ({ [AD.ENABLE_ENV]: '1', [AD.DIR_ENV]: d.events })
// 훅 1건(함수 진입점). ms = 이벤트 시각
const hook = (d, payload, ms) => AD.hookMain(ENV(d), JSON.stringify(payload), ms)
const fold = (d, x) => AD.foldEvents({ eventsDir: d.events, txDir: d.tx, receiptsDir: d.receipts, base: d.base, cwd: CWD, endEvidence: W.endEvidence, verifyCommit: (c) => c === C40('a'), ...(x || {}) })
const receipt = (d, r, mode, transport, sentAt) => fs.writeFileSync(path.join(d.receipts, r.task + '-' + mode + '.json'), JSON.stringify({ schema: LC.RECEIPT_SCHEMA, task_id: r.task, session_id: r.sid, mode, transport, prompt_sha: sha(labelText(r.task)), sent_at: sentAt }))
// 한 작업 턴의 훅 순서: 접수 → 도구 성공 → (선택) 종료
function lifecycleHooks(d, sid, text, t0ms, opts) {
  opts = opts || {}
  hook(d, { session_id: sid, hook_event_name: 'UserPromptSubmit', prompt: text, cwd: CWD }, t0ms)
  hook(d, { session_id: sid, hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: { command: RAW } }, t0ms + 3000)
  if (!opts.noStop) hook(d, { session_id: sid, hook_event_name: 'Stop', stop_hook_active: false }, t0ms + 6000)
}

test('기본 비활성: 켜짐·절대 경로가 없으면 아무것도 쓰지 않고, CLI 훅은 표준출력 없이 exit 0', (t) => {
  const d = env(t)
  assert.strictEqual(AD.hookMain({}, '{}', 0).reason, 'disabled')
  assert.strictEqual(AD.hookMain({ [AD.ENABLE_ENV]: '1', [AD.DIR_ENV]: 'rel/dir' }, '{}', 0).reason, 'events-dir')
  const cli = path.join(__dirname, 'lifecycle-adapter.cjs')
  const p = JSON.stringify({ session_id: REAL.direct1927.sid, hook_event_name: 'Stop' })
  let x = spawnSync(process.execPath, [cli, 'hook'], { input: p, encoding: 'utf8', env: { ...process.env, [AD.ENABLE_ENV]: '', [AD.DIR_ENV]: d.events } })
  assert.deepStrictEqual([x.status, x.stdout, fs.readdirSync(d.events).length], [0, '', 0])
  x = spawnSync(process.execPath, [cli, 'hook'], { input: 'not json', encoding: 'utf8', env: { ...process.env, ...ENV(d) } })
  assert.deepStrictEqual([x.status, x.stdout, fs.readdirSync(d.events).length], [0, '', 0])
})

test('19:27 직접 정상: 접수→도구→종료 + 산출물(표지·연결 종료·커밋) = completed, 출처 = 영수증으로만 direct-local, 원문 미저장', (t) => {
  const d = env(t); const r = REAL.direct1927; const t0 = Date.parse(r.t)
  writeTx(d, r.sid, turn(r.sid, realUser(r), r.t, r.task, C40('a')))
  hook(d, { session_id: r.sid, hook_event_name: 'SessionStart', source: 'startup' }, t0 - 60000)
  lifecycleHooks(d, r.sid, labelText(r.task), t0)
  let o = fold(d)
  assert.deepStrictEqual(o.items.map((x) => [x.task_id, x.state, x.artifact, x.source, x.source_reason]), [[r.task, 'completed', 'completed', 'unconfirmed', 'no-receipt']])
  receipt(d, r, 'direct', 'local', '2026-12-15T10:27:02.000Z')
  o = fold(d); assert.deepStrictEqual([o.items[0].source, o.items[0].transport], ['direct-local', 'local'])
  const all = fs.readdirSync(d.events, { recursive: true }).filter((n) => n.endsWith('.json')).map((n) => fs.readFileSync(path.join(d.events, n), 'utf8'))
  assert.ok(all.length === 4 && all.every((s) => !s.includes(RAW) && !s.includes('워렌')))
})

test('17:42 자동: 영수증 auto/rc = warren, rc 직접 영수증 = direct-rc, 영수증이 접수보다 늦으면 unconfirmed', (t) => {
  const d = env(t); const r = REAL.auto1742; const t0 = Date.parse(r.t)
  writeTx(d, r.sid, turn(r.sid, realUser(r), r.t, r.task, C40('a')))
  lifecycleHooks(d, r.sid, labelText(r.task), t0)
  receipt(d, r, 'auto', 'rc', '2026-12-15T08:41:43.900Z')
  assert.deepStrictEqual([fold(d).items[0].source, fold(d).items[0].transport], ['warren', 'rc'])
  fs.rmSync(path.join(d.receipts, r.task + '-auto.json')); receipt(d, r, 'direct', 'rc', '2026-12-15T08:41:43.900Z')
  assert.strictEqual(fold(d).items[0].source, 'direct-rc')
  receipt(d, r, 'direct', 'rc', '2026-12-15T08:45:00.000Z')
  assert.deepStrictEqual([fold(d).items[0].source, fold(d).items[0].source_reason], ['unconfirmed', 'receipt-after-receive'])
})

test('기존 커밋만·턴 종료만으로 완료 금지: 종료 기록 없음 / 산출물 없음 / 커밋 미실재 / 다른 작업 표지', (t) => {
  const d = env(t); const t0 = '2026-12-15T11:00:00.000Z'; const ms = Date.parse(t0)
  const S = [uid(), uid(), uid(), uid()]
  writeTx(d, S[0], turn(S[0], userRec(S[0], t0, labelText('T-A')), t0, 'T-A', C40('a'))); lifecycleHooks(d, S[0], labelText('T-A'), ms, { noStop: true })
  writeTx(d, S[1], turn(S[1], userRec(S[1], t0, labelText('T-B')), t0, 'T-B', C40('a'), true)); lifecycleHooks(d, S[1], labelText('T-B'), ms)
  writeTx(d, S[2], turn(S[2], userRec(S[2], t0, labelText('T-C')), t0, 'T-C', C40('9'))); lifecycleHooks(d, S[2], labelText('T-C'), ms)
  writeTx(d, S[3], turn(S[3], userRec(S[3], t0, labelText('T-D')), t0, 'T-OTHER', C40('a'))); lifecycleHooks(d, S[3], labelText('T-D'), ms)
  const st = Object.fromEntries(fold(d).items.map((x) => [x.task_id, x.state]))
  assert.deepStrictEqual(st, { 'T-A': 'artifact-without-end-record', 'T-B': 'turn-ended-no-artifact', 'T-C': 'artifact-unverified', 'T-D': 'turn-ended-no-artifact' })
})

test('일반 질문·업무 구분 불가 = 미확인, 서브에이전트 종료는 업무 종료가 아님', (t) => {
  const d = env(t); const sid = uid(); const t0 = '2026-12-15T11:00:00.000Z'; const ms = Date.parse(t0)
  writeTx(d, sid, [userRec(sid, t0, 'just a question'), userRec(sid, at(t0, 10), labelText('T-S'))])
  hook(d, { session_id: sid, hook_event_name: 'UserPromptSubmit', prompt: 'just a question' }, ms)
  hook(d, { session_id: sid, hook_event_name: 'Stop' }, ms + 2000)
  hook(d, { session_id: sid, hook_event_name: 'UserPromptSubmit', prompt: labelText('T-S') }, ms + 10000)
  hook(d, { session_id: sid, hook_event_name: 'SubagentStop' }, ms + 12000)
  hook(d, { session_id: sid, hook_event_name: 'UserPromptSubmit', prompt: '[워렌 배정] ' }, ms + 13000) // 라벨 모양이지만 ID 없음 = 구분 불가
  const o = fold(d)
  assert.strictEqual(o.unconfirmed.length, 2)
  assert.deepStrictEqual([o.items.length, o.items[0].state, o.items[0].subagent_ends, o.items[0].interjections], [1, 'received', 1, 1])
})

test('실패·권한 대기·재개·이벤트 중복·누락·순서 역전 구분', (t) => {
  const d = env(t); const t0 = '2026-12-15T12:00:00.000Z'; const ms = Date.parse(t0)
  const one = (task, after) => { const sid = uid(); writeTx(d, sid, [userRec(sid, t0, labelText(task))]); hook(d, { session_id: sid, hook_event_name: 'UserPromptSubmit', prompt: labelText(task) }, ms); after(sid); return sid }
  one('T-LIM', (s) => hook(d, { session_id: s, hook_event_name: 'StopFailure', error: 'rate_limit' }, ms + 1000))
  one('T-ERR', (s) => hook(d, { session_id: s, hook_event_name: 'StopFailure', error: { type: 'server_error' } }, ms + 1000))
  one('T-PRM', (s) => hook(d, { session_id: s, hook_event_name: 'Notification', notification_type: 'permission_prompt', message: RAW }, ms + 1000))
  one('T-RES', (s) => hook(d, { session_id: s, hook_event_name: 'SessionStart', source: 'resume' }, ms + 1000))
  one('T-RUN', (s) => hook(d, { session_id: s, hook_event_name: 'PostToolUse' }, ms + 1000))
  const dupSid = one('T-DUP', (s) => hook(d, { session_id: s, hook_event_name: 'UserPromptSubmit', prompt: labelText('T-DUP') }, ms + 500))
  const ordSid = one('T-ORD', (s) => hook(d, { session_id: s, hook_event_name: 'Stop' }, ms - 60000))
  const missSid = uid(); writeTx(d, missSid, [userRec(missSid, t0, labelText('T-MISS'))])
  fs.mkdirSync(path.join(d.events, missSid))
  const o = fold(d)
  const st = Object.fromEntries(o.items.map((x) => [x.task_id, x.state]))
  assert.deepStrictEqual([st['T-LIM'], st['T-ERR'], st['T-PRM'], st['T-RES'], st['T-RUN']], ['limit', 'error', 'permission-wait', 'interrupted-resumed', 'running'])
  assert.ok(o.issues.some((x) => x.issue === 'event-duplicate' && x.session_id === dupSid))
  assert.ok(o.issues.some((x) => x.issue === 'event-before-receive' && x.session_id === ordSid))
  assert.ok(o.issues.some((x) => x.issue === 'received-event-missing' && x.session_id === missSid && x.task_id === 'T-MISS'))
  const ev = fs.readdirSync(d.events, { recursive: true }).filter((n) => n.endsWith('.json')).map((n) => fs.readFileSync(path.join(d.events, n), 'utf8'))
  assert.ok(ev.every((s) => !s.includes(RAW)))
})

test('채널 출처: 트랜스크립트 mc-queue 채널 기록 + 큐 발송 nonce 일치만 channel, 사람이 표지를 친 것은 unconfirmed', (t) => {
  const d = env(t); const t0 = '2026-12-15T13:00:00.000Z'; const ms = Date.parse(t0); const Q = 'MC-LIVE-20261215T130000-abcdef'
  const text = `<channel source="mc-queue" request="${Q}">\nMAIA-HANDOFF ${Q} nonce0001\n${RAW}\n</channel>`
  const sid = uid(); const recs = turn(sid, userRec(sid, t0, text, { origin: { kind: 'channel', server: 'mc-queue' }, promptSource: 'system', isMeta: true }), t0, Q, C40('a'), true)
  writeTx(d, sid, recs); lifecycleHooks(d, sid, text, ms)
  fs.writeFileSync(path.join(d.base, 'handoff', 'sent', Q + '.json'), JSON.stringify({ request_id: Q, nonce: 'nonce0001' }))
  fs.mkdirSync(path.join(d.base, 'visible', 'completions'), { recursive: true })
  fs.writeFileSync(path.join(d.base, 'visible', 'completions', Q + '.json'), JSON.stringify({ request_id: Q, verdict: 'PASS', done_at: at(t0, 5), evidence: { turn_end_uuid: recs[4].uuid } }))
  let o = fold(d); assert.deepStrictEqual([o.items[0].source, o.items[0].state, o.items[0].artifact], ['channel', 'completed', 'completed'])
  fs.writeFileSync(path.join(d.base, 'handoff', 'sent', Q + '.json'), JSON.stringify({ request_id: Q, nonce: 'other999' }))
  assert.strictEqual(fold(d).items[0].source, 'unconfirmed')
  const sid2 = uid(); writeTx(d, sid2, [userRec(sid2, t0, text)]); hook(d, { session_id: sid2, hook_event_name: 'UserPromptSubmit', prompt: text }, ms)
  o = fold(d, { sessions: [sid2] }); assert.deepStrictEqual([o.items[0].source, o.items[0].source_reason], ['unconfirmed', 'handoff-not-from-channel'])
})

test('CLI 진입점 격리 재현: hook(여러 사건) → state, state 는 아무것도 쓰지 않음, settings 는 표준출력만', (t) => {
  const d = env(t); const r = REAL.direct1927
  writeTx(d, r.sid, turn(r.sid, realUser(r), r.t, r.task, C40('a')))
  const cli = path.join(__dirname, 'lifecycle-adapter.cjs'); const e = { ...process.env, ...ENV(d) }
  for (const p of [{ hook_event_name: 'SessionStart', source: 'startup' }, { hook_event_name: 'UserPromptSubmit', prompt: labelText(r.task) }, { hook_event_name: 'PostToolUse' }, { hook_event_name: 'Stop', stop_hook_active: false }]) {
    const x = spawnSync(process.execPath, [cli, 'hook'], { input: JSON.stringify({ session_id: r.sid, cwd: CWD, ...p }), encoding: 'utf8', env: e })
    assert.deepStrictEqual([x.status, x.stdout], [0, ''])
  }
  const snap = () => JSON.stringify(fs.readdirSync(d.root, { recursive: true }).sort().map((n) => [n, fs.statSync(path.join(d.root, n)).mtimeMs]))
  const before = snap()
  const x = spawnSync(process.execPath, [cli, 'state', '--events-dir', d.events, '--tx-dir', d.tx, '--receipts-dir', d.receipts, '--repo', path.resolve(__dirname, '..', '..')], { encoding: 'utf8' })
  assert.strictEqual(x.status, 0, x.stderr)
  const it = JSON.parse(x.stdout).items[0]
  assert.deepStrictEqual([it.task_id, it.state, it.artifact, it.source], [r.task, 'artifact-unverified', 'completed', 'unconfirmed']) // 이 커밋은 저장소에 없음 → 완료 아님
  assert.strictEqual(snap(), before)
  const s = spawnSync(process.execPath, [cli, 'settings', '--events-dir', d.events], { encoding: 'utf8' })
  const j = JSON.parse(s.stdout); assert.deepStrictEqual(Object.keys(j.hooks).sort(), ['Notification', 'PostToolUse', 'SessionStart', 'Stop', 'StopFailure', 'SubagentStop', 'UserPromptSubmit'])
  assert.strictEqual(snap(), before)
})
