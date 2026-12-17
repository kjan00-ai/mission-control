'use strict'
// MAIA-A4 U27 관리기 측 발사 허가·상태 게시(사양 v0.7 §2.5A-B·C2·D) — 후보. 운영 관리기(maia-issuer 계정 상주 프로세스)에 넣을 순수 함수 묶음.
//   교환 폴더(U6a 예비 = 공유 폴더): requests/(채널 쓰기) · reports/(채널 쓰기) · permits/(관리기 쓰기) · state/(관리기 쓰기).
//   순서(§2.5A-C2): 원장 fired 줄 fsync → 상태 게시 → 허가 게시(임시 파일 fsync → 배타 link). 허가는 작업당 1개, 재발급·삭제 없음.
//   요청·보고는 무서명 주장 — 원장 값과 같을 때만 쓴다. 이 모듈은 Kp 를 직접 보관하지 않는다(호출자가 넘김; 운영은 maia-issuer DPAPI, U21).
const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const X = require('./delegation.cjs')
const PM = require('./permit.cjs')

const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/
const HEX32 = /^[0-9a-f]{32}$/
const HEX64 = /^[0-9a-f]{64}$/
const LIMITS = Object.freeze({ PERMIT_MS: 2 * 60 * 1000, DISPATCH_MS: 20 * 60 * 1000, STATE_MS: 2 * 60 * 1000, MAX_REQ_BYTES: 1024, MAX_REQUESTS: 20 })
const REQ_FIELDS = Object.freeze(['task_id', 'approval_sha', 'session_id', 'signal_id', 'req_nonce', 'at'])
const iso = (ms) => new Date(ms).toISOString()
// 교환 폴더 이름 고정(사양 §2.5A-H): MAIA 게이트의 보호 glob `**/maia-a4-exchange/**` 가 이 이름에 걸린다 — 다른 이름이면 AI 도구 쓰기 차단 밖이라 쓰지 않는다.
const EX_NAME = 'maia-a4-exchange'
const exDirOk = (ex) => typeof ex === 'string' && path.isAbsolute(ex) && path.basename(ex) === EX_NAME
const exPaths = (ex) => ({ requests: path.join(ex, 'requests'), reports: path.join(ex, 'reports'), permits: path.join(ex, 'permits'), state: path.join(ex, 'state'), stale: path.join(ex, 'permits', 'stale'), receipts: path.join(ex, 'receipts') })

// 부분 쓰기 반복(코드 L2): writeSync 는 일부만 쓰고 돌아올 수 있다
function writeAllStr(fd, raw) { const buf = Buffer.from(raw, 'utf8'); let off = 0; while (off < buf.length) { const n = fs.writeSync(fd, buf, off, buf.length - off); if (!(n > 0)) throw new Error('short-write'); off += n } }
function fsyncDir(d) { if (process.platform === 'win32') return; const fd = fs.openSync(d, 'r'); try { fs.fsyncSync(fd) } finally { fs.closeSync(fd) } }
// 원시 문자열을 임시 파일에 fsync 뒤 배타 link(이미 있으면 false). rename 은 덮어쓰므로 쓰지 않는다(U6a 실측).
function publishExclusive(file, raw) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  const tmp = path.join(path.dirname(file), '.tmp-' + process.pid + '-' + crypto.randomBytes(6).toString('hex'))
  const fd = fs.openSync(tmp, 'wx', 0o600); try { writeAllStr(fd, raw); fs.fsyncSync(fd) } finally { fs.closeSync(fd) }
  try { fs.linkSync(tmp, file); fsyncDir(path.dirname(file)); return true } catch (e) { if (e.code === 'EEXIST') return false; throw e } finally { try { fs.unlinkSync(tmp) } catch (e) { /* 정리 실패 = 임시 파일 잔존(채널은 읽지 않음) */ } }
}
function replaceAtomic(file, raw) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  const tmp = path.join(path.dirname(file), '.tmp-' + process.pid + '-' + crypto.randomBytes(6).toString('hex'))
  const fd = fs.openSync(tmp, 'wx', 0o600); try { writeAllStr(fd, raw); fs.fsyncSync(fd) } finally { fs.closeSync(fd) }
  fs.renameSync(tmp, file); fsyncDir(path.dirname(file))
}

