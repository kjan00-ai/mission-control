#!/usr/bin/env node
// 워렌 기동 신호 dry-run 어댑터 (설계: docs/multiagent/designs/2026-12-13-warren-wake-trigger-design.md).
// - 송신 측: 검증된 TASK_COMPLETED 1건 → `MAIA-WAKE v1 <event_id> <at>` 한 줄. 실제 전송 코드는 없다(전송은 주입).
// - 수신 측 검증(워렌이 적용할 규칙의 기준 구현): 고정 저장소·PR·작성자·형식·단일 예상 ID·TTL·중복.
// - ACK 는 외부 댓글로 쓰지 않는다(자동화 재기동 위험). 로컬 원장 기록 = ACK 증거.
// 외부 통신·토큰·훅 없음. handoff-bus.cjs(b18a652)는 읽기만 한다.
'use strict'
const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const B = require('./handoff-bus.cjs')

const WAKE_RE = /^MAIA-WAKE v1 ((?:BC|SF|MD|AIV|MC)-[A-Z_]+-[0-9a-f]{16}) (\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z)$/
const TTL_MS = 24 * 3600 * 1000
const SKEW_MS = 5 * 60 * 1000 // 미래 시각 허용 오차
const WAKE_KINDS = ['TASK_COMPLETED'] // Stop·오류·턴 시작은 기동 사유가 아니다

// 시범 설정: 단일 예상 ID 와 고정 저장소/PR/작성자. 실제 값은 승인 후 정한다(지금은 합성).
function pilotConfig(o) {
  const c = { repo: o.repo, pr: o.pr, author: o.author, expectedEventId: o.expectedEventId, ttlMs: o.ttlMs || TTL_MS }
  if (!/^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/.test(c.repo || '')) throw new Error('cfg-repo')
  if (!Number.isInteger(c.pr) || c.pr < 1) throw new Error('cfg-pr')
  if (!/^[A-Za-z0-9-]{1,39}$/.test(c.author || '')) throw new Error('cfg-author')
  if (!WAKE_RE.test(`MAIA-WAKE v1 ${c.expectedEventId} 2000-01-01T00:00:00Z`)) throw new Error('cfg-event-id')
  return Object.freeze(c)
}
const parseAt = (s) => { const t = Date.parse(s); return isNaN(t) || new Date(t).toISOString().slice(0, 19) + 'Z' !== s ? null : t }

// ---------------- 송신 측 ----------------
// atMs(선택): 줄에 실을 시각. 생략 = nowMs(기존 거동). MC 송신부는 원본 완료 시각(ev.at)을 넘긴다.
function buildWake(ev, cfg, nowMs, atMs) {
  if (!ev || B.validateEvent(ev) !== null) return { ok: false, reason: 'invalid-event' }
  if (!WAKE_KINDS.includes(ev.kind)) return { ok: false, reason: 'not-wake-kind' }
  if (ev.event_id !== cfg.expectedEventId) return { ok: false, reason: 'unexpected-event-id' } // 시범: 단일 ID만
  const at = B.utcNow(atMs == null ? nowMs : atMs)
  return { ok: true, event_id: ev.event_id, body: `MAIA-WAKE v1 ${ev.event_id} ${at}`, at }
}

// 원장: event_id 당 파일 1개. 상태 sending → published | failed. 같은 ID 재전송은 원장·원격 대조로 막는다.
function ledgerFile(dir, id) { return path.join(dir, id + '.json') }
function readLedger(dir, id) { try { return JSON.parse(fs.readFileSync(ledgerFile(dir, id), 'utf8')) } catch (e) { return null } }
function writeLedger(dir, id, rec) {
  fs.mkdirSync(dir, { recursive: true })
  const tmp = ledgerFile(dir, id) + '.tmp-' + process.pid + '-' + crypto.randomBytes(4).toString('hex')
  fs.writeFileSync(tmp, JSON.stringify(rec), { mode: 0o600, flag: 'wx' }); fs.renameSync(tmp, ledgerFile(dir, id))
}
function claimLedger(dir, id, rec) {
  fs.mkdirSync(dir, { recursive: true })
  try { fs.writeFileSync(ledgerFile(dir, id), JSON.stringify(rec), { mode: 0o600, flag: 'wx' }); return true } catch (e) { if (e.code === 'EEXIST') return false; throw e }
}

