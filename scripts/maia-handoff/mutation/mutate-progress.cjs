'use strict'
// MAIA-A4 완료 판정기(progress.cjs)·영수증(receipt.cjs)·원장 영수증 필드 표적 변이. 실행: node scripts/maia-handoff/mutation/mutate-progress.cjs scripts/maia-handoff
// 기대값(2026-12-18): 검출 39/39(등가 변이 1종 — delivery-unconfirmed 분기 — 는 코드에서 제거).
// 방식: 사본 → 한 곳 치환 → progress.test.cjs → 실패면 검출. 대조군(무변이 사본)이 실패하면 중단.
const fs = require('fs'), path = require('path'), os = require('os'), { spawnSync } = require('child_process')
const SRC = path.resolve(process.argv[2])
const M = [
  ['progress.cjs', '수신 늦음 검사 제거', "recvAt > t.notAfter + LIMITS.LATE_RECEIPT_MS", "false"],
  ['progress.cjs', '늦은 첫 도구 허용', "if (firstOk && !(Date.parse(s.first.t.e.timestamp) <= deadline))", "if (false)"],
  ['progress.cjs', '착수 창 초과 무시', "if (!firstOk && ctx.now > deadline)", "if (false)"],
  ['progress.cjs', '경계 위반을 일반 실패로', "const mapFail = (f) => (/^out-of-boundary/.test(f) ? 'boundary' : FAIL_MAP[f] || f)", "const mapFail = (f) => (FAIL_MAP[f] || f.replace(/[^A-Za-z0-9._-]/g, '-'))"],
  ['progress.cjs', 'HEAD 이동 무시', "if (!r.attached || r.head !== t.baseline_head || r.tip !== t.baseline_head)", "if (false)"],
  ['progress.cjs', '저장소 상태 검사 제거', "if (r.status.join('\\0') !== '?? ' + a.output_rel)", "if (false)"],
  ['progress.cjs', '저장소 읽기 불능을 통과로', "if (!r || r.err) return { to: [], hold: (r && r.err) || 'repo-unreadable' }", ""],
  ['progress.cjs', '비밀을 post-check 로', "g.reason === 'output-secret' ? { fail: 'secret', detail: 'output-secret' } :", ""],
  ['progress.cjs', '파일 계약 검사 제거', "if (ls[0] !== '# ' + t.id || ls[ls.length - 1] !== D.docEndLine(t.id, a.nonce))", "if (false)"],
  ['progress.cjs', 'Write 내용 대조 제거', "sha(write.input.content) !== sha(text)", "false"],
  ['progress.cjs', 'require-l2 보류 제거', "if (a.l2_policy === 'require-l2') return { to: [], hold: 'l2-unsupported' }", ""],
  ['progress.cjs', '승인 다이제스트 대조 제거', "if (!a || o.digest(a) !== t.approval_sha)", "if (!a)"],
  ['progress.cjs', '예비 모드 무시', "const shadow = o.c.evidenceVerified !== true", "const shadow = false"],
  ['progress.cjs', '전사 오류를 빈 전사로', "if (ctx.txErr) return { hold: 'transcript-' + String(ctx.txErr).slice(0, 30) }", ""],
  ['progress.cjs', '보류 알림 시각 기준 now', "if (now - first >= LIMITS.HOLD_ALERT_MS)", "if (false)"],
  ['progress.cjs', '보류 해소 뒤 기록 유지', "} else { try { fs.unlinkSync(path.join(holdsDir, t.id + '.json')) } catch (e) { /* 없음 */ } }", "}"],
  ['progress.cjs', '대표님 개입 무시', "if (s.stop) return { to: delivered, fail: s.stop }", ""],
  ['progress.cjs', '완료 시각 초 단위 아님', "completed_at: secIso(at)", "completed_at: new Date(at).toISOString()"],
  ['progress.cjs', '기준 dirty 허용', "if (p.status.length) return { reason: 'worktree-dirty' }", ""],
  ['progress.cjs', '기준 HEAD 분리 허용', "if (!p.attached || p.head !== p.tip) return { reason: 'head-not-branch' }", ""],
  ['progress.cjs', '영수증 게시 생략', "if (!shadow) out.push(...publishReceipts(o))", ""],
  ['progress.cjs', 'r1 깨진 줄 건너뜀', "try { j = JSON.parse(line) } catch (e) { return { err: 'corrupt-line' } }", "try { j = JSON.parse(line) } catch (e) { continue }"],
  ['progress.cjs', 'r1 쓰는 중 줄 허용', "if (raw.length && !raw.endsWith('\\n')) return { err: 'partial-line' }", ""],
  ['progress.cjs', 'r1 세션 cwd 검사 제거', "if (!rp.samePath(e.cwd, ctx.repoSession)) return { to: [], fail: 'boundary', detail: 'session-cwd' }", ""],
  ['progress.cjs', 'r1 cwd 없음 허용', "if (!cwdSeen) return { hold: 'session-cwd-unknown' }", ""],
  ['progress.cjs', 'r1 완료 직전 재확인 제거', "if (j.done) { const r2", "if (false) { const r2"],
  ['progress.cjs', 'r1 재확인 파일 해시 생략', " || f2 !== j.done.file_sha)", ")"],
  ['progress.cjs', 'r1 Write 2회 일반 실패', "'write-duplicate': 'boundary', ", ""],
  ['progress.cjs', 'r1 전사 이상 일반 실패', "'tool-result-unlinked': 'post-check', ", ""],
  ['progress.cjs', 'r1 승인 실패 즉시 continue', "if (!a || o.digest(a) !== t.approval_sha) j = { hold: 'approval-unreadable' }", "if (!a || o.digest(a) !== t.approval_sha) { out.push({ task_id: t.id, hold: 'approval-unreadable' }); continue }"],
  ['progress.cjs', 'r1 키 교체 재서명', "if (o.subFpr && t.sub_key_fpr !== o.subFpr)", "if (false)"],
  ['doc-one.cjs', 'r2 모든 도구 결과 중복 검사 제거', "for (const t of ids.values()) if (t.results.length > 1) return { fail: 'tool-result-duplicate' }", ""],
  ['doc-one.cjs', 'r2 Write 2회 선검사 제거', "if (writes.length > 1) return { ...out, fail: 'write-duplicate' }", ""],
  ['ledger.cjs', '원장 기준 대조 제거', "if (t && t.baseline_head !== rc.baseline_head) return no('baseline-mismatch')", ""],
  ['ledger.cjs', '원장 완료 시각 형식 검사 제거', "!SEC_ISO_RE.test(rc.completed_at || '') ||", ""],
  ['ledger.cjs', '원장 경로 .. 허용', " || rc.output_rel.split('/').includes('..')", ""],
  ['receipt.cjs', '영수증 서명 검사 제거', "if (!SIG_RE.test(r.sig) || !crypto.verify(null, X.canon(DOMAIN.rSig, R_FIELDS, r), dv.subKey, Buffer.from(r.sig, 'base64'))) return no('r-sig-invalid')", ""],
  ['receipt.cjs', '영수증 위임서 대조 제거', "if (r.delegation_id !== dv.d.delegation_id || r.project !== dv.d.project) return no('r-delegation')", ""],
  ['receipt.cjs', '영수증 바인딩 대조 제거', "if (want) for (const k of Object.keys(want)) if (r[k] !== want[k]) return no('r-binding:' + k)", ""],
]
const run = (dir) => spawnSync(process.execPath, ['--test', 'progress.test.cjs'], { cwd: dir, timeout: 300000 })
const copy = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'mutpg-')); const w = path.join(d, 'maia-handoff'); fs.cpSync(SRC, w, { recursive: true, filter: (x) => !x.includes(path.sep + 'mutation') })
  const sib = path.join(SRC, '..', 'mc-channel-proof'); if (fs.existsSync(sib)) fs.cpSync(sib, path.join(d, 'mc-channel-proof'), { recursive: true })
  return w }
const ctl = run(copy()); if (ctl.status !== 0) { console.error('대조군 실패 — 중단'); process.exit(2) }
let k = 0
for (const [F, name, a, b] of M) {
  const w = copy(); const p = path.join(w, F); const s = fs.readFileSync(p, 'utf8')
  if (s.split(a).length !== 2) { console.log('NOAPPLY', name); continue }
  fs.writeFileSync(p, s.replace(a, b)); const r = run(w); const kill = r.status !== 0 && !r.error; k += kill; console.log(kill ? 'KILLED' : 'SURVIVED', name)
}
console.log(`${k}/${M.length}`)
