'use strict'
// MAIA-A4 4단계(사양 v0.6 §2.11·U1) 표적 변이: delegation.cjs·doc-one.cjs·channel-delivery.cjs 의 v2 검사·결선.
// 실행: node scripts/maia-handoff/mutation/mutate-a4-v2.cjs scripts/maia-handoff   (WSL 전용 — MC 경로는 WSL 고정)
// 기대값(2026-12-16): 검출 41/41(생존 0). 처음 40개 중 39 검출·1 적용불가(대상 문구 변경) → 대상 정정·mainOptions 변이 추가.
// 방식: scripts/maia-handoff 전체를 임시 폴더로 복사 → 대상 파일 한 곳 치환 → 관련 시험 실행 → 실패하면 검출.
const fs = require('fs'), path = require('path'), os = require('os'), { spawnSync } = require('child_process')
const SRC = path.resolve(process.argv[2])
const TESTS = ['delegation.test.cjs', 'doc-one.test.cjs', 'channel-mode.test.cjs']
const M = [
  // delegation.cjs
  ['delegation.cjs', '완료 형식 검사 제거', "if (!tcOk(a.predecessor_completed_at)) return no('a-completed-at-form')", ''],
  ['delegation.cjs', '정규형 왕복 비교 제거', " && new Date(Date.parse(x)).toISOString().slice(0, 19) + 'Z' === x", ''],
  ['delegation.cjs', '순서 검사 제거', "if (tc > ap + LIMITS.FUTURE_TOL_MS) return no('a-before-completion')", ''],
  ['delegation.cjs', '순서 허용오차 제거', 'if (tc > ap + LIMITS.FUTURE_TOL_MS)', 'if (tc > ap)'],
  ['delegation.cjs', '수명 검사 제거', "if (ap - tc > LIMITS.MAX_COMPLETION_AGE_MS) return no('a-completion-stale')", ''],
  ['delegation.cjs', '수명 72→73h', 'MAX_COMPLETION_AGE_MS: 72 * MS_H', 'MAX_COMPLETION_AGE_MS: 73 * MS_H'],
  ['delegation.cjs', '커밋·ID 형식 제거', "if (!COMMIT_RE.test(a.predecessor_commit) || !UUID_RE.test(a.predecessor_end_uuid)) return no('a-predecessor')", ''],
  ['delegation.cjs', 'ID 길이 무제한', 'const UUID_RE = /^[A-Za-z0-9-]{1,64}$/', 'const UUID_RE = /^[A-Za-z0-9-]{1,}$/'],
  ['delegation.cjs', 'MC 산출 폴더 옛 값', "'mc-doc-one-v1': Object.freeze({ project: 'MC', l2: 'none', out_dir_rel: 'docs/multiagent/reports/doc-one' })", "'mc-doc-one-v1': Object.freeze({ project: 'MC', l2: 'none', out_dir_rel: 'docs/multiagent/doc-one' })"],
  ['delegation.cjs', 'BC 산출 폴더 옛 값', "'bc-doc-one-v1': Object.freeze({ project: 'BC', l2: 'none', out_dir_rel: 'docs/maia/doc-one' })", "'bc-doc-one-v1': Object.freeze({ project: 'BC', l2: 'none', out_dir_rel: 'docs/multiagent/doc-one' })"],
  // doc-one.cjs
  ['doc-one.cjs', 'v2 결합 uuid 비교 제거', 'pe.uuid !== a.predecessor_end_uuid || ', ''],
  ['doc-one.cjs', 'v2 결합 커밋 비교 제거', 'pe.commit !== a.predecessor_commit || ', ''],
  ['doc-one.cjs', 'v2 결합 시각 비교 제거', ' || pe.at !== a.predecessor_completed_at', ''],
  ['doc-one.cjs', 'v2 결합 기산을 승인 시각으로(v1 회귀)', 'approved_at: a.predecessor_completed_at }, a.session_id', 'approved_at: a.approved_at }, a.session_id'],
  ['doc-one.cjs', 'v2 결합 없음 → 대기', "if (pe.wait || pe.stop) return { stop: 'predecessor-binding-missing:' + (pe.wait || pe.stop) }", "if (pe.wait) return { wait: pe.wait }; if (pe.stop) return { stop: pe.stop }"],
  ['doc-one.cjs', 'v2 전달 창 20→30분', 'DISPATCH_MS: 20 * 60 * 1000', 'DISPATCH_MS: 30 * 60 * 1000'],
  ['doc-one.cjs', 'v2 전달 창 완료 기산(v1 회귀)', 'V2 ? nowMs - Date.parse(a.approved_at) > V2_LIMITS.DISPATCH_MS', 'V2 ? nowMs - Date.parse(pe.at) > V2_LIMITS.DISPATCH_MS'],
  ['doc-one.cjs', 'v2 철회 영구 정지 해제', "const V2_PERMANENT = new Set(['d-revoked', 'd-sub-key-revoked'])", 'const V2_PERMANENT = new Set([])'],
  ['doc-one.cjs', 'v2 철회 결합 확인 제거(모든 철회 영구)', "!!V2_PERMANENT.has(dv.reason) && v2RevokedBinds(r0.raw, dv.reason, v)", '!!V2_PERMANENT.has(dv.reason)'],
  ['doc-one.cjs', 'v2 위임 실패 승인만료 판정 제거', "if (!dv.ok) return v2ExpiredByOwnTime(r0.raw, nowMs) ? bad('approval-expired') :", 'if (!dv.ok) return false ? 0 :'],
  ['doc-one.cjs', 'v2 승인 오류 전부 보류', "if (!av.ok) return bad('v2-' + av.reason, av.reason !== 'a-not-yet')", "if (!av.ok) return bad('v2-' + av.reason, false)"],
  ['doc-one.cjs', 'v2 철회 원장 실패 영구화', ": bad('v2-' + rev.reason, false)", ": bad('v2-' + rev.reason)"],
  ['doc-one.cjs', '발사 직전 기한 재확인 제거', "if (v === 2) { const t1 = o.now ? o.now() : Date.now(); if (", "if (false) { const t1 = 0; if ("],
  ['doc-one.cjs', '늦은 첫 도구 착수 인정', "if (hasStart === false && s.first && s.first.ok && !(Date.parse(s.first.t.e.timestamp) <= startDeadline)) return { status: 'stopped', ...stopRec(o, id, 'start-timeout', nowMs) }", ''],
  ['doc-one.cjs', '메시지 뒤 무기한 착수 대기', "if (hasStart === false && !(s.first && s.first.ok) && nowMs > startDeadline) return { status: 'stopped', ...stopRec(o, id, 'start-timeout', nowMs) }", ''],
  ['doc-one.cjs', '착수 기산 = 발송 기록 시각(r2 회귀)', "const startDeadline = (Number.isFinite(recvAt) ? recvAt : Date.parse(sent.at))", "const startDeadline = (Date.parse(sent.at))"],
  ['doc-one.cjs', '훅 등록 matcher 제한 무시', "(m.matcher === '*' || m.matcher === '' || m.matcher == null) && Array.isArray(m.hooks)", 'Array.isArray(m.hooks)'],
  ['doc-one.cjs', '훅 위치 settings.local 누락', "[path.join(repo, '.claude', 'settings.local.json'), path.join(repo, '.claude', 'settings.json')]", "[path.join(repo, '.claude', 'settings.json')]"],
  ['doc-one.cjs', 'v2 사양 지문 비교 제거', "if (a.kind !== SPEC.kind || a.spec_sha !== SPEC_SHA || a.project !== SPEC.project || a.route !== SPEC.route) return bad('approval-spec-mismatch')\n  if (!NONCE_RE.test(a.nonce) || a.output_rel !== outputRelFor(id) || a.text_sha !== sha(renderText(id, a.nonce))) return bad('approval-content-mismatch')\n  if (!B.RE.task.test(a.predecessor_task_id) || a.predecessor_task_id === id || !B.RE.session.test(a.session_id)) return bad('approval-invalid')\n  return { app: a, sha: av.sha }", "if (!NONCE_RE.test(a.nonce) || a.output_rel !== outputRelFor(id) || a.text_sha !== sha(renderText(id, a.nonce))) return bad('approval-content-mismatch')\n  if (!B.RE.task.test(a.predecessor_task_id) || a.predecessor_task_id === id || !B.RE.session.test(a.session_id)) return bad('approval-invalid')\n  return { app: a, sha: av.sha }"],
  ['doc-one.cjs', 'v2 발송 뒤 지문 비교 제거', "return X.digest(X.DOMAIN.aDigest, X.A_FIELDS, a) === f.approval_sha ? a : null", 'return a'],
  ['doc-one.cjs', 'v2 승인 폴더 = v1 폴더', "const appDirV2 = (approvalDir) => path.join(approvalDir, 'doc-one-v2')", "const appDirV2 = (approvalDir) => path.join(approvalDir, 'doc-one')"],
  ['doc-one.cjs', '결정 기록 버전 v1 고정', 'decision: \'fire\', v: v || 1,', 'decision: \'fire\', v: 1,'],
  ['doc-one.cjs', '철회 번호 연속 검사 제거', "if (names[k] !== String(k + 1).padStart(6, '0') + '.json') return { reason: 'revocations-gap' }", ''],
  ['doc-one.cjs', '루트 지문 형식 검사 제거', "if (!/^[0-9a-f]{64}$/.test(fpr)) return { reason: 'root-fpr-unpinned' }", ''],
  // channel-delivery.cjs
  ['channel-delivery.cjs', '모드 충돌 → doc-one 선택', "if (la && doc) return { mode: 'mode-conflict' }", ''],
  ['channel-delivery.cjs', '충돌에도 활성(main)', "enabled: mainOptions(process.env, enabled).enabled, base, approvalDir,", 'enabled, base, approvalDir,'],
  ['channel-delivery.cjs', '충돌에도 활성(mainOptions)', "return { mode: sel.mode, enabled: enabled && !MODE_OFF.includes(sel.mode) } }", "return { mode: sel.mode, enabled } }"],
  ['channel-delivery.cjs', '이상한 값 비활성 제거', "if (env[k] !== undefined && env[k] !== '' && env[k] !== '1') return { mode: 'mode-invalid' }", ''],
  ['channel-delivery.cjs', 'mode-invalid 활성', "const MODE_OFF = Object.freeze(['mode-conflict', 'mode-invalid'])", "const MODE_OFF = Object.freeze(['mode-conflict'])"],
  ['channel-delivery.cjs', 'doc-one 결선을 visible 로', "...(DOC ? { fire: (x) => DOC.serveFireV2(x, docCfg) } : {}),", ''],
  ['channel-delivery.cjs', '시작 기록 모드 누락', "mode: o.mode || 'visible', ", ''],
]
// 사본: <tmp>/maia-handoff + <tmp>/mc-channel-proof (상대 require('../mc-channel-proof/…') 유지). file 이 있으면 그 파일만 치환.
function runCopy(file, text) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'a4r-')); const wd = path.join(root, 'maia-handoff')
  fs.cpSync(SRC, wd, { recursive: true, filter: (s) => !s.includes(path.sep + 'mutation') })
  fs.cpSync(path.join(SRC, '..', 'mc-channel-proof'), path.join(root, 'mc-channel-proof'), { recursive: true })
  if (file) fs.writeFileSync(path.join(wd, file), text)
  const r = spawnSync(process.execPath, ['--test', ...TESTS], { cwd: wd, encoding: 'utf8', timeout: 240000 })
  fs.rmSync(root, { recursive: true, force: true })
  return r
}
// 대조군: 변이 없는 사본은 반드시 통과해야 한다(사본이 깨지면 모든 변이가 가짜로 '검출'된다).
const ctl = runCopy(null); if (ctl.error || ctl.status !== 0) { console.log('대조군 실패 — 변이 결과 무효, 중단'); process.exit(2) }
const origs = {}
let killed = 0; const survived = []
for (const [file, name, a, b] of M) {
  const orig = origs[file] || (origs[file] = fs.readFileSync(path.join(SRC, file), 'utf8'))
  if (orig.split(a).length !== 2) { survived.push(name + '(적용불가)'); continue }
  const r = runCopy(file, orig.replace(a, b))
  if (r.error) survived.push(name + '(시간초과)'); else if (r.status !== 0) killed++; else survived.push(name)
}
console.log(`검출 ${killed}/${M.length}`); console.log('생존: ' + survived.join(' | '))
