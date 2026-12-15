#!/usr/bin/env node
'use strict'
// MC-QUEUE-CANDIDATE-0515 — 승인 작업 목록 → 검증된 Channels 발송 어댑터 → 같은 가시 세션의 시작·완료 증거. 후보(운영 미연결).
//   이 파일은 가시 MC_DESKTOP 세션이 개발 채널로 띄운 stdio MCP 서버(mc-queue)다. 세션의 자식 프로세스이므로 "발송자 = 대상 세션에 붙은 서버" 를 직접 확인할 수 있다.
//   한 바퀴 = visibleTick: 가시 전용 큐(<base>/visible/queue) 선택 → 별도 가시 승인 증거 대조 → visible-handoff.step(예약·선점·재발송 금지·대표님 우선).
//   chain-timer/standing-batch(시험 요약 승인 사슬)는 쓰지 않는다: 그 사슬은 plan.kind=mc-verify-summary-v1 만 통과시키므로 가시 작업의 승인이 될 수 없다(기존 승인 재사용 0).
//   가시 요청을 공용 큐(<base>/queue)에 두지 않는다: 일반 tick 이 예약 전의 요청을 kind-not-allowed 로 'rejected' 결과를 써서 소비하기 때문이다.
//   가시 승인 증거 = 대표님이 따로 두는 폴더(MC_QUEUE_VISIBLE_APPROVAL_DIR, 기본값 없음)의 <요청ID>.json. 이 모듈은 승인을 만들거나 고치지 않는다(읽기만).
//   승인 출처 = Ed25519 서명. 검증키는 서버 시작 시 별도 신뢰 경로(MC_QUEUE_VISIBLE_TRUST_KEY = 공개키 PEM 경로 + MC_QUEUE_VISIBLE_TRUST_FPR = 그 키의 SPKI sha256)에서
//   한 번만 읽어 고정한다. 승인·요청·큐·로그·메시지에 든 키는 쓰지 않는다. 신뢰 설정이 없거나 어긋나면 발송 0. ★운영 신뢰 설정(키 등록·env)은 별도 대표님 승인 사항.
//   step 포트: adapter(probe/deliver/verifyTarget/startEvidence), ownerGate, completion. l2Receipt 없음 → 계획 정책은 offline 고정(읽기 전용 존재 확인).
// 지키는 것:
//   - 발송 내용 = visible-handoff.handoffText(표지·ACK) + 소스에 고정된 읽기 전용 작업 문구(요청 kind 로 고름). 요청·로그·메시지의 내용은 문구에 들어가지 않는다(작업 ID·nonce 만).
//   - 연결 검증(probe, 발송 직전 재확인): MCP 초기화 완료 · 부모 프로세스의 세션 등록 파일(~/.claude/sessions/<ppid>.json)이 같은 uid·심링크 아님·procStart 가 /proc 와 일치(pid 재사용 차단)·interactive ·
//     세션 ID = 대표님이 둔 handoff-target.json 의 세션 ID · 이름 MC_DESKTOP · cwd mission-control · 살아 있는 MC_DESKTOP 세션이 정확히 하나 · 요청 kind 가 고정 읽기 전용 목록에 있음.
//   - 대표님 우선(ownerGate): 등록 상태가 정확히 'idle' 이고 트랜스크립트가 조용(마지막 대화가 도구 호출 없는 assistant, QUIET_MS 경과)일 때만. 그 밖(busy·권한 대기·입력 중·판정 불가) = 발송 0.
//   - 시작 증거: 검증 가능한 mc-queue 채널 user 레코드 1개(uuid)에 표지 줄 + 그 뒤 첫 모델 텍스트가 ACK/작업 ID. enqueue·blob 사본 무시, 다른 출처의 표지 = 증거 아님, 사이 대표님 입력 = superseded.
//   - 완료 증거(L2 와 분리, 기준 v2 = MC-OPS-L2-FIX-0743): DONE 줄만으로 완료 처리하지 않는다 — 같은 세션·같은 턴의 실제 최종 end_turn 메시지(턴 종료 표지로 확정)의
//     마지막 줄이 "MAIA-DONE <id> <nonce> PASS" 이고, 사양 도구 호출마다 연결된 성공 결과가 있고, 고정 파일 전부가 그 결과로 확인될 때만 PASS(completionOf 주석).
//     대표님 개입·다른 도구·도구 오류·결과 누락·도구 0·부분 확인 = PASS 아님 → 다음 작업 0. 턴 종료 불명 = 대기, 시간 초과 = 정지.
//   - 발송 앵커(READY, MC-OPS-CAND-0724): 발송 직전(선점 뒤·전송 전) 대상 세션 트랜스크립트의 dev/inode/크기(offset)·offset 앞 꼬리 해시를 visible/anchors/<id>.json 에
//     배타 기록한 뒤에만 전송한다. 이미 있으면 전송 0(훅·인스턴스 중복). 착수·완료 판정은 그 앵커 offset 뒤의 같은 inode 바이트만 본다 → 즉시 완료·늦은 감시·재시작에도
//     놓치지 않고, 앵커 이전 기록(재생)은 증거가 아니다. inode 교체·크기 축소·꼬리 해시 불일치(잘린/다시 쓴 로그) = 완료 판정 LOG-* → 정지.
//   - 완료 기록: visible/completions/<id>.json 배타 기록(한 번만 판정 — 재시작·중복 감시에도 같은 결과). 단계 시각(ready·sent·received·first_output·first_tool·done·detected) 포함.
//     완료가 COMPLETION_TIMEOUT_MS 안에 없으면 TIMEOUT 기록 → 정지. 다음 ID 는 앞 작업의 PASS 완료 기록(같은 세션·계획·nonce)이 있고, 계획이 require-l2 면
//     워렌 L2 영수증까지 확인된 뒤에만 같은 가시 채널 경로로 보낸다(다음 앵커에 앞 완료 기록 해시를 결속).
//   - ★ 워렌 깨우기: 지속 가능한 지원 경로가 없다(WARREN_WAKE.supported=false). 이 모듈은 워렌을 깨우거나 흉내내지 않는다.
//   - ★ L2 출처(0743): 영수증은 고정 L2 신뢰키 서명이 있어야 하고, 독립 출처 검증 경로가 없는 지금(L2_SOURCE.verified=false)은 require-l2 계획을 발송 전에 명시적 정지(사유 기록).
//   - 이미 남은 기록(0743): v1 앵커·완료 기록 = 강화 기준 전 → 정지(LEGACY-UNVERIFIED). v2 PASS 기록도 쓸 때마다 앵커 뒤 기록으로 재검증(자기 해시 ≠ 출처).
// 하지 않는 것: 프로세스 실행·네트워크·Claude 기동(headless 포함)·승인/요청/계획/포인터 생성·권한 중계·답장 도구·전역 설정 변경·워렌 깨우기.
const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const os = require('os')
const L = require('./live-runner.cjs')
const H = require('./visible-handoff.cjs')
const A = require('./autopilot.cjs')
const PX = require('../mc-channel-proof/adapter.cjs') // 9055421 에서 실측 검증된 범위 검사·대표님 입력·조용함 판정 재사용
const RP = require('./route-profile.cjs').active // MC-LOCAL-AIV-MD-1755: 경로 고정표의 한 줄(기본 MC_DESKTOP = 기존 값과 같음)

const SERVER = 'mc-queue'
const ROUTE = RP.route
const SB = require('./stop-hook-bridge.cjs') // MC-WIN-STOP-EVIDENCE-1910
const MC_CWD = RP.cwd // 이름은 그대로(대상 경로의 작업 폴더). MC 면 /home/bestconsulting/mission-control
const ENABLE_ENV = 'MC_QUEUE_CHANNEL_ENABLE'
const BASE_ENV = 'MC_QUEUE_BASE' // 기본값 없음: 명시해야만 돈다(운영 기준 폴더로 조용히 붙지 않게)
const APPROVAL_ENV = 'MC_QUEUE_VISIBLE_APPROVAL_DIR' // 기본값 없음: 없으면 가시 승인 없음 = 발송 0
const TRUST_KEY_ENV = 'MC_QUEUE_VISIBLE_TRUST_KEY' // 공개 검증키 PEM 경로(기본값 없음)
const L2_DIR_ENV = 'MC_QUEUE_VISIBLE_L2_DIR' // 워렌 L2 영수증 폴더(기본값 없음 — 없으면 require-l2 계획은 대기)
const TRUST_FPR_ENV = 'MC_QUEUE_VISIBLE_TRUST_FPR' // 그 키의 SPKI DER sha256(기본값 없음) — 파일이 바뀌면 지문이 어긋나 거부
const LIMITS = Object.freeze({ QUIET_MS: 10 * 1000, POLL_MS: 5000, MAX_REG_BYTES: 8192, CLOCK_TOL_MS: 5000,
  MAX_VFILE_BYTES: 2048, MAX_VLIST: 5000, MAX_VEVAL: 500, MAX_KEY_BYTES: 1024, MAX_APPROVAL_TTL_MS: 24 * 60 * 60 * 1000, APPROVAL_FUTURE_TOL_MS: 60 * 1000,
  COMPLETION_TIMEOUT_MS: 30 * 60 * 1000, ANCHOR_TAIL_BYTES: 4096, MAX_ANCHORED_BYTES: 16 * 1024 * 1024, L2_WINDOW_MS: 15 * 60 * 1000 })
