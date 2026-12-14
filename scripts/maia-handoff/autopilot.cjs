#!/usr/bin/env node
// 제한된 1회 자동 연결(MC-MAIA-AUTO-1210, 런북 §13): 검증된 완료 → 미리 승인된 다음 작업 1건 자동 선택 → 실제 Claude 기동
//   → 같은 작업 ID·실행 세션 ID 의 시작 근거 자동 저장 → (무변경 시험 작업이면) 다음 단계용 완료 게시. 한 번 실행에 한 건만, 상주 없음.
// 재사용: next-link(등록·승인·prepare·markSent·confirmStart·linkState·sessionGate), slot-waiter(arm·publish·checkSlot), handoff-bus(writeExclusive·promoteCompletion).
// 경계(하지 않는 것):
//   - 실행 입력은 코드에 고정된 작업 카탈로그(CATALOG)와 그 해시뿐. 프롬프트·명령을 인자·로그·트랜스크립트에서 받거나 뽑지 않는다.
//   - 공식 Claude CLI(@anthropic-ai/claude-code)의 구조화 스트림(-p --output-format stream-json)만. 셸 결합 없음(argv 실행, 프롬프트는 stdin).
//   - 새 세션 ID 로만 기동한다(--resume·--continue 없음). 이미 있는 세션 ID 면 기동하지 않는다 → 기존 사용자 RC 세션을 건드리지 않는다.
//   - 권한 완화 플래그(--dangerously-*, bypassPermissions, --bare, --safe-mode) 없음. 시험 작업은 도구 0개(--tools "").
//   - 발송 기록이 있으면 어떤 경우에도 다시 보내지 않는다(재시작·시간 초과·근거 불일치 포함). 동시 실행은 잠금 1개.
//   - 허용: 호스트 TenBillion, 프로젝트 MC, 허용 저장소 목록, test 영역(mock 승인). 기본 꺼짐: MAIA_AUTOPILOT_ENABLE=1.
'use strict'
const fs = require('fs')
const os = require('os')
const path = require('path')
const crypto = require('crypto')
const { spawn, spawnSync } = require('child_process')
const B = require('./handoff-bus.cjs')
const S = require('./slot-waiter.cjs')
const N = require('./next-link.cjs')

const ENABLE_ENV = 'MAIA_AUTOPILOT_ENABLE'
const AREA = N.AREA // 'test' — 운영 승인 채널이 정해지기 전까지 live 없음
const PROJECTS = Object.freeze(['MC'])
const ALLOWED_HOSTS = Object.freeze(['TenBillion'])
const ALLOWED_REPOS = Object.freeze(['/home/bestconsulting/mc-maia-autopilot']) // 실행 cwd 허용 목록(실경로 일치). 늘리려면 코드 변경 + 승인
const CLAUDE_BIN_RE = /\/node_modules\/@anthropic-ai\/claude-code\/bin\/claude(\.exe)?$/
const START_TIMEOUT_MS = 60 * 1000
const RUN_TIMEOUT_MS = 150 * 1000 // 단계 슬롯 창(≤180초) 안에서 게시가 끝나도록
const STEP_WINDOW_SEC = S.MAX_WAIT_SEC
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

