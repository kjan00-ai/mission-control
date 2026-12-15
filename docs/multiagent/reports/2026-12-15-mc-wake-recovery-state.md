# MC-WAKE-RECOVERY-DOC — 수신 원장·시작 증거의 실제 복구 상태 (2026-12-15)

선행: MC-WAKE-1511 (`73007e2`, `7428b06`). 지시 `[MC-WAKE-RECOVERY-DOC]`.

## 0. 착수 경위 (자동 기동 아님)
- 이번 착수는 **워렌의 예약 확인 후 직접 배정**이다(같은 MC_DESKTOP 세션 `5f118664-bf78-4a26-a4de-d76edb14413b` 에 사용자 메시지로 도착).
- 완료 신호로 인한 자동 기동이 **아니다**: 수신 구독은 게시 7초 뒤 paused, 실행 0건(대표님 전달, 본 세션 미검증).

## 1. 근거를 세 층으로 분리 (실측 2026-12-15)

| 층 | 근거 | 값 | 출처 |
|---|---|---|---|
| 송신(로컬) | 원본 완료 기록 | `MC-TASK_COMPLETED-49555100761fb6c3`, at `06:18:18Z`, commit `73007e2…`, synthetic=false | `~/.maia/handoff/live/MC/events/` |
| 송신(로컬) | outbox | `done/` 1건(event_at·enqueued_at `06:18:18Z`), pending·blocked 0 | `~/.maia/wake-outbox/` |
| 송신(로컬) | 원장 | `published`, attempts 1, first_at·published_at `06:19:57Z`, comment_id `7725740743` | `~/.maia/wake-outbox/ledger/` |
| 송신(원격) | PR #1 댓글 | `MAIA-WAKE v1 MC-TASK_COMPLETED-49555100761fb6c3 2026-12-15T06:19:57Z`, created_at `06:19:58Z`, 작성자 kjan00-ai. PR 전체 2건(다른 1건은 12-13 시험) | 읽기 API |
| 수신 | 워렌 구독 | `06:20:05Z` paused, 실행 0건 | 대표님 전달(미검증) |
| 수신 | 로컬 ACK(`recordLocalAck` `*.ack.json`) | **0건** (`~/.maia` 전체 검색) | 실측 |
| 착수 | 다음 작업 기록 | `MC-NEXT_TASK-24712e00846bd51f` → `MC-WAKE-RECOVERY-DOC` | handoff-bus live |
| 착수 | 운영 승인 기록 | 없음(live 승인 채널 미정 → `decideNext` = `approval-pending`) | 코드 |
| 착수 | 실제 착수 | 사용자 메시지 `[MC-WAKE-RECOVERY-DOC]` (직접 배정) | 본 세션 트랜스크립트 |

결론: **송신 완료 1건 / 수신 0건 / 착수는 수동 배정**. 세 층이 서로를 대신하지 않는다(게시됨 ≠ 수신됨 ≠ 자동 착수).

## 2. 재연결 시 중복 없는 복구 절차
1. **송신 쪽은 아무것도 하지 않는다.** `wake-sender status` 로 `done`·`published`·comment_id 확인. outbox `done/` 파일이 있어 재스캔해도 재등록 0, drain `idle` → 재게시 0. 외부 재발행 금지.
2. 구독 재개 후 워렌이 과거 댓글 `7725740743` 을 재생(replay)하는지 **모른다**.
   - 재생되면: 수신 검증(`acceptWake`)은 `at=06:19:57Z` 기준 24h 안이면 수락 가능 → 그러나 `MC-WAKE-RECOVERY-DOC` 은 이미 직접 배정으로 착수·완료됐으므로 **착수 층에서 중복을 막아야 한다**: 해당 next_task 의 완료 기록(이 문서 커밋)이 있으면 no-op.
   - 재생 안 되면: 할 일 없음. 다음 자동 후보는 새 완료 ID 로만 생긴다.
3. 로컬 ACK 를 사후에 만들지 않는다(수신이 없었는데 수신 증거를 만드는 것은 위조).
4. 원장별 손상 시 현재 코드 거동:
   - 원장 `sending` 잔존(전송 중 강제종료) → 다음 drain 이 원격 목록 대조(작성자 kjan00-ai·User 만) 후 확정, 재게시 0. (시험 있음)
   - 원장 `failed` → 원격 대조 후 1회 재시도, 2회 실패 `blocked`. (시험 있음)
   - **원장 삭제 + outbox `done/` 존재** → 재등록 0(안전).
   - **원장 삭제 + outbox 도 삭제** → 첫 시도는 원격 대조를 하지 않으므로 **재게시 가능**(갭). 이번 수정으로 원본 완료 +24h 이후엔 `source-expired` 로 차단되지만 24h 안은 열려 있다.
5. stale 기준(이번 수정): 원본 완료 시각(`ev.at`) +24h 초과 → 첫 전송·재시도 모두 `source-expired`(켜짐 = `blocked/` 이동, dry-run = 보고만), gh 호출 0. 이전엔 원장 first_at(게시 시도 시각) 기준이라 늦은 재시도가 열려 있었다.

## 3. 수정 (로컬 후보만)
- `wake-sender.cjs` drain: 원천 재검증 직후 `nowMs - Date.parse(ev.at) > TTL` → `source-expired`. `wake-adapter.cjs` 무변경(원장 first_at TTL 은 2차 방어로 남음). 전송 줄 형식 무변경(`at` = 게시 시각).
- 시험: wake-sender 10/10(늦은 첫 전송·늦은 재시도·+24h 정각 경계 추가), 변이 9/9 검출(`source-expired` 제거·기준을 현재 시각으로 바꾼 변이 포함), wake-adapter+handoff-bus 25/25.

## 4. 미확인
1. 구독 paused·실행 0건(대표님 전달) — 워렌 실행 기록을 이 세션에서 보지 못했다.
2. 구독 재개 시 과거 댓글 재생 여부, 워렌 쪽 실제 수신 규칙이 `acceptWake` 와 같은지, 같은 계정 댓글로 발화하는지.
3. 전송 줄의 `at` 이 게시 시각이라 수신 측 TTL 은 게시 기준이다 — 원본 완료 시각으로 바꿀지는 수신 규칙과 함께 결정할 일(형식 변경, 이번 범위 밖).
4. 원장·outbox 동시 소실 시 24h 내 재게시 갭(§2-4) — 첫 시도 전 원격 대조로 막을 수 있으나 미구현.

MAIA-DONE MC-WAKE-RECOVERY-DOC