const READ_ONLY_TOOLS = Object.freeze(['Read', 'Grep', 'Glob'])
// ---- 가시 세션 전용 작업 종류(headless 카탈로그와 분리) ----
// headless live-runner CATALOG 의 kind(예: mc-verify-summary-v1 = 시험 요약)는 이 경로에서 언제나 거부한다: 그 승인을 다른 작업(파일 존재 확인)의 승인으로 쓰지 않는다.
// 가시 kind 는 CATALOG 에 넣지 않는다(일반 tick 이 headless 로 실행하지 못하게). 사양은 아래 리터럴이 전부이며(다른 모듈 값을 참조하지 않음), 해시는 소스에 고정한다.
// 사양이 바뀌면 고정 해시와 달라져 그 kind 는 꺼진다(fail-closed) — 사양 변경 = 해시 갱신 = 새 승인.
const VISIBLE_SPECS = Object.freeze({
  'mc-visible-presence-v1': Object.freeze({
    schema: 'maia.mc-visible-task.v1', route: 'MC_DESKTOP', cwd: '/home/bestconsulting/mission-control',
    tools: Object.freeze(['Glob', 'Grep', 'Read']),
    files: Object.freeze(['autopilot.cjs', 'handoff-bus.cjs', 'next-link.cjs', 'slot-cli.cjs', 'slot-waiter.cjs', 'stall-reconcile.cjs', 'wake-adapter.cjs', 'live-runner.cjs', 'live-guard.cjs'].map((f) => 'scripts/maia-handoff/' + f)),
    ack: 'MAIA-ACK {ID}',
    done: 'MAIA-DONE {ID} {NONCE} {VERDICT}',
    template: '사전 승인된 MC 가시 세션 읽기 전용 파일 존재 확인 {ID} 입니다. {TOOLS} 만 쓰고 파일을 만들거나 바꾸지 말고 명령도 실행하지 마세요. ' +
      '{CWD} 에서 다음 파일이 모두 있는지 Glob 으로 확인하세요: {FILES}. ' +
      '첫 줄은 정확히 "{ACK}", 마지막 줄은 정확히 "{DONE_PASS}"(모두 있음) 또는 "{DONE_FAIL}" 로 끝내세요.',
  }),
  // MC-LOCAL-1458: 실제 MC(운영 cwd)에 이미 있는 git 추적 문서 4개(main·현재 브랜치 공통, 작은 문서)를 Read 로만 읽는 고정 작업. 도구 = Read 하나(존재 확인 kind 보다 좁다).
  'mc-docs-read-v1': Object.freeze({
    schema: 'maia.mc-visible-task.v1', route: 'MC_DESKTOP', cwd: '/home/bestconsulting/mission-control',
    tools: Object.freeze(['Read']),
    files: Object.freeze(['CONTRIBUTING.md', 'SECURITY.md', 'docs/cli-agent-control.md', 'docs/cli-integration.md']),
    ack: 'MAIA-ACK {ID}',
    done: 'MAIA-DONE {ID} {NONCE} {VERDICT}',
    template: '사전 승인된 MC 가시 세션 읽기 전용 문서 확인 {ID} 입니다. {TOOLS} 만 쓰고 파일을 만들거나 바꾸지 말고 명령도 실행하지 마세요. ' +
      '{CWD} 의 다음 추적 문서를 각각 Read 로 한 번씩 읽으세요(내용 요약·인용 없이): {FILES}. ' +
      '첫 줄은 정확히 "{ACK}", 마지막 줄은 정확히 "{DONE_PASS}"(모두 읽음) 또는 "{DONE_FAIL}" 로 끝내세요.',
  }),
  // MC-LOCAL-AIV-MD-1755: AIV·MD 실제 Windows 작업 폴더의 git 추적 파일 2개씩을 Read 로만 읽는 고정 작업(대표님 지정 시험 allowlist). 경로·도구·문구는 리터럴이며
  //   그 경로(route)로 기동한 서버에서만 켜진다(visibleKindOk 가 활성 경로와 사양의 route·cwd 를 대조).
  'aiv-docs-read-v1': Object.freeze({
    schema: 'maia.mc-visible-task.v1', route: 'AIV_DESKTOP', cwd: 'D:\\Projects\\Ai-Insight\\AIV-SYSTEM',
    tools: Object.freeze(['Read']),
    files: Object.freeze(['docs\\README_CLAUDE_CODE.md', 'docs\\RIGHTS_REGISTER.md']),
    ack: 'MAIA-ACK {ID}',
    done: 'MAIA-DONE {ID} {NONCE} {VERDICT}',
    template: '사전 승인된 AIV 가시 세션 읽기 전용 문서 확인 {ID} 입니다. {TOOLS} 만 쓰고 파일을 만들거나 바꾸지 말고 명령도 실행하지 마세요. ' +
      '{CWD} 의 다음 추적 문서를 각각 Read 로 한 번씩 읽으세요(내용 요약·인용 없이): {FILES}. ' +
      '첫 줄은 정확히 "{ACK}", 마지막 줄은 정확히 "{DONE_PASS}"(모두 읽음) 또는 "{DONE_FAIL}" 로 끝내세요.',
  }),
  'md-docs-read-v1': Object.freeze({
    schema: 'maia.mc-visible-task.v1', route: 'MD_DESKTOP', cwd: 'D:\\Projects\\Ai-Insight\\ModuCare',
    tools: Object.freeze(['Read']),
    files: Object.freeze(['package.json', 'apps\\api\\package.json']),
    ack: 'MAIA-ACK {ID}',
    done: 'MAIA-DONE {ID} {NONCE} {VERDICT}',
    template: '사전 승인된 MD 가시 세션 읽기 전용 문서 확인 {ID} 입니다. {TOOLS} 만 쓰고 파일을 만들거나 바꾸지 말고 명령도 실행하지 마세요. ' +
      '{CWD} 의 다음 추적 문서를 각각 Read 로 한 번씩 읽으세요(내용 요약·인용 없이): {FILES}. ' +
      '첫 줄은 정확히 "{ACK}", 마지막 줄은 정확히 "{DONE_PASS}"(모두 읽음) 또는 "{DONE_FAIL}" 로 끝내세요.',
  }),
  // MAIA-ALLROUTES-2310: BC·SF 실제 Windows 작업 폴더의 git 추적 문서 2개씩(작은 문서)을 Read 로만 읽는 고정 작업. AIV·MD 와 같은 형식·같은 판정.
  'bc-docs-read-v1': Object.freeze({
    schema: 'maia.mc-visible-task.v1', route: 'BC_DESKTOP', cwd: 'D:\\Projects\\Ai-Insight\\best-consulting-hp',
    tools: Object.freeze(['Read']),
    files: Object.freeze(['README.md', 'docs\\00_Instructions\\00_Project_Instructions.md']),
    ack: 'MAIA-ACK {ID}',
    done: 'MAIA-DONE {ID} {NONCE} {VERDICT}',
    template: '사전 승인된 BC 가시 세션 읽기 전용 문서 확인 {ID} 입니다. {TOOLS} 만 쓰고 파일을 만들거나 바꾸지 말고 명령도 실행하지 마세요. ' +
      '{CWD} 의 다음 추적 문서를 각각 Read 로 한 번씩 읽으세요(내용 요약·인용 없이): {FILES}. ' +
      '첫 줄은 정확히 "{ACK}", 마지막 줄은 정확히 "{DONE_PASS}"(모두 읽음) 또는 "{DONE_FAIL}" 로 끝내세요.',
  }),
  'sf-docs-read-v1': Object.freeze({
    schema: 'maia.mc-visible-task.v1', route: 'SF_DESKTOP', cwd: 'D:\\Projects\\Ai-Insight\\StarFollow',
    tools: Object.freeze(['Read']),
    files: Object.freeze(['README.md', 'CLAUDE.md']),
    ack: 'MAIA-ACK {ID}',
    done: 'MAIA-DONE {ID} {NONCE} {VERDICT}',
    template: '사전 승인된 SF 가시 세션 읽기 전용 문서 확인 {ID} 입니다. {TOOLS} 만 쓰고 파일을 만들거나 바꾸지 말고 명령도 실행하지 마세요. ' +
      '{CWD} 의 다음 추적 문서를 각각 Read 로 한 번씩 읽으세요(내용 요약·인용 없이): {FILES}. ' +
      '첫 줄은 정확히 "{ACK}", 마지막 줄은 정확히 "{DONE_PASS}"(모두 읽음) 또는 "{DONE_FAIL}" 로 끝내세요.',
  }),
})
const VISIBLE_SPEC_PINNED = Object.freeze({ 'mc-visible-presence-v1': '6f5890220b7cbf280bbf2ee16447d30ba7d82ebd5cae8f9b196949070ad5f12f', 'mc-docs-read-v1': 'b3a28e7f247b1e68c9e65726244b5f21ef9beb7fde01605d04e16411a8bc5763', 'aiv-docs-read-v1': '7f3b7eeab2d6e682d8f5eaf1e6d7233086ac8e78973628a3007ee147ae0db89a', 'md-docs-read-v1': '8dba22ae2224159a5d51d4152a572666d601226611e118f39996a644294c4a0c' , 'bc-docs-read-v1': '06e371f873860a631c13c00e6ac1f319ba4d7f54d9dc45b2c161b8eabe84a99b', 'sf-docs-read-v1': '47b467d6ab3cab2e776c0d7032ebf961d1e47635d048955b4428df71bf4685b3' })
// 가시 kind 별 L2 정책(이 표에 없는 kind = require-l2). 읽기 전용 존재 확인은 무변경 저위험 → offline.
const VISIBLE_L2_POLICY = Object.freeze({ 'mc-visible-presence-v1': 'offline-low-risk-no-change', 'mc-docs-read-v1': 'offline-low-risk-no-change', 'aiv-docs-read-v1': 'offline-low-risk-no-change', 'md-docs-read-v1': 'offline-low-risk-no-change', 'bc-docs-read-v1': 'offline-low-risk-no-change', 'sf-docs-read-v1': 'offline-low-risk-no-change' })
// 워렌 깨우기 지원 경로: 없다(설계 docs/multiagent/designs/2026-12-13-warren-wake-trigger-design.md — 비공개 저장소·워렌 자동화 등록·같은 계정 발화 미실측, 승인 A·B 전).
const WARREN_WAKE = Object.freeze({ supported: false, reason: 'no-sustainable-warren-wake-path' })
const fillT = (t, m) => Object.keys(m).reduce((s, k) => s.split('{' + k + '}').join(m[k]), t)
// 도메인 분리 해시: headless specSha({id,...CATALOG}) 와 같은 값이 나올 수 없다
const visibleSpecSha = (kind) => (Object.prototype.hasOwnProperty.call(VISIBLE_SPECS, kind) ? crypto.createHash('sha256').update(JSON.stringify({ domain: 'maia.mc-visible-spec-digest.v1', id: kind, ...VISIBLE_SPECS[kind] })).digest('hex') : null)
// 사용 가능한 가시 kind: 고정 해시 일치 · headless 카탈로그와 겹치지 않음 · 도구 ⊆ 읽기 전용 · 경로/대상 고정
const visibleKindOk = (kind) => {
  const s = Object.prototype.hasOwnProperty.call(VISIBLE_SPECS, kind) ? VISIBLE_SPECS[kind] : null
  return !!s && !Object.prototype.hasOwnProperty.call(L.CATALOG, kind) && VISIBLE_SPEC_PINNED[kind] === visibleSpecSha(kind) &&
    s.route === ROUTE && s.cwd === MC_CWD && s.tools.every((t) => READ_ONLY_TOOLS.includes(t)) &&
    s.ack === VISIBLE_SPECS['mc-visible-presence-v1'].ack && s.done === VISIBLE_SPECS['mc-visible-presence-v1'].done // 판정기(doneLine)가 쓰는 표지 형식과 같아야 한다
}
function doneLine(id, nonce, verdict) { return fillT(VISIBLE_SPECS['mc-visible-presence-v1'].done, { ID: id, NONCE: nonce, VERDICT: verdict }) }
// 요청 kind → 발송 문구(사양에서만 만든다). 사용 불가 kind 는 함수가 없다.
const VISIBLE_TASKS = Object.freeze(Object.fromEntries(Object.keys(VISIBLE_SPECS).filter(visibleKindOk).map((kind) => [kind, (id, nonce) => {
  const s = VISIBLE_SPECS[kind]; const d = (v) => fillT(s.done, { ID: id, NONCE: nonce, VERDICT: v })
  return fillT(s.template, { ID: id, TOOLS: s.tools.join('·'), CWD: s.cwd, FILES: s.files.join(', '), ACK: fillT(s.ack, { ID: id }), DONE_PASS: d('PASS'), DONE_FAIL: d('FAIL') })
}])))
const isObj = (x) => !!x && typeof x === 'object' && !Array.isArray(x)
const own = (o, k) => Object.prototype.hasOwnProperty.call(o, k)
const textOf = (c) => (typeof c === 'string' ? c : Array.isArray(c) ? c.filter((x) => x && x.type === 'text' && typeof x.text === 'string').map((x) => x.text).join('\n') : '')
const toolUses = (e) => (isObj(e.message) && Array.isArray(e.message.content) ? e.message.content.filter((x) => x && x.type === 'tool_use') : [])

