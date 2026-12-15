# MC-ROTATION-2057 — /clear·재시작 뒤 세션↔발송 대상 불일치 수정 + 단일 라이브 적용·시험 순서

- 기준: 격리 worktree `/home/bestconsulting/mc-lifecycle-1946/wt`, branch `cand/mc-lifecycle-1946`, 621e18b 위의 후보 커밋. 로컬 전용.
- 유지: 보이는 MC_DESKTOP + `/rc` + 로컬 큐(`mc-queue-batch-20261215`). 기동 인자·채널 서버·승인 키·조정기 코드는 바꾸지 않는다.
- 이번 작업에서 운영 파일·전역 설정·다른 프로젝트·실제 발송 변경은 0이다. 실제 세션 대상으로는 읽기 전용 `discover`와 `retarget plan`만 실행했다. 실행 전후 run 폴더 바이트가 동일했다.
- 이 문서 §3이 2035 런북 §3·§5의 순서를 **대체한다**. 2035 런북의 §2 구성 설명과 AC 정의는 그대로 유효하다.

## 1. 621e18b 확인 결함과 수정
| # | 결함 (621e18b) | 수정 |
|---|---|---|
| D1 | `discover`가 발송 대상 ≠ 현재 세션을 참고(note)로만 두어 **configured**로 보였다 | 사유 `target-session-mismatch`로 올려 `unconfigured`로 판정한다 |
| D2 | 채널 "연결"을 자식 프로세스 존재만으로 추정했다 | 연결 근거는 두 가지가 모두 있을 때만 `evidenced`로 인정한다. 그 밖에는 `unknown`(configured 아님)이다.<br>① 현재 세션 트랜스크립트에 mc-queue `mcp_instructions_delta`가 있다<br>② 채널 로그의 마지막 `initialized` pid가 실행 중인 서버 pid와 같다 |
| D3 | `health`가 발송 대상을 보지 않아 /clear 뒤에도 **ok**였다 | 장착 시 큐 폴더(`--queue-base`, 필수)를 명세에 기록한다. 대상 ≠ 현재 세션이면 `target-session-mismatch`(exit 3), 읽을 수 없으면 `target-unknown`이다 |
| D4 | 등록 파일을 uid 확인 없이 읽었다 | 다른 uid의 등록 파일은 버린다(`liveSessions`) |

실제 세션 재판정(읽기 전용, 20:5x KST):
- `discover` = `unconfigured / ['target-session-mismatch']`, `channel_link: evidenced`
- `retarget plan` = `mismatch` (66f54d95 → 00629502, 독립 검증 7개 근거 모두 통과)
- 예전 범위 승인 2건과 연결 2건은 개수만 셌다

## 2. 재지정 후보 `scripts/maia-handoff/lifecycle-retarget.cjs`

**독립 검증 (`verifySession`)**

이름은 믿지 않는다. 기준점은 이미 떠 있는 mc-queue 채널 서버 프로세스이며, 아래를 모두 확인한다:
1. 채널 서버: 명령줄에 기대 `mcp-live.json`의 스크립트가 있고, environ의 `MC_QUEUE_BASE`가 이 큐 폴더인 프로세스가 정확히 하나다.
2. 그 부모 P의 명령줄에 같은 `--mcp-config`와 `server:mc-queue` 플래그가 있다.
3. P의 등록을 `channel-delivery.readRegistry`로 읽는다(심링크 거부, 같은 uid, interactive, procStart 일치). 이름과 cwd가 경로 고정값과 같다.
4. `/proc/P/cwd` 실제 경로가 mission-control이다.
5. 살아있는 MC_DESKTOP이 정확히 하나다. 이것은 조정기의 발송 전 판정과 같은 함수(`liveNamed`)로 확인한다.
6. 채널 연결 근거(D2와 같음)가 있다. 없으면 `unknown`이다.

**plan (읽기 전용)**

판정은 다음 중 하나다: `current`, `mismatch`, `unknown`, `refused:<사유>`. 거부 사유는 다음과 같다:
- `plan-in-flight`: 진행 중 계획이 있다
- `stop-marker:*`
- `coordinator-busy`: `tick.lock`이 있다

**apply**
- 쓰기 관문: `MAIA_LIFECYCLE_RETARGET=1`과 `--confirm`이 둘 다 있어야 한다.
- 순서: 원본 백업과 명세 → 직전 재검증과 원본 지문 재확인 → `handoff-target.json` 1개만 원자 교체(권한 0600, 키 3개)
- 예전 승인·연결·발송 기록은 **읽기(개수)만** 한다. 복사·재서명·재발행 코드 경로가 없다.

**revert**
- 재지정 직후 상태 그대로면 원본 바이트를 정확히 복원한다.
- 그 사이 대상이 바뀌었으면 `drift`로 멈춘다.

