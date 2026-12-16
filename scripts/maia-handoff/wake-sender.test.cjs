// node --test scripts/maia-handoff/wake-sender.test.cjs — 모의 gh(주입)만. 실제 네트워크·gh 호출 없음.
'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs'); const os = require('os'); const path = require('path')
const { spawnSync, spawn } = require('child_process')
const B = require('./handoff-bus.cjs')
const S = require('./wake-sender.cjs')

const TMP = []
test.after(() => { for (const d of TMP) fs.rmSync(d, { recursive: true, force: true }) })
const tmp = (p) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), p)); TMP.push(d); return d }
function repo() {
  const d = tmp('wsend-repo-'); const g = (...a) => spawnSync('git', ['-C', d, ...a], { encoding: 'utf8' })
  g('init', '-q'); fs.writeFileSync(path.join(d, 'f'), d); g('add', 'f'); g('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '-m', 'c')
  return { dir: d, sha: g('rev-parse', 'HEAD').stdout.trim() }
}
const NOW = Date.parse('2026-12-15T06:00:00Z')
const AT = '2026-12-15T05:59:00Z'
function world() {
  const r = repo(); const root = tmp('wsend-root-'); const outbox = path.join(tmp('wsend-ob-'), 'ob')
  const ev = B.promoteCompletion({ project: 'MC', session_id: 's-live', task_id: 'MC-WAKE-1511', synthetic: false, commit: r.sha, evidence: ['tests passed'], at: AT }, r.dir).event
  assert.equal(B.writeEvent(root, 'live', ev).status, 'written')
  return { o: { repoDir: r.dir, handoffRoot: root, outbox }, ev, r, root }
}
const ON = { [S.ENABLE_ENV]: '1' }
const OK_USER = { login: 'kjan00-ai' }
const OK_REPO = { full_name: 'kjan00-ai/maia-wake', private: true }
const OK_PR = { number: 1, state: 'open', user: { login: 'kjan00-ai' }, base: { repo: { full_name: 'kjan00-ai/maia-wake' } } }
// 모의 gh: 원격 댓글 목록을 메모리에 둔다. postMode(n): ok | fail-before | lost(게시됐지만 응답 유실) | garbage
function fakeGh(over = {}) {
  const st = { remote: [], posts: 0, calls: [] }
  st.run = (args) => {
    st.calls.push(args)
    assert.equal(args[0], 'api'); assert.equal(args[1], '--hostname'); assert.equal(args[2], 'github.com')
    const a = args.slice(3)
    if (a[0] === 'user') return { status: 0, stdout: JSON.stringify(over.user || OK_USER) }
    if (a[0] === 'repos/kjan00-ai/maia-wake') return { status: 0, stdout: JSON.stringify(over.repo || OK_REPO) }
    if (a[0] === 'repos/kjan00-ai/maia-wake/pulls/1') return { status: 0, stdout: JSON.stringify(over.pr || OK_PR) }
    if (a[0] === '--paginate') { if (over.listFail) return { status: 1, stdout: '' }; return { status: 0, stdout: st.remote.map(c => JSON.stringify(c)).join('\n') } }
    if (a[0] === '-X' && a[1] === 'POST') {
      assert.equal(a[2], 'repos/kjan00-ai/maia-wake/issues/1/comments'); assert.equal(a[3], '-f'); assert.equal(a.length, 5) // 본문 1필드뿐
      const body = a[4].slice(5); st.posts++
      const m = typeof over.postMode === 'function' ? over.postMode(st.posts) : (over.postMode || 'ok')
      if (m === 'fail-before') return { status: 1, stdout: '', error: null }
      const c = { comment_id: 1000 + st.posts, body, created_at: AT, login: over.postAs || 'kjan00-ai', type: 'User' }
      st.remote.push(c)
      if (m === 'lost') return { status: null, stdout: '', error: 'ETIMEDOUT' }
      if (m === 'garbage') return { status: 0, stdout: '{"id":' }
      if (m === 'mismatch') return { status: 0, stdout: JSON.stringify({ id: c.comment_id, body: 'other', user: { login: c.login } }) }
      return { status: 0, stdout: JSON.stringify({ id: c.comment_id, body, user: { login: c.login } }) }
    }
    throw new Error('unexpected gh call ' + a.join(' '))
  }
  return st
}

test('기본 OFF: 환경변수 없으면 dry-run, gh 호출 0, 원장·원격 무변경', () => {
  const { o, ev } = world(); const gh = fakeGh()
  assert.deepEqual(S.scan(o, NOW).enqueued, [ev.event_id])
  for (const env of [{}, { [S.ENABLE_ENV]: 'true' }, { [S.ENABLE_ENV]: '1 ' }]) {
    const d = S.drain(o, NOW, { env, run: gh.run })
    assert.equal(d.status, 'dry-run'); assert.equal(d.results[0].would_send, `MAIA-WAKE v1 ${ev.event_id} ${AT}`) // 원본 완료 시각
  }
  assert.equal(gh.calls.length, 0)
  assert.equal(fs.readdirSync(path.join(S.outboxDir(o), 'ledger')).length, 0)
  assert.equal(S.status(o).pending.length, 1)
})

test('원천: 실제 기록·저장소 커밋 검증만, synthetic·다른 종류·없는 커밋·오래된 완료 제외, 재스캔 멱등', () => {
  const { o, ev, r, root } = world()
  const fake = B.makeEvent({ project: 'MC', session_id: 's-live', task_id: 'X1', kind: 'TASK_COMPLETED', commit: 'a'.repeat(40), evidence: ['x'], synthetic: false, key: ['a'.repeat(40)], at: AT })
  B.writeEvent(root, 'live', fake) // 저장소에 없는 커밋
  B.writeEvent(root, 'live', B.makeEvent({ project: 'MC', session_id: 's-live', task_id: 'X2', kind: 'STOP_SIGNAL', synthetic: false, at: AT }))
  const old = B.promoteCompletion({ project: 'MC', session_id: 's-old', task_id: 'X3', synthetic: false, commit: r.sha, evidence: ['ok'], at: '2026-12-13T00:00:00Z' }, r.dir).event
  B.writeEvent(root, 'live', old)
  B.writeEvent(root, 'test', B.promoteCompletion({ project: 'MC', session_id: 's-t', task_id: 'X4', synthetic: true, commit: r.sha, evidence: ['ok'], at: AT }, r.dir).event)
  const s1 = S.scan(o, NOW)
  assert.deepEqual(s1.enqueued, [ev.event_id]); assert.deepEqual(s1.stale, [old.event_id])
  assert.deepEqual(s1.skipped.map(x => x.reason), ['commit-not-in-repo'])
  assert.deepEqual(S.scan(o, NOW).enqueued, []) // 멱등
  const rec = JSON.parse(fs.readFileSync(path.join(S.outboxDir(o), 'pending', ev.event_id + '.json'), 'utf8'))
  assert.deepEqual(Object.keys(rec).sort(), ['enqueued_at', 'event_at', 'event_id', 'schema']) // ID·시각만
  assert.equal((fs.statSync(S.outboxDir(o)).mode & 0o777), 0o700)
})

test('켜짐: 대상 검증 후 한 줄 1건, 재실행은 전송·원격조회 없이 done', () => {
  const { o, ev } = world(); const gh = fakeGh(); S.scan(o, NOW)
  const d = S.drain(o, NOW, { env: ON, run: gh.run })
  assert.deepEqual(d.results, [{ event_id: ev.event_id, status: 'published', reason: undefined }])
  assert.equal(gh.posts, 1); assert.match(gh.remote[0].body, /^MAIA-WAKE v1 MC-TASK_COMPLETED-[0-9a-f]{16} \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/)
  assert.deepEqual(S.status(o).done, [ev.event_id]); assert.equal(S.status(o).ledger[ev.event_id].comment_id, 1001)
  S.scan(o, NOW); const n = gh.calls.length
  assert.equal(S.drain(o, NOW, { env: ON, run: gh.run }).status, 'idle'); assert.equal(gh.calls.length, n)
})

test('잘못된 대상: 계정·저장소명·공개·PR 번호·닫힘·PR 작성자·base 저장소 → 전송 0, 큐 보존', () => {
  for (const over of [
    { user: { login: 'other' } }, { repo: { ...OK_REPO, full_name: 'kjan00-ai/maia-wakeX' } }, { repo: { ...OK_REPO, private: false } },
    { pr: { ...OK_PR, number: 2 } }, { pr: { ...OK_PR, state: 'closed' } }, { pr: { ...OK_PR, user: { login: 'x' } } },
    { pr: { ...OK_PR, base: { repo: { full_name: 'x/y' } } } },
  ]) {
    const { o } = world(); const gh = fakeGh(over); S.scan(o, NOW)
    const d = S.drain(o, NOW, { env: ON, run: gh.run })
    assert.equal(d.status, 'blocked'); assert.match(d.reason, /^wrong-target:/); assert.equal(gh.posts, 0)
    assert.equal(S.status(o).pending.length, 1)
  }
  assert.equal(Object.isFrozen(S.TARGET), true)
})

test('응답 유실·응답 불명·게시 전 실패(재연결)·목록 실패·소진', () => {
  // 응답 유실 → 재실행은 원격 대조로 확정, 재게시 0
  for (const mode of ['lost', 'garbage', 'mismatch']) {
    const { o, ev } = world(); const gh = fakeGh({ postMode: mode }); S.scan(o, NOW)
    assert.equal(S.drain(o, NOW, { env: ON, run: gh.run }).results[0].status, 'pending')
    assert.deepEqual(S.drain(o, NOW, { env: ON, run: gh.run }).results[0], { event_id: ev.event_id, status: 'duplicate', reason: 'already-on-remote' })
    assert.equal(gh.posts, 1); assert.deepEqual(S.status(o).done, [ev.event_id])
  }
  // 다른 작성자의 같은 줄은 '이미 게시됨' 근거가 아니다
  { const { o, ev } = world(); const gh = fakeGh({ postMode: (n) => (n === 1 ? 'fail-before' : 'ok') }); S.scan(o, NOW)
    S.drain(o, NOW, { env: ON, run: gh.run }); gh.remote.push({ comment_id: 5, body: `MAIA-WAKE v1 ${ev.event_id} ${AT}`, created_at: AT, login: 'intruder', type: 'User' })
    assert.equal(S.drain(o, NOW, { env: ON, run: gh.run }).results[0].status, 'published'); assert.equal(gh.posts, 2) }
  // 게시 전 실패 → 재연결 후 1건
  { const { o } = world(); const gh = fakeGh({ postMode: (n) => (n === 1 ? 'fail-before' : 'ok') }); S.scan(o, NOW)
    assert.equal(S.drain(o, NOW, { env: ON, run: gh.run }).results[0].status, 'pending')
    assert.equal(S.drain(o, NOW, { env: ON, run: gh.run }).results[0].status, 'published'); assert.equal(gh.remote.length, 1) }
  // 목록 조회 실패 → 맹목 재전송 0
  { const { o } = world(); const gh = fakeGh({ postMode: 'fail-before' }); S.scan(o, NOW); S.drain(o, NOW, { env: ON, run: gh.run })
    const gh2 = fakeGh({ listFail: true }); gh2.remote = gh.remote
    assert.equal(S.drain(o, NOW, { env: ON, run: gh2.run }).results[0].reason, 'list-failed'); assert.equal(gh2.posts, 0) }
  // 2회 실패 → blocked 로 이동, 3번째 전송 없음
  { const { o, ev } = world(); const gh = fakeGh({ postMode: 'fail-before' }); S.scan(o, NOW)
    S.drain(o, NOW, { env: ON, run: gh.run }); S.drain(o, NOW, { env: ON, run: gh.run }); S.drain(o, NOW, { env: ON, run: gh.run })
    assert.equal(gh.posts, 2); assert.deepEqual(S.status(o).blocked, [ev.event_id]) }
  // 대상 확인 중 네트워크 실패 → 전송 0, 큐 보존
  { const { o } = world(); S.scan(o, NOW); let posts = 0
    const d = S.drain(o, NOW, { env: ON, run: (a) => { if (a[3] === '-X') posts++; return { status: null, stdout: '', error: 'ENOTFOUND' } } })
    assert.match(d.results[0].reason, /^target-check-failed/); assert.equal(posts, 0); assert.equal(S.status(o).pending.length, 1) }
})

test('stale 기준 = 원본 완료 시각: 늦은 첫 전송·늦은 재시도 차단, dry-run 은 이동 없음', () => {
  const LATE = Date.parse(AT) + 24 * 3600e3 + 1000 // 완료 +24h+1s (등록 NOW 기준으로는 아직 24h 안)
  // 늦은 첫 전송: 등록은 TTL 안, 처음 켠 시점이 완료+24h 초과 → gh 호출 0, blocked
  { const { o, ev } = world(); S.scan(o, NOW); const gh = fakeGh()
    const dr = S.drain(o, LATE, { env: {}, run: gh.run })
    assert.deepEqual(dr.results[0], { event_id: ev.event_id, status: 'dry-run', reason: 'source-expired', would_send: null }); assert.equal(S.status(o).pending.length, 1)
    const d = S.drain(o, LATE, { env: ON, run: gh.run })
    assert.deepEqual(d.results[0], { event_id: ev.event_id, status: 'expired', reason: 'source-expired', would_send: undefined })
    assert.equal(gh.calls.length, 0); assert.deepEqual(S.status(o).expired, [ev.event_id]); assert.deepEqual(S.status(o).blocked, []) }
  // 늦은 재시도: 첫 시도 NOW(실패) → 원장 first_at 기준으론 TTL 안이지만 완료+24h 초과 → 재시도 0
  { const { o, ev } = world(); S.scan(o, NOW); const gh = fakeGh({ postMode: 'fail-before' })
    S.drain(o, NOW, { env: ON, run: gh.run }); const n = gh.calls.length
    assert.equal(S.drain(o, LATE, { env: ON, run: gh.run }).results[0].reason, 'source-expired')
    assert.equal(gh.calls.length, n); assert.equal(gh.posts, 1); assert.deepEqual(S.status(o).expired, [ev.event_id]) }
  // 경계: 완료 +24h 정각은 허용
  { const { o } = world(); S.scan(o, NOW); const gh = fakeGh()
    assert.equal(S.drain(o, Date.parse(AT) + 24 * 3600e3, { env: ON, run: gh.run }).results[0].status, 'published') }
})

test('기존 발행 재게시 금지: 원장·outbox 소실 후 재등록돼도 첫 전송 전 원격 대조로 done, 목록 실패면 전송 0', () => {
  const { o, ev } = world(); S.scan(o, NOW); const gh = fakeGh()
  assert.equal(S.drain(o, NOW, { env: ON, run: gh.run }).results[0].status, 'published')
  assert.equal(gh.remote[0].body, `MAIA-WAKE v1 ${ev.event_id} ${AT}`) // 원격 줄 = ID + 원본 완료 시각
  fs.rmSync(S.outboxDir(o), { recursive: true }) // 로컬 상태 전부 소실
  assert.deepEqual(S.scan(o, NOW).enqueued, [ev.event_id])
  assert.deepEqual(S.drain(o, NOW, { env: ON, run: gh.run }).results[0], { event_id: ev.event_id, status: 'duplicate', reason: 'already-on-remote' })
  assert.equal(gh.posts, 1); assert.deepEqual(S.status(o).done, [ev.event_id])
  const { o: o2 } = world(); S.scan(o2, NOW); const g2 = fakeGh({ listFail: true })
  assert.equal(S.drain(o2, NOW, { env: ON, run: g2.run }).results[0].reason, 'list-failed'); assert.equal(g2.posts, 0); assert.equal(S.status(o2).pending.length, 1)
})

test('잠금: pid 가 재사용돼 시작 시각이 다르면 인수, 같으면 busy', () => {
  const { o } = world(); S.scan(o, NOW); const gh = fakeGh(); S.ensureDirs(o)
  const lock = path.join(S.outboxDir(o), 'drain.lock')
  fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, start: S.procStart(process.pid) }))
  assert.equal(S.drain(o, NOW, { env: ON, run: gh.run }).status, 'busy')
  fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, start: '1' })) // 같은 pid, 다른 프로세스(재사용)
  assert.equal(S.drain(o, NOW, { env: ON, run: gh.run }).status, 'sent'); assert.equal(gh.posts, 1)
})