// ---- 가시 요청·승인·계획 기록(공용 live-runner 요청 형식과 분리) ----
const VREQ_SCHEMA = 'maia.mc-visible-request.v1'
const VREQ_FIELDS = Object.freeze(['created_at', 'expires_at', 'kind', 'project', 'request_id', 'request_sha', 'schema', 'spec_sha'])
const VAPP_SCHEMA = 'maia.mc-visible-approval.v1'
const VAPP_FIELDS = Object.freeze(['approved_at', 'expires_at', 'key_fpr', 'kind', 'project', 'request_id', 'request_sha', 'route', 'schema', 'session_id', 'sig', 'spec_sha'])
const VPLAN_SCHEMA = 'maia.mc-visible-plan.v1'
const VPLAN_FIELDS = Object.freeze(['at', 'jobs', 'plan_sha', 'policy', 'schema'])
const VJOB_FIELDS = Object.freeze(['approval_sha', 'request_id', 'request_sha', 'seq'])
const HEX64 = /^[0-9a-f]{64}$/
const dsha = (domain, v) => crypto.createHash('sha256').update(JSON.stringify({ domain, v })).digest('hex')
const fieldsSha = (domain, fields, selfKey, r) => dsha(domain, fields.filter((k) => k !== selfKey).map((k) => [k, r[k]]))
const vreqSha = (r) => fieldsSha('maia.mc-visible-request-digest.v1', VREQ_FIELDS, 'request_sha', r)
// 서명 대상: sig 를 뺀 모든 필드(요청 ID·종류·사양/요청 해시·프로젝트·경로·세션·기간·키 지문) — 도메인 분리
const vappPayload = (a) => Buffer.from(JSON.stringify({ domain: 'maia.mc-visible-approval-sig.v1', v: VAPP_FIELDS.filter((k) => k !== 'sig').map((k) => [k, a[k]]) }), 'utf8')
// 계획 결속용 승인 지문(서명 포함 전체)
const vappSha = (a) => fieldsSha('maia.mc-visible-approval-digest.v1', VAPP_FIELDS, null, a)
const spkiFpr = (key) => crypto.createHash('sha256').update(key.export({ type: 'spki', format: 'der' })).digest('hex')
const vplanSha = (pl) => dsha('maia.mc-visible-plan-digest.v1', { policy: pl.policy, jobs: pl.jobs.map((j) => VJOB_FIELDS.map((k) => [k, j[k]])) })
const keysIs = (x, list) => isObj(x) && Object.keys(x).sort().join() === list.slice().sort().join()
const vpaths = (base) => { const v = path.join(base, 'visible'); return { queue: path.join(v, 'queue'), plans: path.join(v, 'plans'), closed: path.join(v, 'closed'), anchors: path.join(v, 'anchors'), completions: path.join(v, 'completions') } }
const realOr = (x) => { try { return fs.realpathSync(x) } catch (e) { return null } }
const inside = RP.inside // posix = 기존과 같음, win32 = 대소문자 무시
const ts = (x) => (typeof x === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(x) ? Date.parse(x) : NaN)
// 신뢰 파일 읽기: 정규 파일·심링크 아님·같은 uid·그룹/기타 쓰기 금지·크기 상한. { raw } | { missing } | { err }
function readTrusted(file, max) {
  let fd = null
  try {
    fd = RP.openNoFollow(file)
    const st = fs.fstatSync(fd)
    if (!st.isFile() || st.size > max || !RP.trustedStat(st)) return { err: true }
    return { raw: fs.readFileSync(fd, 'utf8') }
  } catch (e) { return e.code === 'ENOENT' ? { missing: true } : { err: true } } finally { if (fd != null) try { fs.closeSync(fd) } catch (e) {} }
}
const parseObj = (raw) => { try { const j = JSON.parse(raw); return isObj(j) ? j : null } catch (e) { return null } }
// 승인 폴더: 절대 경로·심링크 아닌 디렉터리·같은 uid·그룹/기타 쓰기 금지·사슬 기준 폴더와 MC 작업 폴더 밖(사슬·세션이 늘 쓰는 곳에 승인이 섞이지 않게)
function approvalDirErr(dir, base) {
  if (typeof dir !== 'string' || !dir) return 'visible-approval-missing'
  if (!path.isAbsolute(dir)) return 'approval-dir-invalid'
  let st; try { st = fs.lstatSync(dir) } catch (e) { return 'approval-dir-missing' }
  if (st.isSymbolicLink() || !st.isDirectory() || !RP.trustedStat(st)) return 'approval-dir-untrusted'
  const rd = realOr(dir)
  if (inside(rd, realOr(base)) || inside(rd, realOr(MC_CWD))) return 'approval-dir-in-writable-scope'
  return null
}
// 신뢰 검증키(서버 시작 시 1회): { trust:{ key, fpr } } | { err }. 경로는 절대·정규 파일·심링크 아님·같은 uid·g/o 쓰기 금지·
// 기준 폴더·MC 작업 폴더·승인 폴더 밖. 지문은 호출자(env)가 따로 준 값과 정확히 같아야 한다.
function loadTrust(keyPath, fpr, base, approvalDir) {
  if (typeof keyPath !== 'string' || !keyPath || typeof fpr !== 'string' || !fpr) return { err: 'visible-trust-missing' }
  if (!path.isAbsolute(keyPath) || !HEX64.test(fpr)) return { err: 'trust-config-invalid' }
  const rk = realOr(path.dirname(keyPath))
  if (inside(rk, realOr(base)) || inside(rk, realOr(MC_CWD)) || (approvalDir && inside(rk, realOr(approvalDir)))) return { err: 'trust-key-in-writable-scope' }
  const r = readTrusted(keyPath, LIMITS.MAX_KEY_BYTES); if (r.missing) return { err: 'trust-key-missing' }; if (r.err) return { err: 'trust-key-untrusted' }
  let key; try { key = crypto.createPublicKey(r.raw) } catch (e) { return { err: 'trust-key-invalid' } }
  if (key.asymmetricKeyType !== 'ed25519') return { err: 'trust-key-invalid' }
  if (spkiFpr(key) !== fpr) return { err: 'trust-fpr-mismatch' }
  return { trust: Object.freeze({ key, fpr }) }
}
// 가시 요청: { req } | { reason }
function readVisibleRequest(base, id, nowMs) {
  if (!L.REQ_RE.test(String(id))) return { reason: 'request-id' }
  const r0 = readTrusted(path.join(vpaths(base).queue, id + '.json'), LIMITS.MAX_VFILE_BYTES)
  if (r0.missing) return { reason: 'request-missing' }
  const r = r0.err ? null : parseObj(r0.raw)
  if (!keysIs(r, VREQ_FIELDS) || r.schema !== VREQ_SCHEMA || r.project !== RP.project || r.request_id !== id || r.request_sha !== vreqSha(r)) return { reason: 'request-invalid' }
  if (own(L.CATALOG, r.kind)) return { reason: 'kind-headless-scope' } // 시험 요약 등 headless 승인 = 가시 작업 승인 아님
  if (!own(VISIBLE_SPECS, r.kind) || !own(VISIBLE_TASKS, r.kind)) return { reason: 'kind-not-visible' }
  if (r.spec_sha !== VISIBLE_SPEC_PINNED[r.kind] || r.spec_sha !== visibleSpecSha(r.kind)) return { reason: 'spec-mismatch' }
  const c = ts(r.created_at); const x = ts(r.expires_at)
  if (!Number.isFinite(c) || !Number.isFinite(x) || x <= c || c > nowMs + LIMITS.APPROVAL_FUTURE_TOL_MS) return { reason: 'request-time' }
  if (nowMs >= x) return { reason: 'request-expired' }
  return { req: r }
}
// 별도 가시 승인 증거: { approval } | { reason } — 요청 ID·종류·고정 사양 해시·요청 해시·프로젝트·경로·세션·만료 범위가 모두 맞아야 한다
function readVisibleApproval(dir, base, req, target, nowMs, trust) {
  const de = approvalDirErr(dir, base); if (de) return { reason: de }
  if (!isObj(trust) || !trust.key || !HEX64.test(String(trust.fpr))) return { reason: 'visible-trust-missing' }
  const a0 = readTrusted(path.join(dir, req.request_id + '.json'), LIMITS.MAX_VFILE_BYTES)
  if (a0.missing) return { reason: 'visible-approval-missing' }
  const a = a0.err ? null : parseObj(a0.raw)
  if (!keysIs(a, VAPP_FIELDS) || a.schema !== VAPP_SCHEMA || typeof a.sig !== 'string' || !/^[A-Za-z0-9+/]{86}==$/.test(a.sig)) return { reason: 'visible-approval-invalid' }
  if (a.key_fpr !== trust.fpr) return { reason: 'visible-approval-key-untrusted' } // 다른 키로 서명했다고 밝힌 승인(키 바꿔치기)
  let ok = false; try { ok = crypto.verify(null, vappPayload(a), trust.key, Buffer.from(a.sig, 'base64')) } catch (e) { ok = false }
  if (!ok) return { reason: 'visible-approval-sig-invalid' }
  if (a.request_id !== req.request_id || a.kind !== req.kind || a.spec_sha !== req.spec_sha || a.spec_sha !== VISIBLE_SPEC_PINNED[req.kind] || a.request_sha !== req.request_sha) return { reason: 'visible-approval-mismatch' }
  if (a.project !== RP.project || a.route !== ROUTE || !isObj(target) || a.session_id !== target.session_id) return { reason: 'visible-approval-scope' }
  const ap = ts(a.approved_at); const ex = ts(a.expires_at)
  if (!Number.isFinite(ap) || !Number.isFinite(ex) || ex <= ap || ex - ap > LIMITS.MAX_APPROVAL_TTL_MS || ap > nowMs + LIMITS.APPROVAL_FUTURE_TOL_MS || ex > ts(req.expires_at)) return { reason: 'visible-approval-time' }
  if (nowMs >= ex) return { reason: 'visible-approval-expired' }
  return { approval: { ...a, approval_sha: vappSha(a) } }
}
// 요청 1건의 가시 발송 자격(공용 큐 충돌·요청·승인): { req, approval } | { reason }
function eligible(o, id, target, nowMs) {
  const p = L.paths(o.base)
  for (const f of [path.join(p.queue, id + '.json'), path.join(p.claims, id + '.json'), path.join(p.outcomes, id + '.json')]) { const pr = L.probe(f); if (pr === null) return { reason: 'state-unprobeable' }; if (pr) return { reason: 'id-collides-headless' } }
  const rq = readVisibleRequest(o.base, id, nowMs); if (rq.reason) return rq
  const ap = readVisibleApproval(o.approvalDir, o.base, rq.req, target, nowMs, o.trust); if (ap.reason) return ap
  return { req: rq.req, approval: ap.approval }
}
function readPlanRec(file) {
  const r0 = readTrusted(file, 4096); if (r0.missing || r0.err) return null
  const pl = parseObj(r0.raw)
  if (!keysIs(pl, VPLAN_FIELDS) || pl.schema !== VPLAN_SCHEMA || (pl.policy !== H.POLICY_OFFLINE && pl.policy !== H.POLICY_L2) || !Array.isArray(pl.jobs) || pl.jobs.length < 1 || pl.jobs.length > 2) return null
  if (!pl.jobs.every((j, i) => keysIs(j, VJOB_FIELDS) && j.seq === i + 1 && L.REQ_RE.test(j.request_id) && HEX64.test(j.request_sha) && HEX64.test(j.approval_sha))) return null
  if (pl.plan_sha !== vplanSha(pl) || path.basename(file) !== pl.plan_sha + '.json') return null
  return pl
}
// 진행 중 계획(닫힘 기록 없음): { plan } | { none } | { reason }
function activePlan(base) {
  const v = vpaths(base); let names
  try { names = fs.readdirSync(v.plans).filter((n) => n.endsWith('.json')).sort() } catch (e) { return e.code === 'ENOENT' ? { none: true } : { reason: 'visible-plans-unreadable' } }
  const open = []
  for (const n of names) {
    const c = L.probe(path.join(v.closed, n)); if (c === null) return { reason: 'visible-plans-unreadable' }
    if (c) continue
    const pl = readPlanRec(path.join(v.plans, n)); if (!pl) return { reason: 'visible-plan-invalid' }
    open.push(pl)
  }
  if (open.length > 1) return { reason: 'visible-plan-ambiguous' }
  return open.length ? { plan: open[0] } : { none: true }
}
// 새 계획 선택: 가시 큐 전체(상한 MAX_VLIST)를 이름순으로 보되, 이미 손댄(예약·인계 기록) 요청은 검증 없이 건너뛰고(완료분이 앞을 막지 않게)
// 손대지 않은 요청만 최대 MAX_VEVAL 개 검증한다(무효분이 앞을 막지 않게). 자격 있는 요청 최대 2건. 아무것도 쓰지 않고 고른다.
// 상한을 넘으면 일부를 안 본 채 고르지 않고 멈춘다(fail-closed, 큐 정리 필요).
function selectFresh(o, target, nowMs) {
  const p = H.hpaths(o.base); let names
  try { names = fs.readdirSync(vpaths(o.base).queue).filter((n) => /\.json$/.test(n)).sort() } catch (e) { return e.code === 'ENOENT' ? { jobs: [], skipped: [], skipped_total: 0 } : { reason: 'visible-queue-unreadable' } }
  if (names.length > LIMITS.MAX_VLIST) return { reason: 'visible-queue-overfull' }
  const jobs = []; const kinds = []; const skipped = []; let evaluated = 0; let skippedTotal = 0
  for (const n of names) {
    const id = n.slice(0, -5)
    let touched = false
    for (const f of [path.join(p.reserved, n), path.join(p.hclaims, n), path.join(p.hsent, n), path.join(p.hstarts, n), path.join(p.hholds, n)]) { const pr = L.probe(f); if (pr === null) return { reason: 'state-unprobeable' }; if (pr) touched = true }
    if (touched) continue // 이전 계획이 쓴 요청은 다시 고르지 않는다(중복 발송 0) — 검증 예산도 쓰지 않는다
    if (++evaluated > LIMITS.MAX_VEVAL) return { reason: 'visible-queue-overfull' }
    const e = eligible(o, id, target, nowMs)
    if (e.reason) { skippedTotal++; if (skipped.length < 10) skipped.push({ request_id: L.REQ_RE.test(id) ? id : '(invalid-name)', reason: e.reason }); continue }
    jobs.push({ seq: jobs.length + 1, request_id: id, request_sha: e.req.request_sha, approval_sha: e.approval.approval_sha }); kinds.push(e.req.kind)
    if (jobs.length === 2) break
  }
  return { jobs, policy: planPolicyFor(kinds), skipped, skipped_total: skippedTotal }
}
// 계획 정책: 모든 작업 kind 가 offline 으로 고정된 경우만 offline, 그 밖(표에 없음 포함) = require-l2
const planPolicyFor = (kinds) => (kinds.length && kinds.every((k) => VISIBLE_L2_POLICY[k] === H.POLICY_OFFLINE) ? H.POLICY_OFFLINE : H.POLICY_L2)

