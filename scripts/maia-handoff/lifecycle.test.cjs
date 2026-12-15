'use strict'
// MC-LIFECYCLE-1946 시험. 실기록 재현은 메타데이터만(원문 없음): 19:27 직접(2b30afe6 / MC-WIN-STOP-2HOP-1926)·17:42 자동(66f54d95 / MC-BATCH-READY-1738)의
//   uuid·promptId·시각·turnPosition·origin·promptSource 를 그대로 쓰고, 본문은 라벨 줄 + 자리표시자뿐이다.
const test = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { spawnSync } = require('child_process')
const LC = require('./lifecycle.cjs')
const W = require('./wake-auto.cjs')

const CWD = '/home/bestconsulting/mission-control'
const RAW = 'RAW-SECRET-TEXT-should-never-persist'
const C40 = (c) => c.repeat(40)
let seq = 0
const uid = () => { const h = (++seq).toString(16).padStart(12, '0'); return `00000000-0000-4000-8000-${h}` }
const at = (base, s) => new Date(Date.parse(base) + s * 1000).toISOString()

// 실기록 메타데이터(원문 제외)
const REAL = {
  direct1927: { sid: '2b30afe6-9d31-4f61-9c31-6363493b8fd1', uuid: 'd1297bce-1d4e-44f1-93b7-2fa1b8c0bc9f', parent: 'a752724c-8203-4a27-84f9-671fa83f0961', promptId: 'ef43b8bf-6c8a-4ae9-adcc-0072807c6fee', t: '2026-12-15T10:27:02.887Z', pos: { promptIndex: 3, turnIndex: 3 }, task: 'MC-WIN-STOP-2HOP-1926' },
  auto1742: { sid: '66f54d95-588b-4c32-98fd-90168a403448', uuid: '818bb94a-8c46-4cac-a542-b45f66149363', parent: '0550a71b-1623-40a2-9ffd-a9f2b7f4fd49', promptId: '383ba8a8-31d6-4466-a471-0428f4e06686', t: '2026-12-15T08:41:44.096Z', pos: { promptIndex: 1, turnIndex: 1 }, task: 'MC-BATCH-READY-1738' },
}
const labelText = (task) => `[워렌 배정] [${task}]\n${RAW}`

function rec(sid, type, extra) { return { type, sessionId: sid, cwd: CWD, isSidechain: false, uuid: uid(), timestamp: extra.timestamp, ...extra } }
const prompt = (sid, t, text, x) => rec(sid, 'user', { timestamp: t, promptId: uid(), origin: { kind: 'human' }, promptSource: 'typed', turnOrigin: 'human', permissionMode: 'auto', message: { role: 'user', content: text }, ...(x || {}) })
const asst = (sid, t, parent, content, stop, x) => rec(sid, 'assistant', { timestamp: t, parentUuid: parent, message: { id: 'msg_' + uid(), stop_reason: stop, content }, ...(x || {}) })
const toolRes = (sid, t, parent, id, isErr, txt) => rec(sid, 'user', { timestamp: t, parentUuid: parent, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, is_error: isErr, content: txt || 'ok' }] } })
const summaryOf = (sid, t, parent) => rec(sid, 'system', { timestamp: t, parentUuid: parent, subtype: 'stop_hook_summary', preventedContinuation: false, hookErrors: [], toolUseID: uid() })
const duration = (sid, t, parent) => rec(sid, 'system', { timestamp: t, parentUuid: parent, subtype: 'turn_duration', durationMs: 1000 })

