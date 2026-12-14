# MC·AIV 단일 슬롯 적용 런북 — 완료 레코드 → 워렌 재개 (2026-12-13)

> 지시: `[MC-MAIA-APPLY-PACKAGE-2127]`(MC 패키지 `022c40e`) → `[MC-MAIA-AIV-LOCAL-ROUTING-2138]`(AIV 경로 추가).
> 설계: `docs/multiagent/designs/2026-12-13-codex-bridge-slot-design.md`(`220b811`).
> 범위:
> - **실제 적용은 MC·AIV 두 프로젝트뿐**이다. 기본 꺼짐이고, 창은 3분 이하다.
> - BC·SF·MD 는 허용 목록 밖이라 거부된다.
> - 전역 훅·설치·스케줄러·외부 발신·push/PR 없음.
>
> 코드: `scripts/maia-handoff/slot-cli.cjs`(중앙 프로젝트 표 + arm/publish/close + 읽기 전용 preflight/status) · `scripts/maia-handoff/slot-waiter.cjs`(대기·검증, 읽기 전용).

## 0. 근거가 된 실측

지시자 기록과 이 세션이 재현한 것을 구분한다.

| 회차 | 무엇 | 결과 | 출처 |
|---|---|---|---|
| q8n4 | 첫 대기 명령이 PATH 에서 node 를 못 찾아 실패했다. 그 뒤 Claude 가 발행했고, 확인은 발행 **뒤** 읽기였다 | 대기 경로 실패 — **성공으로 세지 않는다** | 지시자 |
| r7c2 | Codex 가 실제 PID 로 기다리며 기록 부재 확인 → Claude 33/33 뒤 발행 `MC-TASK_COMPLETED-f1b801e307cc8aa4` @`220b811` → Codex `verified` exit 0 → native childTurnTerminal 로 워렌 실기동 → 워렌 독립 재확인 | **1회 성공(native 경로)** | 지시자 + 이 세션의 발행 출력 |
| 022c40e | 43/43 | 워렌 독립 통과 | 지시자 |
| AIV 읽기 | WSL 에서 Windows git(`/mnt/c/Program Files/Git/cmd/git.exe`)을 argv 로 실행하고 `-C D:/Projects/Ai-Insight/AIV-SYSTEM-total-return` 를 준다. 실제 `a6c5742` 를 읽고, MC `220b811` 은 거부한다. Linux git 을 `/mnt/d` 에 쓰면 이 worktree 를 못 읽는다(gitfile 이 `D:/…` 경로) | 이 세션에서도 재현 | 지시자 + 이 세션(읽기 전용) |

**고친 결함 1 — 이전 패키지(`022c40e`)**
- 증상: node 를 절대 경로로 넘겨도 검증 단계는 `git` 을 PATH 에서 찾았다. 그래서 PATH 가 비면 정상 완료도 거부됐다.
- 수정: 대기 명령에 git 절대 경로를 넘긴다.

**고친 결함 2 — 이번 패키지**
- 증상: AIV 는 Linux git 으로 아예 읽을 수 없다.
- 수정: 프로젝트마다 git 과 저장소를 표로 고정해 분리했다.

## 1. 프로젝트 표 (중앙, `slot-cli.cjs` `PROJECTS`)

| | MC | AIV |
|---|---|---|
| 켜는 스위치(쓰기 명령 하나에만 붙임) | `MAIA_MC_SLOT_ENABLE=1` | `MAIA_AIV_SLOT_ENABLE=1` |
| 슬롯 루트 이름 | `/tmp/maia-mc-*` | `/tmp/maia-aiv-*` |
| 슬롯 ID | `MC-SLOT-YYYYMMDD-xxxx` | `AIV-SLOT-YYYYMMDD-xxxx` |
| 세션 라우트 | `MC_DESKTOP` | `AIV_DESKTOP` |
| git | Linux git(PATH 에서 찾은 절대 경로) | Windows `/mnt/c/Program Files/Git/cmd/git.exe`(고정) |
| 저장소 | `--repo <Linux 절대 경로>` | `D:/Projects/Ai-Insight/AIV-SYSTEM-total-return`(고정). `--repo` 로 다른 값을 주면 `repo-override-not-allowed` |
| 승인 세션·HEAD 고정(`--session --head`) | 선택이지만 **권장** | **필수**(`binding-required`) |

운영 규칙:
- `--project` 를 생략하면 MC 다. 기존 MC 명령은 그대로 동작한다.
- 한 루트에 열린 슬롯은 하나뿐이다. 프로젝트마다 루트가 다르다.
- 시험용 표 주입은 모듈 호출(`run(..., projects)`)에서만 된다. CLI 로 실행하면 항상 고정 표를 쓴다(시험으로 고정).
- 경로가 없으면 대체 경로로 넘어가지 않는다. 명확히 실패한다: `git-not-found`, `repo-head`, `repo-override-not-allowed`.

## 2. 역할

| 역할 | 하는 일 | 하지 않는 일 |
|---|---|---|
| **대표님** | 슬롯 1개 승인(arm 실행 또는 지시). 필요 시 명시 종료(close). 재개 후 다음 작업 승인 | — |
| **워렌** | preflight 출력의 `wait_argv` 를 **배열 그대로** 관리 Codex 1개로 실행한다. 재개 뒤 §4 를 확인하고 다음 작업을 지시한다 | 재무장 반복(=폴링). 검증 없는 착수. 셸 문자열로 다시 조립하기 |
| **관리 Codex** | `wait_argv` 명령 1개(읽기 전용)를 실행하고, 결과 JSON 을 최종 출력으로 낸 뒤 종료한다 | 파일 쓰기, 다른 명령 |
| **Claude MC 세션** | 작업과 시험 통과 뒤 WSL 에서 `publish` 1회(창 안) | arm·재시도·다른 슬롯이나 다른 프로젝트에 발행 |
| **Claude AIV 세션**(Windows) | preflight 가 준 `publish_argv_windows` 에 증거 한 줄만 채워 1회 실행 | 저장소·프로젝트·슬롯·세션·커밋 바꾸기 |

## 3. 절차 — 120초 안의 짧은 완료 검증 예시

공통 값:
- `CLI=/home/bestconsulting/mc-maia-handoff/scripts/maia-handoff/slot-cli.cjs`
- `NODE=<절대 경로 node>`
- 창은 120초이고, 대기 상한은 110초다.

### MC

```
# 1) arm (대표님) — 승인 세션·HEAD 고정
MAIA_MC_SLOT_ENABLE=1 $NODE $CLI arm --root /tmp/maia-mc-ab12 --slot MC-SLOT-20261214-ab12 --task MC-VERIFY-1 \
  --window-sec 120 --approval-ref mock-owner-20261214-ab12 --repo /home/bestconsulting/mc-maia-handoff --session <MC 세션 UUID> --head <현재 HEAD>
# 2) preflight (읽기 전용) → status:"ok" 이고 wait_argv 의 node·대기 스크립트·git 이 모두 절대 경로
$NODE $CLI preflight --root /tmp/maia-mc-ab12 --slot MC-SLOT-20261214-ab12 --repo /home/bestconsulting/mc-maia-handoff --max-sec 110
# 3) wait (관리 Codex) = wait_argv 그대로. 종료 코드 0 verified / 3 timeout / 4 rejected
# 4) publish (MC Claude, 시험 통과 후 1회)
MAIA_MC_SLOT_ENABLE=1 $NODE $CLI publish --root /tmp/maia-mc-ab12 --slot MC-SLOT-20261214-ab12 --repo /home/bestconsulting/mc-maia-handoff \
  --session <같은 UUID> --commit <같은 HEAD> --evidence "maia-handoff tests 53 of 53 pass"
# 5) close (필요 시) — 지우지 않고 닫힘 표지만
MAIA_MC_SLOT_ENABLE=1 $NODE $CLI close --root /tmp/maia-mc-ab12 --slot MC-SLOT-20261214-ab12 --reason owner-cancel
```

### AIV

```
# 1) arm (대표님, WSL) — 세션·HEAD 필수. 저장소는 표가 고정
MAIA_AIV_SLOT_ENABLE=1 $NODE $CLI arm --project AIV --root /tmp/maia-aiv-cd34 --slot AIV-SLOT-20261214-cd34 --task AIV-VERIFY-1 \
  --window-sec 120 --approval-ref mock-owner-20261214-cd34 --session <AIV 세션 UUID> --head <AIV 현재 HEAD>
# 2) preflight (읽기 전용)
$NODE $CLI preflight --project AIV --root /tmp/maia-aiv-cd34 --slot AIV-SLOT-20261214-cd34 --max-sec 110
#    → wait_argv: [node, slot-waiter.cjs, wait, --root, …, --repo, D:/Projects/Ai-Insight/AIV-SYSTEM-total-return, --git, /mnt/c/Program Files/Git/cmd/git.exe, --max-sec, 110]
#    → publish_argv_windows: AIV 세션이 쓸 좁은 명령(아래)
# 3) wait (관리 Codex) = wait_argv 그대로(WSL 안에서)
# 4) publish (AIV Claude, Windows) — publish_argv_windows 의 <EVIDENCE_ONE_LINE> 만 채워 argv 로 실행
wsl.exe -d Ubuntu -u bestconsulting --cd /home/bestconsulting/mc-maia-handoff -- /usr/bin/env MAIA_AIV_SLOT_ENABLE=1 <node 절대경로> <slot-cli.cjs 절대경로> \
  publish --project AIV --root /tmp/maia-aiv-cd34 --slot AIV-SLOT-20261214-cd34 --session <arm 의 세션> --commit <arm 의 HEAD> --evidence "<실제 통과 수 한 줄>"
# 5) close (필요 시, WSL)
MAIA_AIV_SLOT_ENABLE=1 $NODE $CLI close --project AIV --root /tmp/maia-aiv-cd34 --slot AIV-SLOT-20261214-cd34 --reason owner-cancel
```

**AIV 게시자의 Windows→WSL 좁은 명령**

명령의 모양:
- `wsl.exe` 로 고정 배포판·사용자·작업 폴더를 지정하고, `env` 로 AIV 스위치 하나만 켠다.
- 그 뒤 절대 경로 node 로 이 CLI 의 `publish` 하나만 실행한다.
- `--repo` 인자가 없다. 저장소는 표에 고정이고, 다른 값을 주면 거부한다.