// ---- 세션 등록(부모 프로세스 = 대상 세션 확인) ----
function procStart(procDir, pid) { // posix 전용(기존 공개 함수 유지). 판정은 RP.procOk
  try { const s = fs.readFileSync(path.join(procDir, String(pid), 'stat'), 'utf8'); return s.trim().slice(s.lastIndexOf(')') + 2).split(' ')[19] || null } catch (e) { return null }
}
function readRegistry(dir, procDir, pid) {
  let fd = null; let raw = null
  try {
    fd = RP.openNoFollow(path.join(dir, pid + '.json'))
    const s = fs.fstatSync(fd); if (!s.isFile() || !RP.ownStat(s) || s.size > LIMITS.MAX_REG_BYTES) return { err: 'registry-untrusted' }
    raw = fs.readFileSync(fd, 'utf8')
  } catch (e) { return { err: e.code === 'ENOENT' ? 'registry-missing' : 'registry-unreadable' } } finally { if (fd != null) try { fs.closeSync(fd) } catch (e) {} }
  let j = null; try { j = JSON.parse(raw) } catch (e) {}
  if (!isObj(j) || j.pid !== pid || j.kind !== 'interactive' || typeof j.sessionId !== 'string') return { err: 'registry-invalid' }
  if (!RP.procOk(procDir, pid, j)) return { err: 'registry-stale-pid' } // posix = /proc 시작 시각, win32 = pidDomain·생존·세션 파이프(route-profile 주석)
  return { session_id: j.sessionId, name: j.name, cwd: j.cwd, status: j.status }
}
function liveNamed(dir, procDir, name) {
  let names; try { names = fs.readdirSync(dir).filter((n) => /^\d+\.json$/.test(n)) } catch (e) { return null }
  const out = []
  for (const n of names) { const r = readRegistry(dir, procDir, Number(n.slice(0, -5))); if (!r.err && r.name === name) out.push(r) }
  return out
}

// ---- 트랜스크립트 증거 ----
const isQueueRecord = (e) => e.type === 'user' && e.isMeta === true && !e.isSidechain && typeof e.uuid === 'string' && isObj(e.origin) && e.origin.kind === 'channel' && e.origin.server === SERVER &&
  isObj(e.message) && typeof e.message.content === 'string' && e.message.content.startsWith(`<channel source="${SERVER}"`)
