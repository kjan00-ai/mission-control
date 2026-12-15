#!/usr/bin/env node
// MAIA A4 단일 원장 [MAIA-A4-LEDGER-2] — 사양 §2.5·§2.6 (v0.4).
// - 파일 하나(ledger.log)에 모든 전이를 한 줄씩 추가: {seq, at, kind, f, prev_sha, line_sha}. 여러 사실을 바꾸는 전이는 한 줄(원자).
// - 추가 = O_APPEND 쓰기 + fsync. 외부 행위(발송 등)는 호출자가 해당 줄의 fsync 이후에만 한다.
// - 열 때 체인 검증: 줄바꿈 없는 마지막 조각(잘린 쓰기)만 torn/ 에 보관 후 잘라냄. 줄바꿈까지 있는 완결 줄의 해시·체인 불일치는
//   위치와 무관하게 'ledger-corrupt'(자동 복구 없음) — 쓰기는 줄+줄바꿈 한 번이라 완결 줄 손상은 잘린 쓰기가 아니다(분기·변조 은폐 방지).
// - 전역 잠금 ledger.lock(배타 생성, {pid, start}). 소유 프로세스가 (pid, 시작 시각) 모두 일치해 살아 있으면 'locked'. 죽었을 때만 회수(회수 줄 기록).
// - 상태는 매 거래마다 원장 재생으로 계산(메모리 캐시 없음). 정지 = STOP 파일 또는 마지막 halt 줄(resume 전까지).
// - 일일 수량 = 직전 24시간 reserved 수(시간대 무관).
'use strict'
const fs = require('fs')
const path = require('path')
const crypto = require('crypto')

const GENESIS = '0'.repeat(64)
const LIMITS = Object.freeze({ RESERVE_TTL_MS: 30 * 60 * 1000, UNCONFIRMED_TTL_MS: 72 * 3600 * 1000, DAY_MS: 24 * 3600 * 1000, MAX_LINE: 4096 })
const TERMINAL = Object.freeze(['done', 'failed', 'expired', 'revoked'])
// 허용 전이: 현재 상태 → 다음 상태 목록
const NEXT = Object.freeze({
  reserved: ['issued', 'expired', 'revoked'],
  issued: ['fired', 'expired', 'revoked'],
  fired: ['delivered', 'delivery-unconfirmed', 'failed'],
  delivered: ['started', 'failed'],
  started: ['done', 'failed'],
  'delivery-unconfirmed': ['started', 'failed', 'expired'],
})
const HALT_FAILS = Object.freeze(['boundary', 'post-check', 'secret'])
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/
const HEX64 = /^[0-9a-f]{64}$/
const no = (reason, extra) => ({ ok: false, reason, ...(extra || {}) })
const iso = (ms) => new Date(ms).toISOString()
const sortObj = (o) => Object.fromEntries(Object.keys(o).sort().map((k) => [k, o[k]]))
const lineSha = (seq, at, kind, f, prev) => crypto.createHash('sha256').update(JSON.stringify([seq, at, kind, sortObj(f), prev])).digest('hex')

// ---------------- 프로세스 생존 ----------------
// Linux: /proc/<pid>/stat 22번째 필드(시작 tick). 그 밖의 OS: 시작 시각을 모르면 '살아 있음'(보수적 — 자동 회수 안 함).
function procStart(pid) {
  try { const s = fs.readFileSync('/proc/' + pid + '/stat', 'utf8'); return s.slice(s.lastIndexOf(')') + 2).split(' ')[19] } catch (e) { return null }
}
function defaultAlive(pid, start) {
  try { process.kill(pid, 0) } catch (e) { if (e.code === 'ESRCH') return false; return true }
  if (process.platform !== 'linux') return true
  const s = procStart(pid); return s === null ? false : s === start
}

