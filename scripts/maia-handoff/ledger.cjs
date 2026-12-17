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
const LIMITS = Object.freeze({ RESERVE_TTL_MS: 30 * 60 * 1000, UNCONFIRMED_TTL_MS: 72 * 3600 * 1000, DAY_MS: 24 * 3600 * 1000, MAX_LINE: 4096, FIRE_GRACE_MS: 5 * 60 * 1000, MAX_UNRELEASED: 4 })
// 사양 v0.7 §2.5A: 발사 이후 상태(허가가 나간 작업). 이 상태를 거친 작업은 세션 해제(session-released) 전까지 상태 게시 active 에 남고,
//   failed·expired 로 닫혀도 대상 점유는 subject-released 전까지 유지된다(§2.5A-G).
const POST_FIRE = Object.freeze(['fired', 'delivered', 'started', 'delivery-unconfirmed', 'done'])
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
const PERIODIC_RE = /^\d{8}-[1-9]$/ // D1 주기 대상 ID(subjects.cjs 가 만드는 형식)
const HALT_FAILS = Object.freeze(['boundary', 'post-check', 'secret'])
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/
const HEX64 = /^[0-9a-f]{64}$/
const HEX32 = /^[0-9a-f]{32}$/
const COMMIT_RE = /^[0-9a-f]{40}([0-9a-f]{24})?$/ // git sha1·sha256
const SEC_ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/ // §2.11 T_c 초 단위
const REL_RE = /^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/
const no = (reason, extra) => ({ ok: false, reason, ...(extra || {}) })
const iso = (ms) => new Date(ms).toISOString()
const sortObj = (o) => Object.fromEntries(Object.keys(o).sort().map((k) => [k, o[k]]))
const lineSha = (seq, at, kind, f, prev) => crypto.createHash('sha256').update(JSON.stringify([seq, at, kind, sortObj(f), prev])).digest('hex')

// ---------------- 프로세스 생존 ----------------
// Linux: /proc/<pid>/stat 22번째 필드(시작 tick). 그 밖의 OS: 시작 시각을 모르면 '살아 있음'(보수적 — 자동 회수 안 함).
// 반환: 시작 tick 문자열 | 'gone'(ENOENT/ESRCH 확인) | null(조회 불능 = 모름)
function procStart(pid) {
  try { const s = fs.readFileSync('/proc/' + pid + '/stat', 'utf8'); return s.slice(s.lastIndexOf(')') + 2).split(' ')[19] } catch (e) { return e.code === 'ENOENT' || e.code === 'ESRCH' ? 'gone' : null }
}
// 죽었다고 **확인**될 때만 false. 모르면 true(회수 안 함 = 막힘 쪽 실패).
function defaultAlive(pid, start) {
  try { process.kill(pid, 0) } catch (e) { return e.code !== 'ESRCH' }
  if (process.platform !== 'linux') return true
  const s = procStart(pid); if (s === 'gone') return false; if (s === null) return true
  return s === start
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
    const fd0 = fs.openSync(tf, 'wx', 0o600); try { writeAll(fd0, buf.subarray(goodBytes)); fs.fsyncSync(fd0) } finally { fs.closeSync(fd0) }
    const fd = fs.openSync(p.log, 'r+'); fs.ftruncateSync(fd, goodBytes); fs.fsyncSync(fd); fs.closeSync(fd)
    return { ok: true, lines, head, repaired: tf }
  } catch (e) { return no('ledger-repair-failed') }
}