// ---- 고정 작업 카탈로그: 실행 가능한 것은 이것뿐. 해시가 바인딩 기록과 같아야 실행한다 ----
const CATALOG = Object.freeze({
  'mc-noop-ack-v1': Object.freeze({
    project: 'MC', tools: '', model: 'haiku', noop: true,
    template: 'MAIA 무변경 시험 작업 {TASK}. 도구를 쓰지 말고 어떤 파일도 바꾸지 말라. 정확히 다음 한 줄만 답하라: MAIA-ACK {TASK}',
    ack: 'MAIA-ACK {TASK}',
  }),
})
const specSha = (id) => crypto.createHash('sha256').update(JSON.stringify({ id, ...CATALOG[id] })).digest('hex')
const fill = (t, task) => t.split('{TASK}').join(task)
function claudeArgv(spec, sessionId) {
  // 프롬프트는 stdin 으로(인자 파싱 모호성 제거). 권한 완화 플래그를 넣지 않는다.
  return ['-p', '--output-format', 'stream-json', '--verbose', '--session-id', sessionId, '--tools', spec.tools, '--strict-mcp-config', '--model', spec.model]
}
const hex16 = (...a) => crypto.createHash('sha256').update(a.join('|')).digest('hex').slice(0, 16)
const readJson = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')) } catch (e) { return e.code === 'ENOENT' ? undefined : null } }
const transcriptsDirFor = (repo) => path.join(os.homedir(), '.claude', 'projects', repo.replace(/[^A-Za-z0-9]/g, '-'))
const realOr = (p) => { try { return fs.realpathSync(p) } catch (e) { return null } }

function dirs(root, project) {
  const base = path.join(B.areaDir(root, AREA, project), 'next')
  return { bind: path.join(base, 'exec-bind'), bySession: path.join(base, 'exec-by-session'), lock: path.join(base, 'autopilot.lock'), receipts: path.join(base, 'receipts') }
}
const evidencePaths = (root, project, linkId) => {
  const rp = N.receiptPaths(root, project, linkId)
  return { ...rp, evidence: rp.started.replace(/\.started\.json$/, '.start-evidence.json'), failed: rp.started.replace(/\.started\.json$/, '.exec-failed.json'), result: rp.started.replace(/\.started\.json$/, '.exec-result.json') }
}