// ---------------- 원장 읽기·복구 ----------------
const P = (dir) => ({ log: path.join(dir, 'ledger.log'), lock: path.join(dir, 'ledger.lock'), recover: path.join(dir, 'ledger.lock.recover'), torn: path.join(dir, 'torn'), stop: path.join(dir, 'STOP') })

function parseLine(text, expectSeq, prev) {
  if (text.length > LIMITS.MAX_LINE) return null
  let x; try { x = JSON.parse(text) } catch (e) { return null }
  if (!x || typeof x !== 'object' || Object.keys(x).sort().join() !== 'at,f,kind,line_sha,prev_sha,seq') return null
  if (x.seq !== expectSeq || x.prev_sha !== prev || typeof x.kind !== 'string' || !x.f || typeof x.f !== 'object' || Array.isArray(x.f)) return null
  if (lineSha(x.seq, x.at, x.kind, x.f, x.prev_sha) !== x.line_sha) return null
  return x
}
// 잠금 안에서만 호출. { ok, lines, head } | { ok:false, reason }
function load(dir, repair) {
  const p = P(dir); let buf
  try { buf = fs.readFileSync(p.log) } catch (e) { if (e.code === 'ENOENT') return { ok: true, lines: [], head: GENESIS }; return no('ledger-unreadable') }
  const text = buf.toString('utf8'); const parts = text.split('\n'); const tail = parts.pop() // 마지막 '\n' 뒤 조각(정상이면 '')
  const lines = []; let prev = GENESIS; let goodBytes = 0
  for (let k = 0; k < parts.length; k++) {
    const x = parseLine(parts[k], k + 1, prev)
    if (!x) {
      return no('ledger-corrupt', { at_seq: k + 1 })
    }
    lines.push(x); prev = x.line_sha; goodBytes += Buffer.byteLength(parts[k], 'utf8') + 1
  }
  if (tail !== '') return repair ? truncate(dir, buf, goodBytes, lines, prev) : no('ledger-torn')
  return { ok: true, lines, head: prev }
}
function truncate(dir, buf, goodBytes, lines, head) {
  const p = P(dir)
  try {
    fs.mkdirSync(p.torn, { recursive: true, mode: 0o700 })
    const tf = path.join(p.torn, Date.now() + '-' + crypto.randomBytes(4).toString('hex') + '.txt')
    const fd0 = fs.openSync(tf, 'wx', 0o600); fs.writeSync(fd0, buf.subarray(goodBytes)); fs.fsyncSync(fd0); fs.closeSync(fd0)
    const fd = fs.openSync(p.log, 'r+'); fs.ftruncateSync(fd, goodBytes); fs.fsyncSync(fd); fs.closeSync(fd)
    return { ok: true, lines, head, repaired: tf }
  } catch (e) { return no('ledger-repair-failed') }
}

// ---------------- 잠금 ----------------
function readLock(f) { try { const j = JSON.parse(fs.readFileSync(f, 'utf8')); return j && Number.isSafeInteger(j.pid) ? j : { bad: true } } catch (e) { return e.code === 'ENOENT' ? null : { bad: true } } }
function writeExcl(f, obj) { const fd = fs.openSync(f, 'wx', 0o600); try { fs.writeSync(fd, JSON.stringify(obj)); fs.fsyncSync(fd) } finally { fs.closeSync(fd) } }
function acquire(dir, me, alive) {
  const p = P(dir)
  try { writeExcl(p.lock, me); return { ok: true } } catch (e) { if (e.code !== 'EEXIST') return no('lock-error') }
  const cur = readLock(p.lock)
  if (cur && !cur.bad && alive(cur.pid, cur.start)) return no('locked')
  if (!cur || cur.bad) return no('locked') // 내용 없는 잠금 = 쓰는 중일 수 있음 → 다음 시도
  // 회수: 회수용 배타 파일 아래에서만, 다시 읽어 같은 죽은 소유자일 때만
  try { writeExcl(p.recover, me) } catch (e) { return no('locked') }
  try {
    const again = readLock(p.lock)
    if (!again || again.bad || again.pid !== cur.pid || again.start !== cur.start) return no('locked')
    fs.unlinkSync(p.lock); writeExcl(p.lock, me)
    return { ok: true, recovered: cur }
  } catch (e) { return no('locked') } finally { try { fs.unlinkSync(p.recover) } catch (e) { /* 이미 없음 */ } }
}
function release(dir, me) { const p = P(dir); const cur = readLock(p.lock); if (cur && cur.pid === me.pid && cur.start === me.start && cur.nonce === me.nonce) try { fs.unlinkSync(p.lock) } catch (e) { /* 없음 */ } }

