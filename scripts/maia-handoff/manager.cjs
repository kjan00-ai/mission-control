'use strict'
// MAIA-A4 관리기 본체 [MAIA-A4-MANAGER-1] — 9단계(사양 §3.1 "로컬 관리기", §2.5A). Windows `maia-issuer` 계정 상주 비LLM 프로세스.
// 지금까지 만든 부품을 한 주기(tick)로 묶는다. 순서(한 주기):
//   1 철회 수입·위임서 검증  2 만료 쓸기  3 인계함 접수(U12)  4 해제 판정(§2.5A-G, 증거 읽기 주입 시)
//   5 다음 신호 만들기(U24)  6 미소비 신호의 후보 목록(D1 공급원 → U25) 보관·게시  7 반환 수집·수용(U17)
//   8 예약 작업의 승인 v2 발급(원장 issue 줄 → 승인 파일 배타 게시)  9 채널 발사 요청 처리(U27 허가)  10 상태 게시  11 알림
// 원칙:
//   - 한 단계 실패가 다른 단계를 막지 않는다. 예외는 그 단계 결과로만 남기고 주기는 계속(관리기 정지 = 순환 정지라 가용성 우선).
//     안전은 각 부품의 fail-closed 판정과 원장(단일 기록자)이 지킨다 — 관리기는 그 결정을 바꾸지 않는다.
//   - 외부 행위 순서 = 원장 줄 먼저(§2.5): issue 줄 → 승인 파일. 승인 파일 게시가 실패하면 그 작업은 시간 초과로 끝난다(재발급 없음).
//   - 원격(GitHub) 읽기·쓰기는 주입된 transport 로만. 없으면 목록 보관까지만 하고 게시·수집은 건너뛴다(U13 토큰 전).
//   - 하위 키는 호출자가 넘긴다(운영 = maia-issuer DPAPI, U21). 이 파일은 키를 디스크에 쓰지 않는다.
const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const https = require('https')
const X = require('./delegation.cjs')
const LG = require('./ledger.cjs')
const IS = require('./issuer.cjs')
const D = require('./doc-one.cjs')
const CD = require('./candidates.cjs')
const CP = require('./cand-poster.cjs')
const SU = require('./subjects.cjs')
const NC = require('./nextcycle.cjs')
const I = require('./inbox.cjs')
const B = require('./handoff-bus.cjs')
const RL = require('./release.cjs')
const LF = require('./lockfile.cjs')
const PR = require('./progress.cjs')
const SR = require('./saferead.cjs')
const MI = require('./mirror.cjs')
const ROUTE = require('./route-profile.cjs')

const LIMITS = Object.freeze({ TICK_MS: 30e3, APPROVAL_MS: 3600e3, ISSUE_WINDOW_MS: 10 * 60e3, ALERT_REPEAT_MS: 6 * 3600e3, D_EXPIRY_WARN_MS: 24 * 3600e3, MAX_REQ_SCAN: 50, LOG_MAX_BYTES: 5 * 1024 * 1024 })
const iso = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z')
const isoMs = (ms) => new Date(ms).toISOString() // 위임서·승인 시각 형식(delegation.cjs tsOf: 밀리초 포함 정규형만)
const sha = (x) => crypto.createHash('sha256').update(x).digest('hex')
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/
// 발사 요청 거부 중 '같은 요청을 다시 처리해도 결과가 같은 것'(코드 L2 r1): 요청 내용·승인·원장 결합 불일치, 이미 발사·허가, 창 경과.
//   그 밖(release-backlog·정지·철회 차단·잠금 경합·읽기 오류 등)은 일시적일 수 있어 다음 주기에 다시 처리한다.
const REQ_PERMANENT = new Set(['req-parse', 'req-shape', 'req-form', 'approval-unknown', 'req-binding', 'permit-exists', 'dispatch-window-expired', 'approval-mismatch', 'fire-field', 'not-after-invalid', 'revoked', 'signal-not-owned', 'task-unknown', 'transition-denied', 'expired'])
const step = (name, f) => { try { const r = f(); return { step: name, ...(r && typeof r === 'object' && !Array.isArray(r) ? r : { result: r }) } } catch (e) { return { step: name, error: String(e && e.message || e).slice(0, 200) } } }