검증 상태:
- 이 세션은 WSL 안에서 같은 `wsl.exe` 를 같은 argv 모양으로 실행해 봤다. 읽기 전용 `status` 로만 실행했고(쓰기 없음) exit 0 이었다.
- **AIV Windows 세션 쪽에서 실제로 실행한 적은 아직 없다.** 첫 실측은 워렌 L2 뒤 AIV 한 슬롯에서 한다.

실패 시 동작:
- `wsl.exe` 실패, 배포판 없음, node 경로 없음은 모두 종료 코드 ≠ 0 이다.
- 이때 발행하지 않고 이유만 보고한다. 다른 경로로 재시도하지 않는다.

**발행하지 않는 경우(공통)**
- 시험 실패
- HEAD 가 승인값과 다름(`head-mismatch`, preflight 에선 `head-moved`)
- 세션 다름(`session-mismatch`)
- 만료(`window-closed`)
- 닫힘(`closed`)
- 이미 발행됨(`exists`)
- 읽기 오류·손상(`json`, `repo-head`)
- 다른 프로젝트·저장소(`*-project-mismatch`, `repo-mismatch`, `repo-override-not-allowed`)

## 4. 재개 뒤 확인 (워렌 — 다음 작업 지시 전)

1. **이벤트 일치**: Codex 출력의 다음 값이 슬롯 파일·arm 과 같다 — `slot_id`·`event_id`·`project`·`route`·`session_id`·`task_id`·`commit`·`published_at`.
   - `event_id` 는 (project·TASK_COMPLETED·session·task·commit) 해시다. 직접 재계산해 맞춘다.
2. **턴 일치**: 워렌을 깨운 child turn 이 바로 그 관리 Codex 실행의 종료여야 한다.
   - 시각 순서: armed_at ≤ 이벤트 at ≤ published_at ≤ checked_at ≤ 워렌 수신.
   - 이 중 이벤트 at 이 arm 보다 이르거나 게시보다 늦으면 대기자가 이미 `stale-event` 로 거부한다(old record 차단).
3. **커밋 일치**: 프로젝트 표의 git 으로 `cat-file -e <commit>^{commit}` 이 성공하고, 그 값이 arm 의 HEAD 와 같아야 한다.
   - MC 는 Linux git, AIV 는 Windows git.exe + `-C D:/…` 를 argv 로 쓴다.
   - 독립 시험을 다시 실행한 수가 증거 줄과 같아야 한다.
4. **중복 실행 방지**: 슬롯은 1회용이다(재무장·덮어쓰기 불가, 동시 발행은 1건만 이김). 워렌은 처리한 `slot_id` 를 기억한다. 같은 ID 로 다시 깨워지면 아무것도 하지 않는다.
5. **착수 확인**: 다음 작업을 지시한 뒤, 해당 라우트 세션(`MC_DESKTOP`/`AIV_DESKTOP`)이 그 작업 ID 로 시작했다는 근거를 본 뒤에야 "이어짐"으로 기록한다.
6. **따로 지시가 있으면 뒤따라 실행하지 않는다**: 대표님이 그 세션에 별도 지시를 했거나 진행 중인 사람 작업이 있으면, verified 여도 다음 작업을 자동 지시하지 않는다. 대표님께 보고만 한다. 슬롯은 "이 한 작업이 끝났다"는 사실만 전달할 뿐, 다음 작업 승인을 대신하지 않는다.

## 5. 60% 규칙 (컨텍스트)

- MC·AIV 세션의 컨텍스트 사용률이 **60% 이상**이면 새 슬롯 작업을 받기 전에 `contextGuard`(handoff-bus.cjs) 절차를 따른다:
  1. 체크포인트를 저장한다.
  2. 다시 읽어 sha256·필수값을 확인한다.
  3. 확인이 끝난 경우에만 리셋을 허용한다.
- 저장·읽기에 실패하면 리셋하지 않고 보고한다.
- 리셋(/clear) 자체는 세션이나 대표님이 실행한다.
- 60% 이상인 세션에서는 슬롯 작업을 시작하지 않는다.

## 6. 무엇을 성공으로 세는가

**성공 1회**는 같은 slot_id 로 아래가 **모두** 기록에 남을 때만이다:
1. arm 이 대기 시작보다 먼저다.
2. 대기 중 레코드 부재를 확인했다.
3. 창 안에서 게시했다.
4. 관리 Codex 가 `verified` 로 종료했다(코드 0).
5. 그 종료로 워렌이 실기동했다.
6. §4 의 1~3 이 통과했다.

MC 와 AIV 는 따로 센다.

**세지 않는 경우**:
- timeout, closed, rejected
- `sleep_detected:true`(PC 절전으로 시계가 건너뜀)
- 3분을 넘는 작업, 창을 늘리거나 재무장을 반복해 이어 붙인 것
- 발행 뒤에 대기를 시작한 경우(q8n4 형태)
- 사람이 대기 명령을 대신 실행한 리허설

## 7. 지금 가능한 것 vs 미해결

| 구분 | 상태 |
|---|---|
| **3분 이하 MC 파일럿** | 가능. r7c2 1회 native 성공 |
| **3분 이하 AIV 파일럿** | 구현과 합성 시험은 완료. Windows git 읽기는 실측했다. **실제 1회는 미실행** — 워렌 L2 뒤 한 슬롯으로 실측한다. AIV 세션의 `wsl.exe` 게시도 그때 처음 실행된다 |
| 긴 작업의 상시 자동 복귀 | **아님/미해결**. 이 경로는 슬롯마다 승인하는 짧은 완료 검증 전용이다. 상시 열린 슬롯, 재무장 반복, 3분 넘는 대기를 약속하지 않는다. 다른 콜백 경로는 실측된 것이 없다 |
| 다른 프로젝트(BC·SF·MD) | 범위 밖. 허용 목록 밖이라 거부된다 |
| 실제 승인 형식(mock- 외) | 미정. 시범 동안은 `mock-` 근거만 쓴다 |

## 8. 시험 (같은 환경 명령)

```
cd /home/bestconsulting/mc-maia-handoff
node --test scripts/maia-handoff/handoff-bus.test.cjs scripts/maia-handoff/wake-adapter.test.cjs scripts/maia-handoff/slot-waiter.test.cjs scripts/maia-handoff/slot-cli.test.cjs scripts/maia-handoff/slot-cli-aiv.test.cjs scripts/maia-handoff/next-link.test.cjs scripts/maia-handoff/stall-reconcile.test.cjs
```

저부하로 돌릴 때는 파일 하나씩 `nice -n 10 node --test --test-concurrency=1 <파일>` 로 순차 실행한다(§10.6).

**결과**: **69 / 69** = 53 + 다음 작업 연결 9(§10) + 상태 대조 7(§11). 아래 53 의 내역은 AIV 추가 당시 기록이다.

**AIV 추가 당시 결과**: **53 / 53**(기존 43 + AIV 10). WSL 에서 node v24.18.0 과 v22.22.3 둘 다 실측했다. 쓴 것은 합성 저장소와 임시 폴더뿐이다. 실제 AIV worktree 는 Windows git.exe 로 읽기만 했다(없으면 그 시험만 건너뜀). 실제 슬롯이나 발행은 없다.

**AIV 신규 시험**:
- 스위치는 프로젝트별이다. MC 스위치로 AIV 가 켜지지 않는다.
- 교차 프로젝트를 거부한다: 루트·슬롯 접두·이벤트 프로젝트. `__proto__` 같은 이름도 거부한다.
- 바인딩은 필수이고, 승인 HEAD 는 현재 HEAD 여야 한다. 저장소 오버라이드는 금지다.
- 세션·HEAD 가 정확히 일치해야 발행된다. 대기는 같은 저장소에서만 verified 이고, 교차 저장소는 `repo-mismatch` 다.
- 승인 뒤 HEAD 가 움직이면 발행을 거부한다.
- old record 를 거부한다: arm 이전 이벤트, 게시 이후 이벤트, 이전 HEAD 커밋.
- 다른 세션 기록, 손상된 기록, 만료된 슬롯은 거부한다.
- preflight 가 고정 git·저장소로 대기 명령을 만들고, 좁은 Windows 명령을 만든다. git 이 없으면 명확히 실패한다.
- PATH 없는 별도 프로세스 대기가 verified 로 끝난다.
- CLI 진입점은 시험용 표 주입을 받지 않는다.
- 실제 AIV worktree 를 읽기 전용으로 확인한다: HEAD 를 읽고, `a6c5742` 는 있고, MC `220b811` 은 없고, Linux git 은 실패한다.
- 손으로 고친 arm 과 바인딩 없는 AIV arm 을 거부한다. MC 엄격 모드에서 같은 HEAD 를 가진 클론 저장소로 발행하면 거부한다.

**변이 검사**: 23종 중 20종을 검출했다. 남은 3종은 다음과 같다.
- 1종은 동작을 바꾸지 않는 변이였다.
- 2종은 중복 방어선이다. 라이브러리가 같은 이유 코드로 이미 거부하는데, git 을 실행하기 전에 미리 끊으려고 남겨 두었다.

## 9. 배포 체크 · 되돌리기

배포(= 실제 슬롯에 쓰기) 전 확인:
- [ ] §8 명령 69/69, 실행한 HEAD 를 기록
- [ ] 해당 프로젝트 `preflight` 가 `status:"ok"`. `wait_argv` 의 node·대기 스크립트·git 이 절대 경로이고 존재. AIV 는 `head` 가 승인값과 같음
- [ ] 워렌 허용 실행 경로가 `--max-sec` 동안 막혀 기다리는 명령을 허용(시간 제한이 더 짧으면 그보다 짧게)
- [ ] 그 프로젝트 루트에 열린 다른 슬롯 없음(`status` 의 `open_slots`)
- [ ] 세션 컨텍스트 60% 미만, 그 세션에 따로 진행 중인 대표님 지시 없음
- [ ] 스위치는 쓰기 명령 하나에만 붙였고 전역 export 없음

되돌리기:
- **즉시 정지**: 스위치를 붙이지 않으면 쓰기 명령은 아무것도 하지 않는다(프로젝트별 기본 꺼짐). 열린 슬롯은 `close` 로 닫는다 → 대기 Codex 가 즉시 종료한다.
- **AIV 만 끄기**: `MAIA_AIV_SLOT_ENABLE` 을 쓰지 않으면 된다. 코드에서 빼려면 이번 커밋을 `git revert` 한다. 그러면 `022c40e`(MC 전용)로 돌아간다.
- **전체**: `git revert` 로 이번 커밋과 `022c40e` 를 차례로 되돌린다 → `220b811`.
- 훅·스케줄러·설정 변경이 없으므로 그 외에는 되돌릴 것이 없다.
- **슬롯 파일**: `/tmp/maia-{mc,aiv}-*/slots/` 의 파일은 기록이다. 지우지 않고 보존한다. 정리가 필요하면 대표님이 판단한다. WSL 이 꺼지면 `/tmp` 와 함께 사라질 수 있다.

