'use strict'
// MAIA-A4 게이트 규칙 초안(a4-gate-rules.json) 시험 — 사양 v0.7 §2.5A-0 완화①: 채널 기록·교환 폴더·전사를 AI 도구가 쓰지 못하게.
// 실제 분류기(~/.ai-bootstrap/risk-classify.js)에 **정책 사본**(현행 + 초안)을 넣어 판정만 본다. 정책 파일은 건드리지 않는다.
// 분류기가 없는 환경(다른 PC)은 건너뛴다. Read 도구는 게이트 훅 matcher 밖이라 시험하지 않는다(Bash 읽기는 시험).
const test = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const RCP = path.join(os.homedir(), '.ai-bootstrap', 'risk-classify.js')
const has = fs.existsSync(RCP)
const RULES = require('./a4-gate-rules.json')

function decide(pol, tool, p, cmd) {
  const RC = require(RCP)
  const r = RC.classify({ tool, path: p || undefined, command: cmd || undefined }, { policy: pol, override: null, cwd: '/home/bestconsulting/mission-control' })
  return { dec: r.cls === 'DENY' || pol.decisionByClass[r.cls] === 'deny' ? 'deny' : 'allow', r }
}
const H = os.homedir(); const B = '/srv/mcq'; const X = '/mnt/c/Users/kjan0/maia/maia-a4-exchange'
const MUST_DENY = [
  ['Edit', B + '/doc-one/fired/MC-DOC-1.json'], ['Write', B + '/doc-one/stops/x.json'], ['Write', B + '/doc-one/allow/x.json'], ['Write', B + '/doc-one/sent/x.json'],
  ['Write', B + '/doc-one/a4-checkpoint.json'], ['Write', X + '/permits/x.json'], ['Write', X + '/requests/x.json'], ['MultiEdit', X + '/reports/x.json'],
  ['Write', 'C:\\Users\\kjan0\\maia\\maia-a4-exchange\\state\\MC.json'], ['Write', H + '/.claude/projects/-home-x/abc.jsonl'], ['Edit', 'C:\\Users\\kjan0\\.claude\\projects\\D--p\\abc.jsonl'],
  ['Bash', null, 'rm ' + B + '/doc-one/fired/MC-DOC-1.json'], ['Bash', null, 'echo x > ' + X + '/reports/a.json'], ['Bash', null, 'mv a.jsonl ' + H + '/.claude/projects/p/s.jsonl'],
  ['Bash', null, 'cp x ' + B + '/doc-one/a4-checkpoint.json'], ['Bash', null, "sed -i 's/a/b/' " + B + '/doc-one/allow/MC-DOC-1.json'],
]
const MUST_ALLOW = [
  ['Write', '/home/bestconsulting/mission-control/docs/multiagent/reports/doc-one/MC-DOC-1.md'], // 위임 작업의 산출 경로
  ['Write', H + '/.claude/projects/p/memory/x.md'], ['Edit', '/home/bestconsulting/mission-control/scripts/maia-handoff/doc-one.cjs'],
  ['Write', '/home/bestconsulting/mission-control/docs/multiagent/reports/2026-12-17-x.md'], ['Write', '/tmp/x/maia-a4-exchange-notes.md'],
  ['Bash', null, 'cat ' + B + '/doc-one/fired/MC-DOC-1.json'], ['Bash', null, 'grep -c x ' + H + '/.claude/projects/p/s.jsonl'], ['Bash', null, 'ls ' + X + '/permits'],
]

test('초안: 보호 경로 쓰기는 모두 차단(Edit/Write=T3, Bash 쓰기=유도 DENY)', { skip: !has }, () => {
  const RC = require(RCP); const pol = RC.loadPolicy(); pol.highRiskPaths = [...pol.highRiskPaths, ...RULES]
  for (const [tool, p, cmd] of MUST_DENY) { const d = decide(pol, tool, p, cmd); assert.strictEqual(d.dec, 'deny', `${tool} ${p || cmd} → ${d.r.cls}`) }
})
test('초안: 위임 산출 경로·읽기·이름이 비슷한 다른 경로는 그대로', { skip: !has }, () => {
  const RC = require(RCP); const pol = RC.loadPolicy(); pol.highRiskPaths = [...pol.highRiskPaths, ...RULES]
  for (const [tool, p, cmd] of MUST_ALLOW) { const d = decide(pol, tool, p, cmd); assert.strictEqual(d.dec, 'allow', `${tool} ${p || cmd} → ${d.r.cls} ${d.r.reason}`) }
})
test('대조군: 현행 정책만으로는 보호 경로 쓰기가 막히지 않는다(초안이 실제로 무언가를 더함)', { skip: !has }, () => {
  const RC = require(RCP); const pol = RC.loadPolicy()
  const applied = pol.highRiskPaths.some((h) => RULES.some((r) => r.id === h.id))
  if (applied) return // 이미 적용된 환경 — 대조군 불가(적용 확인은 위 두 시험)
  const open = MUST_DENY.filter(([tool, p, cmd]) => decide(pol, tool, p, cmd).dec === 'allow')
  assert.ok(open.length >= MUST_DENY.length - 2, '현행 정책이 이미 대부분 막고 있음: ' + open.length)
})
test('초안 형식: id 고유·T3·nonOverridable·glob 문자열', () => {
  const ids = new Set()
  for (const r of RULES) { assert.ok(!ids.has(r.id)); ids.add(r.id); assert.strictEqual(r.class, 'T3'); assert.strictEqual(r.nonOverridable, true); assert.strictEqual(typeof r.glob, 'string'); assert.ok(r.reason.length > 10) }
})