// 승인 v2 내용(서명 전). t = 원장 예약 작업, ev = 소비한 신호(TASK_COMPLETED 사건), pre = 선행 작업(원장), dv = 검증된 위임서
function buildApproval(c, t, ev, pre, dv, nowMs, nonce) {
  const sp = D.specFor(c.rp)
  const exp = Math.min(nowMs + LIMITS.APPROVAL_MS, Date.parse(dv.d.expires_at))
  return {
    approved_at: isoMs(nowMs), candidate_id: t.candidate_id, candidate_list_sha: t.list_sha, delegation_id: dv.d.delegation_id, delegation_sha: dv.sha,
    expires_at: isoMs(exp), issuer_seq: t.issuer_seq, key_fpr: dv.d.sub_key_fpr, kind: sp.kind, l2_policy: 'none', nonce, output_rel: D.outputRelFor(t.id, sp),
    predecessor_commit: ev.commit, predecessor_completed_at: ev.at, predecessor_end_uuid: pre.end_uuid, predecessor_task_id: ev.task_id, project: sp.project, repo: c.repo,
    request_id: t.id, route: sp.route, session_id: ev.session_id, signal_id: t.signal_id, spec_sha: D.specSha(sp), text_sha: sha(D.renderText(t.id, nonce, sp)),
  }
}

// 알림 중복 억제: 같은 키는 ALERT_REPEAT_MS 에 1번. 기록 파일 손상 = 빈 기록(알림이 한 번 더 가는 쪽이 안전).
const inflight = new Set() // 프로세스 단위(주기를 넘어 진행 중인 전송)
function alerter(stateDir, notify, now) {
  const f = path.join(stateDir, 'alerts.json')
  let seen = {}; try { seen = JSON.parse(fs.readFileSync(f, 'utf8')) || {} } catch (e) { seen = {} }
  const sent = []
  // 저장 직전 최신 파일과 병합(키별 최댓값) — 다른 주기의 늦게 끝난 전송이 서로의 기록을 덮지 않게(코드 L2 r2)
  const persist = () => {
    let cur = {}; try { cur = JSON.parse(fs.readFileSync(f, 'utf8')) || {} } catch (e) { cur = {} }
    for (const [k, v] of Object.entries(seen)) if (!(cur[k] >= v)) cur[k] = v
    for (const [k, v] of Object.entries(cur)) if (!(seen[k] >= v)) seen[k] = v
    try { fs.writeFileSync(f, JSON.stringify(cur)) } catch (e) { /* 다음 주기에 다시 보낸다 */ }
  }
  return {
    // 억제 시각은 전달이 확인된 뒤에만 기록한다(코드 L2 r1: 전송 실패를 성공으로 보면 정지 알림이 6시간 묻힌다).
    //   notify 가 Promise 를 돌려주면 결과가 true 일 때 기록·저장, 같은 키의 동시 전송은 진행 중 표시로 1건만.
    raise(key, msg) {
      const t = now(); if (inflight.has(key) || (seen[key] && t - seen[key] < LIMITS.ALERT_REPEAT_MS)) return
      let r; try { r = notify(msg) } catch (e) { return }
      if (r && typeof r.then === 'function') {
        inflight.add(key)
        r.then((ok) => { if (ok === true) { seen[key] = now(); persist() } }, () => {}).finally(() => inflight.delete(key))
        sent.push(key + ':sending'); return
      }
      if (r === true) { seen[key] = t; sent.push(key) }
    },
    flush() { persist(); return sent },
  }
}

