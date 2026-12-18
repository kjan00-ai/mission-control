'use strict'
// MAIA-A4 WSL→Windows 인계 [MAIA-A4-INBOX-1] — 사양 §3.1(C2)·U12 로컬 예비.
// 송신(WSL 완료 감지 쪽): 청구를 자기 outbox 에 내구 기록 → 수신함에 게시(임시 파일 fsync → link 배타 게시; rename 은 덮어쓰므로 쓰지 않음, U6a 실측).
//   이미 같은 ID 가 있으면 바이트 동일 = 그대로(멱등), 다르면 conflict 로 보류. ack 가 오면 해소, 72h 넘으면 expired.
// 수신(관리기): <id>.json 만 읽는다. 크기·형식·해시·파일명 검증 → 원장에 접수 기록 → 그 **다음** <id>.ack(배타 게시).
//   검증 실패 = rejected/ 로 옮기고 사유 기록, 1시간 넘은 임시 파일 = stale/ 로 옮김(삭제 없음). 같은 ID 다른 해시 = 원장 충돌 → ack 없이 보류.
// 분리 배치(Windows 이전 설계 v0.3 §3.2): o.ackDir 를 주면 수신(관리기)은 청구 폴더를 읽기만 한다 — ack 는 ackDir/<id>.ack, 거부 기록은 ackDir/rejected/<id>.json.reason(원본은 옮기지 않음),
//   임시 파일 정리는 송신 쪽 몫. 송신은 ackDir 에서 ack·거부 기록을 읽는다. ackDir 없으면 기존(같은 폴더) 동작.
// 보장 범위: 수신함은 AI 계정도 쓸 수 있다(공유 폴더). 위조 ack 는 송신 쪽 청구를 해소된 것처럼 만들 뿐(가용성) — 원장 접수는 관리기만 기록한다.
const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const IS = require('./issuer.cjs')

const SCHEMA = 'maia.handoff.v1'
const FIELDS = Object.freeze(['schema', 'handoff_id', 'task_id', 'commit', 'session_id', 'completed_at', 'body_sha256'])
const SR = require('./saferead.cjs')
const LIMITS = Object.freeze({ MAX_BYTES: 4096, STALE_TMP_MS: 60 * 60 * 1000, CLAIM_KEEP_MS: 72 * 60 * 60 * 1000 })
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/ // 내용 필드(task_id·session_id)
// 파일 이름이 되는 handoff_id(코드 L2): 대문자만(대소문자 비구분 NTFS 충돌 방지), 끝 점 금지(Windows 가 벗김), 장치 예약어 금지
const HID_RE = /^[A-Z0-9](?:[A-Z0-9._-]{0,94}[A-Z0-9])?$/
const RESERVED = /^(?:CON|PRN|AUX|NUL|COM[0-9]|LPT[0-9])(?:\.|$)/
const hidOk = (x) => typeof x === 'string' && HID_RE.test(x) && !RESERVED.test(x)
const HEX64 = /^[0-9a-f]{64}$/
const COMMIT_RE = /^[0-9a-f]{40}$/
const TS_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z$/
const sha = (x) => crypto.createHash('sha256').update(x).digest('hex')
const canon = (c) => JSON.stringify(Object.fromEntries(FIELDS.map((k) => [k, c[k]])))
const isObj = (x) => !!x && typeof x === 'object' && !Array.isArray(x)