**호환**:
- 기존 MC 명령(`--project` 생략, `MAIA_MC_SLOT_ENABLE`)은 그대로 동작한다.
- `slot-waiter.cjs wait` 의 기존 인자도 그대로 동작한다.

**바뀐 점**:
- 슬롯 루트 이름은 `maia-mc-*`/`maia-aiv-*` 여야 한다. 기존 실측 루트 `/tmp/maia-mc-wake-q8n4`, `/tmp/maia-mc-pre-r7c2` 는 이미 이 규칙에 맞다.
- 엄격 arm 은 대기 명령에 `--repo` 가 같아야 verified 다.
- 대기 결과에 `route`·`session_id` 가 추가됐다.

## 10. 검증된 완료 → 다음 작업 1회 연결 (`next-link.cjs`)

슬롯 완료가 verified 되면, **미리 등록된** 다음 작업 ID 하나를 **한 번만** 연결해 인계함에 준비한다. 이 도구는 다음 작업을 보내거나 실행하지 않는다. 발송·착수는 워렌이 직접 확인해 수행하고, 여기에는 수신 기록만 남긴다.

### 10.1 범위·스위치
- 프로젝트: **MC·AIV 만**(`PROJECTS`). 그 외·교차 프로젝트 슬롯은 거부.
- 영역: `test`(mock 운반)만. 운영(live) 승인 채널은 미정이라 거부한다. 승인·발송·착수 근거는 `mock-…` 형식만 받는다.
- 쓰기 명령(register·prepare·mark-sent·confirm-start)은 그 명령 하나에 `MAIA_NEXT_LINK_ENABLE=1` 을 붙였을 때만. `status` 는 읽기 전용.
- 자유 문장·임의 명령 필드 없음. 등록 기록은 ID·해시 대상 값만, 필드 집합 고정. 모듈은 프로세스를 띄우지 않는다.

### 10.2 절차
```
# 1) register (워렌, 승인 범위 안에서 "완료 전에" 미리) — 한 슬롯에 다음 작업 하나, 한 다음 작업은 한 번만
MAIA_NEXT_LINK_ENABLE=1 node scripts/maia-handoff/next-link.cjs register --root <abs> --project MC --next <TASK_ID> \
  --after-slot MC-SLOT-… --session <UUID> --commit <SHA> --approval-ref mock-…
# 2) prepare (로컬) — 완료 검증 + 세션 상태 확인 → 인계함 1회 생성
MAIA_NEXT_LINK_ENABLE=1 node scripts/maia-handoff/next-link.cjs prepare --root <abs> --project MC --next <TASK_ID> \
  --slot-root /tmp/maia-mc-… --transcripts-dir <abs> --window-tokens <n>
# 3) mark-sent (워렌, 보내기 "직전"에 1회) · 4) confirm-start (실제 착수를 확인한 뒤)
MAIA_NEXT_LINK_ENABLE=1 node scripts/maia-handoff/next-link.cjs mark-sent --root <abs> --project MC --link MC-DISPATCH-… --send-ref mock-…
MAIA_NEXT_LINK_ENABLE=1 node scripts/maia-handoff/next-link.cjs confirm-start --root <abs> --project MC --link MC-DISPATCH-… --started-task <TASK_ID> --start-ref mock-…
# 상태 (읽기 전용): none → received → prepared → sent-unconfirmed → started
node scripts/maia-handoff/next-link.cjs status --root <abs> --project MC --link MC-DISPATCH-…
```
종료 코드: 0 성공·상태 조회 / 2 꺼짐·사용법 / 3 보류·중단·이미 처리 / 4 거부·오류.

### 10.3 prepare 가 보류(held)하는 경우 — 이유만 돌려주고 인계함 0
- 등록 없음·손상, 승인 없음·손상(거부 veto 면 `stopped`).
- 완료가 verified 가 아님(Stop·만료·실패·위조·교차 저장소), 프로젝트·세션·커밋이 등록과 다름, **완료 뒤에 등록**된 것(재생 차단), 완료 게시 후 **15분** 경과, 그 완료에 이미 다른 다음 작업이 연결됨.
- **세션 상태(fail closed)** — 그 프로젝트 트랜스크립트를 실제로 읽은 근거가 없으면 연결하지 않는다:
  - `user-directed`: 완료 이후 **대표님 직접 지시**가 있음 → 그 지시가 우선.
  - `session-in-progress` / `permission-unknown`(도구 대기) / `state-unknown`.
  - `context-60` / `context-unknown`: 컨텍스트 **60% 이상** 또는 측정 불가(§5).
  - `newer-session` / `session-mismatch` / `session-unreadable`.

### 10.4 중복·미확인 발송 규칙
- 연결 ID = `dispatch()` 와 같은 결정적 ID(`<P>-DISPATCH-<16hex>`). 같은 연결의 재준비는 `already-prepared`, 이미 발송 기록이 있으면 `already-sent-unconfirmed` 만 돌려준다.
- 별도 프로세스 6개가 동시에 준비해도 인계함은 1건, 동시에 발송 기록해도 정확히 1건(독점 생성).
- **`sent-unconfirmed`(발송 기록은 있고 착수 확인은 없음) = 절대 재발송하지 않는다.** 실제 착수 여부를 사람이 확인한 뒤 `confirm-start` 하거나 대표님이 판단한다.
- 착수 확인의 작업 ID 가 연결된 다음 작업과 다르면 `started-task-mismatch` 로 거부.

### 10.5 기반 변경
- `handoff-bus.cjs`: `writeExclusive`·`areaDir`·`RE` 를 내보냄(재사용, 동작 변경 없음).
- `slot-waiter.cjs`: verified 결과에 `event_at` 추가(완료 시각 이후의 사람 지시 판정용). 기존 필드는 그대로.

### 10.6 시험·검증 기록 (2026-12-13)
- `next-link.test.cjs` 9건 + 기존 53건 = **62 / 62**(node v24.18.0, 파일별 순차·`--test-concurrency=1`·`nice`). 합성 저장소·임시 폴더·합성 트랜스크립트만 사용. 실제 슬롯·세션·발송 없음.
- **변이 검사는 완주하지 못했다.** 22:20 묶음 실행이 종료 코드 137(SIGKILL, 원인 미확인)로 끊기면서 변이 1건(`started-task-mismatch` 검사 → `if (false)`)이 소스에 남아 있었다. 재개 세션이 하네스 백업(`.bak`)과 대조해 원본으로 복원했고, 그 변이 1건만 복사본에서 다시 돌려 시험이 잡는 것을 확인했다. 나머지 변이 결과는 없다.
- 변이 검사를 다시 할 때: **원본을 직접 고치지 말고 복사본 폴더에서**, 변이 하나·시험 파일 하나씩 순차로. 끝나면 `git status` 로 소스가 깨끗한지 확인한다.

### 10.7 되돌리기
- 즉시 정지: 스위치를 붙이지 않으면 쓰기 0. 기록 파일은 지우지 않고 보존한다.
- 코드: 이 커밋을 `git revert` 하면 `36f675b` 로 돌아간다. 훅·스케줄러·설정 변경 없음.

## 11. 1회 상태 대조 (`stall-reconcile.cjs`) — 완료 알림을 기다리지 않고 지금 상태를 가린다

읽기 전용 1회 실행이다. 파일을 쓰지 않고 발송·재시도·대기·상주도 하지 않는다. MC·AIV 만 받고, CLI 는 `MAIA_STALL_RECONCILE_ENABLE=1` 일 때만 동작한다(기본 꺼짐).

```
MAIA_STALL_RECONCILE_ENABLE=1 node scripts/maia-handoff/stall-reconcile.cjs --project MC --slot MC-SLOT-… --task <TASK_ID> --session <UUID> \
  --slot-root /tmp/maia-mc-… --transcripts-dir <abs> --window-tokens <n> [--pid <n> --proc-root /proc --marker <UUID>] [--root <다음 작업 등록 루트>] [--repo <MC 저장소>]
```
종료 코드: 0 대조 완료(결과는 `state`) / 2 꺼짐 / 4 거부·오류.

**대조 근거 → state**
| 순서 | 근거 | state / reason |
|---|---|---|
| 1 | 요청한 작업·세션이 슬롯 arm 과 다름 | `unknown` / `target-mismatch` |
| 2 | 검증된 완료 기록(정확한 작업·세션·저장소) | `completed` (알림이 유실돼도 기록만으로 판정) |
| 3 | 프로세스 alive **이고** 마지막 상태가 활성: 턴 진행 중(`turn-in-progress`) · 도구 실행/권한 대기(`tool-or-permission-wait`, 기록으로는 둘을 구분할 수 없음) · 대표님 직접 지시(`user-directed`) | `running` — 마감이 지나도 건드리지 않음, 후보 없음 |
| 4 | 슬롯이 명시적으로 닫힘 | `failed-interrupted` / `slot-closed` |
| 5 | 완료 기록이 있으나 무효(위조·교차 저장소 등) | `unknown` / `completion-invalid` |
| 6 | 프로세스 alive 인데 트랜스크립트를 못 읽음 | `unknown` / `alive-state-unreadable` (살아 있다는 것만으로 running 이라 하지 않는다) |
| 7 | 턴 종료가 관측됐는데 완료 기록 없음. arm 이후에 끝난 턴이면 바인딩됨 | 마감 전이고 프로세스가 꺼지지 않았으면 `unknown` / `turn-ended-awaiting-record`. 마감 후이거나 프로세스가 꺼졌으면 **`needs-reconcile` / `turn-ended-no-completion`**, `action: manual-reconcile-no-auto-resend`. arm 이전에 끝난 턴(지시를 처리하지 않음)이면 같은 규칙으로 `no-turn-since-arm` |
| 8 | 프로세스 off, 턴이 끝나지 않음 | `failed-interrupted` / `killed-mid-turn`(137 상당) · `ended-state-unknown` |
| 9 | 생존 관측 불가(pid 없음·권한·pid 재사용) | `unknown` — **마감·3분 시간 초과가 지나도 완료로 세지 않는다** |

