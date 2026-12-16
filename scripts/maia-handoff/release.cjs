'use strict'
// MAIA-A4 관리기 측 해제 판정 [MAIA-A4-RELEASE-1] — 사양 v0.7 §2.5A-G.
// 세션 해제(session-released)와 대상 점유 해제(subject-released)를 관리기가 증거로 판정해 원장에 기록한다. 대표님 입력만으로는 풀지 않는다.
// 증거 읽기는 주입(deps)한다 — 전사·세션 생존·채널 프로세스 생존·산출 경로. MC 의 전사를 maia-issuer 가 직접 읽을 수 있는지는 U10(미확인)이라
//   읽기 경로를 바꿔 끼울 수 있게 했다. 판정(judge)은 순수 함수, 적용(releaseTick)은 원장 기본 연산만 쓴다.
// 조건(위에서부터):
//   (c) 세션 소멸 → session-gone 해제(상태 무관, 원장이 허용)
//   (d) 미주입: not_after 지남 · 전사에 표지 없음 · (① ACL 확인 후 허가 파일 없음 또는 ② 채널 not-consumed 보고) · 주입·소비 보고 없음
//       → failed{not-injected} 로 닫고 세션·대상 함께 해제
//   (a) 표지 있음: 종결(또는 done) + 유휴
//   (b) 표지 없음 + 소비: 주입 시도 끝남(inject-failed, 또는 consumed 뒤 채널 프로세스 소멸, 또는 주입 전 정지 보고) + 유휴
//       → 진행 중 상태면 failed{inject-ended} 로 닫고 해제. 주입 전 정지로 인정하는 보고는 PRE_INJECT_STOPS 의 사유뿐 — 그 밖(시한 초과 포함)은 진행 불명이라 (b) 불가 → (c)까지 유지
// 증거 불명은 보류(코드 L2 r1): 표지 문자열 불명·보고 파일 읽기 오류·not-consumed 보고가 not_after 이전 시각이면 미주입·주입 끝남 판정에 쓰지 않는다.
// 유휴 = 지금 전사의 마지막 대화 항목이 턴 끝 · 그 턴 끝이 표지 뒤(표지 없으면 fired 줄 시각 이후) — done 의 end_uuid 턴 끝이 마지막이면 곧바로 유휴.
// 대상 해제(a): 세션 해제됨 · failed/expired · 산출 경로가 비었음(outputClear === true). (b) 대표님 명령은 ledger.releaseSubject(id,{force:true}) 직접.
const fs = require('fs')
const path = require('path')
const LG = require('./ledger.cjs')

const TURN_END = (e) => e.type === 'system' && e.subtype === 'stop_hook_summary' && e.preventedContinuation !== true
const CONV = (e) => e.type === 'user' || e.type === 'assistant' || (e.type === 'system' && e.subtype === 'stop_hook_summary')
const userText = (e) => { const c = e && e.message ? e.message.content : null; return typeof c === 'string' ? c : Array.isArray(c) ? c.filter((x) => x && x.type === 'text' && typeof x.text === 'string').map((x) => x.text).join('\n') : '' }
const markerIndex = (es, sid, mk) => es.findIndex((e) => e.type === 'user' && e.sessionId === sid && userText(e).split('\n').map((l) => l.trim()).includes(mk))
const REPORT_EVENTS = Object.freeze(['consumed', 'injected', 'inject-failed', 'stopped', 'completed', 'not-consumed'])
const PRE_INJECT_STOPS = Object.freeze(['permit-expired']) // doc-one: 소비 기록 뒤·주입 전, 허가 시한 재확인 실패로 그 프로세스가 돌아감 = 주입 시도 없음
const MARKER_RE = /^MAIA-DOC-HANDOFF [A-Za-z0-9._-]{1,96} [A-Za-z0-9._-]{1,128}$/

