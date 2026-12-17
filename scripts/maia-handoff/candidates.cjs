'use strict'
// MAIA-A4 후보 사슬 [MAIA-A4-CAND-1] — 사양 §3.2·§2.7-8·U25(로컬 예비) + 반환 파서 U17.
// 관리기 쪽 순수 모듈: 후보 목록 만들기·원본 보관·게시 문구·PR 댓글에서 반환 해석·반환 수용(원장 reserved)·목록 재발행 판정.
// 원격 쓰기·읽기는 하지 않는다(게시·조회는 호출자가 주입 — U13 전용 토큰은 대표 승인 항목).
// 원칙:
//   - 권위는 관리기 원본 목록이다. PR 에 게시된 사본은 믿지 않는다(§2.7-8) — 반환은 원본의 signal·list_sha·candidate·만료·HEAD 와 맞아야 한다.
//   - 후보는 위임 범위(D.kinds) 안에서만, 대상이 점유되지 않은 것만, 최대 5개, 유효 2시간, 생성 시 HEAD 를 목록 해시에 포함.
//   - 반환은 작성자 고정·새로 쓴 댓글(편집 = 무시)·한 줄 정확 일치만. 신호당 첫 유효 반환 1건(댓글 시각, 동률이면 댓글 ID), 이후는 원장이 superseded 로 남긴다.
//   - 같은 계정이라 워렌·로컬 AI 댓글은 구분되지 않는다(§3.2 인증 한계) — 최대 피해 = 같은 목록의 다른 후보 선택.
const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const PG = require('./pathguard.cjs')

const LIMITS = Object.freeze({ MAX_CAND: 5, LIST_TTL_MS: 2 * 3600e3, REISSUE_MIN_MS: 2 * 3600e3, SIGNAL_KEEP_MS: 72 * 3600e3, MAX_BODY: 2048, MAX_SUMMARY: 8192 })
const LIST_SCHEMA = 'maia.cand-list.v1'
const LIST_FIELDS = Object.freeze(['schema', 'signal_id', 'project', 'delegation_id', 'head', 'created_at', 'expires_at', 'cands'])
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/
const HEX40 = /^[0-9a-f]{40}$/
const HEX64 = /^[0-9a-f]{64}$/
const CAND_ID_RE = /^C[1-5]$/
const NEXT_RE = /^MAIA-NEXT v1 ([A-Za-z0-9][A-Za-z0-9._-]{0,95}) ([0-9a-f]{64}) (C[1-5]) ([0-9a-f]{64})$/
const iso = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z')
const sha = (x) => crypto.createHash('sha256').update(x).digest('hex')
const canonList = (l) => JSON.stringify(Object.fromEntries(LIST_FIELDS.map((k) => [k, k === 'cands' ? l.cands.map((c) => ({ candidate_id: c.candidate_id, kind: c.kind, subject_id: c.subject_id })) : l[k]])))
const listSha = (l) => sha('maia.cand-list-digest.v1\n' + canonList(l))

// 후보 목록 만들기. o = { signal_id, dv(검증된 위임서 결과: dv.d.kinds·project·delegation_id), head, subjects:[{kind,subject_id}], occupied(kind,subject_id)→bool, now }
function makeList(o) {
  if (!ID_RE.test(o.signal_id || '')) return { reason: 'signal-id' }
  if (!HEX40.test(o.head || '')) return { reason: 'head' }
  const d = o.dv && o.dv.d; if (!d || !Array.isArray(d.kinds)) return { reason: 'delegation' }
  const seen = new Set(); const pool = []
  for (const s of o.subjects || []) {
    if (!s || !ID_RE.test(s.kind || '') || !ID_RE.test(s.subject_id || '')) return { reason: 'subject-form' }
    const k = s.kind + '\u0000' + s.subject_id; if (seen.has(k)) continue; seen.add(k)
    if (!d.kinds.includes(s.kind)) continue // 위임 범위 밖 종류는 후보가 되지 않는다
    if (o.occupied && o.occupied(s.kind, s.subject_id)) continue
    pool.push(s)
  }
  pool.sort((a, b) => (a.kind + '\u0000' + a.subject_id < b.kind + '\u0000' + b.subject_id ? -1 : 1))
  if (pool.length === 0) return { reason: 'no-candidates' } // 빈 목록은 게시하지 않는다(P3 예외 '빈 목록')
  const now = o.now
  const list = { schema: LIST_SCHEMA, signal_id: o.signal_id, project: d.project, delegation_id: d.delegation_id, head: o.head, created_at: iso(now), expires_at: iso(now + LIMITS.LIST_TTL_MS),
    cands: pool.slice(0, LIMITS.MAX_CAND).map((s, i) => ({ candidate_id: 'C' + (i + 1), kind: s.kind, subject_id: s.subject_id })) }
  return { list, list_sha: listSha(list) }
}

