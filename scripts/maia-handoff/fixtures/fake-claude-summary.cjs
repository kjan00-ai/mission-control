#!/usr/bin/env node
// 시험 전용 가짜 Claude CLI (live-runner 요약 작업용): stream-json 모양만 흉내 낸다. FAKE_MODE 로 실패 형태를 고른다. 실제 CLI·네트워크와 무관.
'use strict'
const fs = require('fs'); const path = require('path')
const argv = process.argv.slice(2)
const sid = argv[argv.indexOf('--session-id') + 1]
const mode = process.env.FAKE_MODE || 'ok'
if (process.env.FAKE_COUNT) fs.appendFileSync(process.env.FAKE_COUNT, 'x')
if (process.env.FAKE_ARGV) fs.writeFileSync(process.env.FAKE_ARGV, JSON.stringify(argv))
const emit = (o) => process.stdout.write(JSON.stringify(o) + '\n')
let input = ''
process.stdin.on('data', (c) => { input += c }).on('end', () => {
  if (process.env.FAKE_PROMPT) fs.writeFileSync(process.env.FAKE_PROMPT, input)
  const task = (/작업 (MC-LIVE-[0-9T]+-[0-9a-f]+)/.exec(input) || [])[1] || '?'
  let ev = {}; try { ev = JSON.parse(input.slice(input.indexOf('EVIDENCE: ') + 10)) } catch (e) {}
  const pass = ev.tracked_clean && ev.syntax && ev.syntax.ok === ev.syntax.total && (ev.tests || []).every((t) => t.exit === 0 && t.fail === 0)
  if (mode === 'hang') { setInterval(() => {}, 1000); return }
  emit({ type: 'system', subtype: 'init', session_id: sid, cwd: process.cwd(), tools: mode === 'tools' ? ['Bash'] : [], model: 'fake-model', permissionMode: 'default', claude_code_version: '0.0.0-fake', uuid: '11111111-2222-4333-8444-555555555555' })
  if (mode === 'init-only') { emit({ type: 'result', subtype: 'success', is_error: false, num_turns: 0, session_id: sid, result: 'x' }); setTimeout(() => process.exit(0), 10); return } // init 만 있고 모델 출력 없음 = 착수 아님
  if (mode === 'modify') fs.writeFileSync(path.join(process.cwd(), 'f'), 'changed')
  // 실행 도중 워렌 승인이 사라짐(합성 폴더 FAKE_WARREN 안의 승인 파일만 지운다) — 완료 게시 직전 범위 재확인 시험용
  if (mode === 'unwarren' && process.env.FAKE_WARREN) for (const n of fs.readdirSync(process.env.FAKE_WARREN)) if (/^mc-live-runner-warren-approval-/.test(n)) fs.unlinkSync(path.join(process.env.FAKE_WARREN, n))
  const verdict = mode === 'wrong-verdict' ? (pass ? 'FAIL' : 'PASS') : pass ? 'PASS' : 'FAIL'
  let text = `MAIA-SUMMARY ${mode === 'other-id' ? 'MC-LIVE-20000101T000000-000000' : task}\n판정: ${verdict}\n문법 ${ev.syntax && ev.syntax.ok}/${ev.syntax && ev.syntax.total}, 시험 ${(ev.tests || []).length}건.`
  if (mode === 'chatty') text = text + '\n추가\n추가\n추가'
  emit({ type: 'assistant', session_id: sid, message: { content: [{ type: 'text', text }] } })
  emit({ type: 'result', subtype: mode === 'error-result' ? 'error_during_execution' : 'success', is_error: mode === 'error-result', num_turns: 1, session_id: sid, result: text })
  setTimeout(() => process.exit(mode === 'exit-nonzero' ? 7 : 0), 10) // exit-nonzero: 정상 결과 스트림을 낸 뒤 종료 코드 7 (CLI close 상태 검증 시험용)
})
