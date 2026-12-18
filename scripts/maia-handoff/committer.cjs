'use strict'
// MAIA-A4 WSL 커밋기 [MAIA-A4-COMMITTER-1] — 설계 v0.2 §2.4(docs/multiagent/reports/2026-12-17-maia-a4-progress-chain-design.md).
// 비LLM, WSL AI 계정에서 돈다(관리기 계정은 WSL 저장소에 쓰지 않는다). 입력은 관리기가 서명한 완료 영수증뿐(Kp, D 의 sub_key_spki 로 검증).
// 한 영수증 = 산출 파일 1개만 담은 결정적 커밋(doccommit.makeCommit) 1개 → 인계 청구(body_sha256 = 영수증 내용 해시) 1건.
// 배타·복구:
//   - 커밋기 잠금 1개(lockfile) 아래에서만 돈다. 참조 갱신은 update-ref <새> <기준>(비교 후 교체) — 동시 실행·외부 변경과 경합해도 커밋 1개.
//   - 재시작: HEAD = 다시 계산한 결정적 커밋이면 이미 만든 것(재발견) → 인덱스만 맞추고 청구. HEAD 가 기준도 그 커밋도 아니면 보류(새 커밋을 만들지 않는다).
//   - 청구가 이미 있는(게시·해소·만료) 작업은 다시 커밋하지 않는다(뒤 작업이 HEAD 를 옮긴 뒤 옛 영수증이 다시 보여도 무해).
// 위임 폴더 고정: 모든 git 호출은 -C <위임 폴더 realpath>. 실행 시 realpath·브랜치·HEAD 부착을 다시 확인하고 다르면 보류.
const fs = require('fs')
const path = require('path')
const RC = require('./receipt.cjs')
const DC = require('./doccommit.cjs')
const PR = require('./progress.cjs')
const I = require('./inbox.cjs')
const IS = require('./issuer.cjs')
const LF = require('./lockfile.cjs')

const hidFor = (taskId) => 'RC-' + taskId.toUpperCase() // 인계 ID(대문자·파일명 안전). 작업당 1개
const sha256 = (b) => require('crypto').createHash('sha256').update(b).digest('hex')

