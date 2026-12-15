#!/usr/bin/env node
// MC 전용 자동 완료→발행 어댑터 [MC-WAKE-AUTO-1542] — 수동 drain 제거.
// 1) claim: 작업이 끝날 때 같은 가시 MC_DESKTOP 세션이 작업 ID·커밋을 '완료 청구'로 남긴다(검증 아님, 대기 기록).
// 2) tick: 청구를 그 세션 트랜스크립트로 독립 확인한다 —
//    최종 assistant 메시지(end_turn, 도구 없음)의 마지막 줄 = `MAIA-TASK-END <task_id> <commit40>` 정확히 1건,
//    정상 종료 = (a) 같은 세션의 Stop 훅 안에서 그 메시지가 본선 마지막 기록 또는 (b) 그 메시지에 연결된 stop_hook_summary(continuation 막힘 아님),
//    커밋이 허용 저장소에 실재. 통과 시 원본 완료 시각(그 메시지 시각)으로 실제 TASK_COMPLETED 기록 → outbox scan → drain.
// 3) 구동: 세션 범위 훅(`claude --settings <파일>`, Stop·SessionStart) 또는 VS Code 보이는 터미널 `watch`. 전역 훅·타이머·헤드리스 없음.
// 실제 외부 발행은 MAIA_WAKE_ENABLE=1 일 때만(wake-sender). 대상·줄 형식은 wake-sender 고정.
// 처리 분리: 병행 = 잠금 busy · 실패 = rejected/ · 오래된 청구 = expired/ · 사용자 입력에 표지 = rejected(marker-in-user-input) · 대기 = claims/ 유지.
'use strict'
const fs = require('fs')
const os = require('os')
const path = require('path')
const B = require('./handoff-bus.cjs')
const W = require('./wake-adapter.cjs')
const SB = require('./stop-hook-bridge.cjs') // MC-WIN-STOP-EVIDENCE-1910
const S = require('./wake-sender.cjs')

const MC_CWD = '/home/bestconsulting/mission-control'
const SESSION_NAME = 'MC_DESKTOP'
const PROJECT = 'MC'
const REPO_ALLOW = Object.freeze([MC_CWD, path.resolve(__dirname, '..', '..')])
const CLAIM_SCHEMA = 'maia.wake.claim.v1'
const MAX_TRANSCRIPT = 256 * 1024 * 1024
const CLOCK_TOL_MS = 5000
const marker = (task, commit) => `MAIA-TASK-END ${task} ${commit}`

const autoDir = (o) => path.resolve(o.autoDir || process.env.MAIA_WAKE_AUTO_DIR || path.join(os.homedir(), '.maia', 'wake-auto'))
const regDir = (o) => o.regDir || path.join(os.homedir(), '.claude', 'sessions')
const projDir = (o) => o.projDir || path.join(os.homedir(), '.claude', 'projects', MC_CWD.replace(/[^A-Za-z0-9]/g, '-'))
const ad = (o, n) => path.join(autoDir(o), n)
function ensure(o) { for (const n of ['claims', 'confirmed', 'rejected', 'expired']) fs.mkdirSync(ad(o, n), { recursive: true, mode: 0o700 }); fs.chmodSync(autoDir(o), 0o700) }
const isObj = (x) => x && typeof x === 'object' && !Array.isArray(x)

// ---------------- 세션 확인: 살아있는 대화형 MC_DESKTOP, cwd = MC ----------------
function liveMcSession(o, sid) {
  let names = []; try { names = fs.readdirSync(regDir(o)).filter(n => /^\d+\.json$/.test(n)) } catch (e) { return 'registry-missing' }
  for (const n of names) {
    let j; try { j = JSON.parse(fs.readFileSync(path.join(regDir(o), n), 'utf8')) } catch (e) { continue }
    if (!isObj(j) || j.sessionId !== sid) continue
    if (j.kind !== 'interactive') return 'not-interactive'
    if (j.name !== SESSION_NAME) return 'not-mc-desktop'
    if (j.cwd !== MC_CWD) return 'cwd'
    const ps = (o.procStart || S.procStart)(j.pid); if (!ps || String(j.procStart) !== ps) return 'session-not-live'
    return null
  }
  return 'session-not-found'
}

