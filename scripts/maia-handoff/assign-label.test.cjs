// node --test scripts/maia-handoff/assign-label.test.cjs — 워렌 배정 출처 표시가 정확히 한 번, 기존 표지·착수 증거·완료 신호와 충돌 없음.
'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const AL = require('./assign-label.cjs')
const H = require('./visible-handoff.cjs')
const C = require('./channel-delivery.cjs')
const W = require('./wake-adapter.cjs')

const ID = 'MC-LIVE-20261215T060639-6ae4c9'; const NONCE = 'ad0b0a94a38a'

test('규약: 첫 줄 = "[워렌 배정] <ID>", 정확히 한 번(재적용 멱등), 다른 ID 재라벨 거부, 잘못된 ID 거부', () => {
  assert.equal(AL.assignLabel(ID), `[워렌 배정] ${ID}`)
  const once = AL.withAssignLabel('본문', ID)
  assert.equal(once, `[워렌 배정] ${ID}\n본문`)
  assert.equal(AL.withAssignLabel(once, ID), once); assert.equal(AL.countLabels(AL.withAssignLabel(once, ID)), 1)
  assert.throws(() => AL.withAssignLabel(once, 'MC-OTHER-1'), /assign-label-conflict/)
  for (const bad of ['', 'a b', 'x\ny', '[워렌 배정]']) assert.throws(() => AL.assignLabel(bad), /assign-label-id/)
})

test('렌더러: 가시 전달 문구 첫 줄이 라벨, 표지 줄은 그대로 정확히 1개, 채널 본문 전체에도 라벨 1개', () => {
  const t = H.handoffText(ID, NONCE); const lines = t.split('\n')
  assert.equal(lines[0], `[워렌 배정] ${ID}`); assert.equal(lines[1], H.marker(ID, NONCE))
  assert.equal(lines.filter((l) => l.trim() === H.marker(ID, NONCE)).length, 1)
  for (const kind of Object.keys(C.VISIBLE_TASKS)) assert.equal(AL.countLabels(t + '\n' + C.VISIBLE_TASKS[kind](ID, NONCE)), 1)
  assert.ok(!t.includes(`[워렌 배정] ${H.marker(ID, NONCE)}`)) // 표지 줄과 합쳐지지 않음
})

test('종전 증거 경로 불변: 착수 증거(표지 줄 일치·중복 감지)는 라벨 유무와 무관', () => {
  const SID = 's1'; const CWD = H.ROUTES.MC_DESKTOP.cwd; const t = { session_id: SID, route: 'MC_DESKTOP' }; const now = Date.parse('2026-12-15T07:00:00Z')
  const u = (content) => ({ type: 'user', sessionId: SID, cwd: CWD, timestamp: '2026-12-15T07:00:01Z', message: { role: 'user', content } })
  const a = (text) => ({ type: 'assistant', sessionId: SID, cwd: CWD, timestamp: '2026-12-15T07:00:02Z', message: { content: [{ type: 'text', text }] } })
  assert.equal(H.startEvidence([u(H.handoffText(ID, NONCE)), a(H.ackOf(ID))], t, ID, NONCE, now).found, true)
  assert.equal(H.startEvidence([u(H.handoffText(ID, NONCE)), u(H.handoffText(ID, NONCE)), a(H.ackOf(ID))], t, ID, NONCE, now).reason, 'handoff-marker-duplicate')
  // 라벨만 있고 표지가 없으면 착수 아님(라벨은 아무것도 허가하지 않는다)
  assert.equal(H.startEvidence([u(AL.assignLabel(ID)), a(H.ackOf(ID))], t, ID, NONCE, now).reason, 'handoff-not-received')
})

test('GitHub 완료 신호에는 라벨 없음(형식이 거부)', () => {
  const id = 'MC-TASK_COMPLETED-0123456789abcdef'
  assert.ok(W.WAKE_RE.test(`MAIA-WAKE v1 ${id} 2026-12-15T07:00:00Z`))
  assert.ok(!W.WAKE_RE.test(`[워렌 배정] ${id}\nMAIA-WAKE v1 ${id} 2026-12-15T07:00:00Z`))
  assert.ok(!W.WAKE_RE.test(`[워렌 배정] MAIA-WAKE v1 ${id} 2026-12-15T07:00:00Z`))
  const fs = require('fs'); const path = require('path')
  for (const f of ['wake-adapter.cjs', 'wake-sender.cjs', 'wake-auto.cjs']) assert.ok(!fs.readFileSync(path.join(__dirname, f), 'utf8').includes('assign-label'), f)
})
