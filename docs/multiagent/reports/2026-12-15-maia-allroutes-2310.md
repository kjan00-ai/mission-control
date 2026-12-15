# MAIA-ALLROUTES-2310 — 경로 일반화 + BC·SF 경로 추가 (격리 후보)

- 기준: `f758ee7` 위 격리 worktree `~/maia-allroutes-2310/wt` (브랜치 `cand/maia-allroutes-2310`).
- 변경 0: 운영 채널·설정·원장·큐·키·세션·다른 프로젝트 파일, push.
- 실제 BC·SF 저장소 접근: 경로 문자열 사용과 읽기 전용 `git rev-parse` 만.

## 변경
| 파일 | 내용 |
|---|---|
| `route-profile.cjs` | `BC_DESKTOP`(`D:\Projects\Ai-Insight\best-consulting-hp`)·`SF_DESKTOP`(`D:\Projects\Ai-Insight\StarFollow`) 추가 (win32, 같은 호스트) |
| `channel-delivery.cjs` | 고정 읽기 사양 `bc-docs-read-v1`(README.md, docs\00_Instructions\00_Project_Instructions.md)·`sf-docs-read-v1`(README.md, CLAUDE.md) + 고정 해시 + L2 정책 offline |
| `batch-issue.cjs` | 경로 → 읽기 kind 고정표. 경로는 활성 경로에서 받음(표에 없으면 발급 거부) |
| `local-auto.cjs` | 막힌 계획 해제 시 살아 있는 세션 확인을 활성 경로 이름으로 |
| `doc-one.cjs` | 아래 4가지 |
| 시험 | `allroutes.test.cjs` 신규, `route-profile.test`(BC 를 미등록 예시로 쓰던 줄 수정), `route-win.test`(BC·SF kind 추가) |

`doc-one.cjs` 의 변경:
- 경로별 사양표(주제·산출 폴더). MC 이외는 `docs/maia/doc-one/<P>-DOC-…md`.
- ID 이름공간을 프로젝트별로 분리(`BC-DOC-…`).
- 경로 규칙을 활성 플랫폼에 맞춤(win32 = 대소문자 무시, UNC·ADS·와일드카드·`..` 거부).
- win32 훅 명령: 절대 node + 큰따옴표, `"`·`%` 포함 값은 거부, 탐침은 cmd 셸로 실행.

**MC 값은 바이트 동일**: SPEC_SHA `ef2340f6…` 와 전달 문구 해시가 이전 후보와 같다.

## 검증
- **posix(WSL, MC 경로)**: 기존 시험 모두 통과(doc-one 13, local-auto 24, local-batch 10, batch-issue 3, channel-delivery 37, route-profile 5, route-win 9, visible-handoff 12, lifecycle-retarget 6). `allroutes` 는 6 통과, Windows 전용 1건 건너뜀.
- **실제 Windows node.exe**(실제 pid·이름 있는 파이프·NTFS 임시 폴더):
  - `route-win` BC 12/12·SF 12/12: 사슬 정상, 경로 경계, 대표님 우선, L2 보류, 중복 0, 세션 증거, 파이프 소멸, 정션 거부, 연결 범위.
  - 회귀: AIV 12/12·MD 12/12.
  - `allroutes` BC 7/7·SF 7/7: 등록된 doc-one 훅 명령을 실제 cmd 로 실행했을 때 Bash 는 2(거부), 저장소 Read 는 0(허용)을 냄. 미등록이면 보류.
- **posix 에서 BC·SF 경로로 서버 모듈을 적재하면** `route-platform-mismatch` 로 실패한다(발송 0).
- **표적 변이 11건 중 8건 검출**: BC 경로 삭제, SF 고정 해시 변조, BC kind 표 삭제, Write 동일 경로 대조 제거, 따옴표 거부 제거, ADS 거부 제거, 금지 문자 거부 제거, 세션 확인 경로 이름.
  - 생존 3건은 중복 방어선이라 결과가 같다(등가 변이).
  - `..` 거부와 드라이브 경로 요구: 정규화 뒤 "저장소 안" 검사가 같은 입력을 이미 거부한다.
  - project 대조: spec_sha·kind·route 대조가 같은 승인을 이미 거부한다.

## 이번에 일반화하지 않은 것 (의도)
- **`wake-auto.cjs`**: GitHub 깨우기 경로이고 MC 작업 폴더가 고정돼 있다. 워렌 기동 방식이 결정되기 전이라 손대지 않았다.
- **`live-runner.cjs`**: headless 실행 카탈로그(`PROJECT='MC'`). 가시 세션 경로와 별개다.
- **`next-link.cjs`**: 시험 영역 전용(MC·AIV).
- **환경변수 이름 `MC_QUEUE_*`**: 운영 설치본과의 호환을 위해 유지했다. 이름만 MC 이고 값은 경로별이다.

## 남은 조건 (운영 전)
1. 경로별 설치가 필요하다(BC·SF 각각, 대표님): Windows 쪽 기준·승인·신뢰키 폴더, 채널 서버 등록, 세션명 `BC_DESKTOP`/`SF_DESKTOP` 와 /rc, 재시작.
2. 승인 키 경로 결정과 워렌 기동 경로가 정해지지 않았다(공통 blocker, 변동 없음).
3. **doc-one 훅이 미등록**이라 운영에서는 쓰기 1건 발송이 항상 보류된다(의도).
   - cmd 실행은 실측했다.
   - Windows 에서 Claude Code 가 훅을 cmd 로 부르는지 Git Bash 로 부르는지는 아직 미실측이다. 셸이 다르면 큰따옴표 형식이 맞는지 등록 전에 1회 실측해야 한다.
4. BC·SF 읽기 문서 선정은 이번 후보의 기본값(작은 추적 문서 2개)이다. 대표님 지정 목록으로 바꾸면 해시가 갱신되고 새 승인이 필요하다.
5. **시험 잔여물**: Windows 임시 폴더 `C:\Users\kjan0\AppData\Local\Temp\maia-allroutes-2310`(84항목, 약 1.9MB). 이번 시험 전용이고, 삭제는 대표님이 한다.
