# 공통 배정 규약 — 워렌 배정 출처 표시 (MC-ASSIGN-LABEL-1559, 2026-12-15)

## 규약
- 워렌이 Claude 에게 전달하는 **모든 새 작업**의 첫머리 = 정확히 `[워렌 배정]` + 공백 1개 + **기존 작업 ID** 한 줄.
  - 적용: 워렌의 직접 입력 배정(예: `[워렌 배정] [MC-ASSIGN-LABEL-1559] …`), MAIA 자동 전달(mc-queue 채널 등).
  - 미적용: **대표님 직접 입력**, **GitHub 완료 신호**(`MAIA-WAKE v1 <id> <UTC>` — 형식 정규식이 라벨을 거부).
- 정확히 한 번: 이미 같은 라벨로 시작하면 다시 붙이지 않는다. 다른 ID 의 라벨이 이미 있으면 재라벨하지 않고 거부한다.
- 의미: **출처 표시일 뿐**. 승인·서명·작업 ID·표지(`MAIA-HANDOFF <id> <nonce>`)를 대신하지 않으며, 라벨만으로는 어떤 작업도 착수·허가되지 않는다.
- 자동 전달에서는 라벨을 **별도 첫 줄**로 둔다 — 표지 판정이 줄 전체 일치라 표지 줄에 붙이면 표지가 깨진다.

## MC 후보 반영 (변경 경로만)
- `scripts/maia-handoff/assign-label.cjs`(신규): `assignLabel` · `withAssignLabel`(정확히 한 번) · `countLabels`.
- `scripts/maia-handoff/visible-handoff.cjs` `handoffText`: 첫 줄에 라벨. 이 문구는 `step → adapter.deliver(text)` 를 거쳐 채널 본문(`text + 고정 작업 문구`)이 된다 — 렌더 지점은 이 한 곳.
- 충돌 확인(코드 대조 + 시험):
  - 표지·중복 감지: `startEvidence`(visible-handoff)·`findHandoff`(channel-delivery)는 trim 한 줄이 표지와 같을 때만 센다 → 라벨 줄은 세지 않음. 중복 감지(`handoff-marker-duplicate`)·외부 출처 감지 불변.
  - 서명·승인: Ed25519 승인 서명 대상(`vappPayload`)·요청/승인/계획 지문은 요청 필드만 덮고 렌더 문구는 덮지 않는다 → 불변.
  - 사양 해시: `VISIBLE_SPEC_PINNED` 는 `VISIBLE_SPECS`(작업 문구 사양)만 덮는다 → 해시 불변(`b3a28e7f…5763`, `6f589022…f12f`).
  - 완료 판정: 출력 쪽(ACK 첫 줄·DONE 마지막 줄) 규칙이라 입력 라벨과 무관.
  - GitHub 완료 신호: wake-adapter/sender/auto 는 라벨 모듈을 쓰지 않는다(정적 시험).
- 직접 입력 배정은 워렌 쪽 문구 규약이다(이 저장소 코드 경로 없음).

## 활성화 절차 (대표님 검토 후 — 지금은 미적용)
현재 설치본(`~/mc-queue-apply-20261215`, `~/mc-queue-live-prep-20261215`)과 운영 runner(`~/mc-maia-autopilot`)는 건드리지 않았다.
1. 후보 커밋 검토 → `node --test scripts/maia-handoff/assign-label.test.cjs scripts/maia-handoff/visible-handoff.test.cjs scripts/maia-handoff/channel-delivery.test.cjs`
2. 설치 폴더 RUNBOOK 의 소스 교체 절차대로 `scripts/maia-handoff` 를 새 커밋으로 다시 복사(파일 2개 변경: `visible-handoff.cjs`, 신규 `assign-label.cjs`) → preflight 소스 해시 목록 갱신 → `preflight` BLOCK 0.
3. 채널 서버는 대상 세션이 띄우므로 대표님이 MC_DESKTOP 을 RUNBOOK 플래그로 다시 기동해야 반영된다.
4. 되돌리기: 이전 커밋 소스로 같은 절차.