// c(설정): { project, rp:{project,route}, repo(realpath), approvalDir, exDir, inbox, handoffRoot, area, stateDir, candDir, postDir, sendApprovalFile, target, author, rootFprFile }
//   Windows 배치(설계 2026-12-19 v0.3) = c.mirror(관리기 소유 bare 저장소) + c.claimsAck(관리기 ack 폴더)가 있을 때:
//   위임 폴더에서 git 을 실행하지 않는다 — 기준 = 미러 브랜치, 위임 폴더는 ref 파일만 읽음, 청구는 번들 수입·미러 전진 뒤에만 접수, 다음 신호 커밋 검증은 미러에서.
// deps: { ledger, subPriv, now(), head()→HEX40, transport?:{list,post,comments}, release?:release.cjs deps(증거 읽기), notify(msg)→bool, synthetic? }
function createManager(c, deps) {
  const now = deps.now || Date.now
  const L = deps.ledger
  const store = CD.createStore(c.candDir)
  const appDir = path.join(c.approvalDir, 'doc-one-v2')
  // 설계 v0.2 §2.1: 위임 전용 작업 폴더. repoRead = 관리기가 읽는 경로, repoSession = 위임 세션이 보는 경로(같은 폴더), branch = 위임 브랜치.
  const repoRead = c.repoRead || c.repo; const repoSession = c.repoSession || c.repo; const branch = c.branch || 'maia/doc-one'
  const winMode = typeof c.mirror === 'string' && !!c.mirror
  if (winMode && (typeof c.claimsAck !== 'string' || !c.claimsAck)) throw new Error('config-missing:claimsAck')
  const openNF = winMode ? (deps.openNoFollow || ROUTE.make(c.route, process.platform).openNoFollow) : null
  const mirrorTip = () => MI.tip(c.mirror, branch)
  const probe = deps.probe || (winMode ? PR.mirrorProbe(mirrorTip, openNF) : PR.repoProbe)
  const issuer = IS.createIssuer({ ledger: L, ex: c.exDir, project: c.project, subPriv: deps.subPriv, now, baseline: () => PR.baselineOf(repoRead, branch, probe) })
  if (issuer.reason) throw new Error('issuer:' + issuer.reason)
  const handledReq = new Set()
  const sp = D.specFor(c.rp)

  function loadDelegation() {
    const lv = D.loadV2(c.approvalDir, c.rootFprFile); if (lv.reason) return { ok: false, reason: lv.reason }
    const ck = L.checkpoint(); if (!ck.ok) return { ok: false, reason: 'checkpoint:' + ck.reason }
    const rev = X.verifyRevocations(lv.v2.revEntries, lv.v2.rootFpr, { seq: ck.seq, head: ck.head })
    const im = L.importRevocations(rev); if (!im.ok) return { ok: false, reason: 'rev:' + im.reason }
    const dv = X.verifyDelegation(lv.v2.delegationRaw, { rootFpr: lv.v2.rootFpr, rev, now: now() })
    if (!dv.ok) return { ok: false, reason: dv.reason }
    if (dv.d.project !== c.project || !dv.d.kinds.includes(sp.kind)) return { ok: false, reason: 'delegation-scope' }
    return dv
  }

  function signals() {
    return B.loadEvents(c.handoffRoot, c.area, c.project).events.filter((e) => e.kind === 'TASK_COMPLETED')
  }

  function candidatesStep(dv) {
    const st = L.snapshot().st; const out = []
    for (const ev of signals()) {
      const consumed = st.signals.has(ev.event_id)
      const due = CD.reissueDue({ signalAt: Date.parse(ev.at), consumed, lists: store.lists(ev.event_id), now: now() })
      if (due.act !== 'issue') continue
      const su = SU.fromLedger(L, { kind: sp.kind, now: now(), perDay: dv.d.max_tasks_per_day })
      if (!su.ok) { out.push({ signal_id: ev.event_id, status: 'supply-failed', reason: su.reason }); continue }
      if (su.subjects.length === 0) { out.push({ signal_id: ev.event_id, status: 'no-subject', reason: su.why }); continue }
      const occ = L.subjectRows(sp.kind); if (!occ.ok) { out.push({ signal_id: ev.event_id, status: 'supply-failed', reason: occ.reason }); continue }
      const taken = new Set(occ.rows.filter((r) => r.occupies).map((r) => r.subject_id))
      const m = CD.makeList({ signal_id: ev.event_id, dv, head: deps.head(), subjects: su.subjects, occupied: (k, sid) => taken.has(sid), now: now() })
      if (!m.list) { out.push({ signal_id: ev.event_id, status: 'list-failed', reason: m.reason }); continue }
      const sv = store.save(m.list, m.list_sha); if (!sv.ok) { out.push({ signal_id: ev.event_id, status: 'save-failed', reason: sv.reason }); continue }
      let post = { status: 'not-posted', reason: 'no-transport' }
      if (deps.transport) post = CP.postList({ list: m.list, list_sha: m.list_sha, dir: c.postDir, approvalFile: c.sendApprovalFile, target: c.target, transport: deps.transport, now: now() })
      out.push({ signal_id: ev.event_id, status: 'listed', list_sha: m.list_sha, post: post.status, reason: post.reason })
    }
    // 이미 보관했지만 게시되지 못한 최신 목록은 다음 주기에 다시 게시 시도(게시기가 중복·상한·재확인을 맡는다)
    if (deps.transport) {
      for (const ev of signals()) {
        if (st.signals.has(ev.event_id)) continue
        const ls = store.lists(ev.event_id); const last = ls[ls.length - 1]; if (!last || now() > Date.parse(last.expires_at)) continue
        const lsha = CD.listSha(last)
        if (out.some((x) => x.list_sha === lsha)) continue
        const p = CP.postList({ list: last, list_sha: lsha, dir: c.postDir, approvalFile: c.sendApprovalFile, target: c.target, transport: deps.transport, now: now() })
        if (p.status !== 'duplicate') out.push({ signal_id: ev.event_id, status: 'repost', list_sha: lsha, post: p.status, reason: p.reason })
      }
    }
    return { lists: out }
  }

  function returnsStep(dv) {
    if (!deps.transport) return { skipped: 'no-transport' }
    const comments = deps.transport.comments()
    const pr = CD.parseReturns(comments, { author: c.author })
    const acc = CD.acceptReturns(pr.returns, { store, ledger: L, dv, head: deps.head(), taskIdFor: CD.taskIdFor(c.project), now: now() })
    return { accepted: acc.filter((a) => a.status !== 'already') }
  }

  function issueStep(dv) {
    const st = L.snapshot().st; const out = []
    const evs = new Map(signals().map((e) => [e.event_id, e]))
    for (const t of st.tasks.values()) {
      if (t.state !== 'reserved') continue
      const ev = evs.get(t.signal_id); if (!ev) { out.push({ task_id: t.id, status: 'hold', reason: 'signal-event-missing' }); continue }
      if (!t.list_sha || !t.candidate_id || !Number.isSafeInteger(t.issuer_seq)) { out.push({ task_id: t.id, status: 'hold', reason: 'reserve-binding-missing' }); continue }
      if (t.subject.split('\u0000')[0] !== sp.kind) { out.push({ task_id: t.id, status: 'hold', reason: 'kind-mismatch' }); continue }
      // 예약 당시 위임서·하위 키 = 지금 위임서(코드 L2 r1 BLOCKER: 교체 뒤 옛 예약을 새 위임서로 발급하면 수량·철회 결합이 어긋난다)
      if (t.delegation_id !== dv.d.delegation_id || t.sub_key_fpr !== dv.d.sub_key_fpr) { out.push({ task_id: t.id, status: 'hold', reason: 'delegation-changed' }); continue }
      // §2.11-7·4: 발급 ≤ 반환 수용 + 10분. 넘기면 발급하지 않는다(예약은 원장 만료 쓸기로 정리)
      const T = now() // 창 검사·approved_at·자기 검증에 같은 시각(코드 L2 r2: 검사 뒤 시각이 흘러 서명 시각이 창을 넘지 않게)
      if (!(T - t.at <= LIMITS.ISSUE_WINDOW_MS)) { out.push({ task_id: t.id, status: 'hold', reason: 'issue-window-passed' }); continue }
      const pre = st.tasks.get(ev.task_id)
      if (!pre || pre.state !== 'done' || !pre.end_uuid || pre.session_id !== ev.session_id) { out.push({ task_id: t.id, status: 'hold', reason: 'predecessor-unbound' }); continue }
      const f = path.join(appDir, t.id + '.json'); if (fs.existsSync(f)) { out.push({ task_id: t.id, status: 'hold', reason: 'approval-file-exists' }); continue }
      const nonce = crypto.randomBytes(6).toString('hex')
      const a = X.signApproval(buildApproval(c, t, ev, pre, dv, T, nonce), deps.subPriv)
      const raw = X.toJson(X.A_FIELDS, a)
      const self = X.verifyApproval(raw, dv, { now: T, repo: c.repo }) // 발급 전 자기 검증 — 채널이 거부할 승인은 원장에 올리지 않는다
      if (!self.ok) { out.push({ task_id: t.id, status: 'refused', reason: 'self-verify:' + self.reason }); continue }
      const is = L.issue(t.id, self.sha, a.expires_at); if (!is.ok) { out.push({ task_id: t.id, status: 'refused', reason: is.reason }); continue }
      try {
        fs.mkdirSync(appDir, { recursive: true, mode: 0o700 })
        if (!IS.publishExclusive(f, raw)) { out.push({ task_id: t.id, status: 'issued-unpublished', reason: 'exists' }); continue }
      } catch (e) { out.push({ task_id: t.id, status: 'issued-unpublished', reason: 'approval-unwritable' }); continue }
      out.push({ task_id: t.id, status: 'issued', approval_sha: self.sha })
    }
    return { issued: out }
  }

  function requestsStep(dv) {
    const P = issuer.paths; let names = []
    try { names = fs.readdirSync(P.requests).filter((n) => n.endsWith('.json')).sort() } catch (e) { return { requests: [] } }
    const out = []; let worked = 0
    for (const n of names) {
      if (worked >= LIMITS.MAX_REQ_SCAN) break // 상한은 '실제로 처리한 요청' 수(코드 L2 r1: 처리한 파일이 앞을 막지 않게)
      const id = n.slice(0, -5); if (!ID_RE.test(id)) continue
      const rb = SR.readBounded(path.join(P.requests, n), IS.LIMITS.MAX_REQ_BYTES, openNF || undefined); if (rb.raw === undefined) continue; const raw = rb.raw // AI 영역(v0.3 코드 L2 r1)
      const key = id + ':' + sha(raw); if (handledReq.has(key)) continue
      if (fs.existsSync(path.join(P.permits, id + '.json'))) { handledReq.add(key); continue }
      // 승인 파일: 없음 = approval-unknown(영구), 읽기·해석 오류 = 일시적(처리 표시 없이 다음 주기 재시도 — 코드 L2 r2)
      let appr = null; let unreadable = false
      try { appr = JSON.parse(fs.readFileSync(path.join(appDir, id + '.json'), 'utf8')) } catch (e) { if (e.code !== 'ENOENT') unreadable = true }
      if (unreadable) { worked++; out.push({ task_id: id, status: 'held', reason: 'approval-unreadable' }); continue }
      const r = issuer.handleRequest(raw, appr, dv.d.delegation_id); worked++
      if (r.ok || r.fired || REQ_PERMANENT.has(r.reason)) handledReq.add(key)
      out.push({ task_id: id, ...(r.ok ? { status: 'permitted', permit_id: r.permit_id } : { status: 'refused', reason: r.reason }) })
    }
    return { requests: out }
  }

  // 완료 판정(설계 v0.2 §2.2) + 영수증 게시(§2.3). evidenceVerified(U10 최종 PASS) 전에는 shadow 만.
  const P = IS.exPaths(c.exDir)
  function receiptOut(id, raw) {
    // 보관본(청구 접수 뒤 이동)은 존재가 아니라 내용으로 판정(코드 L2 r1): 같은 바이트 = archived, 다르거나 못 읽음 = 경보·재게시 안 함
    const af = path.join(P.receipts, 'done', id + '.json')
    if (fs.existsSync(af)) { let cur; try { cur = fs.readFileSync(af, 'utf8') } catch (e) { return 'archived-unreadable' } return cur === raw ? 'archived' : 'exists-different' }
    const f = path.join(P.receipts, id + '.json')
    try { if (IS.publishExclusive(f, raw)) return 'published' } catch (e) { return 'unwritable' }
    let cur; try { cur = fs.readFileSync(f, 'utf8') } catch (e) { return 'unreadable' }
    return cur === raw ? 'exists-same' : 'exists-different'
  }
  function archiveReceipt(id) {
    const src = path.join(P.receipts, id + '.json'); let raw; try { raw = fs.readFileSync(src, 'utf8') } catch (e) { return }
    try { const dst = path.join(P.receipts, 'done', id + '.json'); if (IS.publishExclusive(dst, raw) || fs.readFileSync(dst, 'utf8') === raw) fs.unlinkSync(src) } catch (e) { /* 다음 주기 */ }
  }
  const readTranscript = deps.readTranscript || ((sid) => (c.txDir ? PR.readTranscriptStrict(path.join(c.txDir, sid + '.jsonl'), openNF) : { err: 'txdir-missing' }))
  // 청구 접수 전 확인(Windows 배치): 원장 완료 작업의 영수증과 청구가 맞고, 번들을 미러로 수입·검증·CAS 전진했을 때만 접수
  const acceptClaim = winMode ? MI.acceptFor({ ledger: L, project: c.project, mirror: c.mirror, branch, inbox: c.inbox, stateDir: c.stateDir, openNoFollow: openNF }) : null
  const subFpr = crypto.createHash('sha256').update(crypto.createPublicKey(deps.subPriv).export({ type: 'spki', format: 'der' })).digest('hex')
  function progressStep() {
    return PR.tick({ ledger: L, c: { project: c.project, repoRead, repoSession, branch, stateDir: c.stateDir, evidenceVerified: c.evidenceVerified === true }, rp: deps.sessionRp || c.sessionRp, now, readTranscript, probe, openNoFollow: openNF || undefined,
      readApproval: (id) => JSON.parse(fs.readFileSync(path.join(appDir, id + '.json'), 'utf8')), digest: (a) => X.digest(X.DOMAIN.aDigest, X.A_FIELDS, a), receiptOut, subPriv: deps.subPriv, subFpr })
  }

  function tick() {
    const results = []; const al = alerter(c.stateDir, deps.notify || (() => false), now)
    const dvR = step('delegation', () => loadDelegation()); const dv = dvR.ok === true ? dvR : null
    results.push(dv ? { step: 'delegation', ok: true, delegation_id: dv.d.delegation_id, expires_at: dv.d.expires_at } : dvR)
    if (!dv) al.raise('delegation-invalid:' + (dvR.reason || dvR.error), `MAIA 관리기(${c.project}): 위임서를 쓸 수 없습니다(${dvR.reason || dvR.error}). 새 작업 발급을 멈췄습니다.`)
    else if (Date.parse(dv.d.expires_at) - now() < LIMITS.D_EXPIRY_WARN_MS) al.raise('delegation-expiring:' + dv.d.delegation_id, `MAIA 관리기(${c.project}): 위임서가 ${dv.d.expires_at} 에 만료됩니다. 만료되면 조용히 멈춥니다 — 갱신 서명이 필요합니다.`)
    results.push(step('sweep', () => L.sweep()))
    const pg = step('progress', () => progressStep()); results.push(pg)
    for (const a of pg.alerts || []) al.raise(a.key, a.msg)
    for (const r of pg.results || []) {
      if (r.receipt === 'key-rotated' || r.receipt === 'archived-unreadable') al.raise('receipt-' + r.receipt + ':' + r.task_id, `MAIA 관리기(${c.project}): 작업 ${r.task_id} 영수증을 다시 낼 수 없습니다(${r.receipt}). 확인 필요.`)
      if (r.receipt === 'exists-different') al.raise('receipt-conflict:' + r.task_id, `MAIA 관리기(${c.project}): 작업 ${r.task_id} 영수증 파일이 원장과 다릅니다. 교환 폴더 변조 가능성 — 확인 필요.`)
      if (r.hold === 'baseline-missing') al.raise('baseline-missing:' + r.task_id, `MAIA 관리기(${c.project}): 작업 ${r.task_id} 에 발사 기준이 없어 완료를 판정할 수 없습니다.`)
      if (r.reason && /^(done|fail|delivered|started):/.test(r.reason)) al.raise('progress-apply:' + r.task_id, `MAIA 관리기(${c.project}): 작업 ${r.task_id} 진행 기록 실패(${r.reason}).`)
    }
    const ib = step('inbox', () => ({ received: winMode ? I.receiveTick({ inbox: c.inbox, ackDir: c.claimsAck, accept: acceptClaim, openNoFollow: openNF, ledger: L, now }) : I.receiveTick({ inbox: c.inbox, ledger: L, now }) })); results.push(ib)
    // 접수 보류·충돌·거부는 사람 확인 대상(v0.3 코드 L2 r1): 사유 코드와 인계 ID 만 알린다(내용 반사 없음). 같은 키는 알림기가 6시간 억제.
    for (const a of claimAlerts(c.project, ib.received)) al.raise(a.key, a.msg)
    results.push(deps.release ? step('release', () => ({ released: RL.releaseTick(L, { ...deps.release, exDir: c.exDir, now, publish: () => issuer.publishState() }) })) : { step: 'release', skipped: 'evidence-readers-missing' })
    const nc = step('nextcycle', () => NC.convertDone({ ledger: L, inbox: c.inbox, handoffRoot: c.handoffRoot, area: c.area, project: c.project, repoDir: winMode ? c.mirror : repoRead, openNoFollow: openNF || undefined, synthetic: !!deps.synthetic, stateDir: c.stateDir })); results.push(nc)
    // 신호가 된(또는 이미 된) 작업의 영수증은 receipts/done/ 으로(삭제 없음) — 커밋기가 다시 보지 않게. 실패 = 다음 주기(커밋기는 청구 존재로 이미 건너뛴다).
    for (const x of [...(nc.written || []), ...(nc.duplicate || [])]) archiveReceipt(x.task_id)
    if (dv) {
      results.push(step('candidates', () => candidatesStep(dv)))
      results.push(step('returns', () => returnsStep(dv)))
      results.push(step('issue', () => issueStep(dv)))
      results.push(step('requests', () => requestsStep(dv)))
    }
    results.push(step('publish', () => issuer.publishState()))
    // 알림: 정지·회수 멈춤·해제 적체·시계 후퇴
    const sv = step('state', () => L.stateView())
    if (sv.halted) al.raise('halted', `MAIA 관리기(${c.project}): 원장이 정지 상태입니다. 원인 확인 후 재개 명령이 필요합니다.`)
    if (Array.isArray(sv.active) && sv.active.length >= 4) al.raise('release-backlog', `MAIA 관리기(${c.project}): 해제되지 않은 작업이 4건이라 새 발사를 거부합니다.`)
    const flat = JSON.stringify(results)
    if (flat.includes('recover-stuck')) al.raise('recover-stuck', `MAIA 관리기(${c.project}): 원장 잠금 회수 흔적이 남아 멈췄습니다(recover-stuck). 대표님 명령 clearStuckRecover 로만 풀립니다.`)
    if (flat.includes('clock-rollback')) al.raise('clock-rollback', `MAIA 관리기(${c.project}): 시계가 뒤로 갔습니다. 상태 게시를 멈췄습니다 — 시계 확인이 필요합니다.`)
    return { at: iso(now()), results, alerts: al.flush() }
  }

  return { tick, loadDelegation, receiptOut, acceptClaim, mirrorTip, winMode, buildApproval: (t, ev, pre, dv, ms, nonce) => buildApproval(c, t, ev, pre, dv, ms, nonce) }
}