// 정규 청구 바이트: FIELDS 순서 + sha256(FIELDS 정규형). 같은 청구 = 같은 바이트(멱등 비교의 기준).
function encodeClaim(c) {
  const v = checkFields(c); if (v) return { reason: v }
  const body = canon(c); return { raw: JSON.stringify({ ...JSON.parse(body), sha256: sha(body) }) }
}
function checkFields(c) {
  if (!isObj(c)) return 'claim-shape'
  if (!FIELDS.every((k) => typeof c[k] === 'string')) return 'claim-type' // 배열·숫자 등은 정규식 강제 변환으로 통과할 수 있다(코드 L2)
  if (c.schema !== SCHEMA) return 'claim-schema'
  if (!hidOk(c.handoff_id) || !ID_RE.test(c.task_id) || !ID_RE.test(c.session_id)) return 'claim-id'
  if (!COMMIT_RE.test(c.commit || '')) return 'claim-commit'
  if (!TS_RE.test(c.completed_at || '') || !Number.isFinite(Date.parse(c.completed_at))) return 'claim-time'
  if (!HEX64.test(c.body_sha256 || '')) return 'claim-body-sha'
  return null
}
// 수신 쪽 엄격 해석: 키 집합 정확히 FIELDS+sha256, 필드 검증, 해시 일치, 바이트가 정규형과 같음(다른 직렬화 = 거부)
function decodeClaim(raw, nameId) {
  if (Buffer.byteLength(raw, 'utf8') > LIMITS.MAX_BYTES) return { reason: 'too-large' }
  let j; try { j = JSON.parse(raw) } catch (e) { return { reason: 'parse' } }
  if (!isObj(j)) return { reason: 'claim-shape' }
  const keys = Object.keys(j); if (keys.length !== FIELDS.length + 1 || !FIELDS.every((k) => keys.includes(k)) || !keys.includes('sha256')) return { reason: 'claim-keys' }
  if (typeof j.sha256 !== 'string') return { reason: 'claim-type' }
  const v = checkFields(j); if (v) return { reason: v }
  if (j.handoff_id !== nameId) return { reason: 'name-mismatch' }
  if (j.sha256 !== sha(canon(j))) return { reason: 'sha-mismatch' }
  if (encodeClaim(j).raw !== raw) return { reason: 'not-canonical' }
  return { claim: j }
}

const inboxPaths = (inbox) => ({ root: inbox, rejected: path.join(inbox, 'rejected'), stale: path.join(inbox, 'stale'), done: path.join(inbox, 'done') })
const conflictFile = (IN, id) => path.join(IN.root, id + '.conflict')
// ack·거부 기록 위치: 분리 배치면 ackDir, 아니면 수신함(기존)
const ackPaths = (IN, ackDir) => (ackDir ? { split: true, root: ackDir, rejected: path.join(ackDir, 'rejected') } : { split: false, root: IN.root, rejected: IN.rejected })
// 이 바이트가 거부된 적 있는가: rejected/<id>.json*.reason 의 raw_sha(수신이 실제로 검사한 바이트의 해시)와 비교 — 접미사 사본 포함(코드 L2)
function rejectedSame(rejDir, id, raw) {
  let ns = []; try { ns = fs.readdirSync(rejDir) } catch (e) { return false }
  const s = sha(raw)
  return ns.some((n) => n.startsWith(id + '.json') && n.endsWith('.reason') && (() => { try { return JSON.parse(fs.readFileSync(path.join(rejDir, n), 'utf8')).raw_sha === s } catch (e) { return false } })())
}
const outboxPaths = (outbox) => ({ root: outbox, acked: path.join(outbox, 'acked'), expired: path.join(outbox, 'expired') })
function readMaybe(f) { try { return { raw: fs.readFileSync(f, 'utf8') } } catch (e) { return e.code === 'ENOENT' ? { missing: true } : { err: e.code || 'io' } } }
// 옮기기(삭제 없음): 대상이 있으면 -1, -2 … 를 붙인다. 디렉터리 fsync 는 best-effort.
function moveKeep(src, dir, base) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  for (let i = 0; i < 1000; i++) {
    const dst = path.join(dir, i === 0 ? base : base + '-' + i)
    try { fs.linkSync(src, dst); fs.unlinkSync(src); return dst } catch (e) { if (e.code !== 'EEXIST') throw e }
  }
  throw new Error('move-exhausted')
}
const ackRaw = (c, at) => JSON.stringify({ handoff_id: c.handoff_id, sha256: c.sha256, at })
function ackOk(raw, id, s) { try { const j = JSON.parse(raw); return isObj(j) && j.handoff_id === id && j.sha256 === s } catch (e) { return false } }

