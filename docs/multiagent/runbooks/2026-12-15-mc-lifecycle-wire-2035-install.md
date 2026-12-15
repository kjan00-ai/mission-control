# MC-LIFECYCLE-WIRE-2035 — 기존 MC_DESKTOP 세션 수명주기 장착 명세 + 실제 세션 인수기준

> **MC-ROTATION-2057 갱신:**
> - §1의 "대상 세션 낡음"은 이제 참고가 아니라 `unconfigured`/`target-session-mismatch`다.
> - `install`은 `--queue-base`가 필수다.
> - 라이브 적용·시험 순서는 `2026-12-15-mc-rotation-2057-retarget.md` §3 하나로 대체한다(여기 §3·§5는 단계 정의 참고용).

- 기준: 격리 worktree `/home/bestconsulting/mc-lifecycle-1946/wt` (branch `cand/mc-lifecycle-1946`, 부모 d8b27f4). 로컬 전용, push 없음.
- 이 단계에서 한 것: 코드·시험·명세 작성만. **운영 설정·기존 세션 쓰기 0, 발송 0.** 실제 세션 대상 동작은 읽기 전용(`discover`, `plan`)과 스크래치 폴더 기록뿐이다.
- 새/변경 파일: `scripts/maia-handoff/lifecycle-install.cjs`(신규), `lifecycle-receipt.cjs`(신규), `lifecycle-install.test.cjs`(신규), `lifecycle-adapter.cjs`·`lifecycle-adapter.test.cjs`(보강).

## 1. 현재 화면 "mc-queue 미설정" — 실제 시작 구성 읽기 전용 확인 (2026-12-15 20:4x KST)

`node scripts/maia-handoff/lifecycle-install.cjs discover` (읽기 전용) 결과와 원자료 대조:

| 항목 | 실측 | 근거 |
|---|---|---|
| 세션 | MC_DESKTOP = pid 488395, 현재 sessionId `00629502…` (17:37 기동 뒤 `/clear` 2회: 66f54d95 → 2b30afe6/75b13681 → 00629502) | `~/.claude/sessions/488395.json` |
| 시작 인자 | `claude -n MC_DESKTOP --strict-mcp-config --mcp-config …/mc-queue-batch-20261215/run/mcp-live.json --dangerously-load-development-channels server:mc-queue` | `/proc/488395/cmdline` |
| 채널 서버 | pid 488689 살아 있음, env ENABLE=1·LOCAL_AUTO=1·BASE·APPROVAL·TRUST 설정됨 | `/proc/488689/environ`, mcp-live.json |
| 채널 로그 | 마지막 줄 17:43:04 `idle / no-linked-request` (상태가 바뀔 때만 기록 → 이후 침묵은 정상) | `run/base/mc-queue-channel.log` |
| **대상 세션** | `handoff-target.json` session_id = **66f54d95**(17:41 시작 세션) ≠ 현재 00629502 | `run/base/handoff-target.json` |
| **상태줄** | `~/.claude/statusline.py` 의 MCP 수는 `~/.claude.json`·`~/.claude/.mcp.json`·`<cwd>/.mcp.json` 만 센다 → `--mcp-config` 로만 띄운 mc-queue 는 **0 MCPs** 로 표시 | statusline.py L141-149 |
| 프로젝트 MCP | `~/.claude.json` 프로젝트 항목엔 `manyfast` 만(그것도 `--strict-mcp-config` 로 무시됨). `.mcp.json` 없음 | `~/.claude.json` |

판정:
1. **프로세스 수준의 mc-queue는 구성되어 있고 실행 중이다.** "미설정"으로 보이는 원인은 두 가지다.
   - **표시 원인:** 상태줄 집계기가 `--mcp-config`를 보지 않는다(코드 확인). 집계기만의 문제이며 동작에는 영향이 없다.
   - **실효 원인:** `/clear` 뒤 `handoff-target.json`이 갱신되지 않았다. 채널 승인(`visible-approval-scope`)과 연결(`parent-session-not-target`)의 범위가 옛 세션 66f54d95에 묶여 있다. 그래서 현재 세션으로는 어떤 요청도 범위가 맞지 않아 발송이 0이다. 상태가 `idle`로만 보이는 것도 이 때문이다.
   - 대표님 화면의 정확한 문구는 이 세션에서 볼 수 없었다. 위 두 원인은 구성 파일과 코드에서 확인한 사실이다.
