# 멀티 AI 부트스트랩 자동화 설계 (B cycle)

> 작성일: 2026-06-06
> 작성: Claude Code (brainstorming)
> 상태: draft → 사용자 검토 대기
> 범위: 전체 구상(A 위키 + B 부트스트랩 + C 대시보드) 중 **B cycle**
> 선행: A cycle 완료 (Obsidian 위키 + 3 AI 전역연동, commit b5b1a87)
> 후속: C cycle (대시보드 + Hermes + Telegram)

---

## 0. 배경 — 목표와 본 cycle의 위치

사용자 원문: "신규 프로젝트 진입시 claude code, codex, gemini 가 동일 설정 및 구조로 작업 시작되어야 함 — claude code 는 현재 해당내용 자동화 적용되어 있음".

**현황 (실측):**
- **Claude**: `~/.claude/settings.json` SessionStart hook → `~/.claude/scripts/init-project.sh` 자동 실행. git repo + `.scaffold-done` 마커 없을 때 1회. 프로젝트 CLAUDE.md(템플릿 치환) + `.claude/settings.json` + `.gitignore` 규칙 생성. 멱등.
- **Codex** (codex-cli 0.137.0): hook 시스템 존재(`--dangerously-bypass-hook-trust` 플래그 + trust 시스템). config.toml/hooks.json에 hook 정의 가능. 전역 AGENTS.md 자동 로드.
- **Gemini** (0.45.2): `gemini hooks` 서브커맨드 존재. settings.json hooks.SessionStart 지원(advisory only — 차단 불가). 전역 GEMINI.md 자동 로드. ⚠️ `gemini hooks migrate`는 문서엔 있으나 현재 버전 미구현(GitHub #16049).

**B cycle 목표:** 신규 프로젝트 진입 시 3 AI가 **동일한 구조·설정으로 자동 시작**. A cycle 위키 연동까지 자동 연결.

---

## 1. 아키텍처 — 단일 scaffold + 3 AI 트리거

```
┌─────────────────────────────────────────────────────────────┐
│  단일 공용 scaffold: ~/.ai-bootstrap/init-project.sh          │
│  (Claude init-project.sh 확장 — 3 AI 공용 중립 위치로 승격)    │
│  · git repo + .ai-scaffold-done 마커 가드 (1회·멱등)          │
│  · 생성: 프로젝트 CLAUDE.md + AGENTS.md + GEMINI.md (가벼운 뼈대)│
│          + .claude/.gemini settings (+ .codex 필요 시)        │
│          + WIKI_ROOT\wiki\projects\{프로젝트}\ 폴더트리         │
│  · 항상 exit 0 (실패가 세션 시작 막지 않음)                    │
└─────────────────────────────────────────────────────────────┘
        ▲ SessionStart   ▲ SessionStart      ▲ SessionStart
   Claude hook       Codex hook          Gemini hook
   (~/.claude/        (~/.codex/           (~/.gemini/
   settings.json,     config.toml          settings.json
   기존 → 경로 갱신)   [[hooks.SessionStart]]) hooks.SessionStart)
```

**핵심:** scaffold 스크립트는 **하나**(`~/.ai-bootstrap/`, 중립 공용 위치 — 사용자 결재), 트리거만 3 AI가 각자 SessionStart hook으로. 셋 다 SessionStart(startup/resume) 지원 확인됨.

### 결정 근거

- 단일 소스 → 3 AI 동작 일관 + 유지보수 1곳 (각 AI 복사본은 동기화 부담 → 기각)
- 중립 위치 `~/.ai-bootstrap/` → 어느 AI에도 종속 안 됨 (사용자 결재)
- hook 트리거는 AI별 (각자 메커니즘이 다르므로 트리거만 분리, 실행 로직은 공유)

---

## 2. scaffold가 생성하는 것 (프로젝트 뼈대)

신규 git repo + `.ai-scaffold-done` 마커 없을 때 1회 실행:

```
신규프로젝트/
├── CLAUDE.md          ← 프로젝트용 가벼운 뼈대 ({{PROJECT_NAME}} 치환) — 없을 때만
├── AGENTS.md          ← Codex 프로젝트용 뼈대 (신규 템플릿) — 없을 때만
├── GEMINI.md          ← Gemini 프로젝트용 뼈대 (신규 템플릿) — 없을 때만
├── .claude/settings.json   ← 기존 Claude scaffold 유지
├── .gemini/settings.json   ← 위키 includeDirectories 등 (신규)
├── .gitignore          ← 3 AI 캐시·마커 제외 규칙 append
└── .ai-scaffold-done   ← 멱등 마커 (3 AI 공용, 1회 가드)

+ WIKI_ROOT\wiki\projects\{프로젝트명}\{_index,decisions,errors,design,dev-tasks,handoffs}\
  (A cycle 위키 구조와 동일)
```

### 프로젝트 md 3종 = 가벼운 뼈대 (전역 참조 — 사용자 결재, context 다이어트)

전역 규약(`~/.claude/CLAUDE.md`·`~/.codex/AGENTS.md`·`~/.gemini/GEMINI.md`)은 자동 병합되므로, 프로젝트 md는 **고유 정보 + 전역 참조 명시**만:

```markdown
# {{PROJECT_NAME}} — Claude 프로젝트 규약

> 전역 규약(~/.claude/CLAUDE.md: SSOT/명령/위키연동/5필터)이 자동 적용됩니다. 여기엔 이 프로젝트 고유 정보만.

## 프로젝트 개요
<채우기: 한 줄 설명>

## 위키
- WIKI_ROOT\wiki\projects\{{PROJECT_NAME}}\ 에 결정·교훈·핸드오프 저장 (전역 규약 따름)

## 고유 규칙
<채우기: 이 프로젝트만의 제약·스키마·금지사항>
```

AGENTS.md·GEMINI.md도 동형(각 AI 전역 참조 명시 + 고유 정보 자리).

### 안전 원칙 (Claude scaffold + A cycle 계승)

- **멱등**: `.ai-scaffold-done` 마커 + 파일별 존재 체크 → 재실행해도 기존 파일 안 덮어씀
- **git repo 가드**: `.git` 없으면 즉시 skip (임의 폴더에서 scaffold 방지)
- **항상 exit 0**: 어떤 실패도 세션 시작 막지 않음
- 마커는 `.ai-scaffold-done` (Claude 기존 `.claude/.scaffold-done`과 별개 — 3 AI 공용)

---

## 3. hook 트리거 (3 AI 등록)

| AI | hook 위치 | 형식 | 상태 |
|---|---|---|---|
| Claude | `~/.claude/settings.json` SessionStart | JSON (기존) | command를 `~/.ai-bootstrap/init-project.sh`로 갱신 |
| Codex | `~/.codex/config.toml` `[[hooks.SessionStart]]` (또는 `hooks.json`) | TOML/JSON | **신규** — 실측 검증 필요 |
| Gemini | `~/.gemini/settings.json` `hooks.SessionStart` | JSON | **신규** — 실측 검증 필요 (advisory only — scaffold엔 안전) |

### hook 형식 (claude-code-guide 조사 — plan에서 실측 검증)

**Codex** (`~/.codex/config.toml`, user-level → trust 무관):
```toml
[[hooks.SessionStart]]
matcher = "startup|resume"

[[hooks.SessionStart.hooks]]
type = "command"
command = "bash \"$HOME/.ai-bootstrap/init-project.sh\""
timeout = 30
```

**Gemini** (`~/.gemini/settings.json`):
```json
{ "hooks": { "SessionStart": [{ "matcher": "startup",
  "hooks": [{ "name": "scaffold", "type": "command",
    "command": "bash \"$HOME/.ai-bootstrap/init-project.sh\"" }] }] } }
```

### 안전장치

- hook 등록 전 3 AI 설정 **백업**(.bak-B)
- Codex hook trust: user-level(`~/.codex/`)에 두면 trust 무관 (조사 결과 — plan에서 확인)
- Gemini advisory only → scaffold 실패가 세션 차단 안 함 (안전)
- 어느 AI hook이 발동 안 하면 → **규칙 fallback**: 해당 AI 전역 md에 "세션 시작 시 `~/.ai-bootstrap/init-project.sh` 실행" 안내

---

## 4. 본 cycle 산출물 (deliverable)

1. `~/.ai-bootstrap/` 디렉토리 + `init-project.sh`(3 AI 공용 scaffold) + `templates/`(project-CLAUDE.md·AGENTS.md·GEMINI.md·settings)
2. 3 AI SessionStart hook 등록:
   - Claude: settings.json hook command 경로 갱신 (기존 → ai-bootstrap)
   - Codex: config.toml `[[hooks.SessionStart]]` 신규
   - Gemini: settings.json `hooks.SessionStart` 신규
3. scaffold 로직: 프로젝트 md 3종(가벼운 뼈대) + settings + 위키 폴더트리 + 멱등 마커
4. 검증: 임시 신규 repo에서 3 AI 각각 세션시작 → scaffold 1회 발동 + 멱등 재실행 확인

### 범위 밖 (C cycle / 별도)

- 대시보드 + Hermes + Telegram (C cycle)
- CLAUDE.md 241KB 실제 분리 (별도 cycle)
- 기존 프로젝트(best-consulting-hp) 소급 적용은 선택 (scaffold는 신규 진입용 — 기존은 이미 구조 有)

---

## 5. 열린 질문 / 리스크

### R1 (Critical) — Codex/Gemini hook 실제 발동 ★ plan 최우선 검증 (일부 실측 완료)

- **Codex `[[hooks.SessionStart]]` TOML 형식 → 실측 확정 ✅** (2026-06-06): `CODEX_HOME=임시 codex --strict-config doctor`로 해당 형식 config.toml 로드 → `config.toml parse ok` + `✓ config loaded`, unknown/unrecognized 키 경고 0. strict 모드 통과 = Codex가 형식 인식. 설계 §3 Codex 형식 정확.
- **Gemini `hooks.SessionStart` JSON 발동 → plan 실측 필요** (0.45.2): SessionStart 이벤트 지원 + advisory only는 조사됨. 실제 발동은 임시 repo 실측 mandate.
- **둘 다 "실제 scaffold 발동"(형식 인식 ≠ 트리거 발동)은 plan에서 임시 repo로 최종 실측**: 첫 스텝에 "임시 repo + 3 AI 세션시작 → scaffold 1회 발동 확인 → 안 되면 규칙 fallback" mandate.
- A cycle 전례: Gemini `--workspace`(부정확)→실측 `--include-directories` 확정. hook도 추측 금지·실측.

### R2 — Claude 기존 hook 경로 갱신 충돌 (Codex task08 강화)

- Claude는 이미 `~/.claude/scripts/init-project.sh` 호출 중. 경로를 `~/.ai-bootstrap/`로 바꿀 때 기존 scaffold 동작 회귀 없는지 확인. 백업 필수.
- ★ **백업만으론 회귀 안전 X (task08)**: 기존 `init-project.sh`와 완전 parity 검증 전엔 **새 스크립트가 기존을 감싸거나(wrapper) 기존 경로 유지**가 안전. 직접 교체 금지.
- **회귀 테스트 3케이스 mandate**: ① 임시 repo canary ② 기존 scaffold 완료 repo ③ 비-git 폴더.

### R3 — 마커 호환 (Claude 기존 vs B 공용) (Codex task08 강화)

- Claude 기존 마커 `.claude/.scaffold-done` vs B 공용 `.ai-scaffold-done`. 둘 다 체크하거나 통일. 기존 scaffold된 프로젝트가 B 마커 없어 재scaffold 되지 않도록 가드.
- ★ **"둘 다 체크/통일"은 불충분 (task08)**: 기존 `.claude/.scaffold-done` 발견 시 `.ai-scaffold-done`을 **migrate/skip/파일별 보강 중 정책 명확화** 필요.
- **마커 생성 atomic**: scaffold 성공 후에만 마커 기록 (partial scaffold를 완료로 오판 방지).

### R7 — hook 실행 cwd/env + 관측성 (Codex task08 신규)

- hook 실행 cwd/env가 AI별로 다르면 scaffold가 엉뚱한 위치에서 skip/생성. Windows `bash "$HOME/..."` 해석 실패 가능. 3 hook 동시 실행 시 race.
- 실패가 조용히 묻히는 **관측성 부족** → scaffold 로그를 남겨(예: `~/.ai-bootstrap/last-run.log`) 실패 추적. plan에서 hook cwd/env + $HOME/bash 실측.

### R4 — Codex hook trust 초기 설정

- user-level hook이 trust 무관이라는 조사 결과를 plan에서 실측 확인. trust 필요 시 초기 설정 절차 문서화.

### R5 — Windows 경로/셸

- `$HOME` 확장, `.cmd` shim, 경로 공백 — A cycle 전례 따라 따옴표 + Windows 실측.

### R6 — Gemini write 신뢰성 (B 검증 중 실측 발견)

- B 설계 검증 시 Gemini(auto_edit)가 stdout으로 "보고서 저장했다"고 보고했으나 **실제 파일 미생성**(docs/gemini/·vault wiki 모두 부재 — 실측 확인). Codex도 동 cycle에서 timeout으로 보고서 미저장.
- **함의**: L2 핸드오프에서 자식 AI(특히 Gemini)의 "저장 완료" stdout 보고를 **그대로 믿으면 안 됨** → 호출 측(Claude)이 **파일 존재를 실제 확인**해야 함. A cycle §5-A "stdout/파일 불일치 시 파일 신뢰" 원칙의 연장 — 여기선 "파일 부재 시 저장 실패로 간주 + 재시도/대체".
- **plan 반영**: L2 호출 후 파일 산출물은 `test -f`로 존재 검증하는 스텝 추가. scaffold 자체는 Claude(write 신뢰성 확인됨)가 생성하므로 본 B 기능엔 영향 적으나, 향후 L2 협업 일반 원칙으로 기록.
- A cycle CLAUDE.md 규약에 "L2 결과 파일은 존재 검증" 1줄 추가 검토 (별도).