**실행 조건 (기존 조정기 그대로, 시험으로 확인)**
- 재지정 전: 예전 세션 승인과 연결이 유효해도 `adapter-unverified:parent-session-not-target`로 보류된다. 새 세션용으로 서명된 승인도 발송 0이다.
- 재지정 후: 예전 연결은 `link-session-mismatch`로 정지된다. **대표님 키로 새 세션 범위에 새로 서명한 승인과 연결만** 1회 발송되고, 반복 tick에도 중복이 0이다.
- **확인된 막힘 (실측):** /clear 직후에도 선행 완료가 있으면 조정기가 낡은 대상으로 계획을 세우고 보류 상태로 남는다. 이 경우 재지정은 `plan-in-flight`로 거부되고 발송은 계속 0이다. 그 계획을 닫는 것은 운영 큐 쓰기라 대표님 결정이다(아래 §3 단계 3).

## 3. 라이브 적용·시험 순서 (단일 — 대표님 승인 후, 각 단계 실패 시 그 자리에서 중단)
```bash
REL=~/mc-lifecycle-live/src; B=/home/bestconsulting/mc-queue-batch-20261215/run; TX=~/.claude/projects/-home-bestconsulting-mission-control
# 0) 후보 고정본 복사 (이 커밋의 scripts/maia-handoff → $REL/scripts/maia-handoff, 커밋 해시 기록). 기존 설치본·채널 서버 소스는 건드리지 않음.
# 1) 기준선 (읽기 전용): run 폴더 지문 + 채널 로그 줄 수 기록
find $B -type f -exec sha256sum {} + | sort > ~/mc-lifecycle-live/baseline.sha; wc -l < $B/base/mc-queue-channel.log
node $REL/scripts/maia-handoff/lifecycle-install.cjs discover        # 기대: unconfigured / target-session-mismatch, channel_link evidenced
# 2) 재지정 계획 (읽기 전용). 기대: mismatch, verify.state=verified. unknown·refused 면 중단.
node $REL/scripts/maia-handoff/lifecycle-retarget.cjs plan --base $B/base --mcp-config $B/mcp-live.json --approval-dir $B/approvals
# 3) refused:plan-in-flight 이면 중단 → 대표님이 그 계획 처리 결정(이 패키지는 하지 않음). 그 밖 refused·unknown 도 중단.
# 4) 재지정 (쓰기: handoff-target.json 1개)
MAIA_LIFECYCLE_RETARGET=1 node $REL/scripts/maia-handoff/lifecycle-retarget.cjs apply --base $B/base --mcp-config $B/mcp-live.json --approval-dir $B/approvals --state-dir ~/mc-lifecycle-live/retarget --confirm
node $REL/scripts/maia-handoff/lifecycle-install.cjs discover        # 기대: configured, channel_link evidenced
# 5) 발송 0 확인: 다음 tick(5 s) 뒤에도 handoff/sent·claims 증가 0. 예전 연결은 link-session-mismatch 정지 기록만 생길 수 있음(기존 조정기 동작). approvals/ 바이트 불변.
diff <(find $B/approvals -type f -exec sha256sum {} + | sort) <(grep "$B/approvals" ~/mc-lifecycle-live/baseline.sha)
# 6) 수명주기 훅 장착 (쓰기: ~/mission-control/.claude/settings.local.json 1개)
node $REL/scripts/maia-handoff/lifecycle-install.cjs plan --events-dir ~/mc-lifecycle-live/events --state-dir ~/mc-lifecycle-live/install --queue-base $B/base --remind
MAIA_LIFECYCLE_INSTALL=1 node $REL/scripts/maia-handoff/lifecycle-install.cjs install --events-dir ~/mc-lifecycle-live/events --state-dir ~/mc-lifecycle-live/install --queue-base $B/base --remind --confirm
# 7) 반영 확인 (2035 AC-1·AC-2): 다음 입력 1건 뒤 events/<현재 sid>/ 에 received·turn-end. 없으면 세션 안 /hooks 로 검토·반영, 그래도 없으면 6) revert.
node $REL/scripts/maia-handoff/lifecycle-install.cjs health --state-dir ~/mc-lifecycle-live/install --tx-dir $TX   # 기대 ok(0)
# 8) 수명주기 확인 (2035 AC-3~AC-6): 워렌 영수증(lifecycle-receipt write) → 같은 바이트 배정 → state 로 completed / completed-no-commit / unconfirmed 판정
node $REL/scripts/maia-handoff/lifecycle-adapter.cjs state --events-dir ~/mc-lifecycle-live/events --tx-dir $TX --receipts-dir ~/mc-lifecycle-live/receipts --base $B/base --repo /home/bestconsulting/mission-control
# 9) /clear 회전 확인: 대표님이 /clear 1회 →
node $REL/scripts/maia-handoff/lifecycle-install.cjs health --state-dir ~/mc-lifecycle-live/install --tx-dir $TX   # 기대 target-session-mismatch(3) — healthy 아님
node $REL/scripts/maia-handoff/lifecycle-install.cjs discover        # 기대 unconfigured / target-session-mismatch
#    이 사이 발송 0(5와 같은 대조). 그 뒤 2)→4) 를 다시 하면 새 세션으로 회전, 새 세션 범위로 새로 서명한 승인만 실행.
# 10) 새 범위 실행 확인(선택, 대표님 서명): 새 세션 범위 승인·연결 1건 → 정확히 1회 발송, 반복 tick 중복 0.
#     선행 작업 시작 문장은 손으로 쓰지 않는다 — §3a 의 trial-seed 로 생성·검사한 $TEXT 만 영수증(2035 §3)→같은 바이트로 입력한다.
#     SEED-REFUSED 면 입력하지 않고 그 자리에서 중단(사유 그대로 보고).
# 되돌리기(역순): lifecycle-install revert → lifecycle-retarget revert (각 MAIA_*=1 … --confirm). 둘 다 원본 바이트 복원·지문 대조.
```