2. 이전 adapter `state`가 `queue-not-configured`를 낸 것은 `--base`를 넘기지 않아서다. 장착 뒤 상태를 읽을 때는 `discover.queue.base`를 그대로 넘긴다(§3-5).
3. 설치 명세에 반영한 점:
   - (a) 설치 전 `discover`로 위 값을 고정 기록한다.
   - (b) 대상 세션 재지정(`handoff-target.json` 갱신)은 **운영 쓰기라 이 패키지가 하지 않는다**. 대표님 결정 항목으로 분리한다(§4-①).
   - (c) `--setting-sources`에서 local이 빠진 기동이면 장착이 먹지 않는다. `discover`가 `setting-sources-excludes-local`로 알린다. 현재 기동은 해당 없음.

## 2. 패키지 구성 (모두 관측 전용 — 승인·서명·L2·대표님 우선 관문·발송 경로 불변)

| 구성 | 역할 |
|---|---|
| `lifecycle-install.cjs discover` | 위 §1 판정(읽기 전용). exit 0 configured / 3 그 밖 |
| `lifecycle-install.cjs plan` | 대상 설정(기본 `~/mission-control/.claude/settings.local.json`)에 더할 훅과 결과 지문을 계산만 한다. 쓰기 없음 |
| `lifecycle-install.cjs install` | 쓰기 관문 `MAIA_LIFECYCLE_INSTALL=1` + `--confirm` 이 둘 다 있을 때만 동작한다. 순서: ① 원본 바이트 백업과 manifest를 fsync ② 대상 재확인(그 사이 바뀌었으면 중단) ③ 원자 교체(권한 보존). 기존 키·훅은 보존하고, 7개 사건 배열 끝에 우리 묶음을 1개씩만 붙인다 |
| `lifecycle-install.cjs revert` | 설치 뒤 대상이 그대로면 원본 바이트와 권한을 정확히 복원한다(없던 파일이면 삭제). 바뀌었으면 우리 묶음만 빼고 나머지는 보존한다. 우리 묶음이 고쳐졌거나 없으면 손대지 않고 `drift:*`로 멈춘다. 이벤트 폴더는 증거로 남긴다 |
| `lifecycle-install.cjs health` | **감지기 밖에서 부르는 읽기 전용 점검.** 판정: `ok`, `not-installed`, `settings-drift`, `hooks-disabled`, `adapter-changed`, `adapter-missing`, `session-off`(exit 4), `adapter-not-firing`(설치 뒤 입력이 있는데 이벤트 0), `received-missed`(최근 입력의 접수 기록 없음), `adapter-silent`(트랜스크립트 활동이 마지막 이벤트보다 2분+ 앞섬), `transcript-unreadable` |
| `lifecycle-adapter.cjs hook` 보강 | ① 범위 관문: 훅 조상 프로세스 중 세션 등록이 `MC_DESKTOP`, cwd, interactive, procStart가 모두 일치하는 것이 있을 때만 기록한다. 같은 폴더의 다른 세션(VS Code 확장 등)은 무기록이다 ② 종료 줄 안내(`--remind`): 라벨 배정(`[워렌 배정] [ID]`)일 때만 additionalContext 1건을 낸다. 모델이 마지막 줄에 `MAIA-TASK-END <ID> <커밋40\|none>`을 쓰므로 **대표님이 표지를 타이핑하지 않는다**. 채널 표지와 일반 질문에는 안내하지 않는다 |
| 커밋 없는 작업 | 다음 네 가지가 모두 맞아야 `completed-no-commit`이다: `MAIA-TASK-END <ID> none`, 연결된 턴 종료(`wake-auto.endEvidence` 재사용, 입력 쪽 표지·중복은 거부), 어댑터 종료 기록, 실제 도구 성공. 도구가 없으면 `no-commit-without-tool`이다. 커밋 완료(`completed`)와 다른 상태이며 다음 연결 승인 근거가 아니다 |
| `lifecycle-receipt.cjs write` | **워렌 발송 영수증 생성 지점.** 보내기 직전, 보낼 바이트 그대로 sha256만 기록한다(원문 미저장, 0600, 배타 생성). `--session-name MC_DESKTOP`이면 등록에서 현재 세션 ID를 따라간다(/clear 대응). transport는 local과 rc만 받는다 |

해석 규칙 (기존 d8b27f4 유지 + 시험으로 고정):
- 대표님 직접 입력과 RC 입력은 **출처 표시일 뿐 승인이 아니다.** 상태 출력에는 승인, 다음 배정, L2 필드가 없다(시험 `2035 직접·RC 입력은 승인이 아님`).
- 근거가 빠지면 `unconfirmed`로 남는다. 경우: 영수증 없음, 해시 불일치, 접수보다 늦은 영수증, 일반 질문.
- 새 장착 파일은 `channel-delivery`, `local-auto`, `visible-handoff`, `wake-sender`를 require하지 않는다(정적 시험).