test('원천 기록이 사라지면 전송하지 않고 blocked', () => {
  const { o, ev, root } = world(); S.scan(o, NOW)
  fs.unlinkSync(path.join(B.areaDir(root, 'live', 'MC'), 'events', ev.event_id + '.json'))
  const gh = fakeGh(); const d = S.drain(o, NOW, { env: ON, run: gh.run })
  assert.equal(d.results[0].reason, 'source-unverified'); assert.equal(gh.calls.length, 0)
})

test('HALT·살아있는 잠금 → 전송 0 / 죽은 잠금은 인수', () => {
  const { o } = world(); const gh = fakeGh(); S.scan(o, NOW)
  fs.writeFileSync(path.join(S.outboxDir(o), 'HALT'), '')
  assert.equal(S.drain(o, NOW, { env: ON, run: gh.run }).status, 'halted'); fs.unlinkSync(path.join(S.outboxDir(o), 'HALT'))
  const lock = path.join(S.outboxDir(o), 'drain.lock')
  fs.writeFileSync(lock, String(process.pid)) // 살아있는 보유자
  assert.equal(S.drain(o, NOW, { env: ON, run: gh.run }).status, 'busy'); assert.equal(gh.calls.length, 0)
  const dead = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' }).stdout
  fs.writeFileSync(lock, dead) // 죽은 보유자
  assert.equal(S.drain(o, NOW, { env: ON, run: gh.run }).status, 'sent'); assert.equal(gh.posts, 1); assert.equal(fs.existsSync(lock), false)
})

