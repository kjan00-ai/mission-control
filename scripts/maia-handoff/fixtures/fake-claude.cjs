#!/usr/bin/env node
// 시험 전용 가짜 Claude CLI: stream-json 모양만 흉내 낸다. FAKE_MODE 로 실패 형태를 고른다. 실제 CLI·네트워크와 무관.
'use strict'
const fs = require('fs'); const path = require('path')
const argv = process.argv.slice(2)
const sid = argv[argv.indexOf('--session-id') + 1]
let mode = process.env.FAKE_MODE || 'ok'
if (process.env.FAKE_COUNT) fs.appendFileSync(process.env.FAKE_COUNT, 'x')
const emit = (o) => process.stdout.write(JSON.stringify(o) + '\n')
let input = ''
process.stdin.on('data', (c) => { input += c }).on('end', () => {
  const task = (/MAIA-ACK (\S+)$/.exec(input) || [])[1] || '?'
  if (process.env.FAKE_MODE_BY_TASK) { const m = JSON.parse(process.env.FAKE_MODE_BY_TASK)[task]; if (m) mode = m }
  if (mode === 'output-before-init') emit({ type: 'assistant', session_id: sid, message: { content: [{ type: 'text', text: 'MAIA-ACK ' + task }] } })
  if (mode === 'hang') { setInterval(() => {}, 1000); return }
  if (mode === 'foreign-first') emit({ type: 'system', subtype: 'hook_started', session_id: '00000000-0000-4000-8000-0000000000ff' })
  else emit({ type: 'system', subtype: 'hook_started', session_id: sid })
  if (mode !== 'missing-init') {
    emit({ type: 'system', subtype: 'init', session_id: mode === 'fake-session' ? '00000000-0000-4000-8000-0000000000fe' : mode === 'init-no-session' ? undefined : sid,
      cwd: mode === 'wrong-cwd' ? '/' : process.cwd(), tools: mode === 'tools' ? ['Bash'] : [], model: 'fake-model', permissionMode: 'default', claude_code_version: '0.0.0-fake', uuid: '11111111-2222-4333-8444-555555555555' })
  }
  if (mode === 'modify') fs.writeFileSync(path.join(process.cwd(), 'changed.txt'), 'x')
  const now = Date.now()
  if (process.env.FAKE_TX_DIR) {
    const rec = (type, message, ts) => JSON.stringify({ type, message, timestamp: new Date(ts).toISOString(), sessionId: sid, uuid: 'u' + Math.random().toString(16).slice(2, 10) })
    const usage = { input_tokens: 10, cache_read_input_tokens: 1000, cache_creation_input_tokens: 0, output_tokens: 10 }
    fs.writeFileSync(path.join(process.env.FAKE_TX_DIR, sid + '.jsonl'), [rec('user', { role: 'user', content: input }, now - 5000), rec('assistant', { role: 'assistant', content: [{ type: 'text', text: 'MAIA-ACK ' + task }], stop_reason: 'end_turn', usage }, now - 4000)].join('\n') + '\n')
  }
  if (mode === 'no-result') { setTimeout(() => process.exit(0), 50); return }
  if (mode === 'init-only') { setTimeout(() => process.exit(0), 50); return }
  if (mode === 'no-output') { emit({ type: 'result', subtype: 'success', is_error: false, num_turns: 1, session_id: sid, result: '' }); setTimeout(() => process.exit(0), 50); return }
  if (mode === 'empty-output') { emit({ type: 'assistant', session_id: sid, message: { content: [{ type: 'thinking', thinking: '' }] } }); setInterval(() => {}, 1000); return }
  if (mode === 'other-id') { emit({ type: 'assistant', session_id: sid, message: { content: [{ type: 'text', text: 'MAIA-ACK MC-OTHER-TASK' }] } }); emit({ type: 'result', subtype: 'success', is_error: false, num_turns: 1, session_id: sid, result: 'MAIA-ACK MC-OTHER-TASK' }); setTimeout(() => process.exit(0), 50); return }
  emit({ type: 'assistant', session_id: sid, message: { content: [{ type: 'text', text: 'MAIA-ACK ' + task }] } })
  emit({ type: 'result', subtype: 'success', is_error: false, num_turns: 1, session_id: sid, result: mode === 'bad-ack' ? 'nope' : 'MAIA-ACK ' + task })
  setTimeout(() => process.exit(0), Number(process.env.FAKE_DELAY_MS || 10))
})
