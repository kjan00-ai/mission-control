'use strict'
// MAIA-A4 후보 목록 게시기 [MAIA-A4-CANDPOST-1] — 사양 §3.2·§3.5-4, v0.6 엔진 L2 수용분 3c777f2b(게시 응답 유실 → 조회 후 재게시 판정)·04515573(외부 발신 승인 14일·시간당 ≤6 실행 시 강제).
// 원격 호출은 주입된 transport 로만 한다(list() → [{comment_id, body, created_at}] 작성자 거른 목록, post(body) → {comment_id} | throw). 실제 gh 연결은 U13 전용 토큰(대표 승인) 뒤.
// 규칙:
//   - 승인 없으면 0건: 대표 발신 승인 기록(maia.send-approval.v1, 범위 MAIA-CAND, 대상 고정, 유효 ≤14일)이 지금 유효해야 한다.
//   - 시간당 ≤6(승인 기록의 max_per_hour 와 6 중 작은 값). 실제 전송(재시도 포함)마다 직전 1시간 시도 기록으로 센다.
//   - 목록당 게시 1회: 게시 원장(list_sha 당 파일 1개)을 게시 잠금 아래에서만 읽고 쓴다. 시도 횟수를 '전송 전'에 올리고, 재시도 전에는 원격에서 같은 머리 줄을 찾는다(있으면 published 로 확정, 재게시 없음).
//   - 재시도는 1회까지, 목록이 만료되면 게시하지 않는다(만료 목록은 재발행 대상).
const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const CD = require('./candidates.cjs')
const LF = require('./lockfile.cjs')

const APPROVAL_SCHEMA = 'maia.send-approval.v1'
// 대상은 코드 상수(승인 기록·호출자가 바꿀 수 없음) — 코드 L2: 승인과 호출 대상을 둘 다 다른 저장소로 주면 통과하던 것.
const TARGET = Object.freeze({ repo: 'kjan00-ai/maia-wake', pr: 1 })
const LIMITS = Object.freeze({ MAX_APPROVAL_MS: 14 * 24 * 3600e3, MAX_PER_HOUR: 6, HOUR_MS: 3600e3, MAX_ATTEMPTS: 2 })
const iso = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z')

// 승인 기록 확인. a = 파싱된 JSON, target = { repo, pr }
function checkApproval(a, target, now) {
  if (!a || typeof a !== 'object' || Array.isArray(a)) return 'approval-missing'
  if (a.schema !== APPROVAL_SCHEMA) return 'approval-schema'
  if (a.scope !== 'MAIA-CAND') return 'approval-scope'
  if (!target || target.repo !== TARGET.repo || target.pr !== TARGET.pr) return 'target-not-fixed'
  if (!a.target || a.target.repo !== TARGET.repo || a.target.pr !== TARGET.pr) return 'approval-target'
  const at = Date.parse(a.approved_at); const ex = Date.parse(a.expires_at)
  if (!Number.isFinite(at) || !Number.isFinite(ex) || typeof a.approved_at !== 'string' || typeof a.expires_at !== 'string') return 'approval-time'
  if (!(ex > at) || ex - at > LIMITS.MAX_APPROVAL_MS) return 'approval-window' // 14일 초과 승인은 무효(갱신은 대표님)
  if (now < at) return 'approval-not-yet'
  if (now > ex) return 'approval-expired'
  if (!Number.isSafeInteger(a.max_per_hour) || a.max_per_hour < 1) return 'approval-rate'
  return null
}
function readApproval(file) { try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch (e) { return null } }

// 게시 원장: <dir>/<list_sha>.json = { status: sending|failed|published, attempts, first_at, comment_id?, published_at? }
const recFile = (dir, ls) => path.join(dir, ls + '.json')
function readRec(dir, ls) { try { return JSON.parse(fs.readFileSync(recFile(dir, ls), 'utf8')) } catch (e) { return null } }
function writeRec(dir, ls, rec) {
  const f = recFile(dir, ls); const tmp = `${f}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`
  const fd = fs.openSync(tmp, 'wx', 0o600); try { fs.writeSync(fd, JSON.stringify(rec)); fs.fsyncSync(fd) } finally { fs.closeSync(fd) }
  fs.renameSync(tmp, f)
}
// 직전 1시간의 실제 전송 시도 수(목록별이 아니라 시도별: 코드 L2 r2 — 실패 목록의 재시도가 집계에서 빠져 7번째 전송이 나가던 것).
// 각 기록의 tries(시도 시각 목록)를 모두 센다. 읽을 수 없는 기록은 상한만큼 센다(상한 쪽 실패).
function postedLastHour(dir, now) {
  let n = 0; let ns = []; try { ns = fs.readdirSync(dir) } catch (e) { return 0 }
  for (const x of ns.filter((v) => /^[0-9a-f]{64}\.json$/.test(v))) {
    const r = readRec(dir, x.slice(0, -5)); if (!r || !Array.isArray(r.tries)) { n += LIMITS.MAX_PER_HOUR; continue }
    for (const t of r.tries) { const ms = Date.parse(t); if (!Number.isFinite(ms) || now - ms < LIMITS.HOUR_MS) n++ }
  }
  return n
}