// 완결 턴: 프롬프트 → 도구 → 결과 → end_turn(표지) → stop_hook_summary → turn_duration
function fullTurn(sid, p, t0, task, commit, opts) {
  opts = opts || {}
  const tu = 'toolu_' + uid()
  const a1 = asst(sid, at(t0, 2), p.uuid, [{ type: 'tool_use', id: tu, name: 'Bash', input: { command: RAW } }], 'tool_use')
  const r1 = toolRes(sid, at(t0, 3), a1.uuid, tu, false)
  const lastLine = opts.noMarker ? 'done' : `MAIA-TASK-END ${task} ${commit}`
  const a2 = asst(sid, at(t0, 4), r1.uuid, [{ type: 'text', text: `${RAW}\n${lastLine}` }], 'end_turn')
  const s = summaryOf(sid, at(t0, 5), a2.uuid)
  return [p, a1, r1, a2, s, duration(sid, at(t0, 5), s.uuid)]
}
function realPrompt(r, extraText) {
  return { type: 'user', sessionId: r.sid, cwd: CWD, isSidechain: false, uuid: r.uuid, parentUuid: r.parent, promptId: r.promptId, timestamp: r.t, origin: { kind: 'human' }, promptSource: 'typed', turnOrigin: 'human', turnPromptId: r.promptId, turnPosition: r.pos, permissionMode: 'auto', entrypoint: 'cli', version: '2.1.347', message: { role: 'user', content: extraText || labelText(r.task) } }
}
// 17:42 세션 시작 모양(SessionStart 훅 → /remote-control → bridge_status → 첫 프롬프트)
function autoPrelude(sid) {
  return [
    rec(sid, 'attachment', { timestamp: '2026-12-15T08:41:30.612Z', attachment: { type: 'hook_success', hookEvent: 'SessionStart', hookName: 'SessionStart:startup' } }),
    rec(sid, 'system', { timestamp: '2026-12-15T08:41:34.272Z', subtype: 'local_command', isMeta: true, content: '<command-name>/remote-control</command-name>' }),
    { type: 'bridge-session', sessionId: sid, bridgeSessionId: 'cse_x', lastSequenceNum: 0 },
    rec(sid, 'system', { timestamp: '2026-12-15T08:41:35.214Z', subtype: 'bridge_status', isMeta: true, url: 'https://example.invalid/x' }),
  ]
}

function env(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lc1946-'))
  const d = { root, stateDir: path.join(root, 'state'), txDir: path.join(root, 'tx'), receiptsDir: path.join(root, 'receipts'), base: path.join(root, 'base'), linksDir: path.join(root, 'approval', 'links'), l2Dir: path.join(root, 'l2'), regDir: path.join(root, 'reg') }
  for (const k of ['txDir', 'receiptsDir', 'linksDir', 'l2Dir', 'regDir']) fs.mkdirSync(d[k], { recursive: true })
  for (const s of ['handoff/sent', 'handoff/starts', 'handoff/holds', 'visible/completions', 'visible/auto/fired', 'visible/auto/stops', 'visible/auto/tool-starts']) fs.mkdirSync(path.join(d.base, s), { recursive: true })
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  return d
}
const writeTx = (d, sid, recs) => fs.writeFileSync(path.join(d.txDir, sid + '.jsonl'), recs.map((x) => JSON.stringify(x)).join('\n') + '\n')
const wjson = (f, o) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, JSON.stringify(o)) }
const sha = (s) => require('crypto').createHash('sha256').update(s).digest('hex')
const receipt = (d, name, r) => wjson(path.join(d.receiptsDir, name + '.json'), { schema: LC.RECEIPT_SCHEMA, ...r })
const opts = (d, sessions, x) => ({ stateDir: d.stateDir, txDir: d.txDir, sessions, project: 'MC', cwd: CWD, base: d.base, linksDir: d.linksDir, receiptsDir: d.receiptsDir, l2Dir: d.l2Dir, regDir: d.regDir, endEvidence: W.endEvidence, verifyCommit: (c) => c === C40('a') || c === C40('b'), ...(x || {}) })
const item = (r, task) => r.items.find((x) => x.task_id === task)
const T_END = (r) => Date.parse(r.t) + 60 * 1000

// ---------- 실기록 재현: 직접 19:27 정상 흐름 ----------
test('19:27 직접 지시 정상 흐름: 접수→모델→도구→턴 종료→완료(커밋)→다음 승인 없음, 출처=직접(영수증)', (t) => {
  const d = env(t); const r = REAL.direct1927
  const p = realPrompt(r)
  writeTx(d, r.sid, fullTurn(r.sid, p, r.t, r.task, C40('a')))
  receipt(d, 'r1927', { task_id: r.task, session_id: r.sid, mode: 'direct', transport: 'local', prompt_sha: sha(labelText(r.task)), sent_at: '2026-12-15T10:27:02.000Z' })
  const out = LC.tick(opts(d, [r.sid]), T_END(r))
  assert.strictEqual(out.status, 'ok')
  const it = item(out, r.task)
  assert.deepStrictEqual([it.prompt_uuid, it.prompt_id, it.kind, it.provenance, it.transport], [r.uuid, r.promptId, 'assignment', 'direct', 'local'])
  assert.ok(it.model_start_at && it.tool_start_at)
  assert.deepStrictEqual([it.last_turn, it.completion, it.artifact, it.l2, it.next, it.phase], ['turn-ended', 'completed', 'commit-verified', 'not-recorded', 'no-next-approved', 'no-next-approved'])
})

