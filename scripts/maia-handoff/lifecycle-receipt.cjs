#!/usr/bin/env node
'use strict'
// MC-LIFECYCLE-WIRE-2035 — 워렌 발송 영수증 생성 지점(후보). 발송은 하지 않는다.
// 워렌(또는 대표님 도구)이 보낼 문구를 **보내기 직전** 표준입력으로 넘기면 sha256 만 계산해 영수증 1건을 배타 생성(0600)한다. 원문 미저장.
//   순서 계약: 영수증 기록 → 같은 바이트를 그대로 발송. 문구가 한 글자라도 달라지면 해시 불일치로 출처는 unconfirmed 로 남는다(실패 닫힘).
//   대상 세션: --session <id> 또는 --session-name MC_DESKTOP(등록에서 살아있는 대화형·cwd 일치 세션이 정확히 하나일 때만 그 sessionId). /clear 뒤 새 ID 를 따라간다.
//   transport = local | rc 만(채널은 큐 발송 기록이 근거라 여기서 만들지 않는다).
// 영수증은 출처 메타데이터일 뿐 승인·서명·L2·다음 작업 착수 근거가 아니다. lifecycle-adapter.sourceOf 가 트랜스크립트의 같은 해시 입력 1건 + human origin + 접수 이전 시각일 때만 출처로 쓴다.
const fs = require('fs')
const os = require('os')
const path = require('path')
const LC = require('./lifecycle.cjs')
const INS = require('./lifecycle-install.cjs')

// f: { receiptsDir, task, mode, transport, session?, sessionName?, cwd?, regDir? }
function writeReceipt(f, text, nowMs, o) {
  if (typeof f.receiptsDir !== 'string' || !path.isAbsolute(f.receiptsDir)) return { ok: false, reason: 'receipts-dir' }
  if (!['local', 'rc'].includes(f.transport)) return { ok: false, reason: 'transport' }
  if (typeof text !== 'string' || !text.length) return { ok: false, reason: 'empty-text' }
  let sid = f.session
  if (!sid) {
    if (!f.sessionName) return { ok: false, reason: 'session' }
    const ls = INS.liveSessions({ regDir: f.regDir, name: f.sessionName, cwd: f.cwd, ports: o && o.ports, procDir: o && o.procDir })
    if (ls.err) return { ok: false, reason: ls.err }
    if (ls.sessions.length !== 1) return { ok: false, reason: ls.sessions.length ? 'session-ambiguous' : 'session-off' }
    sid = ls.sessions[0].session_id
  }
  const r = LC.makeReceipt({ task: f.task, session: sid, mode: f.mode, transport: f.transport }, text, nowMs)
  if (r.error) return { ok: false, reason: r.error }
  fs.mkdirSync(f.receiptsDir, { recursive: true, mode: 0o700 })
  const file = path.join(f.receiptsDir, `${r.task_id}.${r.prompt_sha.slice(0, 12)}.json`)
  try { const fd = fs.openSync(file, 'wx', 0o600); try { fs.writeSync(fd, JSON.stringify(r) + '\n'); fs.fsyncSync(fd) } finally { fs.closeSync(fd) } } catch (e) { return { ok: false, reason: e.code === 'EEXIST' ? 'receipt-exists' : 'receipt-unwritable' } }
  return { ok: true, file, receipt: r }
}

module.exports = { writeReceipt }

if (require.main === module) {
  const a = process.argv.slice(2)
  const opt = (k) => { const i = a.indexOf(k); return i >= 0 ? a[i + 1] : undefined }
  if (a[0] !== 'write') { process.stdout.write(JSON.stringify({ status: 'usage', usage: 'write --receipts-dir D --task T --mode auto|direct --transport local|rc (--session SID | --session-name MC_DESKTOP [--cwd C] [--reg-dir R]) < exact-text' }) + '\n'); process.exitCode = 2 }
  else {
    let text = ''; try { text = fs.readFileSync(0, 'utf8') } catch (e) {}
    const r = writeReceipt({ receiptsDir: opt('--receipts-dir'), task: opt('--task'), mode: opt('--mode'), transport: opt('--transport'), session: opt('--session'), sessionName: opt('--session-name'), cwd: opt('--cwd') || INS.DEFAULTS.cwd, regDir: opt('--reg-dir') || path.join(os.homedir(), '.claude', 'sessions') }, text, Date.now())
    process.stdout.write(JSON.stringify(r.ok ? { ok: true, file: r.file, task_id: r.receipt.task_id, session_id: r.receipt.session_id, prompt_sha: r.receipt.prompt_sha } : r) + '\n'); process.exitCode = r.ok ? 0 : 3
  }
}
