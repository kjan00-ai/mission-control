# MAIA A4 — 완료 판정기와 doc-one 연쇄 결합 설계안 (v0.2, 설계 L2 r1 반영 · 구현 전)

- 날짜: 2026-12-17 · 근거: 9단계 관리기 코드 L2 r1(Codex BLOCKER "완료 기록 경로 없음") + 설계 L2 r1(Codex BLOCKER 4·IMPORTANT 5, Gemini BLOCKER 2·IMPORTANT 3 — 위키 `reviews/maia-a4-manager-design-l2-20261217`)
- 상위 사양: `docs/multiagent/specs/2026-12-15-maia-a4-delegation-b4-wake-spec.md` §2.5A-E, §2.11, §3.1

## 1. 문제 (실측, L2 확인)

**P1. 완료 판정기가 없다.** 사양 §2.5A-E는 `delivered → started → done|failed`를 관리기가 직접 읽은 증거로 기록하라고 하는데, 관리기에 이 단계가 없다. 그래서 첫 발사 뒤 원장이 `fired`에 머물고 순환이 멈춘다. 합성 시험은 `L.done()`을 직접 불러 이 공백을 가렸다.

**P2. doc-one 다음에 doc-one을 잇는 연쇄가 성립하지 않는다.**
- doc-one 응답의 마지막 줄은 `MAIA-DONE <id> <nonce> PASS`이고, `MAIA-DOC-END`는 **산출 파일**의 마지막 줄이다(v0.1 오기 정정 — L2 r1 Codex).
- 산출 문서는 커밋하지 않은 상태로 남는다.
- 다음 승인의 선행 결합(`local-auto.predecessorEnd`)은 assistant 줄 `MAIA-TASK-END <선행ID> <커밋>`과 저장소의 그 커밋을 요구한다.
- 위임 세션은 커밋할 수 없고, 스크립트는 assistant 줄을 쓸 수 없다. 따라서 doc-one 작업은 다음 작업의 선행이 될 수 없다.

**P3. 대표님 작업 폴더와 섞인다.**
- 위임 작업이 대표님이 개발 중인 작업 폴더에서 돌면 두 가지가 문제다.
  - 경계 판정(`git status --porcelain` 문자열 비교)이 대표님 변경과 얽힌다. 새 파일·새 변경은 위임 FAIL을 만든다. 이미 수정 중이던 파일을 다시 고치면 문자열이 같아 탐지되지도 않는다(L2 r1 Codex — v0.1 "한 파일만 고쳐도 FAIL"은 과장).
  - 산출 커밋이 대표님 브랜치에 섞인다.

## 2. 설계

### 2.1 위임 전용 작업 폴더 (P3) — 대표 결정 필요
- 프로젝트마다 위임 전용 git worktree를 하나 둔다. 예: MC = `~/mission-control-maia`, 브랜치 `maia/doc-one`.
- **발사 조건**: 그 폴더가 clean(`git status --porcelain` 비어 있음)이고 HEAD = 브랜치 끝이어야 한다.
- **완료 조건**: HEAD가 변하지 않았고, 상태가 정확히 `?? <output_rel>` 한 줄이어야 한다. 기존 변경을 허용하지 않으므로 porcelain 탐지 공백도 없다.
- **연결할 곳**(위임서 `repo`만 바꿔서는 적용되지 않는다 — L2 r1 Codex): 경로 프로필에 위임 전용 경로 항목을 추가하고, 위임 세션·채널 설정·훅 경로·관리기 `repo`를 그 경로로 맞춘다.
  - 대표님 세션의 기존 경로는 바꾸지 않는다. 경로를 전역 치환하지 않는다.
  - 모든 git 호출은 `-C <위임 폴더 realpath>`로 고정한다. 실행 시 realpath·브랜치를 다시 확인하고, 다르면 정지한다.
- 대표님 작업 폴더·브랜치는 위임 작업의 영향을 받지 않는다. 산출 문서를 가져가는 것(cherry-pick/merge)과 push는 대표님이 한다.

### 2.2 관리기 완료 판정기 `progress.cjs` (P1)

**기준 상태**
- 관리기는 허가 게시 **전에** 기준 상태 `{task_id, approval_sha, baseline_head, clean:true}`를 자기 폴더에 내구 기록한다.
- 기록하지 못하면 허가를 내지 않는다.

**증거 (관리기가 직접 읽은 것만)**
- 대상 세션 전사 — 읽기를 주입한다.
- 위임 폴더의 HEAD·상태·산출 파일
- 자기가 발급한 승인 파일(다이제스트 = 원장 `approval_sha`)

**전이 (원장 전이표 준수, 재진입 규칙 포함)**
- `fired → delivered`: 전사에 핸드오프 표지가 있다. T_recv > `not_after` + 60s이면 `failed{late-receipt}`.
- `delivered | delivery-unconfirmed → started`: 첫 도구가 경계 안이고 T_recv + 15분 안이다.
  - `sweep`가 먼저 `delivery-unconfirmed`로 옮겼어도 증거가 맞으면 곧바로 `started`로 간다(L2 r1).
  - 창을 넘기면 `failed{start-timeout}`.
