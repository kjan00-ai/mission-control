'use strict'
// MAIA-A4 후보 게시기·다음 순환·송신 일반화·공용 잠금(cand-poster/nextcycle/wake-sender/lockfile, 사양 §3.2·§3.5·U24·U26) 표적 변이. 실행: node scripts/maia-handoff/mutation/mutate-stage67.cjs scripts/maia-handoff
// 방식: 사본 → 한 곳 치환 → 그 파일의 시험(<이름>.test.cjs) → 실패면 검출. 대조군(모든 시험) 실패면 중단.
// 기대값(2026-12-17): 검출 55/56, 생존 1 = 등가 — "잠금: 손상 잠금 회수"(손상 잠금을 회수 경로로 보내도 재확인 same() 이 손상을 거부해 같은 답).
const fs = require('fs'), path = require('path'), os = require('os'), { spawnSync } = require('child_process')
const SRC = path.resolve(process.argv[2]); const F = 'cand-poster.cjs'; const TESTS = ['cand-poster.test.cjs', 'nextcycle.test.cjs', 'wake-sender.test.cjs', 'lifecycle.test.cjs', 'lockfile.test.cjs', 'ledger.test.cjs']
const M = [
  ['승인: 없음 허용', "if (!a || typeof a !== 'object' || Array.isArray(a)) return 'approval-missing'", "if (!a || typeof a !== 'object' || Array.isArray(a)) return null"],
  ['승인: 범위 검사 제거', "if (a.scope !== 'MAIA-CAND') return 'approval-scope'", ''],
  ['승인: 대상 PR 검사 제거', " || a.target.pr !== TARGET.pr) return 'approval-target'", ") return 'approval-target'"],
  ['고정 대상 검사 제거', "if (!target || target.repo !== TARGET.repo || target.pr !== TARGET.pr) return 'target-not-fixed'", ''],
  ['승인: 14일 상한 제거', ' || ex - at > LIMITS.MAX_APPROVAL_MS', ''],
  ['승인: 만료 검사 제거', "if (now > ex) return 'approval-expired'", ''],
  ['승인: 시작 전 허용', "if (now < at) return 'approval-not-yet'", ''],
  ['승인: 경계 off-by-one', 'if (now > ex)', 'if (now >= ex)'],
  ['상한: 6 고정 제거(승인값만)', 'Math.min(LIMITS.MAX_PER_HOUR, apr.max_per_hour)', 'apr.max_per_hour'],
  ['상한: 승인값 무시', 'Math.min(LIMITS.MAX_PER_HOUR, apr.max_per_hour)', 'LIMITS.MAX_PER_HOUR'],
  ['상한: 검사 제거', "if (postedLastHour(o.dir, now) >= cap) return { status: 'pending', reason: 'rate-limited' }", ''],
  ['상한: 첫 게시만 검사(재시도 우회)', "if (postedLastHour(o.dir, now) >= cap)", "if (!prev && postedLastHour(o.dir, now) >= cap)"],
  ['상한: 시도별→기록별 집계', "for (const t of r.tries) { const ms = Date.parse(t); if (!Number.isFinite(ms) || now - ms < LIMITS.HOUR_MS) n++ }", "if (r.tries.some((t) => now - Date.parse(t) < LIMITS.HOUR_MS)) n++"],
  ['상한: 손상 기록 안 셈', "if (!r || !Array.isArray(r.tries)) { n += LIMITS.MAX_PER_HOUR; continue }", "if (!r || !Array.isArray(r.tries)) continue"],
  ['상한: 시도 시각 미기록', "rec.tries = rec.tries.concat([new Date(now).toISOString()])", "rec.tries = rec.tries"],
  ['게시: 잠금 제거', "const release = LF.acquire(path.join(o.dir, 'post.lock')); if (!release) return { status: 'pending', reason: 'busy' }", 'const release = () => {}'],
  ['게시: 손상 기록 무시', "if (fs.existsSync(recFile(o.dir, o.list_sha)) && !prev) return { status: 'blocked', reason: 'rec-unreadable' }", ''],
  ['게시: 만료 목록 허용', "if (now > Date.parse(o.list.expires_at)) return { status: 'blocked', reason: 'list-expired' }", ''],
  ['게시: 해시 대조 제거', "if (CD.listSha(o.list) !== o.list_sha) return { status: 'rejected', reason: 'list-sha' }", ''],
  ['게시: 게시됨 재게시', "if (prev && prev.status === 'published') return { status: 'duplicate', reason: 'published' }", ''],
  ['게시: 재시도 상한 제거', "if (prev && prev.attempts >= LIMITS.MAX_ATTEMPTS) return { status: 'blocked', reason: 'retry-exhausted' }", ''],
  ['게시: 재시도 전 대조 생략', 'if (rec.attempts > 0) {', 'if (false) {'],
  ['게시: 대조 실패 시 그냥 게시', "let listed; try { listed = o.transport.list() } catch (e) { return { status: 'pending', reason: 'list-failed' } }", 'let listed = []; try { listed = o.transport.list() } catch (e) {}'],
  ['게시: 시도 횟수 사후 기록', "writeRec(o.dir, o.list_sha, { ...rec, attempts, status: 'sending', last_try_at: iso(now) })", ''],
  ['다음 순환: 접수 해시 검사 제거', "if (st.handoffs.get(c.handoff_id) !== c.sha256) { skip(c, 'not-received'); continue }", '', 'nextcycle.cjs'],
  ['다음 순환: done 검사 제거', "if (t.state !== 'done') { skip(c, 'task-not-done:' + t.state); continue }", '', 'nextcycle.cjs'],
  ['다음 순환: 세션 결합 제거', "if (c.session_id !== t.session_id) { skip(c, 'session-mismatch'); continue }", '', 'nextcycle.cjs'],
  ['다음 순환: 작업당 청구 1개 제거', "if (doneTask.has(c.task_id)) { skip(c, 'task-multiple-claims'); continue }", '', 'nextcycle.cjs'],
  ['다음 순환: 검증 전 작업 차지', "    if (doneTask.has(c.task_id)) { skip(c, 'task-multiple-claims'); continue }\n", "    if (doneTask.has(c.task_id)) { skip(c, 'task-multiple-claims'); continue }\n    doneTask.add(c.task_id)\n", 'nextcycle.cjs'],
  ['다음 순환: 기존 이벤트 대조 제거', "if (prev && prev !== id) { skip(c, 'task-already-signaled'); continue }", '', 'nextcycle.cjs'],
  ['다음 순환: 표지 대조 전 작업 차지', "    const mk = readMark(o, c.task_id)\n", "    doneTask.add(c.task_id)\n    const mk = readMark(o, c.task_id)\n", 'nextcycle.cjs'],
  ['다음 순환: 다른 표지 무시', "if (mk && mk !== id) { skip(c, 'task-already-signaled'); continue }", '', 'nextcycle.cjs'],
  ['다음 순환: 손상 표지 무시', "if (mk && mk.bad) { skip(c, 'mark-unreadable'); continue }", '', 'nextcycle.cjs'],
  ['다음 순환: 표지 생성 생략', "if (!mk) { try { LF.linkExclusive(markFile(o, c.task_id), { event_id: id, handoff_id: c.handoff_id }) } catch (e) { skip(c, e.code === 'EEXIST' ? 'mark-race' : 'mark-io'); continue } }", '', 'nextcycle.cjs'],
  ['다음 순환: 잠금 제거', "const release = LF.acquire(path.join(o.stateDir, 'nextcycle.lock')); if (!release) return { busy: true, written: [], duplicate: [], skipped: [] }", 'const release = () => {}', 'nextcycle.cjs'],
  ['다음 순환: 작업 없음 허용', "const t = st.tasks.get(c.task_id); if (!t) { skip(c, 'task-unknown'); continue }", "const t = st.tasks.get(c.task_id) || { state: 'done', session_id: c.session_id }", 'nextcycle.cjs'],
  ['송신: 프로젝트 검사 제거', "if (!PROJECTS.includes(p)) throw new Error('project-unknown');", '', 'wake-sender.cjs'],
  ['송신: 다른 프로젝트 MC 큐 공유', "path.join(os.homedir(), '.maia', p === 'MC' ? 'wake-outbox' : 'wake-outbox-' + p.toLowerCase())", "path.join(os.homedir(), '.maia', 'wake-outbox')", 'wake-sender.cjs'],
  ['송신: 환경변수가 모든 프로젝트에', "(p === 'MC' ? process.env[OUTBOX_ENV] : null)", 'process.env[OUTBOX_ENV]', 'wake-sender.cjs'],
  ['송신: 큐 파일 프로젝트 무시', ".filter(n => fileRe(projectOf(o)).test(n)).sort()", ".filter(n => /^[A-Z]+-TASK_COMPLETED-[0-9a-f]{16}\\.json$/.test(n)).sort()", 'wake-sender.cjs'],
  ['잠금: 빈 잠금 먼저 생성', "  try { fs.linkSync(tmp, f) } finally { try { fs.unlinkSync(tmp) } catch (e) { /* 이미 없음 */ } }", "  fs.closeSync(fs.openSync(f, 'wx', 0o600)); fs.copyFileSync(tmp, f); try { fs.unlinkSync(tmp) } catch (e) {}", 'lockfile.cjs'],
  ['잠금: 회수 재확인 제거', "    if (!same(again, cur)) return null // 그 사이 다른 회수자가 새로 잡음\n", '', 'lockfile.cjs'],
  ['잠금: 회수 직렬화 제거', "  try { linkExclusive(rf, me) } catch (e) {", "  if (false) try { linkExclusive(rf, me) } catch (e) {", 'lockfile.cjs'],
  ['잠금: 남의 잠금도 해제', "const release = () => { const cur = readHolder(f); if (same(cur, me)) try { fs.unlinkSync(f) } catch (e) { /* 이미 없음 */ } }", "const release = () => { try { fs.unlinkSync(f) } catch (e) {} }", 'lockfile.cjs'],
  ['잠금: 손상 잠금 회수', "if (!cur || cur.bad || alive(cur.pid, cur.start)) return null", "if (!cur || (!cur.bad && alive(cur.pid, cur.start))) return null", 'lockfile.cjs'],
  ['잠금: 살아있는 보유자 회수', "if (!cur || cur.bad || alive(cur.pid, cur.start)) return null", "if (!cur || cur.bad) return null", 'lockfile.cjs'],
  ['잠금: 죽은 회수 흔적 자동 삭제(옛 방식)', "    return null // 회수 중인 다른 프로세스", "    { const rc = readHolder(rf); if (rc && !rc.bad && !alive(rc.pid, rc.start)) try { fs.unlinkSync(rf) } catch (e2) {} } return null // 회수 중인 다른 프로세스", 'lockfile.cjs'],
  ['잠금: 막힘 해제 내용 확인 제거', "if (!rc || rc.bad || rc.nonce !== expectNonce || alive(rc.pid, rc.start)) return { ok: false, reason: 'recover-not-as-confirmed' }", "if (!rc) return { ok: false, reason: 'recover-not-as-confirmed' }", 'lockfile.cjs'],
  ['잠금: 해제 명령 직렬화 제거', "  try { linkExclusive(cf, { pid: process.pid, start: procStart(process.pid), nonce: crypto.randomBytes(8).toString('hex') }) } catch (e) { return { ok: false, reason: e.code === 'EEXIST' ? 'clear-busy' : 'clear-io' } }\n", '', 'lockfile.cjs'],
  ['잠금: 죽은 본 잠금 먼저 치움 제거', "    if (cur && !alive(cur.pid, cur.start)) fs.unlinkSync(f)\n", '', 'lockfile.cjs'],
  ['잠금: 손상 본 잠금 무시', "    if (cur && cur.bad) return { ok: false, reason: 'main-lock-unreadable' } // 사람이 본 잠금 내용부터 확인\n", '', 'lockfile.cjs'],
  ['원장: 해제 시 죽은 본 잠금 먼저 치움 제거', "    if (cur && !alive(cur.pid, cur.start)) fs.unlinkSync(p.lock)\n", '', 'ledger.cjs'],
  ['원장: 해제 명령 직렬화 제거', "  try { writeExcl(cf, { pid: process.pid, start: procStart(process.pid) }) } catch (e) { return { ok: false, reason: e.code === 'EEXIST' ? 'clear-busy' : 'clear-io' } }\n", '', 'ledger.cjs'],
  ['상한: 시도 시각 초 절삭', "rec.tries = rec.tries.concat([new Date(now).toISOString()])", "rec.tries = rec.tries.concat([iso(now)])"],
  ['원장: 죽은 회수 흔적 자동 삭제(옛 방식)', "if (rc && !rc.bad && !alive(rc.pid, rc.start)) return no('recover-stuck')", "if (rc && !rc.bad && !alive(rc.pid, rc.start)) try { fs.unlinkSync(p.recover) } catch (e2) {}", 'ledger.cjs'],
  ['잠금: 예전 pid 형식 거부', "return Number.isSafeInteger(pid) && pid > 0 && String(pid) === raw.trim() ? { pid, start: null, nonce: null } : { bad: true }", "return { bad: true }", 'lockfile.cjs'],
]




