// 워렌 배정 출처 표시 [MC-ASSIGN-LABEL-1559] — 공통 배정 규약 구현.
// 워렌이 Claude 에게 전달하는 모든 새 작업(직접 입력 배정·MAIA 자동 전달)의 첫머리 = `[워렌 배정] <기존 작업 ID>` 한 줄.
// 대표님 직접 입력에는 붙이지 않는다. GitHub 완료 신호(MAIA-WAKE)에는 붙이지 않는다.
// 출처 표시일 뿐이다: 승인·서명·작업 ID·표지(MAIA-HANDOFF) 판정에 쓰지 않는다(이 줄로 무엇도 허가되지 않는다).
// 별도 줄로 두는 이유: 기존 표지 판정은 '줄 전체 일치'(MAIA-HANDOFF <id> <nonce>)라 같은 줄에 붙이면 표지가 깨진다.
'use strict'
const LABEL = '[워렌 배정]'
const ID_RE = /^[A-Za-z0-9._:-]{1,80}$/
function assignLabel(id) { if (!ID_RE.test(id || '')) throw new Error('assign-label-id'); return `${LABEL} ${id}` }
// 정확히 한 번: 첫 줄이 이미 같은 라벨이면 그대로, 다른 ID 의 라벨이면 거부(재라벨 금지), 없으면 맨 앞에 한 줄.
function withAssignLabel(text, id) {
  const l = assignLabel(id); const s = String(text)
  const first = s.split('\n', 1)[0]
  if (first === l) return s
  if (first.startsWith(LABEL)) throw new Error('assign-label-conflict')
  return `${l}\n${s}`
}
const countLabels = (text) => String(text).split('\n').filter((x) => x.startsWith(LABEL)).length
module.exports = { LABEL, assignLabel, withAssignLabel, countLabels }