// 표지 줄을 담은 user 레코드 중 검증 가능한 mc-queue 채널 레코드 정확히 1개(uuid). 다른 출처가 있으면 정지 사유.
function findHandoff(entries, sid, mk, sinceMs) {
  const hits = new Map(); let foreign = 0
  for (const e of entries) {
    if (e.type !== 'user' || e.sessionId !== sid) continue
    const t = Date.parse(e.timestamp); if (!Number.isFinite(t) || t < sinceMs - LIMITS.CLOCK_TOL_MS) continue
    if (!textOf(isObj(e.message) ? e.message.content : null).split('\n').map((l) => l.trim()).includes(mk)) continue
    if (!isQueueRecord(e)) { foreign++; continue }
    hits.set(e.uuid, e)
  }
  if (foreign) return { reason: 'marker-foreign-source' }
  if (hits.size === 0) return { reason: 'handoff-not-received' }
  if (hits.size > 1) return { reason: 'handoff-marker-duplicate' }
  const e = [...hits.values()][0]
  return { uuid: e.uuid, at: e.timestamp, idx: entries.indexOf(e) }
}
// 발송 전 대상 확인(fresh): 최근 이름 MC_DESKTOP, 마지막 대화 레코드 cwd = mission-control (과거 cwd 기록은 보지 않는다)
function verifyTargetFresh(entries, t) {
  const es = entries.filter((e) => e.sessionId === t.session_id)
  let name = null; let cwd = null
  for (const e of es) { if (e.type === 'custom-title' && typeof e.customTitle === 'string') name = e.customTitle; else if (e.type === 'agent-name' && typeof e.agentName === 'string') name = e.agentName; if ((e.type === 'user' || e.type === 'assistant') && typeof e.cwd === 'string') cwd = e.cwd }
  if (name !== t.route) return 'target-name-mismatch'
  return cwd === MC_CWD ? null : 'target-cwd-not-current'
}
// scope: 이름·cwd 확인용 전체 기록(앵커 이전 custom-title 포함). entries: 판정 대상(앵커 뒤 기록). 생략 시 같은 배열.
function startEvidence(entries, t, id, nonce, sinceMs, scope) {
  const es = entries.filter((e) => e.sessionId === t.session_id)
  const h = findHandoff(es, t.session_id, H.marker(id, nonce), sinceMs); if (h.reason) return h
  const vs = PX.verifyTargetScoped((scope || entries).filter((e) => e.sessionId === t.session_id), sinceMs); if (vs) return { reason: vs }
  for (let j = h.idx + 1; j < es.length; j++) {
    const e = es[j]; if (e.isSidechain) continue
    if (PX.isOwnerPrompt(e)) return { reason: 'superseded-before-start' }
    if (e.type !== 'assistant' || !isObj(e.message)) continue
    const v = A.judgeOutput(textOf(e.message.content), id, H.ackOf(id))
    if (v == null) continue
    if (v === 'ack-exact' || v === 'task-id') return { found: true, kind: v, user_at: h.at, assistant_at: e.timestamp }
    return { reason: 'start-output-mismatch' }
  }
  return { reason: 'start-not-observed' }
}
// ---- 완료 판정 기준 v2(MC-OPS-L2-FIX-0743) ----
// DONE 줄만으로 완료 처리하지 않는다. PASS = 아래가 모두 참일 때만:
//   (1) 턴 종료 확정: 표지 뒤 첫 턴 종료 표지(system/stop_hook_summary, preventedContinuation≠true)의 parentUuid = 직전 본선 assistant 레코드 uuid
//       (또는 그 사이 검증된 네이티브 prompt_snapshot 정확히 1개 경유 — turnEndLinked, MC-SNAPSHOT-1301),
//       그 assistant 메시지(같은 message.id 의 모든 레코드)의 stop_reason = end_turn · 도구 호출 없음. 표지가 없거나 연결이 안 되면 "턴 종료 불명" = 대기 → 시간 초과 = 정지.
//       (실측 2026-12-15: end_turn 뒤 stop_hook_summary 207/208, parentUuid 연결 204/207 — 연결 안 되는 드문 경우는 대기→TIMEOUT 으로 fail-closed)
//   (2) DONE 은 그 최종 메시지의 마지막 비어 있지 않은 줄(같은 턴 중간 메시지의 DONE·다른 턴·다른 세션 = 증거 아님).
//   (3) 도구: 사양 도구만 · 호출마다 tool_use_id 로 연결된 결과가 정확히 1개 · 결과가 오류 아님(is_error·<tool_use_error>) · 대상 경로가 MC 작업 폴더 안 · 호출 0 = PASS 아님.
//   (4) 고정 파일: 사양의 모든 파일이 성공한 결과(Glob/Grep 결과 줄 또는 Read 대상)로 확인됨. 일부만 = PASS-UNVERIFIED.
const CRITERIA = 'maia.mc-visible-completion-criteria.v2'
const TURN_END = Object.freeze({ type: 'system', subtype: 'stop_hook_summary' })
// 턴 종료 표지와 최종 assistant 사이에 하네스가 끼워 넣는 네이티브 메타데이터(MC-SNAPSHOT-1301 실측: 로컬 기록 80개의 턴 종료 260건 중
// 직접 연결 234 · prompt_snapshot attachment 1개 경유 23 · 그 밖 user 3, 그 외 종류·2단 이상 0). 허용은 이 한 종류·정확히 1단뿐이다.
const TURN_END_BRIDGE = Object.freeze(['prompt_snapshot'])
// 표지 es[i] 가 최종 assistant last(es 안 위치 li)에 연결되는가: 직접(parentUuid = last.uuid) 또는
// 같은 세션·같은 작업 폴더·본선의 prompt_snapshot attachment 정확히 1개(last 뒤·표지 앞, uuid 유일, 그 parentUuid = last.uuid)를 거쳐서.
// 다른 종류 attachment·사용자·도구·다른 턴·다른 세션·사이드체인·누락·uuid 중복·2단 이상 = 연결 아님(→ 대기 → TIMEOUT).
// MC-WIN-STOP-EVIDENCE-1910: Windows 경로(RP.win)에 한해 검증된 네이티브 Stop hook_success attachment 정확히 1단 경유도 연결(stop-hook-bridge 조건 전부). posix(MC) 불변.
function turnEndLinked(es, i, last, li, sid) {
  return snapshotLinked(es, i, last, li, sid) || (RP.win === true && SB.winStopBridge(es, i, last, li, sid, MC_CWD).ok)
}
function snapshotLinked(es, i, last, li, sid) {
  const e = es[i]; if (!e || !last || typeof last.uuid !== 'string' || !last.uuid) return false
  if (e.parentUuid === last.uuid) return true
  if (typeof e.parentUuid !== 'string' || !e.parentUuid || !(li >= 0 && li < i)) return false
  const hits = es.filter((x) => x && x.uuid === e.parentUuid); if (hits.length !== 1) return false
  const x = hits[0]; const k = es.indexOf(x); if (!(k > li && k < i)) return false
  return x.type === 'attachment' && x.isSidechain !== true && x.sessionId === sid && (x.session_id === undefined || x.session_id === sid) &&
    x.cwd === MC_CWD && !('message' in x) && isObj(x.attachment) && TURN_END_BRIDGE.includes(x.attachment.type) && x.parentUuid === last.uuid
}
const resultText = (c) => (typeof c === 'string' ? c : Array.isArray(c) ? c.filter((x) => x && x.type === 'text' && typeof x.text === 'string').map((x) => x.text).join('\n') : '')
// 도구 결과 1건의 성공 여부(완료 판정·local-auto 착수 기록 공용): 오류 표시(is_error)·<tool_use_error> 본문 = 실패
const toolResultOk = (c) => { const text = resultText(c.content); return { ok: c.is_error !== true && !/^\s*<tool_use_error>/.test(text), text } }
const inMc = RP.inScope // posix = 기존 식과 같음, win32 = 드라이브 절대 경로·UNC/장치/ADS/끝 점 거부·대소문자 무시
// 도구 입력이 MC 작업 폴더 안을 가리키는지(경로 인자 없음 = 세션 cwd = 이미 확인한 MC 작업 폴더)
function toolScopeOk(u) {
  const i = isObj(u.input) ? u.input : null; if (!i) return false
  if (u.name === 'Read') return inMc(i.file_path)
  if (i.path !== undefined && !inMc(i.path)) return false
  if (typeof i.pattern === 'string' && (RP.P.isAbsolute(i.pattern) ? !inMc(i.pattern) : i.pattern.split(/[\\/]/).includes('..'))) return false
  return true
}
// 성공한 결과 1건이 확인한 고정 파일(절대 경로) 목록
function confirmedBy(u, text, wanted) {
  const P = RP.P; const got = new Set(); const pick = (c) => { const w = wanted.find((x) => RP.samePath(x, c)); if (w) got.add(w) }
  if (u.name === 'Read') { pick(P.normalize(u.input.file_path)); return got }
  const bases = [MC_CWD]; if (typeof u.input.path === 'string') bases.push(P.normalize(u.input.path))
  for (const raw of text.split('\n')) {
    const ln = raw.trim(); if (!ln) continue
    for (const c of P.isAbsolute(ln) ? [P.normalize(ln)] : bases.map((b) => P.join(b, ln))) pick(c)
  }
  return got
}
// 완료(L2 와 분리): { done:false, reason } | { done:true, verdict, evidence? }. verdict: PASS | FAIL | OWNER-INTERRUPTED | NOT-READ-ONLY | OUT-OF-SCOPE | TOOL-* | TURN-* |
//   ENDED-WITHOUT-DONE | DONE-NOT-FINAL | DONE-AMBIGUOUS | NO-TOOL-EVIDENCE | PASS-UNVERIFIED | TARGET-CHANGED | SPEC-UNAVAILABLE
// 반환에 단계 시각을 함께 싣는다: received_at(채널 레코드) · first_output_at(첫 모델 텍스트) · first_tool_at(첫 도구 호출) · at(턴 최종 메시지)
function completionOf(entries, sid, id, nonce, sinceMs, scope, kind) {
  const es = entries.filter((e) => e.sessionId === sid)
  const h = findHandoff(es, sid, H.marker(id, nonce), sinceMs); if (h.reason) return { done: false, reason: h.reason }
  const tl = { received_at: h.at, handoff_uuid: h.uuid, first_output_at: null, first_tool_at: null }
  const spec = typeof kind === 'string' && own(VISIBLE_SPECS, kind) && visibleKindOk(kind) ? VISIBLE_SPECS[kind] : null
  if (!spec) return { done: true, verdict: 'SPEC-UNAVAILABLE', ...tl }
  const vs = PX.verifyTargetScoped((scope || entries).filter((e) => e.sessionId === sid), sinceMs); if (vs) return { done: true, verdict: 'TARGET-CHANGED', reason: vs, ...tl }
  const wanted = spec.files.map((f) => RP.P.join(spec.cwd, f))
  const tools = []; const uses = new Map(); let last = null; let lastIdx = -1; let doneSeen = false
  const end = (verdict, e, extra) => ({ done: true, verdict, at: e ? e.timestamp : null, tools, ...tl, ...(extra || {}) })
  for (let j = h.idx + 1; j < es.length; j++) {
    const e = es[j]; if (e.isSidechain) continue
    if (PX.isOwnerPrompt(e)) return end('OWNER-INTERRUPTED', e)
    if (e.type === 'user' && isObj(e.message) && Array.isArray(e.message.content)) {
      for (const c of e.message.content) {
        if (!c || c.type !== 'tool_result') continue
        const u = typeof c.tool_use_id === 'string' ? uses.get(c.tool_use_id) : null
        if (!u) return end('TOOL-RESULT-UNLINKED', e)
        if (u.result) return end('TOOL-RESULT-DUPLICATE', e)
        u.result = toolResultOk(c)
      }
      continue
    }
    if (e.type === TURN_END.type && e.subtype === TURN_END.subtype) {
      if (e.preventedContinuation === true) continue // Stop 훅이 종료를 막음 = 턴 계속
      if (!last) return end('ENDED-WITHOUT-DONE', e) // 출력 없이 끝난 턴
      if (!turnEndLinked(es, j, last, lastIdx, sid)) return { done: false, reason: 'turn-end-unlinked', ...tl } // 턴 종료 불명 = 대기(허용 메타데이터 1단 외)
      // 최종 메시지 = 직전 assistant 와 같은 message.id 의 모든 본선 레코드(병렬 블록이 사이에 끼어 기록될 수 있다)
      const mid = isObj(last.message) ? last.message.id : undefined
      const fin = mid === undefined ? [last] : es.slice(h.idx + 1, j).filter((x) => !x.isSidechain && x.type === 'assistant' && isObj(x.message) && x.message.id === mid)
      if (fin.some((x) => x.message.stop_reason !== 'end_turn')) return end('TURN-NOT-END-TURN', last)
      if (fin.some((x) => toolUses(x).length)) return end('TURN-END-WITH-TOOL', last)
      const lines = fin.map((x) => textOf(x.message.content)).join('\n').split('\n').map((l) => l.trim()).filter(Boolean)
      const P = doneLine(id, nonce, 'PASS'); const F = doneLine(id, nonce, 'FAIL'); const tail = lines[lines.length - 1]
      const ev = { criteria: CRITERIA, turn_end_uuid: String(e.uuid || ''), final_uuid: String(last.uuid || ''), tool_calls: uses.size,
        tool_results_ok: [...uses.values()].filter((u) => u.result && u.result.ok).length, files_required: wanted.length, files_confirmed: 0 }
      if (lines.includes(P) && lines.includes(F)) return end('DONE-AMBIGUOUS', last, { evidence: ev })
      if (tail === F) return end('FAIL', last, { done_uuid: last.uuid, evidence: ev })
      if (tail !== P) return end(doneSeen || lines.includes(P) ? 'DONE-NOT-FINAL' : 'ENDED-WITHOUT-DONE', last, { evidence: ev })
      if (!uses.size) return end('NO-TOOL-EVIDENCE', last, { evidence: ev })
      if ([...uses.values()].some((u) => !u.result)) return end('TOOL-RESULT-MISSING', last, { evidence: ev })
      if ([...uses.values()].some((u) => !u.result.ok)) return end('TOOL-ERROR', last, { evidence: ev })
      const got = new Set(); for (const u of uses.values()) for (const f of confirmedBy(u, u.result.text, wanted)) got.add(f)
      ev.files_confirmed = got.size
      if (got.size !== wanted.length) return end('PASS-UNVERIFIED', last, { evidence: ev })
      return end('PASS', last, { done_uuid: last.uuid, evidence: ev })
    }
    if (e.type !== 'assistant' || !isObj(e.message)) continue
    const tu = toolUses(e); if (tu.length && !tl.first_tool_at) tl.first_tool_at = e.timestamp
    for (const u of tu) {
      tools.push(u.name)
      if (!spec.tools.includes(u.name) || !READ_ONLY_TOOLS.includes(u.name)) return end('NOT-READ-ONLY', e, { tool: String(u.name).slice(0, 40) })
      if (typeof u.id !== 'string' || !u.id || uses.has(u.id)) return end('TOOL-USE-INVALID', e)
      if (!toolScopeOk(u)) return end('OUT-OF-SCOPE', e, { tool: String(u.name).slice(0, 40) })
      uses.set(u.id, { name: u.name, input: u.input, result: null })
    }
    const txt = textOf(e.message.content); if (txt.trim() && !tl.first_output_at) tl.first_output_at = e.timestamp
    if (txt.split('\n').map((l) => l.trim()).some((l) => l === doneLine(id, nonce, 'PASS') || l === doneLine(id, nonce, 'FAIL'))) doneSeen = true
    last = e; lastIdx = j
  }
  return { done: false, reason: doneSeen ? 'turn-end-unconfirmed' : 'not-done-yet', ...tl }
}

