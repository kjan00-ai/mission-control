#!/usr/bin/env node
// MAIA-WAKE 실제 송신부 [MC-WAKE-1511] — 기본 OFF.
// 흐름: handoff-bus 의 실제(live·synthetic=false) MC TASK_COMPLETED + 저장소 커밋 독립 검증
//       → 내구성 로컬 outbox(ID·시각만) → 단일 잠금 아래 drain → wake-adapter.sendWake(멱등·원격 대조·1회 재시도·TTL)
//       → 기존 gh 인증으로 고정 PR 에 `MAIA-WAKE v1 <MC-TASK_COMPLETED-16hex> <UTC>` 한 줄.
// 원격으로 가는 것은 그 한 줄뿐이다(코드·본문·로그·비밀 없음). 실제 전송은 MAIA_WAKE_ENABLE=1 일 때만, 그 외 gh 호출 0.
// 대상은 코드 상수로 고정(환경변수로 바꿀 수 없음). 대상·계정이 다르면 전송 전 차단.
// 타이머·훅·백그라운드 실행 없음 — 사람이 명령으로 부른다.
'use strict'
const fs = require('fs')
const os = require('os')
const path = require('path')
const crypto = require('crypto')
const { spawnSync } = require('child_process')
const B = require('./handoff-bus.cjs')
const W = require('./wake-adapter.cjs')

const TARGET = Object.freeze({ host: 'github.com', repo: 'kjan00-ai/maia-wake', pr: 1, author: 'kjan00-ai' })
const ENABLE_ENV = 'MAIA_WAKE_ENABLE'
const OUTBOX_ENV = 'MAIA_WAKE_OUTBOX'
const PROJECT = 'MC'
const RATE_PER_HOUR = 6
const GH_TIMEOUT_MS = 30000
const OUTBOX_SCHEMA = 'maia.wake.outbox.v1'
const ID_RE = /^MC-TASK_COMPLETED-[0-9a-f]{16}$/

const enabled = (env) => (env || process.env)[ENABLE_ENV] === '1'
function outboxDir(o) { return path.resolve(o.outbox || process.env[OUTBOX_ENV] || path.join(os.homedir(), '.maia', 'wake-outbox')) }
const sub = (o, n) => path.join(outboxDir(o), n)
function ensureDirs(o) { for (const n of ['pending', 'ledger', 'done', 'blocked', 'expired']) fs.mkdirSync(sub(o, n), { recursive: true, mode: 0o700 }); fs.chmodSync(outboxDir(o), 0o700) }
const cfgFor = (id) => W.pilotConfig({ repo: TARGET.repo, pr: TARGET.pr, author: TARGET.author, expectedEventId: id })

// ---------------- 원천: 검증된 실제 완료 기록 ----------------
function verifiedCompletions(o) {
  const { events, rejected } = B.loadEvents(o.handoffRoot, 'live', PROJECT)
  const out = []; const skipped = []
  for (const e of events) {
    if (e.kind !== 'TASK_COMPLETED') continue
    if (e.synthetic !== false || !ID_RE.test(e.event_id)) { skipped.push({ event_id: e.event_id, reason: 'not-live' }); continue }
    if (!(o.repoDirs || [o.repoDir]).some(d => d && B.verifyCommit(d, e.commit))) { skipped.push({ event_id: e.event_id, reason: 'commit-not-in-repo' }); continue }
    out.push(e)
  }
  return { events: out, skipped, rejected }
}

// outbox 등록: ID 당 파일 1개(독점 생성 = 멱등). 내용은 ID·사건 시각·등록 시각뿐.
function scan(o, nowMs) {
  ensureDirs(o)
  const src = verifiedCompletions(o); const res = { enqueued: [], existing: [], stale: [], skipped: src.skipped, rejected: src.rejected }
  for (const e of src.events) {
    if (['done', 'blocked', 'pending', 'expired'].some(n => fs.existsSync(path.join(sub(o, n), e.event_id + '.json')))) { res.existing.push(e.event_id); continue }
    if (nowMs - Date.parse(e.at) > W.TTL_MS) { res.stale.push(e.event_id); continue } // 오래된 완료는 깨우지 않는다
    const rec = { schema: OUTBOX_SCHEMA, event_id: e.event_id, event_at: e.at, enqueued_at: B.utcNow(nowMs) }
    if (B.writeExclusive(path.join(sub(o, 'pending'), e.event_id + '.json'), rec)) res.enqueued.push(e.event_id); else res.existing.push(e.event_id)
  }
  return res
}