test('동시 실행: 두 프로세스가 동시에 drain → 원격 게시 정확히 1건', async () => {
  const { o, ev } = world(); S.scan(o, NOW)
  const remoteFile = path.join(tmp('wsend-remote-'), 'remote.jsonl'); fs.writeFileSync(remoteFile, '')
  const child = `
    const S = require(${JSON.stringify(path.join(__dirname, 'wake-sender.cjs'))}); const fs = require('fs')
    const rf = ${JSON.stringify(remoteFile)}; const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
    const run = (args) => { const a = args.slice(3)
      if (a[0] === 'user') return { status: 0, stdout: '{"login":"kjan00-ai"}' }
      if (a[0] === 'repos/kjan00-ai/maia-wake') return { status: 0, stdout: '{"full_name":"kjan00-ai/maia-wake","private":true}' }
      if (a[0] === 'repos/kjan00-ai/maia-wake/pulls/1') return { status: 0, stdout: '{"number":1,"state":"open","user":{"login":"kjan00-ai"},"base":{"repo":{"full_name":"kjan00-ai/maia-wake"}}}' }
      if (a[0] === '--paginate') return { status: 0, stdout: fs.readFileSync(rf, 'utf8') }
      sleep(300); const body = a[4].slice(5); fs.appendFileSync(rf, JSON.stringify({ comment_id: process.pid, body, login: 'kjan00-ai', type: 'User' }) + '\\n')
      return { status: 0, stdout: JSON.stringify({ id: process.pid, body, user: { login: 'kjan00-ai' } }) } }
    process.stdout.write(JSON.stringify(S.drain(${JSON.stringify(o)}, ${NOW}, { env: { ${S.ENABLE_ENV}: '1' }, run })))`
  const go = () => new Promise((res) => { const p = spawn(process.execPath, ['-e', child]); let out = ''; p.stdout.on('data', d => { out += d }); p.on('close', () => res(JSON.parse(out))) })
  const [a, b] = await Promise.all([go(), go()])
  const lines = fs.readFileSync(remoteFile, 'utf8').split('\n').filter(Boolean)
  assert.equal(lines.length, 1, JSON.stringify([a, b]))
  const st = [a.status, b.status].sort() // 한쪽만 전송, 다른 쪽은 잠금(busy) 또는 이미 비워진 큐(idle)
  assert.ok(st[1] === 'sent' && ['busy', 'idle'].includes(st[0]), JSON.stringify(st))
  assert.deepEqual(S.status(o).done, [ev.event_id])
})

