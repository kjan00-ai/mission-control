'use strict'
// MAIA-A4 단일 원장(ledger.cjs) 표적 변이.
// 실행: node scripts/maia-handoff/mutation/mutate-ledger.cjs scripts/maia-handoff   (Windows: node.exe 로, 인자는 Windows 경로)
// 기대(2026-12-16): 검출 38/40. 생존 2 = 등가 — '체크포인트를 중간 줄에도'(중간 줄은 늘 seq=-1·final=no 쌍), '거부 시에도 전부 기록'(줄을 쓰고 commit 없이 거부하는 경로가 현재 없음).
// 표적 변이: 각 변이를 임시 폴더 사본에 적용 → 시험 실행 → 실패하면 '검출'.
const fs = require('fs'), path = require('path'), os = require('os'), { spawnSync } = require('child_process')
const SRC = process.argv[2]
const orig = fs.readFileSync(path.join(SRC, 'ledger.cjs'), 'utf8')
const M = [
  ['체인 prev 검사 생략', "x.prev_sha !== prev || ", ''],
  ['줄 해시 검사 생략', "if (lineSha(x.seq, x.at, x.kind, x.f, x.prev_sha) !== x.line_sha) return null", ''],
  ['seq 연속 검사 생략', "x.seq !== expectSeq || ", ''],
  ['잘린 조각 미처리', "if (tail !== '') return repair ? truncate(dir, buf, goodBytes, lines, prev) : no('ledger-torn')", ''],
  ['잠금 배타 생성 아님', "const fd = fs.openSync(f, 'wx', 0o600)", "const fd = fs.openSync(f, 'w', 0o600)"],
  ['살아있는 소유자 무시', "if (cur && !cur.bad && alive(cur.pid, cur.start)) return no('locked')", ''],
  ['정지 무시', "const blocked = (st) => (st.halted ? no('halted', { halt: st.halted }) : ", "const blocked = (st) => (false ? null : "],
  ['철회 차단 무시', ": st.revBlocked ? no('revocation-blocked', { rev: st.revBlocked }) : null)", ": null)"],
  ['신호 중복 허용', "if (st.signals.has(q.signal_id)) { emit('superseded', { signal_id: q.signal_id, return_comment_id: q.return_comment_id }); return no('signal-consumed') }", ''],
  ['대상 점유 생략', "for (const t of st.tasks.values()) if (t.subject === subj && (t.state === 'done' || !TERMINAL.includes(t.state))) return no('subject-occupied')", ''],
  ['done 점유 해제', "(t.state === 'done' || !TERMINAL.includes(t.state))", "(!TERMINAL.includes(t.state))"],
  ['누적 수량 생략', "if (ats.length + 1 > q.max_tasks) return no('quota-total')", ''],
  ['일일 수량 생략', "if (ats.filter((x) => st.now - x < LIMITS.DAY_MS).length + 1 > q.max_tasks_per_day) return no('quota-day')", ''],
  ['issuer_seq 고정', "const issuer_seq = (st.seqByDeleg.get(q.delegation_id) || 0) + 1", "const issuer_seq = 1"],
  ['발사 철회 검사 생략', "        if (revokedTask(st, t)) return no('revoked')\n        if (st.signals.get(signalId)", "        if (st.signals.get(signalId)"],
  ['신호 소유권 생략', "if (st.signals.get(signalId) !== id || t.signal_id !== signalId) return no('signal-not-owned')", ''],
  ['발사 만료 생략', "if (t.state === 'issued' && timedOut(st, t)) return expireNow(emit, t)", ''],
  ['발급 만료 생략', "if (t && t.state === 'reserved' && timedOut(st, t)) return expireNow(emit, t)", ''],
  ['착수 만료 생략', "if (t && t.state === 'delivery-unconfirmed' && timedOut(st, t)) return expireNow(emit, t); ", ''],
  ['만료 기록 commit 안 함', "return no('expired', { commit: true })", "return no('expired')"],
  ['전이 표 무시', "if (!(NEXT[t.state] || []).includes(to)) return no('transition-denied', { from: t.state, to })", ''],
  ['경계 실패 정지 생략', "HALT_FAILS.includes(reason) ? { reason, halt: 'failed-' + reason + ':' + id } : { reason }", "{ reason }"],
  ['전이 줄 halt 재생 생략', " if (f.halt) halted = String(f.halt) || 'halt'", ''],
  ['철회 롤백 검사 생략', "if (rev.seq < st.revCk.seq || rev.heads[st.revCk.seq] !== st.revCk.head) { emit('halt', { reason: 'revocation-rollback' }); return no('rev-rollback') }", ''],
  ['철회 검증 실패 차단 기록 생략', "emit('rev-blocked', { reason: String((rev && rev.reason) || 'rev-unverified').slice(0, 80) }); ", ''],
  ['철회 수입 시 revoked 전이 생략', "if ((t.state === 'reserved' || t.state === 'issued') && (ds.includes(t.delegation_id) || ks.includes(t.sub_key_fpr))) emit('transition', { task_id: t.id, to: 'revoked' })", ''],
  ['체크포인트를 중간 줄에도', "if (f.final === 'yes') { revCk = { seq: f.seq, head: f.head }; revBlocked = null }", "{ if (f.seq >= 0) revCk = { seq: f.seq, head: f.head }; revBlocked = null }"],
  ['줄 길이 사전 검사 생략', "if (Buffer.byteLength(line, 'utf8') > LIMITS.MAX_LINE) return no('line-too-long', { kind })", ''],
  ['나눠 쓰기 안 함(CH 크게)', "const CH = 16", "const CH = 100000"],
  ['부분 쓰기 반복 안 함', "const n = fs.writeSync(fd, buf, off, buf.length - off); if (!(n > 0)) throw new Error('short-write'); off += n", "fs.writeSync(fd, buf, off, buf.length - off); off = buf.length"],
  ['쓰기 오류를 성공으로', "} catch (e) { return no('ledger-write-failed') }", "} catch (e) { return r }"],
  ['reserved 만료(sweep) 생략', "(t.state === 'reserved' && st.now - t.stateAt >= LIMITS.RESERVE_TTL_MS) || ", ''],
  ['미확인 72h 생략', " || (t.state === 'delivery-unconfirmed' && st.now - t.stateAt >= LIMITS.UNCONFIRMED_TTL_MS)", ''],
  ['STOP 파일 무시', "if (fs.existsSync(P(dir).stop)) st.halted = st.halted || 'stop-file'", ''],
  ['생존 조회불능을 사망으로', "if (s === null) return true", "if (s === null) return false"],
  ['시작 시각 불일치 무시', "  return s === start\n}", "  return true\n}"],
  ['회수 파일 정리 생략', "if (rc && !rc.bad && !alive(rc.pid, rc.start)) try { fs.unlinkSync(p.recover) } catch (e2) { /* 경합 */ }", ''],
  ['내 잠금 재진입 생략', "if (cur && !cur.bad && cur.pid === me.pid && cur.start === me.start && cur.nonce === me.nonce) return { ok: true } // 이전 해제 실패로 남은 내 잠금", ''],
  ['빈 정지 사유 허용', "if (typeof reason !== 'string' || reason.trim() === '') return no('halt-reason'); ", ''],
  ['거부 시에도 전부 기록', "const keep = r && (r.ok || r.commit) ? out :", "const keep = true ? out :"],
]
let killed = 0; const survived = []
for (const [name, from, to] of M) {
  if (orig.split(from).length !== 2) { console.log('적용불가(문자열 불일치):', name); survived.push(name + ' [적용불가]'); continue }
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'mut-'))
  fs.writeFileSync(path.join(d, 'ledger.cjs'), orig.replace(from, to))
  fs.copyFileSync(path.join(SRC, 'ledger.test.cjs'), path.join(d, 'ledger.test.cjs'))
  const r = spawnSync(process.execPath, ['--test', 'ledger.test.cjs'], { cwd: d, timeout: 300000, encoding: 'utf8' })
  const caught = r.status !== 0 && !r.error
  if (r.error) console.log('시간초과/오류(검출 아님):', name)
  if (caught) killed++; else survived.push(name)
  fs.rmSync(d, { recursive: true, force: true })
}
console.log(`검출 ${killed}/${M.length}`); if (survived.length) console.log('생존:', survived.join(' | '))