// ---- 발송 앵커(READY) · 앵커 뒤 기록 읽기 · 완료 기록 ----
// v2(0743): 앵커에 작업 kind(고정 파일 목록의 근거)를, 완료 기록에 판정 근거(evidence)를 싣는다. v1 기록 = 강화 기준 전 → 재사용 0, 해당 계획 정지.
const ANCHOR_SCHEMA = 'maia.mc-visible-anchor.v2'
const ANCHOR_FIELDS = Object.freeze(['at', 'btime', 'dev', 'ino', 'kind', 'nonce', 'offset', 'plan_sha', 'prev_completion_sha', 'request_id', 'schema', 'seq', 'session_id', 'tail_sha', 'tx'])
const COMP_SCHEMA = 'maia.mc-visible-completion.v2'
const COMP_FIELDS = Object.freeze(['anchor_sha', 'completion_sha', 'detected_at', 'done_at', 'evidence', 'first_output_at', 'first_tool_at', 'nonce', 'plan_sha', 'ready_at', 'received_at', 'request_id', 'schema', 'sent_at', 'seq', 'session_id', 'start_recorded_at', 'tools', 'verdict'])
const LEGACY_SCHEMAS = Object.freeze(['maia.mc-visible-anchor.v1', 'maia.mc-visible-completion.v1'])
const EVIDENCE_FIELDS = Object.freeze(['criteria', 'files_confirmed', 'files_required', 'final_uuid', 'tool_calls', 'tool_results_ok', 'turn_end_uuid'])
const anchorSha = (a) => fieldsSha('maia.mc-visible-anchor-digest.v1', ANCHOR_FIELDS, null, a)
const compSha = (c) => fieldsSha('maia.mc-visible-completion-digest.v1', COMP_FIELDS, 'completion_sha', c)
const tailShaOf = (fd, offset) => { const n = Math.min(offset, LIMITS.ANCHOR_TAIL_BYTES); const b = Buffer.alloc(n); if (n) fs.readSync(fd, b, 0, n, offset - n); return crypto.createHash('sha256').update(b).digest('hex') }
// 트랜스크립트 현재 상태(같은 uid·정규 파일·심링크 아님): { dev, ino, size, tail_sha } | { err }
function txState(file) {
  let fd = null
  try {
    fd = RP.openNoFollow(file); const st = fs.fstatSync(fd, { bigint: true }); const bt = st.birthtimeNs
    if (!st.isFile() || !RP.ownStat(st)) return { err: 'tx-untrusted' }
    // inode 번호는 지운 뒤 새로 만들면 재사용될 수 있다(실측) → 생성 시각(ns)까지 묶는다
    const size = Number(st.size) // bigint 통계: win32 ino(64비트)가 Number 로 잘리지 않게 문자열로 그대로 남긴다(posix 값은 같다)
    return { dev: String(st.dev), ino: String(st.ino), btime: String(bt), size, tail_sha: tailShaOf(fd, size) }
  } catch (e) { return { err: e.code === 'ENOENT' ? 'tx-missing' : 'tx-unreadable' } } finally { if (fd != null) try { fs.closeSync(fd) } catch (e) {} }
}
function readAnchor(base, id) {
  const r0 = readTrusted(path.join(vpaths(base).anchors, id + '.json'), 4096); if (r0.missing) return { missing: true }; if (r0.err) return { err: 'anchor-untrusted' }
  const a = parseObj(r0.raw)
  if (a && LEGACY_SCHEMAS.includes(a.schema) && a.request_id === id) return { legacy: true, err: 'anchor-legacy' }
  if (!keysIs(a, ANCHOR_FIELDS) || a.schema !== ANCHOR_SCHEMA || a.request_id !== id || !Number.isSafeInteger(a.offset) || a.offset < 0 || !HEX64.test(a.tail_sha) || typeof a.kind !== 'string') return { err: 'anchor-invalid' }
  return { anchor: a }
}
// 앵커 뒤 기록: 같은 dev/inode · 크기 ≥ offset · offset 앞 꼬리 해시 동일일 때만. 완성된 줄만(앵커 시점에 쓰는 중이던 첫 조각·아직 안 끝난 끝 줄 제외).
function readAnchored(a) {
  let fd = null
  try {
    fd = RP.openNoFollow(a.tx); const bs = fs.fstatSync(fd, { bigint: true }); const st = { isFile: () => bs.isFile(), size: Number(bs.size) }
    if (!st.isFile() || !RP.ownStat(bs)) return { err: 'log-untrusted' }
    if (String(bs.dev) !== a.dev || String(bs.ino) !== a.ino || String(bs.birthtimeNs) !== a.btime) return { err: 'log-rotated' }
    if (st.size < a.offset) return { err: 'log-truncated' }
    if (tailShaOf(fd, a.offset) !== a.tail_sha) return { err: 'log-rewritten' }
    const n = st.size - a.offset; if (n > LIMITS.MAX_ANCHORED_BYTES) return { err: 'log-too-large' }
    const b = Buffer.alloc(n); if (n) fs.readSync(fd, b, 0, n, a.offset)
    let txt = b.toString('utf8')
    if (a.offset > 0) { const pb = Buffer.alloc(1); fs.readSync(fd, pb, 0, 1, a.offset - 1); if (pb[0] !== 0x0a) { const i = txt.indexOf('\n'); txt = i < 0 ? '' : txt.slice(i + 1) } }
    const lines = txt.split('\n'); lines.pop() // 마지막 조각은 줄바꿈 전(쓰는 중) → 제외
    const out = []; for (const l of lines) { if (!l) continue; try { const j = JSON.parse(l); if (isObj(j)) out.push(j) } catch (e) {} }
    return { entries: out }
  } catch (e) { return { err: e.code === 'ENOENT' ? 'log-missing' : 'log-unreadable' } } finally { if (fd != null) try { fs.closeSync(fd) } catch (e) {} }
}
function readCompletion(base, id) {
  const r0 = readTrusted(path.join(vpaths(base).completions, id + '.json'), 4096); if (r0.missing) return { missing: true }; if (r0.err) return { err: 'completion-untrusted' }
  const c = parseObj(r0.raw)
  if (c && LEGACY_SCHEMAS.includes(c.schema) && c.request_id === id) return { legacy: true, err: 'completion-legacy' }
  if (!keysIs(c, COMP_FIELDS) || c.schema !== COMP_SCHEMA || c.request_id !== id || c.completion_sha !== compSha(c)) return { err: 'completion-invalid' }
  if (c.evidence !== null && !keysIs(c.evidence, EVIDENCE_FIELDS)) return { err: 'completion-invalid' }
  return { rec: c }
}
// 앵커 뒤 기록으로 판정을 (다시) 계산한다: { cp, anchor } | { err }. 이미 있는 완료 기록도 이것으로 재검증한다(자기 해시는 출처 증명이 아니다).
function evaluate(base, id, planSha, txDir) {
  const a = readAnchor(base, id); if (!a.anchor) return { err: a.err || 'anchor-missing', legacy: !!a.legacy }
  const an = a.anchor; if (an.plan_sha !== planSha) return { err: 'anchor-plan-mismatch' }
  const scope = (() => { const r = H.readTranscript(path.join(txDir, an.session_id + '.jsonl')); return r.err ? null : r.entries })(); if (!scope) return { err: 'transcript-unreadable' }
  const r = readAnchored(an)
  const cp = r.err ? { done: true, verdict: 'LOG-' + r.err.replace(/^log-/, '').toUpperCase() } : completionOf(r.entries, an.session_id, id, an.nonce, Date.parse(an.at), scope, an.kind)
  return { cp, anchor: an }
}
// PASS 완료 기록 재검증: 같은 앵커·같은 기준에서 다시 계산해도 PASS 이고 최종 메시지·턴 종료 표지가 같을 때만 참
function passRevalidated(base, rec, planSha, txDir) {
  if (rec.verdict !== 'PASS' || !isObj(rec.evidence) || rec.evidence.criteria !== CRITERIA) return false
  const ev = evaluate(base, rec.request_id, planSha, txDir); if (ev.err) return false
  if (anchorSha(ev.anchor) !== rec.anchor_sha || ev.anchor.nonce !== rec.nonce || ev.anchor.session_id !== rec.session_id) return false
  return ev.cp.done === true && ev.cp.verdict === 'PASS' && isObj(ev.cp.evidence) && ev.cp.evidence.final_uuid === rec.evidence.final_uuid && ev.cp.evidence.turn_end_uuid === rec.evidence.turn_end_uuid
}
const recAt = (f) => { const r = readTrusted(f, 4096); const j = r.raw ? parseObj(r.raw) : null; return j && typeof j.at === 'string' ? j.at : null }
// 워렌 L2 영수증(require-l2 계획 전용). 깨우지 않는다 — 워렌이 둔 영수증을 읽기만 한다.
// v2(0743): 영수증도 가시 승인처럼 서버 시작 시 고정한 L2 신뢰키의 Ed25519 서명을 요구한다(같은 uid 면 세션도 폴더에 쓸 수 있으므로 자기 해시는 출처 증명이 아니다).
//   서명 없는 영수증·다른 키 서명 = 어떤 경우에도 다음 ID 근거 아님. ★ 독립 L2 출처 검증(키 보관·워렌 전용 서명 경로)이 갖춰지기 전에는
//   L2_SOURCE.verified=false → require-l2 계획은 대기가 아니라 명시적 정지(사유 기록), 이 포트도 언제나 거부. 실제 키·서명 발급은 하지 않는다(차단만).
const L2_SOURCE = Object.freeze({ verified: false, reason: 'l2-source-unverified' })
const L2R_SCHEMA = 'maia.mc-visible-l2-receipt.v2'
const L2R_FIELDS = Object.freeze(['author', 'completion_sha', 'independent', 'issued_at', 'key_fpr', 'plan_sha', 'predecessor_id', 'project', 'receipt_sha', 'reviewer', 'schema', 'session_id', 'sig', 'successor_id', 'valid_until', 'verdict'])
const l2rSha = (r) => fieldsSha('maia.mc-visible-l2-receipt-digest.v1', L2R_FIELDS.filter((k) => k !== 'sig'), 'receipt_sha', r)
const l2rPayload = (r) => Buffer.from(JSON.stringify({ domain: 'maia.mc-visible-l2-receipt-sig.v1', v: L2R_FIELDS.filter((k) => k !== 'sig').map((k) => [k, r[k]]) }), 'utf8')
// l2Trust: { key, fpr } — 호출자가 별도 신뢰 경로에서 고정한 검증키. 없으면 출처 검증 불가 = 거부.
function checkL2Receipt(dir, base, x, nowMs, l2Trust) {
  if (!isObj(l2Trust) || !l2Trust.key || !HEX64.test(String(l2Trust.fpr))) return { ok: false, reason: L2_SOURCE.reason }
  if (!dir) return { ok: false, reason: 'l2-receipt-dir-missing:' + WARREN_WAKE.reason }
  const de = approvalDirErr(dir, base); if (de) return { ok: false, reason: 'l2-' + de }
  const r0 = readTrusted(path.join(dir, x.successor_id + '.json'), LIMITS.MAX_VFILE_BYTES)
  if (r0.missing) return { ok: false, reason: 'l2-receipt-missing:' + WARREN_WAKE.reason }
  const r = r0.err ? null : parseObj(r0.raw)
  if (!keysIs(r, L2R_FIELDS) || r.schema !== L2R_SCHEMA || r.receipt_sha !== l2rSha(r)) return { ok: false, reason: 'l2-receipt-invalid' }
  if (typeof r.sig !== 'string' || !/^[A-Za-z0-9+/]{86}==$/.test(r.sig)) return { ok: false, reason: 'l2-sig-missing' }
  if (r.key_fpr !== l2Trust.fpr) return { ok: false, reason: 'l2-key-untrusted' }
  let sok = false; try { sok = crypto.verify(null, l2rPayload(r), l2Trust.key, Buffer.from(r.sig, 'base64')) } catch (e) { sok = false }
  if (!sok) return { ok: false, reason: 'l2-sig-invalid' }
  if (r.verdict !== 'PASS') return { ok: false, reason: 'l2-not-pass' }
  if (r.reviewer !== 'warren' || r.independent !== true || typeof r.author !== 'string' || !r.author || r.author === r.reviewer) return { ok: false, reason: 'l2-not-independent' }
  for (const [k, v] of [['project', RP.project], ['plan_sha', x.plan_sha], ['predecessor_id', x.predecessor_id], ['successor_id', x.successor_id], ['completion_sha', x.completion_sha], ['session_id', x.session_id]]) if (r[k] !== v) return { ok: false, reason: 'l2-mismatch:' + k }
  const ia = ts(r.issued_at); const va = ts(r.valid_until)
  if (!Number.isFinite(ia) || !Number.isFinite(va) || va <= ia || va - ia > LIMITS.L2_WINDOW_MS || ia < ts(x.detected_at) || ia > nowMs + LIMITS.APPROVAL_FUTURE_TOL_MS) return { ok: false, reason: 'l2-time' }
  if (nowMs >= va) return { ok: false, reason: 'l2-expired' }
  return { ok: true }
}

