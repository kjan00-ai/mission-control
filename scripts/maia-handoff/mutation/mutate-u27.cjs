'use strict'
// MAIA-A4 U27(사양 v0.7 §2.5A) 표적 변이: doc-one.cjs(허가 관문·소비·이중 방어·훅 판정표)·doc-one-gate.cjs·permit.cjs·issuer.cjs.
// 실행: node scripts/maia-handoff/mutation/mutate-u27.cjs scripts/maia-handoff [동시 실행 수=4]   (WSL 전용 — MC 경로는 WSL 고정)
// 기대값(2026-12-16): 검출 42/42. r1 전체 35/42 → 생존 7종을 시험으로 고정 후 그 7종 재실행 7/7.
// 방식: mutate-a4-v2 와 같음(사본 → 한 곳 치환 → 관련 시험 → 실패면 검출, 대조군 실패면 중단). doc-one 시험이 2분대라 병렬 실행.
const fs = require('fs'), path = require('path'), os = require('os'), { spawn } = require('child_process')
const SRC = path.resolve(process.argv[2]); const PAR = Number(process.argv[3]) || 4
const ONLY = process.env.MUT_ONLY ? process.env.MUT_ONLY.split('|') : null // 일부만 재실행(이름 목록)
const TESTS = ['doc-one.test.cjs', 'issuer.test.cjs', 'permit.test.cjs']
const M = [
  // doc-one.cjs — 채널 측
  ['doc-one.cjs', '허가 관문 우회', "    if (V2) { pg = permitGate(o, id, a, r, nowMs); if (pg.status) return pg } // §2.5A-C: 관리기 허가 없이는 주입하지 않는다", ''],
  ['doc-one.cjs', '소비 기록 재읽기 대조 제거', "const back = readJ(path.join(dp.fired, n)); if (!back || back.permit_id !== permit.permit_id || back.permit_sha !== psha) return { status: 'stopped', ...stopRec(o, id, 'consume-record-mismatch', t1) }", ''],
  ['doc-one.cjs', '발사 직전 허가 시한 재확인 제거', "if (!(t1 < Date.parse(permit.not_after))) { report(o, id, permit.permit_id, 'stopped', 'permit-expired', t1); return { status: 'stopped', ...stopRec(o, id, 'permit-expired', t1) } }", ''],
  ['doc-one.cjs', '전사 표지 이중 방어 제거', "if (markerSeen(tx2.entries, a.session_id, handoffMarker(id, a.nonce))) return { status: 'stopped', ...stopRec(o, id, 'marker-already-present', t1) }", ''],
  ['doc-one.cjs', '미결 요청 결합 확인 제거', "if (!isObj(want) || want.task_id !== id || want.approval_sha !== r.sha || want.session_id !== a.session_id) return { status: 'stopped', ...stopRec(o, id, 'request-mismatch', nowMs) }", ''],
  ['doc-one.cjs', '철회 체크포인트 앞섬 보류 제거', "const up = raiseRev(cp, r.rev, pv.p.rev_seq, pv.p.rev_head); if (up.reason) return { status: 'held', reason: up.reason, request_id: id }", "const up = raiseRev(cp, r.rev, pv.p.rev_seq, pv.p.rev_head); if (up.reason) return { permit: pv.p, psha: pv.sha }"],
  ['doc-one.cjs', '체크포인트 머리 대조 제거', ' || rev.heads[seq] !== head) return { reason: \'revocations-behind\' }', ") return { reason: 'revocations-behind' }"],
  ['doc-one.cjs', '교환 폴더 없음 허용', "if (!o.a4 || typeof o.a4.exDir !== 'string' || !path.isAbsolute(o.a4.exDir)) return { status: 'held', reason: 'a4-exchange-missing', request_id: id }", "if (!o.a4) return { status: 'held', reason: 'a4-exchange-missing', request_id: id }"],
  // doc-one.cjs — 훅 판정표
  ['doc-one.cjs', '훅 세션 불명 허용', "if (typeof sessionId !== 'string' || sessionId === '') return deny('session-unknown', 0)", ''],
  ['doc-one.cjs', '훅 1행 손상 기록 무시', "const d = readJ(path.join(dp.fired, n)); if (!isObj(d)) return deny('consume-record-unparsable', 1)", "const d = readJ(path.join(dp.fired, n)); if (!isObj(d)) continue"],
  ['doc-one.cjs', '훅 2행 소비 기록 무시', "if (mine.length === 0 && (!sv || act.length === 0))", "if (!sv || act.length === 0)"],
  ['doc-one.cjs', '훅 3행 게시 무효 허용', "if (!sv) return deny('state-' + gs.reason, 3)", "if (!sv) return { allow: true, row: 3 }"],
  ['doc-one.cjs', '훅 4행 발사 전 게시 허용', "if (mine.some((d) => sv.s.ledger_seq < d.fired_seq)) return deny('state-before-fire', 4)", ''],
  ['doc-one.cjs', '훅 6행 승인 해시 대조 제거', "if (rec && rec.approval_sha !== e.approval_sha) return deny('source-mismatch', 6)", ''],
  ['doc-one.cjs', '훅 7행 정지 무시', "if (sv.s.halted === 'yes') return deny('halted', 7)", ''],
  ['doc-one.cjs', '훅 8행 실패 상태 무시', "if (e.state === 'failed' || e.state === 'expired' || stopped)", 'if (stopped)'],
  ['doc-one.cjs', '훅 8행 채널 정지 무시', "if (e.state === 'failed' || e.state === 'expired' || stopped)", "if (e.state === 'failed' || e.state === 'expired')"],
  ['doc-one.cjs', '훅 9행 경계 대신 전부 허용', "const g = allowGate(o, rec, toolUse, repoReal); return g.ok ?", "const g = { ok: true }; return g.ok ?"],
  ['doc-one.cjs', '탐침 세션 미전달', "input: JSON.stringify({ session_id: 'maia-boundary-probe', ...payload })", 'input: JSON.stringify(payload)'],
  ['doc-one-gate.cjs', '훅 인자 짝 검사 제거', "  if ((ex === undefined) !== (appr === undefined) || (ex !== undefined && (!path.isAbsolute(ex) || !path.isAbsolute(appr)))) throw new Error('gate-args')", ''],
  ['doc-one-gate.cjs', '훅 session_id 미전달', ', process.env.MAIA_DOC_ONE_PROBE || null, p && p.session_id)', ', process.env.MAIA_DOC_ONE_PROBE || null)'],
  // 코드 L2 r1 반영분
  ['doc-one.cjs', '세션 필터 전 모양 검사 제거', "if (d.decision !== 'fire' || typeof d.session_id !== 'string' || d.request_id !== n.slice(0, -5)) return deny('consume-record-invalid', 1)", "if (d.decision !== 'fire' && d.session_id === sessionId) return deny('consume-record-invalid', 1)"],
  ['doc-one.cjs', '허용 목록 지문 대조 제거', "if (typeof rec.allow_sha !== 'string' || sha(raw) !== rec.allow_sha) return { ok: false, reason: 'allowlist-mismatch' }", ''],
  ['doc-one.cjs', '9행 허용 목록 대신 옛 경계 함수', "const g = allowGate(o, rec, toolUse, repoReal); return g.ok ?", "const g = { ok: toolInBoundary(toolUse, RP.P.join(repoReal, outputRelFor(e.task_id)), repoReal) }; return g.ok ?"],
  ['doc-one.cjs', '9행 소비 기록 없음 허용', "if (!rec) return deny('allowlist-missing', 9)", "if (!rec) return within(e.task_id)"],
  ['doc-one.cjs', '체크포인트 병합 없이 덮어쓰기', "const m = cur ? { ...cur } : { ...cp }", "const m = { ...cp }"],
  ['doc-one.cjs', '체크포인트 분기 머리 허용', " else if (cp.rev_seq === cur.rev_seq && cp.rev_head !== cur.rev_head) return false // 같은 seq 다른 머리 = 분기", ''],
  ['doc-one.cjs', '게시 철회 머리 체인 대조 제거', "if (sv.s.rev_seq >= rev.heads.length || rev.heads[sv.s.rev_seq] !== sv.s.rev_head) return { reason: 'state-rev-mismatch' }", ''],
  ['doc-one.cjs', '훅 관측 최고값 미기록', "writeCheckpoint(o.base, { rev_seq: cp ? cp.rev_seq : 0, rev_head: cp ? cp.rev_head : X.GENESIS, ledger_seq: sv.s.ledger_seq, pub_n: sv.s.pub_n })", "void 0"],
  // permit.cjs
  ['permit.cjs', '허가 결합 검사 제거', "for (const k of ['task_id', 'approval_sha', 'session_id', 'signal_id', 'req_nonce']) if (typeof want[k] !== 'string' || p[k] !== want[k]) return no('p-binding:' + k)", ''],
  ['permit.cjs', '허가 만료 허용', "if (now >= na) return no('p-expired')", ''],
  ['permit.cjs', '허가 2분 상한 제거', ' || na - is > LIMITS.PERMIT_MAX_MS) return no(\'p-time\')', ") return no('p-time')"],
  ['permit.cjs', '게시 신선도 제거', "if (now > nb + LIMITS.SKEW_MS) return no('s-stale')", ''],
  ['permit.cjs', '게시 후퇴 검사 제거', "if (minPub && (s.ledger_seq < minPub.ledger_seq || (s.ledger_seq === minPub.ledger_seq && s.pub_n < minPub.pub_n))) return no('s-rollback')", ''],
  ['permit.cjs', '게시 프로젝트 검사 제거', "if (s.project !== dv.d.project) return no('s-project')", ''],
  ['permit.cjs', '게시 서명 검사 제거', "if (!SIG_RE.test(s.sig) || !crypto.verify(null, X.canon(DOMAIN.sSig, S_FIELDS, s), dv.subKey, Buffer.from(s.sig, 'base64'))) return no('s-sig-invalid')", ''],
  // issuer.cjs
  ['issuer.cjs', '발사 전 상태 게시 생략', "    const ps = publishState(); if (!ps.ok) return { reason: 'state-' + ps.reason, fired: true } // 줄은 이미 있음 — 허가는 내지 않는다(미주입 → 시간 초과)", ''],
  ['issuer.cjs', '전달 창(승인+20분) 무시', 'Date.parse(approval.approved_at) + LIMITS.DISPATCH_MS, ', ''],
  ['issuer.cjs', '시계 후퇴 게시 허용', "if (t < lastAt) return { ok: false, reason: 'clock-rollback' } // 시계 후퇴 = 게시 중단(§2.5A-B3)", ''],
  ['issuer.cjs', '요청 세션·신호 결합 제거', "if (approval.session_id !== q.session_id || approval.signal_id !== q.signal_id) return { reason: 'req-binding' }", ''],
  ['issuer.cjs', '미게시 판정 ACL 게이트 제거', "if (aclVerified !== true) return { reason: 'acl-unverified' }", ''],
  ['issuer.cjs', '시작 pub-epoch 생략', "const ep = o.ledger.pubEpoch(); if (!ep.ok) return { reason: 'pub-epoch-failed:' + ep.reason }", ''],
].filter((m) => !ONLY || ONLY.includes(m[1]))
function runCopy(file, text) {
  return new Promise((resolve) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'u27m-')); const wd = path.join(root, 'maia-handoff')
    fs.cpSync(SRC, wd, { recursive: true, filter: (s) => !s.includes(path.sep + 'mutation') })
    fs.cpSync(path.join(SRC, '..', 'mc-channel-proof'), path.join(root, 'mc-channel-proof'), { recursive: true })
    if (file) fs.writeFileSync(path.join(wd, file), text)
    const ch = spawn(process.execPath, ['--test', ...TESTS], { cwd: wd, stdio: 'ignore' })
    const timer = setTimeout(() => ch.kill('SIGKILL'), 600000)
    ch.on('close', (code, sig) => { clearTimeout(timer); fs.rmSync(root, { recursive: true, force: true }); resolve({ status: code, timeout: sig === 'SIGKILL' }) })
  })
}
;(async () => {
  const ctl = await runCopy(null); if (ctl.timeout || ctl.status !== 0) { console.log('대조군 실패 — 변이 결과 무효, 중단'); process.exit(2) }
  const origs = {}; let killed = 0; const survived = []; let i = 0
  async function worker() {
    while (i < M.length) {
      const [file, name, a, b] = M[i++]
      const orig = origs[file] || (origs[file] = fs.readFileSync(path.join(SRC, file), 'utf8'))
      if (orig.split(a).length !== 2) { survived.push(name + '(적용불가)'); continue }
      const r = await runCopy(file, orig.replace(a, b))
      if (r.timeout) survived.push(name + '(시간초과)'); else if (r.status !== 0) killed++; else survived.push(name)
    }
  }
  await Promise.all(Array.from({ length: PAR }, worker))
  console.log(`검출 ${killed}/${M.length}`); console.log('생존: ' + survived.join(' | '))
})()