// ---------------- 송신(WSL) ----------------
function createSender(o) {
  const now = o.now || Date.now; const IN = inboxPaths(o.inbox); const OUT = outboxPaths(o.outbox); const AK = ackPaths(IN, o.ackDir)
  // 청구 1건을 outbox 에 내구 기록(배타). 같은 바이트 = 이미 있음, 다르면 outbox-conflict.
  function claim(c) {
    const e = encodeClaim(c); if (e.reason) return { ok: false, reason: e.reason }
    const f = path.join(OUT.root, c.handoff_id + '.json')
    for (const d of [OUT.acked, OUT.expired]) if (fs.existsSync(path.join(d, c.handoff_id + '.json'))) return { ok: false, reason: 'already-closed' }
    if (IS.publishExclusive(f, e.raw)) return { ok: true, raw: e.raw }
    const cur = readMaybe(f); if (cur.raw === e.raw) return { ok: true, already: true, raw: e.raw }
    return { ok: false, reason: cur.raw !== undefined ? 'outbox-conflict' : 'outbox-unreadable' }
  }
  // 미해소 청구마다: ack 확인 → 만료 → (재)게시. 반환 = 청구별 결과
  function tick() {
    let names = []; try { names = fs.readdirSync(OUT.root).filter((n) => n.endsWith('.json')) } catch (e) { return [{ status: 'outbox-unreadable' }] }
    return names.map((n) => {
      const id = n.slice(0, -5); const src = path.join(OUT.root, n)
      const mine = readMaybe(src); if (mine.raw === undefined) return { id, status: 'outbox-unreadable' }
      const d = decodeClaim(mine.raw, id); if (d.reason) return { id, status: 'outbox-invalid', reason: d.reason }
      const ackF = path.join(AK.root, id + '.ack'); const ack = readMaybe(ackF)
      if (ack.raw !== undefined && ackOk(ack.raw, id, d.claim.sha256)) {
        moveKeep(src, OUT.acked, n)
        // 수신함 정리(삭제 없음): 해소된 청구·ack 를 done/ 으로 — 수신이 매 주기 과거 청구를 다시 읽지 않게(코드 L2)
        try { const cur = readMaybe(path.join(IN.root, n)); if (cur.raw === mine.raw) moveKeep(path.join(IN.root, n), IN.done, n); if (!AK.split) moveKeep(ackF, IN.done, id + '.ack') } catch (e) { /* 정리 실패 = 다음 수신 주기가 already-acked 로 무해 처리 */ }
        return { id, status: 'acked' }
      }
      if (now() - Date.parse(d.claim.completed_at) > LIMITS.CLAIM_KEEP_MS) { moveKeep(src, OUT.expired, n); return { id, status: 'expired' } } // 청구 보존 72h(완료 시각 기준) — 해소 안 된 모든 청구에 먼저 적용(코드 L2)
      if (ack.raw !== undefined) return { id, status: 'ack-mismatch' } // 다른 내용의 ack = 보류(보고)
      if (ack.err) return { id, status: 'ack-unreadable' }
      if (rejectedSame(AK.rejected, id, mine.raw)) return { id, status: 'rejected' } // 같은 바이트는 다시 내도 다시 거부된다
      const tgt = path.join(IN.root, n)
      try { if (IS.publishExclusive(tgt, mine.raw)) return { id, status: 'published' } } catch (e) { return { id, status: 'publish-failed', reason: e.code || 'io' } }
      const cur = readMaybe(tgt)
      if (cur.raw === mine.raw) return { id, status: 'pending' } // 이미 게시됨(멱등) — ack 대기
      if (cur.raw !== undefined) { // 같은 ID 다른 내용 = 양쪽 보류·보고. 수신에 알리는 표지(배타 게시, 내용 = 내 해시). 수신이 먼저 접수했으면 ack-mismatch 로 드러난다.
        try { IS.publishExclusive(conflictFile(IN, id), JSON.stringify({ handoff_id: id, sender_sha256: d.claim.sha256 })) } catch (e) { /* 표지 실패 = 송신만 보류 */ }
        return { id, status: 'conflict' }
      }
      return { id, status: 'publish-race' } // 사이에 수신 쪽이 옮김 → 다음 주기
    })
  }
  return { claim, tick, paths: { IN, OUT } }
}