// 원본 보관: <dir>/<signal_id>/<list_sha>.json 배타 생성. 관리기 계정 폴더(AI 쓰기 불가 = U9)에 둔다.
function createStore(dir) {
  const f = (sid, ls) => path.join(dir, sid, ls + '.json')
  return {
    save(list, ls) {
      if (listSha(list) !== ls) return { ok: false, reason: 'sha' }
      const file = f(list.signal_id, ls); fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
      try { const fd = fs.openSync(file, 'wx', 0o600); try { const b = Buffer.from(canonList(list), 'utf8'); let off = 0; while (off < b.length) { const k = fs.writeSync(fd, b, off, b.length - off); if (!(k > 0)) throw new Error('short-write'); off += k } fs.fsyncSync(fd) } finally { fs.closeSync(fd) } return { ok: true } } catch (e) { return e.code === 'EEXIST' ? { ok: true, already: true } : { ok: false, reason: 'io' } }
    },
    // 원본 읽기: 파일 내용의 해시가 이름과 같아야 한다(보관본 변조 = 없는 것으로)
    get(sid, ls) {
      if (!ID_RE.test(sid || '') || !HEX64.test(ls || '')) return null
      let raw; try { raw = fs.readFileSync(f(sid, ls), 'utf8') } catch (e) { return null }
      try { // 변조·손상 보관본은 예외 없이 '없는 것'으로(수집 전체가 멈추지 않게)
        const j = JSON.parse(raw)
        if (!j || typeof j !== 'object' || !Array.isArray(j.cands) || j.cands.length < 1 || j.cands.length > LIMITS.MAX_CAND) return null
        if (!j.cands.every((c) => c && typeof c === 'object' && CAND_ID_RE.test(c.candidate_id) && ID_RE.test(c.kind) && ID_RE.test(c.subject_id))) return null
        if (raw !== canonList(j) || listSha(j) !== ls || j.signal_id !== sid || !HEX40.test(j.head) || !Number.isFinite(Date.parse(j.expires_at)) || !Number.isFinite(Date.parse(j.created_at))) return null
        return j
      } catch (e) { return null }
    },
    lists(sid) {
      let ns = []; try { ns = fs.readdirSync(path.join(dir, sid)) } catch (e) { return [] }
      return ns.filter((n) => /^[0-9a-f]{64}\.json$/.test(n)).map((n) => this.get(sid, n.slice(0, -5))).filter(Boolean).sort((a, b) => (a.created_at < b.created_at ? -1 : 1))
    },
  }
}

// 게시 문구: 머리 줄 + 후보 줄. 비밀 탐지에 걸리면 게시하지 않는다(요약 비밀 검사).
function render(list, ls) {
  const text = [`MAIA-CAND v1 ${list.signal_id} ${ls} ${list.expires_at}`, ...list.cands.map((c) => `${c.candidate_id} ${c.kind} ${c.subject_id}`)].join('\n')
  const hits = PG.scanSecrets(text); if (hits.length) return { reason: 'secret:' + hits.join(',') }
  return { text }
}

// U17 반환 파서. comments = GitHub REST issue comments [{id, user:{login,type}, body, created_at, updated_at}].
// 반환 { returns:[{signal_id,list_sha,candidate_id,reason_sha,comment_id,at}] (시각·ID 순), ignored:[{comment_id,reason}] }
function parseReturns(comments, cfg) {
  const returns = []; const ignored = []
  for (const c of Array.isArray(comments) ? comments : []) {
    const id = c && (typeof c.id === 'number' || typeof c.id === 'string') ? String(c.id) : null
    if (!id || !/^[0-9]{1,20}$/.test(id)) { ignored.push({ comment_id: null, reason: 'id' }); continue }
    const body = typeof c.body === 'string' ? c.body : null
    if (body === null || !body.startsWith('MAIA-NEXT ')) continue // 다른 댓글은 조용히 지나간다(신호·후보·대화)
    const ign = (reason) => ignored.push({ comment_id: id, reason })
    const u = c.user; if (!u || u.login !== cfg.author || u.type !== 'User') { ign('author'); continue }
    const at = Date.parse(c.created_at); if (!Number.isFinite(at) || typeof c.created_at !== 'string') { ign('created-at'); continue }
    if (c.updated_at !== undefined && c.updated_at !== null && c.updated_at !== c.created_at) { ign('edited'); continue } // 편집된 댓글은 처음 내용을 증명할 수 없다
    if (Buffer.byteLength(body, 'utf8') > LIMITS.MAX_BODY) { ign('too-long'); continue }
    const line = body.endsWith('\r\n') ? body.slice(0, -2) : body.endsWith('\n') ? body.slice(0, -1) : body // 끝 줄바꿈 1개만 허용
    if (/[\r\n]/.test(line)) { ign('format'); continue } // 한 줄 정확 일치(JS 의 $ 는 이미 입력 끝만 맞지만, 정규식 플래그가 바뀌어도 지키도록 명시)
    const m = NEXT_RE.exec(line); if (!m) { ign('format'); continue }
    returns.push({ signal_id: m[1], list_sha: m[2], candidate_id: m[3], reason_sha: m[4], comment_id: id, at })
  }
  returns.sort((a, b) => (a.at - b.at) || (a.comment_id.length - b.comment_id.length) || (a.comment_id < b.comment_id ? -1 : a.comment_id > b.comment_id ? 1 : 0))
  return { returns, ignored }
}

