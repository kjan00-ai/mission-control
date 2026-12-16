'use strict'
// 후보 목록 게시기 시험 — 모의 transport 만(원격 호출 없음). 사양 §3.2·§3.5-4, L2 수용분 3c777f2b·04515573.
const test = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const X = require('./delegation.cjs')
const CD = require('./candidates.cjs')
const CP = require('./cand-poster.cjs')
const { chain } = require('./fixtures/a4-test-signer.cjs')

const c = chain()
const dv = X.verifyDelegation(c.delegation(), { rootFpr: c.rootFpr, rev: X.verifyRevocations([], c.rootFpr, null), now: Date.now() })
const T0 = Date.parse('2026-12-17T04:00:00Z'); const TARGET = { repo: 'kjan00-ai/maia-wake', pr: 1 }
const listAt = (now, sig, subj) => CD.makeList({ signal_id: sig || 'MC-TASK_COMPLETED-0123456789abcdef', dv, head: 'a'.repeat(40), subjects: [{ kind: 'mc-doc-one-v1', subject_id: subj || 'MC_DESKTOP' }], now })
function world(apr) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'cpost-')); const af = path.join(d, 'approval.json')
  if (apr !== null) fs.writeFileSync(af, JSON.stringify({ schema: CP.APPROVAL_SCHEMA, scope: 'MAIA-CAND', target: TARGET, approved_at: '2026-12-17T00:00:00Z', expires_at: '2026-12-31T00:00:00Z', max_per_hour: 6, ...(apr || {}) }))
  const remote = []; const tr = { mode: 'ok', posts: 0, lists: 0,
    list() { tr.lists++; if (tr.mode === 'list-fail') throw new Error('x'); return remote.slice() },
    post(body) { tr.posts++; if (tr.mode === 'fail-before') throw Object.assign(new Error('x'), { code: 'ETIMEDOUT' }); remote.push({ comment_id: 900 + tr.posts, body, created_at: '2026-12-17T04:00:05Z' }); if (tr.mode === 'lost') throw Object.assign(new Error('x'), { code: 'ECONNRESET' }); return { comment_id: 900 + tr.posts } } }
  const post = (m, now, x) => CP.postList({ list: m.list, list_sha: m.list_sha, dir: path.join(d, 'posted'), approvalFile: af, target: TARGET, transport: tr, now: now || T0, ...(x || {}) })
  return { d, af, tr, remote, post }
}

