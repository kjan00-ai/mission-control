# MC 단일 슬롯 적용 런북 — 완료 레코드 → 워렌 재개 (2026-12-13)

> 지시 `[MC-MAIA-APPLY-PACKAGE-2127]`. 설계: `docs/multiagent/designs/2026-12-13-codex-bridge-slot-design.md`(`220b811`).
> 범위: **MC 전용, 기본 꺼짐, 3분 이하 파일럿**. 다른 프로젝트·전역 훅·설치·스케줄러·외부 발신·push/PR 없음.
> 코드: `scripts/maia-handoff/slot-waiter.cjs`(대기·검증, 읽기 전용) · `scripts/maia-handoff/slot-cli.cjs`(로컬 arm/publish/close + 읽기 전용 preflight/status).

## 0. 근거가 된 실측 (지시자 기록, 이 세션이 재현한 것과 구분)

| 회차 | 무엇 | 결과 | 출처 |
|---|---|---|---|
| q8n4 | 첫 대기 명령이 PATH 에서 node 를 못 찾아 실패. 그 뒤 Claude 가 발행했고, 발행 **뒤** 읽기로 확인 | 대기 경로 실패 — **성공으로 세지 않는다** | 지시자 |
| r7c2 | 21:26:17 KST Codex 실제 PID 대기 시작·기록 부재 확인 → 21:26:45 Claude 33/33 뒤 발행 `MC-TASK_COMPLETED-f1b801e307cc8aa4` @`220b811` → 같은 초 Codex `verified` polls=30 exit 0 → 21:26:50 Codex 턴 완료 → native childTurnTerminal 로 워렌 실기동 → 워렌 독립 확인·33/33 재실행 | **1회 성공(native 경로)** | 지시자 + 이 세션의 발행 출력 |

이 세션이 직접 확인한 것: 두 발행의 `published` 응답·event_id·시각, 이번 패키지의 합성 시험. 워렌·Codex 쪽 시각과 기동은 지시자 실측이다.

이번 패키지에서 새로 찾은 결함: q8n4 대책으로 node 를 절대 경로로 넘겨도 **검증 단계가 `git` 을 PATH 에서 찾는다** → PATH 가 비면 `commit-unverified` 로 거부. `preflight` 가 git 절대 경로도 찾아 `--git` 으로 넘기도록 고쳤고, 회귀 시험으로 고정했다.

## 1. 역할

| 역할 | 하는 일 | 하지 않는 일 |
|---|---|---|
| **대표님** | 슬롯 1개 승인(arm 실행 또는 지시), 필요 시 명시 종료(close), 재개 후 다음 작업 승인 | — |
| **워렌** | preflight 출력의 `wait_argv` 그대로 관리 Codex 1개 시작, 재개 뒤 §3 확인, 다음 작업 지시 | 슬롯 재무장 반복(=폴링), 검증 없는 착수 |
| **관리 Codex** | `wait_argv` 명령 1개만 실행(읽기 전용), 결과 JSON 을 최종 출력으로 내고 종료 | 파일 쓰기, 다른 명령 |
| **Claude(MC 세션)** | 작업 + 시험 통과 뒤 `publish` 1회(창 안) | arm·재무장·재시도·다른 슬롯 발행 |

## 2. 절차 (한 번에 한 슬롯)

공통: `ROOT=/tmp/maia-mc-<짧은꼬리>`(절대 경로), `REPO=/home/bestconsulting/mc-maia-handoff`, `CLI=$REPO/scripts/maia-handoff/slot-cli.cjs`. 쓰기 명령에만 `MAIA_MC_SLOT_ENABLE=1` 을 그 명령 하나에 붙인다(셸·전역에 export 하지 않는다).

1. **arm** (대표님):
   `MAIA_MC_SLOT_ENABLE=1 node $CLI arm --root $ROOT --slot MC-SLOT-YYYYMMDD-xxxx --task <작업ID> --window-sec 150 --approval-ref mock-owner-YYYYMMDD-xxxx`
   - project 는 MC 로 고정. 같은 루트에 열린 슬롯(무장·미게시·미닫힘·마감 전)이 있으면 `another-slot-open` 으로 거부.
2. **preflight** (워렌 또는 대표님, 읽기 전용): `node $CLI preflight --root $ROOT --slot <SLOT> --repo $REPO --max-sec 150`
   - `status:"ok"` 일 때만 진행. 출력의 `wait_argv` 에 node·대기 스크립트·git 이 모두 **절대 경로**로 들어 있다. 이 배열을 그대로 관리 Codex 에 넘긴다(셸 문자열로 다시 조립하지 않는다).
