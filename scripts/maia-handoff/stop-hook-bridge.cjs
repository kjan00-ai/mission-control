'use strict'
// MC-WIN-STOP-EVIDENCE-1910 — Windows 네이티브 Stop 훅 attachment 1단 경유 턴 종료 연결(순수 함수).
//   실측(2026-12-15 AIV_DESKTOP 2350beb9·MD_DESKTOP c513cc30 실기동 전사): 선행 턴이
//     assistant(end_turn, 표지) → attachment{type:hook_success, hookName:Stop, hookEvent:Stop, exitCode:0, toolUseID} (parentUuid = assistant)
//     → system stop_hook_summary(parentUuid = 그 attachment, toolUseID 같음, preventedContinuation=false)
//   로 기록됐다(출력이 있는 Stop 훅만 attachment 를 남긴다 — hookCount 2 중 stderr 를 낸 1개). 기존 판정은 summary.parentUuid = assistant.uuid 만 받아 영구 대기였다.
// 허용 = 아래가 모두 참인 attachment 정확히 1단뿐. 그 밖(다른 훅·다른 이벤트·실패 종료·중복·2단·다른 세션/cwd·사이드체인·사이 끼어든 기록·사용자 입력·시간 역전) = 연결 아님(→ 대기).
//   호출자가 Windows 경로(RP.win)일 때만 부른다. posix(MC)는 기존 판정 그대로.
const MAX_STOP_MS = 10 * 60 * 1000 + 5000 // Stop 훅 기본 제한 600s + 허용 오차
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const isObj = (x) => !!x && typeof x === 'object' && !Array.isArray(x)
const ts = (x) => (typeof x === 'string' ? Date.parse(x) : NaN)

// es: 같은 세션 기록 배열(호출자 필터), i: stop_hook_summary 위치, last/li: 최종 assistant 레코드와 위치, sid·cwd: 대상 세션·작업 폴더
// 반환 { ok:true, bridge_uuid } | { ok:false, reason }
function winStopBridge(es, i, last, li, sid, cwd) {
  const no = (reason) => ({ ok: false, reason })
  const s = es[i]
  if (!isObj(s) || s.type !== 'system' || s.subtype !== 'stop_hook_summary') return no('not-summary')
  if (!isObj(last) || typeof last.uuid !== 'string' || !last.uuid || !(li >= 0 && li < i)) return no('last-invalid')
  if (s.preventedContinuation !== false) return no('summary-continuation') // 명시적 false 만(누락 = 불명)
  if (s.isSidechain === true || s.sessionId !== sid || (s.session_id !== undefined && s.session_id !== sid) || s.cwd !== cwd) return no('summary-scope')
  if ((Array.isArray(s.hookErrors) && s.hookErrors.length) || (Array.isArray(s.failedHookErrorIndexes) && s.failedHookErrorIndexes.length)) return no('summary-hook-errors')
  if (typeof s.parentUuid !== 'string' || !s.parentUuid) return no('summary-parent')
  const hits = es.filter((x) => isObj(x) && x.uuid === s.parentUuid); if (hits.length !== 1) return no('bridge-uuid-not-unique')
  const x = hits[0]; const k = es.indexOf(x)
  if (!(k > li && k < i)) return no('bridge-position')
  // 위치: last 와 summary 사이의 uuid 있는 기록은 이 attachment 하나뿐(사용자 입력·다른 attachment·다른 assistant·2단 = 거부)
  for (let j = li + 1; j < i; j++) { const y = es[j]; if (j !== k && isObj(y) && (y.uuid !== undefined || ['user', 'assistant', 'attachment', 'system'].includes(y.type))) return no('interleaved-record') }
  if (x.type !== 'attachment' || x.isSidechain === true || x.sessionId !== sid || (x.session_id !== undefined && x.session_id !== sid) || x.cwd !== cwd || 'message' in x) return no('bridge-scope')
  if (x.parentUuid !== last.uuid) return no('bridge-parent')
  const a = x.attachment
  if (!isObj(a) || a.type !== 'hook_success' || a.hookName !== 'Stop' || a.hookEvent !== 'Stop' || a.exitCode !== 0) return no('bridge-not-stop-success')
  if (typeof a.toolUseID !== 'string' || !UUID_RE.test(a.toolUseID) || a.toolUseID !== s.toolUseID) return no('bridge-tooluseid')
  const infos = Array.isArray(s.hookInfos) ? s.hookInfos.filter((h) => isObj(h) && h.command === a.command) : []
  if (typeof a.command !== 'string' || !a.command || infos.length !== 1) return no('bridge-hookinfo')
  if (typeof a.durationMs === 'number' && typeof infos[0].durationMs === 'number' && a.durationMs !== infos[0].durationMs) return no('bridge-hookinfo-duration')
  const t0 = ts(last.timestamp); const t1 = ts(x.timestamp); const t2 = ts(s.timestamp)
  if (![t0, t1, t2].every(Number.isFinite) || t0 > t1 || t1 > t2 || t2 - t0 > MAX_STOP_MS) return no('bridge-time')
  return { ok: true, bridge_uuid: x.uuid }
}
module.exports = { winStopBridge, MAX_STOP_MS }