## 3a. 시험 시작 문장 — 검사된 문장만 (MC-PREFLIGHT-WIRE-2152)
- 원인(MC-READ-2140-PRE 실측): 시작 문장에 완성된 완료 표지 `MAIA-TASK-END <ID> <커밋40>` 가 들어가 조정기가 `predecessor-marker-in-user-input` 으로 정지했다. 판정은 옳았다 — 고칠 곳은 입력 쪽이다.
- 생성(읽기 전용, 표준출력만):
```bash
TEXT=$(node $REL/scripts/maia-handoff/trial-seed.cjs --task <선행ID> --head <검증한 커밋40> --session <현재 세션 UUID> \
  --base $B/base --approval-dir $B/approvals --trust-key <신뢰 공개키 절대경로> --trust-fpr <지문64> --repo /home/bestconsulting/mission-control) || exit 1
```
- 입력 전 실패(exit 1, 표준출력 0, `SEED-REFUSED <사유>`):
  - `completion-marker-in-input`: 문장에 완성 표지(어느 ID·커밋이든)
  - `head-not-verified`: 커밋이 허용 저장소에 없음
  - `session-mismatch`: `handoff-target.json` 세션 ≠ `--session`
  - `scope-no-valid-link` / `scope-link-ambiguous` / `scope-not-turn-end` / `scope-session-mismatch`: 이 선행 ID 의 유효 서명 연결(turn-end)이 정확히 1건이 아니거나 다른 세션 범위
  - `input-not-generated`: `--check <파일>` 로 준 문장이 생성 문장과 바이트 다름
  - `successor-stopped` / `-completed` / `-held` / `-dispatched` / `-expired` / `-invalid`, `successor-already-touched`, `permanent-stop:*`, `successor-state-unknown`: 후속 요청이 대기(pending)가 아님 — 조정기 원장(`batchReport`·`stopMarker`·`linkedSelect` 착수 흔적) 재사용, 판정 불가는 거부 (MC-PREFLIGHT-CLOSED-2200; 2140 실배치 = `successor-stopped`, stdout 0)
  - `live-session-mismatch` / `live-session-unknown`: 살아 있는 MC_DESKTOP 이 정확히 하나가 아니거나 그 세션 ≠ `--session` (발송 전 판정과 같은 `liveNamed`, 등록 `~/.claude/sessions` + `/proc`, 시험은 `--sessions-dir`·`--proc-dir`)
- 입력 직전 강제(별도): 생성 시점과 입력 시점 사이에 세션·원장이 바뀔 수 있다. 그래서 **입력 바로 직전에 `--check <파일>` 로 한 번 더 돌려 `SEED-OK` 일 때만 입력**한다. 채널 서버 부모 프로세스 대조(`parent-*`)는 이 도구가 할 수 없고, 기존 발송 probe 가 발송 순간 그대로 강제한다.
- 이미 만든 문장을 대조하려면 `--check <파일>` → `SEED-OK <후속 요청ID>`.
- 생성 문장은 표지를 세 줄 토막(`MAIA-TASK-END` / `<ID>` / `<커밋>`)으로 두고 모델이 공백 하나로 잇게 한다. 종료 판정(`endEvidence`·`predecessorEnd`)·서명·재발송 방지·대표님 직접 입력 규칙은 바꾸지 않았다.

## 4. 검증 (이 단계)
- 신규 시험:
  - `lifecycle-retarget.test` 4/4
  - `local-auto.test`에 2057 3건 추가: 실제 `serve`와 `localAutoTick`에 합성 키를 써서 불일치 시 발송 0, 진행 중 계획이 있으면 거부, 재지정 후 예전 연결 정지와 새 범위 1회·중복 0을 확인한다
  - `lifecycle-install.test`에 2057 1건 추가(health 대상 불일치) + discover 기대값 갱신
- 좁은 회귀 140/140: 훅 패키지(install, adapter, lifecycle), 조정기(channel-delivery, local-auto, visible-handoff), stop-hook-bridge, wake-auto, route-profile
- 신규 코드 변이 시험: 커밋 메시지·보고에 결과 기재
- 미실시:
  - 실제 재지정과 장착
  - 실제 /clear 회전
  - Windows
  - 코드 L2
  - 전체 스위트
- 남는 한계:
  - 채널 연결 근거는 "세션이 mc-queue 지시문을 실었다"와 "서버가 초기화됐다"까지다. 실제 채널 메시지 수신은 새 범위 첫 발송(§3 단계 10)으로만 확인된다.
  - `/clear`마다 대표님의 재서명과 재지정이 필요하다. 이것은 설계상 의도다(예전 승인 재사용 금지).