// 반환 1건 검증(§2.7-8) — 원장 쓰기 없음. o = { store, head(현재 HEAD), dv, now }
function checkReturn(r, o) {
  const list = o.store.get(r.signal_id, r.list_sha); if (!list) return { reason: 'list-unknown' } // 게시 사본이 아니라 원본만
  if (list.delegation_id !== o.dv.d.delegation_id || list.project !== o.dv.d.project) return { reason: 'list-delegation' }
  if (!(r.at <= Date.parse(list.expires_at))) return { reason: 'list-expired' } // 댓글 시각 기준
  if (!(o.now <= Date.parse(list.expires_at))) return { reason: 'list-expired-at-accept' } // 수용 시점에도 미만료(§2.7-8) — 늦은 수집은 재발행 목록으로 다시 받는다
  if (!(r.at >= Date.parse(list.created_at))) return { reason: 'return-before-list' }
  if (o.head !== list.head) return { reason: 'head-changed' }
  const cand = list.cands.find((c) => c.candidate_id === r.candidate_id); if (!cand) return { reason: 'candidate-unknown' }
  if (!o.dv.d.kinds.includes(cand.kind)) return { reason: 'kind-out-of-scope' }
  return { ok: true, list, cand }
}

// 반환 수용: 신호마다 첫 유효 반환 1건만 원장 reserved. 같은 신호의 이후 반환은 원장이 superseded 로 남긴다(signal-consumed).
// o = { store, ledger, dv, head, taskIdFor(r, cand)→task_id, now(수용 시각) }
function acceptReturns(returns, o) {
  const out = []
  for (const r of returns) {
    const v = checkReturn(r, o); if (!v.ok) { out.push({ comment_id: r.comment_id, signal_id: r.signal_id, status: 'rejected', reason: v.reason }); continue }
    const task_id = o.taskIdFor(r, v.cand)
    const q = { task_id, delegation_id: o.dv.d.delegation_id, sub_key_fpr: o.dv.d.sub_key_fpr, signal_id: r.signal_id, return_comment_id: r.comment_id, subject_kind: v.cand.kind, subject_id: v.cand.subject_id, list_sha: r.list_sha, candidate_id: r.candidate_id, max_tasks: o.dv.d.max_tasks, max_tasks_per_day: o.dv.d.max_tasks_per_day }
    const res = o.ledger.reserve(q)
    if (res.ok) out.push({ comment_id: r.comment_id, signal_id: r.signal_id, status: 'reserved', task_id, candidate_id: r.candidate_id, list_sha: r.list_sha, issuer_seq: res.issuer_seq })
    else out.push({ comment_id: r.comment_id, signal_id: r.signal_id, status: res.reason === 'signal-consumed' ? 'superseded' : res.reason === 'task-exists' ? 'already' : 'refused', reason: res.reason })
  }
  return out
}
// 작업 ID: <PROJECT>-DOC-<반환 시각 UTC>-<6hex(신호·목록·후보·댓글 ID)> — 같은 댓글 재수집은 같은 ID(task-exists → already), 다른 댓글은 다른 ID(→ superseded)
function taskIdFor(project) { return (r) => `${project}-DOC-${new Date(r.at).toISOString().replace(/[-:]/g, '').slice(0, 15)}-${sha(r.signal_id + '\n' + r.list_sha + '\n' + r.candidate_id + '\n' + r.comment_id).slice(0, 6)}` }

// 재발행 판정(§3.2): 신호 미소비 · 최신 목록 만료 · 직전 목록 뒤 2시간 이상 → 새 목록. 신호 72h 경과 → expired.
// o = { signalAt, consumed(bool), lists(store.lists(sid)), now }
function reissueDue(o) {
  if (o.consumed) return { act: 'none', reason: 'consumed' }
  if (o.now - o.signalAt >= LIMITS.SIGNAL_KEEP_MS) return { act: 'expire' }
  const last = o.lists[o.lists.length - 1]
  if (!last) return { act: 'issue', reason: 'first' }
  if (o.now <= Date.parse(last.expires_at)) return { act: 'none', reason: 'current' }
  if (o.now - Date.parse(last.created_at) < LIMITS.REISSUE_MIN_MS) return { act: 'none', reason: 'rate' }
  return { act: 'issue', reason: 'expired-list' }
}

module.exports = { LIMITS, LIST_SCHEMA, makeList, listSha, canonList, createStore, render, parseReturns, checkReturn, acceptReturns, taskIdFor, reissueDue, NEXT_RE }