// o = { list, list_sha, dir(게시 원장), approvalFile, target, transport, now }
// 전체를 게시 잠금 아래에서 한다(코드 L2: 두 실행이 같은 목록을 동시에 '재시도'로 보고 둘 다 게시하던 것).
function postList(o) {
  const now = o.now
  const apr = readApproval(o.approvalFile) // 한 번만 읽는다(검사·상한이 같은 내용을 쓰게)
  const why = checkApproval(apr, o.target, now); if (why) return { status: 'blocked', reason: why }
  if (CD.listSha(o.list) !== o.list_sha) return { status: 'rejected', reason: 'list-sha' }
  if (now > Date.parse(o.list.expires_at)) return { status: 'blocked', reason: 'list-expired' }
  const r = CD.render(o.list, o.list_sha); if (!r.text) return { status: 'rejected', reason: r.reason }
  fs.mkdirSync(o.dir, { recursive: true, mode: 0o700 })
  const release = LF.acquire(path.join(o.dir, 'post.lock')); if (!release) return { status: 'pending', reason: 'busy' }
  try { return postLocked(o, apr, r.text, now) } finally { release() }
}
function postLocked(o, apr, text, now) {
  const head = text.split('\n')[0]
  const prev = readRec(o.dir, o.list_sha)
  if (fs.existsSync(recFile(o.dir, o.list_sha)) && !prev) return { status: 'blocked', reason: 'rec-unreadable' } // 손상 기록 = 게시 여부 불명 → 사람
  if (prev && prev.status === 'published') return { status: 'duplicate', reason: 'published' }
  if (prev && prev.attempts >= LIMITS.MAX_ATTEMPTS) return { status: 'blocked', reason: 'retry-exhausted' }
  const rec = prev ? { ...prev, tries: Array.isArray(prev.tries) ? prev.tries : [] } : { status: 'new', attempts: 0, first_at: iso(now), tries: [] }
  if (rec.attempts > 0) { // 앞선 시도의 결과를 모른다 → 원격에서 같은 머리 줄을 먼저 찾는다
    let listed; try { listed = o.transport.list() } catch (e) { return { status: 'pending', reason: 'list-failed' } }
    const hit = (Array.isArray(listed) ? listed : []).find((c) => typeof c.body === 'string' && c.body.split('\n')[0] === head)
    if (hit) { writeRec(o.dir, o.list_sha, { ...rec, status: 'published', comment_id: hit.comment_id || null, published_at: hit.created_at || iso(now), reconciled: true }); return { status: 'duplicate', reason: 'already-on-remote' } }
  }
  // 상한은 실제 전송마다(재시도 포함, 자기 목록의 앞선 시도도 포함) 본다.
  const cap = Math.min(LIMITS.MAX_PER_HOUR, apr.max_per_hour)
  if (postedLastHour(o.dir, now) >= cap) return { status: 'pending', reason: 'rate-limited' }
  const attempts = rec.attempts + 1; rec.tries = rec.tries.concat([new Date(now).toISOString()]) // 밀리초 보존(코드 L2 r3: 초 절삭이면 1시간 경계에서 7번째 전송)
  writeRec(o.dir, o.list_sha, { ...rec, attempts, status: 'sending', last_try_at: iso(now) }) // 전송 전에 기록: 도중 종료돼도 다음은 원격 대조부터
  try {
    const p = o.transport.post(text)
    writeRec(o.dir, o.list_sha, { ...rec, attempts, status: 'published', comment_id: p && p.comment_id || null, published_at: iso(now), last_try_at: iso(now) })
    return { status: 'published', text }
  } catch (e) {
    writeRec(o.dir, o.list_sha, { ...rec, attempts, status: 'failed', last_try_at: iso(now), last_error: String(e && e.code || 'error').slice(0, 30) })
    return { status: 'pending', reason: 'post-failed' }
  }
}

module.exports = { TARGET, APPROVAL_SCHEMA, LIMITS, checkApproval, postList, postedLastHour }