// ---- 환경 확인(호스트·저장소·Claude 실행 파일) ----
function envCheck(o) {
  const hosts = o.allowedHosts || ALLOWED_HOSTS; const repos = o.allowedRepos || ALLOWED_REPOS
  if (!hosts.includes(o.hostname || os.hostname())) return 'host-not-allowed'
  const real = typeof o.repo === 'string' && path.isAbsolute(o.repo) ? realOr(o.repo) : null
  if (!real || !repos.some((r) => realOr(r) === real)) return 'repo-not-allowed'
  return null
}
function resolveClaude(env) {
  for (const d of String(env.PATH || '').split(path.delimiter)) {
    if (!path.isAbsolute(d)) continue
    const f = path.join(d, 'claude'); const real = realOr(f)
    if (real && CLAUDE_BIN_RE.test(real)) { try { fs.accessSync(real, fs.constants.X_OK); return real } catch (e) {} }
  }
  return null
}
const gitOut = (repo, args) => { const r = spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8' }); return r.status === 0 ? r.stdout : null }
const headOf = (repo) => { const s = gitOut(repo, ['rev-parse', '--verify', 'HEAD^{commit}']); return s && /^[0-9a-f]{40}$/.test(s.trim()) ? s.trim() : null }
const treeOf = (repo) => { const s = gitOut(repo, ['status', '--porcelain=v1', '--untracked-files=all']); return s == null ? null : crypto.createHash('sha256').update(s).digest('hex') }

// ---- 1) 실행 바인딩 (워렌·대표님 승인 범위 안에서 미리) ----
// 작업 ID → 고정 카탈로그 항목·해시, 허용 저장소·호스트·HEAD, 새 실행 세션 ID, (선택) 이 작업의 완료를 게시할 단계 슬롯.
// seed=true: 앞선 완료 없이 대표님이 직접 시작하는 첫 작업(승인 기록을 여기서 남긴다). 아니면 next-link register 로 이미 승인된 작업만.
function bind(o) {
  if (!PROJECTS.includes(o.project)) return { status: 'rejected', reason: 'project-not-allowed' }
  if (!B.RE.task.test(o.taskId || '')) return { status: 'rejected', reason: 'task-id' }
  const spec = CATALOG[o.specId]; if (!spec || spec.project !== o.project) return { status: 'rejected', reason: 'spec-not-allowed' }
  const bad = envCheck(o); if (bad) return { status: 'rejected', reason: bad }
  if (!/^mock-[a-z0-9-]{1,40}$/.test(o.approvalRef || '')) return { status: 'rejected', reason: 'approval-ref' }
  if (o.stepSlotId != null && (!S.SLOT_RE.test(o.stepSlotId) || S.slotProject(o.stepSlotId) !== o.project)) return { status: 'rejected', reason: 'step-slot' }
  if (o.stepSlotId != null && (typeof o.slotRoot !== 'string' || !path.isAbsolute(o.slotRoot) || !path.basename(o.slotRoot).startsWith('maia-mc-'))) return { status: 'rejected', reason: 'slot-root' }
  const sid = o.execSessionId || crypto.randomUUID(); if (!UUID_RE.test(sid)) return { status: 'rejected', reason: 'exec-session' }
  const repo = realOr(o.repo); const head = headOf(repo); if (!head) return { status: 'rejected', reason: 'repo-head' }
  if (o.seed) {
    const ap = B.recordApproval(o.root, AREA, o.project, 'task', o.taskId, 'approved', o.approvalRef, o.nowMs)
    if (ap.status !== 'written' && ap.status !== 'exists') return { status: 'rejected', reason: 'approval-' + (ap.reason || ap.status) }
  } else {
    const rr = N.readReg(o.root, o.project, o.taskId); if (rr.err) return { status: 'rejected', reason: rr.err }
  }
  const ap = B.readApproval(o.root, AREA, o.project, 'task', o.taskId)
  if (!ap || ap.status !== 'approved') return { status: 'rejected', reason: 'approval-' + (ap ? ap.status : 'missing') }
  const d = dirs(o.root, o.project)
  const rec = { schema: B.SCHEMA + '.exec-bind', project: o.project, task_id: o.taskId, spec_id: o.specId, spec_sha: specSha(o.specId), exec_session_id: sid,
    repo, host: o.hostname || os.hostname(), commit: head, step_slot_id: o.stepSlotId || null, slot_root: o.stepSlotId ? o.slotRoot : null, seed: !!o.seed, approval_ref: o.approvalRef, bound_at: B.utcNow(o.nowMs) }
  if (!B.writeExclusive(path.join(d.bySession, sid + '.json'), { task_id: o.taskId })) return { status: 'rejected', reason: 'exec-session-reused' }
  if (!B.writeExclusive(path.join(d.bind, o.taskId + '.json'), rec)) return { status: 'rejected', reason: 'already-bound' }
  return { status: 'bound', task_id: o.taskId, spec_id: o.specId, spec_sha: rec.spec_sha, exec_session_id: sid, commit: head, step_slot_id: rec.step_slot_id }
}
const BIND_FIELDS = ['approval_ref', 'bound_at', 'commit', 'exec_session_id', 'host', 'project', 'repo', 'schema', 'seed', 'slot_root', 'spec_id', 'spec_sha', 'step_slot_id', 'task_id']
function readBind(root, project, taskId) {
  const r = readJson(path.join(dirs(root, project).bind, taskId + '.json'))
  if (r === undefined) return { err: 'exec-not-bound' }
  if (!r || Object.keys(r).sort().join() !== BIND_FIELDS.join() || r.schema !== B.SCHEMA + '.exec-bind' || r.project !== project || r.task_id !== taskId ||
      !UUID_RE.test(r.exec_session_id || '') || !B.RE.commit.test(r.commit || '')) return { err: 'exec-bind-invalid' }
  const bs = readJson(path.join(dirs(root, project).bySession, r.exec_session_id + '.json'))
  if (!bs || bs.task_id !== taskId) return { err: 'exec-bind-invalid' }
  if (!CATALOG[r.spec_id] || specSha(r.spec_id) !== r.spec_sha) return { err: 'spec-hash-mismatch' } // 카탈로그가 바뀌었으면 실행 안 함
  return { bind: r }
}

// ---- 동시 실행 잠금: 1개. 죽은 프로세스(같은 부팅에서 pid 없음·다른 시작 시각, 또는 다른 부팅)의 잠금만 인수 ----
const bootId = () => { try { return fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim() } catch (e) { return null } }
const startTicks = (pid) => { try { return fs.readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ')[1].split(' ')[19] } catch (e) { return null } }
function lockAlive(l) { return l && l.boot_id === bootId() && Number.isInteger(l.pid) && startTicks(l.pid) != null && startTicks(l.pid) === l.start }
function acquireLock(file) {
  const me = { pid: process.pid, boot_id: bootId(), start: startTicks(process.pid), at: B.utcNow() }
  for (let i = 0; i < 2; i++) {
    if (B.writeExclusive(file, me)) return { ok: true, me }
    const cur = readJson(file)
    if (cur === null || lockAlive(cur)) return { ok: false } // 손상된 잠금도 안전하게 '사용 중'으로
    try { fs.renameSync(file, `${file}.stale-${process.pid}-${crypto.randomBytes(4).toString('hex')}`) } catch (e) { return { ok: false } }
  }
  return { ok: false }
}
function releaseLock(file, me) { const cur = readJson(file); if (cur && cur.pid === me.pid && cur.start === me.start) try { fs.unlinkSync(file) } catch (e) {} }

// ---- 실제 기동 + 시작 근거 ----
// 근거로 인정하는 것: 스트림의 system/init 이벤트 — session_id 가 바인딩된 실행 세션 ID 와 같고, cwd 실경로가 허용 저장소이며, 도구 수가 카탈로그와 같을 때.
// init 전에 다른 session_id 를 가진 이벤트가 오면 가짜·다른 세션으로 보고 중단한다. 원문(프롬프트·응답)은 저장하지 않는다.
function launch(o) {
  return new Promise((resolve) => {
    const out = { init: null, result: null, fail: null, foreign: 0 }
    let child
    try { child = spawn(o.claudeBin, o.argv, { cwd: o.repo, stdio: ['pipe', 'pipe', 'ignore'], env: o.env }) } catch (e) { out.fail = 'spawn-error'; return resolve(out) }
    let buf = ''; let done = false
    const finish = (fail) => { if (fail && !out.fail) out.fail = fail; if (!done) { done = true; clearTimeout(t1); clearTimeout(t2); try { child.kill('SIGTERM') } catch (e) {} setTimeout(() => { try { child.kill('SIGKILL') } catch (e) {} }, 2000).unref() } }
    const t1 = setTimeout(() => { if (!out.init) finish('start-timeout') }, o.startTimeoutMs)
    const t2 = setTimeout(() => finish('run-timeout'), o.runTimeoutMs)
    const onEvent = (j) => {
      if (!j || typeof j !== 'object') return
      if (!out.init && j.session_id != null && j.session_id !== o.sessionId) return finish('start-session-mismatch')
      if (j.type === 'system' && j.subtype === 'init' && !out.init) {
        if (j.session_id !== o.sessionId) return finish('start-session-mismatch')
        if (realOr(j.cwd) !== realOr(o.repo)) return finish('start-cwd-mismatch')
        if (!Array.isArray(j.tools) || j.tools.length !== o.toolsCount) return finish('start-tools-mismatch')
        out.init = { session_id: j.session_id, model: String(j.model || '').slice(0, 64), claude_code_version: String(j.claude_code_version || '').slice(0, 32),
          permission_mode: String(j.permissionMode || '').slice(0, 32), tools_count: j.tools.length, init_uuid: /^[0-9a-f-]{36}$/.test(j.uuid || '') ? j.uuid : null, observed_at: B.utcNow() }
        try { o.onStart(out.init) } catch (e) { return finish('start-record-error') }
        return
      }
      if (out.init && j.session_id != null && j.session_id !== o.sessionId) { out.foreign++; return }
      if (j.type === 'result' && out.init) {
        out.result = { subtype: String(j.subtype || ''), is_error: j.is_error === true, num_turns: Number.isInteger(j.num_turns) ? j.num_turns : null, ack_ok: j.result === o.ack, session_ok: j.session_id === o.sessionId }
        // 결과 뒤에는 죽이지 않고 스스로 끝나기를 기다린다(트랜스크립트 마무리 기록 보존). 실행 상한(t2)은 그대로 유효.
      }
    }
    child.stdout.on('data', (c) => { buf += c; let i; while ((i = buf.indexOf('\n')) >= 0) { const line = buf.slice(0, i); buf = buf.slice(i + 1); if (line.trim()) { let j; try { j = JSON.parse(line) } catch (e) { continue } if (!done) onEvent(j) } } })
    child.on('error', () => finish('spawn-error'))
    child.on('close', (code) => { if (!done) finish(out.result ? null : out.init ? 'exited-without-result' : 'start-missing'); out.exit_code = code; resolve(out) })
    try { child.stdin.end(o.prompt) } catch (e) {}
  })
}

// 한 작업 실행(발송 기록 → 기동 → 시작 근거·착수 확인 → 결과 → 무변경 작업이면 완료 게시)
async function execute(o, linkId, bindRec, nowFn) {
  const spec = CATALOG[bindRec.spec_id]
  const ep = evidencePaths(o.root, o.project, linkId)
  const head0 = headOf(bindRec.repo); const tree0 = treeOf(bindRec.repo)
  if (head0 !== bindRec.commit) return { status: 'held', reason: 'head-moved', link_id: linkId }
  if (tree0 == null) return { status: 'held', reason: 'repo-unreadable', link_id: linkId }
  if (fs.existsSync(path.join(o.execTranscriptsDir || transcriptsDirFor(bindRec.repo), bindRec.exec_session_id + '.jsonl'))) return { status: 'held', reason: 'exec-session-exists', link_id: linkId } // 기존 세션 재사용 금지
  if (!o.claudeBin) return { status: 'held', reason: 'claude-cli-not-found', link_id: linkId }
  // 단계 슬롯: 이 작업의 완료를 게시할 자리(엄격: 실행 세션·HEAD·저장소). 기동 전에 무장해 창 안에 게시가 끝나게 한다.
  if (bindRec.step_slot_id) {
    const a = S.armSlot(bindRec.slot_root, bindRec.step_slot_id, { project: o.project, taskId: bindRec.task_id, approvalRef: bindRec.approval_ref, windowSec: STEP_WINDOW_SEC, armedAtMs: nowFn(), sessionId: bindRec.exec_session_id, commit: bindRec.commit, repo: bindRec.repo })
    if (a.status !== 'armed') return { status: 'held', reason: 'step-slot-' + a.status, link_id: linkId }
  }
  // 보내기 "직전" 발송 기록(독점). 이미 있으면 = 재발송 금지.
  const sendRef = 'run-' + hex16('send', linkId, bindRec.exec_session_id)
  if (o.beforeSend) o.beforeSend(linkId) // 시험 전용: 준비와 발송 사이에 다른 프로세스가 먼저 보낸 상황
  const ms = N.markSent({ root: o.root, project: o.project, linkId, sendRef, nowMs: nowFn() })
  if (ms.status !== 'sent-recorded') return { status: 'held', reason: ms.status === 'already-sent' ? 'do-not-resend' : 'mark-sent-' + (ms.reason || ms.status), link_id: linkId }
  if (o.crashAfterSent) return { status: 'crashed-test-hook', link_id: linkId } // 시험 전용: 발송 기록 직후 강제 종료 상황
  const startRef = 'run-' + hex16('start', linkId, bindRec.exec_session_id)
  let started = null
  const lr = await launch({ claudeBin: o.claudeBin, argv: claudeArgv(spec, bindRec.exec_session_id), repo: bindRec.repo, env: o.env || process.env, sessionId: bindRec.exec_session_id,
    prompt: fill(spec.template, bindRec.task_id), ack: fill(spec.ack, bindRec.task_id), toolsCount: spec.tools === '' ? 0 : spec.tools.split(',').length,
    startTimeoutMs: o.startTimeoutMs || START_TIMEOUT_MS, runTimeoutMs: o.runTimeoutMs || RUN_TIMEOUT_MS,
    onStart: (init) => {
      const ev = { schema: B.SCHEMA + '.exec-start', link_id: linkId, project: o.project, task_id: bindRec.task_id, exec_session_id: init.session_id, spec_sha: bindRec.spec_sha, commit: bindRec.commit, host: bindRec.host,
        model: init.model, claude_code_version: init.claude_code_version, permission_mode: init.permission_mode, tools_count: init.tools_count, init_uuid: init.init_uuid, observed_at: init.observed_at, source: 'claude-cli-stream-json-init' }
      if (!B.writeExclusive(ep.evidence, ev)) throw new Error('evidence-exists')
      const cs = N.confirmStart({ root: o.root, project: o.project, linkId, startedTaskId: bindRec.task_id, startRef, nowMs: nowFn() })
      if (cs.status !== 'start-confirmed') throw new Error('confirm-' + cs.status)
      started = ev
    } })
  if (!started) {
    B.writeExclusive(ep.failed, { link_id: linkId, task_id: bindRec.task_id, reason: lr.fail || 'start-unconfirmed', at: B.utcNow(nowFn()) })
    return { status: 'start-failed', reason: lr.fail || 'start-unconfirmed', link_id: linkId, recovery: 'do-not-resend: 발송 기록 있음·착수 미확인 — 사람이 확인' }
  }
  const head1 = headOf(bindRec.repo); const tree1 = treeOf(bindRec.repo)
  const unchanged = head1 === bindRec.commit && tree1 === tree0
  const res = { link_id: linkId, task_id: bindRec.task_id, exec_session_id: bindRec.exec_session_id, fail: lr.fail, result: lr.result, foreign_events: lr.foreign, repo_unchanged: unchanged, at: B.utcNow(nowFn()) }
  B.writeExclusive(ep.result, res)
  const ok = !lr.fail && lr.result && lr.result.subtype === 'success' && !lr.result.is_error && lr.result.ack_ok && lr.result.session_ok && lr.foreign === 0
  let completion = null
  if (spec.noop && ok && unchanged && bindRec.step_slot_id) {
    const pr = B.promoteCompletion({ project: o.project, session_id: bindRec.exec_session_id, task_id: bindRec.task_id, synthetic: false, commit: bindRec.commit,
      evidence: ['claude result success', 'ack line matched', 'head unchanged', 'worktree unchanged'], at: B.utcNow(nowFn()) }, bindRec.repo)
    completion = pr.ok ? S.publishToSlot(bindRec.slot_root, bindRec.step_slot_id, pr.event, nowFn()) : { status: 'rejected', reason: pr.reason }
    if (completion.status === 'published') completion.event_id = pr.event.event_id
  }
  return { status: 'started', link_id: linkId, task_id: bindRec.task_id, exec_session_id: bindRec.exec_session_id, start_evidence: started,
    outcome: ok ? (unchanged ? 'ack-ok' : 'repo-changed') : (lr.fail || 'result-not-ok'), completion: completion ? { status: completion.status, reason: completion.reason || null, event_id: completion.event_id || null, slot_id: bindRec.step_slot_id } : null }
}

// ---- 2) 제한된 1회 실행 ----
// o: root, project, afterSlotId, slotRoot, transcriptsDir, windowTokens, claudeBin, env, nowMs?
async function run(o) {
  const nowFn = o.now || Date.now
  if (!PROJECTS.includes(o.project)) return { status: 'rejected', reason: 'project-not-allowed' }
  if (!S.SLOT_RE.test(o.afterSlotId || '') || S.slotProject(o.afterSlotId) !== o.project) return { status: 'rejected', reason: 'after-slot' }
  const d = dirs(o.root, o.project)
  fs.mkdirSync(path.dirname(d.lock), { recursive: true })
  const lk = acquireLock(d.lock); if (!lk.ok) return { status: 'held', reason: 'concurrent-run' }
  try {
    // 선택: 그 슬롯 뒤에 미리 등록·승인된 다음 작업(없으면 큐 빔)
    const cand = N.registeredNextFor(o.root, o.project, o.afterSlotId)
    if (cand.err === 'not-registered') return { status: 'idle', reason: 'queue-empty', after_slot_id: o.afterSlotId }
    if (cand.err === 'vetoed') return { status: 'stopped', reason: 'vetoed' }
    if (cand.err) return { status: 'held', reason: cand.err }
    const taskId = cand.next_task_id
    const bb = readBind(o.root, o.project, taskId); if (bb.err) return { status: 'held', reason: bb.err, task_id: taskId }
    const b = bb.bind
    const bad = envCheck({ ...o, repo: b.repo }); if (bad) return { status: 'rejected', reason: bad, task_id: taskId }
    if (b.host !== (o.hostname || os.hostname())) return { status: 'rejected', reason: 'host-mismatch', task_id: taskId }
    // 검증된 완료 + 세션 상태(직접 지시·60%·불명·진행 중이면 보류) + 인계함 1회 — next-link 규칙 그대로
    const p = N.prepare({ root: o.root, project: o.project, nextTaskId: taskId, slotRoot: o.slotRoot, repo: o.verifyRepo || b.repo, verifyCommit: (c) => B.verifyCommit(o.verifyRepo || b.repo, c),
      transcriptsDir: o.transcriptsDir, windowTokens: o.windowTokens, nowMs: nowFn() })
    if (p.status === 'already-sent-unconfirmed') return { status: 'held', reason: 'do-not-resend', link_id: p.link_id, task_id: taskId }
    if (p.status === 'already-started') return { status: 'done', reason: 'already-started', link_id: p.link_id, task_id: taskId }
    if (p.status !== 'prepared' && p.status !== 'already-prepared') return { ...p, task_id: taskId }
    return { ...(await execute(o, p.link_id, b, nowFn)), selected: { next_task_id: taskId, approval_ref: cand.approval_ref, after_slot_id: o.afterSlotId } }
  } finally { releaseLock(d.lock, lk.me) }
}

// 첫 작업(seed): 앞선 완료 없이 대표님이 직접 시작. 같은 규칙(잠금·발송 1회·시작 근거)으로 실행만 한다.
async function seed(o) {
  const nowFn = o.now || Date.now
  if (!PROJECTS.includes(o.project)) return { status: 'rejected', reason: 'project-not-allowed' }
  const d = dirs(o.root, o.project)
  fs.mkdirSync(path.dirname(d.lock), { recursive: true })
  const lk = acquireLock(d.lock); if (!lk.ok) return { status: 'held', reason: 'concurrent-run' }
  try {
    const bb = readBind(o.root, o.project, o.taskId); if (bb.err) return { status: 'held', reason: bb.err }
    const b = bb.bind; if (!b.seed) return { status: 'rejected', reason: 'not-seed' }
    const bad = envCheck({ ...o, repo: b.repo }); if (bad) return { status: 'rejected', reason: bad }
    const ap = B.readApproval(o.root, AREA, o.project, 'task', o.taskId); if (!ap || ap.status !== 'approved') return { status: 'held', reason: 'approval-' + (ap ? ap.status : 'missing') }
    const after = `${o.project}-SEED-${hex16('seed', o.taskId)}`
    const dr = B.dispatch(o.root, AREA, { project: o.project, next_task_id: o.taskId, after_event_id: after, synthetic: true }, nowFn())
    const st = N.linkState(o.root, o.project, dr.id)
    if (st.state === 'sent-unconfirmed') return { status: 'held', reason: 'do-not-resend', link_id: dr.id }
    if (st.state === 'started') return { status: 'done', reason: 'already-started', link_id: dr.id }
    return await execute(o, dr.id, b, nowFn)
  } finally { releaseLock(d.lock, lk.me) }
}

// 읽기 전용 상태
function status(root, project, taskId) {
  if (!PROJECTS.includes(project)) return { status: 'rejected', reason: 'project-not-allowed' }
  const bb = readBind(root, project, taskId); if (bb.err) return { status: 'ok', task_id: taskId, bind: bb.err }
  return { status: 'ok', task_id: taskId, exec_session_id: bb.bind.exec_session_id, spec_id: bb.bind.spec_id, step_slot_id: bb.bind.step_slot_id }
}

module.exports = { ENABLE_ENV, PROJECTS, ALLOWED_HOSTS, ALLOWED_REPOS, CATALOG, specSha, claudeArgv, bind, readBind, run, seed, status, launch, acquireLock, releaseLock, evidencePaths, resolveClaude, transcriptsDirFor }

// ---- CLI (기본 꺼짐: 쓰기·실행은 MAIA_AUTOPILOT_ENABLE=1, status 는 읽기 전용) ----
// bind   --root <abs> --project MC --task <id> --spec mc-noop-ack-v1 --repo <허용 저장소> --approval-ref mock-.. [--step-slot MC-SLOT-.. --slot-root <abs maia-mc-*>] [--seed yes]
// seed   --root <abs> --project MC --task <id>
// run    --root <abs> --project MC --after-slot <MC-SLOT-..> --slot-root <abs> --transcripts-dir <abs> --window-tokens <n>
// status --root <abs> --project MC --task <id>
// 종료 코드: 0 started·bound·idle·done·status / 2 꺼짐·사용법 / 3 보류·중단 / 4 거부·오류·시작 실패
if (require.main === module) {
  const C = require('./slot-cli.cjs');
  (async () => {
    let res
    try {
      const a = C.parseArgs(process.argv.slice(2)); const cmd = a._[0]
      if (!['bind', 'seed', 'run', 'status'].includes(cmd)) res = { status: 'usage', reason: 'command' }
      else if (cmd !== 'status' && process.env[ENABLE_ENV] !== '1') res = { status: 'disabled', reason: ENABLE_ENV + '!=1' }
      else if (typeof a.root !== 'string' || !path.isAbsolute(a.root)) res = { status: 'rejected', reason: 'root-not-absolute' }
      else if (cmd === 'status') res = status(a.root, a.project, a.task)
      else if (cmd === 'bind') res = bind({ root: a.root, project: a.project, taskId: a.task, specId: a.spec, repo: a.repo, approvalRef: a['approval-ref'], stepSlotId: a['step-slot'], slotRoot: a['slot-root'], seed: a.seed === 'yes', nowMs: Date.now() })
      else {
        const claudeBin = resolveClaude(process.env)
        if (cmd === 'seed') res = await seed({ root: a.root, project: a.project, taskId: a.task, claudeBin })
        else if (typeof a['slot-root'] !== 'string' || !path.isAbsolute(a['slot-root']) || !path.basename(a['slot-root']).startsWith('maia-mc-')) res = { status: 'rejected', reason: 'slot-root' }
        else if (typeof a['transcripts-dir'] !== 'string' || !path.isAbsolute(a['transcripts-dir'])) res = { status: 'rejected', reason: 'transcripts-dir' }
        else res = await run({ root: a.root, project: a.project, afterSlotId: a['after-slot'], slotRoot: a['slot-root'], transcriptsDir: a['transcripts-dir'], windowTokens: Number(a['window-tokens']) || null, claudeBin })
      }
    } catch (e) { res = { status: 'rejected', reason: 'error-' + String(e.message).slice(0, 40) } }
    console.log(JSON.stringify(res))
    process.exitCode = ['started', 'bound', 'idle', 'done', 'ok'].includes(res.status) ? 0 : ['disabled', 'usage'].includes(res.status) ? 2 : ['held', 'stopped'].includes(res.status) ? 3 : 4
  })()
}