**`needs-reconcile` 이 뜨면**: 완료로 세지 않고, 다음 작업 후보도 주지 않으며, 같은 지시를 다시 보내지도 않는다. 워렌 또는 대표님이 세션 화면과 git 을 직접 확인해 정한다. 일을 했으면 슬롯에 정상 완료를 게시하거나 그 사실을 기록하고, 안 했으면 슬롯을 `close` 하고 다시 지시한다. (2026-12-14 수정: 이전 판 `ef40c97` 은 이 경우를 프로세스가 살아 있으면 `running`, 꺼졌으면 `failed-interrupted`·후보 제공으로 냈다.)

**후보**: `completed`·`failed-interrupted` 일 때만, 그 슬롯 뒤에 미리 등록·승인된 다음 작업의 ID·승인 근거 ID·근거(완료 event_id 또는 중단 reason)를 돌려준다. 다음이면 `hold` 이유만 돌려주고 후보는 주지 않는다: 대표님 직접 지시(`user-directed`), 컨텍스트 60% 이상·불명, 세션을 못 읽음·더 최신 세션, 등록·승인 없음·거부. 중단된 턴의 "진행 중" 흔적은 중단의 근거로만 쓰고 보류 사유로 보지 않는다.

**출력에 넣지 않는 것**: 트랜스크립트 원문, 파일 경로, 비밀. 이유 코드·ID 만 출력한다.

**시험** (`stall-reconcile.test.cjs`, 하나씩 순차 실행, 7건): idle-gap(바인딩된 턴 종료 + 생존 → 마감 전 unknown, 마감 후 needs-reconcile, arm 이전 턴은 no-turn-since-arm) / 무신호(근거 전무 → unknown, 생존 + 못 읽음 → unknown) / 활성 작업 보호(진행 중·도구/권한 대기·직접 지시 → 마감 후에도 running) / 정상 종료(진행 중 running → completed) / exit137 상당(killed-mid-turn, 관측 불가 시 마감+3분 뒤에도 unknown, pid 재사용·EACCES 는 관측 불가) / callback 유실(기록만으로 completed, 다른 세션·작업·저장소는 아님) / 직접 사용자 작업 우선(완료·중단 모두 후보 없음, 60% 보류, CLI 기본 꺼짐·MD 거부). 모든 시험에서 대조 전후 파일 목록·크기·시각이 같은지(쓰기 0), 출력에 원문·경로가 없는지 확인한다.
**변이**: 복사본에서 단일 변이 5건을 돌렸다. 처음에는 3건을 잡았다. 살아남은 2건 중 EACCES 를 관측 불가로 처리하는 분기는 시험을 보강해 잡았다. 나머지 1건(`user-directed` 보류 줄)은 바로 다음 분기가 같은 이유 코드로 보류하는 중복 방어라 동작이 같다.
**한계**: 생존 증거는 WSL `/proc` 기준이다. Windows 쪽 AIV 세션은 pid 를 줘도 관측 불가가 되므로, 완료 기록이 없으면 `unknown` 이다. 실제 프로세스·슬롯에는 아직 돌리지 않았다.
**되돌리기**: 이 커밋을 `git revert` 하면 된다. 스위치를 붙이지 않으면 아무것도 하지 않는다.

**idle-gap 변이** (2026-12-14, 복사본·단일): 다음 세 변이를 각각 넣어 보았고, idle-gap 시험이 셋 다 잡았다. ① 살아 있기만 하면 running ② arm 이후 바인딩 검사 제거 ③ 턴 종료 분기 제거.

## 12. 슬롯 없는 장기 작업 — 왜 대조기가 판정하지 못하나, 어떻게 연결할 것인가 (제안, 미가동)

**원인**: 대조기의 모든 판정은 슬롯 arm 에서 시작한다. 정확한 작업·세션, 지시 시각(바인딩 기준), 마감이 모두 거기서 나온다. 완료 판정도 그 슬롯의 완료 기록에서 나온다. 워렌이 슬롯 없이 맡긴 장기 작업에는 이 셋이 없다. 그래서 대조기는 그 작업을 "어느 지시의 턴인지", "언제까지 기다릴지", "무엇이 완료인지" 정할 수 없다. 남는 근거는 트랜스크립트와 프로세스뿐인데, 그것만으로 완료를 세면 이번 idle-gap 과 같은 오판이 난다(턴이 끝나고 프로세스가 살아 있음 ≠ 일을 마침). 그래서 지금은 슬롯 없는 작업을 대조하지 않는다. CLI 는 `--slot` 이 없으면 `ids` 로 거부한다.

**연결안** (구현·가동하지 않음, 대표님 승인 대상):
1. **작업 기록 1건 = 짧은 슬롯 사슬**. 장기 작업을 시작할 때 워렌이 별도 작업 기록을 하나 만든다(작업 ID·세션·승인 근거, 자유 문장 없음). 그 아래로 단계마다 기존과 같은 짧은 슬롯(최대 `MAX_WAIT_SEC`)을 arm 한다. 대조기는 지금처럼 슬롯 단위로만 판정하고, 작업 기록은 "이 슬롯들이 한 작업"이라는 연결만 맡는다.
2. **긴 마감을 새로 만들지 않는다**. 마감을 늘리면 `turn-ended-awaiting-record` 보류가 길어질 뿐이다. 관측 공백도 그대로 남는다.
3. **중간 신호는 완료가 아니다**. 단계 완료 기록은 그 슬롯의 완료일 뿐이다. 작업 전체의 완료는 마지막 슬롯의 완료 기록으로만 센다.
4. **자동화 금지 유지**: arm·재전송·다음 작업 발송은 지금처럼 워렌이 직접 한다. 상주 감시나 예약 실행은 붙이지 않는다. 이 안을 구현하려면 작업 기록 형식과 시험을 먼저 별도 승인받는다.

## 13. 제한된 1회 자동 연결 — 검증된 완료 → 승인된 다음 작업 1건 자동 기동 → 시작 근거 저장 (`autopilot.cjs`, MC-MAIA-AUTO-1210)

§10 의 수동 mark-sent/confirm-start 와 §11 의 일회 대조 사이에 비어 있던 "실제로 보내고, 실제로 시작했는지 확인"을 한 번의 제한된 실행으로 잇는다. 상주·예약·훅 없음. 한 번 실행에 다음 작업 한 건만.

### 13.1 범위·스위치·경계
- 기본 꺼짐: 쓰기·실행(bind·seed·run)은 `MAIA_AUTOPILOT_ENABLE=1` 일 때만. `status` 는 읽기 전용.
- 허용: 호스트 `TenBillion`, 프로젝트 `MC`, 실행 저장소 `ALLOWED_REPOS`(현재 `/home/bestconsulting/mc-maia-autopilot` 하나, 실경로 일치), 영역 `test`(승인 근거 `mock-…`). 늘리려면 코드 변경 + 승인.
- 실행 입력: 코드에 고정된 작업 카탈로그(`CATALOG`)의 항목과 그 sha256 뿐. 바인딩 기록의 해시와 다르면 실행하지 않는다(`spec-hash-mismatch`). 프롬프트·명령을 인자·로그·트랜스크립트에서 받거나 뽑지 않는다. 현재 항목은 `mc-noop-ack-v1` 하나(도구 0개, 파일 변경 금지, `MAIA-ACK <작업 ID>` 한 줄 응답).
- 실행 방법: 공식 Claude CLI(`@anthropic-ai/claude-code` 실경로만) `claude -p --output-format stream-json --verbose --session-id <바인딩된 새 UUID> --tools "" --strict-mcp-config --model haiku`, 프롬프트는 stdin. 권한 완화 플래그(`--dangerously-*`·`bypassPermissions`·`--bare`·`--safe-mode`)와 `--resume`·`--continue` 를 쓰지 않는다. 실행 세션 ID 의 트랜스크립트가 이미 있으면 기동하지 않는다(`exec-session-exists`) → 기존 사용자·RC 세션을 건드리지 않는다.

### 13.2 절차
```
R=<인계 루트 abs>; SR=<슬롯 루트 abs, maia-mc-*>; REPO=/home/bestconsulting/mc-maia-autopilot
# 0) 승인 범위 안에서 "미리": 사슬 등록 — 첫 작업은 seed, 그다음은 next-link register(§10) 후 bind
MAIA_AUTOPILOT_ENABLE=1 node scripts/maia-handoff/autopilot.cjs bind --root $R --project MC --task T0 --spec mc-noop-ack-v1 --repo $REPO --approval-ref mock-… --step-slot MC-SLOT-…-s0 --slot-root $SR --seed yes
MAIA_NEXT_LINK_ENABLE=1 node scripts/maia-handoff/next-link.cjs register --root $R --project MC --next T1 --after-slot MC-SLOT-…-s0 --session <T0 실행 세션> --commit <HEAD> --approval-ref mock-…
MAIA_AUTOPILOT_ENABLE=1 node scripts/maia-handoff/autopilot.cjs bind --root $R --project MC --task T1 --spec mc-noop-ack-v1 --repo $REPO --approval-ref mock-… --step-slot MC-SLOT-…-s1 --slot-root $SR
# 1) 첫 작업(대표님 직접 시작)
MAIA_AUTOPILOT_ENABLE=1 node scripts/maia-handoff/autopilot.cjs seed --root $R --project MC --task T0
# 2) 제한된 1회 자동 연결: S0 완료 검증 → T1 자동 선택 → 기동 → 시작 근거 저장 → (무변경 확인 시) S1 완료 게시
MAIA_AUTOPILOT_ENABLE=1 node scripts/maia-handoff/autopilot.cjs run --root $R --project MC --after-slot MC-SLOT-…-s0 --slot-root $SR \
  --transcripts-dir ~/.claude/projects/-home-bestconsulting-mc-maia-autopilot --window-tokens 200000
```
종료 코드: 0 started·bound·idle·done / 2 꺼짐·사용법 / 3 보류·중단 / 4 거부·오류·시작 실패.