// 접수 결과 중 사람 확인 대상 → 알림(키·문구). 사유 코드와 인계 ID 만(내용 반사 없음).
const CLAIM_ALERT = new Set(['hold', 'conflict-marked', 'conflict', 'rejected', 'too-large', 'unreadable', 'not-file', 'inbox-unreadable', 'reject-record-failed', 'ledger-failed'])
function claimAlerts(project, received) {
  return (received || []).filter((x) => CLAIM_ALERT.has(x.status)).map((x) => ({ key: 'claim-' + x.status + ':' + (x.id || x.name || 'inbox') + ':' + (x.reason || ''), msg: `MAIA 관리기(${project}): 인계 청구 ${x.id || x.name || '(폴더)'} 접수 보류(${x.status}${x.reason ? ' ' + x.reason : ''}). 다음 신호가 멈춰 있습니다.` }))
}

// 텔레그램 알림(기존 MAIA 알림 설정 형식 {telegram_token, chat_id}). 설정이 없거나 읽기 실패 = 보내지 않음(false → 다음 주기 재시도).
// 반환 Promise<bool> — HTTP 2xx 일 때만 true(오류·시간 초과·비2xx = false, 억제 기록 없음).
function telegramNotifier(cfgFile, opts) {
  opts = opts || {}
  return (msg) => {
    if (opts.dry) { (opts.log || console.log)('[DRY] telegram: ' + msg); return true }
    let cfg; try { cfg = JSON.parse(fs.readFileSync(cfgFile, 'utf8')) } catch (e) { return false }
    if (!cfg.telegram_token || !cfg.chat_id) return false
    const body = JSON.stringify({ chat_id: String(cfg.chat_id), text: msg })
    return new Promise((resolve) => {
      const req = (opts.request || https.request)({ hostname: 'api.telegram.org', path: `/bot${cfg.telegram_token}/sendMessage`, method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) }, timeout: 15000 },
        (res) => { res.resume(); resolve(res.statusCode >= 200 && res.statusCode < 300) }) // 2xx 만 전달 확인
      req.on('error', () => resolve(false)); req.on('timeout', () => { req.destroy(); resolve(false) }); req.end(body)
    })
  }
}

