'use strict'
// MAIA-A4 관리기 해제 판정(release.cjs, 사양 v0.7 §2.5A-G) 표적 변이. 실행: node scripts/maia-handoff/mutation/mutate-release.cjs scripts/maia-handoff
// 방식: 사본 → 한 곳 치환 → release.test.cjs → 실패면 검출. 대조군 실패면 중단.
// 기대값(2026-12-17): 검출 30/32(코드 L2 r1 반영 8종 포함), 생존 2 = 등가 — '표지 순서 무시'(표지는 같은 세션 사용자 줄이라 마지막 대화 항목이 턴 끝이면 늘 표지 뒤)·'end_uuid 즉시 유휴 제거'(완료 턴 끝은 늘 표지 뒤라 일반 규칙이 같은 답). 둘 다 심층 방어로 유지.
const fs = require('fs'), path = require('path'), os = require('os'), { spawnSync } = require('child_process')
const SRC = path.resolve(process.argv[2]); const F = 'release.cjs'
const M = [
  ['턴 끝 조건 제거', "if (!TURN_END(e)) return { idle: false, why: 'turn-active' }", ''],
  ['이어붙인 요약도 턴 끝', "e.subtype === 'stop_hook_summary' && e.preventedContinuation !== true", "e.subtype === 'stop_hook_summary'"],
  ['다른 세션 항목도 봄', 'if (e && e.sessionId === sid && CONV(e))', 'if (e && CONV(e))'],
  ['end_uuid 즉시 유휴 제거', "if (endUuid && e.uuid === endUuid) return { idle: true, why: 'done-turn-end' }", ''],
  ['표지 순서 무시', "return last > mIdx ? { idle: true, why: 'turn-end-after-marker' }", "return true ? { idle: true, why: 'turn-end-after-marker' }"],
  ['fired 시각 비교 제거', 'Number.isFinite(at) && at >= firedAtMs ?', 'true ?'],
  ['보고 permit_id 대조 제거', 'const pidOk = j.permit_id === t.permit_id ||', 'const pidOk = true ||'],
  ['세션 소멸 해제 제거', "if (ev.sessionAlive === false) return { act: 'session', reason: 'session-gone' } // (c)", ''],
  ['(d) 시한 확인 제거', 'if (ev.now > t.notAfter && txOk', 'if (txOk'],
  ['(d) 전사 표지 확인 제거', '&& txOk && mIdx < 0 && !r.has', '&& txOk && !r.has'],
  ['(d) 소비 보고 확인 제거', "&& !r.has('consumed') && !r.has('injected')) {", ') {'],
  ['(d) ACL 미확인도 부재로', "const absent = ev.permitFile === 'absent'", "const absent = ev.permitFile !== 'present'"],
  ['전사 불가 보류 제거', "if (!txOk) return { act: 'hold', reason: 'transcript-unreadable' }", "if (!txOk) return { act: 'session', reason: 'turn-end' }"],
  ['(a) 종결 확인 제거', "if (!LG.TERMINAL.includes(t.state)) return { act: 'hold', reason: 'not-terminal' }", ''],
  ['(a) 유휴 확인 제거', "return idle.idle ? { act: 'session', reason: 'turn-end' } : { act: 'hold', reason: idle.why }", "return { act: 'session', reason: 'turn-end' }"],
  ['(b) 소비 증거 확인 제거', "if (!r.has('consumed') && !r.has('inject-failed')) return { act: 'hold', reason: 'no-consumption-evidence' }", ''],
  ['(b) injected 어긋남 무시', "if (r.has('injected')) return { act: 'hold', reason: 'injected-without-marker' }", ''],
  ['(b) 시한 초과 불명 무시', "if (stop && !preInjectStop) return { act: 'hold', reason: 'inject-in-flight-unknown' }", ''],
  ['(b) 주입 끝남 확인 제거', "if (!ended) return { act: 'hold', reason: 'inject-not-ended' }", ''],
  ['(b) 유휴 확인 제거', "if (!idle.idle) return { act: 'hold', reason: idle.why }\n  return { act: 'session', reason: 'inject-ended'", "return { act: 'session', reason: 'inject-ended'"],
  ['(b) 실패로 닫지 않음', "fail: LG.TERMINAL.includes(t.state) ? null : 'inject-ended' }", 'fail: null }'],
  ['대상 해제 산출 확인 제거', "return ev.outputClear === true ? { act: 'subject'", "return true ? { act: 'subject'"],
  ['미주입 대상 해제 생략', "if (j.act === 'not-injected') { const u = ledger.releaseSubject(t.id); out.subject = u.ok ? 'released' : u.reason; if (u.ok) changed = true }", ''],
  // 코드 L2 r1 반영분
  ['stopped 임의 사유도 끝남', "const preInjectStop = !!stop && PRE_INJECT_STOPS.includes(stop.detail)", 'const preInjectStop = !!stop'],
  ['표지 불명 보류 제거', "if (typeof ev.marker !== 'string' || !MARKER_RE.test(ev.marker)) return { act: 'hold', reason: 'marker-unknown' }", ''],
  ['not-consumed 시각 확인 제거', ' && Number.isFinite(nc.at) && nc.at >= t.notAfter', ''],
  ['not-consumed 사유 확인 제거', "nc.detail === 'permit-expired' && ", ''],
  ['보고 읽기 오류를 부재로', "if (e.code !== 'ENOENT') out.unreadable = true; continue", 'continue'],
  ['보고 파싱 오류를 부재로', 'let j; try { j = JSON.parse(raw) } catch (e) { out.unreadable = true; continue }', 'let j; try { j = JSON.parse(raw) } catch (e) { continue }'],
  ['보고 불명 보류 제거', "if (!r || r.unreadable) return { act: 'hold', reason: 'reports-unreadable' }", ''],
  ['게시 미완 재시도 제거', "const want = changed || (deps.pending ? safe(() => deps.pending()) !== false : false)", 'const want = changed'],
  ['해제 뒤 재게시 생략', 'const pub = want && deps.publish ? safe(() => deps.publish()) : null', 'const pub = null'],
]
function run(text) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'relm-')); const wd = path.join(root, 'maia-handoff')
  fs.cpSync(SRC, wd, { recursive: true, filter: (s) => !s.includes(path.sep + 'mutation') })
  if (text !== null) fs.writeFileSync(path.join(wd, F), text)
  const r = spawnSync(process.execPath, ['--test', 'release.test.cjs'], { cwd: wd, encoding: 'utf8', timeout: 120000 })
  fs.rmSync(root, { recursive: true, force: true }); return r
}
const ctl = run(null); if (ctl.error || ctl.status !== 0) { console.log('대조군 실패 — 중단'); process.exit(2) }
const orig = fs.readFileSync(path.join(SRC, F), 'utf8'); let killed = 0; const survived = []
for (const [name, a, b] of M) {
  if (orig.split(a).length !== 2) { survived.push(name + '(적용불가)'); continue }
  const r = run(orig.replace(a, b)); if (r.error) survived.push(name + '(시간초과)'); else if (r.status !== 0) killed++; else survived.push(name)
}
console.log(`검출 ${killed}/${M.length}`); console.log('생존: ' + survived.join(' | '))