- `started → done`: 아래를 모두 만족해야 한다.
  - 전사의 응답 마지막 줄 `MAIA-DONE <id> <nonce> PASS`와 그 턴의 `stop_hook_summary`
  - 산출 파일의 마지막 줄 `MAIA-DOC-END`, `checkFile` 통과, **`pathguard.checkOutputFile` 비밀 검사** 통과(L2 r1)
  - 위임 폴더가 HEAD 불변이고 상태가 `?? output_rel` 한 줄
- **실패 사유 표준화**: 원장 사유 형식(`ID_RE`)으로 바꾼다. 경계 위반은 `boundary`, 산출 검사 실패는 `post-check`, 비밀은 `secret`으로 보내 원장 정지와 연결한다(L2 r1). 나머지는 `start-timeout`·`late-receipt` 등 고정 사유를 쓴다.

**보류 (읽기 실패·증거 불명)**
- 기록 없이 보류하되, 관리기 폴더에 `holds/<id>.json`(최초 시각·사유)을 남긴다.
- 30분이 넘으면 알림을 보낸다.
- 보류는 해제가 아니다. 세션 제한·대상 점유는 유지된다. 읽기 실패만으로 풀지 않는다(L2 r1).
- 적체 4건으로 새 발사가 멈추는 것(`release-backlog`)은 의도된 안전 정지다. 알림으로 대표님이 알게 한다. 수동 복구는 기존 `releaseSubject({force})`·`fail` 명령을 쓴다.

**U10 전 예비 모드 (L2 r1)**
- 설정 `evidenceVerified !== true`이면 판정 결과를 `shadow/<id>.json`에만 쓴다.
- 원장 `done`과 완료 영수증은 내지 않는다. 그래서 예비 판정이 실제 커밋·연쇄로 승격되지 않는다.
- U10 최종 PASS의 대상은 전사·저장소·산출 파일 읽기 셋 다다.

### 2.3 완료 영수증 (L2 r1 BLOCKER 3 — `active`는 영속 기록이 아니다)
- 관리기는 `done`과 함께 **Kp 서명 완료 영수증** `maia.completion-receipt.v1`을 만든다.
  - 필드: `task_id, approval_sha, session_id, baseline_head, output_rel, file_sha, end_uuid, completed_at(초 단위), done_seq`
  - 교환 폴더 `receipts/<id>.json`에 배타 게시한다.
- **순서**: 원장 `done` 줄(영수증 필드 포함) → 영수증 게시.
- 영수증은 세션 해제와 무관하게 남는다. 보존 기간은 7일이고, 커밋 청구가 접수되면 `done/`으로 옮긴다.
- 원장 `done` 줄에 위 필드를 함께 저장한다(지금은 `end_uuid`만 저장). 영수증을 잃어도 원장에서 다시 만들 수 있다.

### 2.4 산출 커밋 — WSL 커밋기 (P2, L2 r1 BLOCKER 2·4)
- 주체: WSL 쪽 비LLM 커밋기(`committer.cjs`, AI 계정). 관리기 계정은 WSL 저장소에 쓰지 않는다.
- 입력: **검증된 영수증만** 받는다(Kp 서명, D의 `sub_key_spki`로 검증).
- **작업별 잠금**: `committer/<id>.lock`(공용 `lockfile.cjs`)
- **영속 의도**: 커밋 전에 `intent/<id>.json`(영수증 해시·예정 부모)을 기록한다.
- **커밋**
  - 위임 폴더에서 산출 파일의 내용 해시가 영수증 `file_sha`와 같은지 확인한다.
  - 임시 인덱스로 산출 파일 하나만 담은 트리를 만든다(부모 = `baseline_head`).
  - 커밋 객체를 만든 뒤 `git update-ref refs/heads/maia/doc-one <새커밋> <baseline_head>`로 갱신한다(비교 후 교체 = 배타).
  - 작업 폴더 체크아웃을 맞춘다.
- **재시작·재실행 규칙**
  - HEAD ≠ `baseline_head`이고 HEAD가 "부모 = baseline, 변경 = A output 1개, blob = file_sha"이면 그 커밋을 재발견해 그대로 쓴다(멱등).
  - 그 밖의 HEAD이면 보류하고 보고한다. 기준 부모에서 새 커밋을 다시 만들지 않는다. 분기·이중 커밋은 0이다.
- **청구**: `inbox` 청구에 영수증 해시를 넣는다. 같은 커밋이면 재게시는 바이트 동일(멱등)이다.

### 2.5 다음 신호 전 커밋 검증 (L2 r1 BLOCKER 2)
`nextcycle`은 신호를 만들기 **전에** 관리기가 직접 아래를 확인한다. 청구 내용은 믿지 않는다.
- 청구의 영수증 해시 = 관리기 원장 `done` 줄 필드
- 커밋의 부모 = `baseline_head`
- 변경 = `A output_rel` 하나
- `git cat-file`로 읽은 blob 해시 = `file_sha`
- 커밋 시각과 무관하게 `completed_at` = 영수증 값