// 유휴 판정. entries = 전사 전체(다른 세션 줄 포함 가능), mIdx = 표지 줄 위치(-1 = 없음)
function idleNow(entries, sid, mIdx, firedAtMs, endUuid) {
  let last = -1
  for (let i = entries.length - 1; i >= 0; i--) { const e = entries[i]; if (e && e.sessionId === sid && CONV(e)) { last = i; break } }
  if (last < 0) return { idle: false, why: 'no-conversation' }
  const e = entries[last]
  if (!TURN_END(e)) return { idle: false, why: 'turn-active' }
  if (endUuid && e.uuid === endUuid) return { idle: true, why: 'done-turn-end' }
  if (mIdx >= 0) return last > mIdx ? { idle: true, why: 'turn-end-after-marker' } : { idle: false, why: 'turn-end-before-marker' }
  const at = Date.parse(e.timestamp); return Number.isFinite(at) && at >= firedAtMs ? { idle: true, why: 'turn-end-after-fire' } : { idle: false, why: 'turn-end-before-fire' }
}

// 채널 보고 읽기: reports/<id>-<event>.json. 원장의 permit_id 와 맞는 것만(다른 허가·형식 오류 = 무시). 보고는 주장일 뿐(0절) — 판정 보조로만.
// 반환 Map(event → { detail, at }) + .unreadable(읽기·파싱 오류가 하나라도 있으면 true — 부재와 구분, 코드 L2)
function readReports(exDir, t) {
  const out = new Map(); out.unreadable = false
  for (const ev of REPORT_EVENTS) {
    let raw; try { raw = fs.readFileSync(path.join(exDir, 'reports', t.id + '-' + ev + '.json'), 'utf8') } catch (e) { if (e.code !== 'ENOENT') out.unreadable = true; continue }
    let j; try { j = JSON.parse(raw) } catch (e) { out.unreadable = true; continue }
    if (!j || j.task_id !== t.id || j.event !== ev) continue // 다른 작업·형식 = 무관(무시)
    const pidOk = j.permit_id === t.permit_id || (ev === 'not-consumed' && j.permit_id === '') // 허가 검증 전 만료 보고는 permit_id 를 모른다
    if (pidOk) out.set(ev, { detail: typeof j.detail === 'string' ? j.detail : '', at: Date.parse(j.at) })
  }
  return out
}

// 순수 판정. t = 원장 작업(재생 결과), ev = 증거 묶음. 반환 { act: 'session'|'not-injected'|'subject'|'hold', reason, fail? }
function judge(t, ev) {
  if (!t.postFire) return { act: 'hold', reason: 'not-fired' }
  if (t.sessionReleased) {
    if (t.subjectReleased || !['failed', 'expired'].includes(t.state)) return { act: 'hold', reason: 'nothing-to-release' }
    return ev.outputClear === true ? { act: 'subject', reason: 'output-clear' } : { act: 'hold', reason: ev.outputClear === false ? 'output-present' : 'output-unknown' }
  }
  if (ev.sessionAlive === false) return { act: 'session', reason: 'session-gone' } // (c)
  if (typeof ev.marker !== 'string' || !MARKER_RE.test(ev.marker)) return { act: 'hold', reason: 'marker-unknown' } // 표지를 모르면 '표지 없음'을 말할 수 없다
  const tx = ev.transcript; const txOk = tx && Array.isArray(tx.entries)
  const mIdx = txOk ? markerIndex(tx.entries, t.session_id, ev.marker) : -1
  const r = ev.reports
  if (!r || r.unreadable) return { act: 'hold', reason: 'reports-unreadable' }
  // (d) 미주입 — 전사를 읽을 수 있어야 '표지 없음'을 말할 수 있다
  if (ev.now > t.notAfter && txOk && mIdx < 0 && !r.has('consumed') && !r.has('injected')) {
    const absent = ev.permitFile === 'absent' // ① ACL 확인 후에만 'absent' 가 들어온다
    const nc = r.get('not-consumed'); const ncOk = !!nc && nc.detail === 'permit-expired' && Number.isFinite(nc.at) && nc.at >= t.notAfter // ② 만료 뒤 쓴 확인 보고만
    if (absent || ncOk) return { act: 'not-injected', reason: absent ? 'permit-unpublished' : 'channel-not-consumed' }
  }
  if (!txOk) return { act: 'hold', reason: 'transcript-unreadable' }
  const idle = idleNow(tx.entries, t.session_id, mIdx, t.firedAt, t.end_uuid)
  if (mIdx >= 0) { // (a)
    if (!LG.TERMINAL.includes(t.state)) return { act: 'hold', reason: 'not-terminal' }
    return idle.idle ? { act: 'session', reason: 'turn-end' } : { act: 'hold', reason: idle.why }
  }
  // (b) 표지 없음 + 소비
  if (!r.has('consumed') && !r.has('inject-failed')) return { act: 'hold', reason: 'no-consumption-evidence' }
  if (r.has('injected')) return { act: 'hold', reason: 'injected-without-marker' } // 보고와 전사가 어긋남 = 보류(c 까지)
  const stop = r.get('stopped'); const preInjectStop = !!stop && PRE_INJECT_STOPS.includes(stop.detail)
  if (stop && !preInjectStop) return { act: 'hold', reason: 'inject-in-flight-unknown' } // 시한 초과·미지 사유 = 진행 불명 → (c)까지
  const ended = r.has('inject-failed') || preInjectStop || ev.channelGone === true
  if (!ended) return { act: 'hold', reason: 'inject-not-ended' }
  if (!idle.idle) return { act: 'hold', reason: idle.why }
  return { act: 'session', reason: 'inject-ended', fail: LG.TERMINAL.includes(t.state) ? null : 'inject-ended' }
}