test('승인 강제: 없음·범위·대상·14일 초과·만료·시작 전 → 게시 0', () => {
  const m = listAt(T0)
  const cases = [[null, 'approval-missing'], [{ scope: 'MAIA-WAKE' }, 'approval-scope'], [{ target: { repo: 'x/y', pr: 1 } }, 'approval-target'], [{ target: { repo: TARGET.repo, pr: 2 } }, 'approval-target'],
    [{ expires_at: '2027-01-01T00:00:01Z' }, 'approval-window'], [{ approved_at: '2026-12-01T00:00:00Z', expires_at: '2026-12-15T00:00:00Z' }, 'approval-expired'],
    [{ approved_at: '2026-12-17T05:00:00Z', expires_at: '2026-12-20T00:00:00Z' }, 'approval-not-yet'], [{ max_per_hour: 0 }, 'approval-rate'], [{ schema: 'x' }, 'approval-schema'], [{ approved_at: 5 }, 'approval-time']]
  for (const [apr, why] of cases) { const w = world(apr); assert.deepStrictEqual(w.post(m), { status: 'blocked', reason: why }, why); assert.strictEqual(w.tr.posts + w.tr.lists, 0) }
  const ok = world({ approved_at: '2026-12-03T04:00:00Z', expires_at: '2026-12-17T04:00:00Z' }); assert.strictEqual(ok.post(m).status, 'published') // 정확히 14일·만료 시각 정각 = 유효
})
test('게시 1회: 성공 후 재호출은 원격 조회 없이 duplicate, 만료 목록·해시 불일치 거부', () => {
  const w = world(); const m = listAt(T0)
  const r = w.post(m); assert.strictEqual(r.status, 'published'); assert.strictEqual(w.remote.length, 1); assert.ok(w.remote[0].body.startsWith('MAIA-CAND v1 '))
  assert.deepStrictEqual(w.post(m), { status: 'duplicate', reason: 'published' }); assert.strictEqual(w.tr.lists, 0); assert.strictEqual(w.tr.posts, 1)
  const m2 = listAt(T0, 'MC-TASK_COMPLETED-1111111111111111'); assert.deepStrictEqual(w.post(m2, T0 + 2 * 3600e3 + 1), { status: 'blocked', reason: 'list-expired' })
  assert.strictEqual(w.post({ ...m2, list_sha: 'f'.repeat(64) }).reason, 'list-sha')
})
test('응답 유실(3c777f2b): 게시됐는데 응답 없음 → 다음 실행은 원격 대조로 확정, 재게시 0', () => {
  const w = world(); const m = listAt(T0); w.tr.mode = 'lost'
  assert.deepStrictEqual(w.post(m), { status: 'pending', reason: 'post-failed' }); assert.strictEqual(w.remote.length, 1)
  w.tr.mode = 'ok'; assert.deepStrictEqual(w.post(m, T0 + 60e3), { status: 'duplicate', reason: 'already-on-remote' })
  assert.strictEqual(w.remote.length, 1); assert.strictEqual(w.tr.posts, 1)
  const rec = JSON.parse(fs.readFileSync(path.join(w.d, 'posted', m.list_sha + '.json'), 'utf8')); assert.deepStrictEqual([rec.status, rec.reconciled, rec.comment_id], ['published', true, 901])
})
test('게시 전 실패 → 대조 후 1회 재시도, 그다음 소진·목록 조회 실패는 보류', () => {
  const w = world(); const m = listAt(T0); w.tr.mode = 'fail-before'
  assert.strictEqual(w.post(m).reason, 'post-failed'); w.tr.mode = 'list-fail'; assert.deepStrictEqual(w.post(m, T0 + 1), { status: 'pending', reason: 'list-failed' }); assert.strictEqual(w.tr.posts, 1)
  w.tr.mode = 'fail-before'; assert.strictEqual(w.post(m, T0 + 2).reason, 'post-failed'); assert.strictEqual(w.tr.posts, 2)
  assert.deepStrictEqual(w.post(m, T0 + 3), { status: 'blocked', reason: 'retry-exhausted' }); assert.strictEqual(w.tr.posts, 2)
  const w2 = world(); w2.tr.mode = 'fail-before'; w2.post(m); w2.tr.mode = 'ok'; assert.strictEqual(w2.post(m, T0 + 5).status, 'published'); assert.strictEqual(w2.remote.length, 1)
})
test('시간당 상한(04515573): 6건 뒤 보류, 승인 상한이 더 작으면 그것, 1시간 뒤 재개, 실패 시도도 센다', () => {
  const w = world(); const ms = [...Array(7)].map((_, i) => listAt(T0, 'MC-TASK_COMPLETED-' + String(i).repeat(16).slice(0, 16)))
  for (let i = 0; i < 6; i++) assert.strictEqual(w.post(ms[i], T0 + i).status, 'published')
  assert.deepStrictEqual(w.post(ms[6], T0 + 10), { status: 'pending', reason: 'rate-limited' }); assert.strictEqual(w.tr.posts, 6)
  assert.strictEqual(w.post(ms[6], T0 + 3600e3 + 10).status, 'published')
  const w2 = world({ max_per_hour: 2 }); assert.strictEqual(w2.post(ms[0]).status, 'published'); assert.strictEqual(w2.post(ms[1]).status, 'published'); assert.strictEqual(w2.post(ms[2]).reason, 'rate-limited')
  const w3 = world({ max_per_hour: 99 }); for (let i = 0; i < 6; i++) w3.post(ms[i], T0 + i); assert.strictEqual(w3.post(ms[6], T0 + 9).reason, 'rate-limited') // 승인이 커도 6
  const w4 = world({ max_per_hour: 1 }); w4.tr.mode = 'fail-before'; w4.post(ms[0]); w4.tr.mode = 'ok'; assert.strictEqual(w4.post(ms[1], T0 + 1).reason, 'rate-limited')
  const w5 = world({ max_per_hour: 1 }); fs.mkdirSync(path.join(w5.d, 'posted')); fs.writeFileSync(path.join(w5.d, 'posted', 'e'.repeat(64) + '.json'), '{'); assert.strictEqual(w5.post(ms[0]).reason, 'rate-limited') // 읽을 수 없는 기록 = 게시로 셈
})
test('게시 문구 비밀 검사에 걸리면 거부, 원격 호출 0', () => {
  const w = world(); const m = listAt(T0); const bad = { ...m.list, cands: [{ candidate_id: 'C1', kind: 'mc-doc-one-v1', subject_id: 'ghp_' + 'A'.repeat(36) }] }
  const r = CP.postList({ list: bad, list_sha: CD.listSha(bad), dir: path.join(w.d, 'posted'), approvalFile: w.af, target: TARGET, transport: w.tr, now: T0 }); assert.match(r.reason, /^secret:/); assert.strictEqual(w.tr.posts + w.tr.lists, 0)
})