// ---------------- 청구 ----------------
function claim(o, f, nowMs) {
  ensure(o)
  if (!B.RE.task.test(f.task || '')) return { status: 'rejected', reason: 'task' }
  if (!B.RE.session.test(f.session || '')) return { status: 'rejected', reason: 'session' }
  const repo = path.resolve(f.repoDir || '')
  if (!REPO_ALLOW.includes(repo) && !(o.repoAllow || []).includes(repo)) return { status: 'rejected', reason: 'repo-not-allowed' }
  if (!B.verifyCommit(repo, f.commit)) return { status: 'rejected', reason: 'commit-not-in-repo' }
  const ev = [].concat(f.evidence || []); if (!ev.length || ev.length > 5 || ev.some(B.unsafeText)) return { status: 'rejected', reason: 'evidence' }
  const why = liveMcSession(o, f.session); if (why) return { status: 'rejected', reason: why }
  const transcript = path.join(projDir(o), f.session + '.jsonl'); if (!fs.existsSync(transcript)) return { status: 'rejected', reason: 'transcript-missing' }
  const origin = f.origin === 'wake' ? 'wake' : 'direct' // 착수 출처 기록(자동 기동 여부를 섞지 않는다). 발행 판단에는 쓰지 않는다
  const rec = { schema: CLAIM_SCHEMA, task_id: f.task, session_id: f.session, commit: f.commit, repo_dir: repo, evidence: ev, origin, transcript, claimed_at: B.utcNow(nowMs) }
  const file = path.join(ad(o, 'claims'), f.task + '.json')
  for (const n of ['confirmed', 'rejected', 'expired']) if (fs.existsSync(path.join(ad(o, n), f.task + '.json'))) return { status: 'exists', where: n }
  if (B.writeExclusive(file, rec)) return { status: 'claimed', marker: marker(f.task, f.commit) }
  const prev = JSON.parse(fs.readFileSync(file, 'utf8'))
  return prev.session_id === rec.session_id && prev.commit === rec.commit ? { status: 'duplicate', marker: marker(f.task, f.commit) } : { status: 'conflict' }
}

// ---------------- 트랜스크립트 증거 ----------------
const textOf = (c) => (typeof c === 'string' ? c : Array.isArray(c) ? c.filter(x => x && x.type === 'text' && typeof x.text === 'string').map(x => x.text).join('\n') : '')
const lastLine = (t) => { const ls = t.split('\n').map(x => x.trim()).filter(Boolean); return ls.length ? ls[ls.length - 1] : '' }
function readEntries(file) {
  const st = fs.statSync(file); if (!st.isFile() || st.size > MAX_TRANSCRIPT) throw new Error('transcript-untrusted')
  const out = []
  for (const l of fs.readFileSync(file, 'utf8').split('\n')) { if (!l) continue; try { const e = JSON.parse(l); if (isObj(e)) out.push(e) } catch (e) {} }
  return out
}
// mode: 'summary'(연결된 stop_hook_summary 필요) | 'stop-hook'(같은 세션 Stop 훅 안: 그 메시지가 본선 마지막 대화 기록이면 정상 종료)
function endEvidence(entries, c, mode) {
  const mk = marker(c.task_id, c.commit)
  const es = entries.filter(e => e.sessionId === c.session_id && e.isSidechain !== true)
  // 사용자 직접 입력(또는 채널·붙여넣기)에 표지가 있으면 그 청구는 신뢰하지 않는다
  if (es.some(e => e.type === 'user' && textOf(isObj(e.message) ? e.message.content : null).includes(mk))) return { reject: 'marker-in-user-input' }
  const byMsg = new Map()
  es.forEach((e, i) => { if (e.type === 'assistant' && isObj(e.message) && typeof e.message.id === 'string') { const a = byMsg.get(e.message.id) || []; a.push(i); byMsg.set(e.message.id, a) } })
  const hits = []
  for (const idxs of byMsg.values()) {
    const recs = idxs.map(i => es[i]); const last = recs[recs.length - 1]
    if (last.message.stop_reason !== 'end_turn') continue
    if (lastLine(recs.map(r => textOf(r.message.content)).join('\n')) !== mk) continue
    if (recs.some(r => Array.isArray(r.message.content) && r.message.content.some(x => x && x.type === 'tool_use'))) continue
    hits.push({ last, li: idxs[idxs.length - 1] })
  }
  if (!hits.length) return { wait: 'end-not-found' }
  if (hits.length > 1) return { reject: 'marker-duplicate' }
  const { last, li } = hits[0]
  if (last.cwd !== (typeof c.cwd === 'string' ? c.cwd : MC_CWD)) return { reject: 'cwd' } // MC-LOCAL-AIV-MD-1755: 호출자가 활성 경로 cwd 를 준다(없으면 MC)
  const t = Date.parse(last.timestamp); if (!Number.isFinite(t)) return { reject: 'timestamp' }
  if (t < Date.parse(c.claimed_at) - CLOCK_TOL_MS) return { reject: 'end-before-claim' }
  const at = B.utcNow(t)
  const linked = es.findIndex((e, i) => i > li && e.type === 'system' && e.subtype === 'stop_hook_summary' && e.parentUuid === last.uuid)
  if (linked >= 0) return es[linked].preventedContinuation === true ? { wait: 'continuation-prevented' } : { ok: true, at, evidence: 'stop-hook-summary', uuid: last.uuid }
  // MC-WIN-STOP-EVIDENCE-1910: Windows 경로만(호출자가 winStopBridge:true) — 그 턴의 첫 summary 가 검증된 네이티브 Stop attachment 정확히 1단 경유일 때
  if (c.winStopBridge === true) {
    const si = es.findIndex((e, i) => i > li && e.type === 'system' && e.subtype === 'stop_hook_summary')
    if (si >= 0 && es[si].preventedContinuation === true) return { wait: 'continuation-prevented' }
    const b = si >= 0 ? SB.winStopBridge(es, si, last, li, c.session_id, c.cwd) : null
    if (b && b.ok) return { ok: true, at, evidence: 'stop-hook-summary-via-stop-attachment', uuid: last.uuid, bridge_uuid: b.bridge_uuid, bridge_hops: b.hops }
  }
  if (mode === 'stop-hook' && !es.slice(li + 1).some(e => e.type === 'user' || e.type === 'assistant')) return { ok: true, at, evidence: 'stop-hook', uuid: last.uuid }
  return { wait: 'turn-end-unlinked' }
}