## 3. 설치 절차 (대표님 승인 후 — 지금은 미적용)

```bash
# 0) 후보 고정본 복사(운영 경로에서 worktree 를 직접 가리키지 않는다)
REL=~/mc-lifecycle-live/src            # 새 폴더(기존 mc-queue-* 설치본 불변)
#    cand/mc-lifecycle-1946 의 이 커밋에서 scripts/maia-handoff 전체를 $REL/scripts/maia-handoff 로 복사, 커밋 해시 기록
# 1) 시작 구성 확인(읽기 전용)
node $REL/scripts/maia-handoff/lifecycle-install.cjs discover > ~/mc-lifecycle-live/discover.json
# 2) 계획(읽기 전용) — 결과의 pre.sha 가 현재 settings.local.json 지문(2026-12-15 실측 7cae2f35…8c8c)과 같은지 확인
node $REL/scripts/maia-handoff/lifecycle-install.cjs plan --events-dir ~/mc-lifecycle-live/events --state-dir ~/mc-lifecycle-live/install --remind
# 3) 장착(쓰기) — settings.local.json 1개 파일만 바뀐다
MAIA_LIFECYCLE_INSTALL=1 node $REL/scripts/maia-handoff/lifecycle-install.cjs install --events-dir ~/mc-lifecycle-live/events --state-dir ~/mc-lifecycle-live/install --remind --confirm
# 4) 반영 확인: 다음 입력 1건 뒤 ~/mc-lifecycle-live/events/<현재 sid>/ 에 received 가 생기는지(인수기준 AC-1).
#    생기지 않으면 Claude Code 가 설정 변경을 즉시 적용하지 않은 것 → 세션 안에서 /hooks 를 열어 검토·반영하거나,
#    같은 인자(§1 시작 인자)로 재기동 + /resume. 재기동은 채널 서버도 새로 뜨므로 대표님 판단.
# 5) 상태 읽기(읽기 전용) — --base 는 discover.queue.base 그대로(queue-not-configured 방지)
node $REL/scripts/maia-handoff/lifecycle-adapter.cjs state --events-dir ~/mc-lifecycle-live/events \
  --tx-dir ~/.claude/projects/-home-bestconsulting-mission-control --receipts-dir ~/mc-lifecycle-live/receipts \
  --base /home/bestconsulting/mc-queue-batch-20261215/run/base --repo /home/bestconsulting/mission-control
# 6) 외부 점검(감지기 밖: 워렌·수동·Windows 에서 wsl.exe 경유) — 읽기 전용, exit 0/3/4
node $REL/scripts/maia-handoff/lifecycle-install.cjs health --state-dir ~/mc-lifecycle-live/install --tx-dir ~/.claude/projects/-home-bestconsulting-mission-control
# 되돌리기
MAIA_LIFECYCLE_INSTALL=1 node $REL/scripts/maia-handoff/lifecycle-install.cjs revert --state-dir ~/mc-lifecycle-live/install --confirm
```

워렌 발송 절차(영수증 → 같은 바이트 발송):
```bash
printf '%s' "$TEXT" | node $REL/scripts/maia-handoff/lifecycle-receipt.cjs write --receipts-dir ~/mc-lifecycle-live/receipts \
  --task <작업ID> --mode auto --transport local|rc --session-name MC_DESKTOP
# 그 다음 $TEXT 를 한 글자도 바꾸지 않고 발송. echo 로 넘기면 끝 줄바꿈이 붙어 해시가 달라진다 → 출처 unconfirmed(실패 닫힘).
```
- 시험 시작(선행 작업) 배정의 `$TEXT` 는 손으로 쓰지 않고 `trial-seed.cjs` 출력만 쓴다(2057 런북 §3a, MC-PREFLIGHT-WIRE-2152). 거부되면 발송하지 않는다.

## 4. 대표님 결정 항목 (이 패키지가 하지 않는 것)
1. **`handoff-target.json` 재지정** (현재 66f54d95, 실제 세션 00629502). 운영 쓰기이고 채널 발송 범위를 바꾸므로 대표님이 결정한다. 이 문제는 `/clear` 때마다 다시 생긴다. 해법 후보는 두 가지이며 별도 작업으로 다룬다:
   - `/clear` 뒤 재지정 절차를 런북에 넣는다
   - 대상 판정을 등록 이름과 pid 기준으로 바꾼다. 서명 범위 설계가 바뀌므로 L2가 필요하다
