# MAIA A4+B4 — 대표 승인 묶음 1 (로컬 1~8단계 종료 시점)

- 날짜: 2026-12-17 · 브랜치: `cand/maia-allroutes-2310`(로컬, push 안 함) · 사양: `docs/multiagent/specs/2026-12-15-maia-a4-delegation-b4-wake-spec.md` v0.7 §4.2
- 로컬로 할 수 있는 단계(1~7)는 끝났다. 아래는 **대표님 손이 필요한 것**만 모은 목록이다. 하나씩 따로 승인할 수 있고, 순서는 의존성 순이다.
- 모든 항목은 되돌릴 수 있다(각 항목의 "되돌리기").

## A. 바로 할 수 있는 것 (외부 영향 없음)

### A1. U3 — Windows 훅 실행 셸 실측 (8단계)
- ✅ **완료 2026-12-17**: PASS — 종료 2=차단, 실행 환경 Git Bash, 결과는 사양 §4.2 8단계에 기록. 시험 훅 해제·BC 설정 원복 완료.
- 무엇: 무해 기록 훅을 Windows 프로젝트 하나(예: BC)의 **프로젝트 설정**에 잠시 등록 → 도구 몇 번 → 기록 확인 → 등록 해제.
- 훅 파일: `scripts/maia-handoff/probe/u3-hook-shell-probe.cjs` (셸·인자 개수·입력 키 이름만 기록, 값은 기록 안 함. 기본 허용, 입력에 `MAIA_U3_BLOCK_PROBE` 가 있을 때만 종료 2).
- 등록(대표님): 해당 프로젝트 `.claude/settings.local.json` 의 `hooks.PreToolUse` 에
  `{ "matcher": "Read|Glob", "hooks": [{ "type": "command", "command": "node <절대경로>\\u3-hook-shell-probe.cjs" }] }`