3. **wait** (관리 Codex): `wait_argv` 실행 → 종료 코드 0 verified / 3 timeout / 4 rejected. 대기는 마감 = min(arm 마감, `--max-sec`) 에서 끝난다.
4. **publish** (Claude, 창 안 1회):
   `MAIA_MC_SLOT_ENABLE=1 node $CLI publish --root $ROOT --slot <SLOT> --repo $REPO --session <실제 세션 UUID> --commit <기대 HEAD> --evidence "<실제 통과 수 한 줄>"`
   - commit 은 저장소 실제 HEAD 로 정해지고 `--commit` 이 다르면 `head-mismatch`. 시험 실패·HEAD 불일치·만료·읽기 오류면 **발행하지 않는다**.
   - 게시는 원자적 독점 생성(임시 파일 → fsync → link). 대기자는 부분 JSON 을 볼 수 없고, 동시 발행은 정확히 1건만 이긴다(나머지 `exists`).
5. **close** (필요 시, 대표님): `MAIA_MC_SLOT_ENABLE=1 node $CLI close --root $ROOT --slot <SLOT> --reason owner-cancel`
   - 아무것도 지우지 않고 닫힘 표지 1건만 만든다. 닫힌 슬롯은 게시를 거부하고, 대기자는 즉시 `closed`(종료 4)로 끝난다. 이미 게시된 슬롯은 닫지 않는다(`already-published`).
6. **status** (누구나, 읽기 전용): `node $CLI status --root $ROOT --slot <SLOT>`.

## 3. 재개 뒤 확인 (워렌 — 다음 작업 지시 전)

1. **이벤트 일치**: Codex 출력 `slot_id`·`event_id`·`task_id`·`commit`·`published_at` 이 슬롯 파일과 같다. `event_id` 는 (MC·TASK_COMPLETED·session·task·commit) 해시라 직접 재계산해 맞춘다.
2. **턴 일치**: 워렌을 깨운 child turn 이 바로 그 관리 Codex 실행의 종료다(다른 턴·이전 Codex 아님). 시각 순서 armed_at ≤ published_at ≤ checked_at ≤ 워렌 수신.
3. **커밋 일치**: `git -C $REPO cat-file -e <commit>^{commit}` 성공 + 기대 HEAD 와 같음. 독립 시험 재실행 수가 증거 줄과 같음.
4. **중복 실행 방지**: 같은 `slot_id`/`event_id` 로 다음 작업을 두 번 지시하지 않는다. 슬롯은 1회용(재무장·덮어쓰기 불가) → 워렌은 처리한 slot_id 를 기억하고, 이미 처리한 ID 로 다시 깨워지면 아무것도 하지 않는다.
5. **착수 확인**: 다음 작업을 지시한 뒤 MC 세션이 실제로 그 작업 ID 를 받아 시작했다는 근거(응답의 작업 ID 등)를 본 뒤에야 "이어짐"으로 기록한다. 지시만 보낸 상태는 미착수다.

## 4. 60% 규칙 (컨텍스트)

MC 세션의 컨텍스트 사용률이 **60% 이상**이면 새 슬롯 작업을 받기 전에 `contextGuard`(handoff-bus.cjs) 절차를 따른다: 체크포인트 저장 → 다시 읽어 sha256·필수값 확인 → 그때만 리셋 허용. 저장·읽기 실패면 리셋 금지·보고. 리셋(/clear) 자체는 세션/대표님이 실행한다. 60% 이상인 세션에서 슬롯 작업을 시작하지 않는다(창 안에 끝내지 못할 위험).

## 5. 무엇을 성공으로 세는가

**성공 1회** = 같은 slot_id 로 ① arm 이 대기 시작보다 먼저 ② 대기 중 레코드 부재 확인 ③ 창 안 게시 ④ 관리 Codex `verified` 종료 0 ⑤ 그 종료로 워렌 실기동 ⑥ §3 확인 1~3 통과 — 이 전부가 기록으로 남을 때만.

성공으로 **세지 않는다**:
- 만료(timeout), 닫힘(closed), 거부(rejected) — 정상 동작이지만 연결 성공이 아니다.
- `sleep_detected:true`(PC 절전으로 시계가 건너뜀) — verified 여도 실시간 연결 증거가 아니다.
- **3분을 넘는 작업**: 창 상한 180초를 넘기면 그 작업은 이 경로의 대상이 아니다. 창을 늘리거나 재무장을 반복해 이어 붙인 것도 성공이 아니다.
- 발행 뒤에 대기를 시작해 읽은 경우(q8n4 형태), 사람이 대기 명령을 대신 실행한 리허설.

