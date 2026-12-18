# MAIA A4 위임 작업 장소 Windows 이전 — 설계 v0.3

- 날짜: 2026-12-19
- 결정: 대표님 2026-12-19 "권고안대로 Windows로 옮겨서 진행해" (U10 실측 뒤 1안)
- 상위 문서: `docs/multiagent/specs/2026-12-15-maia-a4-delegation-b4-wake-spec.md`(사양 v0.7, §2.5A), `docs/multiagent/reports/2026-12-17-maia-a4-progress-chain-design.md`(완료 판정기·연쇄 결합 v0.2)
- 상태: 설계. v0.1 L2(Codex CHANGES — BLOCKER 3·IMPORTANT 5, Gemini CHANGES — BLOCKER 2·IMPORTANT 2·NIT 1), v0.2 L2(Codex CHANGES — BLOCKER 3·IMPORTANT 3·NIT 1, Gemini CHANGES — IMPORTANT 2·NIT 2), v0.3 L2(Codex CHANGES — IMPORTANT 1, Gemini CHANGES — BLOCKER 1·IMPORTANT 1·NIT 1, 모두 구현 계약으로 반영) 반영. **3라운드 상한 도달 → 설계 동결.** 남은 검증은 구현 L2 와 §6 실측이 맡는다. 구현 전.

## 0. 왜 바꾸나 — U10 실측 FAIL (2026-12-19)

`maia-issuer` 계정으로 `C:\Users\Public\maia-u10\probe.ps1` 을 실행한 결과다.

| 항목 | 결과 |
|---|---|
| `\\wsl.localhost\Ubuntu\home\bestconsulting\.claude\projects` 목록 | ItemNotFound — 경로 자체가 없음 |
| `\\wsl.localhost\Ubuntu\home\bestconsulting\mission-control\package.json` | ItemNotFound |
| WSL 쓰기 | 쓰인 파일 없음 |
| `C:\Users\kjan0\.claude\projects`, `C:\Users\kjan0\.maia` 목록 | 접근 거부 |
| `C:\Users\kjan0\.maia` 쓰기 | 접근 거부 |
| DPAPI(CurrentUser) 보호 → kjan0 에서 해제 | kjan0 해제 실패(U7 일부 PASS) |

- WSL 배포판은 Windows 사용자별로 등록된다. 다른 Windows 계정에는 대표님의 Ubuntu 가 존재하지 않으며, ACL 로 열 수 있는 대상이 아니다.
- 따라서 위임 세션을 WSL 에서 돌리면 관리기가 대화 기록과 저장소를 직접 읽는다는 사양 전제(§2.5A, 설계 v0.2 §2)가 성립하지 않는다.
- 대안 2(관리기를 kjan0 로)는 하위 키를 AI 계정이 읽게 되어 핵심 보장이 사라진다. 대안 3(WSL 이 근거를 복사)은 복사 주체가 AI 계정이라 근거를 바꿀 수 있다. 둘 다 기각.

## 1. 바뀌는 것과 그대로인 것

**바뀌는 것**: 위임 작업(doc-one) 세션과 그 작업 폴더, 커밋기, 관리기 코드·데이터 위치, **관리기가 git 을 쓰는 방식**(§4).

**그대로인 것**
- 대표님 개발은 지금처럼 WSL `~/mission-control`(경로 `MC_DESKTOP`)에서 한다. 위임 장치는 이 폴더를 건드리지 않는다.
- 서명 체인(루트 R = 휴대폰 P-256, 하위 키 Kp = `maia-issuer` DPAPI), 원장, 허가·영수증 형식, 판정표 9행, 후보 사슬, 다음 순환.
- 공유 폴더 운반 방식(§2.5A-H).

## 2. 배치

