# MAIA 공통 작업 인계 계약 `maia.handoff.v1` + 합성 AIV·MD 로컬 시범 (2026-12-13)

> 지시: `[MC-MAIA-HANDOFF-PILOT-20261213]` — MAIA 공통 오케스트레이션은 MC가 관리하고 BC·SF·MD·AIV·MC가 공통 규약을 쓴다. 목표 = Claude가 멈춘 뒤 다음 지시까지의 빈 시간을 줄이는 것.
> 상태: **시범(로컬·합성 데이터만)**. 어떤 훅·전역 설정·다른 프로젝트 설정에도 연결하지 않았다. 외부 발신·토큰·비용 없음. push/PR/배포 없음.
> 브랜치: `feat/maia-handoff-pilot`(워크트리 `/home/bestconsulting/mc-maia-handoff`, `main` 기준). 기존 `feat/wiki-kb-stage4` 체크아웃과 다른 프로젝트 체크아웃은 건드리지 않았다.

## 1. 기존 자산 재사용 (중복 구현 회피)

| 기존 자산 | 위치 | 이번에 가져온 것 |
|---|---|---|
| AIV 로컬 보고함 시범 `maia.outbox.v1` | AIV 워크트리 `feat/maia-outbox-pilot` `7a23eac`, L2 Codex r3 PASS | 독점 임시파일→하드링크 원자적 쓰기, 고정 키 중복방지(같은 내용=duplicate, 다른 내용=conflict), 읽기/ACK 분리, 소비자별 상태·잠금, **운영 ACK 비활성**, 테스트 ACK는 `mock-` 근거만, 불량 파일은 `rejected-<sha256 12자>`로만 보고, 소비자 상태 위조 시 전체 거부 |
| C6-4 승인 큐 | `~/.ai-bootstrap/c6-queue.js` | "승인 대기 = 실행하지 않음", 결정은 대표만, 에이전트 자기승인 금지 원칙 |
| MC relay hold/resume | `c3_mc_to_hermes.js` `reconcileHeldTasks` | 보류 작업은 결정이 날 때까지 상태 변경 없이 유지 → 승인 시 재인계 구조 |
| Stop 훅 | `~/.ai-bootstrap/hooks/post-task-l2.js` | 훅은 턴을 막지 않는다(실패해도 exit 0) 규칙 |

AIV 시범과 달라진 점: AIV 한정 → **5개 프로젝트 공통 + 라우팅**, 알림 3종(결정·완료·차단) → **Stop/오류 신호와 완료의 분리 + 다음 작업 인계 + 컨텍스트 체크포인트**. 언어는 MC MAIA 도구와 같은 Node(AIV 시범은 Python) — 두 구현의 파일 형식은 아직 통합하지 않았다(§7 결정 2).

## 2. 라우팅 (명시)

| 프로젝트 | 수신 경로 |
|---|---|
| BC (best-consulting-hp) | `BC_DESKTOP` |
| SF (StarFollow) | `SF_DESKTOP` |
| MD (ModuCare) | `MD_DESKTOP` |
| AIV (AIV-SYSTEM) | `AIV_DESKTOP` |
| MC (mission-control) | `MC_DESKTOP` |

이 표 밖의 프로젝트, `route ≠ ROUTES[project]`, 다른 프로젝트 폴더에 놓인 사건은 전부 거부한다. 인계함은 `<root>/<영역>/_dispatch/<ROUTE>/`.

## 3. 사건 스키마 (꼭 필요한 구조화 정보만)

공통 필드: `schema`(`maia.handoff.v1`)·`event_id`·`project`·`route`·`session_id`·`task_id`·`kind`·`at`(UTC 고정폭, 실제 파싱)·`synthetic`. 유형별 **정확한 필드 집합**만 허용(모르는/빠진 필드 거부).

| kind | 추가 필드 | 뜻 |
|---|---|---|
| `TURN_STARTED` | — | 사용자 입력 시작(UserPromptSubmit) |
| `STOP_SIGNAL` | — | **턴이 끝났다는 사실일 뿐**. 완료 아님 |
| `ERROR` | `reason` | 오류로 턴 종료 |
| `TASK_COMPLETED` | `commit`(40자 hex)·`evidence`(1~5, 각 120자 이하) | **증거가 있는 실제 완료**. 커밋이 그 프로젝트 저장소에 존재해야 생성됨 |
| `DECISION_REQUIRED` | `decision_id` | 대표 결정 대기 — 알림일 뿐 승인 아님 |
| `BLOCKED` | `reason` | 차단 |
| `NEXT_TASK` | `next_task_id`·`after_event_id` | 다음 작업 제안(승인 전엔 실행 안 됨) |
| `CONTEXT_CHECKPOINT` | `used_pct`·`doc_sha` | 60% 규칙 체크포인트 |