// ---- step 에 주입하는 포트 ----
// ctx: { base, approvalDir, bound:{ [request_id]: {request_sha, approval_sha} }, ppid, sessionsDir, procDir, txDir, notify(params), initialized()→bool, now()→ms }
// bound = 이번 계획이 고른 요청·승인 해시. 발송 직전 요청·승인 파일을 다시 읽어 같은 내용인지(바꿔치기 없음)·여전히 유효한지 본다.
function makeDeps(ctx) {
  const txOf = (sid) => { const r = H.readTranscript(path.join(ctx.txDir, sid + '.jsonl')); return r.err ? null : r.entries }
  // 반환 { kind } | { reason } — 이유는 'task-' 접두로 probe 가 돌려준다
  const kindOf = (id, target) => {
    const b = isObj(ctx.bound) && own(ctx.bound, id) ? ctx.bound[id] : null
    if (!b) return { reason: 'not-in-visible-plan' }
    const e = eligible({ base: ctx.base, approvalDir: ctx.approvalDir, trust: ctx.trust }, id, target, ctx.now()); if (e.reason) return e
    if (e.req.request_sha !== b.request_sha || e.approval.approval_sha !== b.approval_sha) return { reason: 'plan-binding-mismatch' }
    return { kind: e.req.kind }
  }
  const probe = async ({ target, request_id }) => {
    const no = (reason) => ({ ok: false, reason })
    if (!ctx.initialized()) return no('channel-not-initialized')
    if (!isObj(target) || target.route !== ROUTE) return no('route-not-mc-desktop')
    const b = readRegistry(ctx.sessionsDir, ctx.procDir, ctx.ppid); if (b.err) return no('parent-' + b.err)
    if (b.session_id !== target.session_id) return no('parent-session-not-target')
    if (b.name !== ROUTE) return no('parent-name-mismatch')
    if (b.cwd !== MC_CWD) return no('parent-cwd-mismatch')
    const live = liveNamed(ctx.sessionsDir, ctx.procDir, ROUTE)
    if (!live || live.length !== 1 || live[0].session_id !== target.session_id) return no('target-ambiguous')
    const k = kindOf(request_id, target); if (!k.kind) return no('task-' + k.reason)
    return { ok: true, verified: true, route: target.route, session_id: target.session_id }
  }
  const hp = H.hpaths(ctx.base); const vp = vpaths(ctx.base)
  const txFile = (sid) => path.join(ctx.txDir, sid + '.jsonl')
  // 앞 작업의 PASS 완료 기록(같은 세션·계획·강화 기준 v2, 앵커 뒤 기록으로 재검증 통과) → 그 해시. 첫 작업은 'none'.
  const prevCompletion = (b, target) => {
    if (!b.prev) return { sha: 'none' }
    const c = readCompletion(ctx.base, b.prev); if (!c.rec) return { reason: 'predecessor-completion-' + (c.err || 'missing') }
    if (c.rec.verdict !== 'PASS' || c.rec.session_id !== target.session_id || c.rec.plan_sha !== ctx.planSha) return { reason: 'predecessor-not-pass' }
    if (!passRevalidated(ctx.base, c.rec, ctx.planSha, ctx.txDir)) return { reason: 'predecessor-revalidation-failed' }
    return { sha: c.rec.completion_sha, rec: c.rec }
  }
  const adapter = Object.freeze({
    kind: 'visible-session',
    probe,
    deliver: async ({ target, request_id, nonce, text }) => {
      const pr = await probe({ target, request_id }); if (!pr.ok) return pr // 발송 직전 재확인
      const { kind } = kindOf(request_id, target); if (!kind) return { ok: false, reason: 'task-changed-before-deliver' }
      const b = ctx.bound[request_id]
      // 선점 기록과 결속(이번 nonce·세션·계획)
      const cr = readTrusted(path.join(hp.hclaims, request_id + '.json'), 4096); const cl = cr.raw ? parseObj(cr.raw) : null
      if (!cl || cl.nonce !== nonce || cl.session_id !== target.session_id || cl.plan_sha !== ctx.planSha) return { ok: false, reason: 'claim-binding-mismatch' }
      const pv = prevCompletion(b, target); if (pv.reason) return { ok: false, reason: pv.reason }
      // READY: 전송 전 로그 위치를 배타 기록. 이미 있으면(훅·인스턴스 중복) 전송 0.
      const st = txState(txFile(target.session_id)); if (st.err) return { ok: false, reason: 'anchor-' + st.err }
      const an = { schema: ANCHOR_SCHEMA, request_id, kind, seq: b.seq, plan_sha: ctx.planSha, session_id: target.session_id, nonce, tx: txFile(target.session_id), dev: st.dev, ino: st.ino, btime: st.btime, offset: st.size, tail_sha: st.tail_sha, prev_completion_sha: pv.sha, at: new Date(ctx.now()).toISOString() }
      const w = L.createDurable(path.join(vp.anchors, request_id + '.json'), an)
      if (!w.ok || !w.created) return { ok: false, reason: w.ok ? 'anchor-exists' : 'anchor-unwritable' }
      ctx.notify({ content: text + '\n' + VISIBLE_TASKS[kind](request_id, nonce), meta: { request: request_id } })
      return { ok: true }
    },
    verifyTarget: verifyTargetFresh,
    // 착수 증거: 앵커 뒤 기록에서만(재생 차단). 이름·cwd 확인은 전체 기록 범위.
    startEvidence: (entries, t, id, nonce, sinceMs) => {
      const a = readAnchor(ctx.base, id); if (!a.anchor) return { reason: a.err || 'anchor-missing' }
      if (a.anchor.nonce !== nonce || a.anchor.session_id !== t.session_id) return { reason: 'anchor-binding-mismatch' }
      const r = readAnchored(a.anchor); if (r.err) return { reason: r.err }
      return startEvidence(r.entries, t, id, nonce, sinceMs, entries)
    },
  })
  const ownerGate = async ({ target }) => {
    const b = readRegistry(ctx.sessionsDir, ctx.procDir, ctx.ppid); if (b.err) return { ok: false, reason: b.err }
    if (b.session_id !== target.session_id) return { ok: false, reason: 'parent-session-not-target' }
    if (b.status !== 'idle') return { ok: false, reason: 'session-' + String(b.status || 'unknown').slice(0, 16) }
    const es = txOf(target.session_id); if (!es) return { ok: false, reason: 'transcript-unreadable' }
    return PX.quiet(es.filter((e) => e.sessionId === target.session_id), ctx.now()) ? { ok: true } : { ok: false, reason: 'session-not-quiet' }
  }
  // 완료: 한 번 판정하면 배타 기록(재시작·중복 감시에도 같은 결과). 앵커 뒤 같은 inode 바이트만 본다.
  // 이미 남은 기록: v1(강화 기준 전) = 'LEGACY-UNVERIFIED' 로 정지(재사용 0). v2 PASS 도 앵커 뒤 기록으로 재검증해 다르면 'PASS-REVALIDATION-FAILED' 로 정지.
  const completion = async ({ request_id, claim }) => {
    const prev = readCompletion(ctx.base, request_id)
    if (prev.legacy) return { done: true, verdict: 'LEGACY-UNVERIFIED' }
    if (prev.rec) {
      if (prev.rec.nonce !== claim.nonce || prev.rec.session_id !== claim.session_id) return null
      if (prev.rec.verdict !== 'PASS') return { done: true, verdict: prev.rec.verdict }
      return { done: true, verdict: passRevalidated(ctx.base, prev.rec, ctx.planSha, ctx.txDir) ? 'PASS' : 'PASS-REVALIDATION-FAILED' }
    }
    if (prev.err) return null
    const ev = evaluate(ctx.base, request_id, ctx.planSha, ctx.txDir)
    if (ev.legacy) return { done: true, verdict: 'LEGACY-UNVERIFIED' }
    if (ev.err) return null
    const an = ev.anchor
    if (an.nonce !== claim.nonce || an.session_id !== claim.session_id) return null
    const nowMs = ctx.now()
    let cp = ev.cp
    if (!cp.done) { if (nowMs - Date.parse(an.at) < LIMITS.COMPLETION_TIMEOUT_MS) return { done: false }; cp = { ...cp, done: true, verdict: 'TIMEOUT' } }
    const evd = isObj(cp.evidence) ? Object.fromEntries(EVIDENCE_FIELDS.map((k) => [k, cp.evidence[k]])) : null
    const rec = { schema: COMP_SCHEMA, request_id, seq: an.seq, plan_sha: an.plan_sha, session_id: an.session_id, nonce: an.nonce, anchor_sha: anchorSha(an), verdict: cp.verdict,
      ready_at: an.at, sent_at: recAt(path.join(hp.hsent, request_id + '.json')), received_at: cp.received_at || null, start_recorded_at: recAt(path.join(hp.hstarts, request_id + '.json')),
      first_output_at: cp.first_output_at || null, first_tool_at: cp.first_tool_at || null, done_at: cp.at || null, detected_at: new Date(nowMs).toISOString(), tools: (cp.tools || []).map((x) => String(x).slice(0, 40)).slice(0, 50), evidence: evd }
    rec.completion_sha = compSha(rec)
    const w = L.createDurable(path.join(vp.completions, request_id + '.json'), rec); if (!w.ok) return null
    if (!w.created) return completion({ request_id, claim }) // 경합: 남이 먼저 쓴 기록은 위 규칙(재검증)으로만 받아들인다
    return { done: true, verdict: rec.verdict }
  }
  // require-l2: 독립 L2 출처 검증 전에는 언제나 거부(visibleTick 이 계획을 먼저 정지한다). 출처 검증이 생기면 앞 작업 재검증 PASS + 서명 영수증을 요구.
  const l2Receipt = async ({ plan_sha, predecessor_id, successor_id }) => {
    if (!L2_SOURCE.verified) return { ok: false, reason: L2_SOURCE.reason }
    if (plan_sha !== ctx.planSha) return { ok: false, reason: 'l2-plan-mismatch' }
    const c = readCompletion(ctx.base, predecessor_id); if (!c.rec || c.rec.verdict !== 'PASS' || !passRevalidated(ctx.base, c.rec, ctx.planSha, ctx.txDir)) return { ok: false, reason: 'l2-predecessor-not-pass' }
    return checkL2Receipt(ctx.l2Dir, ctx.base, { plan_sha, predecessor_id, successor_id, completion_sha: c.rec.completion_sha, session_id: c.rec.session_id, detected_at: c.rec.detected_at }, ctx.now(), ctx.l2Trust || null)
  }
  return { adapter, ownerGate, completion, l2Receipt }
}

// ---- 한 바퀴(서버 진입점이 부른다): 진행 중 계획이 있으면 그것을, 없으면 새로 고른 계획을 step 에 넘긴다 ----
// o: { base, approvalDir, now?, txDir, ctx:{ppid,sessionsDir,procDir,notify,initialized} }
// 반환: step 결과 + { plan_sha?, skipped? } 또는 { status:'idle'|'held', reason }
async function visibleTick(o) {
  const nowFn = o.now || Date.now
  const p = H.hpaths(o.base)
  const sm = L.stopMarker(p, null); if (sm) return { status: 'held', reason: sm }
  const tg = H.readTarget(p); if (tg.err) return { status: 'held', reason: tg.err }
  const ap = activePlan(o.base); if (ap.reason) return { status: 'held', reason: ap.reason }
  let plan = ap.plan; let skipped
  if (!plan) {
    const ad = approvalDirErr(o.approvalDir, o.base); if (ad) return { status: 'held', reason: ad } // 승인 폴더 없음 = 고르지도 않는다
    if (!isObj(o.trust) || !o.trust.key) return { status: 'held', reason: o.trustErr || 'visible-trust-missing' } // 신뢰 검증키 없음 = 발송 0
    // 선택 포트(MC-LOCAL-AUTO-1622): 기본 = selectFresh. 로컬 자동 배정은 local-auto.linkedSelect(완료 확인된 서명 연결의 다음 요청 1건)로 바꾼다.
    const sel = (o.select || selectFresh)(o, tg.target, nowFn()); if (sel.reason) return { status: 'held', reason: sel.reason }
    skipped = sel.skipped
    if (!sel.jobs.length) return { status: 'idle', reason: sel.idle || 'no-approved-visible-request', skipped, skipped_total: sel.skipped_total }
    const rec = { schema: VPLAN_SCHEMA, policy: sel.policy, jobs: sel.jobs, at: new Date(nowFn()).toISOString() }
    rec.plan_sha = vplanSha(rec)
    const cz = L.probe(path.join(vpaths(o.base).closed, rec.plan_sha + '.json')); if (cz !== false) return { status: 'held', reason: cz === null ? 'visible-plans-unreadable' : 'visible-plan-already-closed', plan_sha: rec.plan_sha }
    const w = L.createDurable(path.join(vpaths(o.base).plans, rec.plan_sha + '.json'), rec)
    if (!w.ok) return { status: 'held', reason: 'visible-plan-unwritable' }
    const again = activePlan(o.base); if (again.reason || !again.plan || again.plan.plan_sha !== rec.plan_sha) return { status: 'held', reason: again.reason || 'visible-plan-race' }
    plan = again.plan
  }
  // require-l2 계획: 독립 L2 출처 검증 경로가 없으므로 대기하지 않고 발송 전에 명시적으로 정지한다(사유를 닫힘 기록에 남김). step 을 부르지 않으므로 예약·선점·발송 0.
  if (plan.policy === H.POLICY_L2 && !L2_SOURCE.verified) {
    // 계획의 요청마다 보류 기록(손댐 표시) → 닫힌 뒤 같은 요청이 새 계획으로 다시 골라져 발송되지 않게
    for (const j of plan.jobs) L.createDurable(path.join(p.hholds, j.request_id + '.json'), { request_id: j.request_id, reason: L2_SOURCE.reason, plan_sha: plan.plan_sha, at: new Date(nowFn()).toISOString() })
    const c = L.createDurable(path.join(vpaths(o.base).closed, plan.plan_sha + '.json'), { plan_sha: plan.plan_sha, status: 'stopped', reason: L2_SOURCE.reason, at: new Date(nowFn()).toISOString() })
    return { status: 'stopped', reason: L2_SOURCE.reason, mode: 'visible-handoff', plan_sha: plan.plan_sha, ...(c.ok ? {} : { close: 'unwritable' }), ...(skipped ? { skipped } : {}) }
  }
  const bound = Object.fromEntries(plan.jobs.map((j, i) => [j.request_id, { request_sha: j.request_sha, approval_sha: j.approval_sha, seq: j.seq, prev: i ? plan.jobs[i - 1].request_id : null }]))
  const deps = makeDeps({ ...o.ctx, base: o.base, approvalDir: o.approvalDir, trust: o.trust, l2Dir: o.l2Dir || null, bound, planSha: plan.plan_sha, txDir: o.txDir, now: nowFn })
  let r; try { r = await H.step({ base: o.base, plan: { plan_sha: plan.plan_sha, policy: plan.policy, jobs: plan.jobs.map((j) => ({ seq: j.seq, request_id: j.request_id })) }, now: nowFn, transcriptsDir: o.txDir, deps }) } catch (e) { r = { status: 'held', reason: 'step-error' } }
  if (r.status === 'completed' || r.status === 'stopped') {
    const c = L.createDurable(path.join(vpaths(o.base).closed, plan.plan_sha + '.json'), { plan_sha: plan.plan_sha, status: r.status, reason: String(r.reason || '').slice(0, 64), at: new Date(nowFn()).toISOString() })
    if (!c.ok) return { ...r, plan_sha: plan.plan_sha, close: 'unwritable' }
  }
  return { ...r, plan_sha: plan.plan_sha, ...(skipped ? { skipped } : {}) }
}

