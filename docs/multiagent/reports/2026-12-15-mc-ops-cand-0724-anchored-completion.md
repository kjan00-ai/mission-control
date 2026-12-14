# MC-OPS-CAND-0724 — 발송 앵커(READY)에 묶은 완료 감지 · 다음 ID 결속 · L2 영수증 (후보, 기본 OFF)

- 날짜: 2026-12-15 · 브랜치 `cand/mc-queue-channels-20261215`(로컬 전용, push 없음) · 기준 `e1b714b`
- 범위: `scripts/maia-handoff/channel-delivery.cjs` + 시험. 운영 checkout·타이머/훅 설치·전역 설정·실계정·외부 전송·다른 프로젝트·배포 변경 없음.
- 기본 OFF 유지: `MC_QUEUE_CHANNEL_ENABLE=1` + `MC_QUEUE_BASE` + 가시 승인 폴더 + 신뢰키가 모두 있어야 동작. L2 영수증 폴더(`MC_QUEUE_VISIBLE_L2_DIR`)도 기본값 없음.

## 무엇을 바꿨나 (기존 코드 재사용)
흐름은 그대로다: `visibleTick` → 가시 큐 선택 → 서명 승인 대조 → `visible-handoff.step`(예약·선점·재발송 금지·대표님 우선). 바뀐 것은 step 에 주입하는 포트다.

1. **READY 앵커(전송 전)** — `deliver` 가 선점(claim) 뒤·전송 전에 대상 세션 트랜스크립트의 `dev`·`inode`·생성 시각(ns)·크기(offset)·offset 앞 4KB 꼬리 해시를 `visible/anchors/<id>.json` 에 배타 기록한다. 이미 있으면 전송 0(훅·인스턴스 중복). 선점의 nonce·세션·계획과 다르면 전송 0.
2. **앵커 뒤 기록만 판정** — 착수·완료 판정은 같은 파일(같은 dev/inode/생성 시각)·크기 ≥ offset·꼬리 해시 동일일 때 offset 뒤의 완성된 줄만 본다. 따라서
   - 즉시 완료(감시가 돌기 전에 DONE): 앵커 뒤 바이트에 남아 있어 그대로 잡힌다.
   - 늦은 감시·재시작: 앵커가 디스크에 있으므로 같은 결과.
   - 재생: 앵커 이전 기록(이전 ACK·DONE 모양 줄)은 증거가 아니다.
   - 잘린/교체/다시 쓴 로그: `LOG-TRUNCATED`/`LOG-ROTATED`/`LOG-REWRITTEN` 판정 → 정지. inode 번호는 지우고 다시 만들면 재사용됨을 실측해 생성 시각을 함께 묶었다.
3. **완료 기록(한 번만 판정)** — `visible/completions/<id>.json` 배타 기록, 자기 해시. 재시작·중복 감시에도 같은 판정. 다른 nonce·세션의 기록은 완료로 세지 않는다(`completion-unknown` 보류).
   - 단계 시각: `ready_at`(앵커) · `sent_at` · `received_at`(채널 레코드 = 시작) · `first_tool_at` · `first_output_at`(실제 첫 모델 텍스트) · `start_recorded_at`(ACK 확인 기록) · `done_at` · `detected_at`, 도구 목록.
   - 시간 초과: 앵커 뒤 `COMPLETION_TIMEOUT_MS`(30분) 안에 완료 없음 → `TIMEOUT` 기록 → 정지. 늦게 온 DONE 은 판정을 바꾸지 않는다.
4. **다음 ID 결속** — 2번째 작업의 `deliver` 는 앞 작업 완료 기록이 PASS·같은 세션·같은 계획일 때만 보내고, 그 해시를 새 앵커 `prev_completion_sha` 에 남긴다(step 을 우회해 선점을 만들어도 어댑터가 거부).
5. **L2** — 계획 정책 = kind 별 표(`VISIBLE_L2_POLICY`, 표에 없으면 require-l2). 현재 유일 kind(읽기 전용 존재 확인)는 offline. require-l2 계획은 `l2Receipt` 포트가 워렌 영수증(`maia.mc-visible-l2-receipt.v1`: reviewer=warren·독립·작성자≠검토자·PASS·계획/선행/후속/완료 기록 해시/세션 결속·완료 감지 이후 발급·15분 창·자기 해시)을 확인해야 다음 ID 발송.

## BLOCK — 워렌 깨우기 지속 경로 없음 (흉내 없음)
- `WARREN_WAKE = { supported: false, reason: 'no-sustainable-warren-wake-path' }`. 이 모듈은 워렌을 깨우지도, 영수증을 만들지도 않는다. 영수증이 없으면 require-l2 계획은 `awaiting-l2`(사유 `l2-receipt-missing:no-sustainable-warren-wake-path`)로 대기, 발송 0.
- 근거: `docs/multiagent/designs/2026-12-13-warren-wake-trigger-design.md` — GitHub 비공개 저장소 PR 댓글 방식은 저장소 생성(승인 A)·워렌 자동화 등록(승인 B)이 안 됐고, 같은 계정 댓글로 워렌이 발화하는지 미실측. `wake-adapter.cjs` 는 전송 코드 없는 dry-run.

## 검증 (임시 자료·모의 전송만)
| 명령(각 폴더에서) | 결과 |
|---|---|
| `node --test channel-delivery.test.cjs` (maia-handoff) | 23/23 (기존 12 + 신규 11) |
| `node --test visible-handoff.test.cjs` | 12/12 |
| `node --test chain-timer.test.cjs` | 19/19 |
| `node --test adapter.test.cjs` (mc-channel-proof) | 16/16 |

신규 11: 즉시 완료·재시작·늦은 감시 / 단계 시각 순서 / 잘림·이름 바꾸기 회전·지우고 재생성·다시 쓰기 / 재생·다른 세션·수동 입력·앵커 이전 기록 / 훅 중복·앵커 기록 실패·전송 불명 / 시간 초과 / 조각 줄 / L2 영수증(8종 위조·만료·정상) / 다음 ID 결속 / 남의 완료 기록 / 정적(프로세스·네트워크·워렌 송신 문자열 없음, 기본 꺼짐).

변이 12종(스크래치 사본, 실행당 120초 한도, 후보 파일 불변 확인): 11 검출. M11(끝의 미완성 줄 제외 제거)은 등가 변이 — 미완성 JSON 줄은 어차피 해석되지 않아 거동 차이 없음.

## 남은 차단·적용 전 확인
1. **워렌 깨우기 경로(BLOCK)** — 위 설계의 승인 A·B·같은 계정 발화 실측 전까지 require-l2 kind 는 운영 불가. 현재 kind 는 offline 이라 영향 없음.
2. **L2 영수증 출처** — 영수증 폴더는 같은 uid 면 세션도 쓸 수 있다(승인처럼 서명 필요 여부 결정).
3. **생성 시각 의존** — `birthtimeNs` 가 0 인 파일시스템에서는 회전 검출이 inode·꼬리 해시로만 줄어든다(WSL ext4 실측은 ns 값 있음).
4. **실제 세션 실증 미실시** — 격리 복제본 준비(`~/mc-queue-live-prep-20261215`)는 `e1b714b` 기준이다. 이 커밋으로 실증하려면 복제 src 를 새 커밋 기준으로 다시 맞추고 사양 해시·preflight 를 재대조해야 한다.
5. 이전 게이트 유지: 운영 신뢰키 보관 위치, 비공식 세션 등록 파일·상태값 의존, 개발 채널 플래그 운영 정책, stopped 계획 예약 해제 절차.