// o = { repo(위임 폴더), branch, ex(교환 폴더), project, loadDv() → verifyDelegation 결과, sender(inbox.createSender), stateDir, probe?,
//       bundle?(Windows 이전 설계 v0.3 §4-3: 커밋을 번들 파일로도 낸다), allowDirty?(§4-5: 산출 외 작업 트리 변경이 있어도 커밋 — 경고만) }
function createCommitter(o) {
  const probe = o.probe || PR.repoProbe
  const P = IS.exPaths(o.ex)
  const OUT = o.sender.paths.OUT
  function claimed(hid) { return [OUT.root, OUT.acked, OUT.expired].some((d) => fs.existsSync(path.join(d, hid + '.json'))) }
  function syncIndex(repo) { return DC.git(repo, ['read-tree', 'HEAD']).status === 0 }

  // 영수증 1건 → { commit } | { hold }
  function ensureCommit(repo, r, rsha) {
    const p = probe(repo, o.branch); if (p.err) return { hold: p.err }
    if (!p.attached || p.head !== p.tip) return { hold: 'head-not-branch' }
    const rel = r.output_rel; const fpath = path.join(repo, ...rel.split('/'))
    let buf; try { buf = fs.readFileSync(fpath) } catch (e) { buf = null }
    const dirty = (st) => st.filter((x) => x !== '?? ' + rel && x !== 'D  ' + rel).length > 0
    if (p.head === r.baseline_head) {
      if (!p.status.includes('?? ' + rel) || (!o.allowDirty && p.status.join('\0') !== '?? ' + rel)) return { hold: 'worktree-unexpected' }
      if (!buf || sha256(buf) !== r.file_sha) return { hold: 'output-differs' }
      const mk = DC.makeCommit(repo, { task_id: r.task_id, baseline_head: r.baseline_head, output_rel: rel, completed_at: r.completed_at, receipt_sha: rsha }, buf)
      if (mk.reason) return { hold: 'commit-' + mk.reason }
      const v = DC.verifyDocCommit(repo, mk.commit, { parent: r.baseline_head, output_rel: rel, file_sha: r.file_sha }); if (!v.ok) return { hold: 'commit-verify-' + v.reason }
      if (DC.git(repo, ['update-ref', 'refs/heads/' + o.branch, mk.commit, r.baseline_head]).status !== 0) return { hold: 'ref-race' }
      if (!syncIndex(repo)) return { hold: 'index-sync' } // 청구 전에 작업 폴더가 clean 이어야 한다 — 다음 주기 재발견 경로가 맞춘다(코드 L2 r1)
      return { commit: mk.commit, created: true, warn: dirty(p.status) ? 'worktree-dirty' : undefined }
    }
    // 재발견: HEAD 가 이 영수증의 결정적 커밋인가(내용은 HEAD 의 blob 으로 다시 계산)
    const v = DC.verifyDocCommit(repo, p.head, { parent: r.baseline_head, output_rel: rel, file_sha: r.file_sha }); if (!v.ok) return { hold: 'head-unexpected' }
    const blob = DC.git(repo, ['cat-file', 'blob', v.blob], { buffer: true }); if (blob.status !== 0) return { hold: 'blob-unreadable' }
    const mk = DC.makeCommit(repo, { task_id: r.task_id, baseline_head: r.baseline_head, output_rel: rel, completed_at: r.completed_at, receipt_sha: rsha }, blob.stdout)
    if (mk.reason || mk.commit !== p.head) return { hold: 'head-not-canonical' }
    if (o.allowDirty) { // 커밋은 작업 트리와 무관 — 산출 파일 인덱스 상태만 맞춘다(다른 변경은 그대로, 경고)
      if (p.status.includes('D  ' + rel) || p.status.includes('?? ' + rel)) { if (!buf || sha256(buf) !== r.file_sha || !syncIndex(repo)) return { hold: 'worktree-unexpected' } }
      return { commit: p.head, reused: true, warn: dirty(p.status) ? 'worktree-dirty' : undefined }
    }
    if (p.status.length) { // 참조 갱신 뒤·인덱스 맞춤 전 종료 = 정확히 "D  rel" + "?? rel" 일 때만 맞춘다 — 다른 변경이 있으면 인덱스를 건드리지 않는다(코드 L2 r1)
      if (p.status.join('\0') !== ['?? ' + rel, 'D  ' + rel].sort().join('\0')) return { hold: 'worktree-unexpected' }
      if (!buf || sha256(buf) !== r.file_sha || !syncIndex(repo)) return { hold: 'worktree-unexpected' }
      const p2 = probe(repo, o.branch); if (p2.err || p2.status.length) return { hold: 'worktree-unexpected' }
    }
    return { commit: p.head, reused: true }
  }

  // 번들(설계 v0.3 §4-3): 전용 ref refs/maia/claim/<hid> → 커밋, <영수증 baseline>..그 ref 번들을 청구 폴더에 배타 게시(청구 .json 보다 먼저).
  //   이미 게시돼 있으면 그대로(관리기는 처음 본 사본만 쓴다). ref 가 다른 커밋을 가리키면 보류.
  function publishBundle(repo, hid, base, commit) {
    const ref = 'refs/maia/claim/' + hid
    const cur = DC.git(repo, ['rev-parse', '--verify', '-q', ref])
    if (cur.status === 0) { if (String(cur.stdout).trim() !== commit) return { hold: 'claim-ref-differs' } } else if (DC.git(repo, ['update-ref', ref, commit, '0'.repeat(40)]).status !== 0) return { hold: 'claim-ref' }
    const dst = path.join(o.sender.paths.IN.root, hid + '.bundle')
    if (fs.existsSync(dst)) return { ok: true, existing: true }
    const tmp = path.join(o.stateDir, hid + '.bundle.tmp-' + process.pid)
    try {
      if (DC.git(repo, ['bundle', 'create', '-q', tmp, base + '..' + ref]).status !== 0) return { hold: 'bundle-create' }
      IS.publishExclusive(dst, fs.readFileSync(tmp)); return { ok: true }
    } catch (e) { return { hold: 'bundle-publish' } } finally { try { fs.unlinkSync(tmp) } catch (e) { /* 없음 */ } }
  }

  function tick() {
    try { fs.mkdirSync(o.stateDir, { recursive: true, mode: 0o700 }) } catch (e) { return { results: [{ status: 'state-dir' }] } }
    const release = LF.acquire(path.join(o.stateDir, 'committer.lock')); if (!release) return { busy: true, results: [] }
    try {
      let repo; try { repo = fs.realpathSync(o.repo) } catch (e) { return { results: [{ status: 'repo-missing' }] } }
      if (repo !== o.repoReal) return { results: [{ status: 'repo-moved' }] } // 설정한 위임 폴더 실경로(필수)와 다르면 손대지 않는다
      const dv = o.loadDv(); if (!dv || dv.ok !== true) return { results: [{ status: 'd-unverified', reason: dv && dv.reason }] }
      if (dv.d.repo !== repo) return { results: [{ status: 'repo-not-delegated' }] } // 서명된 위임서의 저장소 = 실제 커밋 대상(코드 L2 r1)
      let names = []; try { names = fs.readdirSync(P.receipts).filter((n) => n.endsWith('.json')).sort() } catch (e) { names = [] }
      const results = []
      for (const n of names) {
        let raw; try { raw = fs.readFileSync(path.join(P.receipts, n), 'utf8') } catch (e) { results.push({ file: n, status: 'receipt-unreadable' }); continue }
        const v = RC.verify(raw, dv, { project: o.project }); if (!v.ok) { results.push({ file: n, status: 'receipt-invalid', reason: v.reason }); continue }
        const r = v.r; if (n !== r.task_id + '.json') { results.push({ file: n, status: 'receipt-name' }); continue }
        const hid = hidFor(r.task_id)
        if (claimed(hid)) { results.push({ task_id: r.task_id, status: 'claimed' }); continue }
        const csha = RC.contentSha(r)
        const c = ensureCommit(repo, r, csha)
        if (c.hold) { results.push({ task_id: r.task_id, status: 'hold', reason: c.hold }); continue }
        if (o.bundle) { const b = publishBundle(repo, hid, r.baseline_head, c.commit); if (b.hold) { results.push({ task_id: r.task_id, status: 'hold', reason: b.hold }); continue } }
        const cl = o.sender.claim({ schema: I.SCHEMA, handoff_id: hid, task_id: r.task_id, commit: c.commit, session_id: r.session_id, completed_at: r.completed_at, body_sha256: csha })
        results.push({ task_id: r.task_id, status: cl.ok ? 'claimed-now' : 'claim-failed', reason: cl.reason, commit: c.commit, created: !!c.created, reused: !!c.reused, warn: c.warn })
      }
      return { results, sent: o.sender.tick() }
    } finally { release() }
  }
  return { tick, ensureCommit, hidFor }
}

module.exports = { createCommitter, hidFor }