// ---------- 실기록 재현: 자동 17:42 → 다음 작업 발송·착수 ----------
test('17:42 자동 배정 정상 흐름: RC 세션 시작 모양·영수증 auto/rc·완료→서명 연결 다음 작업→발송→실제 착수', (t) => {
  const d = env(t); const r = REAL.auto1742
  const p = realPrompt(r)
  writeTx(d, r.sid, [...autoPrelude(r.sid), ...fullTurn(r.sid, p, r.t, r.task, C40('b'))])
  receipt(d, 'r1742', { task_id: r.task, session_id: r.sid, mode: 'auto', transport: 'rc', prompt_sha: sha(labelText(r.task)), sent_at: '2026-12-15T08:41:43.900Z' })
  wjson(path.join(d.linksDir, 'MC-NEXT-1.json'), { predecessor_task_id: r.task, successor_request_id: 'MC-NEXT-1' })
  wjson(path.join(d.base, 'handoff/sent/MC-NEXT-1.json'), { request_id: 'MC-NEXT-1', nonce: 'n', at: '2026-12-15T08:42:10Z' })
  const o = opts(d, [r.sid])
  let it = item(LC.tick(o, T_END(r)), r.task)
  assert.deepStrictEqual([it.provenance, it.transport, it.phase, it.successor], ['auto', 'rc', 'dispatched-awaiting-start', 'MC-NEXT-1'])
  it = item(LC.tick(o, T_END(r) + 20 * 60 * 1000), r.task)
  assert.strictEqual(it.phase, 'dispatched-not-started') // 발송 후 시작 없음
  wjson(path.join(d.base, 'handoff/starts/MC-NEXT-1.json'), { request_id: 'MC-NEXT-1', at: '2026-12-15T09:05:00Z' })
  it = item(LC.tick(o, T_END(r) + 21 * 60 * 1000), r.task)
  assert.strictEqual(it.phase, 'next-started')
})

test('영수증 없음 = 출처 unknown(라벨·typed 만으로 자동/직접 추정 금지), 영수증 원문 불일치·발송이 접수보다 늦음도 unknown', (t) => {
  const d = env(t); const r = REAL.direct1927
  writeTx(d, r.sid, fullTurn(r.sid, realPrompt(r), r.t, r.task, C40('a')))
  let it = item(LC.tick(opts(d, [r.sid]), T_END(r)), r.task)
  assert.deepStrictEqual([it.provenance, it.provenance_reason], ['unknown', 'no-receipt'])
  receipt(d, 'x', { task_id: r.task, session_id: r.sid, mode: 'direct', transport: 'rc', prompt_sha: sha('other text'), sent_at: '2026-12-15T10:27:00Z' })
  it = item(LC.tick(opts(d, [r.sid]), T_END(r)), r.task)
  assert.deepStrictEqual([it.provenance, it.provenance_reason], ['unknown', 'receipt-prompt-mismatch'])
  receipt(d, 'x', { task_id: r.task, session_id: r.sid, mode: 'direct', transport: 'rc', prompt_sha: sha(labelText(r.task)), sent_at: '2026-12-15T10:30:00Z' })
  it = item(LC.tick(opts(d, [r.sid]), T_END(r)), r.task)
  assert.deepStrictEqual([it.provenance, it.provenance_reason], ['unknown', 'receipt-after-receive'])
})

test('일반 질문·서브에이전트/백그라운드 종료는 업무 완료가 아니다', (t) => {
  const d = env(t); const sid = uid(); const t0 = '2026-12-15T11:00:00.000Z'
  const g = prompt(sid, t0, 'what time is it? ' + RAW)
  const ga = asst(sid, at(t0, 1), g.uuid, [{ type: 'text', text: 'answer' }], 'end_turn'); const gs = summaryOf(sid, at(t0, 2), ga.uuid)
  const p = prompt(sid, at(t0, 10), labelText('MC-T1'))
  const a1 = asst(sid, at(t0, 11), p.uuid, [{ type: 'text', text: 'started background agent' }], 'end_turn'); const s1 = summaryOf(sid, at(t0, 12), a1.uuid)
  // 사이드체인(서브에이전트)이 표지를 내도 무시
  const side = { ...asst(sid, at(t0, 13), null, [{ type: 'text', text: `MAIA-TASK-END MC-T1 ${C40('a')}` }], 'end_turn'), isSidechain: true }
  const n = prompt(sid, at(t0, 20), '<task-notification>done</task-notification>', { origin: { kind: 'task-notification', producer: 'session-task' }, promptSource: 'system' })
  const na = asst(sid, at(t0, 21), n.uuid, [{ type: 'text', text: 'subagent finished' }], 'end_turn'); const ns = summaryOf(sid, at(t0, 22), na.uuid)
  writeTx(d, sid, [g, ga, gs, p, a1, s1, side, n, na, ns])
  const out = LC.tick(opts(d, [sid]), Date.parse(t0) + 60000)
  assert.strictEqual(out.items.length, 1)
  assert.strictEqual(out.general, 1)
  const it = item(out, 'MC-T1')
  assert.deepStrictEqual([it.completion, it.phase, it.notifications], ['none', 'turn-ended-no-completion', 1])
})