- `event_id = <PROJECT>-<KIND>-<sha256(project|kind|session|task|고정키) 16자>` = 파일 이름 = 중복 방지 키. Stop 훅이 두 번 발화해도 같은 ID → `duplicate`.
- 자유 문장(`reason`·`evidence`)은 짧은 상태 문장만: 줄바꿈·제어문자·백틱·8자리+ 숫자·32자+ 토큰형·이메일·자격증명 대입은 거부(패턴 기반, 보장 범위는 그 모양뿐).

## 4. 신호 vs 완료 구별 규칙

1. `Stop` 훅 입력 → **항상** `STOP_SIGNAL`. 어떤 경우에도 `TASK_COMPLETED`를 만들지 않는다.
2. 오류 표지(`error` 필드, 또는 `StopFailure` 이벤트명) → `ERROR`. ※ `StopFailure`가 이 환경에서 실제로 발화하는지는 **미검증**.
3. 사용자 중단(ESC)에는 Stop 훅이 발화하지 않는다(Claude Code 공식 문서 기준) → `TURN_STARTED` 이후 임계시간 동안 Stop/ERROR가 없으면 `INTERRUPTED_SUSPECTED`로 **추정**(기록하지 않는 파생 상태).
4. `TASK_COMPLETED`는 작업 세션이 커밋과 검증 근거를 명시해 `promoteCompletion`을 부를 때만 생긴다: 근거 0건 → `no-evidence`, 저장소에 없는 커밋 → `commit-not-in-repo`.
5. 수신자(워렌)는 받은 완료의 커밋을 **자기 쪽에서 다시** `git cat-file -e`로 확인한다(독립 검증). 다른 저장소로 검증하면 실패한다(시험으로 확인).

## 5. 인계 흐름 (워렌 1주기 `warrenCycle`)

```
읽기(비변경) → TASK_COMPLETED 커밋 재검증 → NEXT_TASK 판정
   판정: 미결 DECISION_REQUIRED 있음 → HOLD(decision-pending)
         거부(veto)된 결정 있음     → HOLD(decision-vetoed)
         다음 작업 승인 없음        → HOLD(approval-pending)
         승인 기록 위조/불량        → HOLD(approval-invalid)
         거부(veto)                 → STOP(인계 없음)
         선행 완료가 같은 작업·세션 아님 → HOLD(predecessor-mismatch)
         선행 완료 미검증           → HOLD(predecessor-unverified)
         그 외                      → DISPATCH(라우트 인계함에 1회 생성) → 기동(1회 표지) → ACK
```
- HOLD 건은 ACK하지 않는다 → 다음 주기에 다시 보인다(누락 없음·재시도).
- **최대 1회 기동**: 기동 **전에** `<dispatch>.claim`을 독점 생성 → 기동 → 성공 시 `.launched` 표지. 기동 실패가 확인되면 claim 해제 → ACK 안 함 → 다음 주기 재시도. claim은 있는데 `.launched`가 없으면(동시 주기·기동 중 강제종료) **재기동하지 않고** `launch-unconfirmed`로 보류 — 사람이 실제 기동 여부를 확인하고 claim을 지운다(중복 기동보다 보류가 안전).
- 승인 기록: 이름공간 분리 `approvals/task/<id>.json`·`approvals/decision/<id>.json`, `approved_by='owner'` + `mock-` 근거. 한 번 쓰면 바뀌지 않는다. **운영 영역 승인은 쓰기도 막혀 있고, 손으로 쓴 운영 승인 파일도 판독기가 무효 처리한다**(대표 승인 채널 미정 — §10 결정 1). 결정은 '승인'으로만 해소되고, 거부된 결정은 대표가 방향을 다시 줄 때까지 그 프로젝트 인계를 멈춘다.
- 턴 식별: 실제 훅 입력에는 턴 ID가 없다 → CLI가 트랜스크립트 마지막 기록 `uuid`를 턴 키로 쓴다(같은 Stop 재발화 = duplicate, 다음 턴 = 새 사건). 트랜스크립트를 못 읽으면 사건 시각(초)으로 대체.

## 6. 컨텍스트 60% 규칙

`contextGuard`: 사용률 < 60 → 계속. ≥ 60 → ① 체크포인트 문서 저장(project·session_id·task_id·state·next_entry·commit·used_pct) → ② 다시 읽어 sha256 일치 + 필수값 존재 확인 → ③ 그때만 `reset-allowed`. 저장 실패·읽기 불일치·필수값 누락 → `reset-blocked`.
사용률은 트랜스크립트 마지막 assistant `usage`(input+cache_read+cache_creation+output) ÷ 창 크기로 추정(`estimateContextPct`). **리셋(/clear) 자체는 훅이 실행할 수 없다** — 판정만 내고 실행은 세션/대표가 한다.

## 7. 검증 결과