- 확인: 그 세션에서 ① 아무 파일 Read 1회 ② Glob 패턴 `MAIA_U3_BLOCK_PROBE` 1회(차단돼야 함) → `%USERPROFILE%\.maia\u3-probe\` 기록 2건을 제가 읽어 판정합니다.
- 되돌리기: 설정에서 그 항목 삭제.

### A2. 게이트 규칙 4종 적용 (채널 상태·체크포인트·교환 폴더·전사 쓰기 차단)
- ✅ **완료 2026-12-17 22:37 KST**(대표 실행): 4건 추가, 백업 `decision-policy.json.bak-a4-2026-12-17T13-37-56-746Z`, Windows 동기(md5 일치), 봉인 변동 1건. 분류기 실측: 교환 폴더(WSL·Windows 경로)·채널 상태·체크포인트·전사 Write/Edit = T3 deny, Bash 리다이렉트 = DENY, 대조군 doc-one 산출 .md = T0·src = T1 허용.
- 명령: `! node /home/bestconsulting/maia-allroutes-2310/wt/scripts/maia-handoff/gate/apply-a4-gate-rules.cjs --apply` → `! node ~/.ai-bootstrap/maia-deploy.js` → `! node ~/.ai-bootstrap/gate-ssot-ledger.js --seal --reason "A4 채널·교환 폴더 쓰기 차단 4종"`
- 사전 확인: `--check` 로 추가될 4건만 보임(두 번째 적용 = 0건, 다른 키 불변 — 정책 사본으로 실측함).
- 되돌리기: 적용 시 만든 백업 `decision-policy.json.bak-a4-<시각>` 로 복원 후 deploy·seal.

### A3. 정리
- Windows TEMP 폴더 삭제(제가 만든 시험 폴더, 자동 모드에서 삭제 불가): `maia-pg3`, `maia-a4-deleg`, `maia-allroutes-2310`, `maia-a4-u8`.

## B. 계정·키 (9~10단계의 전제)
| 항목 | 대표님이 하실 일 | 확인 기준 | 되돌리기 |
|---|---|---|---|
| U7 `maia-issuer` 계정 | Windows 로컬 계정 생성(로그온 없이 작업 스케줄러 기동) | AI 계정이 키 파일을 읽어도 복호화 실패, 재부팅 후 자동 기동 | 계정·작업 삭제 |
| U9 승인 경로 ACL | (U7 뒤) 제가 드리는 icacls 명령 실행 | 관리기 쓰기 가능, AI 계정 쓰기 거부·읽기 허용 | ACL 백업 복원 |
| U10 전사 읽기 | (U7 뒤) 관리기 계정에 전사 폴더 읽기 권한 | 읽기 가능·쓰기 불가 | 권한 제거 |
| U18 루트 키 | ✅ **2026-12-18 완료** — 2안 Android(Termux+Keystore) 선택, 실측 5항목 PASS(`2026-12-18-maia-a4-root-key-android-setup.md` U18 절). 루트 지문 `f238d77ac9b051b50b86e27b87c15beb925447641a5536539f7a3c7d4159fef9` | 잠금 해제 30초 경과 시 서명 거부 확인 | 철회·재등록 |

## C. 외부 발신·권한 (P0~P1)
| 항목 | 내용 | 비고 |
|---|---|---|
| U13 전용 토큰 | `maia-wake` 저장소 한정 fine-grained 토큰을 관리기 계정에만 | AI 계정 `gh` 쓰기는 게이트 DENY |
| U14·U15·U16a | 워렌 작업의 PR 댓글 트리거 지원·실행 기록 표시·비공개 PR 권한을 대표님 화면에서 확인 | P0 |
| §3.5-1 신호 게시 활성화 | PR #1 고정·형식 고정·시간당 ≤6·유효 14일 | 실행 시 강제는 코드에 있음 |
| §3.5-4 후보 목록 게시 | 승인 기록 `maia.send-approval.v1`(범위 MAIA-CAND, 유효 ≤14일) — 없으면 게시기는 0건 | P2부터 |
| U2·U4 채널 사본 교체·실제 훅 강제 | 설치·재시작(대표) → 같은 세션에서 허용·차단 실측 | U7·U18 뒤 |
| U11·U19 BC/SF 실제 세션 | 완료 1건씩 감지·세션 식별 | 세션 사용 |

## D. 결정 (2026-12-17 대표 확정)
- ✅ D1 = (a) 날짜-순번 대상 ID — 구현 `subjects.cjs`·원장 `kind-active`, 시험·변이 14/14·코드 L2 Codex r2 PASS·Gemini PASS.
- ✅ D2 = 회수 흔적 멈춤(`recover-stuck`) 정책 확정.

### 결정 당시 원문
1. **연속 순환의 대상 공급원(사양 미정)**: 완료(`done`)된 대상은 영구 점유인데 doc-one 은 프로젝트마다 대상이 1개로 고정 → 같은 프로젝트의 두 번째 순환에 후보가 없다. 선택지: (a) 대상 ID 에 날짜·순번을 붙여 매번 새 대상(같은 문서를 주기적으로 갱신) (b) 종류별 대상 목록을 대표님이 등록 (c) `done` 점유에 유효 기간을 둠. 제 권고 = (a) — 지금 구조를 바꾸지 않고 "주기 갱신 문서"라는 doc-one 성격과 맞는다.
2. **원장 잠금 회수 정책 변경 확인**: 회수 도중 죽은 프로세스의 흔적은 이제 자동으로 지우지 않고 멈춘다(`recover-stuck`). 발생 시 원장 기록이 `recover-stuck` 으로 거부된다(**텔레그램 알림 연결은 아직 없음** — 관리기 상주(9단계) 때 붙인다) → 대표님 명령 `clearStuckRecover` 로 해제. 이전 L2 의 '자동 정리'를 뒤집은 것이라 확인을 받습니다.