// ---------------- 단일 잠금(동시 실행 차단) ----------------
function pidAlive(pid) { try { process.kill(pid, 0); return true } catch (e) { return e.code === 'EPERM' } }
// 프로세스 시작 시각(/proc/<pid>/stat 22번째 칸): pid 재사용을 '살아있는 보유자'로 오인하지 않게 함께 기록한다.
function procStart(pid) { try { const s = fs.readFileSync(`/proc/${pid}/stat`, 'utf8'); return s.slice(s.lastIndexOf(')') + 2).split(' ')[19] || null } catch (e) { return null } }
function holderAlive(raw) {
  let h = null; try { h = JSON.parse(raw) } catch (e) {}
  if (h && Number.isInteger(h.pid) && h.pid > 0) return pidAlive(h.pid) && (h.start == null || procStart(h.pid) === String(h.start))
  const pid = parseInt(raw, 10); return Number.isInteger(pid) && pid > 0 && pidAlive(pid) // 예전 형식(pid 만)
}
// 잠금: 독점 생성(O_EXCL) + {pid, start} + fsync. 보유자가 살아있으면 busy, 죽었거나 pid 가 재사용됐으면 rename 으로 한 명만 인수.
function acquireLock(o, name) {
  const f = sub(o, name || 'drain.lock')
  for (let i = 0; i < 2; i++) {
    try { const fd = fs.openSync(f, 'wx', 0o600); fs.writeSync(fd, JSON.stringify({ pid: process.pid, start: procStart(process.pid) })); fs.fsyncSync(fd); fs.closeSync(fd); return () => { try { fs.unlinkSync(f) } catch (e) {} } } catch (e) { if (e.code !== 'EEXIST') throw e }
    let raw = ''; try { raw = fs.readFileSync(f, 'utf8') } catch (e) { continue }
    if (holderAlive(raw)) return null
    try { fs.renameSync(f, `${f}.stale-${process.pid}-${crypto.randomBytes(4).toString('hex')}`) } catch (e) {}
  }
  return null
}