// ---------------- 상태 재생 ----------------
function replay(lines, now) {
  const tasks = new Map(); const signals = new Map(); const seqByDeleg = new Map(); const reservedAt = new Map()
  const revoked = { delegations: new Set(), keys: new Set() }; let revCk = { seq: 0, head: GENESIS }; let halted = null
  for (const x of lines) {
    const f = x.f; const t = f.task_id ? tasks.get(f.task_id) : null
    switch (x.kind) {
      case 'reserved':
        tasks.set(f.task_id, { id: f.task_id, state: 'reserved', at: Date.parse(x.at), delegation_id: f.delegation_id, sub_key_fpr: f.sub_key_fpr, signal_id: f.signal_id, subject: f.subject_kind + '\u0000' + f.subject_id, expires: null, stateAt: Date.parse(x.at) })
        signals.set(f.signal_id, f.task_id)
        seqByDeleg.set(f.delegation_id, Math.max(seqByDeleg.get(f.delegation_id) || 0, f.issuer_seq))
        if (!reservedAt.has(f.delegation_id)) reservedAt.set(f.delegation_id, [])
        reservedAt.get(f.delegation_id).push(Date.parse(x.at))
        break
      case 'transition': if (t) { t.state = f.to; t.stateAt = Date.parse(x.at); if (f.expires_at) t.expires = Date.parse(f.expires_at); if (f.reason) t.reason = f.reason } break
      case 'revocations-imported': revCk = { seq: f.seq, head: f.head }; for (const d of f.delegations) revoked.delegations.add(d); for (const k of f.keys) revoked.keys.add(k); break
      case 'halt': halted = f.reason; break
      case 'resume': halted = null; break
      default: break // superseded, lock-recovered, signal-expired: 기록만
    }
  }
  return { tasks, signals, seqByDeleg, reservedAt, revoked, revCk, halted, now }
}