// ---------------- tick: 청구 확인 → 실제 완료 기록 → outbox 재조정·발행 ----------------
function tick(o, nowMs, ctx) {
  ctx = ctx || {}
  ensure(o); S.ensureDirs(o)
  const release = S.acquireLock({ outbox: autoDir(o) }, 'auto.lock')
  const out = { status: 'ok', confirmed: [], waiting: [], rejected: [], expired: [], drain: null }
  if (!release) { out.status = 'busy'; return out }
  try {
    const names = fs.readdirSync(ad(o, 'claims')).filter(n => /^[A-Za-z0-9._-]{1,64}\.json$/.test(n)).sort()
    for (const n of names) {
      const file = path.join(ad(o, 'claims'), n)
      const move = (to, extra) => { const rec = { ...c, ...extra }; B.writeExclusive(path.join(ad(o, to), n), rec); fs.unlinkSync(file) }
      let c; try { c = JSON.parse(fs.readFileSync(file, 'utf8')) } catch (e) { out.rejected.push({ task: n, reason: 'claim-unreadable' }); continue }
      if (!isObj(c) || c.schema !== CLAIM_SCHEMA || n !== c.task_id + '.json') { out.rejected.push({ task: n, reason: 'claim-invalid' }); continue }
      if (nowMs - Date.parse(c.claimed_at) > W.TTL_MS) { move('expired', { expired_at: B.utcNow(nowMs) }); out.expired.push(c.task_id); continue }
      const mode = ctx.event === 'Stop' && ctx.session_id === c.session_id ? 'stop-hook' : 'summary'
      let ev; try { ev = endEvidence(readEntries(c.transcript), c, mode) } catch (e) { out.waiting.push({ task: c.task_id, reason: 'transcript-unreadable' }); continue }
      if (ev.reject) { move('rejected', { rejected_at: B.utcNow(nowMs), reason: ev.reject }); out.rejected.push({ task: c.task_id, reason: ev.reject }); continue }
      if (ev.wait) { out.waiting.push({ task: c.task_id, reason: ev.wait }); continue }
      const p = B.promoteCompletion({ project: PROJECT, session_id: c.session_id, task_id: c.task_id, synthetic: false, commit: c.commit, evidence: c.evidence, at: ev.at }, c.repo_dir)
      if (!p.ok) { move('rejected', { rejected_at: B.utcNow(nowMs), reason: p.reason }); out.rejected.push({ task: c.task_id, reason: p.reason }); continue }
      const w = B.writeEvent(o.handoffRoot, 'live', p.event)
      if (w.status !== 'written' && w.status !== 'duplicate') { out.waiting.push({ task: c.task_id, reason: 'event-' + w.status }); continue }
      move('confirmed', { event_id: p.event.event_id, completed_at: ev.at, end_evidence: ev.evidence, end_uuid: ev.uuid, confirmed_at: B.utcNow(nowMs) })
      out.confirmed.push({ task: c.task_id, event_id: p.event.event_id, at: ev.at, evidence: ev.evidence })
    }
  } finally { release() }
  // 시작·종료마다 outbox 재조정: 등록(멱등) → drain(잠금·원격 대조·기본 OFF)
  const so = { repoDirs: [...new Set([...REPO_ALLOW, ...(o.repoAllow || [])])], handoffRoot: o.handoffRoot, outbox: o.outbox }
  out.scan = { enqueued: S.scan(so, nowMs).enqueued }
  out.drain = S.drain(so, nowMs, { env: o.env, run: o.run })
  return out
}