// ---- stdio MCP(줄 단위 JSON-RPC): capability 는 claude/channel 하나뿐(권한 중계·tools 없음) ----
const PROTOCOLS = ['2025-06-18', '2025-03-26', '2024-11-05']
const INSTRUCTIONS = `mc-queue 채널은 대표님이 승인한 ${RP.project} 고정 읽기 전용 작업만 인계합니다. 메시지의 지시 범위(읽기 전용 도구, 정해진 첫 줄·마지막 줄)만 따르고, 답장 도구는 없습니다.`
function serve(o) {
  const out = o.out || process.stdout
  const send = (m) => out.write(JSON.stringify(m) + '\n')
  let initialized = false; let busy = false; let timer = null; let last = ''
  const log = (x) => { if (!o.logFile) return; try { fs.appendFileSync(o.logFile, JSON.stringify({ at: new Date().toISOString(), pid: process.pid, ...x }) + '\n', { mode: 0o600 }) } catch (e) {} }
  const ctx = { ppid: o.ppid, sessionsDir: o.sessionsDir, procDir: o.procDir, initialized: () => initialized,
    notify: (params) => send({ jsonrpc: '2.0', method: 'notifications/claude/channel', params }) }
  // 승인 폴더·신뢰 검증키는 서버 시작 인자(환경 변수)로만 정하고, 키는 여기서 한 번 읽어 고정한다(이후 파일이 바뀌어도 무관). 메시지·요청·로그에서 받지 않는다.
  const tr = loadTrust(o.trustKey, o.trustFpr, o.base, o.approvalDir)
  log({ ev: 'start', enabled: o.enabled === true, mode: o.mode || 'visible', ...(o.startInfo ? { config: o.startInfo } : {}) }) // U1·U2 증거: 선택 모드·설정 경로
  const tick = async () => {
    if (o.enabled !== true || !initialized) return { status: 'disabled', reason: o.enabled !== true ? 'not-enabled' : 'not-initialized' }
    if (busy) return { status: 'held', reason: 'tick-busy' }
    busy = true
    let r; try { r = await (o.fire || visibleTick)({ base: o.base, approvalDir: o.approvalDir, l2Dir: o.l2Dir || null, trust: tr.trust || null, trustErr: tr.err, now: o.now, txDir: o.txDir, ctx }) } catch (e) { r = { status: 'error', reason: String(e && e.message).slice(0, 80) } }
    busy = false
    const k = r.status + ':' + (r.reason || ''); if (k !== last) { last = k; log({ ev: 'tick', status: r.status, reason: r.reason, request_id: r.request_id, stage: r.stage }) }
    return r
  }
  let buf = ''
  const onLine = (line) => {
    let m; try { m = JSON.parse(line) } catch (e) { return }
    if (!isObj(m)) return
    if (m.method === 'initialize' && m.id !== undefined) {
      const want = isObj(m.params) && m.params.protocolVersion
      send({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: PROTOCOLS.includes(want) ? want : PROTOCOLS[0], capabilities: { experimental: { 'claude/channel': {} } }, serverInfo: { name: SERVER, version: '0.1.0' }, instructions: INSTRUCTIONS } })
      return
    }
    if (m.method === 'notifications/initialized') { if (!initialized) { initialized = true; log({ ev: 'initialized', enabled: o.enabled === true }); if (o.enabled === true) timer = setInterval(tick, o.pollMs || LIMITS.POLL_MS) } return }
    if (m.method === 'ping' && m.id !== undefined) { send({ jsonrpc: '2.0', id: m.id, result: {} }); return }
    if (m.id !== undefined && typeof m.method === 'string') send({ jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'method not found' } })
  }
  const inp = o.in || process.stdin
  inp.setEncoding('utf8')
  inp.on('data', (c) => { buf += c; let i; while ((i = buf.indexOf('\n')) >= 0) { const l = buf.slice(0, i).trim(); buf = buf.slice(i + 1); if (l) onLine(l) } })
  inp.on('end', () => { if (timer) clearInterval(timer); if (o.exitOnEnd !== false) process.exit(0) })
  return { tick, ctx }
}

// 시작 모드 선택(U1): 환경변수 두 개가 동시에 켜지면 mode-conflict(비활성). 꺼져 있으면 'visible'(기존).
const DOC_ONE_ENV = 'MC_QUEUE_DOC_ONE'
const MODE_OFF = Object.freeze(['mode-conflict', 'mode-invalid'])
// main 이 serve 에 넘길 모드 판정만 분리(시험용): { mode, enabled }
function mainOptions(env, enabled) { const sel = modeFromEnv(env, enabled); return { mode: sel.mode, enabled: enabled && !MODE_OFF.includes(sel.mode) } }
function modeFromEnv(env, enabled) {
  if (!enabled) return { mode: 'disabled' }
  // '1' 도 빈 값도 아닌 값(true·yes·0 …) = 의도 불명 → 비활성(코드 L2 지적: 그대로 두면 다른 모드가 돌았다)
  for (const k of ['MC_QUEUE_LOCAL_AUTO', DOC_ONE_ENV]) if (env[k] !== undefined && env[k] !== '' && env[k] !== '1') return { mode: 'mode-invalid' }
  const la = env.MC_QUEUE_LOCAL_AUTO === '1'; const doc = env[DOC_ONE_ENV] === '1'
  if (la && doc) return { mode: 'mode-conflict' }
  return { mode: doc ? 'doc-one-v2' : la ? 'local-auto' : 'visible' }
}
module.exports = { modeFromEnv, mainOptions, DOC_ONE_ENV, RP, readTrusted, CRITERIA, TURN_END_BRIDGE, turnEndLinked, L2_SOURCE, l2rPayload, evaluate, passRevalidated, LEGACY_SCHEMAS, EVIDENCE_FIELDS, toolScopeOk, toolResultOk, ANCHOR_SCHEMA, ANCHOR_FIELDS, COMP_SCHEMA, COMP_FIELDS, anchorSha, compSha, txState, readAnchor, readAnchored, readCompletion, L2R_SCHEMA, L2R_FIELDS, l2rSha, checkL2Receipt, L2_DIR_ENV, VISIBLE_L2_POLICY, WARREN_WAKE, planPolicyFor, serve, makeDeps, visibleTick, loadTrust, vappPayload, spkiFpr, TRUST_KEY_ENV, TRUST_FPR_ENV, selectFresh, activePlan, eligible, readVisibleRequest, readVisibleApproval, approvalDirErr, vreqSha, vappSha, vplanSha, vpaths, VREQ_SCHEMA, VREQ_FIELDS, VAPP_SCHEMA, VAPP_FIELDS, APPROVAL_ENV, VISIBLE_SPECS, VISIBLE_SPEC_PINNED, visibleSpecSha, visibleKindOk, readRegistry, liveNamed, procStart, findHandoff, isQueueRecord, startEvidence, completionOf, verifyTargetFresh, doneLine, VISIBLE_TASKS, SERVER, ENABLE_ENV, BASE_ENV, LIMITS, READ_ONLY_TOOLS }
if (require.main === module) {
  const base = process.env[BASE_ENV]
  const enabled = process.env[ENABLE_ENV] === '1' && typeof base === 'string' && path.isAbsolute(base)
  const approvalDir = enabled && typeof process.env[APPROVAL_ENV] === 'string' && path.isAbsolute(process.env[APPROVAL_ENV]) ? process.env[APPROVAL_ENV] : null
  const env = (k) => (enabled && typeof process.env[k] === 'string' ? process.env[k] : null)
  // MC-LOCAL-AUTO-1622: MC_QUEUE_LOCAL_AUTO=1 이면 tick = local-auto.localAutoTick(서명 연결 + 선행 실제 완료로만 선택). 그 밖은 기존 visibleTick 그대로.
  // MAIA-A4 U1(사양 v0.6 §2.11-9): MC_QUEUE_DOC_ONE=1 이면 tick = doc-one v2(위임 체인 승인). 기본 off.
  //   두 모드가 동시에 켜지면 어느 쪽도 고르지 않고 비활성(기본 visibleTick 으로도 폴백하지 않음) — 시작 기록 mode-conflict.
  const sel = modeFromEnv(process.env, enabled)
  const LA = sel.mode === 'local-auto' ? require('./local-auto.cjs') : null
  const DOC = sel.mode === 'doc-one-v2' ? require('./doc-one.cjs') : null
  const repoAllow = LA ? LA.reposFromEnv(process.env[LA.REPOS_ENV]) : null
  const docCfg = DOC ? { repo: RP.cwd, rootFprFile: DOC.ROOT_FPR_FILE } : null
  serve({ ...(LA ? { fire: (x) => LA.localAutoTick({ ...x, repoAllow }) } : {}), ...(DOC ? { fire: (x) => DOC.serveFireV2(x, docCfg) } : {}),
    mode: sel.mode, startInfo: { exec: process.execPath, script: __filename, approvalDir, ...(docCfg ? { hookSettingsCandidates: DOC.HOOK_SETTINGS_FOR(docCfg.repo), rootFprFile: docCfg.rootFprFile, a4Dir: approvalDir ? DOC.a4Dir(approvalDir) : null } : {}) },
    enabled: mainOptions(process.env, enabled).enabled, base, approvalDir, l2Dir: enabled && typeof process.env[L2_DIR_ENV] === 'string' && path.isAbsolute(process.env[L2_DIR_ENV]) ? process.env[L2_DIR_ENV] : null, trustKey: env(TRUST_KEY_ENV), trustFpr: env(TRUST_FPR_ENV), ppid: process.ppid, sessionsDir: path.join(os.homedir(), '.claude', 'sessions'), procDir: RP.procDir, txDir: A.transcriptsDirFor(MC_CWD),
    logFile: enabled ? path.join(base, 'mc-queue-channel.log') : null })
}
