'use strict'
// MAIA-A4 대상 공급원 — 결정 D1(2026-12-17 대표 확정, 승인 묶음 1 §D-1 (a)).
// doc-one 은 "주기 갱신 문서"다. 대상 ID = <KST 날짜 YYYYMMDD>-<순번>. 완료(done)는 그 ID 만 영구 점유하므로
// 다음 순환은 새 ID 로 이어진다. 규칙:
//  1) 같은 종류에 진행 중(비종결) 작업이 있으면 대상을 내지 않는다(종류당 한 번에 하나).
//  2) 오늘 날짜의 순번 1..perDay 중 점유되지 않은 가장 작은 것 1개만 낸다. 다 찼으면 없음(내일 다시).
//  3) perDay 는 위임서 max_tasks_per_day 를 1..9 로 자른 값.
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/
const MAX_PER_DAY = 9

function kstDay(ms) {
  if (!Number.isFinite(ms)) throw new Error('now-invalid')
  const d = new Date(ms + 9 * 3600e3) // KST 고정(+09:00, 서머타임 없음)
  return String(d.getUTCFullYear()) + String(d.getUTCMonth() + 1).padStart(2, '0') + String(d.getUTCDate()).padStart(2, '0')
}

// o = { kind, now, rows:[{subject_id, occupies, active}], perDay }
function nextSubjects(o) {
  if (!o || !ID_RE.test(o.kind || '')) return { ok: false, reason: 'kind-form' }
  if (!Array.isArray(o.rows)) return { ok: false, reason: 'rows-missing' }
  if (o.rows.some((r) => !r || typeof r.subject_id !== 'string' || typeof r.occupies !== 'boolean' || typeof r.active !== 'boolean')) return { ok: false, reason: 'rows-form' }
  const per = Number.isInteger(o.perDay) ? Math.min(Math.max(o.perDay, 1), MAX_PER_DAY) : 1
  if (o.rows.some((r) => r.active)) return { ok: true, subjects: [], why: 'kind-active' }
  const day = kstDay(o.now)
  const taken = new Set(o.rows.filter((r) => r.occupies).map((r) => r.subject_id))
  for (let n = 1; n <= per; n++) { const sid = day + '-' + n; if (!taken.has(sid)) return { ok: true, subjects: [{ kind: o.kind, subject_id: sid }] } }
  return { ok: true, subjects: [], why: 'day-full' }
}

// 원장에서 바로: ledger.subjectRows(kind) → nextSubjects. 조회 실패는 대상 없음이 아니라 실패로 돌려준다(fail-closed).
function fromLedger(ledger, o) {
  let r; try { r = ledger.subjectRows(o.kind) } catch (e) { return { ok: false, reason: 'ledger-error' } }
  if (!r || !r.ok) return { ok: false, reason: 'ledger:' + (r && r.reason || 'unknown') }
  return nextSubjects({ ...o, rows: r.rows })
}

module.exports = { kstDay, nextSubjects, fromLedger, MAX_PER_DAY }