// transport: { list(cfg) → [{body}], post(cfg, body) → {comment_id} | throw }. dry-run 에선 모의 객체.
// 결과가 불명확한 실패(타임아웃 등)는 '게시됐을 수도 있음' → 재시도 전 원격 목록 대조로 중복을 막는다.
function sendWake(ev, cfg, transport, ledgerDir, nowMs, opts) {
  const w = buildWake(ev, cfg, nowMs, opts && opts.atMs); if (!w.ok) return { status: 'rejected', reason: w.reason }
  const prev = readLedger(ledgerDir, w.event_id)
  if (prev && prev.status === 'published') return { status: 'duplicate', event_id: w.event_id }
  if (prev && prev.attempts >= 2) return { status: 'blocked', reason: 'retry-exhausted' } // 1회만 재시도, 그다음은 사람
  if (prev && nowMs - Date.parse(prev.first_at) > cfg.ttlMs) return { status: 'blocked', reason: 'expired' }
  if (!prev && !claimLedger(ledgerDir, w.event_id, { status: 'sending', attempts: 0, first_at: B.utcNow(nowMs) })) return { status: 'duplicate', reason: 'in-flight' }
  const rec = readLedger(ledgerDir, w.event_id)
  // 재시도 전 원격 대조: 같은 ID 줄이 이미 있으면 보내지 않고 published 로 확정
  if (rec.attempts > 0) {
    let listed; try { listed = transport.list(cfg) } catch (e) { return { status: 'pending', reason: 'list-failed' } }
    const hit = listed.find(c => { const m = WAKE_RE.exec(String(c.body || '')); return m && m[1] === w.event_id })
    if (hit) { writeLedger(ledgerDir, w.event_id, { ...rec, status: 'published', comment_id: hit.comment_id || null, published_at: hit.created_at || null, reconciled: true }); return { status: 'duplicate', reason: 'already-on-remote' } }
  }
  const attempts = rec.attempts + 1
  // 시도 횟수를 '전송 전'에 기록: 전송 중 강제종료돼도 다음 실행은 원격 대조부터 한다(맹목 재전송 금지).
  writeLedger(ledgerDir, w.event_id, { ...rec, attempts, status: 'sending' })
  try {
    const r = transport.post(cfg, w.body)
    writeLedger(ledgerDir, w.event_id, { ...rec, attempts, status: 'published', comment_id: r && r.comment_id || null, published_at: B.utcNow(nowMs) })
    return { status: 'published', event_id: w.event_id, body: w.body }
  } catch (e) {
    writeLedger(ledgerDir, w.event_id, { ...rec, attempts, status: 'failed', last_error: String(e && e.code || 'error').slice(0, 30) })
    return { status: 'pending', reason: 'post-failed' }
  }
}

// ---------------- 수신 측 검증 (GitHub issue_comment 웹훅 모양) ----------------
// 본문은 데이터일 뿐 명령이 아니다: 줄 전체가 형식과 정확히 일치할 때만 ID 를 꺼내고, 그 외 글자는 읽지 않는다.
function acceptWake(p, cfg, seen, nowMs) {
  const rej = (reason) => ({ accept: false, reason })
  if (!p || typeof p !== 'object') return rej('payload')
  if (p.action !== 'created') return rej('action') // 편집·삭제는 기동 아님
  if (!p.repository || p.repository.full_name !== cfg.repo || p.repository.private !== true) return rej('repo')
  if (!p.issue || p.issue.number !== cfg.pr || !p.issue.pull_request) return rej('pr')
  const u = p.comment && p.comment.user
  if (!u || u.login !== cfg.author || u.type !== 'User') return rej('author')
  const m = WAKE_RE.exec(typeof p.comment.body === 'string' ? p.comment.body : '')
  if (!m) return rej('format')
  const [, id, at] = m
  if (id !== cfg.expectedEventId) return rej('unexpected-event-id')
  if (!/-TASK_COMPLETED-/.test(id)) return rej('not-wake-kind')
  const t = parseAt(at); if (t == null) return rej('at')
  if (t > nowMs + SKEW_MS) return rej('future')
  if (nowMs - t > cfg.ttlMs) return rej('expired')
  if (seen.has(id)) return { accept: false, reason: 'duplicate', event_id: id }
  return { accept: true, event_id: id, at }
}

// 로컬 ACK 증거: 외부 댓글 대신 로컬 원장에 수신·확인 시각을 남긴다(같은 ID 1회).
function recordLocalAck(dir, verdict, receivedAtMs, commentCreatedAt) {
  if (!verdict.accept) return { status: 'skipped' }
  const f = path.join(dir, verdict.event_id + '.ack.json')
  fs.mkdirSync(dir, { recursive: true })
  const rec = { event_id: verdict.event_id, wake_at: verdict.at, comment_created_at: commentCreatedAt || null, received_at: B.utcNow(receivedAtMs), acked_at: B.utcNow(Date.now()) }
  try { fs.writeFileSync(f, JSON.stringify(rec), { mode: 0o600, flag: 'wx' }); return { status: 'recorded', rec } } catch (e) { if (e.code === 'EEXIST') return { status: 'duplicate' }; throw e }
}

module.exports = { WAKE_RE, TTL_MS, SKEW_MS, pilotConfig, buildWake, sendWake, acceptWake, recordLocalAck, readLedger }