// ---------------- 잠금 ----------------
function readLock(f) { try { const j = JSON.parse(fs.readFileSync(f, 'utf8')); return j && Number.isSafeInteger(j.pid) ? j : { bad: true } } catch (e) { return e.code === 'ENOENT' ? null : { bad: true } } }
// 부분 쓰기 방지: 전체 바이트가 쓰일 때까지 반복(0 바이트 진행 = 오류)
function writeAll(fd, buf) { let off = 0; while (off < buf.length) { const n = fs.writeSync(fd, buf, off, buf.length - off); if (!(n > 0)) throw new Error('short-write'); off += n } }
function fsyncDir(d) { if (process.platform === 'win32') return; const fd = fs.openSync(d, 'r'); try { fs.fsyncSync(fd) } finally { fs.closeSync(fd) } } // NTFS 는 메타데이터 저널, 디렉터리 fsync 미지원
function writeExcl(f, obj) { const fd = fs.openSync(f, 'wx', 0o600); try { writeAll(fd, Buffer.from(JSON.stringify(obj), 'utf8')); fs.fsyncSync(fd) } finally { fs.closeSync(fd) } }
function acquire(dir, me, alive) {
  const p = P(dir)
  try { writeExcl(p.lock, me); return { ok: true } } catch (e) { if (e.code !== 'EEXIST') return no('lock-error') }
  const cur = readLock(p.lock)
  if (cur && !cur.bad && cur.pid === me.pid && cur.start === me.start && cur.nonce === me.nonce) return { ok: true } // 이전 해제 실패로 남은 내 잠금
  if (cur && !cur.bad && alive(cur.pid, cur.start)) return no('locked')
  if (!cur || cur.bad) return no('locked') // 내용 없는 잠금 = 쓰는 중일 수 있음 → 다음 시도
  // 회수: 회수용 배타 파일 아래에서만, 다시 읽어 같은 죽은 소유자일 때만
  try { writeExcl(p.recover, me) } catch (e) {
    // 회수 도중 죽은 회수자가 남긴 회수 파일은 자동으로 지우지 않는다(lockfile.cjs 5 와 같은 이유 — 2026-12-17 코드 L2 r2 재현: 자동 삭제는 회수를 둘로 갈라 이중 기록자를 만든다).
    // 막힘은 'recover-stuck' 으로 보고하고, 대표님이 확인 후 clearStuckRecover 로만 치운다. 이중 기록자(해시 체인 분기)는 되돌릴 수 없지만 막힘은 되돌릴 수 있다.
    const rc = readLock(p.recover); if (rc && !rc.bad && !alive(rc.pid, rc.start)) return no('recover-stuck')
    return no('locked')
  }
  try {
    const again = readLock(p.lock)
    if (!again || again.bad || again.pid !== cur.pid || again.start !== cur.start) return no('locked')
    fs.unlinkSync(p.lock); writeExcl(p.lock, me)
    return { ok: true, recovered: cur }
  } catch (e) { return no('locked') } finally { try { fs.unlinkSync(p.recover) } catch (e) { /* 이미 없음 */ } }
}
// 대표님 명령 전용 막힘 해제(lockfile.cjs clearStuckRecover 와 같은 순서 — 해제 명령 직렬화 → 회수 파일 재확인 → 죽은 본 잠금 먼저 → 회수 파일).
function clearStuckRecover(dir, expect, alive) {
  alive = alive || defaultAlive
  const p = P(dir); const cf = p.recover + '.clear'
  try { writeExcl(cf, { pid: process.pid, start: procStart(process.pid) }) } catch (e) { return { ok: false, reason: e.code === 'EEXIST' ? 'clear-busy' : 'clear-io' } }
  try {
    const rc = readLock(p.recover)
    if (!rc || rc.bad || rc.pid !== expect.pid || String(rc.start) !== String(expect.start) || alive(rc.pid, rc.start)) return { ok: false, reason: 'recover-not-as-confirmed' }
    const cur = readLock(p.lock)
    if (cur && cur.bad) return { ok: false, reason: 'main-lock-unreadable' }
    if (cur && !alive(cur.pid, cur.start)) fs.unlinkSync(p.lock)
    fs.unlinkSync(p.recover); return { ok: true }
  } catch (e) { return { ok: false, reason: 'clear-io' } } finally { try { fs.unlinkSync(cf) } catch (e) { /* 이미 없음 */ } }
}
function release(dir, me) {
  const p = P(dir); const cur = readLock(p.lock)
  if (!(cur && cur.pid === me.pid && cur.start === me.start && cur.nonce === me.nonce)) return true
  try { fs.unlinkSync(p.lock); return true } catch (e) { return e.code === 'ENOENT' }
}