`node --test scripts/maia-handoff/handoff-bus.test.cjs` → **18 통과 / 0 실패**(기본 12 + 리뷰 지적 재현 6). 합성 데이터·임시 루트만 사용.

| 요구 항목 | 시험 | 결과 |
|---|---|---|
| 라우팅 5종·불일치 거부 | 라우팅 | ✅ |
| Stop/오류 ≠ 완료 | Stop/오류 신호 ≠ 작업 완료 | ✅ |
| 중복 수신 | 중복 수신(같은 Stop 2회·충돌·읽기 비변경·ack 멱등) | ✅ |
| 재시작 | 별도 프로세스 CLI 기록·읽기·ack 후 상태 유지 / 인계 후 ACK 전 중단 → 재실행 시 기동 1회 | ✅ |
| 누락/재시도 | 불량 파일만 제외 / 기동 실패 → ACK 안 함 → 다음 주기 성공 / 소비자 상태 위조 전체 거부 | ✅ |
| 프로젝트 분리 | AIV·MD 동시, ack·인계·라우트 분리, 잘못된 저장소 검증 실패, 다른 폴더 사건 거부 | ✅ |
| 승인 대기 중 자동 실행 차단 | 결정 미결·미승인·위조 승인·veto → 기동 0회 / 승인된 다음 작업이 있어도 결정 미결이면 차단 | ✅ |
| 승인된 다음 작업 인계 | 승인 후 해당 라우트로 1회 인계·기동 | ✅ |
| 60% 규칙 | 59.9 계속 / 60 save→읽기 확인→허용 / 불일치·읽기 실패·필수값 누락 차단 / 트랜스크립트 추정 60.3% | ✅ |
| 운영 영역 | 합성 혼입 거부·운영 ACK 거부 | ✅ |

**변이 검사 20종 전부 검출**(승인·결정·거부된 결정 건너뛰기, 커밋 검증 건너뛰기, Stop→완료 오분류, 60→61 임계, 읽기 확인 제거, NaN 허용, 운영 ACK·운영 승인 허용, 중복 기동·claim 제거, 선행 완료 결합 제거, 라우트 검사 제거, 폴더 혼입 허용, 소비자 상태 위조 허용, 기동 실패 후 ACK, owner 검사 제거, 턴 키 제거, 같은 초 순서). 도중에 4종(결정 건너뛰기·거부된 결정·운영 승인·owner)이 다른 검사에 가려 살아남았고, 각 검사만 단독으로 잡히도록 시험을 보강한 뒤 검출됨.

**합성 AIV·MD 시범 실측**(`node scripts/maia-handoff/pilot.cjs`, WSL, 2026-12-13): 두 프로젝트 모두 Stop 2회 → `written`/`duplicate`, 승인 전 주기 `approval-pending` 보류·기동 0회, 승인 후 주기에서 독립 검증 1건 → 각자 라우트(`AIV_DESKTOP`/`MD_DESKTOP`)로 인계 → **MOCK 기동** 1회 → ACK 2건. 승인 기록→인계 완료 ≈ 0.19~0.28초, Stop→인계 전체 ≈ 0.7~0.8초(2회 실행)(시범 내부 처리 시간 — 사람 승인 대기·주기 간격은 포함 안 됨). 실기동 탐침(MC): `launched:false, reason:NO_SUPPORTED_LAUNCH_PATH` → 인계 기록(`_dispatch/MC_DESKTOP/`)은 생기지만 기동 표지 없음·ACK 0건(다음 주기 재시도 상태로 남음).

## 8. 미검증·누락 (정직 보고)

- **워렌 실제 기동 경로 없음**: MC·`~/.ai-bootstrap`에 Windows 데스크톱 세션(BC/SF/MD/AIV/MC_DESKTOP)이나 워렌을 깨우는 지원 경로가 없다. 시범의 기동은 전부 **MOCK**이며 실기동이라 부르지 않는다. Gmail·GitHub 시험은 "수신"까지만 확인되었고 워렌 자동 기동은 미확인, 텔레그램은 보류 — 이번 작업도 이 상태를 바꾸지 않았다.
  - 대체 절차(현행): 워렌(또는 대표)이 `node scripts/maia-handoff/handoff-bus.cjs read --root <루트> --area test --project <P> --consumer warren`으로 조회 → 인계함 `_dispatch/<ROUTE>/`의 다음 작업을 해당 데스크톱 세션에 수동 전달.
