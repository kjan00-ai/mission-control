'use strict'
// MC-PREFLIGHT-WIRE-2152 — 시험 시작 문장(선행 작업 배정) 기계 생성 + 입력 전 검사.
// 배경(MC-READ-2140-PRE 실측): 사람이 쓴 시작 문장에 완성된 완료 표지 `MAIA-TASK-END <ID> <커밋40>` 가 들어가
//   조정기가 `predecessor-marker-in-user-input` 으로 정당하게 정지했다(operator-preflight-2147/check-seed.cjs 독립 재현).
// 이 모듈은 그 재발을 입력 전에 막는다. 종료 판정(wake-auto.endEvidence·local-auto.predecessorEnd)·서명·재발송 방지·대표님 직접 지시 규칙은
//   바꾸지 않는다 — 읽기만 하고, 출력은 표준출력의 문장 한 벌뿐이다(파일·큐·세션 쓰기 0, 발송 0).
// 실패(입력 전, exit 1): 입력 형식 무효 · 커밋이 허용 저장소에 없음 · 문장에 완성된 완료 표지 · 발송 대상 세션 ≠ 지정 세션
//   · 이 작업 ID 를 선행으로 하는 유효 서명 연결(turn-end)이 정확히 1건이 아님 · 그 연결의 세션 ≠ 지정 세션 · 검사할 문장 ≠ 생성 문장.
const fs = require('fs')
const H = require('./visible-handoff.cjs')
const C = require('./channel-delivery.cjs')
const B = require('./handoff-bus.cjs')
const LA = require('./local-auto.cjs')
const RP = require('./route-profile.cjs').active

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
// 완성된 완료 표지: 공백·탭으로 이은 한 줄 형태(어느 ID·어느 커밋이든). 판정기(endEvidence)의 includes 보다 넓게 잡는다.
const MARKER_RE = /MAIA-TASK-END[ \t]+[A-Za-z0-9._-]+[ \t]+[a-f0-9]{40}(?![a-f0-9])/i

class SeedError extends Error { constructor(reason) { super(reason); this.reason = reason } }
const fail = (reason) => { throw new SeedError(reason) }

function checkInput(task, head) {
  if (!B.RE.task.test(task || '') || !B.RE.commit.test(head || '')) fail('invalid-seed-input')
}
// 문장 검사(순수): 완성된 완료 표지가 있으면 실패.
function checkText(text, task, head) {
  checkInput(task, head)
  if (typeof text !== 'string' || !text) fail('invalid-seed-text')
  if (MARKER_RE.test(text)) fail('completion-marker-in-input')
  return text
}
// 기계 생성: 표지 세 토막을 별도 줄로 두고 모델이 공백 하나로 잇게 한다 → 입력에는 완성된 표지가 존재하지 않는다.
function seedText(task, head) {
  checkInput(task, head)
  return checkText('[워렌 배정] [' + task + '] 승인된 읽기 시험의 준비 완료만 표시하세요. 도구 호출 없이 답변 한 줄을 작성하세요. 아래 세 줄을 공백 하나씩으로 이어 붙이고 따옴표나 코드블록은 붙이지 마세요.\nMAIA-TASK-END\n' + task + '\n' + head, task, head)
}

// 시험 범위 대조(읽기 전용). o = { task, head, session, base, approvalDir, trust, repos, nowMs }
function checkScope(o) {
  checkInput(o.task, o.head)
  if (!UUID_RE.test(o.session || '')) fail('invalid-session')
  const repos = Array.isArray(o.repos) && o.repos.length ? o.repos : [RP.cwd]
  if (!repos.some((r) => B.verifyCommit(r, o.head))) fail('head-not-verified')
  const t = H.readTarget(H.hpaths(o.base))
  if (t.err) fail('target-' + t.err.replace(/^target-/, ''))
  if (t.target.session_id !== o.session) fail('session-mismatch')
  const dir = LA.linksDir(o.approvalDir)
  let names; try { names = fs.readdirSync(dir).filter((n) => n.endsWith('.json')).sort() } catch (e) { fail('links-unreadable') }
  const mine = []
  for (const n of names) {
    const lr = LA.readLink(dir, n, o.trust, o.nowMs)
    if (lr.link && lr.link.predecessor_task_id === o.task) mine.push(lr.link)
  }
  if (!mine.length) fail('scope-no-valid-link')
  if (mine.length > 1) fail('scope-link-ambiguous')
  const k = mine[0]
  if (k.schema === LA.LINK2_SCHEMA && k.predecessor_kind !== 'turn-end') fail('scope-not-turn-end')
  if (k.session_id !== o.session) fail('scope-session-mismatch')
  return { successor_request_id: k.successor_request_id, link_sha: LA.linkSha(k) }
}

// 시작 문장 준비: 범위 대조 → 생성 → (주어진 경우) 검사할 문장이 생성 문장과 바이트 동일한지.
function prepare(o) {
  const scope = checkScope(o)
  const text = seedText(o.task, o.head)
  if (o.candidate !== undefined) { checkText(o.candidate, o.task, o.head); if (o.candidate !== text) fail('input-not-generated') }
  return { ok: true, text, scope }
}

function args(argv) {
  const o = {}; const repos = []
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]; const v = argv[i + 1]
    if (!a.startsWith('--') || v === undefined) fail('usage')
    if (a === '--repo') repos.push(v); else o[a.slice(2)] = v
    i++
  }
  if (repos.length) o.repos = repos
  return o
}
function main(argv, io) {
  try {
    const a = args(argv)
    for (const k of ['task', 'head', 'session', 'base', 'approval-dir', 'trust-key', 'trust-fpr']) if (!a[k]) fail('usage')
    const tr = C.loadTrust(a['trust-key'], a['trust-fpr'], a.base, a['approval-dir'])
    if (tr.err) fail(tr.err)
    const o = { task: a.task, head: a.head, session: a.session, base: a.base, approvalDir: a['approval-dir'], trust: tr.trust, repos: a.repos, nowMs: (io.now || Date.now)() } // io.now = 시험 주입(CLI 는 실제 시계)
    if (a.check) { try { o.candidate = fs.readFileSync(a.check, 'utf8') } catch (e) { fail('check-unreadable') } }
    const r = prepare(o)
    io.out(a.check ? 'SEED-OK ' + r.scope.successor_request_id : r.text)
    return 0
  } catch (e) {
    io.err('SEED-REFUSED ' + (e instanceof SeedError ? e.reason : 'internal'))
    return 1
  }
}
if (require.main === module) process.exitCode = main(process.argv.slice(2), { out: (s) => process.stdout.write(s + '\n'), err: (s) => process.stderr.write(s + '\n') })
module.exports = { MARKER_RE, SeedError, checkText, seedText, checkScope, prepare, main }