// ---------------- 상태 재생 ----------------
function replay(lines, now) {
  const tasks = new Map(); const signals = new Map(); const seqByDeleg = new Map(); const reservedAt = new Map()
  const handoffs = new Map() // §3.1 WSL→Windows 인계 접수: handoff_id → sha256
  const revoked = { delegations: new Set(), keys: new Set() }; let revCk = { seq: 0, head: GENESIS }; let halted = null; let revBlocked = null
  for (const x of lines) {
    const f = x.f; const t = f.task_id ? tasks.get(f.task_id) : null
    switch (x.kind) {
      case 'reserved':
        tasks.set(f.task_id, { id: f.task_id, state: 'reserved', at: Date.parse(x.at), issuer_seq: f.issuer_seq, list_sha: f.list_sha || null, candidate_id: f.candidate_id || null, delegation_id: f.delegation_id, sub_key_fpr: f.sub_key_fpr, signal_id: f.signal_id, subject: f.subject_kind + '\u0000' + f.subject_id, expires: null, stateAt: Date.parse(x.at) })
        signals.set(f.signal_id, f.task_id)
        seqByDeleg.set(f.delegation_id, Math.max(seqByDeleg.get(f.delegation_id) || 0, f.issuer_seq))
        if (!reservedAt.has(f.delegation_id)) reservedAt.set(f.delegation_id, [])
        reservedAt.get(f.delegation_id).push(Date.parse(x.at))
        break
      case 'transition':
        if (t) {
          t.state = f.to; t.stateAt = Date.parse(x.at); if (f.expires_at) t.expires = Date.parse(f.expires_at); if (f.reason) t.reason = f.reason
          if (f.approval_sha) t.approval_sha = f.approval_sha
          if (f.end_uuid) t.end_uuid = f.end_uuid
          if (f.baseline_head) t.baseline_head = f.baseline_head
          if (f.to === 'done' && f.file_sha) { t.receipt = { baseline_head: f.baseline_head, output_rel: f.output_rel, file_sha: f.file_sha, completed_at: f.completed_at, end_uuid: f.end_uuid, done_seq: x.seq } }
          if (f.to === 'fired') { t.postFire = true; t.firedAt = Date.parse(x.at); t.session_id = f.session_id; t.permit_id = f.permit_id; t.notAfter = Date.parse(f.not_after) }
        }
        if (f.halt) halted = String(f.halt) || 'halt'; break
      // §2.5A-G: 해제는 작업 상태 전이가 아닌 별도 이벤트(종결 뒤 전이 금지와 무관). 중복 줄은 플래그라 무해.
      case 'session-released': if (t) t.sessionReleased = true; break
      case 'subject-released': if (t) t.subjectReleased = true; break
      case 'pub-epoch': break
      case 'handoff-received': if (!handoffs.has(f.handoff_id)) handoffs.set(f.handoff_id, f.sha256); break
      // 철회 대상은 여러 줄로 나뉠 수 있다. 체크포인트(seq/head)는 마지막 줄에만 있고, 대상 집합은 단조 증가라 중간 중단도 안전.
      case 'revocations-imported': for (const d of f.delegations) revoked.delegations.add(d); for (const k of f.keys) revoked.keys.add(k); if (f.final === 'yes') { revCk = { seq: f.seq, head: f.head }; revBlocked = null } break
      case 'rev-blocked': revBlocked = String(f.reason) || 'rev-blocked'; break
      case 'halt': halted = String(f.reason) || 'halt'; break
      case 'resume': halted = null; break
      default: break // superseded, lock-recovered, signal-expired, pub-epoch: 기록만
    }
  }
  return { tasks, signals, seqByDeleg, reservedAt, revoked, revCk, halted, revBlocked, handoffs, now }
}

