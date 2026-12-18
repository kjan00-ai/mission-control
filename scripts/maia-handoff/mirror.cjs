'use strict'
// MAIA-A4 관리기 전용 미러 [MAIA-A4-MIRROR-1] — Windows 이전 설계 v0.3 §4(docs/multiagent/reports/2026-12-19-maia-a4-windows-delegation-design.md).
// 관리기는 위임 폴더(AI 계정 소유)에서 git 을 실행하지 않는다. 대신 관리기 소유 bare 저장소(미러)에서만 git 을 쓴다.
//   - 기준(baseline) = 미러의 refs/heads/<branch>.
//   - 전진 경로 둘: ① refresh(대표님 명령, https 원격에서만) ② importClaim(커밋기가 낸 번들을 데이터로 받아 검증 뒤 CAS 전진).
// importClaim 순서(멱등): 번들 사본(관리기 폴더, 배타) → bundle verify → list-heads(정확히 1개, refs/maia/claim/<hid>, OID = 청구 커밋)
//   → 격리 ref refs/maia/quarantine/<hid> 로 fetch(fsck) → 구조·내용 검증(영수증 baseline 기준) → update-ref <branch> <commit> <영수증 baseline>.
//   원본 번들은 사본을 만든 뒤 다시 읽지 않는다(바꿔치기 경합 차단). 실패한 시도는 사본·격리 ref 를 버린다. 사유 코드만 돌려준다.
const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const DC = require('./doccommit.cjs')
const I = require('./inbox.cjs')

const LIMITS = Object.freeze({ BUNDLE_MAX_BYTES: 8 * 1024 * 1024 })
const OID_RE = /^[0-9a-f]{40}$/
const BRANCH_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,99}$/
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex')
const claimRef = (hid) => 'refs/maia/claim/' + hid
const quarantineRef = (hid) => 'refs/maia/quarantine/' + hid
// 미러 git: doccommit.git(전역·시스템 설정 차단, 훅 끔, GIT_* 환경 제거) + 객체 검사. -C 는 항상 미러.
const g = (mirror, args, o) => DC.git(mirror, ['-c', 'transfer.fsckObjects=true', '-c', 'fetch.fsckObjects=true', ...args], o)
const out = (r) => (r.status === 0 ? String(r.stdout).trim() : null)

function init(mirror) {
  fs.mkdirSync(mirror, { recursive: true, mode: 0o700 })
  if (fs.existsSync(path.join(mirror, 'HEAD'))) return { ok: true, already: true }
  if (g(mirror, ['init', '--bare', '-q']).status !== 0) return { ok: false, reason: 'init' }
  return { ok: true }
}
function tip(mirror, branch) {
  if (!BRANCH_RE.test(branch || '')) return { reason: 'branch' }
  const r = g(mirror, ['rev-parse', '--verify', '-q', 'refs/heads/' + branch + '^{commit}'])
  if (r.status !== 0) return { reason: 'no-baseline' }
  const h = String(r.stdout).trim(); return OID_RE.test(h) ? { head: h } : { reason: 'no-baseline' }
}
const isAncestor = (mirror, a, b) => g(mirror, ['merge-base', '--is-ancestor', a, b]).status === 0

// 대표님 기준 갱신: https 원격의 ref 를 가져와 branch 를 그 값으로. 지금 기준이 새 값의 조상이 아니면(미반영 문서 커밋이 있음) force 없이는 거부.
function refresh(mirror, o) {
  if (typeof o.url !== 'string' || !/^https:\/\/[A-Za-z0-9.-]+\/[A-Za-z0-9._/-]+$/.test(o.url)) return { ok: false, reason: 'url-not-https' } // 로컬 경로(위임 폴더 등)는 받지 않는다
  if (!BRANCH_RE.test(o.ref || '') || !BRANCH_RE.test(o.branch || '')) return { ok: false, reason: 'ref' }
  const f = g(mirror, ['fetch', '--no-tags', '--no-write-fetch-head', '-q', o.url, '+refs/heads/' + o.ref + ':refs/maia/upstream'])
  if (f.status !== 0) return { ok: false, reason: 'fetch' }
  const up = out(g(mirror, ['rev-parse', '--verify', 'refs/maia/upstream^{commit}'])); if (!up) return { ok: false, reason: 'fetch' }
  const cur = tip(mirror, o.branch)
  if (cur.head === up) return { ok: true, head: up, already: true }
  if (cur.head && !isAncestor(mirror, cur.head, up) && !o.force) return { ok: false, reason: 'not-ancestor', head: cur.head, upstream: up }
  const r = g(mirror, ['update-ref', 'refs/heads/' + o.branch, up, cur.head || '0'.repeat(40)])
  return r.status === 0 ? { ok: true, head: up, prev: cur.head || null } : { ok: false, reason: 'ref-race' }
}

// 번들 사본: 정규 파일·크기 상한·심링크 거부(연 뒤 같은 파일 확인). 원본은 사본을 만든 뒤 다시 읽지 않는다(검증 대상 = 사본).
function copyBundle(src, dst, openNoFollow) {
  let fd
  try { fd = openNoFollow ? openNoFollow(src) : fs.openSync(src, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0)) } catch (e) { return { reason: e.code === 'ENOENT' ? 'bundle-missing' : 'bundle-unsafe' } }
  try {
    const st = fs.fstatSync(fd); if (!st.isFile()) return { reason: 'bundle-not-file' }
    if (st.size <= 0 || st.size > LIMITS.BUNDLE_MAX_BYTES) return { reason: 'bundle-size' }
    const buf = Buffer.alloc(st.size); let off = 0
    while (off < st.size) { const n = fs.readSync(fd, buf, off, st.size - off, off); if (n <= 0) return { reason: 'bundle-short' }; off += n }
    fs.mkdirSync(path.dirname(dst), { recursive: true, mode: 0o700 })
    const tmp = dst + '.tmp-' + process.pid + '-' + crypto.randomBytes(4).toString('hex')
    fs.writeFileSync(tmp, buf, { flag: 'wx' })
    try { fs.linkSync(tmp, dst) } finally { try { fs.unlinkSync(tmp) } catch (e) { /* 없음 */ } }
    return { ok: true, sha256: sha(buf) }
  } catch (e) { return { reason: 'bundle-copy' } } finally { try { fs.closeSync(fd) } catch (e) { /* 이미 닫힘 */ } }
}