### 13.3 한 번의 run 이 하는 일 (순서)
1. 잠금 1개(`next/autopilot.lock`, pid + 부팅 ID + 시작 시각). 살아 있는 잠금이면 `concurrent-run`. 죽은 프로세스의 잠금만 인수한다(인수해도 아래 6 의 발송 기록 때문에 재발송은 없다).
2. 선택: 그 슬롯 뒤에 미리 등록·승인된 다음 작업(§10 `registeredNextFor`). 없으면 `idle / queue-empty`, 거부면 `stopped / vetoed`.
3. 바인딩 확인: 카탈로그 해시·허용 호스트·허용 저장소. 아니면 기동 0.
4. `next-link prepare` 그대로: 검증된 완료(Stop·위조·교차 저장소·만료 거부) + 선행 세션 상태(대표님 직접 지시 `user-directed`, `context-60`/불명, 진행 중·도구 대기·불명이면 보류) + 인계함 1회.
5. HEAD 가 바인딩 HEAD 와 같은지, 작업 트리 상태 해시를 기록. 단계 슬롯(이 작업의 완료 자리)을 엄격 무장(실행 세션·HEAD·저장소).
6. 보내기 직전 발송 기록(독점, `run-<16hex>`). 이미 있으면 `do-not-resend`.
7. 기동 후 스트림 감시. 시작 근거 = `system/init` 이벤트에서 session_id == 바인딩 실행 세션, cwd 실경로 == 허용 저장소, 도구 수 == 카탈로그. init 전에 다른 session_id 이벤트가 오면 가짜로 보고 중단. 근거가 맞으면 `<link>.start-evidence.json`(작업 ID·실행 세션 ID·모델·CLI 판·권한 모드·도구 수·init uuid·관측 시각 — 원문·경로·비밀 없음)을 독점 저장하고 `confirm-start`(같은 작업 ID 만).
8. 시작 실패(`start-timeout`·`start-missing`·`start-session-mismatch`·`start-cwd-mismatch`·`start-tools-mismatch`)면 프로세스를 끝내고 `<link>.exec-failed.json` 을 남긴다. 상태는 `sent-unconfirmed` → 다시 보내지 않는다(사람이 확인).
9. 결과: `result` 성공·`MAIA-ACK` 정확 일치·세션 일치 + HEAD·작업 트리 불변이면 단계 슬롯에 완료(TASK_COMPLETED)를 게시한다 → 다음 run 이 그것을 검증된 완료로 받는다. 저장소가 바뀌었으면 `repo-changed`, 게시 없음 → 다음 run 은 `completion-missing` 으로 멈춘다.

### 13.4 시험 (`autopilot.test.cjs`, 가짜 CLI `fixtures/fake-claude.cjs`, 15건)
2단계 연속(seed → T1 → T2 → `queue-empty`, 재실행 `already-started`) / init 누락·가짜 세션·세션 ID 없는 init·init 전 다른 세션·다른 cwd·도구 수 불일치 → 시작 실패 + 재발송 0 / 준비 뒤·발송 전에 다른 프로세스가 먼저 보냄 → `do-not-resend` / 시작 타임아웃 → 프로세스 종료 + 재발송 0 / 바인딩 없음·해시 변조·다른 호스트·다른 저장소·실행 세션 재사용 → 기동 0 / 기존 세션 트랜스크립트 존재 → 기동 0 / 인계 재시작(발송 기록 직후 죽음 → 재발송 0, 죽은 잠금 인수, 산 잠금 거부) / 동시 2개 → 기동 1 / 직접 지시·60%·완료 없음·veto → 이유만 / CLI 기본 꺼짐·완화 플래그 없음.

**변이(복사본·단일, 2026-12-14)**: 9건 — 발송 기록 확인 제거·init 세션 검사 제거·init 전 다른 세션 검사 제거·산 잠금 인수·카탈로그 해시 검사 제거·기존 세션 검사 제거·시작 타임아웃 제거·무변경 조건 제거·호스트 검사 제거. 처음엔 7건을 잡았고, 살아남은 2건(발송 기록 확인은 prepare 가 먼저 막아 가려짐, init 세션 검사는 앞선 검사에 가려짐)은 그 분기만 닿는 시험(발송 경합, 세션 ID 없는 init)을 더해 9/9 를 잡았다.
**전체 회귀**: 기존 69건 + 이 시험 = 파일별 순차 실행으로 모두 통과.

### 13.5 실제 Claude 2단계 연속 시험 (2026-12-14, 호스트 TenBillion)
- 저장소 `/home/bestconsulting/mc-maia-autopilot`(이 브랜치), 인계 루트 `~/.maia/autopilot-1210/…`(test 영역), 카탈로그 `mc-noop-ack-v1`(sha256 `d5750c48…`), 모델 `claude-haiku-5-5`, CLI 2.1.346, 권한 모드 default, 도구 0개.
- 흐름: bind×3·register×2 → seed(T0) → run(S0 뒤) = T1 자동 선택·기동 → run(S1 뒤) = T2 자동 선택·기동 → run(S2 뒤) = `idle / queue-empty` → run(S0 뒤) 다시 = `done / already-started`(재발송 0).
- 각 단계: 시작 근거의 task_id·exec_session_id 가 바인딩과 같음, `outcome: ack-ok`, 단계 슬롯에 완료 게시. 실행 전후 HEAD 동일·`git status` 빈 결과.
- 독립 대조(Claude 자체 트랜스크립트, 원문 미출력): 세 세션 모두 모든 기록의 sessionId 일치, 프롬프트에 해당 작업 ID, 응답 = `MAIA-ACK <작업 ID>`, 마지막 stop_reason `end_turn`, 도구 사용 0, cwd = 허용 저장소.
- 세부 ID·SHA 는 결과 보고(MC-MAIA-AUTO-1210)에 남긴다.

### 13.6 되돌리기·한계
- 즉시 정지: 스위치를 붙이지 않으면 아무것도 하지 않는다. 기록 파일은 지우지 않고 보존.
- 코드: 이 커밋을 `git revert`. 훅·스케줄러·설정 변경 없음.
- 한계: test 영역(mock 승인)만, 실행 카탈로그는 무변경 시험 작업 하나뿐이다. 실제 업무 작업을 카탈로그에 넣는 것, 상시 활성화, AIV(Windows) 확대는 워렌 독립 검증 뒤 별도 승인 대상이다.


## 14. 착수 판정 강화 + 한 명령 안의 자동 반복 (MC-AUTO-CHAIN-1236, §13 후속)

L2 지적 두 가지를 고쳤다. ① §13 은 `system/init` 만으로 started 를 기록했다(프로세스 기동 ≠ 실제 작업). ② run 한 번에 한 단계라, 같은 운영 명령으로는 다음 단계를 다시 무장할 수 없었다. 2d78e46·f17a25b 는 그대로 두고 그 위에 커밋했다.

### 14.1 착수(started) 기준
- init 은 **바인딩에만** 쓴다: session_id = 바인딩 실행 세션, cwd 실경로 = 허용 저장소, 도구 수 = 카탈로그. init 만으로는 착수 기록·confirm-start 를 하지 않는다.
- 착수 = 같은 세션의 **첫 실제 모델 출력**(assistant 텍스트)이 ACK 와 정확히 같거나(`ack-exact`) 이 작업 ID 를 경계 있게 담을 때(`task-id`). 이때만 `start-evidence`(source `claude-cli-stream-json-first-output`, init·출력 관측 시각, 출력 uuid) 저장 + confirm-start.
- 미착수(발송 기록은 남고 재발송 0, `exec-failed` 에 이벤트 종류만 담은 추적 저장): `start-missing`(init 없음) · `start-no-output`(init 뒤 출력 없이 결과·종료) · `start-output-mismatch`(다른 ACK·다른 작업 ID, 예: `MC-A-10` 은 `MC-A-1` 이 아님) · `start-output-before-init` · `start-timeout`(텍스트 없는 출력만 계속 = 상태 불명) · `cancelled-before-start`.

### 14.2 chain — 시작 때 등록된 승인 사슬만 한 명령에서 반복
```
MAIA_AUTOPILOT_ENABLE=1 node scripts/maia-handoff/autopilot.cjs chain --root $R --project MC --after-slot MC-SLOT-…-s0 --slot-root $SR \
  --transcripts-dir ~/.claude/projects/-home-bestconsulting-mc-maia-autopilot --window-tokens 200000 [--max-steps ≤5] [--max-sec ≤1200]
MAIA_AUTOPILOT_ENABLE=1 node scripts/maia-handoff/autopilot.cjs cancel --root $R --project MC   # 다음 단계 전에 멈춤
```
- 시작할 때 `after-slot` 부터 등록·승인·바인딩된 사슬을 스냅숏으로 잡는다. 각 단계는 §13 run 과 같다(완료 검증·세션 게이트·발송 1회·착수 근거·무변경 완료 게시). 단계가 스냅숏과 다른 작업을 고르면 `held:chain-changed`.
- 끝나는 이유는 하나로 기록(`next/chains/CHAIN-….json`): `queue-empty`(정상 끝) · `snapshot-end`(시작 뒤 등록된 작업은 실행 안 함) · `max-steps`(상한 5) · `chain-timeout`(전체 상한 1200초, 남은 시간 30초 미만이면 새 단계 안 염) · `cancelled`(취소 파일 또는 SIGINT/SIGTERM — 진행 중 단계는 출력 전이면 미착수로 끝냄) · `held:<이유>`(대표님 직접 지시·60%·불명·`do-not-resend` 등) · `stopped:vetoed` · `start-failed:<이유>` · `completion-not-published` · `already-started`.
- 중복 방어: 사슬 잠금 1개(`autopilot-chain.lock`) + 단계 잠금 + 발송 기록 + 순환 차단. 같은 명령을 다시 실행해도 이미 보낸 단계는 다시 보내지 않는다.
- 종료 코드: `queue-empty` 0 / 그 밖의 끝 3 / 거부 4.

### 14.3 시험
`autopilot.test.cjs` — 착수 판정(init 만·출력 없음·다른 ID·init 전 출력·텍스트 없는 출력 타임아웃·판정 함수 경계) + chain(2단계 무개입 → `queue-empty`·재실행 재발송 0, `snapshot-end`, `max-steps`·상한 고정, 중간 미착수 → 끝·재발송 0, 직접 지시 보류, 취소 파일·신호, 시간 상한, 큐 빔, 동시 chain). + 스냅숏 뒤 등록 변조 → `held:chain-changed`, 저장소 변경 → `completion-not-published`, 뒤로 가는 시계 → 게시 정상. 결과·변이·실제 실행 로그는 결과 보고(MC-AUTO-CHAIN-1236)와 `docs/multiagent/runbooks/evidence/` 에 남긴다.