test('턴 끝 상태 구분: 중단·오류·한도·권한 대기·권한 거부·진행 중·미시작', (t) => {
  const d = env(t); const t0 = '2026-12-15T12:00:00.000Z'; const now = Date.parse(t0) + 60000
  const mk = (task, tail) => { const sid = uid(); const p = prompt(sid, t0, labelText(task)); writeTx(d, sid, [p, ...tail(sid, p)]); return sid }
  const sids = {
    interrupted: mk('T-INT', (s, p) => { const a = asst(s, at(t0, 1), p.uuid, [{ type: 'tool_use', id: 'tu1', name: 'Bash', input: {} }], 'tool_use'); return [a, rec(s, 'user', { timestamp: at(t0, 2), parentUuid: a.uuid, interruptedMessageId: 'msg_1', rowSource: 'harness', message: { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user for tool use]' }] } })] }),
    error: mk('T-ERR', (s, p) => [asst(s, at(t0, 1), p.uuid, [{ type: 'text', text: 'API Error' }], 'stop_sequence', { isApiErrorMessage: true, error: 'server_error', apiError: 'connection_failed' })]),
    limit: mk('T-LIM', (s, p) => [asst(s, at(t0, 1), p.uuid, [{ type: 'text', text: 'limit' }], 'stop_sequence', { isApiErrorMessage: true, error: 'rate_limit' })]),
    wait: mk('T-WAIT', (s, p) => [asst(s, at(t0, 1), p.uuid, [{ type: 'tool_use', id: 'tu2', name: 'Bash', input: {} }], 'tool_use')]),
    denied: mk('T-DEN', (s, p) => { const a = asst(s, at(t0, 1), p.uuid, [{ type: 'tool_use', id: 'tu3', name: 'Bash', input: {} }], 'tool_use'); return [a, toolRes(s, at(t0, 2), a.uuid, 'tu3', true, 'Permission to use Bash has been denied.')] }),
    progress: mk('T-PRG', (s, p) => { const a = asst(s, at(t0, 1), p.uuid, [{ type: 'tool_use', id: 'tu4', name: 'Bash', input: {} }], 'tool_use'); return [a, toolRes(s, at(t0, 2), a.uuid, 'tu4', false)] }),
    notStarted: mk('T-NS', () => []),
  }
  const out = LC.tick(opts(d, Object.values(sids)), now)
  const ph = Object.fromEntries(out.items.map((x) => [x.task_id, x.phase]))
  assert.deepStrictEqual(ph, { 'T-INT': 'interrupted', 'T-ERR': 'error', 'T-LIM': 'limit', 'T-WAIT': 'tool-or-permission-wait', 'T-DEN': 'permission-denied', 'T-PRG': 'in-progress', 'T-NS': 'received' })
  assert.strictEqual(item(out, 'T-PRG').tool_start_at, at(t0, 2))
  assert.strictEqual(item(out, 'T-DEN').tool_start_at, null) // 실패한 도구 결과는 착수가 아니다
})

test('오래된 기록: 생존 불명·무활동 30분 초과 = stale, 등록된 세션이 꺼짐 = interrupted-session-off, 살아 있으면 대기 유지', (t) => {
  const d = env(t); const t0 = '2026-12-15T12:00:00.000Z'; const sid = uid()
  const p = prompt(sid, t0, labelText('T-STALE')); writeTx(d, sid, [p, asst(sid, at(t0, 1), p.uuid, [{ type: 'tool_use', id: 'x', name: 'Bash', input: {} }], 'tool_use')])
  const late = Date.parse(t0) + 31 * 60 * 1000
  assert.strictEqual(item(LC.tick(opts(d, [sid]), late), 'T-STALE').phase, 'stale')
  wjson(path.join(d.regDir, '4242.json'), { pid: 4242, sessionId: sid, procStart: '777' })
  assert.strictEqual(item(LC.tick(opts(d, [sid], { procProbe: () => '777' }), late), 'T-STALE').phase, 'tool-or-permission-wait')
  assert.strictEqual(item(LC.tick(opts(d, [sid], { procProbe: () => null }), late), 'T-STALE').phase, 'interrupted-session-off')
})

test('중복 배정·중복 기록·누락(영수증만 있음)·순서 역전', (t) => {
  const d = env(t); const t0 = '2026-12-15T13:00:00.000Z'; const sid = uid()
  const p1 = prompt(sid, at(t0, 10), labelText('T-DUP')); const p2 = prompt(sid, at(t0, 5), labelText('T-DUP')) // 파일 순서상 뒤인데 시각이 앞섬
  writeTx(d, sid, [p1, p2])
  receipt(d, 'miss', { task_id: 'T-MISS', session_id: sid, mode: 'auto', transport: 'rc', prompt_sha: sha('x'), sent_at: t0 })
  const out = LC.tick(opts(d, [sid, sid]), Date.parse(t0) + 11 * 60 * 1000)
  const dups = out.items.filter((x) => x.task_id === 'T-DUP')
  assert.strictEqual(dups.length, 2)
  assert.deepStrictEqual(dups.map((x) => x.duplicate).sort(), ['duplicate-2-of-2', 'first-of-2'])
  assert.ok(dups.some((x) => x.phase === 'duplicate'))
  assert.ok(dups.some((x) => x.flags.includes('order-inverted')))
  assert.ok(out.issues.some((x) => x.issue === 'duplicate-record'))
  assert.ok(out.issues.some((x) => x.issue === 'dispatched-not-received' && x.task_id === 'T-MISS'))
})

test('파일 절단·교체·세션 재시작: 숨기지 않고 표시, 사라진 항목은 보존(source-lost)', (t) => {
  const d = env(t); const r = REAL.direct1927
  const recs = fullTurn(r.sid, realPrompt(r), r.t, r.task, C40('a'))
  const pad = Array.from({ length: 60 }, (_, i) => rec(r.sid, 'attachment', { timestamp: at(r.t, 6), attachment: { type: 'edited_text_file', n: i } }))
  writeTx(d, r.sid, [...recs, ...pad])
  wjson(path.join(d.regDir, '100.json'), { pid: 100, sessionId: r.sid, procStart: '1' })
  const o = opts(d, [r.sid], { procProbe: () => '1' })
  assert.strictEqual(LC.tick(o, T_END(r)).items.length, 1)
  writeTx(d, r.sid, [recs[0]].map((x) => ({ ...x, uuid: uid() })).slice(0, 0).concat([rec(r.sid, 'system', { timestamp: at(r.t, 9), subtype: 'informational' })])) // 크기 축소 + 원래 항목 사라짐
  let out = LC.tick(o, T_END(r))
  assert.ok(out.issues.some((x) => x.issue === 'transcript-truncated'))
  assert.ok(out.issues.some((x) => x.issue === 'item-source-lost' && x.task_id === r.task))
  // 교체(새 inode) + 다른 프로세스 세대
  const f = path.join(d.txDir, r.sid + '.jsonl'); fs.renameSync(f, f + '.old'); writeTx(d, r.sid, [...recs, ...pad])
  wjson(path.join(d.regDir, '100.json'), { pid: 100, sessionId: r.sid, procStart: '2' })
  out = LC.tick({ ...o, procProbe: () => '2' }, T_END(r))
  assert.ok(out.issues.some((x) => x.issue === 'transcript-replaced'))
  assert.ok(out.issues.some((x) => x.issue === 'session-restarted'))
  assert.strictEqual(item(out, r.task).phase, 'no-next-approved')
})

test('재시작 안전: 같은 원천 재판정은 새 사건 0건, 죽은 보유자 잠금은 인수, 살아 있는 보유자면 busy', (t) => {
  const d = env(t); const r = REAL.direct1927
  writeTx(d, r.sid, fullTurn(r.sid, realPrompt(r), r.t, r.task, C40('a')))
  const o = opts(d, [r.sid])
  const a = LC.tick(o, T_END(r)); assert.ok(a.events.length >= 1)
  const b = LC.tick(o, T_END(r) + 1000); assert.strictEqual(b.events.length, 0)
  const lines = fs.readFileSync(path.join(d.stateDir, 'events.jsonl'), 'utf8').trim().split('\n')
  assert.strictEqual(new Set(lines.map((l) => JSON.parse(l).event_id)).size, lines.length)
  fs.writeFileSync(path.join(d.stateDir, 'lifecycle.lock'), JSON.stringify({ pid: 2147483646, start: '1' })) // 죽은 pid
  assert.strictEqual(LC.tick(o, T_END(r) + 2000).status, 'ok')
  fs.writeFileSync(path.join(d.stateDir, 'lifecycle.lock'), JSON.stringify({ pid: process.pid, start: null })) // 살아 있는 보유자
  assert.strictEqual(LC.tick(o, T_END(r) + 3000).status, 'busy')
  fs.unlinkSync(path.join(d.stateDir, 'lifecycle.lock'))
})

test('L2·다음 작업 상태: 큐 원장 PASS/FAIL, 직접 항목 L2 메타 FAIL = verify-failed, 연결 2개 = 모호, 정지·보류·발사만', (t) => {
  const d = env(t); const t0 = '2026-12-15T14:00:00.000Z'; const sid = uid()
  const ch = (id, nonce, tt) => prompt(sid, tt, `<channel source="mc-queue" request="${id}">\nMAIA-HANDOFF ${id} ${nonce}\n${RAW}\n</channel>`, { origin: { kind: 'channel', server: 'mc-queue' }, promptSource: 'system', isMeta: true })
  const q1 = ch('MC-Q-1', 'nonce0001', t0)
  writeTx(d, sid, [...fullTurn(sid, q1, t0, 'MC-Q-1', C40('a')), ...fullTurn(sid, prompt(sid, at(t0, 30), labelText('MC-D-2')), at(t0, 30), 'MC-D-2', C40('b'))])
  wjson(path.join(d.base, 'handoff/sent/MC-Q-1.json'), { request_id: 'MC-Q-1', nonce: 'nonce0001', at: t0 })
  wjson(path.join(d.base, 'visible/completions/MC-Q-1.json'), { request_id: 'MC-Q-1', verdict: 'FAIL' })
  wjson(path.join(d.l2Dir, 'MC-D-2.json'), { task_id: 'MC-D-2', verdict: 'BLOCKER' })
  const now = Date.parse(t0) + 120000
  let out = LC.tick(opts(d, [sid]), now)
  assert.deepStrictEqual([item(out, 'MC-Q-1').provenance, item(out, 'MC-Q-1').transport, item(out, 'MC-Q-1').l2, item(out, 'MC-Q-1').phase], ['auto', 'channel', 'fail', 'verify-failed'])
  assert.deepStrictEqual([item(out, 'MC-D-2').l2, item(out, 'MC-D-2').phase], ['recorded-fail', 'verify-failed'])
  wjson(path.join(d.base, 'visible/completions/MC-Q-1.json'), { request_id: 'MC-Q-1', verdict: 'PASS' })
  fs.unlinkSync(path.join(d.l2Dir, 'MC-D-2.json'))
  wjson(path.join(d.linksDir, 'A.json'), { predecessor_task_id: 'MC-D-2', successor_request_id: 'A' })
  wjson(path.join(d.linksDir, 'B.json'), { predecessor_task_id: 'MC-D-2', successor_request_id: 'B' })
  wjson(path.join(d.linksDir, 'C.json'), { predecessor_task_id: 'MC-Q-1', successor_request_id: 'C' })
  out = LC.tick(opts(d, [sid]), now)
  assert.strictEqual(item(out, 'MC-D-2').phase, 'next-ambiguous')
  assert.strictEqual(item(out, 'MC-Q-1').phase, 'next-approved-not-dispatched')
  wjson(path.join(d.base, 'visible/auto/fired/C.json'), { at: t0 }); assert.strictEqual(item(LC.tick(opts(d, [sid]), now), 'MC-Q-1').phase, 'fired-not-sent')
  wjson(path.join(d.base, 'visible/auto/stops/C.json'), { reason: 'restart-before-dispatch', at: t0 }); assert.strictEqual(item(LC.tick(opts(d, [sid]), now), 'MC-Q-1').phase, 'next-stopped')
  // 서명 검증 포트가 거부하면 승인 아님
  out = LC.tick(opts(d, [sid], { verifyLink: () => ({ reason: 'link-sig-invalid' }) }), now)
  assert.strictEqual(item(out, 'MC-Q-1').phase, 'next-link-invalid')
})

test('관측 전용: 큐·승인·영수증 폴더는 그대로, 상태 폴더에 원문 없음', (t) => {
  const d = env(t); const r = REAL.auto1742
  writeTx(d, r.sid, [...autoPrelude(r.sid), ...fullTurn(r.sid, realPrompt(r), r.t, r.task, C40('b'))])
  wjson(path.join(d.linksDir, 'MC-NEXT-1.json'), { predecessor_task_id: r.task, successor_request_id: 'MC-NEXT-1' })
  const snap = (dir) => { const o = {}; const walk = (p) => { for (const n of fs.readdirSync(p)) { const f = path.join(p, n); const st = fs.statSync(f); if (st.isDirectory()) walk(f); else o[path.relative(dir, f)] = [st.size, st.mtimeMs] } }; walk(dir); return JSON.stringify(o) }
  const before = [d.base, path.dirname(d.linksDir), d.receiptsDir, d.txDir].map(snap)
  LC.tick(opts(d, [r.sid]), T_END(r)); LC.tick(opts(d, [r.sid]), T_END(r) + 1)
  assert.deepStrictEqual([d.base, path.dirname(d.linksDir), d.receiptsDir, d.txDir].map(snap), before)
  const all = []; const walk = (p) => { for (const n of fs.readdirSync(p)) { const f = path.join(p, n); fs.statSync(f).isDirectory() ? walk(f) : all.push(fs.readFileSync(f, 'utf8')) } }; walk(d.stateDir)
  assert.ok(all.length >= 3 && all.every((s) => !s.includes(RAW) && !s.includes('워렌 배정')))
})

test('감지기 건강(감지기 밖 read-only status): never-ran → ok → heartbeat-stale / behind / transcript-changed-unseen / last-tick-error / tick-stuck', (t) => {
  const d = env(t); const r = REAL.direct1927
  const so = { stateDir: d.stateDir, txDir: d.txDir, sessions: [r.sid] }
  assert.strictEqual(LC.status(so, Date.now()).health, 'never-ran')
  writeTx(d, r.sid, fullTurn(r.sid, realPrompt(r), r.t, r.task, C40('a')))
  const now = Date.now()
  LC.tick(opts(d, [r.sid]), now)
  const ok = LC.status(so, now + 1000); assert.strictEqual(ok.health, 'ok'); assert.strictEqual(ok.phases['no-next-approved'], 1)
  assert.strictEqual(LC.status(so, now + 6 * 60 * 1000).health, 'heartbeat-stale') // 감지기 정지
  const f = path.join(d.txDir, r.sid + '.jsonl')
  fs.appendFileSync(f, JSON.stringify(rec(r.sid, 'system', { timestamp: at(r.t, 99), subtype: 'informational' })) + '\n')
  fs.utimesSync(f, new Date(now - 10 * 60 * 1000), new Date(now - 10 * 60 * 1000))
  assert.strictEqual(LC.status(so, now + 1000).health, 'behind')
  fs.writeFileSync(f, '\n')
  assert.strictEqual(LC.status(so, now + 1000).health, 'transcript-changed-unseen')
  const hb = path.join(d.stateDir, 'heartbeat.json'); const h = JSON.parse(fs.readFileSync(hb, 'utf8'))
  fs.writeFileSync(hb, JSON.stringify({ ...h, state: 'error' })); assert.strictEqual(LC.status({ ...so, sessions: [] }, now + 1000).health, 'last-tick-error')
  fs.writeFileSync(hb, JSON.stringify({ ...h, state: 'running' })); assert.strictEqual(LC.status({ ...so, sessions: [] }, now + 6 * 60 * 1000).health, 'tick-stuck')
})

// ---------- 진입점(CLI) ----------
test('CLI 진입점: tick 기본 꺼짐, 켜면 대조·영속, status 종료 코드, receipt 는 sha 만', (t) => {
  const d = env(t); const r = REAL.direct1927
  writeTx(d, r.sid, fullTurn(r.sid, realPrompt(r), r.t, r.task, C40('a')))
  const cli = path.join(__dirname, 'lifecycle.cjs')
  const run = (args, envx, input) => spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8', env: { ...process.env, MAIA_LIFECYCLE_ENABLE: '', ...(envx || {}) }, input })
  const base = ['--state-dir', d.stateDir, '--tx-dir', d.txDir, '--session', r.sid, '--reg-dir', d.regDir, '--receipts-dir', d.receiptsDir, '--links-dir', d.linksDir]
  let x = run(['tick', ...base]); assert.strictEqual(x.status, 2); assert.strictEqual(JSON.parse(x.stdout).status, 'disabled')
  x = run(['status', '--state-dir', d.stateDir, '--tx-dir', d.txDir]); assert.strictEqual(x.status, 3); assert.strictEqual(JSON.parse(x.stdout).health, 'never-ran')
  // 영수증: 보낸 문구는 stdin 으로만, 출력에는 sha 만
  x = run(['receipt', '--task', r.task, '--session', r.sid, '--mode', 'direct', '--transport', 'rc'], null, labelText(r.task))
  assert.strictEqual(x.status, 0); const rc = JSON.parse(x.stdout); assert.strictEqual(rc.prompt_sha, sha(labelText(r.task))); assert.ok(!x.stdout.includes(RAW))
  fs.writeFileSync(path.join(d.receiptsDir, 'cli.json'), JSON.stringify({ ...rc, sent_at: '2026-12-15T10:27:00.000Z' }))
  x = run(['tick', ...base], { MAIA_LIFECYCLE_ENABLE: '1' }); assert.strictEqual(x.status, 0, x.stdout + x.stderr)
  const it = JSON.parse(x.stdout).items[0]
  assert.deepStrictEqual([it.task_id, it.provenance, it.transport, it.phase], [r.task, 'direct', 'rc', 'no-next-approved'])
  x = run(['status', '--state-dir', d.stateDir, '--tx-dir', d.txDir, '--session', r.sid]); assert.strictEqual(x.status, 0, x.stdout); assert.strictEqual(JSON.parse(x.stdout).health, 'ok')
})

test('큐 작업 완료 = 채널 완료 원장 PASS(그 턴 종료가 항목 범위 안일 때만), 범위 밖 uuid 면 불일치', (t) => {
  const d = env(t); const t0 = '2026-12-15T15:00:00.000Z'; const sid = uid()
  const q = prompt(sid, t0, `<channel source="mc-queue" request="MC-Q-9">\nMAIA-HANDOFF MC-Q-9 nonce0009\n${RAW}\n</channel>`, { origin: { kind: 'channel', server: 'mc-queue' }, promptSource: 'system', isMeta: true })
  const recs = fullTurn(sid, q, t0, 'MC-Q-9', C40('a'), { noMarker: true })
  writeTx(d, sid, recs)
  wjson(path.join(d.base, 'handoff/sent/MC-Q-9.json'), { request_id: 'MC-Q-9', nonce: 'nonce0009', at: t0 })
  wjson(path.join(d.base, 'visible/completions/MC-Q-9.json'), { request_id: 'MC-Q-9', verdict: 'PASS', done_at: at(t0, 5), evidence: { turn_end_uuid: recs[4].uuid } })
  let it = item(LC.tick(opts(d, [sid]), Date.parse(t0) + 60000), 'MC-Q-9')
  assert.deepStrictEqual([it.completion, it.artifact, it.l2, it.phase], ['completed', 'ledger-pass', 'pass', 'no-next-approved'])
  wjson(path.join(d.base, 'visible/completions/MC-Q-9.json'), { request_id: 'MC-Q-9', verdict: 'PASS', done_at: at(t0, 5), evidence: { turn_end_uuid: uid() } })
  it = item(LC.tick(opts(d, [sid]), Date.parse(t0) + 60000), 'MC-Q-9')
  assert.strictEqual(it.phase, 'completion-ledger-turn-mismatch')
})

test('중단 뒤 같은 작업 재지시 = resend(중복 아님), 진행 중에 같은 작업이 또 오면 중복', (t) => {
  const d = env(t); const t0 = '2026-12-15T16:00:00.000Z'; const sid = uid()
  const p1 = prompt(sid, t0, labelText('T-RS'))
  const a1 = asst(sid, at(t0, 1), p1.uuid, [{ type: 'tool_use', id: 'tu9', name: 'Bash', input: {} }], 'tool_use')
  const i1 = rec(sid, 'user', { timestamp: at(t0, 2), parentUuid: a1.uuid, interruptedMessageId: 'msg_9', rowSource: 'harness', message: { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user for tool use]' }] } })
  const p2 = prompt(sid, at(t0, 10), labelText('T-RS'))
  writeTx(d, sid, [p1, a1, i1, ...fullTurn(sid, p2, at(t0, 10), 'T-RS', C40('a'))])
  let out = LC.tick(opts(d, [sid]), Date.parse(t0) + 60000)
  const [x1, x2] = out.items.filter((x) => x.task_id === 'T-RS')
  assert.deepStrictEqual([x1.phase, x2.duplicate, x2.phase], ['interrupted', 'resend-after-interrupted', 'no-next-approved'])
  const sid2 = uid(); const q1 = prompt(sid2, t0, labelText('T-DP'))
  writeTx(d, sid2, [q1, asst(sid2, at(t0, 1), q1.uuid, [{ type: 'tool_use', id: 'tz', name: 'Bash', input: {} }], 'tool_use'), prompt(sid2, at(t0, 5), labelText('T-DP'))])
  out = LC.tick(opts(d, [sid2]), Date.parse(t0) + 60000)
  assert.strictEqual(out.items.filter((x) => x.task_id === 'T-DP')[1].phase, 'duplicate')
})