- **훅 미연결**: Stop/UserPromptSubmit 훅에 `hook` CLI를 등록하지 않았다(전역 설정 변경 금지). 따라서 실제 Claude 세션의 신호는 아직 한 건도 기록되지 않는다. 훅 입력 모양은 합성 JSON으로만 시험했다.
- `StopFailure` 실발화, 사용자 중단 시 Stop 미발화는 문서 기준이며 이 환경 실측 아님.
- 다중 **프로세스** 동시 ack 경합 미시험(잠금은 `wx` 파일, 30초 넘은 잔존 잠금은 원자적 rename으로 한 대기자만 인수). 동시 주기 중복 기동은 같은 프로세스 재진입으로만 시험했다.
- `launch-unconfirmed` 보류는 자동 해소되지 않는다 — 사람이 claim 파일을 지워야 한다. 검사-사용 사이 경합(TOCTOU)은 막지 못함 — 로컬 단일 사용자 전제.
- 대표 승인 채널: 시범은 test 영역 `mock-` 승인만. 에이전트가 승인 파일을 직접 쓰는 것을 기술적으로 막는 장치(게이트 보호 경로 등록)는 **없음** — 판독기는 `approved_by='owner'` 형식만 본다.
- 컨텍스트 창 크기는 호출자가 넘긴다(모델별 값 하드코딩 안 함). 리셋 실행은 수동.
- L2(Codex/Gemini) 교차검증 미실행 — 외부 호출·비용 금지 지시. 대신 세션 내 독립 리뷰 에이전트 1회(결과는 §9).

## 9. 독립 리뷰 반영

리뷰 에이전트(새 컨텍스트, 읽기 전용)가 재현 스크립트로 7건 + 부수 3건을 지적. **전건 수정 + 재현 시험 추가**(R1~R7).

| # | 심각도 | 지적 | 수정 |
|---|---|---|---|
| R1 | BLOCKER | 운영 영역에 손으로 쓴 승인 파일(`approved_by:'owner'`)로 인계·기동 가능 | 판독기가 운영 승인 무효 처리 + test는 `mock-` 근거 필수 |
| R2 | MAJOR | 결정과 작업 승인이 같은 이름공간 → 작업 승인이 결정을 해소, 거부된 결정도 '해소'로 셈 | `approvals/task/`·`approvals/decision/` 분리, 결정은 승인으로만 해소, 거부 시 `decision-vetoed` 보류 |
| R3 | MAJOR | 주기에 잠금 없음·기동 뒤에 표지 → 동시 주기/기동 중 강제종료 시 2회 기동 | 기동 전 독점 claim, 미확인 claim은 `launch-unconfirmed` 보류(최대 1회) |
| R4 | MAJOR | 선행 완료가 다음 작업의 작업과 묶여 있지 않음 | 선행 완료의 `task_id`·`session_id`가 NEXT_TASK와 같아야 함 |
| R5 | MAJOR | 실제 훅 입력엔 턴 키가 없어 한 작업의 모든 턴이 같은 ID → 2번째 턴 신호 소실 | CLI가 트랜스크립트 마지막 uuid를 턴 키로, 없으면 사건 시각 |
| R6 | MINOR | 같은 초 시작·Stop 순서에 따라 거짓 중단 의심 | 같은 시각이면 TURN_STARTED를 먼저 정렬 |
| R7 | MINOR | 비-Stop 훅의 `error` → ERROR, `used_pct:NaN` → 리셋 허용, save 예외 누출, commit 줄바꿈 주입 | Stop 계열만 ERROR, NaN=unknown, save 실패=reset-blocked, commit 형식 검사 |
| 부수 | MINOR | 잔존 잠금 동시 인수, 기동기 비객체 반환 시 주기 전체 실패, 같은 다음 작업 재제안 시 미기동 ACK | rename 인수, 비객체=launcher-error, 인계 ID에 선행 완료 포함 |

리뷰가 계약대로 확인한 항목: Stop은 절대 완료가 되지 않음, 잘못된 프로젝트·라우트·폴더 거부, read 비변경, 소비자별·멱등 ack, 운영 ACK 비활성, 기동 실패 미ACK.

## 10. 다음 결정 (대표님)

1. **운영 승인 채널**: 대표 승인을 어디서 받을지(MC 대시보드 C6-4 승인 UX 재사용 / 텔레그램 / 프로젝트 대화) + 승인 파일 경로를 게이트 보호 경로(T3)에 넣을지.
2. **AIV `maia.outbox.v1`과의 통합**: AIV 시범을 이 공통 계약으로 흡수할지(권장: MC 계약을 정본으로, AIV는 어댑터), 아니면 두 형식 병존.
3. **훅 연결(전역 설정 변경)**: `Stop`·`UserPromptSubmit`에 `hook` CLI를 test 영역으로 먼저 연결해 실제 세션 신호를 모을지.
4. **워렌 기동 경로**: 지원 경로를 무엇으로 만들지(예: Windows 작업 스케줄러 + `claude -p` 데스크톱 세션, MC relay 확장). 정해지기 전까지 기동은 MOCK + 수동 전달.
5. 운영 ACK 활성화 조건(전달 근거 형식).