function status(o) {
  ensure(o)
  const ls = (n) => fs.readdirSync(ad(o, n)).filter(x => x.endsWith('.json')).map(x => x.slice(0, -5)).sort()
  return { auto_dir: autoDir(o), claims: ls('claims'), confirmed: ls('confirmed'), rejected: ls('rejected'), expired: ls('expired'), sender: S.status({ outbox: o.outbox }) }
}

// 세션 범위 설정 파일(전역·프로젝트 설정은 건드리지 않음). claude --settings <파일> 로 그 세션에만 적용.
function install(o, enable) {
  ensure(o)
  const cmd = `${enable ? 'MAIA_WAKE_ENABLE=1 ' : ''}node ${JSON.stringify(path.join(__dirname, 'wake-auto.cjs'))} hook`
  const hook = [{ hooks: [{ type: 'command', command: cmd, timeout: 60 }] }]
  const file = ad(o, 'session-settings.json')
  fs.writeFileSync(file, JSON.stringify({ hooks: { SessionStart: hook, Stop: hook } }, null, 1) + '\n', { mode: 0o600 })
  return { settings: file, enabled: !!enable, launch: `cd ${MC_CWD} && claude -n ${SESSION_NAME} --settings ${file}` }
}

module.exports = { MC_CWD, SESSION_NAME, REPO_ALLOW, marker, autoDir, liveMcSession, claim, endEvidence, tick, status, install }

if (require.main === module) {
  const a = process.argv.slice(2); const cmd = a[0]
  const opt = (k) => { const i = a.indexOf(k); return i > 0 ? a[i + 1] : undefined }
  const opts = (k) => a.flatMap((x, i) => (x === k ? [a[i + 1]] : []))
  const o = {}
  const log = (obj) => { try { fs.appendFileSync(ad(o, 'auto.log'), JSON.stringify({ at: B.utcNow(), ...obj }) + '\n', { mode: 0o600 }) } catch (e) {} }
  if (cmd === 'claim') {
    process.stdout.write(JSON.stringify(claim(o, { task: opt('--task'), commit: opt('--commit'), repoDir: opt('--repo-dir'), session: opt('--session'), evidence: opts('--evidence'), origin: opt('--origin') }, Date.now())) + '\n')
  } else if (cmd === 'tick') {
    process.stdout.write(JSON.stringify(tick(o, Date.now()), null, 1) + '\n')
  } else if (cmd === 'status') {
    process.stdout.write(JSON.stringify(status(o), null, 1) + '\n')
  } else if (cmd === 'install') {
    process.stdout.write(JSON.stringify(install(o, a.includes('--enable')), null, 1) + '\n')
  } else if (cmd === 'hook') {
    // 훅: stdin 의 Stop/SessionStart 입력만. 표준출력 없음(턴을 막거나 바꾸지 않음), 항상 exit 0. 결과는 로컬 auto.log.
    let raw = ''; try { raw = fs.readFileSync(0, 'utf8').slice(0, 1 << 20) } catch (e) {}
    let p = null; try { p = JSON.parse(raw) } catch (e) {}
    const ctx = isObj(p) ? { event: p.hook_event_name, session_id: p.session_id } : {}
    try {
      let r = tick(o, Date.now(), ctx)
      for (let i = 0; i < 3 && ctx.event === 'Stop' && r.waiting.some(w => w.reason === 'end-not-found'); i++) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000); r = tick(o, Date.now(), ctx) }
      log({ hook: ctx.event || '?', session: ctx.session_id || null, confirmed: r.confirmed, waiting: r.waiting, rejected: r.rejected, expired: r.expired, drain: r.drain && { status: r.drain.status, results: r.drain.results } })
    } catch (e) { log({ hook: ctx.event || '?', error: String(e && e.message || e).slice(0, 80) }) }
    process.exit(0)
  } else if (cmd === 'watch') {
    // VS Code 보이는 터미널용: 시작 시 즉시 재조정, 이후 20초마다. Ctrl+C 로 종료.
    const once = () => { try { const r = tick(o, Date.now(), {}); const line = { status: r.status, confirmed: r.confirmed, waiting: r.waiting, rejected: r.rejected, expired: r.expired, drain: r.drain && r.drain.status, results: r.drain && r.drain.results }; process.stdout.write(B.utcNow() + ' ' + JSON.stringify(line) + '\n'); log({ watch: true, ...line }) } catch (e) { process.stdout.write('error ' + String(e && e.message) + '\n') } }
    process.stdout.write(`wake-auto watch (enable=${S.enabled()}) — Ctrl+C 로 종료\n`); once(); setInterval(once, 20000)
  } else { process.stderr.write('usage: wake-auto.cjs claim --task T --commit SHA --repo-dir D --session SID --evidence "..." | tick | status | install [--enable] | hook | watch\n'); process.exit(2) }
}