// 코드 L2 r1 반영 회귀
const LF = require('./lockfile.cjs')
test('L2: 재시도도 상한을 본다(1시간 전 실패 1 + 최근 6 → 재시도 보류), 고정 대상 강제, 잠금 중 보류, 손상 기록 보류', () => {
  const w = world(); const ms = [...Array(7)].map((_, i) => listAt(T0, 'MC-TASK_COMPLETED-' + String(i).repeat(16).slice(0, 16)))
  w.tr.mode = 'fail-before'; assert.strictEqual(w.post(ms[0], T0).reason, 'post-failed'); w.tr.mode = 'ok'
  for (let i = 1; i < 7; i++) assert.strictEqual(w.post(ms[i], T0 + 3600e3 + i).status, 'published')
  assert.deepStrictEqual(w.post(ms[0], T0 + 3600e3 + 100), { status: 'pending', reason: 'rate-limited' }); assert.strictEqual(w.tr.posts, 7)
  const t2 = world({ target: { repo: 'other/repo', pr: 99 } }); assert.strictEqual(CP.postList({ list: ms[0].list, list_sha: ms[0].list_sha, dir: path.join(t2.d, 'posted'), approvalFile: t2.af, target: { repo: 'other/repo', pr: 99 }, transport: t2.tr, now: T0 }).reason, 'target-not-fixed')
  const w3 = world(); fs.mkdirSync(path.join(w3.d, 'posted')); const rel = LF.acquire(path.join(w3.d, 'posted', 'post.lock'))
  try { assert.deepStrictEqual(w3.post(ms[0]), { status: 'pending', reason: 'busy' }); assert.strictEqual(w3.tr.posts + w3.tr.lists, 0) } finally { rel() }
  assert.strictEqual(w3.post(ms[0]).status, 'published')
  const w4 = world(); fs.mkdirSync(path.join(w4.d, 'posted')); fs.writeFileSync(path.join(w4.d, 'posted', ms[0].list_sha + '.json'), '')
  assert.deepStrictEqual(w4.post(ms[0]), { status: 'blocked', reason: 'rec-unreadable' }); assert.strictEqual(w4.tr.posts, 0)
})

// 코드 L2 r2 반영 회귀
test('L2 r2: 상한은 시도별 — 목록 A 실패 1 + 다른 목록 성공 5 뒤 A 재시도는 7번째 전송이라 보류', () => {
  const w = world(); const ms = [...Array(7)].map((_, i) => listAt(T0, 'MC-TASK_COMPLETED-' + String(i).repeat(16).slice(0, 16)))
  w.tr.mode = 'fail-before'; assert.strictEqual(w.post(ms[0], T0).reason, 'post-failed'); w.tr.mode = 'ok'
  for (let i = 1; i <= 5; i++) assert.strictEqual(w.post(ms[i], T0 + i).status, 'published')
  assert.deepStrictEqual(w.post(ms[0], T0 + 10), { status: 'pending', reason: 'rate-limited' }); assert.strictEqual(w.tr.posts, 6)
  assert.strictEqual(w.post(ms[0], T0 + 3600e3 + 1).status, 'published') // 1시간 지나 첫 시도가 빠지면 재개
})
test('L2 r2: 전송 순간 디스크 기록은 이미 sending·시도 +1(도중 종료돼도 다음은 원격 대조부터)', () => {
  const w = world(); const m = listAt(T0); const f = path.join(w.d, 'posted', m.list_sha + '.json'); const seen = []
  const realPost = w.tr.post; w.tr.post = (b) => { seen.push(JSON.parse(fs.readFileSync(f, 'utf8'))); return realPost(b) }
  w.post(m); assert.deepStrictEqual([seen[0].status, seen[0].attempts, seen[0].tries.length], ['sending', 1, 1])
})
test('L2 r3: 시도 시각 밀리초 보존(1시간 경계), 한 목록의 두 시도는 두 번으로 센다', () => {
  const w = world(); const ms = [...Array(8)].map((_, i) => listAt(T0, 'MC-TASK_COMPLETED-' + String(i).repeat(16).slice(0, 16)))
  for (let i = 0; i < 6; i++) assert.strictEqual(w.post(ms[i], T0 + 999).status, 'published')
  assert.deepStrictEqual(w.post(ms[6], T0 + 3600e3), { status: 'pending', reason: 'rate-limited' }) // 999ms 전송 → 정각+1h 에는 아직 1시간 안
  assert.strictEqual(w.post(ms[6], T0 + 3600e3 + 999).status, 'published')
  const w2 = world(); w2.tr.mode = 'fail-before'; w2.post(ms[0], T0); w2.post(ms[0], T0 + 1); w2.tr.mode = 'ok' // 한 목록 시도 2
  for (let i = 1; i <= 4; i++) assert.strictEqual(w2.post(ms[i], T0 + 10 + i).status, 'published') // 기록은 5개지만 시도는 6
  assert.deepStrictEqual(w2.post(ms[5], T0 + 20), { status: 'pending', reason: 'rate-limited' })
})