// ---------------- 수신(관리기) ----------------
// ledger.receiveHandoff(id, sha) 로 접수 기록 → ack. 반환 = 파일별 결과
function receiveTick(o) {
  const now = o.now || Date.now; const IN = inboxPaths(o.inbox); const AK = ackPaths(IN, o.ackDir); const out = []
  let names = []; try { names = fs.readdirSync(IN.root, { withFileTypes: true }) } catch (e) { return e.code === 'ENOENT' ? [] : [{ status: 'inbox-unreadable' }] } // 아직 없음 = 청구 없음
  for (const de of names) {
    const n = de.name; const f = path.join(IN.root, n)
    if (de.isFile() && n.startsWith('.tmp-')) {
      if (AK.split) continue // 분리 배치: 수신은 청구 폴더를 바꾸지 않는다(송신 쪽 정리) // 게시 도중 남은 임시 파일: 1시간 넘으면 stale/
      try { const st = fs.statSync(f); if (now() - st.mtimeMs > LIMITS.STALE_TMP_MS) { moveKeep(f, IN.stale, n); out.push({ name: n, status: 'stale' }) } } catch (e) { out.push({ name: n, status: 'stale-move-failed' }) }
      continue
    }
    if (!n.endsWith('.json')) continue
    const id = n.slice(0, -5)
    if (!de.isFile()) { out.push({ id, status: 'not-file' }); continue }
    // 분리 모드(Windows 배치, AI 영역): 심링크 거부·크기 상한 읽기(v0.3 코드 L2 r1). 옛 WSL 모드는 기존 동작(큰 청구는 rejected/ 로 옮김).
    const r = AK.split ? SR.readBounded(f, LIMITS.MAX_BYTES, o.openNoFollow) : readMaybe(f)
    if (r.raw === undefined) { out.push({ id, status: r.err === 'too-large' ? 'too-large' : 'unreadable' }); continue }
    const d = hidOk(id) ? decodeClaim(r.raw, id) : { reason: 'name-invalid' }
    if (d.reason) {
      if (AK.split) { // 원본은 두고 거부 기록만(같은 바이트면 다시 기록하지 않음). 기록에는 사유 코드·해시만 — 내용 반사 금지(v0.3 L2)
        if (rejectedSame(AK.rejected, id, r.raw)) { out.push({ id, status: 'rejected-known' }); continue }
        try { fs.mkdirSync(AK.rejected, { recursive: true, mode: 0o700 }); const base = path.join(AK.rejected, (hidOk(id) ? id : 'INVALID-' + sha(n).slice(0, 16)) + '.json')
          let ok = false; for (let i = 0; i < 1000 && !ok; i++) ok = IS.publishExclusive((i ? base + '-' + i : base) + '.reason', JSON.stringify({ reason: d.reason, raw_sha: sha(r.raw), at: new Date(now()).toISOString() }))
          if (!ok) throw new Error('reason-exhausted') } catch (e) { out.push({ id, status: 'reject-record-failed' }); continue }
        out.push({ id, status: 'rejected', reason: d.reason }); continue
      }
      try { const dst = moveKeep(f, IN.rejected, n); fs.writeFileSync(dst + '.reason', JSON.stringify({ reason: d.reason, raw_sha: sha(r.raw), at: new Date(now()).toISOString() })) } catch (e) { out.push({ id, status: 'reject-move-failed' }); continue }
      out.push({ id, status: 'rejected', reason: d.reason }); continue
    }
    if (fs.existsSync(conflictFile(IN, id))) { out.push({ id, status: 'conflict-marked' }); continue } // 송신이 다른 내용을 들고 있다고 알림 = 접수 보류(대표 확인)
    if (o.accept) { // 접수 전 확인(설계 v0.3 §4-3: 번들 수입·미러 전진이 끝난 청구만 접수). 실패 = ack 없음 → 송신 pending 유지, 다음 주기 재시도
      let a; try { a = o.accept(d.claim) } catch (e) { a = { hold: 'accept-error' } }
      if (!a || a.ok !== true) { out.push({ id, status: 'hold', reason: (a && a.hold) || 'accept' }); continue }
    }
    const rec = o.ledger.receiveHandoff(id, d.claim.sha256)
    if (!rec.ok) { out.push({ id, status: rec.reason === 'handoff-conflict' ? 'conflict' : 'ledger-failed', reason: rec.reason }); continue } // ack 없음 = 송신 쪽 pending 유지
    const af = path.join(AK.root, id + '.ack')
    let made = false; try { made = IS.publishExclusive(af, ackRaw(d.claim, new Date(now()).toISOString())) } catch (e) { out.push({ id, status: 'ack-failed' }); continue }
    if (!made) { const a = readMaybe(af); if (a.raw === undefined || !ackOk(a.raw, id, d.claim.sha256)) { out.push({ id, status: 'ack-mismatch' }); continue } }
    out.push({ id, status: made ? 'acked' : 'already-acked', recorded: !rec.already })
  }
  return out
}

module.exports = { SCHEMA, FIELDS, LIMITS, encodeClaim, decodeClaim, createSender, receiveTick, inboxPaths, outboxPaths, ackPaths, hidOk }