// ---------------- 원장 객체 ----------------
// opts: { now(): ms, alive(pid,start), pid, start }
function openLedger(dir, opts) {
  opts = opts || {}
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  const now = opts.now || Date.now; const alive = opts.alive || defaultAlive
  const me = { pid: opts.pid || process.pid, start: opts.start !== undefined ? opts.start : procStart(process.pid), nonce: crypto.randomBytes(8).toString('hex') }

  let lastReleaseFailed = false
  // fn(state, emit) — emit(kind, f) 는 줄을 모으고, fn 이 { ok:true } 를 돌려줄 때만 순서대로 기록한다.
  function tx(fn) {
    if (lastReleaseFailed) { lastReleaseFailed = false } // 같은 객체의 남은 잠금은 acquire 가 내 잠금으로 인식
    const a = acquire(dir, me, alive); if (!a.ok) return a
    try {
      const L = load(dir, true); if (!L.ok) return L
      const out = []; const emit = (kind, f) => out.push([kind, f])
      if (a.recovered) emit('lock-recovered', { pid: a.recovered.pid, start: String(a.recovered.start) })
      const st = replay(L.lines, now()); st.seq = L.lines.length; st.head = L.head
      if (fs.existsSync(P(dir).stop)) st.halted = st.halted || 'stop-file'
      let r; try { r = fn(st, emit) } catch (e) { return no('tx-error') }
      // r.ok 또는 r.commit(거부지만 만료 등 상태 기록이 필요한 경우)이면 전부, 그 밖에는 거부돼도 남길 기록만
      const keep = r && (r.ok || r.commit) ? out : out.filter(([k]) => k === 'lock-recovered' || k === 'superseded' || k === 'halt' || k === 'rev-blocked')
      let seq = L.lines.length; let prev = L.head; const texts = []
      for (const [kind, f] of keep) {
        seq++; const at = iso(now()); const ls = lineSha(seq, at, kind, f, prev)
        const line = JSON.stringify({ seq, at, kind, f: sortObj(f), prev_sha: prev, line_sha: ls })
        if (Buffer.byteLength(line, 'utf8') > LIMITS.MAX_LINE) return no('line-too-long', { kind }) // 쓰기 전 거부(읽을 수 없는 원장 방지)
        texts.push(line); prev = ls
      }
      if (texts.length) {
        const fresh = !fs.existsSync(P(dir).log)
        try {
          const fd = fs.openSync(P(dir).log, 'a', 0o600)
          try { writeAll(fd, Buffer.from(texts.map((x) => x + '\n').join(''), 'utf8')); fs.fsyncSync(fd) } finally { fs.closeSync(fd) }
          if (fresh) fsyncDir(dir)
        } catch (e) { return no('ledger-write-failed') } // 성공으로 보고하지 않는다. 남은 조각은 다음 거래에서 잘린 쓰기로 정리
        if (r && r.ok) return { ...r, last_seq: seq, last_sha: prev } // 허가(fired_seq·fired_line_sha)용: 이 거래가 마지막으로 쓴 줄
      }
      return r
    } finally { if (!release(dir, me)) lastReleaseFailed = true }
  }

  const getTask = (st, id) => st.tasks.get(id) || null
  const move = (st, emit, id, to, extra) => {
    const t = getTask(st, id); if (!t) return no('task-unknown')
    if (!(NEXT[t.state] || []).includes(to)) return no('transition-denied', { from: t.state, to })
    emit('transition', { task_id: id, to, ...(extra || {}) }); return { ok: true, from: t.state }
  }
  const revokedTask = (st, t) => st.revoked.delegations.has(t.delegation_id) || st.revoked.keys.has(t.sub_key_fpr)
  // 시간 만료는 sweep 에 의존하지 않고 해당 전이에서도 판정해 기록한다(commit).
  const timedOut = (st, t) => (t.state === 'reserved' && st.now - t.stateAt >= LIMITS.RESERVE_TTL_MS) || (t.state === 'issued' && !(st.now < t.expires)) || (t.state === 'delivery-unconfirmed' && st.now - t.stateAt >= LIMITS.UNCONFIRMED_TTL_MS)
  const fireStale = (st, t) => t.state === 'fired' && !(st.now < t.notAfter + LIMITS.FIRE_GRACE_MS) // §2.5A-E: 허가 시한 + 5분까지 수신 증거 없음
  const unreleased = (st) => [...st.tasks.values()].filter((t) => t.postFire && !t.sessionReleased)
  // 대상 점유(§2.5 + §2.5A-G): done·비종결, 또는 발사 이후 실패·만료로 닫혔는데 subject-released 가 없음
  const occupies = (t) => t.state === 'done' || !TERMINAL.includes(t.state) || (t.postFire && !t.subjectReleased)
  const expireNow = (emit, t) => { emit('transition', { task_id: t.id, to: 'expired' }); return no('expired', { commit: true }) }
  const blocked = (st) => (st.halted ? no('halted', { halt: st.halted }) : st.revBlocked ? no('revocation-blocked', { rev: st.revBlocked }) : null)

  return {
    dir,
    // 예약 + 신호 소비 + 대상 점유 + 수량 + issuer_seq 를 한 줄로.
    reserve(q) {
      for (const k of ['task_id', 'delegation_id', 'signal_id', 'return_comment_id', 'subject_kind', 'subject_id']) if (typeof q[k] !== 'string' || !ID_RE.test(q[k])) return no('reserve-field:' + k)
      if (!HEX64.test(q.sub_key_fpr || '')) return no('reserve-field:sub_key_fpr')
      if (!Number.isSafeInteger(q.max_tasks) || !Number.isSafeInteger(q.max_tasks_per_day)) return no('reserve-field:quota')
      // 2단계 관리기: 승인 재구성에 필요한 선택 결합(목록 해시·후보 ID). 있으면 형식 검사, 없으면 예전 줄(호환).
      if ((q.list_sha === undefined) !== (q.candidate_id === undefined)) return no('reserve-field:list-binding')
      if (q.list_sha !== undefined && !HEX64.test(q.list_sha)) return no('reserve-field:list_sha')
      if (q.candidate_id !== undefined && !/^C[1-5]$/.test(q.candidate_id)) return no('reserve-field:candidate_id')
      return tx((st, emit) => {
        const b = blocked(st); if (b) return b
        if (st.tasks.has(q.task_id)) return no('task-exists')
        if (st.revoked.delegations.has(q.delegation_id) || st.revoked.keys.has(q.sub_key_fpr)) return no('revoked')
        if (st.signals.has(q.signal_id)) { emit('superseded', { signal_id: q.signal_id, return_comment_id: q.return_comment_id }); return no('signal-consumed') }
        const subj = q.subject_kind + '\u0000' + q.subject_id
        for (const t of st.tasks.values()) if (t.subject === subj && occupies(t)) return no('subject-occupied')
        // D1(2026-12-17): 주기 대상(날짜-순번)은 종류당 진행 중 1개 — 공급원 조회와 예약 사이 경합(자정 전후 두 목록)을 예약 거래 안에서 막는다.
        // 주기 대상이 아닌 종류는 기존대로 동시 진행 허용(수량 상한만).
        if (PERIODIC_RE.test(q.subject_id)) for (const t of st.tasks.values()) if (t.subject.split('\u0000')[0] === q.subject_kind && !TERMINAL.includes(t.state)) return no('kind-active')
        const ats = st.reservedAt.get(q.delegation_id) || []
        if (ats.length + 1 > q.max_tasks) return no('quota-total')
        if (ats.filter((x) => st.now - x < LIMITS.DAY_MS).length + 1 > q.max_tasks_per_day) return no('quota-day')
        const issuer_seq = (st.seqByDeleg.get(q.delegation_id) || 0) + 1
        emit('reserved', { task_id: q.task_id, delegation_id: q.delegation_id, sub_key_fpr: q.sub_key_fpr, issuer_seq, signal_id: q.signal_id, return_comment_id: q.return_comment_id, subject_kind: q.subject_kind, subject_id: q.subject_id, ...(q.list_sha ? { list_sha: q.list_sha, candidate_id: q.candidate_id } : {}) })
        return { ok: true, issuer_seq }
      })
    },
    issue(id, approvalSha, expiresAt) {
      if (!HEX64.test(approvalSha || '') || !Number.isFinite(Date.parse(expiresAt))) return no('issue-field')
      return tx((st, emit) => {
        const b = blocked(st); if (b) return b
        const t = getTask(st, id); if (t && revokedTask(st, t)) return no('revoked')
        if (t && t.state === 'reserved' && timedOut(st, t)) return expireNow(emit, t)
        return move(st, emit, id, 'issued', { approval_sha: approvalSha, expires_at: expiresAt })
      })
    },
    // 발사: 전달 직전. 철회는 같은 잠금 안에서 원장 기준으로 다시 본다(§2.6). 신호 소유권(§2.7-8 전달 시).
    // v0.7 §2.5A-C2: 채널의 발사 요청(무서명 주장)을 원장 값과 대조한 뒤에만 fired 줄. req = { approval_sha, session_id, req_nonce, permit_id, not_after }.
    //   허가는 작업당 1개(fired 는 전이표상 1회). 줄 fsync 뒤에 호출자가 상태 게시 → 허가 게시 순으로 외부에 낸다.
    fire(id, signalId, req) {
      req = req || {}
      if (req.baseline_head !== undefined && !COMMIT_RE.test(req.baseline_head || '')) return no('fire-field')
      if (!HEX64.test(req.approval_sha || '') || typeof req.session_id !== 'string' || !ID_RE.test(req.session_id) || !HEX32.test(req.req_nonce || '') || typeof req.permit_id !== 'string' || !ID_RE.test(req.permit_id) || !Number.isFinite(Date.parse(req.not_after))) return no('fire-field')
      return tx((st, emit) => {
        const b = blocked(st); if (b) return b
        const t = getTask(st, id); if (!t) return no('task-unknown')
        if (revokedTask(st, t)) return no('revoked')
        if (st.signals.get(signalId) !== id || t.signal_id !== signalId) return no('signal-not-owned')
        if (t.state === 'issued' && timedOut(st, t)) return expireNow(emit, t)
        if (t.state !== 'issued') return no('transition-denied', { from: t.state, to: 'fired' })
        if (req.approval_sha !== t.approval_sha) return no('approval-mismatch')
        const na = Date.parse(req.not_after); if (!(st.now < na) || !(na <= t.expires)) return no('not-after-invalid')
        if (unreleased(st).length >= LIMITS.MAX_UNRELEASED) return no('release-backlog')
        return move(st, emit, id, 'fired', { session_id: req.session_id, req_nonce: req.req_nonce, permit_id: req.permit_id, not_after: new Date(na).toISOString(), ...(req.baseline_head ? { baseline_head: req.baseline_head } : {}) })
      })
    },
    // §2.5A-G 세션 해제: 증거 판정은 호출자(관리기)가 전사로 한다. 원장은 상태만 막는다 —
    //   종결·done 이면 허용, 진행 중(fired·delivered·started·delivery-unconfirmed)은 세션 소멸(session-gone)일 때만.
    releaseSession(id, reason) {
      if (typeof reason !== 'string' || !ID_RE.test(reason)) return no('release-reason')
      return tx((st, emit) => {
        const t = getTask(st, id); if (!t) return no('task-unknown'); if (!t.postFire) return no('not-fired')
        if (t.sessionReleased) return { ok: true, already: true }
        if (!(TERMINAL.includes(t.state) || t.state === 'done' || reason === 'session-gone')) return no('release-too-early', { state: t.state })
        emit('session-released', { task_id: id, reason }); return { ok: true }
      })
    },
    // §2.5A-G 대상 해제: 발사 이후 failed·expired 로 닫히고 세션이 해제된 뒤에만. force(대표님 명령)는 세션 미해제면 거부, 기록에 남긴다.
    releaseSubject(id, opts) {
      opts = opts || {}
      return tx((st, emit) => {
        const t = getTask(st, id); if (!t) return no('task-unknown')
        if (t.subjectReleased) return { ok: true, already: true }
        if (!t.postFire || !['failed', 'expired'].includes(t.state)) return no('subject-not-held', { state: t.state })
        if (!t.sessionReleased) return no('session-not-released')
        const [kind, sid] = t.subject.split('\u0000')
        emit('subject-released', { task_id: id, subject_kind: kind, subject_id: sid, by: opts.force === true ? 'owner' : 'manager' }); return { ok: true }
      })
    },
    // §2.5A-B3: 관리기 시작마다 1줄 → 재시작 뒤 ledger_seq 가 반드시 커져 pub_seq=[ledger_seq, n] 이 후퇴하지 않는다.
    // §3.1 인계 접수(U12): 같은 ID·같은 해시 = 이미 접수(멱등), 다른 해시 = 충돌(기록 없음, 양쪽 보류). 정지·철회 차단과 무관한 기록.
    receiveHandoff(hid, sha) {
      if (typeof hid !== 'string' || !ID_RE.test(hid) || !HEX64.test(sha || '')) return no('handoff-field')
      return tx((st, emit) => {
        const cur = st.handoffs.get(hid); if (cur === sha) return { ok: true, already: true }
        if (cur) return no('handoff-conflict')
        emit('handoff-received', { handoff_id: hid, sha256: sha }); return { ok: true }
      })
    },
    pubEpoch: () => tx((st, emit) => { emit('pub-epoch', { pid: String(process.pid) }); return { ok: true } }),
    delivered: (id) => tx((st, emit) => move(st, emit, id, 'delivered')),
    unconfirmed: (id) => tx((st, emit) => move(st, emit, id, 'delivery-unconfirmed')),
    started: (id) => tx((st, emit) => { const t = getTask(st, id); if (t && t.state === 'delivery-unconfirmed' && timedOut(st, t)) return expireNow(emit, t); return move(st, emit, id, 'started') }),
    // §2.5A-G: 완료 판정에 쓴 턴 끝(end_uuid)을 결합해 두면 해제 시 '그 턴 끝이 여전히 마지막 항목'으로 곧바로 유휴 판정할 수 있다.
    // 완료 영수증 필드(설계 v0.2 §2.3): rc = { baseline_head, output_rel, file_sha, completed_at(초 단위) } — 원장 줄에 함께 남겨 영수증을 잃어도 재구성한다.
    //   rc 가 있으면 end_uuid 필수, baseline_head 는 발사 줄 값과 같아야 한다.
    done: (id, endUuid, rc) => {
      if (endUuid !== undefined && (typeof endUuid !== 'string' || !ID_RE.test(endUuid))) return no('done-field')
      if (rc !== undefined && (!endUuid || !rc || !COMMIT_RE.test(rc.baseline_head || '') || !REL_RE.test(rc.output_rel || '') || rc.output_rel.split('/').includes('..') || !HEX64.test(rc.file_sha || '') || !SEC_ISO_RE.test(rc.completed_at || '') || !Number.isFinite(Date.parse(rc.completed_at)))) return no('done-field')
      return tx((st, emit) => {
        if (rc) { const t = getTask(st, id); if (t && t.baseline_head !== rc.baseline_head) return no('baseline-mismatch') }
        return move(st, emit, id, 'done', endUuid ? { end_uuid: endUuid, ...(rc ? { baseline_head: rc.baseline_head, output_rel: rc.output_rel, file_sha: rc.file_sha, completed_at: rc.completed_at } : {}) } : undefined)
      })
    },
    fail(id, reason) {
      if (typeof reason !== 'string' || !ID_RE.test(reason)) return no('fail-reason')
      return tx((st, emit) => {
        // 경계 위반류 실패는 실패와 정지를 한 줄에(원자)
        return move(st, emit, id, 'failed', HALT_FAILS.includes(reason) ? { reason, halt: 'failed-' + reason + ':' + id } : { reason })
      })
    },
    // 철회 수입: delegation.verifyRevocations 결과(체크포인트 lastSeen = this.checkpoint() 로 검증된 것). 짧아지면 정지.
    importRevocations(rev) {
      return tx((st, emit) => {
        if (!rev || rev.ok !== true || !Array.isArray(rev.heads)) { emit('rev-blocked', { reason: String((rev && rev.reason) || 'rev-unverified').slice(0, 80) }); return no('rev-unverified') } // 검증 실패 = 정상 수입 전까지 발급·발사 차단
        if (rev.seq < st.revCk.seq || rev.heads[st.revCk.seq] !== st.revCk.head) { emit('halt', { reason: 'revocation-rollback' }); return no('rev-rollback') }
        const ds = [...rev.revokedDelegations].filter((d) => !st.revoked.delegations.has(d)).sort()
        const ks = [...rev.revokedKeys].filter((k) => !st.revoked.keys.has(k)).sort()
        if (rev.seq === st.revCk.seq && ds.length + ks.length === 0) { if (st.revBlocked) emit('revocations-imported', { seq: rev.seq, head: rev.head, delegations: [], keys: [], final: 'yes' }); return { ok: true, added: 0 } }
        const items = [...ds.map((d) => ['d', d]), ...ks.map((k) => ['k', k])]; const CH = 16
        for (let i = 0; i < items.length || i === 0; i += CH) {
          const part = items.slice(i, i + CH); const last = i + CH >= items.length
          emit('revocations-imported', { seq: last ? rev.seq : -1, head: last ? rev.head : '', delegations: part.filter((x) => x[0] === 'd').map((x) => x[1]), keys: part.filter((x) => x[0] === 'k').map((x) => x[1]), final: last ? 'yes' : 'no' })
          if (items.length === 0) break
        }
        for (const t of st.tasks.values()) if ((t.state === 'reserved' || t.state === 'issued') && (ds.includes(t.delegation_id) || ks.includes(t.sub_key_fpr))) emit('transition', { task_id: t.id, to: 'revoked' })
        return { ok: true, added: ds.length + ks.length }
      })
    },
    // 시간 만료 쓸기
    sweep() {
      return tx((st, emit) => {
        let n = 0
        for (const t of st.tasks.values()) {
          if (timedOut(st, t)) { emit('transition', { task_id: t.id, to: 'expired' }); n++ } else if (fireStale(st, t)) { emit('transition', { task_id: t.id, to: 'delivery-unconfirmed' }); n++ }
        }
        return { ok: true, expired: n }
      })
    },
    halt: (reason) => { if (typeof reason !== 'string' || reason.trim() === '') return no('halt-reason'); return tx((st, emit) => { emit('halt', { reason: reason.slice(0, 200) }); return { ok: true } }) },
    resume: (by) => tx((st, emit) => { if (fs.existsSync(P(dir).stop)) return no('stop-file-present'); emit('resume', { by: String(by).slice(0, 100) }); return { ok: true } }),
    // 읽기 전용 조회(잠금 아래 재생, 기록 없음)
    snapshot: () => tx((st) => ({ ok: true, st })),
    get releaseFailed() { return lastReleaseFailed },
    checkpoint: () => tx((st) => ({ ok: true, seq: st.revCk.seq, head: st.revCk.head })),
    // §2.5A-B3 상태 게시의 원천(서명·게시는 호출자). active = 세션 미해제 발사 작업, 사전순, 생략 없음(상한은 fire 가 강제).
    stateView: () => tx((st) => ({ ok: true, ledger_seq: st.seq, ledger_head: st.head, rev_seq: st.revCk.seq, rev_head: st.revCk.head, halted: !!(st.halted || st.revBlocked),
      active: unreleased(st).map((t) => [t.id, t.session_id, t.approval_sha, t.state].join(':')).sort() })),
    // D1(2026-12-17 대표 확정): 대상 공급원용 읽기 전용 조회 — 종류 하나의 대상별 상태·점유 여부
    subjectRows: (kind) => tx((st) => ({ ok: true, rows: [...st.tasks.values()].filter((t) => t.subject.split('\u0000')[0] === kind)
      .map((t) => ({ subject_id: t.subject.split('\u0000')[1], state: t.state, occupies: occupies(t), active: !TERMINAL.includes(t.state) })) })),
  }
}

module.exports = { PERIODIC_RE, clearStuckRecover, openLedger, load, replay, lineSha, LIMITS, NEXT, TERMINAL, GENESIS, procStart, defaultAlive, P }