불일치 청구는 거부하고, 작업 표지를 차지하지 않는다. 정상 청구는 막히지 않는다. 다음 신호와 승인의 `predecessor_*`는 영수증 값을 쓴다.

### 2.6 채널 쪽 선행 결합 (doc-one v2 `predecessorBound`)
- 선행이 doc-one 작업이면 `MAIA-TASK-END` 대신 아래를 대조한다.
  - 전사의 `MAIA-DONE <선행ID> … PASS` 턴 끝 uuid·시각 = 승인의 `predecessor_end_uuid`·`predecessor_completed_at`
  - 커밋 결합 = §2.5와 같은 검사(채널도 독립 검증)
- 선행이 다른 종류이면 기존 `MAIA-TASK-END` 규칙 그대로다.

### 2.7 시험 계획
- **실제 2순환**: 합성 `L.done()` 없이 진행한다. 전사 사본 → 관리기 판정 → 영수증 → 커밋기 → 청구 → 커밋 검증 → 다음 승인 → 채널 `predecessorBound` 통과.
- **장애 주입**: 커밋 후 청구 전 종료(재발견), 영수증 게시 전 종료(원장 재구성), 같은 작업 커밋기 2개 동시 실행(잠금·update-ref 배타).
- **위조**: 같은 부모·같은 경로·다른 내용 커밋, 다른 파일이 섞인 커밋, 영수증 서명 위조.
- **격리**: 대표님 작업 폴더를 변경해도 위임 판정에 영향 0. 위임 폴더가 dirty이면 발사 0.
- **예비 모드**: U10 전에는 원장 `done`·영수증 0.
- **판정**: 늦은 수신, `delivery-unconfirmed`에서 바로 `started`, 착수 창 초과, 비밀 포함(정지), 경계 밖 변경(정지), 보류 30분 알림.

## 3. 바로 고친 것 (관리기 코드 L2 r1, 이 설계와 별개)
- 예약 위임서와 현재 위임서·키가 다르면 발급 보류(BLOCKER 2)
- 반환 수용 + 10분이 넘으면 발급 보류(§2.11-7, 누락분)
- 발사 요청 상한을 처리한 건수 기준으로 변경
- 일시적 거부는 다음 주기에 다시 처리
- 텔레그램은 HTTP 2xx일 때만 전달로 인정

## 4. 대표님 결정 — 확정(2026-12-18, 권고안대로)
1. 위임 전용 작업 폴더를 둔다(§2.1).
2. 기준 갱신은 (a) 대표님이 원할 때 수동.

## 5. 구현 진행
- **1차(관리기 쪽) 완료**: §2.1 발사 기준(clean·HEAD = 브랜치 끝, 발사 줄에 결합), §2.2 완료 판정기(`progress.cjs`), §2.3 완료 영수증(`receipt.cjs`, 원장 done 줄에 필드). 코드 L2 r1 Codex BLOCKER 2·IMPORTANT 5 → r2 IMPORTANT 1(scanTurn 무결성) → r3 PASS, Gemini r1 IMPORTANT 1(예비 모드 중간 전이) 미수용(U10 전 운영 발사 없음). 시험 progress 20/20, 변이 39/39.
- **2차 완료**: §2.4 WSL 커밋기(`committer.cjs`: 검증된 영수증만, 결정적 커밋 `doccommit.cjs`, update-ref CAS, 재발견, 청구 body_sha256 = 영수증 내용 해시), §2.5 다음 신호 전 커밋 검증(`nextcycle.cjs`), §2.6 채널 선행 결합(`doc-one.cjs` docPredecessorEnd — 영수증 검증·기준 부모 대조), §2.7 실제 2순환·장애 주입 시험(`chain.test.cjs`). 코드 L2 r1 Codex BLOCKER 1(상속 GIT_* 환경)·IMPORTANT 5 → r2 PASS, Gemini PASS. 시험 chain 15/15, 변이 35/35.
- **구현 중 바뀐 점**: 영수증 의도 파일(intent) 대신 결정적 커밋으로 재발견(같은 영수증 = 같은 커밋 ID). 청구 결합은 서명 제외 내용 해시(키 교체와 무관하게 원장만으로 재계산).
- **남은 것(운영 전)**: U10(관리기 계정의 전사·저장소·영수증 읽기)·U9(교환 폴더 권한)에서 교차 계정 파일 신뢰(readTrusted 의 같은 uid 조건)·Windows 관리기의 WSL 저장소 git 접근 확인 필요. 커밋기 상주(WSL systemd user) 설치는 관리기 설치와 함께.

## (이력) 결정 전 문안
1. **위임 전용 작업 폴더**(§2.1). 권고: 둔다. 두지 않으면 위임 작업과 대표님 개발이 같은 폴더에서 서로를 깨뜨린다.
2. 위임 폴더 기준을 최신으로 올리는 방법. (a) 대표님이 원할 때 수동 (b) 위임 작업이 없을 때 관리기가 main을 따라 자동. 권고: (a)로 시작.