### 14.4 상시 구동 검토 메모 (운영 검토용 — 이번에 설치·가동하지 않음)
- **구동 단위**: 지금은 사람이 부르는 1회 명령(chain)이다. 상시 구동은 "정해진 간격으로 chain 1회"를 부르는 외부 스케줄러(예: hermes cron, systemd user timer)가 필요하다. 그 등록은 설정 변경이라 별도 승인.
- **재시작 경계**: 상태는 모두 파일(발송·착수·실패·완료·사슬 기록)이다. 프로세스·WSL 이 어느 시점에 죽어도 재시작 뒤 발송 기록이 있는 단계는 `do-not-resend`, 착수 기록이 있으면 `already-started`. 죽은 프로세스의 잠금만 넘겨받는다(pid + 부팅 ID + 시작 시각). 발송 기록 직후·출력 전 사망 = `sent-unconfirmed` 로 남아 사람 확인 전까지 그 사슬은 멈춘다.
- **중지**: 스위치(`MAIA_AUTOPILOT_ENABLE`) 미설정 = 아무것도 안 함. 진행 중이면 `cancel` 또는 SIGTERM. 기록은 지우지 않는다.
- **장애 경계**: 단계 상한 150초·전체 1200초·단계 5개. Claude CLI 실패·인증 만료·요금 한도는 `start-*`/`result-not-ok` 로 그 단계에서 멈추고 재시도하지 않는다. WSL 온디맨드라 꺼져 있으면 아무것도 돌지 않는다(정상).
- **미해결**: ① 운영(live) 승인 채널 미정 — 지금은 test 영역·mock 승인뿐 ② 실행 카탈로그가 무변경 시험 하나뿐 — 실제 업무 작업의 완료 판정(무엇을 증거로 완료라 할지)이 정해지지 않음 ③ `sent-unconfirmed` 복구는 사람 몫(자동 대조 없음) ④ 단계 슬롯 창 180초 안에 끝나는 작업만 연쇄 가능 — 긴 작업은 §12 연결안이 필요 ⑤ AIV(Windows)·다른 프로젝트 미적용 ⑥ (해결) 시험 전체 실행에서 드물게 한 건이 흔들렸다. 반복 실행으로 재현해 보니 단계 완료가 `stale-event` 로 거부된 것이었다: 완료 이벤트 시각이 무장 시각보다 이르거나 게시 시각보다 늦게 찍혔다. 같은 시계로 차례대로 잰 값이라 WSL 시계가 뒤로 움직인 것으로 추정한다(직접 관측은 못 함). 무장 ≤ 이벤트 ≤ 게시를 단조 시각으로 고정하고, 뒤로 가는 시계로 시험을 추가했다. 상시 구동 시에도 같은 위험이 있으므로 사슬 기록의 `completion_reason` 을 본다.

### 14.5 실제 Claude CLI 무변경 시험 1회 (2026-12-14 04:16 UTC, 호스트 TenBillion, HEAD `c66674a`)
- seed(T0) 1회 뒤 **`chain` 명령 한 번**으로 T0 완료 → T1 실제 출력 착수·완료 → T1 완료 → T2 실제 출력 착수·완료 → `queue-empty`(종료 코드 0). 사람 개입 없음. 같은 명령 재실행 = `already-started`, 재발송 0.
- 각 단계 스트림 순서(이벤트 종류만): hook_started·hook_response → `system/init`(~0.8초, 바인딩만) → `assistant`(~1.7–1.8초, 이 시점에 착수 기록 `ack-exact`) → `result/success`. init 과 착수 사이 약 1초가 §13 의 init 기준과 이번 출력 기준의 차이다.
- 모델 `claude-haiku-5-5`, CLI 2.1.346, 도구 0, 실행 전후 HEAD 동일·`git status` 빈 결과. 트랜스크립트 독립 대조: 세 세션 모두 세션 ID 일치, 응답 = `MAIA-ACK <작업 ID>`, `end_turn`, 도구 사용 0.
- 로그(원문·경로 없음): `docs/multiagent/runbooks/evidence/2026-12-14-auto-chain-1236-real-cli.json`.


## 15. 사전 승인 로컬 작업 상시 runner (`live-runner.cjs` + systemd --user 타이머, MC-LOCAL-LIVE-1326)

대표님 승인(2026-12-14, MC-HANDOFF-1324 §4): TenBillion 의 MC 에서 **사전 승인된 로컬 작업만** 상시 가동, 대표님 직접 작업 우선, GitHub·배포·타 프로젝트 금지.
이번 커밋은 runner·unit 파일·시험까지다. **unit 설치·등록·enable 은 하지 않았다** — 워렌 L2 뒤 별도 단계.

### 15.1 범위·경계
- 한 tick = 승인 요청 **최대 1건**. 요청이 없거나(큐 빔)·바뀌었거나(자체 해시·카탈로그 해시·HEAD)·기한이 지났으면 **Claude 실행 0**.
- 실행 가능한 작업은 코드 카탈로그 `mc-verify-summary-v1` 하나: runner 가 **직접** 고정 검증(`scripts/maia-handoff/*.cjs` 8개 `node --check` + 고정 시험 9개 `node --test`)을 돌리고, **도구 0개** Claude(`--tools "" --strict-mcp-config --model haiku`, 새 세션 ID, 프롬프트는 stdin)에 **고정 필드 증거 JSON**(`task·commit12·tracked_clean·syntax{ok,total}·tests[{file,exit,pass,fail}]`)만 준다. 응답은 `MAIA-SUMMARY <요청 ID>` / `판정: PASS|FAIL`(runner 계산값과 일치해야 함) / 요약 1~2줄, 600자 이내.
- 하지 않는 것: 임의 프롬프트·셸 문자열·GitHub(push·PR)·배포·타 프로젝트·운영 DB·권한 완화 플래그(`--dangerously-*`·`bypassPermissions`·`--bare`)·`--resume`/`--continue`. 대표님 세션·프로세스를 죽이거나 그 트랜스크립트에 쓰지 않는다(runner 는 자기 새 세션만 만든다).
- 허용: 호스트 `TenBillion`, 저장소 `/home/bestconsulting/mc-maia-autopilot`(autopilot `ALLOWED_REPOS` 재사용), 프로젝트 `MC`.

### 15.2 승인 요청 (대표님 직접)
```
MAIA_LIVE_APPROVE=owner node scripts/maia-handoff/live-runner.cjs approve --kind mc-verify-summary-v1 [--ttl-min 1..1440, 기본 360]
MAIA_LIVE_APPROVE=owner node scripts/maia-handoff/live-runner.cjs revoke --request MC-LIVE-…   # 보내기 전 철회
node scripts/maia-handoff/live-runner.cjs status                                            # 읽기 전용
```
- 큐 파일 `~/.maia/live-runner/queue/<요청 ID>.json`(0600) 필드는 정확히 `approved_at·authority(owner-direct)·commit(승인 시 HEAD 40자)·expires_at·kind·project·repo·request_id·request_sha·schema(maia.live-request.v1)·spec_sha`. 필드 추가·누락·값 변경(`request-changed`)·카탈로그 변경(`spec-changed`)·미래 승인·TTL 범위 밖·만료·HEAD 이동(`commit-moved`)이면 결과(`rejected`/`expired`)를 남기고 다시 보지 않는다.
- `MAIA_LIVE_APPROVE=owner` 는 대표님이 직접 입력하는 절차적 표지다. 같은 사용자 권한의 자동화가 흉내 낼 수 있다는 한계가 있다(기술적 인증 아님). unit 파일에는 이 변수가 없다(시험으로 고정).

### 15.3 tick 순서 (`live-runner.cjs tick`, `MAIA_LIVE_RUNNER_ENABLE=1` 일 때만 — unit 파일에서만 켠다)
1. `KILL` 있으면 아무것도 안 함(`killed`). `HALT` 있으면 아무것도 안 함(`halted`, 종료 3). 허용 호스트 아니면 거부.
2. tick 잠금 1개(pid·부팅 ID·시작 시각, 죽은 프로세스 잠금만 인수).
3. 시계: 직전 tick 보다 2분 넘게 뒤로 가면 `clock-regressed` 정지.
4. 대표님 우선 게이트 측정(15.4) + 지문 기록.
5. 큐 훑기(이름 순 최대 50): 결과 있음 → 건너뜀 / claim 만 있고 결과 없음(이전 실행 중단) → **재발송 없이** `failed:interrupted-unconfirmed` / 검증 실패 → `rejected`·`expired`. 첫 유효 요청 1건 선택. 없으면 `idle/queue-empty`(Claude 0).
6. 게이트 불통과 → `held:<이유>`(요청은 남는다, TTL 이 지나면 만료). 하루 상한(4회) → `held:daily-cap`.
7. HEAD ≠ 고정 SHA → `rejected:commit-moved`. 추적 파일 변경 중 → `held:repo-tracked-dirty`(미추적 파일은 보존 대상이라 허용).
8. 새 실행 세션 UUID → **독점 claim**(`claims/<ID>.json`) → 이것이 있으면 어떤 경우에도 다시 보내지 않는다. 실행 세션은 `exec-sessions/` 에 등록(게이트 제외용).
9. runner 고정 검증 → 저장소 불변 재확인 → Claude 기동(시작 근거 = init 바인딩 + 첫 실제 출력에 요청 ID, autopilot `launch` 재사용) → 결과 성공·세션 일치·저장소 불변·요약 형식·판정 일치 → `done`, 요약은 `results/<ID>.json`.
10. 실패는 모두 `outcomes/<ID>.json` 에 이유(`start-timeout`·`start-output-mismatch`·`start-tools-mismatch`·`result-not-ok`·`summary-*`·`repo-changed-during-*` 등)만 남기고 **다시 보내지 않는다**. 연속 실패 2회 → `HALT` 생성(대표님이 확인 후 직접 지울 때까지 정지).

### 15.4 대표님 우선 게이트 (fail closed)
- 대상: `~/.claude/projects/` 의 `-home-bestconsulting-mission-control*`·`-home-bestconsulting-mc-*` 폴더 + `/mnt/c/Users/*/.claude/projects/*mission-control*`. runner 자신의 실행 세션 제외.
- 정지: 가장 최근 세션 기록이 15분 안(`owner-active`) / 마지막 기록이 사람 입력·도구 결과(`owner-in-progress`·`owner-tool-running`) / `tool_use` 로 끝남(`owner-permission-wait`) / `end_turn` 아님(`owner-state-unknown`) / 컨텍스트 ≥60%(`owner-context-60`, 창 200k 로 보수 추정) 또는 불명 / 폴더·Windows 사용자 폴더를 못 읽음(`owner-unmeasurable`) / 미래 시각 기록 / **지문(최근 세션 ID·mtime·크기)이 직전 tick 과 다름**(`owner-session-changed`, 첫 tick 은 `owner-session-unconfirmed`) → 두 번 연속 같은 상태로 확인돼야 보낸다.
- 대표님 세션이 ≥60% 로 끝나 있으면 새 세션(/clear)이 생길 때까지 계속 정지한다(의도된 보수 동작).
- 실행 도중 대표님이 일을 시작해도 runner 는 자기 단계(≤150초)만 마치고 대표님 세션은 건드리지 않는다.

