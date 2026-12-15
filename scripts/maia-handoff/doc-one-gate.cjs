#!/usr/bin/env node
'use strict'
// MC-DOC-ONE-HARDEN-2247 — PreToolUse 훅 진입점(후보, 어디에도 등록하지 않았다). 열린 단건 문서 작업이 있으면 그 경계 밖 도구를 거부한다.
// 사용: node doc-one-gate.cjs --base <abs> --repo <abs>   (stdin = Claude Code PreToolUse JSON)
// 결과: 허용 = 종료 0(출력 없음) / 거부 = 종료 2 + stderr 사유. 인자·입력·상태를 판단할 수 없으면 거부(종료 2).
const path = require('path')
let code = 2; let why = 'gate-error'
try {
  const a = process.argv.slice(2); const arg = (k) => { const i = a.indexOf(k); return i >= 0 ? a[i + 1] : undefined }
  const base = arg('--base'); const repo = arg('--repo')
  if (typeof base !== 'string' || !path.isAbsolute(base) || typeof repo !== 'string' || !path.isAbsolute(repo)) throw new Error('gate-args')
  let raw = ''; try { raw = require('fs').readFileSync(0, 'utf8') } catch (e) { throw new Error('gate-input') }
  const p = JSON.parse(raw)
  const r = require('./doc-one.cjs').toolGate({ base, repo }, { name: p && p.tool_name, input: p && p.tool_input }, process.env.MAIA_DOC_ONE_PROBE || null)
  if (r.allow === true) code = 0; else why = r.reason || 'denied'
} catch (e) { why = String(e && e.message || 'gate-error').slice(0, 60) }
if (code !== 0) process.stderr.write('doc-one boundary: ' + why + '\n')
process.exit(code)