// ---------------- gh 전송(기존 인증 재사용, 셸 없음) ----------------
const SAFE_ENV_DROP = ['GH_HOST', 'GH_REPO', 'GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN', 'GH_DEBUG', 'DEBUG']
function defaultRun(args) {
  const env = { ...process.env, GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1', NO_COLOR: '1' }
  for (const k of SAFE_ENV_DROP) delete env[k]
  const r = spawnSync('gh', args, { encoding: 'utf8', timeout: GH_TIMEOUT_MS, env, stdio: ['ignore', 'pipe', 'pipe'] })
  return { status: r.status, stdout: r.stdout || '', error: r.error ? (r.error.code || 'spawn-error') : null }
}
function ghJson(run, args) {
  const r = run(['api', '--hostname', TARGET.host, ...args])
  if (r.error || r.status !== 0) throw Object.assign(new Error('gh'), { code: r.error || 'gh-exit-' + r.status })
  try { return JSON.parse(r.stdout) } catch (e) { throw Object.assign(new Error('gh'), { code: 'gh-unparsed' }) }
}
// 잘못된 대상 차단: 인증 계정·저장소 이름·비공개·PR 번호·열림·PR 작성자가 상수와 정확히 같아야 한다.
function verifyTarget(run) {
  const me = ghJson(run, ['user'])
  if (!me || me.login !== TARGET.author) return 'gh-account'
  const repo = ghJson(run, [`repos/${TARGET.repo}`])
  if (!repo || repo.full_name !== TARGET.repo || repo.private !== true) return 'repo'
  const pr = ghJson(run, [`repos/${TARGET.repo}/pulls/${TARGET.pr}`])
  if (!pr || pr.number !== TARGET.pr || pr.state !== 'open' || !pr.user || pr.user.login !== TARGET.author || !pr.base || !pr.base.repo || pr.base.repo.full_name !== TARGET.repo) return 'pr'
  return null
}
function makeTransport(run) {
  return {
    list() {
      const r = run(['api', '--hostname', TARGET.host, '--paginate', `repos/${TARGET.repo}/issues/${TARGET.pr}/comments?per_page=100`, '--jq', '.[] | {comment_id: .id, body: .body, created_at: .created_at, login: .user.login, type: .user.type}'])
      if (r.error || r.status !== 0) throw Object.assign(new Error('gh'), { code: r.error || 'gh-exit-' + r.status })
      const lines = r.stdout.split('\n').filter(Boolean).map(l => JSON.parse(l))
      return lines.filter(c => c.login === TARGET.author && c.type === 'User') // 다른 작성자 줄로 '이미 게시됨'을 위장할 수 없다
    },
    post(cfg, body) {
      if (!W.WAKE_RE.test(body) || cfg.repo !== TARGET.repo || cfg.pr !== TARGET.pr) throw Object.assign(new Error('guard'), { code: 'body-or-target-guard' })
      const c = ghJson(run, ['-X', 'POST', `repos/${TARGET.repo}/issues/${TARGET.pr}/comments`, '-f', 'body=' + body])
      if (!c || c.body !== body || !c.user || c.user.login !== TARGET.author || !Number.isInteger(c.id)) throw Object.assign(new Error('gh'), { code: 'post-unconfirmed' })
      return { comment_id: c.id }
    },
  }
}

// ---------------- drain ----------------
function writeLedgerRec(o, id, rec) {
  const f = path.join(sub(o, 'ledger'), id + '.json'); const tmp = `${f}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`
  fs.writeFileSync(tmp, JSON.stringify(rec), { mode: 0o600, flag: 'wx' }); fs.renameSync(tmp, f)
}
function publishedLastHour(o, nowMs) {
  let n = 0
  for (const f of fs.readdirSync(sub(o, 'ledger')).filter(x => /^MC-TASK_COMPLETED-[0-9a-f]{16}\.json$/.test(x))) {
    try { const r = JSON.parse(fs.readFileSync(path.join(sub(o, 'ledger'), f), 'utf8')); if (r.status === 'published' && r.published_at && nowMs - Date.parse(r.published_at) < 3600e3) n++ } catch (e) {}
  }
  return n
}
function drain(o, nowMs, deps) {
  deps = deps || {}
  const env = deps.env || process.env
  ensureDirs(o)
  if (fs.existsSync(sub(o, 'HALT'))) return { status: 'halted', results: [] }
  const release = acquireLock(o)
  if (!release) return { status: 'busy', results: [] }
  try {
    const pending = fs.readdirSync(sub(o, 'pending')).filter(n => /^MC-TASK_COMPLETED-[0-9a-f]{16}\.json$/.test(n)).sort()
    if (!pending.length) return { status: 'idle', results: [] }
    const byId = new Map(verifiedCompletions(o).events.map(e => [e.event_id, e]))
    const live = enabled(env)
    const run = live ? (deps.run || defaultRun) : null
    let transport = null; const results = []
    for (const n of pending) {
      const id = n.slice(0, -5)
      const move = (to) => fs.renameSync(path.join(sub(o, 'pending'), n), path.join(sub(o, to), n))
      const ev = byId.get(id)
      if (!ev) { results.push({ event_id: id, status: 'blocked', reason: 'source-unverified' }); move('blocked'); continue } // 원천 기록이 사라졌거나 검증 실패
      // stale 기준 = 원본 완료 시각(ev.at). 게시·첫 시도 시각(원장 first_at)이 아니다 → 늦은 첫 전송·늦은 재시도 모두 차단.
      if (nowMs - Date.parse(ev.at) > W.TTL_MS) {
        results.push({ event_id: id, status: live ? 'expired' : 'dry-run', reason: 'source-expired', would_send: live ? undefined : null })
        if (live) move('expired') // 오래된 기록은 실패(blocked)와 분리
        continue
      }
      const cfg = cfgFor(id)
      const atMs = Date.parse(ev.at) // 줄의 시각 = 원본 완료 시각
      if (!live) { const w = W.buildWake(ev, cfg, nowMs, atMs); results.push({ event_id: id, status: 'dry-run', would_send: w.ok ? w.body : null, reason: w.ok ? undefined : w.reason }); continue }
      const prev = W.readLedger(sub(o, 'ledger'), id)
      if (!(prev && prev.status === 'published') && publishedLastHour(o, nowMs) >= RATE_PER_HOUR) { results.push({ event_id: id, status: 'pending', reason: 'rate-limited' }); continue }
      if (!transport) {
        let why; try { why = verifyTarget(run) } catch (e) { results.push({ event_id: id, status: 'pending', reason: 'target-check-failed:' + String(e.code || 'error').slice(0, 30) }); break }
        if (why) { results.push({ event_id: id, status: 'blocked', reason: 'wrong-target:' + why }); return { status: 'blocked', reason: 'wrong-target:' + why, results } } // 대상 이상 = 전체 정지, 큐 보존
        transport = makeTransport(run)
      }
      if (!prev) { // 첫 전송 전에도 원격 대조: 원장·outbox 가 사라져 다시 등록된 경우에도 기존 발행을 재게시하지 않는다
        let hit; try { hit = transport.list().find(c => { const m = W.WAKE_RE.exec(String(c.body || '')); return m && m[1] === id }) } catch (e) { results.push({ event_id: id, status: 'pending', reason: 'list-failed' }); continue }
        if (hit) { writeLedgerRec(o, id, { status: 'published', attempts: 0, first_at: B.utcNow(nowMs), comment_id: hit.comment_id || null, published_at: hit.created_at || null, reconciled: true }); results.push({ event_id: id, status: 'duplicate', reason: 'already-on-remote' }); move('done'); continue }
      }
      const r = W.sendWake(ev, cfg, transport, sub(o, 'ledger'), nowMs, { atMs })
      results.push({ event_id: id, status: r.status, reason: r.reason })
      if (r.status === 'published' || r.status === 'duplicate' && r.reason !== 'in-flight') move('done')
      else if (r.status === 'blocked' || r.status === 'rejected') move('blocked')
    }
    return { status: live ? 'sent' : 'dry-run', results }
  } finally { release() }
}

function status(o) {
  ensureDirs(o)
  const ls = (n) => fs.readdirSync(sub(o, n)).filter(x => x.endsWith('.json')).map(x => x.slice(0, -5)).sort()
  const ledger = {}
  for (const id of ls('ledger')) { const r = W.readLedger(sub(o, 'ledger'), id); ledger[id] = r && { status: r.status, attempts: r.attempts, comment_id: r.comment_id || null, published_at: r.published_at || null } }
  return { enabled: enabled(), halted: fs.existsSync(sub(o, 'HALT')), outbox: outboxDir(o), target: TARGET, pending: ls('pending'), done: ls('done'), blocked: ls('blocked'), expired: ls('expired'), ledger }
}

module.exports = { procStart, sub, ensureDirs, TARGET, ENABLE_ENV, OUTBOX_ENV, RATE_PER_HOUR, enabled, outboxDir, verifiedCompletions, scan, drain, status, acquireLock, verifyTarget, makeTransport }

if (require.main === module) {
  const a = process.argv.slice(2); const cmd = a[0]
  const opt = (k) => { const i = a.indexOf(k); return i > 0 ? a[i + 1] : undefined }
  const o = { repoDir: path.resolve(opt('--repo-dir') || path.join(__dirname, '..', '..')), handoffRoot: opt('--handoff-root'), outbox: opt('--outbox') }
  const now = Date.now()
  let out
  if (cmd === 'scan') out = scan(o, now)
  else if (cmd === 'drain') out = drain(o, now)
  else if (cmd === 'run') out = { scan: scan(o, now), drain: drain(o, now) }
  else if (cmd === 'status') out = status(o)
  else { process.stderr.write('usage: wake-sender.cjs scan|drain|run|status [--repo-dir D] [--handoff-root R] [--outbox O]\n'); process.exit(2) }
  process.stdout.write(JSON.stringify(out, null, 1) + '\n')
}