### 15.5 상한·중지·로그
- 상한: tick 당 1건, 하루 4건, Claude 착수 60초·실행 150초, 검증 시험 1개 240초, unit `TimeoutStartSec=900`, 연속 실패 2회 → HALT.
- kill switch: `touch ~/.maia/live-runner/KILL` (다음 tick 부터 무동작, 해제 = 대표님이 삭제). 스위치 `MAIA_LIVE_RUNNER_ENABLE` 이 없으면 tick 은 아무것도 안 한다(종료 2).
- 로그: `~/.maia/live-runner/log/runner-YYYYMMDD.jsonl`(0600) — `ts·tick·ev(claim/verify-start/verify-done/started/done/fail/hold/idle/rejected/expired/halt-set/kill-switch)·request·reason·exec_session·model·cli·verdict·evidence_sha·summary_sha` 만. 프롬프트·증거 본문·응답 원문·비밀 없음(시험으로 고정). systemd 쪽은 `journalctl --user -u maia-live-runner.service`(stdout 한 줄 JSON 결과).
- 상태 파일: `~/.maia/live-runner/{queue,claims,outcomes,results,exec-sessions}/`, `state.json`(마지막 tick·지문·일일 횟수·연속 실패). 지우지 않고 보존.

### 15.6 등록·중지 명령 (워렌 L2 + 대표님 활성화 승인 뒤에만 실행)
```
# 등록(설치) — 이번에는 실행하지 않음
install -m 0644 ops/systemd-user/maia-live-runner.service ops/systemd-user/maia-live-runner.timer ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now maia-live-runner.timer
systemctl --user list-timers maia-live-runner.timer
# 중지
touch ~/.maia/live-runner/KILL                          # 즉시(다음 tick 부터 무동작)
systemctl --user disable --now maia-live-runner.timer   # 주기 호출 해제
systemctl --user stop maia-live-runner.service          # 진행 중 tick 만 종료(runner 자신의 cgroup = 자기 Claude 자식만)
# 제거
rm ~/.config/systemd/user/maia-live-runner.{service,timer} && systemctl --user daemon-reload
```
- unit: oneshot, `WorkingDirectory=/home/bestconsulting/mc-maia-autopilot`, node v24.18.0 절대 경로(Claude CLI 가 이 판에만 있음 — nvm 판을 바꾸면 unit 이 실패로 멈춘다 = fail closed), `UMask=0077`·`NoNewPrivileges=yes`·`Nice=10`. timer: `OnBootSec=10min`·`OnUnitInactiveSec=10min`·`RandomizedDelaySec=60`, **Persistent 없음**(놓친 실행을 몰아 돌리지 않음). `systemd-analyze --user verify` 통과.

### 15.7 예약기 실증 절차 (준비만 — 활성화 뒤 1회)
1. 대표님: `MAIA_LIVE_APPROVE=owner node scripts/maia-handoff/live-runner.cjs approve --kind mc-verify-summary-v1 --ttl-min 120` (HEAD 가 고정된다 — 이후 커밋하면 그 요청은 `commit-moved`).
2. MC 세션을 마치고 15분 이상 쉼(마지막 세션 컨텍스트 <60%).
3. 타이머가 부른 tick 2회: 첫 회 지문 기록(`owner-session-unconfirmed` 또는 `owner-active`), 다음 회에 실행. 즉시 보려면 `systemctl --user start maia-live-runner.service` 두 번.
4. 확인: `node scripts/maia-handoff/live-runner.cjs status`(done 1), `~/.maia/live-runner/results/<ID>.json`(요약·판정·실행 세션), 로그의 `claim→verify-done→started→done`, Claude 트랜스크립트 `~/.claude/projects/-home-bestconsulting-mc-maia-autopilot/<실행 세션>.jsonl`(도구 사용 0·end_turn).
5. 중복·idle 실측: 같은 상태로 `systemctl --user start maia-live-runner.service` 한 번 더 → `idle/queue-empty`, Claude 0. 대표님이 MC 세션에서 입력 중일 때 요청을 넣고 tick → `held:owner-active`.

### 15.8 WSL 이 꺼질 때의 한계와 안전한 지속 방식
- systemd user 타이머는 **WSL VM 과 사용자 관리자가 떠 있을 때만** 돈다. 2026-11-10 결정으로 WSL 은 온디맨드라 꺼져 있는 동안은 아무것도 안 돈다(정상). 켜지면 `OnBootSec=10min` 뒤부터 다시 돈다.
- 놓친 실행 몰아 돌리기 없음(Persistent 없음, 모노토닉 타이머). 승인 요청은 TTL(기본 6시간, 최대 24시간)이 지나면 실행되지 않고 `expired` 로 끝난다 → 오래된 승인이 나중에 갑자기 실행되지 않는다.
- tick 도중 WSL 이 내려가면: claim 이 있고 결과가 없는 요청 → 다음 tick 이 **재발송 없이** `failed:interrupted-unconfirmed` 로 닫는다(연속 실패 수에 포함). 잠금은 부팅 ID 가 달라 인수된다.
- 상시 구동(keep-alive: Windows 작업 재활성 + `vmIdleTimeout=-1`)은 Docker 와 메모리 경합 때문에 폐지한 방식이다. runner 를 위해 되살리지 않는다 — 필요하면 대표님 별도 결정.
- 헤드리스 `claude -p` 도 사용자 전역 훅(SessionStart 위키 주입·Stop 자동 L2 등)을 탄다(§14.5 의 hook_started). 권한 완화 금지 때문에 `--bare` 로 끄지 않는다.

### 15.9 시험 (`live-runner.test.cjs`, 가짜 CLI `fixtures/fake-claude-summary.cjs`, 12건)
정상(도구 0개 argv·고정 필드 증거·로그에 원문 없음·재실행 재발송 0) / FAIL 증거 요약 / 동시 tick 2개 → 기동 1·중단 claim 재발송 0 / 변조·kind·필드 추가·만료·TTL·미래 승인·추적 변경 보류·HEAD 이동·다른 호스트·철회 → 기동 0 / 대표님 활동·진행 중·권한 대기·상태 불명·≥60%·측정 불가(WSL·Windows)·세션 바뀜(다음 tick 진행)·자기 실행 세션 제외(대조군 포함) / 첫 tick 미확인 정지 / 시계 역행 / 시작 타임아웃·판정 불일치 → 재발송 0·HALT·halted / 다른 ID·도구 부여·오류 결과·형식 초과·저장소 변경 / 하루 상한·KILL / CLI 스위치 / 정적 경계(금지 경로·unit 설정).
**변이(단일, 19건)**: 요청 해시·만료·미래 승인·활동 창·60%·권한 대기·지문 변화·자기 세션 제외·시계·중단 claim·하루 상한·HEAD 이동·추적 변경·판정 일치·HALT·KILL·Claude 중 저장소 변경·요약 줄 수 → 18건 검출. 1건(Windows 사용자 폴더 판독 실패 분기 제거)은 다음 단계 폴더 읽기에서 같은 `owner-unmeasurable` 로 막히는 동등 변이.
**전체 회귀**: maia-handoff 시험 9개 파일 109건 순차 실행 모두 통과(autopilot 28 포함, `launch` 에 결과 본문 선택 캡처만 추가 — 기본 꺼짐).

### 15.10 수동 1회 실제 CLI 스모크 (2026-12-14 04:45–04:48 UTC, HEAD `54b844f`, 예약기·unit 미사용)
- 먼저 실제 게이트(기본 폴더·Windows 포함)를 읽기만 했다: 이 작업 세션이 활동 중이라 `owner-active` 로 정지 — 의도대로.
- 그다음 **스모크 전용**으로 모듈 API 를 직접 불렀다: 상태 폴더 `~/.maia/live-runner-smoke-1326`(운영 폴더와 분리), 대표님 폴더 = 빈 폴더(이 세션 게이트를 피하려는 스모크 전용 설정 — CLI·unit 에는 이 경로가 없다).
- 흐름: 빈 큐 tick(`owner-session-unconfirmed` 지문 기록) → approve(`MC-LIVE-20261214T044532-6c0b73`, TTL 30분, HEAD 고정) → tick = claim → runner 검증 149초(문법 8/8, 시험 9개 파일 109건 모두 exit 0·fail 0) → Claude 착수(`claude-haiku-5-5`, CLI 2.1.346, 도구 0) → `done / PASS` → 같은 tick 다시 = `idle/queue-empty`(재발송 0).
- 응답 형식: 1행 헤더·2행 `판정: PASS`(runner 계산과 일치)·요약 2줄, 형식 검사 통과. 실행 세션 `f487f7e2-56f8-46a7-86ab-9d3f58040bf7` 트랜스크립트 독립 대조: 세션 ID 단일, 도구 사용 0, 마지막 `end_turn`, cwd = 허용 저장소. 실행 전후 HEAD 동일·추적 변경 없음.
- 로그 `~/.maia/live-runner-smoke-1326/log/runner-20261214.jsonl`: `idle→claim→verify-start→verify-done→started→done→idle`, 원문 없음(해시만).


## 16. 운영 전 필수 가드 (MC-LIVE-GUARD-1349, §15 후속 — `live-guard.cjs`)

L2 지적: §15 의 대표님 게이트는 가장 최근 대화 기록(files[0]) 하나만 봐서, 최신 기록이 idle 이면 더 오래된 다른 MC 활성 세션을 놓쳤다. 또 `MAIA_LIVE_APPROVE=owner` 환경 변수만으로 승인 요청을 만들 수 있었고, 실행 코드가 바뀌어도 runner 가 계속 돌았다. `d883263` 은 그대로 두고 그 위에 고쳤다. **설치·상시 가동은 여전히 없음**(루트 L2 뒤).