| 대상 | 위치 | 비고 |
|---|---|---|
| 위임 작업 폴더 | `D:\Projects\Ai-Insight\mission-control-maia` | GitHub `kjan00-ai/mission-control` 의 **독립 clone**(worktree 아님 — worktree 의 `.git` 파일은 WSL 저장소를 가리킨다). `git clone -c core.autocrlf=false` 로 만들어 저장소 설정에 고정. 브랜치 `maia/doc-one`. kjan0 소유 |
| 경로(route) | 새 줄 `MC_WIN` = { project MC, platform win32, cwd 위 폴더, host tenbillion } | `route-profile.cjs` 고정표. `MC_DESKTOP` 줄은 그대로 |
| 위임 세션 | Windows Claude Code, 위 폴더에서 실행. 채널 서버 `mc-queue` 를 `MC_QUEUE_ROUTE=MC_WIN` 으로 | 기존 Windows 경로(AIV·MD·BC·SF) 어댑터 재사용 |
| 위임 세션 대화 기록 | `C:\Users\kjan0\.claude\projects\<위임 폴더에서 유도한 이름>\<session>.jsonl` | 이름 규칙·새 파일 ACL 상속·동시 읽기는 M6 에서 실측 확정 |
| **관리기 코드** | `C:\ProgramData\maia\issuer\app\` | `manager.cjs` 의 **require 폐포 전체**(`scripts/mc-channel-proof/adapter.cjs` 포함)의 **고정 커밋 사본**. 대표님 관리자 스크립트로만 배포(§5 M1·M7). 예약 작업은 `C:\Program Files\nodejs\node.exe`(절대 경로)로 이 폴더의 `manager.cjs` 를 실행. 설정 파일도 이 폴더 |
| 관리기 데이터 | `C:\ProgramData\maia\issuer\` 아래 `ledger\`, `approvals\`, `state\`, `cand\`, `post\`, `mirror.git\`(§4) | |
| 교환 폴더 | `C:\ProgramData\maia\maia-a4-exchange\` | 하위 폴더와 쓰기 주체는 §3 표 |
| 하위 키 파일 | `C:\Users\maia-issuer\AppData\Local\maia\subkey.dpapi` | DPAPI 계정 범위 + 프로필 기본 ACL. U21 로더 필요(§6 4번) |
| 루트 지문 고정 파일 | `C:\ProgramData\maia\issuer\app\root-fpr.txt` = `f238d77ac9b051b50b86e27b87c15beb925447641a5536539f7a3c7d4159fef9` | U18 PASS 값. 코드와 같은 보호 |

## 3. 권한(ACL)

### 3.1 원칙
- `C:\ProgramData\maia` 부터 **모든 조상·자손**을 대표님 관리자 스크립트가 만든다. 스크립트는 `C:\ProgramData\maia` 가 **이미 있으면 멈춘다**(누가 먼저 만들었는지 모름 → 소유권·DACL 신뢰 불가). 재분석 지점(심링크·정션)이면 멈춘다.
- 이유: `C:\ProgramData` 는 `Users` 에게 하위 폴더 생성(AD)을 주고 `CREATOR OWNER` 가 Full 이다(실측). kjan0 가 먼저 만든 폴더는 kjan0 소유라 소유자 권한(WRITE_DAC)으로 DACL 을 바꿀 수 있다.
- 관리기 영역은 **상속을 끊고**(기존 명시 ACE 도 제거) 아래 표의 명시 ACE 만 둔다. 소유자는 `maia-issuer`(데이터) 또는 `Administrators`(코드·루트).
- kjan0 에게 관리기 영역 상위 폴더의 `DELETE_CHILD`·`WRITE_DAC`·`WRITE_OWNER` 가 어디에도 없어야 한다(폴더 바꿔치기 차단).

### 3.2 표

| 경로 | 소유자 | maia-issuer | kjan0 | SYSTEM·Administrators |
|---|---|---|---|---|
| `ProgramData\maia` | Administrators | RX(이 폴더만) | RX(이 폴더만) | Full |
| `maia\issuer` | Administrators | RX | 없음 | Full |
| `maia\issuer\app\**`(코드·설정·루트 지문) | Administrators | RX | 없음 | Full |
| `maia\issuer\{ledger,approvals,state,cand,post,mirror.git}\**` | maia-issuer | Modify | `approvals` 만 RX, 나머지 없음 | Full |
| `maia\maia-a4-exchange` | Administrators | RX(이 폴더만) | RX(이 폴더만) | Full |
| `exchange\{permits,state,receipts,claims-ack}\**` | maia-issuer | Modify | RX | Full |
| `exchange\{requests,reports,claims}\**` | Administrators | RX | Modify(파일), 폴더 자체 삭제 불가 | Full |
| 위임 작업 폴더 `D:\…\mission-control-maia` | kjan0 | RX | Full | 상속 |
| 위임 세션 대화 기록 폴더 | kjan0 | RX(새 파일 상속 확인) | Full | 상속 |

- `claims` 와 `claims-ack` 를 나눈다(v0.1 Codex IMPORTANT): 현 `inbox.cjs` 는 수신 폴더에 `.ack` 를 쓰고 거부 파일을 옮긴다. 새 배치에서 관리기는 `claims` 를 **읽기만** 하고, ack 는 `claims-ack` 에, 처리·거부 기록은 자기 `state` 에 쓴다. 송신 쪽(커밋기)은 `claims-ack` 를 읽는다.
- 관리기가 kjan0 프로필 깊은 곳(`C:\Users\kjan0\.claude\projects\…`)에 닿으려면 "트래버스 확인 무시" 권한(기본 Everyone)이 필요하다. M3 에서 실측한다.

### 3.3 kjan0 가 관리자 그룹이라는 점 (R1)
- 실측: kjan0 ∈ Administrators, `EnableLUA=1`, `ConsentPromptBehaviorAdmin=5`, `PromptOnSecureDesktop=1`.
- 평소 kjan0 프로세스는 필터된 토큰이라 Administrators ACE 를 못 쓴다. 그러나 **Microsoft 는 UAC 를 보안 경계로 보지 않는다.** 같은 데스크톱의 관리자 계정에서 동작하는 코드가 사용자 클릭 없이 상승하는 경로(자동 상승 바이너리 악용 등)는 존재할 수 있다.
- 따라서 이 설계의 보장은 **"kjan0 계정의 코드가 권한 상승을 시도하지 않는 한"** 이다. 시도 자체를 막는 것은 MAIA 게이트(위험 명령 분류)와 대표님 감독뿐이다.
- 근본 해결은 kjan0 를 일반 사용자로 내리고 관리 작업은 별도 관리자 계정으로 하는 것이다. 대표님 작업 환경 변경이라 **대표님 결정 사항**으로 둔다(§7 D1).

## 4. 관리기와 git — 위임 폴더에서 git 을 실행하지 않는다

v0.1 의 "`-c safe.directory=<경로>` 로 관리기가 위임 폴더에서 git 실행"은 **기각**한다(Codex BLOCKER). safe.directory 는 그 저장소의 설정 전체를 믿는다는 뜻이다. kjan0 가 `.git/config` 에 `core.fsmonitor` 명령이나 `.gitattributes`+필터를 넣으면, 관리기의 `git status` 가 그 명령을 **maia-issuer 권한으로 실행**한다. 하위 키와 원장이 넘어간다.

새 방식:

1. **관리기 전용 미러** `ProgramData\maia\issuer\mirror.git`(bare, maia-issuer 소유). 관리기는 **이 저장소에서만** git 을 실행한다. 설정은 관리기 소유라 믿을 수 있다. 호출마다 `GIT_CONFIG_NOSYSTEM=1`, `GIT_CONFIG_GLOBAL=NUL`, `-c core.hooksPath=NUL`, `-c core.fsmonitor=false`, 상속 `GIT_*` 환경 제거.
2. **기준 커밋(baseline)** = 미러의 `refs/heads/maia/doc-one`. 미러는 ① 대표님 명령(기준 갱신, 결정 D 2(a))으로 GitHub 에서 fetch 하거나 ② 검증된 번들(아래 3)로만 전진한다.
3. **커밋 인계 = git 번들 파일.** 커밋기(kjan0)는 위임 폴더에서 결정적 커밋을 만든 뒤(현행 `doccommit`), 그 커밋에 전용 ref `refs/maia/claim/<hid>` 를 걸고 `bundle create <claims>\<hid>.bundle <영수증 baseline>..refs/maia/claim/<hid>` 를 청구와 함께 쓴다(v0.2 L2: 원시 커밋 ID 는 번들 끝점이 될 수 없다).
   - 관리기는 번들을 **데이터로** 받는다: 파일 이름 = `<hid>.bundle`, `hid` 는 현행 청구 ID 규칙(`committer.hidFor` = `RC-<작업 ID>`, `inbox.cjs` ID 정규식)을 그대로 쓴다(v0.3 L2). 정규 파일·재분석 지점 아님·크기 상한. 번들은 **관리기 상태 폴더로 복사한 사본**에서만 다루고, fetch 이후의 모든 구조 검증은 미러에 들어온 커밋으로만 한다(원본 번들 재읽기 없음 — 바꿔치기 경합 차단). `bundle verify` → `bundle list-heads` 의 OID = 청구의 commit → 격리 ref `refs/maia/quarantine/<hid>` 로 fetch. 번들 처리에는 위임 폴더의 설정이 개입하지 않는다.
   - 검증 기준은 **현재 미러 baseline 이 아니라 영수증의 `baseline_head`** 다: 부모 = 영수증 baseline, 추가 파일 1개, 내용 해시 = 영수증.
   - 전진은 CAS: `update-ref refs/heads/maia/doc-one <commit> <영수증 baseline>`. 이미 `<commit>` 이면 "적용됨"(재시작 복구), 그 밖의 값이면 보류+알림.
   - 순서(관리기 잠금 안, 한 주기): 번들 검증 → 격리 ref → 미러 CAS 전진 → 원장 `receiveHandoff` → `claims-ack` 게시 → 다음 신호. 각 단계는 앞 단계 결과를 다시 확인해 멱등이다(중간에 죽으면 다음 주기가 이어감). 대표님 기준 갱신 명령도 같은 관리기 잠금을 잡는다.
4. **발사 전 위임 폴더 상태**: 관리기는 git 을 실행하지 않고 `.git\HEAD`·`.git\refs\heads\maia\doc-one`·`.git\packed-refs` 를 **일반 파일로 읽어** HEAD 가 `maia/doc-one` 을 가리키고 그 값이 미러 baseline 과 같은지만 본다. 재분석 지점이면 거부.
5. **"작업 트리 깨끗함" 판정은 관리기에서 뺀다.** git 없이 정확히 판정하려면 색인·무시 규칙을 다시 구현해야 한다. 대신:
   - 관리기는 대화 기록의 도구 호출(판정표 9행이 이미 Write 1회·읽기 도구만 허용)과 산출 파일 바이트로 판정한다(현행 `fileCheck`).
   - 커밋은 작업 트리와 무관하게 baseline + 산출 파일 1개로 결정적으로 만들어지므로(`doccommit` 임시 색인), 작업 트리의 다른 변경은 커밋에 들어가지 않는다.
   - 커밋 결과는 작업 트리와 무관하므로 커밋기는 작업 트리가 더러워도 **커밋한다**(경고만 기록). v0.2 의 "더러우면 보류"는 완료됐는데 커밋 못 하는 영구 정체를 만들어 뺀다(v0.2 L2).
   - 입력 쪽 방어 겹: 위임 세션을 띄우기 직전 kjan0 쪽 기동기가 작업 트리를 baseline 으로 강제 복원하고 추적 안 된 파일을 지운다(무시 파일 제외). 신뢰 근거는 아니다(같은 계정).
   - **약해지는 점**: ① 위임 세션이 판정표를 우회해 작업 트리를 바꾼 경우 관리기가 `repo-changed-outside-output` 으로 잡던 겹이 사라진다. ② 세션이 기준과 다른 입력을 읽고 문서를 써도 `done` 이 될 수 있다 — 산출은 "그 시점 작업 트리를 읽은 현황 문서"이고, 커밋 내용(문서 1개)의 무결성은 그대로다. 사양 §2.5A-E 의 더 강한 계약에서 이 부분을 Windows 배치에 한해 낮춘다. 잔여 위험 R4.
6. 줄바꿈: 위임 폴더는 clone 시 `core.autocrlf=false` 로 고정한다. 이것만으로 LF 가 보장되지는 않는다(커밋된 CRLF 바이트·`.gitattributes` 규칙) — M4 에서 실제 바이트를 잰다. 미러는 bare 라 작업 트리가 없다. `doccommit` 은 이미 `--no-filters` 라 산출 파일 바이트가 그대로 blob 이 된다.
7. **관리기 프로세스 안의 git 실행 감시.** 관리기는 시작할 때 `child_process` 의 `spawn`/`spawnSync`/`execFile`/`execFileSync` 를 감싸, 실행 파일이 git 인 호출은 `-C <미러 실제 경로>` 일 때만 허용하고 나머지는 예외를 던진다. 위임 폴더를 가리키는 git 호출은 원천 차단된다.
   - 관리기에서 닿는 git 호출(정적 목록, 2026-12-19): `manager.cjs` `gitHead`, `progress.cjs` `repoProbe`(→`doccommit.git`), `doccommit.cjs` `verifyDocCommit`(nextcycle 경유), `handoff-bus.cjs` `cat-file`(nextcycle 경유), `doc-one.cjs` `repoState`, `pathguard.cjs` `ls-files`, `live-runner`·`autopilot`(구 경로).
   - 관리기 주기에서 실제로 부르는 것은 모두 미러로 옮긴다(`verifyDocCommit`·`cat-file` 은 번들을 가져온 뒤 미러에서). 나머지는 감시기가 막는다. 시험(M5)은 다음 순환(nextcycle)까지 포함한 한 주기를 감시기 아래에서 돌린다.

## 5. 코드 변경 목록

1. `route-profile.cjs`: `MC_WIN` 줄. `doc-one.cjs` 경로별 주제표에 `MC_WIN`.
2. 새 `mirror.cjs`: 미러 git 실행기(고정 환경·고정 `-c`), 번들 검증·전진, 기준 갱신 명령.
3. `progress.cjs`: `repoProbe`/`baselineOf` 를 "위임 폴더 ref 파일 읽기 + 미러 baseline"으로 교체. `judge` 의 저장소 상태 단계는 HEAD 불변 확인만 남기고 `status` 비교 제거(§4-5).
4. `manager.cjs`: `gitHead`(L296) 제거 → 미러 사용. 하위 키 로더를 DPAPI 로(U21): `powershell.exe`(절대 경로) `ProtectedData.Unprotect` 호출, 결과는 메모리에만.
5. `inbox.cjs`: 수신 쪽 쓰기를 `claims-ack`·관리기 `state` 로 분리, 송신 쪽이 `claims-ack` 를 읽음.
6. `committer.cjs`: Windows node + Windows git(kjan0). 전용 ref + 번들 작성. 작업 트리가 더러워도 커밋(경고만).
7. 하위 키 DPAPI 해제: `powershell.exe` 가 **파일을 직접 읽어** 평문을 stdout 파이프로만 넘긴다(명령줄 인자에 암호문·평문 없음).
8. **kjan0 영역 읽기 공통 규칙**(v0.3 L2): 대화 기록·위임 폴더 ref 파일·교환 폴더 kjan0 쪽 파일은 `route-profile` 의 `openNoFollow`(연 앞뒤 재분석 지점·동일 파일·실제 경로 확인)로만 연다. 읽은 **내용을 로그·ack·거부 사유·알림에 절대 싣지 않는다**(사유 코드와 해시만). 심링크로 관리기 비밀 파일을 가리키게 해 내용을 반사시키는 공격을 막는다.
   대화 기록 읽기: Windows 경로. `EBUSY`/`EPERM`/`EACCES` = "모름"(보류)으로 처리(Gemini IMPORTANT). 현행 엄격 읽기와 같은 "모름 ≠ 없음" 원칙.
9. 설치 스크립트(`install\a4-win-setup.ps1`, 관리자): §3 폴더·소유자·ACL, 기존 폴더·재분석 지점이면 중단, 끝에 폴더마다 **소유자 SID·상속 보호 여부·ACE 전체**(`Get-Acl`)를 덤프해 기대값과 대조. 코드 배포(`app\`)는 같은 스크립트의 별도 명령: 고정 커밋 해시를 인자로, `manager.cjs` 의 **require 폐포 전체**(현재 34개, `scripts/mc-channel-proof/adapter.cjs` 포함)를 복사하고 파일 해시 목록을 출력한다. 관리기는 시작 시 `require.cache` 의 모든 경로가 `app\` 아래인지 확인해 아니면 멈춘다.
10. 훅(판정표): Windows Claude Code 훅으로 등록(U3: Git Bash, 슬래시 경로).

## 6. 실측 순서

| # | 내용 | 누가 | 기대 |
|---|---|---|---|
| M1 | 설치 스크립트 실행(폴더·소유자·ACL) | 대표(관리자 PowerShell) | `icacls` 덤프가 §3.2 와 일치, 기존 폴더면 중단 |
| M2 | 위임 폴더 clone(`-c core.autocrlf=false`) + 브랜치 + 대화 기록 폴더 생성·`maia-issuer` RX 부여 | 저(kjan0, 비관리자) | 깨끗한 작업 트리, ACL 확인 |
| M3 | U9·U10 재실측(`runas`): 관리기 = 위임 폴더·대화 기록·교환 읽기 O, 관리기 영역 쓰기 O, **관리기가 새로 만든 파일의 소유자 = maia-issuer** / kjan0 = 관리기 영역 쓰기·삭제·`Set-Acl`·소유권 변경·폴더 이름 바꾸기·`app` 수정을 **실제로 시도해 모두 거부**, 트래버스 O. 반사 시험: kjan0 가 `.git\HEAD`·대화 기록·번들 자리에 관리기 비밀 파일을 가리키는 심링크를 두면 관리기가 거부하고 어떤 출력에도 그 내용이 없음 | 대표(`runas`) + 저(kjan0 쪽) | 모두 기대대로 |
| M4 | Windows node 로 `chain`·`progress`·`doccommit`·`inbox`·`mirror` 시험. clone 직후 실제 바이트의 CRLF, `.gitattributes` 영향, 커밋 후 `git status` 실측 | 저 | 통과 |
| M5 | 악성 저장소 설정 시험: 위임 폴더에 `core.fsmonitor`·필터·`core.sshCommand` 를 넣고, 다음 순환까지 포함한 관리기 한 주기를 git 감시기 아래에서 실행 | 저(시험 저장소) | 실행 흔적 0, 위임 폴더 git 호출 0 |
| M6 | 위임 세션 1회 수동 기동(시험 위임서): 대화 기록 경로·이름, **새 파일 ACL 상속으로 관리기 읽기 가능**, 세션 쓰는 중 동시 읽기(EBUSY 여부), 재개(resume) 시 같은 파일인지 | 대표 + 저 | 3절 경로, 관리기 읽기 가능 |
| M7 | 관리기 코드 배포 + 예약 작업 등록(`maia-issuer`, 절대 경로 node) + 재부팅 후 자동 기동(U7 나머지) | 대표 | 재부팅 후 주기 실행 로그 |
| M8 | 실제 두 계정으로 2순환 종단(P1 전 단계) + 관리기 강제 종료 주입(번들 검증 뒤·CAS 뒤·원장 기록 뒤 각각) | 대표 + 저 | 원장 2건 done, 미러 2커밋 전진, 중복 0 |

## 7. 대표님 결정 사항

- **D1 kjan0 관리자 권한**: (a) 현 상태 유지 + R1 을 잔여 위험으로 기록(시범 운영, 문서 작업 위임만), (b) kjan0 를 일반 사용자로 내리고 별도 관리자 계정 사용. 권고: 시범 단계는 (a), 코드 작업 위임으로 넓히기 전에 (b) 재검토.
  - **확정(2026-12-19 대표님): (a).** 코드 작업 위임으로 넓히기 전에 (b) 재검토.

## 8. 잔여 위험

- **R1** kjan0 가 Administrators — §3.3.
- **R2** 대화 기록·위임 폴더 위조(같은 계정). 사양 §2.5A 의 기존 수용 범위. 게이트 A2 규칙(전사 `.jsonl` 쓰기 T3)이 Windows 세션에도 걸린다.
- **R3** 위임 세션이 Windows 라 MC 의 WSL 전용 도구는 못 쓴다. doc-one 은 문서만 쓰므로 영향 없음.
- **R4** 관리기의 작업 트리 깨끗함 판정 제거(§4-5).
- **R5** 미러 기준 갱신은 GitHub 를 신뢰한다(대표님이 push 한 `main`). push 권한은 대표님만(T3).

## 9. 구현 기록 (2026-12-19, 코드 L2 r1 반영)

구현 파일: `scripts/maia-handoff/{mirror,gitguard,saferead,manager-main}.cjs`(새), `progress.cjs`(refProbe·mirrorProbe), `manager.cjs`(Windows 배치·DPAPI 하위 키·청구 알림), `inbox.cjs`(분리 ack·accept 훅·안전 읽기), `committer.cjs`(번들·더러운 트리 허용), `doccommit.cjs`(fsmonitor 끔), `handoff-bus.cjs`(GIT_* 제거), `install/{a4-win-setup.ps1,a4-app-manifest.cjs,app-manifest.json}`. 시험 `winchain.test.cjs`.

코드 L2 r1(Codex CHANGES — BLOCKER 2·IMPORTANT 5, Gemini CHANGES — BLOCKER 2·IMPORTANT 2·MINOR 1)으로 설계에서 바뀐 점:

- **git 감시가 환경까지 본다.** `-C` 만 보면 상속된 `GIT_DIR` 가 다른 저장소를 가리켜도 통과했다(Codex 실제 재현). 이제 git 호출의 실효 환경에 허용 목록 밖 `GIT_*` 가 있으면 거부한다. 허용 = 설정 차단 고정값 3개(`GIT_CONFIG_NOSYSTEM=1`·`GIT_CONFIG_GLOBAL=<null>`·`GIT_TERMINAL_PROMPT=0`)와 작성자 신원 6개. 셸 실행(`exec`·`shell:true`)은 내용과 무관하게 전부 거부한다(cmd 이스케이프로 문자열 검사 우회 — Gemini). 진입점은 시작 때 상속 `GIT_*` 를 지우고, `handoff-bus` 커밋 확인도 `GIT_*` 를 버린다.
- **배포 원천 = 대표님이 push 한 GitHub 커밋.** 처음 안은 AI 계정이 고칠 수 있는 로컬 클론과 그 클론에서 만든 목록을 믿었다(Codex BLOCKER). 이제 `deploy -Commit <40자>` 가 `raw.githubusercontent.com/<repo>/<커밋>/` 에서 배포 목록(`install/app-manifest.json`, 저장소에 커밋됨)과 각 파일을 직접 받아 해시를 대조한다. 목록이 코드와 같은지는 시험이 지킨다. 이전 판은 지우지 않고 `app.old-<시각>` 으로 남긴다(스크립트는 아무것도 지우지 않는다).
- **번들 수입은 시도 단위.** 한 시도는 관리기 사본만 검증·수입하고, 실패하면 사본·격리 ref 를 버린다 → 다음 주기에 새 바이트로 다시. "처음 본 바이트 영구 고정"은 안전에 필요 없었고, 잘못된 첫 번들이 사람 손을 요구했다(Gemini). 미러 끝과 같은 커밋을 청구해도 영수증과 대조한다(Codex 재현: 검증 없이 접수되던 지름길).
- **AI 영역 파일 읽기 통일.** 요청·청구(접수·다음 신호 재읽기)는 `saferead.readBounded`(무추종 열기, 연 fd 로 크기 상한 먼저, 사유 코드만)로 읽는다. 옛 WSL 모드의 청구 읽기는 기존 동작 유지.
- **청구 보류 알림.** 접수 보류·충돌·거부·과대·읽기 불가는 텔레그램 알림(인계 ID·사유 코드만, 6시간 억제). `.conflict` 표지는 송신(AI) 쪽 신호라 AI 가 순환을 멈출 수 있지만, AI 는 원래 보내지 않는 것으로도 멈출 수 있으므로 무결성 문제가 아니라 알림 대상으로 둔다.
- **`verify` 강화.** 위험 권한에 하위 삭제(DELETE_CHILD) 추가, AI 쓰기 폴더는 폴더 자체 ACE 와 파일 상속 ACE 를 나눠 판정, 설치 직후 SDDL(`C:\ProgramData\maia\acl-baseline.json`)과 대조, 관리기 폴더 아래 재분석 지점·AI 소유 항목 탐지.
- **경로 이름.** 진입점이 모듈 적재 전에 `MC_QUEUE_ROUTE=<설정 route>` 를 둔다(없으면 Windows 에서 `MC_DESKTOP` 로 실패 — Codex 재현).

남은 실측(Windows 에서만 가능): ACL 실제 거동·DPAPI 왕복·`deploy` 내려받기·관리기 예약 작업(M1·M3·M7).

코드 L2 r2(Codex CHANGES — IMPORTANT 4·MINOR 1, BLOCKER 없음 / Gemini PASS)·r3(Codex CHANGES — IMPORTANT 2 / Gemini CHANGES — 감시 계약 1건) 반영:

- **git 감시 전역 옵션 = 허용 목록.** r2 에서 두 번째 `-C`·`--git-dir` 가 첫 `-C` 검사를 덮어쓰는 것이 재현됐고, r3 에서 붙여 쓴 `-C/x`·`-ckey=v`·임의 `-c` 값(`core.worktree` 등)이 지적됐다. 이제 하위 명령 앞 구간에는 `-c <허용 설정>` 쌍(관리기가 실제로 쓰는 7개, 정확한 값)만 허용하고 그 밖의 전역 옵션은 모두 거부한다. 하위 명령 뒤(`rev-parse --git-dir` 등)는 보지 않는다.
- **산출 파일 읽기는 끝까지 상한.** `pathguard.checkOutputFile`·`progress.fileCheck`·완료 직전 재확인 모두 `readBounded`(fstat 상한 먼저, 원본 바이트 반환). 재확인은 Windows 무추종 열기도 쓴다.
- **`verify` 가 관리기 폴더 아래 모든 항목의 권한을 본다**(app 의 코드 파일 포함 — AI 쓰기 권한·예상 밖 계정·AI 소유·재분석 지점). 열거·권한 읽기 실패도 어긋남으로 센다.
- **`claims\done`·`claims\stale` 를 설치 때 미리 만든다.** AI 는 하위 폴더를 만들 수 없으므로 송신 쪽 정리가 조용히 실패했다(r2).
- **배포 목록을 관리자 준비 폴더 안에 받는다.** kjan0 가 쓸 수 있는 `TEMP` 에서 목록을 바꿔치기해 빈 배포를 만들 수 있었다(r3). 필수 파일·진입점·중복 경로를 확인한 뒤에만 교체한다.
- **알림 상태 보강**(not-file·inbox-unreadable·reject-record-failed). 수신 폴더가 아직 없으면 청구 없음으로 본다.

L2 는 3라운드 상한으로 종료. 마지막 라운드 지적은 모두 반영했고 재검토는 하지 않았다(미검증 범위: 위 r3 수정분). Windows 실제 거동(ACL·DPAPI·내려받기·예약 작업)은 M1~M8 실측으로 확인한다.