// o = { mirror, branch, bundleFile(교환 폴더 원본), copyDir(관리기 상태 폴더), hid, commit(청구), receipt:{ baseline_head, output_rel, file_sha }, openNoFollow? }
// 반환 { ok, advanced|already } | { hold: 사유 } (사유 코드만)
// 시도 단위(코드 L2 r1): 한 시도 안에서는 관리기 사본만 검증·수입한다. 시도가 실패하면 사본과 격리 ref 를 버린다 → 다음 주기에 새 바이트로 다시.
//   (처음 본 바이트를 영구 고정할 필요는 없다 — 안전은 "검증한 사본만 수입"이 지킨다. 고정하면 잘못된 첫 번들이 사람 손을 요구했다.)
function importClaim(o) {
  if (!I.hidOk(o.hid) || !OID_RE.test(o.commit || '') || !o.receipt || !OID_RE.test(o.receipt.baseline_head || '')) return { hold: 'field' }
  const cur = tip(o.mirror, o.branch); if (cur.reason) return { hold: cur.reason }
  const verify = () => DC.verifyDocCommit(o.mirror, o.commit, { parent: o.receipt.baseline_head, output_rel: o.receipt.output_rel, file_sha: o.receipt.file_sha })
  if (cur.head === o.commit) { const v = verify(); return v.ok ? { ok: true, already: true } : { hold: 'commit:' + v.reason } } // 재시작: 이미 전진 — 그래도 영수증과 대조(현재 기준을 그대로 청구하는 위조 차단)
  const qr = quarantineRef(o.hid); const copy = path.join(o.copyDir, o.hid + '.bundle')
  const discard = (why) => { g(o.mirror, ['update-ref', '-d', qr]); try { fs.unlinkSync(copy) } catch (e) { /* 없음 */ } return { hold: why } }
  const have = out(g(o.mirror, ['rev-parse', '--verify', '-q', qr + '^{commit}']))
  if (have !== o.commit) {
    if (have) discard('stale')
    try { fs.unlinkSync(copy) } catch (e) { /* 없음 */ }
    const cb = copyBundle(o.bundleFile, copy, o.openNoFollow); if (!cb.ok) return discard(cb.reason)
    if (g(o.mirror, ['bundle', 'verify', '-q', copy]).status !== 0) return discard('bundle-verify')
    const lh = g(o.mirror, ['bundle', 'list-heads', copy]); if (lh.status !== 0) return discard('bundle-heads')
    const heads = String(lh.stdout).split('\n').filter((x) => x.trim() !== '')
    if (heads.length !== 1 || heads[0] !== o.commit + ' ' + claimRef(o.hid)) return discard('bundle-heads')
    if (g(o.mirror, ['fetch', '--no-tags', '--no-write-fetch-head', '-q', copy, claimRef(o.hid) + ':' + qr]).status !== 0) return discard('bundle-fetch')
    if (out(g(o.mirror, ['rev-parse', '--verify', '-q', qr + '^{commit}'])) !== o.commit) return discard('quarantine-differs')
  }
  const v = verify(); if (!v.ok) return discard('commit:' + v.reason)
  if (cur.head !== o.receipt.baseline_head) return { hold: 'baseline-moved' } // 다른 전진·기준 갱신이 끼어듦 → 사람(격리 ref 는 둔다: 검증된 커밋)
  if (g(o.mirror, ['update-ref', 'refs/heads/' + o.branch, o.commit, o.receipt.baseline_head]).status !== 0) {
    const again = tip(o.mirror, o.branch); return again.head === o.commit ? { ok: true, already: true } : { hold: 'ref-race' }
  }
  return { ok: true, advanced: true }
}

// 관리기 청구 접수 전 확인(inbox.receiveTick 의 accept): 원장 완료 작업의 영수증과 청구가 맞고, 번들을 미러로 수입·검증·CAS 전진했을 때만 ok.
// o = { ledger, project, mirror, branch, inbox(청구 폴더), stateDir(관리기), openNoFollow? }
function acceptFor(o) {
  const RC = require('./receipt.cjs')
  return (cl) => {
    const t = o.ledger.snapshot().st.tasks.get(cl.task_id)
    if (!t || t.state !== 'done' || !t.receipt) return { hold: 'task-not-done' }
    if (cl.session_id !== t.session_id) return { hold: 'session-mismatch' }
    const f = RC.fieldsFromTask(o.project, t); if (!f || cl.body_sha256 !== RC.contentSha(f) || cl.completed_at !== t.receipt.completed_at) return { hold: 'receipt-mismatch' }
    return importClaim({ mirror: o.mirror, branch: o.branch, bundleFile: path.join(o.inbox, cl.handoff_id + '.bundle'), copyDir: path.join(o.stateDir, 'bundles'), hid: cl.handoff_id, commit: cl.commit, receipt: t.receipt, openNoFollow: o.openNoFollow })
  }
}

module.exports = { LIMITS, init, tip, refresh, importClaim, acceptFor, copyBundle, claimRef, quarantineRef }