function run(text, file) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 's67-')); const wd = path.join(root, 'maia-handoff')
  fs.cpSync(SRC, wd, { recursive: true, filter: (s) => !s.includes(path.sep + 'mutation') })
  const sib = path.join(SRC, '..', 'mc-channel-proof'); if (fs.existsSync(sib)) fs.cpSync(sib, path.join(root, 'mc-channel-proof'), { recursive: true }) // lifecycle 이 형제 폴더를 읽는다
  if (text !== null) fs.writeFileSync(path.join(wd, file || F), text)
  const r = spawnSync(process.execPath, ['--test', ...(text === null ? TESTS : [(file || F).replace(/\.cjs$/, '.test.cjs')])], { cwd: wd, encoding: 'utf8', timeout: 180000 })
  fs.rmSync(root, { recursive: true, force: true }); return r
}
const ctl = run(null); if (ctl.error || ctl.status !== 0) { console.log('대조군 실패 — 중단'); process.exit(2) }
let killed = 0; const survived = []
for (const [name, a, b, file] of M) {
  const F2 = file || F; const orig = fs.readFileSync(path.join(SRC, F2), 'utf8')
  if (orig.split(a).length !== 2) { survived.push(name + '(적용불가)'); continue }
  const r = run(orig.replace(a, b), F2); if (r.error) survived.push(name + '(시간초과)'); else if (r.status !== 0) killed++; else survived.push(name)
}
console.log(`검출 ${killed}/${M.length}`); console.log('생존: ' + survived.join(' | '))