2. **장착 승인:** `install` 1회와 반영 방식(즉시 반영 확인, 안 되면 `/hooks` 또는 재기동)을 정한다.
3. **영수증 쓰는 주체:** 워렌 도구가 §3의 receipt 단계를 실제로 부르게 할지 정한다(워렌 쪽 작업).
4. **상태줄 0 MCPs 표시:** `statusline.py`가 `--mcp-config`를 세도록 고칠지 정한다. 전역 파일이라 별도 승인이 필요하다.

## 5. 실제 세션 인수기준 (장착 후, 대표님 승인 하에 확인)

| ID | 확인 | 통과 근거 | 실패 시 |
|---|---|---|---|
| AC-0 | 장착 직전 `discover` = configured, `plan.pre.sha` = 현재 지문 | JSON 출력 | 설치 중단 |
| AC-1 | 다음 입력 1건 뒤 `events/<현재 sid>/`에 `received`와 `turn-end`가 있고 `reg_session_match=true` | 이벤트 파일(메타데이터만) | §3-4의 반영 절차. 그래도 0건이면 revert |
| AC-2 | VS Code 확장 세션 등 다른 세션은 같은 폴더에서도 이벤트 0 | 다른 sid 폴더 없음 | revert(범위 관문 결함) |
| AC-3 | 워렌 라벨 배정 1건(커밋 있는 작업)이 `completed`이고 출처가 영수증 기준 `warren` | `state` 출력 | 상태 그대로 보고(미확인) |
| AC-4 | 커밋 없는 라벨 배정 1건이 `completed-no-commit`. 대표님은 표지를 타이핑하지 않고 모델이 안내대로 마지막 줄을 쓴다 | `state` 출력 + 트랜스크립트 마지막 줄 | 안내 미반영이면 `turn-ended-no-artifact`로 남는다(정상 실패 닫힘) |
| AC-5 | 대표님 직접 입력과 RC 입력: 영수증이 없으면 `unconfirmed`, 있어도 승인과 다음 배정 0 | `state` 출력, 채널 로그 무변화 | 즉시 revert |
| AC-6 | 일반 질문은 `unconfirmed[]`에만 들어간다 | `state` 출력 | 보고 |
| AC-7 | `health`가 평상시 `ok`(exit 0). revert 후에는 `not-installed` | CLI exit | 보고 |
| AC-8 | 감지 정지 모의: 반영 확인 뒤 대표님이 `/hooks`에서 끄거나 설정을 되돌림 → 입력 1건 + 2분 뒤 `health`가 `settings-drift` 또는 `adapter-not-firing`/`received-missed`(exit 3) | CLI exit | 보고 |
| AC-9 | `revert` 후 `settings.local.json` sha256 = 설치 전 지문(`restored-exact`) | sha 대조 | manifest와 백업으로 수동 복원 |
| AC-10 | 전 과정 동안 큐 폴더(`run/base`)와 승인 폴더 파일 수, 채널 로그가 무변화(발송 0) | 전후 목록 대조 | 즉시 revert, 보고 |

## 6. 검증 (이 단계, 좁게 — 기존 통과 시험은 반복하지 않음)
- 시험 결과:
  - `lifecycle-install.test` 10/10
  - `lifecycle-adapter.test` 12/12 (기존 8 + 신규 4)
  - `lifecycle.test` 20/20 (변경 없음, 함께 실행됨)
- 신규 코드 변이 33/33 검출:
  - 설치/원복 8
  - 경합 1
  - health 7
  - discover 5
  - 범위 관문 3
  - 안내 2
  - 커밋 없음 4
  - 영수증 3
- 실제 세션 대상(읽기 전용 또는 스크래치 기록만):
  - `discover`: §1 표 그대로 재현
  - `plan`: 실제 settings.local.json 파싱 OK, 7개 사건, 대상 지문 전후 동일
  - 실제 등록을 쓰는 범위 관문: 조상 488395(MC_DESKTOP) 인정, `reg_session_match=true`. 이벤트는 스크래치에만 기록. 다른 이름은 무기록. 훅 1회 약 0.1 s
- 미실시:
  - 실제 설치와 반영
  - Claude Code의 설정 즉시 반영 여부
  - 실제 페이로드 필드명 (`StopFailure.error`, `Notification.notification_type`)
  - Windows
  - 코드 L2(codex/gemini)
  - 전체 스위트
