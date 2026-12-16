'use strict'
// U3 무해 훅 시험: 값은 기록하지 않음, 표지 있을 때만 종료 2, 실제 실행(표준입력) 종료 코드.
const test = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { spawnSync } = require('child_process')
const P = require('./u3-hook-shell-probe.cjs')

const payload = { session_id: 's1', hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: { file_path: '/secret/very-private-path.env' } }
test('기록은 키·도구 이름만 — 경로·값·인자 내용은 남기지 않는다', () => {
  const r = P.summarize(JSON.stringify(payload), { SHELL: '/bin/bash', TOKEN: 'ghp_xxx' }, ['/usr/bin/node', '/x/probe.cjs', '--secret=1'], 7, '/w', 'linux')
  const s = JSON.stringify(r)
  assert.ok(!s.includes('very-private-path') && !s.includes('ghp_') && !s.includes('--secret'))
  assert.deepStrictEqual([r.input.tool_name, r.input.tool_input_keys, r.argv, r.shell.SHELL], ['Read', ['file_path'], ['node', 'probe.cjs', '<arg>'], '/bin/bash'])
  assert.strictEqual(P.decide(r).code, 0)
  assert.strictEqual(P.decide(P.summarize('not json ' + P.MARK, {}, [], 1, '/', 'win32')).code, 2)
})
test('실제 실행: 표준입력 → 기본 종료 0, 표지 → 종료 2 + stderr, 기록 파일 1개씩', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'u3p-')); const env = { ...process.env, HOME: home, USERPROFILE: home }
  const run = (s) => spawnSync(process.execPath, [path.join(__dirname, 'u3-hook-shell-probe.cjs')], { input: s, env, encoding: 'utf8' })
  const a = run(JSON.stringify(payload)); assert.strictEqual(a.status, 0); assert.strictEqual(a.stderr, '')
  const b = run(JSON.stringify({ ...payload, tool_name: 'Glob', tool_input: { pattern: P.MARK } })); assert.strictEqual(b.status, 2); assert.match(b.stderr, /U3 probe/)
  const files = fs.readdirSync(path.join(home, '.maia', 'u3-probe')); assert.strictEqual(files.length, 2)
})