// 적용: 원장에서 세션 미해제 발사 작업 + 세션 해제됐으나 대상 점유 중인 실패 작업을 훑어 판정·기록. 바뀐 게 있으면 상태 재게시.
// deps: { exDir, now(), transcript(t) → {entries}|{err}, sessionAlive(t) → true|false|null, channelGone(t) → true|false|null,
//         marker(t) → 표지 문자열, outputClear(t) → true|false|null, permitFile(t) → 'present'|'absent'|'unknown', publish() → {ok} }
function releaseTick(ledger, deps) {
  const st = ledger.snapshot().st; const results = []; let changed = false
  for (const t of st.tasks.values()) {
    if (!t.postFire || (t.sessionReleased && (t.subjectReleased || !['failed', 'expired'].includes(t.state)))) continue
    const ev = {
      now: deps.now(), reports: readReports(deps.exDir, t), sessionAlive: safe(() => deps.sessionAlive(t)), channelGone: safe(() => deps.channelGone(t)),
      transcript: safe(() => deps.transcript(t)), marker: safe(() => deps.marker(t)), outputClear: safe(() => deps.outputClear(t)),
      permitFile: safe(() => deps.permitFile(t)) || 'unknown',
    }
    const j = judge(t, ev); const out = { task_id: t.id, ...j }
    if (j.act === 'session' || j.act === 'not-injected') {
      const failWith = j.act === 'not-injected' ? (LG.TERMINAL.includes(t.state) ? null : 'not-injected') : j.fail
      if (failWith) { const f = ledger.fail(t.id, failWith); if (!f.ok) { results.push({ ...out, act: 'hold', reason: 'fail-' + f.reason }); continue } changed = true }
      const s = ledger.releaseSession(t.id, j.reason); if (!s.ok) { results.push({ ...out, act: 'hold', reason: 'release-' + s.reason }); continue }
      changed = true
      if (j.act === 'not-injected') { const u = ledger.releaseSubject(t.id); out.subject = u.ok ? 'released' : u.reason; if (u.ok) changed = true } // 주입 없음 = 산출 없음
    } else if (j.act === 'subject') {
      const u = ledger.releaseSubject(t.id); if (!u.ok) { results.push({ ...out, act: 'hold', reason: 'subject-' + u.reason }); continue } changed = true
    }
    results.push(out)
  }
  // 해제를 기록했거나 게시되지 않은 원장 변경이 남았으면 게시(앞 주기의 게시 실패 재시도, 코드 L2)
  const want = changed || (deps.pending ? safe(() => deps.pending()) !== false : false)
  const pub = want && deps.publish ? safe(() => deps.publish()) : null
  return { results, changed, published: want ? !!(pub && pub.ok === true) : null }
}
function safe(f) { try { return f() } catch (e) { return null } }

module.exports = { judge, idleNow, readReports, releaseTick, markerIndex, TURN_END, REPORT_EVENTS, PRE_INJECT_STOPS }