test('정적: 셸 미사용·gh 만 호출·대상 상수 고정·환경으로 대상 변경 불가', () => {
  const src = fs.readFileSync(path.join(__dirname, 'wake-sender.cjs'), 'utf8')
  assert.ok(!/shell\s*:\s*true/.test(src)); assert.ok(!/\b(execSync|execFile|execFileSync)\(/.test(src)); assert.ok(!/(^|[^.\w])exec\(/m.test(src)); // 정규식 .exec( 는 허용 assert.ok(!/\bfetch\(/.test(src))
  assert.equal((src.match(/spawnSync\(/g) || []).length, 1); assert.ok(/spawnSync\('gh', args/.test(src))
  assert.ok(!/process\.env\[[^\]]*(REPO|PR|TARGET|AUTHOR)/i.test(src))
  assert.deepEqual({ ...S.TARGET }, { host: 'github.com', repo: 'kjan00-ai/maia-wake', pr: 1, author: 'kjan00-ai' })
})

// U26(사양 §4): 프로젝트별 일반화 — BC·SF 는 자기 기록만, 자기 outbox, MC 큐와 섞이지 않는다.
test('U26 프로젝트 일반화: BC 는 BC 완료만 큐에 넣고 MC 기록·큐와 분리, 모르는 프로젝트 거부', () => {
  const { o, ev, r, root } = world()
  const bc = B.promoteCompletion({ project: 'BC', session_id: 's-bc', task_id: 'BC-T1', synthetic: false, commit: r.sha, evidence: ['ok'], at: AT }, r.dir).event
  assert.equal(B.writeEvent(root, 'live', bc).status, 'written')
  const ob = path.join(tmp('wsend-bc-'), 'ob'); const oBC = { ...o, project: 'BC', outbox: ob }
  assert.deepEqual(S.scan(oBC, NOW).enqueued, [bc.event_id]) // MC 완료는 BC 큐로 오지 않는다
  assert.deepEqual(S.scan(o, NOW).enqueued, [ev.event_id]) // MC 는 기존 그대로
  const d = S.drain(oBC, NOW, { env: {} }); assert.equal(d.status, 'dry-run'); assert.deepEqual(d.results.map(x => x.event_id), [bc.event_id])
  assert.match(d.results[0].would_send, /^MAIA-WAKE v1 BC-TASK_COMPLETED-[0-9a-f]{16} /)
  fs.writeFileSync(path.join(ob, 'pending', ev.event_id + '.json'), '{}') // MC 파일이 BC 큐에 끼어도 처리 대상이 아니다
  assert.deepEqual(S.drain(oBC, NOW, { env: {} }).results.map(x => x.event_id), [bc.event_id])
  assert.equal(S.status(oBC).project, 'BC')
  assert.throws(() => S.scan({ ...o, project: 'XX' }, NOW), /project-unknown/)
  const saved = process.env[S.OUTBOX_ENV]; process.env[S.OUTBOX_ENV] = '/tmp/should-not-be-used'
  try { assert.match(S.outboxDir({ project: 'SF' }), /[\\/]\.maia[\\/]wake-outbox-sf$/); assert.equal(S.outboxDir({}), '/tmp/should-not-be-used') } finally { if (saved === undefined) delete process.env[S.OUTBOX_ENV]; else process.env[S.OUTBOX_ENV] = saved }
})

// 잠금 경합 회귀(2026-12-17 재현: 배타 생성 후 내용 쓰기 사이에 다른 프로세스가 빈 잠금을 치우고 둘 다 전송).
test('잠금: 보이는 순간 이미 내용이 완전하다(link 로만 생성), 임시 파일 남지 않음', () => {
  const o = { outbox: path.join(tmp('wsend-lk-'), 'ob') }; S.ensureDirs(o)
  const seen = []; const realLink = fs.linkSync; const realOpen = fs.openSync
  fs.linkSync = (a, b) => { seen.push(JSON.parse(fs.readFileSync(a, 'utf8'))); return realLink(a, b) }
  fs.openSync = (f, fl, m) => { if (String(f).endsWith('drain.lock') && fl === 'wx') throw new Error('lock-created-empty'); return realOpen(f, fl, m) }
  try {
    const rel = S.acquireLock(o); assert.ok(rel); assert.equal(seen.length, 1); assert.equal(seen[0].pid, process.pid)
    assert.equal(S.acquireLock(o), null) // 살아있는 보유자 = 다른 시도 불가
    assert.deepEqual(fs.readdirSync(S.outboxDir(o)).filter(n => n.includes('.tmp-')), [])
    rel(); assert.ok(!fs.existsSync(path.join(S.outboxDir(o), 'drain.lock')))
  } finally { fs.linkSync = realLink; fs.openSync = realOpen }
})