// ---------------- 상주 실행 ----------------
function readConfig(file) {
  const c = JSON.parse(fs.readFileSync(file, 'utf8'))
  for (const k of ['project', 'route', 'repo', 'ledgerDir', 'approvalDir', 'exDir', 'inbox', 'handoffRoot', 'area', 'stateDir', 'candDir', 'postDir', 'sendApprovalFile', 'author', 'subKeyFile', 'alertCfg']) if (typeof c[k] !== 'string' || !c[k]) throw new Error('config-missing:' + k)
  for (const k of ['mirror', 'claimsAck', 'txDir']) if (k in c && (typeof c[k] !== 'string' || !c[k])) throw new Error('config-invalid:' + k)
  c.rp = { project: c.project, route: c.route }; c.repo = fs.realpathSync(c.repo); c.target = CP.TARGET
  return c
}
function appendLog(stateDir, rec) {
  const f = path.join(stateDir, 'manager.log')
  try { if (fs.statSync(f).size > LIMITS.LOG_MAX_BYTES) fs.renameSync(f, f + '.1') } catch (e) { /* 없음 */ }
  try { fs.appendFileSync(f, JSON.stringify(rec) + '\n') } catch (e) { /* 기록 실패는 동작에 영향 없음 */ }
}
function gitHead(repo) {
  const r = require('child_process').spawnSync('git', ['-C', repo, 'rev-parse', 'HEAD'], { encoding: 'utf8', windowsHide: true })
  const h = (r.stdout || '').trim(); if (!/^[0-9a-f]{40}$/.test(h)) throw new Error('head-unreadable'); return h
}
// 하위 키(U21): *.dpapi = maia-issuer 계정 DPAPI(CurrentUser) 로 보호한 PKCS#8 PEM. powershell 이 파일을 직접 읽어 평문을 stdout 파이프로만 넘긴다
//   (명령줄 인자에 암호문·평문 없음, 설계 v0.3 §5-7). 그 밖의 확장자 = PEM 파일(시험·이전 호환).
const PS_EXE = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe'
const PS_UNPROTECT = "$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.Security; $b=[IO.File]::ReadAllBytes($env:MAIA_SUBKEY_FILE); $p=[Security.Cryptography.ProtectedData]::Unprotect($b,$null,'CurrentUser'); $o=[Console]::OpenStandardOutput(); $o.Write($p,0,$p.Length); $o.Flush()"
const PS_PROTECT = "$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.Security; $i=[Console]::OpenStandardInput(); $m=New-Object IO.MemoryStream; $i.CopyTo($m); $p=[Security.Cryptography.ProtectedData]::Protect($m.ToArray(),$null,'CurrentUser'); [IO.File]::WriteAllBytes($env:MAIA_SUBKEY_FILE,$p)"
function loadSubKey(file) {
  if (!/\.dpapi$/i.test(file)) return crypto.createPrivateKey(fs.readFileSync(file))
  const r = require('child_process').spawnSync(PS_EXE, ['-NoProfile', '-NonInteractive', '-Command', PS_UNPROTECT], { env: { ...process.env, MAIA_SUBKEY_FILE: file }, windowsHide: true, maxBuffer: 1 << 16, timeout: 30000 })
  if (r.status !== 0 || !r.stdout || !r.stdout.length) throw new Error('subkey-unprotect')
  try { return crypto.createPrivateKey(r.stdout) } finally { r.stdout.fill(0) }
}
// maia-issuer 계정으로 1회: 새 Ed25519 하위 키를 만들어 DPAPI 로 보호해 저장(배타 — 이미 있으면 거부), 위임서에 넣을 sub_key_spki·sub_key_fpr 만 출력.
function provisionSubKey(file) {
  if (fs.existsSync(file)) throw new Error('subkey-exists')
  const kp = crypto.generateKeyPairSync('ed25519'); const pem = Buffer.from(kp.privateKey.export({ type: 'pkcs8', format: 'pem' }))
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const r = require('child_process').spawnSync(PS_EXE, ['-NoProfile', '-NonInteractive', '-Command', PS_PROTECT], { env: { ...process.env, MAIA_SUBKEY_FILE: file }, input: pem, windowsHide: true, timeout: 30000 })
  pem.fill(0)
  if (r.status !== 0 || !fs.existsSync(file)) throw new Error('subkey-protect')
  const spki = kp.publicKey.export({ type: 'spki', format: 'der' })
  const back = loadSubKey(file) // 되읽기 확인
  if (!crypto.createPublicKey(back).export({ type: 'spki', format: 'der' }).equals(spki)) throw new Error('subkey-roundtrip')
  return { sub_key_spki: spki.toString('base64'), sub_key_fpr: crypto.createHash('sha256').update(spki).digest('hex') }
}
function run(cfgFile, opts) {
  opts = opts || {}
  const c = readConfig(cfgFile)
  fs.mkdirSync(c.stateDir, { recursive: true, mode: 0o700 })
  const release = LF.acquire(path.join(c.stateDir, 'manager.lock'))
  if (!release) { console.error('already-running'); process.exitCode = 3; return null }
  const subPriv = loadSubKey(c.subKeyFile)
  const ledger = LG.openLedger(c.ledgerDir)
  const notify = telegramNotifier(c.alertCfg, { dry: !!process.env.MAIA_MANAGER_DRY })
  const head = c.mirror ? () => { const t = MI.tip(c.mirror, c.branch || 'maia/doc-one'); if (!t.head) throw new Error('head-unreadable'); return t.head } : () => gitHead(c.repo)
  const m = createManager(c, { ledger, subPriv, head, notify })
  const once = () => { const r = m.tick(); appendLog(c.stateDir, r); return r }
  if (opts.once) { const r = once(); release(); return r }
  const iv = setInterval(once, LIMITS.TICK_MS); once()
  const stop = () => { clearInterval(iv); try { release() } catch (e) { /* 이미 해제 */ } process.exit(0) }
  process.on('SIGINT', stop); process.on('SIGTERM', stop)
  return { stop }
}

