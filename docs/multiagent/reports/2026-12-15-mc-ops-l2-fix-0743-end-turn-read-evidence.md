# MC-OPS-L2-FIX-0743 — 실제 최종 end_turn · 연결된 성공 결과 · 이미 남은 기록 재검증 · L2 출처 fail-closed (후보, 기본 OFF)

- 날짜: 2026-12-15 · 브랜치 `cand/mc-queue-channels-20261215`(로컬 전용, push 없음) · 기준 `c448d44`
- 범위: `scripts/maia-handoff/channel-delivery.cjs` + 시험 + 이 보고서. 운영 checkout·타이머·훅·설정·원격·외부 전송·다른 프로젝트 변경 없음. 실제 키·서명 발급 없음.
- 기본 OFF 유지(`MC_QUEUE_CHANNEL_ENABLE=1` + 기준 폴더 + 가시 승인 폴더 + 신뢰키가 모두 있어야 동작). 서버 진입점은 L2 신뢰키를 받지 않는다.

## 실측 근거 (2026-12-15, 이 계정의 MC 트랜스크립트 60개)
- assistant 메시지는 블록마다 레코드가 따로 쓰이고(같은 `message.id`), 병렬 도구 결과(user 레코드)가 그 사이에 끼어 기록된다(비연속 339건). 같은 메시지의 모든 레코드는 같은 `stop_reason` 을 갖는다.
- 같은 메시지 블록 간 간격 최대 124초 → "조용해지면 끝" 같은 시간 기준은 턴 종료 근거가 될 수 없다.
- 턴 종료 표지: `end_turn` 메시지 뒤 `system/stop_hook_summary` 207/208. 그 `parentUuid` = 직전 본선 assistant 레코드 uuid 204/207(나머지 3건은 attachment 가 끼어 다른 부모) → 연결 안 되면 대기→TIMEOUT(fail-closed).
- Glob 결과 = cwd 기준 상대 경로 줄(문자열). 오류 결과 = `is_error: true`(본문 `<tool_use_error>` 형태도 있음).

## 무엇을 바꿨나
1. **end_turn 확인(완료 기준 v2)** — DONE 줄만으로 완료 처리하지 않는다. 표지 뒤 첫 턴 종료 표지(`stop_hook_summary`, `preventedContinuation≠true`)가 직전 assistant 레코드에 연결되고, 그 메시지(같은 `message.id` 전 레코드)가 `end_turn`·도구 호출 없음이고, 그 마지막 비어 있지 않은 줄이 `MAIA-DONE <id> <nonce> PASS` 일 때만 PASS 후보.
   - 턴 종료 불명(표지 없음·부모 불일치·Stop 훅 차단 후 미종료) = 대기, 30분 = `TIMEOUT` 정지.
   - 중간 메시지 DONE 뒤 도구 계속 = `DONE-NOT-FINAL`, 첫 턴이 DONE 없이 끝남(다음 턴 DONE 무효) = `ENDED-WITHOUT-DONE`, `max_tokens` 등 = `TURN-NOT-END-TURN`, 최종 메시지에 도구 = `TURN-END-WITH-TOOL`, PASS/FAIL 동시 = `DONE-AMBIGUOUS`.
2. **읽기 성공 확인** — 사양 도구(Glob·Grep·Read)만, 호출마다 `tool_use_id` 로 연결된 결과 정확히 1개, 오류 아님, 대상 경로가 MC 작업 폴더 안(`..`·절대 경로 밖 = `OUT-OF-SCOPE`), 호출 0 = `NO-TOOL-EVIDENCE`, 고정 파일 9개 전부가 성공 결과(Glob/Grep 결과 줄 또는 Read 대상)로 확인되어야 PASS(일부 = `PASS-UNVERIFIED`). 판정 근거는 완료 기록 `evidence`(기준·최종 메시지 uuid·턴 종료 표지 uuid·호출 수·성공 결과 수·필요/확인 파일 수)에 남는다.
3. **이미 남은 기록** — 앵커·완료 기록 스키마 v2(앵커에 작업 kind, 완료 기록에 evidence). v1 기록(강화 기준 전) = `LEGACY-UNVERIFIED` 정지, 재사용 0. v2 PASS 기록도 쓸 때마다(같은 작업 재확인·다음 ID 전송·L2 포트) 앵커 뒤 기록으로 다시 계산해 PASS·같은 최종 메시지·같은 표지일 때만 인정(자기 해시는 출처 증명이 아님) → 다르면 `PASS-REVALIDATION-FAILED` 정지 / 다음 ID `predecessor-revalidation-failed` 전송 거부.
4. **L2 출처 fail-closed** — `L2_SOURCE = { verified: false }`. require-l2 계획은 `step` 을 부르기 전에 명시적 정지(닫힘 기록 사유 `l2-source-unverified`)하고 계획 요청마다 보류 기록을 남겨 새 계획으로 재선택되지 않게 했다(예약·선점·앵커·발송 0). `l2Receipt` 포트도 언제나 거부. 영수증 스키마 v2 는 고정 L2 신뢰키 Ed25519 서명(`key_fpr`·`sig`)을 요구 — 서명 칸 없음·빈 서명·다른 키·지문 불일치·서명 뒤 변조 = 거부(검사기 단위 시험만, 서버는 키를 받지 않음).

## 검증 (임시 자료·모의 전송만)
| 명령(각 폴더에서) | 결과 |
|---|---|
| `node --test channel-delivery.test.cjs` (maia-handoff) | 29/29 (기존 22 유지 + 옛 L2 대기 시험 → 정지 시험 교체 + 신규 6) |
| `node --test visible-handoff.test.cjs` | 12/12 |
| `node --test chain-timer.test.cjs` | 19/19 |
| `node --test adapter.test.cjs` (mc-channel-proof) | 16/16 |

시험 기록 형태는 위 실측과 같게 바꿨다(도구 호출 id·연결 결과·`end_turn`+`stop_hook_summary`). 기존 시험의 PASS 경로는 모두 새 기준으로 통과한다.

### 변이 시험 (0743 시험만, 실행당 240초 한도, 매번 원본 복원·바이트 대조)
13/13 검출(생존 0, 시간 초과 0), 원본 복원 바이트 동일 확인.
M1 end_turn 확인 제거 · M2 표지 부모 연결 제거 · M3 DONE 마지막 줄→포함 · M4 is_error 무시 · M5 결과 누락 허용 · M6 부분 확인 허용 · M7 도구 0 허용 ·
M8 L2 정지 제거 · M9 v1 완료 기록을 PASS 로 · M10 기존 PASS 재검증 생략 · M11 범위 검사 제거 · M12 L2 서명 검증 생략 · M13 Stop 훅 차단 무시.

## 남은 차단·한계 (변경 없음)
- **워렌 깨우기 지속 경로 없음**(`WARREN_WAKE.supported=false`) · **독립 L2 출처 검증 없음**(키 보관 위치·워렌 전용 서명 경로 미정) → require-l2 계획은 정지. 해제는 대표님 결정 사항.
- 턴 종료 표지는 Stop 훅이 있는 환경에서만 기록된다(실측 환경은 전역 Stop 훅 있음). 훅이 없거나 부모 연결이 어긋나면 PASS 불가(대기→TIMEOUT) — 안전 쪽 실패.
- 실제 세션 실증 없음. 격리 복제본(`~/mc-queue-live-prep-20261215`)은 e1b714b 기준 → 이 커밋으로 재정렬·사양 해시·preflight 재대조 필요(대표님 결정).