// 관리기 1 프로세스 = 1 게시기. 시작 때 pub-epoch 줄(§2.5A-B3) — 재시작 뒤 ledger_seq 가 반드시 커진다.
// o: { ledger, ex, project, subPriv, now() }
function createIssuer(o) {
  if (!exDirOk(o.ex)) return { reason: 'ex-dir-name' }
  const now = o.now || Date.now; const P = exPaths(o.ex)
  const ep = o.ledger.pubEpoch(); if (!ep.ok) return { reason: 'pub-epoch-failed:' + ep.reason }
  let pubN = 0; let lastAt = -Infinity; let lastSeq = -1

  function publishState() {
    const t = now(); if (t < lastAt) return { ok: false, reason: 'clock-rollback' } // 시계 후퇴 = 게시 중단(§2.5A-B3)
    const v = o.ledger.stateView(); if (!v.ok) return { ok: false, reason: v.reason }
    pubN++
    const s = PM.signState({ project: o.project, ledger_seq: v.ledger_seq, pub_n: pubN, ledger_head: v.ledger_head, rev_seq: v.rev_seq, rev_head: v.rev_head, halted: v.halted ? 'yes' : 'no', active: v.active, at: iso(t), next_by: iso(t + LIMITS.STATE_MS) }, o.subPriv)
    try { replaceAtomic(path.join(P.state, o.project + '.json'), X.toJson(PM.S_FIELDS, s)) } catch (e) { return { ok: false, reason: 'state-unwritable' } }
    lastAt = t; lastSeq = v.ledger_seq; return { ok: true, ledger_seq: v.ledger_seq, pub_n: pubN }
  }
  // 게시되지 않은 원장 변경이 있는가(해제 기록 후 게시 실패 → 다음 주기 재시도, 코드 L2). 재시작 직후는 lastSeq=-1 이라 늘 참.
  function pending() { const v = o.ledger.stateView(); return !v.ok || v.ledger_seq > lastSeq }

  // 요청 1건: approval = 관리기가 서명해 둔 승인(raw 아님, 객체) — approved_at·expires_at·signal_id 의 출처.
  //   반환 { ok, permit_id } | { reason }(거부는 원장에 아무것도 쓰지 않거나 ledger 가 정한 기록만).
  function handleRequest(reqRaw, approval, delegationId) {
    const p = X.parseStrict(reqRaw, LIMITS.MAX_REQ_BYTES); if (!p.ok) return { reason: 'req-parse' }
    const q = p.value; const sh = X.checkShape(q, REQ_FIELDS, [], []); if (!sh.ok) return { reason: 'req-shape' }
    if (!ID_RE.test(q.task_id) || !HEX64.test(q.approval_sha) || !ID_RE.test(q.session_id) || !ID_RE.test(q.signal_id) || !HEX32.test(q.req_nonce)) return { reason: 'req-form' }
    if (!approval || approval.request_id !== q.task_id) return { reason: 'approval-unknown' }
    // 요청이 주장하는 세션·신호는 승인이 서명한 값과 같아야 한다(원장은 approval_sha 를 대조)
    if (approval.session_id !== q.session_id || approval.signal_id !== q.signal_id) return { reason: 'req-binding' }
    const permitFile = path.join(P.permits, q.task_id + '.json')
    if (fs.existsSync(permitFile)) return { reason: 'permit-exists' } // 작업당 1개
    const t = now()
    const notAfter = Math.min(t + LIMITS.PERMIT_MS, Date.parse(approval.approved_at) + LIMITS.DISPATCH_MS, Date.parse(approval.expires_at))
    if (!(notAfter > t)) return { reason: 'dispatch-window-expired' }
    const permitId = 'PERMIT-' + q.task_id.slice(-40) + '-' + crypto.randomBytes(4).toString('hex')
    // 설계 v0.2 §2.1·§2.2: 발사 기준 상태(위임 폴더 clean·HEAD = 브랜치 끝)를 허가 전에 확인해 발사 줄에 결합. 실패 = 일시적 보류(원장 기록 없음).
    let baseline = null
    if (typeof o.baseline === 'function') { let b; try { b = o.baseline(q.task_id, approval) } catch (e) { b = { reason: 'error' } } if (!b || !b.head) return { reason: 'baseline-' + String((b && b.reason) || 'unknown').slice(0, 40) }; baseline = b.head }
    const f = o.ledger.fire(q.task_id, q.signal_id, { approval_sha: q.approval_sha, session_id: q.session_id, req_nonce: q.req_nonce, permit_id: permitId, not_after: iso(notAfter), ...(baseline ? { baseline_head: baseline } : {}) })
    if (!f.ok) return { reason: f.reason }
    const ps = publishState(); if (!ps.ok) return { reason: 'state-' + ps.reason, fired: true } // 줄은 이미 있음 — 허가는 내지 않는다(미주입 → 시간 초과)
    const v = o.ledger.checkpoint()
    const permit = PM.signPermit({ permit_id: permitId, task_id: q.task_id, delegation_id: delegationId, approval_sha: q.approval_sha, session_id: q.session_id, signal_id: q.signal_id, req_nonce: q.req_nonce,
      fired_seq: f.last_seq, fired_line_sha: f.last_sha, rev_seq: v.seq, rev_head: v.head, issued_at: iso(t), not_after: iso(notAfter) }, o.subPriv)
    try { if (!publishExclusive(permitFile, X.toJson(PM.P_FIELDS, permit))) return { reason: 'permit-exists', fired: true } } catch (e) { return { reason: 'permit-unwritable', fired: true } }
    return { ok: true, permit_id: permitId, fired_seq: f.last_seq }
  }

  // §2.5A-G(d)①: fired 줄은 있는데 허가 파일이 없음 = rename(link) 전 종료 = 미게시. 남은 임시 파일은 stale/ 로(삭제 없음).
  //   U9 최종 PASS 전에는 호출하지 않는다(AI 계정이 permits/ 를 지울 수 있는 동안 부재는 증명이 아니다) — 호출자 플래그로 강제.
  function permitUnpublished(taskId, aclVerified) {
    if (aclVerified !== true) return { reason: 'acl-unverified' }
    return fs.existsSync(path.join(P.permits, taskId + '.json')) ? { published: true } : { published: false }
  }

  return { publishState, pending, handleRequest, permitUnpublished, paths: P }
}

module.exports = { createIssuer, exPaths, EX_NAME, exDirOk, publishExclusive, replaceAtomic, REQ_FIELDS, LIMITS }