// 예약 작업 등록 문구(대표님이 관리자 PowerShell 에서 실행). 이 함수는 문구만 만든다 — 계정 비밀번호는 실행 시 대표님이 입력.
function installScript(o) {
  const q = (s) => "'" + String(s).replace(/'/g, "''") + "'"
  return [
    '# MAIA 관리기 상주 등록 — 관리자 PowerShell. maia-issuer 비밀번호를 묻습니다(저장되는 곳은 Windows 작업 스케줄러뿐).',
    `$cred = Get-Credential -UserName "$env:COMPUTERNAME\\maia-issuer" -Message 'maia-issuer 비밀번호'`,
    `$a = New-ScheduledTaskAction -Execute ${q(o.node)} -Argument ${q('"' + o.script + '" --run "' + o.config + '"')} -WorkingDirectory ${q(path.win32.dirname(o.script))}`,
    '$t = New-ScheduledTaskTrigger -AtStartup',
    '$s = New-ScheduledTaskSettingsSet -StartWhenAvailable -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew',
    `Register-ScheduledTask -TaskName ${q('MAIA-Manager-' + o.project)} -Action $a -Trigger $t -Settings $s -User $cred.UserName -Password $cred.GetNetworkCredential().Password -RunLevel Limited`,
    `Start-ScheduledTask -TaskName ${q('MAIA-Manager-' + o.project)}`,
    `# 되돌리기: Unregister-ScheduledTask -TaskName ${q('MAIA-Manager-' + o.project)} -Confirm:$false`,
  ].join('\n')
}

module.exports = { createManager, buildApproval, telegramNotifier, installScript, readConfig, run, loadSubKey, provisionSubKey, claimAlerts, LIMITS }

if (require.main === module) {
  const a = process.argv.slice(2)
  if (a[0] === '--run' && a[1]) run(a[1])
  else if (a[0] === '--once' && a[1]) console.log(JSON.stringify(run(a[1], { once: true }), null, 1))
  else if (a[0] === '--print-install' && a.length === 5) console.log(installScript({ project: a[1], node: a[2], script: a[3], config: a[4] }))
  else { console.error('사용: --run <설정.json> | --once <설정.json> | --print-install <PROJECT> <node.exe> <manager.cjs> <설정.json>'); process.exitCode = 2 }
}