// ---------------- 원장 객체 ----------------
// opts: { now(): ms, alive(pid,start), pid, start }
function openLedger(dir, opts) {
  opts = opts || {}
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  const now = opts.now || Date.now; const alive = opts.alive || defaultAlive
  const me = { pid: opts.pid || process.pid, start: opts.start !== undefined ? opts.start : procStart(process.pid), nonce: crypto.randomBytes(8).toString('hex') }

  // fn(state, emit) — emit(kind, f) 는 줄을 모으고, fn 이 { ok:true } 를 돌려줄 때만 순서대로 기록한다.
  function tx(fn) {
    const a = acquire(dir, me, alive); if (!a.ok) return a
    try {
      const L = load(dir, true); if (!L.ok) return L
      const out = []; const emit = (kind, f) => out.push([kind, f])
      if (a.recovered) emit('lock-recovered', { pid: a.recovered.pid, start: String(a.recovered.start) })
      const st = replay(L.lines, now())
      if (fs.existsSync(P(dir).stop)) st.halted = st.halted || 'stop-file'
      let r; try { r = fn(st, emit) } catch (e) { return no('tx-error') }
      const keep = r && r.ok ? out : out.filter(([k]) => k === 'lock-recovered' || k === 'superseded' || k === 'halt') // 거부돼도 남길 기록
      let seq = L.lines.length; let prev = L.head
      if (keep.length) {
        const fd = fs.openSync(P(dir).log, 'a', 0o600)
        try {
          for (const [kind, f] of keep) {
            seq++; const at = iso(now()); const ls = lineSha(seq, at, kind, f, prev)
            fs.writeSync(fd, JSON.stringify({ seq, at, kind, f: sortObj(f), prev_sha: prev, line_sha: ls }) + '\n'); prev = ls
          }
          fs.fsyncSync(fd)
        } finally { fs.closeSync(fd) }
      }
      return r
    } finally { release(dir, me) }
  }

  const getTask = (st, id) => st.tasks.get(id) || null
  const move = (st, emit, id, to, extra) => {
    const t = getTask(st, id); if (!t) return no('task-unknown')
    if (!(NEXT[t.state] || []).includes(to)) return no('transition-denied', { from: t.state, to })
    emit('transition', { task_id: id, to, ...(extra || {}) }); return { ok: true, from: t.state }
  }
  const revokedTask = (st, t) => st.revoked.delegations.has(t.delegation_id) || st.revoked.keys.has(t.sub_key_fpr)

  return {
    dir,
    // 예약 + 신호 소비 + 대상 점유 + 수량 + issuer_seq 를 한 줄로.
    reserve(q) {
      for (const k of ['task_id', 'delegation_id', 'signal_id', 'return_comment_id', 'subject_kind', 'subject_id']) if (typeof q[k] !== 'string' || !ID_RE.test(q[k])) return no('reserve-field:' + k)
      if (!HEX64.test(q.sub_key_fpr || '')) return no('reserve-field:sub_key_fpr')
      if (!Number.isSafeInteger(q.max_tasks) || !Number.isSafeInteger(q.max_tasks_per_day)) return no('reserve-field:quota')
      return tx((st, emit) => {
        if (st.halted) return no('halted', { halt: st.halted })
        if (st.tasks.has(q.task_id)) return no('task-exists')
        if (st.revoked.delegations.has(q.delegation_id) || st.revoked.keys.has(q.sub_key_fpr)) return no('revoked')
        if (st.signals.has(q.signal_id)) { emit('superseded', { signal_id: q.signal_id, return_comment_id: q.return_comment_id }); return no('signal-consumed') }
        const subj = q.subject_kind + '\u0000' + q.subject_id
        for (const t of st.tasks.values()) if (t.subject === subj && (t.state === 'done' || !TERMINAL.includes(t.state))) return no('subject-occupied')
        const ats = st.reservedAt.get(q.delegation_id) || []
        if (ats.length + 1 > q.max_tasks) return no('quota-total')
        if (ats.filter((x) => st.now - x < LIMITS.DAY_MS).length + 1 > q.max_tasks_per_day) return no('quota-day')
        const issuer_seq = (st.seqByDeleg.get(q.delegation_id) || 0) + 1
        emit('reserved', { task_id: q.task_id, delegation_id: q.delegation_id, sub_key_fpr: q.sub_key_fpr, issuer_seq, signal_id: q.signal_id, return_comment_id: q.return_comment_id, subject_kind: q.subject_kind, subject_id: q.subject_id })
        return { ok: true, issuer_seq }
      })
    },
    issue(id, approvalSha, expiresAt) {
      if (!HEX64.test(approvalSha || '') || !Number.isFinite(Date.parse(expiresAt))) return no('issue-field')
      return tx((st, emit) => {
        if (st.halted) return no('halted', { halt: st.halted })
        const t = getTask(st, id); if (t && revokedTask(st, t)) return no('revoked')
        return move(st, emit, id, 'issued', { approval_sha: approvalSha, expires_at: expiresAt })
      })
    },
    // 발사: 전달 직전. 철회는 같은 잠금 안에서 원장 기준으로 다시 본다(§2.6). 신호 소유권(§2.7-8 전달 시).
    fire(id, signalId) {
      return tx((st, emit) => {
        if (st.halted) return no('halted', { halt: st.halted })
        const t = getTask(st, id); if (!t) return no('task-unknown')
        if (revokedTask(st, t)) return no('revoked')
        if (st.signals.get(signalId) !== id || t.signal_id !== signalId) return no('signal-not-owned')
        if (t.state === 'issued' && !(st.now < t.expires)) return no('approval-expired')
        return move(st, emit, id, 'fired')
      })
    },
    delivered: (id) => tx((st, emit) => move(st, emit, id, 'delivered')),
    unconfirmed: (id) => tx((st, emit) => move(st, emit, id, 'delivery-unconfirmed')),
    started: (id) => tx((st, emit) => move(st, emit, id, 'started')),
    done: (id) => tx((st, emit) => move(st, emit, id, 'done')),
    fail(id, reason) {
      if (typeof reason !== 'string' || !ID_RE.test(reason)) return no('fail-reason')
      return tx((st, emit) => {
        const r = move(st, emit, id, 'failed', { reason }); if (!r.ok) return r
        if (HALT_FAILS.includes(reason)) emit('halt', { reason: 'failed-' + reason + ':' + id })
        return r
      })
    },
    // 철회 수입: delegation.verifyRevocations 결과(체크포인트 lastSeen = this.checkpoint() 로 검증된 것). 짧아지면 정지.
    importRevocations(rev) {
      return tx((st, emit) => {
        if (!rev || rev.ok !== true || !Array.isArray(rev.heads)) return no('rev-unverified')
        if (rev.seq < st.revCk.seq || rev.heads[st.revCk.seq] !== st.revCk.head) { emit('halt', { reason: 'revocation-rollback' }); return no('rev-rollback') }
        if (rev.seq === st.revCk.seq) return { ok: true, added: 0 }
        const ds = [...rev.revokedDelegations].filter((d) => !st.revoked.delegations.has(d)).sort()
        const ks = [...rev.revokedKeys].filter((k) => !st.revoked.keys.has(k)).sort()
        emit('revocations-imported', { seq: rev.seq, head: rev.head, delegations: ds, keys: ks })
        for (const t of st.tasks.values()) if ((t.state === 'reserved' || t.state === 'issued') && (ds.includes(t.delegation_id) || ks.includes(t.sub_key_fpr))) emit('transition', { task_id: t.id, to: 'revoked' })
        return { ok: true, added: ds.length + ks.length }
      })
    },
    // 시간 만료 쓸기
    sweep() {
      return tx((st, emit) => {
        let n = 0
        for (const t of st.tasks.values()) {
          const exp = (t.state === 'reserved' && st.now - t.stateAt >= LIMITS.RESERVE_TTL_MS) || (t.state === 'issued' && !(st.now < t.expires)) || (t.state === 'delivery-unconfirmed' && st.now - t.stateAt >= LIMITS.UNCONFIRMED_TTL_MS)
          if (exp) { emit('transition', { task_id: t.id, to: 'expired' }); n++ }
        }
        return { ok: true, expired: n }
      })
    },
    halt: (reason) => tx((st, emit) => { emit('halt', { reason: String(reason).slice(0, 200) }); return { ok: true } }),
    resume: (by) => tx((st, emit) => { if (fs.existsSync(P(dir).stop)) return no('stop-file-present'); emit('resume', { by: String(by).slice(0, 100) }); return { ok: true } }),
    // 읽기 전용 조회(잠금 아래 재생, 기록 없음)
    snapshot: () => tx((st) => ({ ok: true, st })),
    checkpoint: () => tx((st) => ({ ok: true, seq: st.revCk.seq, head: st.revCk.head })),
  }
}

module.exports = { openLedger, load, replay, lineSha, LIMITS, NEXT, TERMINAL, GENESIS, procStart, defaultAlive, P }