### 16.1 대표님 MC 세션 게이트 (등록부 기준)
- 신뢰 기준: Claude Code 세션 등록부 `<pid>.json`(pid·sessionId·cwd·procStart·pidDomain·status·name). 이 PC 소유자 경로만: WSL `/home/bestconsulting/.claude/sessions`, Windows `/mnt/c/Users/kjan0/.claude/sessions`. **모든 Windows 사용자 훑기 없음.**
- MC 판정: cwd 가 명시 목록(WSL `mission-control`·`mc-maia-autopilot`·`mc-maia-handoff`, Windows `…\Ai-Insight\mission-control` 2곳) 아래이거나 이름이 `MC_DESKTOP`. 그 밖(AIV·BC·ModuCare 등)은 등록 파일만 읽고 그 cwd 로 가지 않는다(외부 경로 탐색 0, 시험으로 fs 접근 경로 전수 확인).
- 대화 기록: 명시 폴더 5곳만(WSL 3, Windows 2). 없는 폴더 = 세션 없음.
- **모든** MC 항목을 본다. 분류:
  - `live`: 같은 pid 네임스페이스의 WSL 세션이고 `/proc/<pid>/stat` 시작 시각 = `procStart` → **무조건 정지**(이유: `owner-in-progress`·`owner-permission-wait`·`owner-context-60`·`owner-state-unknown`·`owner-live-transcript-missing/corrupt/unreadable`·`owner-session-open`).
  - `unverifiable`: Windows 세션·다른 pid 네임스페이스·ns 정보 없음 → 마지막 갱신(등록 updatedAt·시작·파일·기록 mtime 중 최신)이 24시간 안이면 정지(`owner-session-unverifiable`).
  - `ended`(보존): pid 없음·시작 시각 다름(재사용), 또는 판정 불가 항목이 24시간 넘게 조용함. 그 기록이 60%·도구 대기로 끝났어도 정지 사유가 아니다(영구 정지 방지).
- 손상된 등록 파일: WSL 은 그 pid 프로세스가 있으면 정지(`owner-registry-corrupt`), 없으면 보존. Windows 는 확인 불가라 24시간 안이면 정지.
- 등록부 폴더 없음(`owner-registry-missing`)·권한 불가(`owner-unmeasurable`)·최근 15분 안 기록(등록부에 없어도 `owner-active`)·미래 시각 → 정지.
- 지문 = 등록부 파일 이름 전체 + MC 항목 분류 + 대화 기록 목록(이름·mtime·크기). 직전 tick 과 다르면 그 tick 은 `owner-list-changed`(첫 tick `owner-list-unconfirmed`) 정지. 보내기 직전(검증 수 분 뒤)에 게이트를 다시 재고 지문이 바뀌었으면 `failed:owner-changed-before-send`(재발송 0).
- 실측(2026-12-14, 이 세션 실행 중 selftest): 등록부 86개 중 MC 살아 있음 1(이 MC_DESKTOP 세션, busy) → 정지. MC 종료·보존 17, 손상 등록 2개는 pid 없음 → 보존.
- 한계: Windows MC 세션의 생존은 WSL 에서 확정할 수 없다(24시간 규칙). 등록부를 쓰지 않는 세션(구 판)은 최근 15분 기록으로만 잡힌다.

### 16.2 승인 사슬 (환경 변수만으로는 안 됨)
1. **오늘의 대표님 범위 증거**(커밋됨): `docs/multiagent/approvals/2026-12-14-mc-live-owner-scope.json` — authority owner-direct, `valid_date` 2026-12-14(KST), 호스트·프로젝트·저장소·작업 종류 1개·하루 4건·금지 목록·출처 지시(MC-HANDOFF-1324 §4, MC-LOCAL-LIVE-1326, MC-LIVE-GUARD-1349). 날짜가 지나면 `owner-evidence-not-today` → pin·approve·tick 모두 멈춘다. 다음 날 운영하려면 대표님이 새 날짜 증거를 승인해 커밋해야 한다.
2. **워렌 승인**(고정 경로): `/mnt/d/BestConsulting_OS/wiki/projects/mission-control/reviews/mc-live-runner-warren-approval-<실행 커밋 12자>.json` — 필드 정확히 `approved_at·exec_commit·host·kinds·manifest_sha·owner_evidence_sha·project·repo·review_refs·reviewer(warren)·schema(maia.live-warren-approval.v1)·valid_until(≤7일)·verdict(approved)`. 같은 실행 커밋·manifest·대표님 증거 해시여야 하고 `review_refs` 의 L2 리뷰 문서가 같은 폴더에 실제로 있어야 한다. **현재 없음** → pin·approve 불가(selftest `approval_chain: warren-approval-missing`).
3. **pin**(설치 직전 1회): `MAIA_LIVE_APPROVE=owner node scripts/maia-handoff/live-runner.cjs pin` → 1·2 가 유효하고 HEAD·추적 파일이 깨끗할 때만 `~/.maia/live-runner/pin.json`(독점 생성)·`pin.sha256`·`pin.head`.
4. **approve**: 같은 사슬이 지금도 유효하고 pin 과 같을 때만 요청 1건. 요청에 `manifest_sha·owner_evidence_sha·warren_approval_sha` 가 들어가며 tick 은 pin 과 다르면 `rejected:approval-not-pinned`(자체 해시까지 맞춘 위조 포함).
- tick 은 매번 사슬을 다시 읽는다: 워렌 승인 삭제·변경, 날짜 경과 → `held`(기동 0).
- 한계: 증거·워렌 파일은 같은 사용자 권한으로 쓸 수 있다(사용자 권한 추가·분리 없음 — 지시대로). 위조 방지는 "워렌 승인이 실행 커밋·manifest 를 묶는다"는 사슬과 탐지(로그·pin 독점 생성)에 기댄다.

### 16.3 실행 무결성 (변경 즉시 중지)
- pin 목록(`PIN_FILES`): `live-runner.cjs`·`live-guard.cjs`·`autopilot.cjs`·`handoff-bus.cjs`·`next-link.cjs`·`slot-waiter.cjs`·`slot-cli.cjs`·두 unit 파일·대표님 증거 → sha256 manifest.
- unit `ExecStartPre`: 저장소 밖 시스템 도구로 `sha256sum --check --strict pin.sha256` + `git rev-parse HEAD` = `pin.head`. 다르면 ExecStart 자체가 실행되지 않는다.
- runner 안: tick 시작·claim 직전·검증 뒤·Claude 뒤에 HEAD·manifest 재확인. 다르면 `HALT`(integrity-head-moved / integrity-file-changed) — 대표님이 확인하고 HALT 와 pin 을 치우기 전까지 정지. pin 밖 파일이어도 커밋해서 HEAD 가 움직이면 정지한다.

### 16.4 임시 시험 unit (설치 없음)
- `ops/systemd-user/maia-live-runner-selftest.service`: 읽기 전용 `selftest`(pin 상태·승인 사슬·게이트 판정·Claude CLI 경로·pid ns). Claude 실행·쓰기 없음, `MAIA_LIVE_RUNNER_ENABLE` 없음.
- 실행(임시 unit, 끝나면 사라짐): 아래 §16.6.

### 16.5 시험
`live-guard.test.cjs` 8건: 최신 idle + 오래된 활성(L2 사례) / 활성 기록 누락·손상, 손상 등록(pid 있음·없음, Windows) / 권한 대기(stop tool_use·status)·진행 중·busy·60%·상태 불명 / 종료·보존(60%·도구 대기로 끝난 죽은 세션, 다른 ns·Windows 24시간 초과) vs 최근 Windows 판정 불가 / 등록부 없음·권한 불가·등록 없는 최근 기록·미래 시각·전체 목록 변경 지문 / AIV 외부 경로 탐색 0(fs 접근 경로 전수) / MC_DESKTOP 이름·자기 세션 제외 / 명시 목록 접두어 우연 일치 금지.
`live-runner.test.cjs` 12건: 사슬 정상 / owner 표지만·pin 없음·워렌 없음·manifest·커밋·판정·근거 문서·종류·기한·날짜·범위 불일치 / 철회·변경 후 기동 0 / 파일 변경·HEAD 이동·검증 도중 변경 → HALT / 살아 있는 세션·목록 변경 tick·보내기 직전 새 기록 / 중복·중단 claim / 요청 변조(자체 해시 맞춘 위조 포함) / 시계·타임아웃·HALT / 실패 형태 / 상한·KILL·pin 없음 / CLI(owner 표지만으로 approve·pin 거부, selftest 무쓰기) / 정적 경계(unit 사전 확인·모든 사용자 스캔 없음).
**변이 23건**(활성 정지·생존 판정·손상 등록·등록부 없음·최근 기록·이름 목록 지문·MC 필터·보존 규칙·도구 대기·60%·증거 날짜·워렌 manifest·리뷰 문서 존재·기록 손상·기록 누락·HEAD·manifest·보내기 직전 재확인·사슬 보류·요청의 승인 해시·pin 없음·지문 변화·approve 의 pin 확인) **모두 검출**. 전체 회귀 10개 파일 117건 통과.

### 16.6 정확한 명령 (활성화는 루트 L2 + 대표님 승인 뒤)
```
# 지금 가능(읽기 전용)
node scripts/maia-handoff/live-runner.cjs selftest
systemd-run --user --unit=maia-live-runner-selftest --wait --collect --pipe -p WorkingDirectory=/home/bestconsulting/mc-maia-autopilot -p NoNewPrivileges=yes -p UMask=0077 \
  -E PATH=/home/bestconsulting/.nvm/versions/node/v24.18.0/bin:/usr/local/bin:/usr/bin:/bin \
  /home/bestconsulting/.nvm/versions/node/v24.18.0/bin/node /home/bestconsulting/mc-maia-autopilot/scripts/maia-handoff/live-runner.cjs selftest
for f in scripts/maia-handoff/*.test.cjs; do node --test "$f"; done
systemd-analyze --user verify ops/systemd-user/maia-live-runner.service ops/systemd-user/maia-live-runner.timer ops/systemd-user/maia-live-runner-selftest.service
# 루트 L2 뒤: 워렌이 승인 JSON(실행 커밋·manifest·증거 해시)을 위키 reviews/ 에 쓴 다음
MAIA_LIVE_APPROVE=owner node scripts/maia-handoff/live-runner.cjs pin
install -m 0644 ops/systemd-user/maia-live-runner.service ops/systemd-user/maia-live-runner.timer ~/.config/systemd/user/
systemctl --user daemon-reload && systemctl --user enable --now maia-live-runner.timer
MAIA_LIVE_APPROVE=owner node scripts/maia-handoff/live-runner.cjs approve --kind mc-verify-summary-v1 --ttl-min 120
# 중지
touch ~/.maia/live-runner/KILL; systemctl --user disable --now maia-live-runner.timer; systemctl --user stop maia-live-runner.service
```