## 6. 지금 가능한 것 vs 미해결

| 구분 | 상태 |
|---|---|
| **3분 이하 MC 파일럿**(마무리 직전 짧은 작업, 대표님이 슬롯마다 승인) | **가능** — r7c2 1회 native 성공, 이 패키지로 절대 경로·원자 게시·명시 종료 보강 |
| 상시 대기(항상 열린 슬롯) | **미해결** — 설계상 금지(한 번에 한 슬롯, 재무장 반복 = 폴링) |
| 3분 넘는 장시간 작업의 자동 복귀 | **미해결** — 이 경로로 약속하지 않는다. 다른 콜백 경로는 실측된 것이 없다 |
| 다른 프로젝트(BC·SF·MD·AIV) | **범위 밖** — arm 단계에서 거부(MC 전용) |
| 실제 승인 형식(mock- 이외) | **미정** — 시범 동안 `mock-` 근거만. 승인 채널 결정은 별도 |
| Windows 경로(설계 2안) | 미검증·별도 승인 |

## 7. 시험 (같은 환경 명령)

```
cd /home/bestconsulting/mc-maia-handoff
node --test scripts/maia-handoff/handoff-bus.test.cjs scripts/maia-handoff/wake-adapter.test.cjs scripts/maia-handoff/slot-waiter.test.cjs scripts/maia-handoff/slot-cli.test.cjs
```

- 기대: **43 / 43** (기존 33 + 신규 `slot-cli` 10). WSL 에서 node v24.18.0(인터랙티브)·v22.22.3(서비스 판) 둘 다 실측 43/43. 합성·임시 폴더만 쓰고 `/tmp/maia-mc-*` 실제 슬롯은 건드리지 않는다.
- 신규 시험: 기본 꺼짐(파일 0개) · MC 전용·한 슬롯 · publish HEAD/증거/만료 · 명시 종료 즉시 `closed` · 원자적 게시(쓰는 동안 최종 이름 없음, 임시 파일 잔존 0) · 부분 JSON 1회 재확인 · **별도 프로세스 6개 동시 publish → 정확히 1건** · preflight 절대 경로 + PATH 없는 실행에서 verified(그리고 `--git` 없으면 실패 — 이번 결함 회귀) · status/사용법 · 정적(대기 경로 쓰기 API 없음, CLI 외부 통신 없음, git 은 rev-parse 만).
- 변이 16종 중 15종 검출. 남은 1종(부분 JSON 재확인 카운터 재설정)은 도달 불가 경로라 코드에서 제거했다.

## 8. 배포 체크 · 되돌리기

배포(= 이 브랜치 코드를 실제 슬롯에 쓰기) 전:
- [ ] §7 명령 43/43, 실행한 HEAD 기록
- [ ] `node $CLI preflight ...` `status:"ok"`, `wait_argv` 의 세 경로가 절대 경로이고 존재
- [ ] 워렌 허용 실행 경로가 `--max-sec` 동안 막혀 기다리는 명령을 허용하는지(시간 제한이 더 짧으면 `--max-sec` 을 그보다 짧게)
- [ ] 슬롯 루트에 열린 다른 슬롯 없음(`status` 의 `open_slots`)
- [ ] MC 세션 컨텍스트 60% 미만
- [ ] 쓰기 명령에만 `MAIA_MC_SLOT_ENABLE=1` 을 붙였고 전역 export 없음

되돌리기:
- **즉시 정지**: `MAIA_MC_SLOT_ENABLE` 을 붙이지 않으면 쓰기 명령은 아무것도 하지 않는다(기본 꺼짐). 열린 슬롯은 `close` 로 닫는다 → 대기 Codex 즉시 종료.
- **코드**: 이 패키지 커밋을 `git revert <커밋>` 하면 `220b811` 상태로 돌아간다. 훅·스케줄러·설정 변경이 없으므로 그 외 되돌릴 것 없음.
- **슬롯 파일**: `$ROOT/slots/` 의 파일은 기록이다. 지우지 말고 보존한다(정리 필요 시 대표님 판단).
- 호환: `slot-waiter.cjs wait` 의 기존 인자는 그대로 동작한다(`--git` 은 선택). 바뀐 점: arm 은 MC 만 받는다, 게시 파일은 원자적으로 생긴다, `.closed.json` 이 있으면 대기자가 `closed` 로 끝난다.
