# 멀티 AI 부트스트랩 자동화 Implementation Plan (B cycle)

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 신규 git 프로젝트 진입 시 3 AI(Claude/Codex/Gemini)가 SessionStart hook으로 단일 공용 scaffold를 1회 실행해 프로젝트 md 3종 + 설정 + 위키 폴더를 자동 생성한다.

**Architecture:** 중립 위치 `~/.ai-bootstrap/`에 단일 scaffold(`init-project.sh`) + 템플릿. Claude 기존 hook은 **wrapper로 감싸** 회귀 방지(Codex task08). Codex/Gemini는 SessionStart hook 신규 등록. 멱등 마커 `.ai-scaffold-done` + 기존 `.claude/.scaffold-done` migration 정책. 실패는 항상 exit 0 + 로그로 관측.

**Tech Stack:** Bash scaffold + Claude settings.json / Codex config.toml `[[hooks.SessionStart]]` / Gemini settings.json hooks. Windows(Git Bash) + 경로 공백 따옴표.

**Spec:** `docs/superpowers/specs/2026-06-06-multi-ai-bootstrap-design.md`
**검증:** Codex task06(hook 형식 strict-config 실측) + task08(조건부 4건) / Gemini PASS

---

## 핵심 상수

```
BOOTSTRAP   = ~/.ai-bootstrap            (Bash: $HOME/.ai-bootstrap)
SCAFFOLD    = $BOOTSTRAP/init-project.sh  (3 AI 공용)
TEMPLATES   = $BOOTSTRAP/templates/       (project-CLAUDE/AGENTS/GEMINI.md + settings)
WIKI_ROOT   = C:\Users\user\OneDrive\Documents\BestConsulting_OS
CLAUDE 기존 = ~/.claude/scripts/init-project.sh (보존, wrapper가 호출)
마커        = 프로젝트/.ai-scaffold-done  (신규) / .claude/.scaffold-done (기존, migration 대상)
```

---

## File Structure

| 파일 | 책임 | Task |
|---|---|---|
| `~/.ai-bootstrap/init-project.sh` | 3 AI 공용 scaffold (멱등·git가드·로그) | 2 |
| `~/.ai-bootstrap/templates/project-CLAUDE.md` | Claude 프로젝트 뼈대 (전역참조) | 2 |
| `~/.ai-bootstrap/templates/project-AGENTS.md` | Codex 프로젝트 뼈대 | 2 |
| `~/.ai-bootstrap/templates/project-GEMINI.md` | Gemini 프로젝트 뼈대 | 2 |
| `~/.ai-bootstrap/last-run.log` | scaffold 실행 로그 (관측성, R7) | 2 |
| `~/.claude/settings.json` | Claude hook → wrapper 경로 (회귀방지) | 4 |
| `~/.codex/config.toml` | Codex `[[hooks.SessionStart]]` 신규 | 5 |
| `~/.gemini/settings.json` | Gemini hooks.SessionStart 신규 | 6 |

---

## Phase 0: 사전 실측 (★ Codex task08 "첫 깨질 지점" 먼저 막기)

> Codex: "가장 먼저 깨질 지점 = ① Gemini SessionStart 실발동 ② Windows $HOME/bash hook env". 구현 전 실측해 발동 안 하면 규칙 fallback 확정.
> ⚠️ Phase 0은 Gemini/Codex 설정에 **임시 hook을 등록했다 원복**(trap+Step 4)하므로 전역설정을 잠깐 건드림.

- [ ] **⛔ GATE 0 — Phase 0 시작 전 사용자 승인 (Codex task10 D2 — gate 순서 정정)**
  - Phase 0은 (a) `~/.ai-bootstrap/` 디렉토리 생성 (b) Gemini/Codex 설정에 임시 hook 등록→원복.
  - 영향: 신규 디렉토리 + 전역설정 임시 변경(trap 자동원복). 진입 전 승인. (기존 Phase 1의 디렉토리 생성 GATE를 여기로 통합 — 순서 역전 해소.)

### Task 0.1: 3 AI SessionStart hook 실발동 실측

**Files:** (검증만 — 임시 hook으로)

- [ ] **Step 0: trap 자동원복 준비 (Codex task10 C — 중간 실패 시 임시 hook 잔존 방지)**

이 Phase 전체를 하나의 스크립트로 실행해 trap으로 원복 보장:
```bash
cp ~/.gemini/settings.json ~/.gemini/settings.json.bak-probe
cp ~/.codex/config.toml ~/.codex/config.toml.bak-probe
trap 'cp ~/.gemini/settings.json.bak-probe ~/.gemini/settings.json; cp ~/.codex/config.toml.bak-probe ~/.codex/config.toml; echo "TRAP_RESTORED"' EXIT
echo "TRAP_ARMED"
```

- [ ] **Step 1: 임시 probe 스크립트 (★ C: 실제 cwd/env 기록 + AI별 로그 분리)**

Run:
```bash
mkdir -p "$HOME/.ai-bootstrap"
cat > "$HOME/.ai-bootstrap/probe-hook.sh" <<'EOF'
# $1 = AI 이름 (codex/gemini). cwd·$HOME·bash·payload 기록 (Windows env 검증)
echo "FIRED ai=${1:-?} ts=$(date +%s) cwd=$(pwd) HOME=$HOME bash=$(which bash)" >> "$HOME/.ai-bootstrap/probe-${1:-unknown}.log"
EOF
echo "PROBE_READY"
```
Expected: `PROBE_READY`

- [ ] **Step 2: Gemini SessionStart hook 임시 등록 + 실발동 확인 (가장 의심 — Codex D)**

`~/.gemini/settings.json` `hooks.SessionStart`에 `bash "$HOME/.ai-bootstrap/probe-hook.sh" gemini` 추가(백업은 Step 0 trap이 보장) → 새 gemini 세션 1회:
```bash
rm -f "$HOME/.ai-bootstrap/probe-gemini.log"
gemini.cmd -p "reply HI" 2>&1 | tail -2
sleep 2
test -f "$HOME/.ai-bootstrap/probe-gemini.log" && echo "GEMINI_HOOK_FIRES ✓ $(cat "$HOME/.ai-bootstrap/probe-gemini.log")" || echo "GEMINI_HOOK_NOFIRE ✗ → 규칙 fallback 확정"
```
Expected: `GEMINI_HOOK_FIRES ✓ FIRED ai=gemini cwd=...` (cwd가 repo인지도 확인 — B1 검증). NOFIRE면 fallback 분기.

- [ ] **Step 3: Codex SessionStart hook 실발동 확인**

`~/.codex/config.toml`에 임시 `[[hooks.SessionStart]]` 추가(백업은 Step 0 trap이 보장). 형식(task06 strict-config 검증됨):
```toml
[[hooks.SessionStart]]
matcher = "startup|resume"
[[hooks.SessionStart.hooks]]
type = "command"
command = "bash \"$HOME/.ai-bootstrap/probe-hook.sh\" codex"
```
확인:
```bash
rm -f "$HOME/.ai-bootstrap/probe-codex.log"
echo "reply HI" | codex.cmd exec 2>&1 | tail -2
sleep 2
test -f "$HOME/.ai-bootstrap/probe-codex.log" && echo "CODEX_HOOK_FIRES ✓ $(cat "$HOME/.ai-bootstrap/probe-codex.log")" || echo "CODEX_HOOK_NOFIRE ✗ → 규칙 fallback"
```
Expected: `CODEX_HOOK_FIRES ✓ FIRED ai=codex cwd=...` (cwd 확인)

- [ ] **Step 4: 결과 기록 + 원복 (trap 자동 + 명시)**

Step 0 trap이 EXIT 시 자동 원복하나, 명시적으로도:
```bash
cp ~/.gemini/settings.json.bak-probe ~/.gemini/settings.json
cp ~/.codex/config.toml.bak-probe ~/.codex/config.toml
rm -f ~/.gemini/settings.json.bak-probe ~/.codex/config.toml.bak-probe "$HOME/.ai-bootstrap/probe-hook.sh" "$HOME/.ai-bootstrap/probe-gemini.log" "$HOME/.ai-bootstrap/probe-codex.log"
echo "PROBE_CLEANED"
```
⛔ 결과 기록은 **저장 승인 필요**(D3) — `docs/superpowers/reports/`에 Phase 7 보고서로 통합(Phase 0 별도 보고서 생성 안 함, 중복 회피). FIRES/NOFIRE + cwd 결과를 Phase 7 보고서에 포함. **NOFIRE인 AI는 Phase 5/6에서 규칙 fallback**.

---

## Phase 1: ~/.ai-bootstrap 디렉토리 (GATE — 사용자 승인)

### Task 1.1: 디렉토리 생성 승인 + 생성

> 디렉토리 생성 승인은 GATE 0(Phase 0 앞)에서 이미 받음 — 중복 GATE 제거.

- [ ] **Step 1: templates 폴더 생성** (Phase 0에서 ~/.ai-bootstrap 본체는 이미 생성됨)

Run:
```bash
mkdir -p "$HOME/.ai-bootstrap/templates"
echo "BOOTSTRAP_DIR_READY"
```
Expected: `BOOTSTRAP_DIR_READY`

---

## Phase 2: scaffold 스크립트 + 템플릿

### Task 2.1: 프로젝트 md 템플릿 3종 (가벼운 뼈대)

**Files:** Create `$BOOTSTRAP/templates/project-{CLAUDE,AGENTS,GEMINI}.md`

- [ ] **Step 1: project-CLAUDE.md 작성**

Write `C:\Users\user\.ai-bootstrap\templates\project-CLAUDE.md`:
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

- [ ] **Step 2: project-AGENTS.md 작성**

Write `C:\Users\user\.ai-bootstrap\templates\project-AGENTS.md`:
```markdown
# {{PROJECT_NAME}} — Codex 프로젝트 규약

> 전역 규약(~/.codex/AGENTS.md: 검증역할/위키연동)이 자동 적용됩니다. 여기엔 고유 정보만.

## 프로젝트 개요
<채우기: 한 줄 설명>

## 검증 기준 (이 프로젝트 고유)
<채우기: 이 프로젝트 검증 시 중점>
```

- [ ] **Step 3: project-GEMINI.md 작성**

Write `C:\Users\user\.ai-bootstrap\templates\project-GEMINI.md`:
```markdown
# {{PROJECT_NAME}} — Gemini 프로젝트 규약

> 전역 규약(~/.gemini/GEMINI.md: 디자인검토/위키연동)이 자동 적용됩니다. 여기엔 고유 정보만.

## 프로젝트 개요
<채우기: 한 줄 설명>

## 디자인 기준 (이 프로젝트 고유)
<채우기: 이 프로젝트 UI/UX·디자인 중점>
```

- [ ] **Step 4: 확인** — Run: `ls "$HOME/.ai-bootstrap/templates/"` Expected: project-CLAUDE.md project-AGENTS.md project-GEMINI.md

### Task 2.2: init-project.sh (멱등·git가드·마커 migration·로그)

**Files:** Create `$BOOTSTRAP/init-project.sh`

- [ ] **Step 1: scaffold 스크립트 작성** (Codex task08 반영: atomic 마커 + migration 정책 + 로그)

Write `C:\Users\user\.ai-bootstrap\init-project.sh`:
```bash
#!/usr/bin/env bash
# init-project.sh — 3 AI 공용 신규 프로젝트 scaffold. 멱등. 항상 exit 0.
# 인자: $1 = 프로젝트 cwd (hook이 전달, 없으면 pwd) — Codex task10 B1
set -uo pipefail

LOG="$HOME/.ai-bootstrap/last-run.log"
PROJECT_ROOT="${1:-$(pwd)}"   # ★ B1: hook이 cwd를 인자로 전달 (hook cwd가 홈일 때 대비)
PROJECT_NAME="$(basename "$PROJECT_ROOT")"
TEMPLATES="$HOME/.ai-bootstrap/templates"
MARKER="$PROJECT_ROOT/.ai-scaffold-done"
LEGACY_MARKER="$PROJECT_ROOT/.claude/.scaffold-done"
LOCKDIR="$PROJECT_ROOT/.ai-scaffold.lock"
WIKI_ROOT="C:/Users/user/OneDrive/Documents/BestConsulting_OS"

log() { echo "[$(date +%FT%T)] [$$] $1" >> "$LOG"; }

# 0) git repo 가드
[ -d "$PROJECT_ROOT/.git" ] || { log "skip (not git): $PROJECT_ROOT"; exit 0; }
# 1) 마커 가드 (멱등)
[ -f "$MARKER" ] && { log "skip (done): $PROJECT_NAME"; exit 0; }
# 2) race lock (★ B3: mkdir은 atomic — 3 AI 동시 실행 시 1개만 진입)
mkdir "$LOCKDIR" 2>/dev/null || { log "skip (locked): $PROJECT_NAME"; exit 0; }
trap 'rmdir "$LOCKDIR" 2>/dev/null' EXIT   # 종료 시 lock 해제

ok=1   # ★ B2: 모든 단계 성공 추적 → 실패 시 마커 안 씀
created=""

# 3) md 3종 보강 (없을 때만). ★ B4: sed 대신 변수치환(특수문자 안전)
for pair in "CLAUDE.md:project-CLAUDE.md" "AGENTS.md:project-AGENTS.md" "GEMINI.md:project-GEMINI.md"; do
  dest="${pair%%:*}"; tmpl="${pair##*:}"
  if [ ! -f "$PROJECT_ROOT/$dest" ] && [ -f "$TEMPLATES/$tmpl" ]; then
    # {{PROJECT_NAME}} 치환: bash 파라미터 확장(특수문자 영향 없음)
    content="$(cat "$TEMPLATES/$tmpl")"
    printf '%s\n' "${content//\{\{PROJECT_NAME\}\}/$PROJECT_NAME}" > "$PROJECT_ROOT/$dest" || ok=0
    created="$created $dest"
  fi
done

# 4) 위키 프로젝트 폴더 + _index.md (★ B6/Gemini: 허브 _index.md 생성)
WIKI_PROJ="$WIKI_ROOT/wiki/projects/$PROJECT_NAME"
if [ ! -d "$WIKI_PROJ" ]; then
  mkdir -p "$WIKI_PROJ"/{decisions,errors,design,dev-tasks,handoffs} || ok=0
  created="$created wiki/projects/$PROJECT_NAME"
fi
if [ ! -f "$WIKI_PROJ/_index.md" ] && [ -d "$WIKI_PROJ" ]; then
  printf -- '---\ntype: project\nproject: %s\ndate: %s\nstatus: active\n---\n\n# %s 프로젝트 위키\n\n## 카테고리\n- decisions/ errors/ design/ dev-tasks/ handoffs/\n' \
    "$PROJECT_NAME" "$(date +%F)" "$PROJECT_NAME" > "$WIKI_PROJ/_index.md" || ok=0
  created="$created _index.md"
fi

# 5) .gitignore 보강
GI="$PROJECT_ROOT/.gitignore"
if [ ! -f "$GI" ] || ! grep -qF ".ai-scaffold-done" "$GI" 2>/dev/null; then
  printf '\n# AI bootstrap\n.ai-scaffold-done\n.ai-scaffold.lock\n' >> "$GI" || ok=0
fi

# 6) atomic 마커 — ★ B2: 모든 단계 성공(ok=1)일 때만 기록
if [ "$ok" = "1" ]; then
  { echo "scaffold=ai-bootstrap-v1"; echo "project=$PROJECT_NAME"; [ -f "$LEGACY_MARKER" ] && echo "migrated_from=.claude/.scaffold-done"; } > "$MARKER.tmp" && mv "$MARKER.tmp" "$MARKER"
  log "done: $PROJECT_NAME created:${created:- none}"
else
  log "INCOMPLETE (marker not written): $PROJECT_NAME — 일부 단계 실패, 재실행 시 보강"
fi
exit 0
```
> 반영: B1(cwd 인자) B2(ok 추적→성공시만 마커) B3(mkdir lock) B4(파라미터확장, sed 특수문자 회피) B6/Gemini(_index.md). settings 생성(B5)은 Task 2.4로 분리.

- [ ] **Step 2: 실행권한 + 구문 검사**

Run:
```bash
chmod +x "$HOME/.ai-bootstrap/init-project.sh"
bash -n "$HOME/.ai-bootstrap/init-project.sh" && echo "SYNTAX_OK"
```
Expected: `SYNTAX_OK`

### Task 2.4: scaffold에 프로젝트 settings 생성 추가 (Codex task10 B5 — spec 산출물 정합)

**Files:** Modify `$BOOTSTRAP/init-project.sh` (md 보강 블록 다음에 추가)

- [ ] **Step 1: init-project.sh의 "4) 위키 폴더" 앞에 settings 생성 블록 삽입**

scaffold 스크립트 "# 3) md 3종" 블록과 "# 4) 위키" 사이에 추가:
```bash
# 3.5) 프로젝트 settings (없을 때만) — spec 산출물 정합
#  .claude/settings.json : 전역이 자동 병합되므로 빈 뼈대만(프로젝트 고유 권한 자리)
if [ ! -f "$PROJECT_ROOT/.claude/settings.json" ]; then
  mkdir -p "$PROJECT_ROOT/.claude"
  printf '{\n  "permissions": { "allow": [], "deny": [] }\n}\n' > "$PROJECT_ROOT/.claude/settings.json" || ok=0
  created="$created .claude/settings.json"
fi
#  .gemini/settings.json : 위키 includeDirectories (전역에도 있으나 프로젝트 명시)
if [ ! -f "$PROJECT_ROOT/.gemini/settings.json" ]; then
  mkdir -p "$PROJECT_ROOT/.gemini"
  printf '{\n  "context": { "includeDirectories": ["%s"] }\n}\n' "$WIKI_ROOT" > "$PROJECT_ROOT/.gemini/settings.json" || ok=0
  created="$created .gemini/settings.json"
fi
```
(Codex 프로젝트 trust는 config.toml 전역 관리라 프로젝트 파일 불요 — 생략)

- [ ] **Step 2: 구문 검사** — Run: `bash -n "$HOME/.ai-bootstrap/init-project.sh" && echo SYNTAX_OK` Expected: `SYNTAX_OK`

### Task 2.3: scaffold 멱등 + 3케이스 회귀 테스트 (Codex task08 C)

**Files:** (검증만 — 임시 repo)

- [ ] **Step 1: 케이스1 — 임시 신규 git repo (canary)**

Run:
```bash
T=$(mktemp -d); cd "$T"; git init -q
bash "$HOME/.ai-bootstrap/init-project.sh"
test -f CLAUDE.md && test -f AGENTS.md && test -f GEMINI.md && test -f .ai-scaffold-done && echo "CASE1_SCAFFOLD_OK ✓"
PN=$(basename "$T"); test -d "C:/Users/user/OneDrive/Documents/BestConsulting_OS/wiki/projects/$PN" && echo "CASE1_WIKI_OK ✓"
```
Expected: `CASE1_SCAFFOLD_OK ✓` + `CASE1_WIKI_OK ✓`

- [ ] **Step 2: 케이스1 멱등 — 재실행해도 안 덮어씀**

Run:
```bash
cd "$T"; echo "USER_EDIT" >> CLAUDE.md
bash "$HOME/.ai-bootstrap/init-project.sh"
grep -q "USER_EDIT" CLAUDE.md && echo "IDEMPOTENT_OK ✓ (기존 보존)"
```
Expected: `IDEMPOTENT_OK ✓`

- [ ] **Step 3: 케이스2 — 비-git 폴더 (skip 확인)**

Run:
```bash
T2=$(mktemp -d); cd "$T2"
bash "$HOME/.ai-bootstrap/init-project.sh"
test ! -f CLAUDE.md && echo "CASE2_NONGIT_SKIP_OK ✓ (생성 안 함)"
```
Expected: `CASE2_NONGIT_SKIP_OK ✓`

- [ ] **Step 4: 케이스3 — 기존 .claude/.scaffold-done 있는 repo (migration)**

Run:
```bash
T3=$(mktemp -d); cd "$T3"; git init -q; mkdir -p .claude; echo "old" > .claude/.scaffold-done
bash "$HOME/.ai-bootstrap/init-project.sh"
test -f .ai-scaffold-done && grep -q "migrated_from" .ai-scaffold-done && echo "CASE3_MIGRATE_OK ✓"
```
Expected: `CASE3_MIGRATE_OK ✓`

- [ ] **Step 5: 임시 repo + 위키 테스트폴더 정리**

Run:
```bash
for d in "$T" "$T2" "$T3"; do PN=$(basename "$d"); rm -rf "$d" "C:/Users/user/OneDrive/Documents/BestConsulting_OS/wiki/projects/$PN"; done
echo "CASES_CLEANED"
```
Expected: `CASES_CLEANED`

---

## ⛔ GATE — 전역 hook 변경 승인 (Phase 4~6 진입 전)

> Phase 4~6은 3 AI 전역설정(hook)을 변경. 모든 프로젝트 영향. 백업 후 변경. 진입 전 사용자 승인.

- [ ] **GATE: 사용자에게 3 AI hook 등록 승인** — Claude(wrapper)/Codex/Gemini hook 변경. Phase 0 실측 결과(FIRES/NOFIRE) 함께 보고. 승인 후 진행.

---

## Phase 4: Claude hook — wrapper 방식 (Codex task08 R2 — 회귀방지)

### Task 4.1: wrapper로 기존 hook 감싸기 (직접 교체 금지)

**Files:** Modify `~/.claude/settings.json` (hook command만)

- [ ] **Step 1: 백업** — Run: `cp ~/.claude/settings.json ~/.claude/settings.json.bak-B && echo OK`

- [ ] **Step 2: wrapper 스크립트 생성** (기존 init-project.sh + 신규 둘 다 호출)

Write `C:\Users\user\.ai-bootstrap\claude-session-wrapper.sh`:
```bash
#!/usr/bin/env bash
# Claude SessionStart wrapper — 기존 scaffold(parity 보존) + 신규 ai-bootstrap 둘 다 호출.
# stdin JSON(cwd 포함)을 한 번만 읽어 양쪽에 전달.
INPUT="$(cat 2>/dev/null || true)"
CWD="$(printf '%s' "$INPUT" | grep -o '"cwd"[[:space:]]*:[[:space:]]*"[^"]*"' | head -1 | sed 's/.*"cwd"[[:space:]]*:[[:space:]]*"//; s/"$//')"
[ -z "$CWD" ] && CWD="$(pwd)"
# 1) 기존 Claude scaffold 호출 (parity 보존 — Codex task10 A). stdin 재전달.
LEGACY="$HOME/.claude/hooks/session-start-scaffold.sh"
[ -f "$LEGACY" ] && printf '%s' "$INPUT" | bash "$LEGACY" 2>>"$HOME/.ai-bootstrap/last-run.log" || true
# 2) 신규 공용 scaffold — ★ B1: cwd를 인자로 전달 (hook cwd 의존 제거)
bash "$HOME/.ai-bootstrap/init-project.sh" "$CWD" 2>>"$HOME/.ai-bootstrap/last-run.log" || true
exit 0
```
> ★ B1: `init-project.sh "$CWD"` — cwd를 인자로 줘서 hook의 실제 cwd가 홈이어도 정상 동작. Codex/Gemini hook도 같은 방식(Phase 5/6).
Run: `chmod +x "$HOME/.ai-bootstrap/claude-session-wrapper.sh" && bash -n "$HOME/.ai-bootstrap/claude-session-wrapper.sh" && echo SYNTAX_OK`

- [ ] **Step 3: settings.json SessionStart command 교체** (기존 session-start-scaffold.sh → wrapper)

`~/.claude/settings.json` 의 SessionStart command `bash "$HOME/.claude/hooks/session-start-scaffold.sh"` 를 `bash "$HOME/.ai-bootstrap/claude-session-wrapper.sh"` 로 교체. (기존 session-start-scaffold.sh 파일은 보존 — 롤백용)

- [ ] **Step 4: JSON 유효성** — Run: `cat ~/.claude/settings.json | python -c "import sys,json; json.load(sys.stdin); print('JSON_OK')"` Expected: `JSON_OK`

---

## Phase 5: Codex hook (Phase 0 FIRES면 hook / NOFIRE면 규칙)

### Task 5.1: Codex SessionStart hook 등록 (FIRES 시)

**Files:** Modify `~/.codex/config.toml`

- [ ] **Step 1: 백업** — Run: `cp ~/.codex/config.toml ~/.codex/config.toml.bak-B && echo OK`

- [ ] **Step 2: hook 추가** (Phase 0.3 CODEX_HOOK_FIRES면)

`~/.codex/config.toml` `[windows]` 앞에 추가. ★ command는 `$(pwd)`를 인자로 전달(B1 — hook cwd 의존 제거):
```toml
[[hooks.SessionStart]]
matcher = "startup|resume"
[[hooks.SessionStart.hooks]]
type = "command"
command = "bash -c 'bash \"$HOME/.ai-bootstrap/init-project.sh\" \"$(pwd)\"'"
```
> Phase 0 실측에서 hook cwd가 실제 repo로 확인됐으면 `$(pwd)`가 정상 동작. cwd가 홈이었으면 → hook이 프로젝트 경로를 모르므로 이 AI는 **NOFIRE와 동일하게 규칙 fallback**(Step 4).

- [ ] **Step 3: strict-config 통과 확인** — Run: `codex --strict-config doctor 2>&1 | grep -iE "parse|config" | head -3` Expected: `config.toml parse ok` (★ 기대값 모호 시 exit code 0 + unknown 키 경고 부재로 판정 — Codex task10 D)

- [ ] **Step 4: NOFIRE/cwd-홈 분기 (★ D5: 이것도 전역변경 → GATE 포함됨)** — Phase 0.3이 NOFIRE거나 cwd가 홈이면 Step 2 대신 `~/.codex/AGENTS.md`에 1줄 추가: "세션 시작 시 git repo면 `bash "$HOME/.ai-bootstrap/init-project.sh" "$(pwd)"` 실행". (AGENTS.md 수정도 전역설정 변경이므로 위 GATE 승인 범위에 포함.)

---

## Phase 6: Gemini hook (Phase 0 FIRES면 hook / NOFIRE면 규칙 — 가장 의심)

### Task 6.1: Gemini SessionStart hook 등록 (FIRES 시)

**Files:** Modify `~/.gemini/settings.json`

- [ ] **Step 1: 백업** — Run: `cp ~/.gemini/settings.json ~/.gemini/settings.json.bak-B && echo OK`

- [ ] **Step 2: hook 추가** (Phase 0.2 GEMINI_HOOK_FIRES면)

`~/.gemini/settings.json`에 `hooks` 키 추가(기존 context/ide/security 보존). ★ **실측 정정(2026-06-07)**: `bash -c '...$HOME...$(pwd)'` 형식은 Gemini가 $HOME을 Windows경로로 확장해 scaffold failed → **`bash -c` 제거 + 절대 슬래시 경로 직접 실행**으로 수정(cwd 인자 생략, scaffold가 pwd 사용):
```json
"hooks": { "SessionStart": [{ "matcher": "startup",
  "hooks": [{ "name": "scaffold", "type": "command",
    "command": "bash /c/Users/user/.ai-bootstrap/init-project.sh" }] }] }
```
(진단 상세: 위키 [[b-hook-failure-diagnosis-20260607]])

- [ ] **Step 3: JSON 유효성** — Run: `cat ~/.gemini/settings.json | python -c "import sys,json; json.load(sys.stdin); print('JSON_OK')"` Expected: `JSON_OK`

- [ ] **Step 4: NOFIRE/cwd-홈 분기 (★ D5: 전역변경 → GATE 포함)** — Phase 0.2가 NOFIRE거나 cwd가 홈이면 Step 2 대신 `~/.gemini/GEMINI.md`에 1줄: "세션 시작 시 git repo면 `bash "$HOME/.ai-bootstrap/init-project.sh" "$(pwd)"` 실행".

### Task 6.2: graceful degradation 확인 (Gemini task11 C)

- [ ] **Step 1: 특정 AI CLI 미설치/미설정 시 다른 AI 영향 없음 확인**

각 AI hook은 독립이므로 한 AI 실패가 다른 AI scaffold를 막지 않음을 확인:
```bash
command -v codex.cmd >/dev/null && echo "codex 있음" || echo "codex 없음 — 해당 hook만 skip, 무영향"
command -v gemini.cmd >/dev/null && echo "gemini 있음" || echo "gemini 없음 — 해당 hook만 skip, 무영향"
# scaffold 자체는 항상 exit 0 → 특정 AI 미설치가 파이프라인 전체 중단 안 함
echo "GRACEFUL_OK (각 hook 독립, scaffold exit 0)"
```
Expected: `GRACEFUL_OK`

---

## Phase 7: E2E 검증 + GATE commit

### Task 7.1: 3 AI 실제 세션시작 scaffold 발동 E2E

**Files:** (검증 — 임시 repo)

- [ ] **Step 1: 임시 repo에서 각 AI 세션시작 → scaffold 발동 확인**

Run:
```bash
T=$(mktemp -d); cd "$T"; git init -q
# Claude wrapper 직접 호출(세션시작 모사)
echo "{\"cwd\":\"$T\"}" | bash "$HOME/.ai-bootstrap/claude-session-wrapper.sh"
test -f CLAUDE.md && echo "CLAUDE_E2E_OK ✓"
# Codex/Gemini는 hook FIRES면 세션시작으로, 아니면 규칙대로 직접 실행 확인
PN=$(basename "$T"); rm -rf "$T" "C:/Users/user/OneDrive/Documents/BestConsulting_OS/wiki/projects/$PN"
echo "E2E_DONE"
```
Expected: `CLAUDE_E2E_OK ✓` + `E2E_DONE`

- [ ] **Step 2: 검증 보고서 작성**

Run: `mkdir -p docs/superpowers/reports && echo READY`
`docs/superpowers/reports/2026-06-06-bootstrap-verification.md`에 Phase 0~7 PASS/FAIL + hook FIRES/NOFIRE + 회귀 3케이스 결과 기록.

- [ ] **Step 3: ⛔ GATE — commit 승인**

Run: `cd "/c/Users/user/OneDrive/Documents/Projects/Ai-Insight/best-consulting-hp" && git status --short` → 사용자 보고 → 승인 후 정확한 파일만 add:
```bash
git add docs/superpowers/reports/2026-06-06-bootstrap-verification.md
git commit -m "feat(bootstrap): B cycle 완료 — 멀티 AI 부트스트랩 자동화 + 검증

Co-Authored-By: Claude Opus 4.8 (1M context) <noreply@anthropic.com>"
```

---

## 완료 기준 (DoD)

- [ ] `~/.ai-bootstrap/` : init-project.sh + claude-session-wrapper.sh + templates 3종 + last-run.log
- [ ] scaffold 멱등 + 3케이스 회귀(canary/비-git/migration) 전부 PASS
- [ ] Claude hook = wrapper (기존 session-start-scaffold.sh 보존, 롤백 가능)
- [ ] Codex/Gemini hook 등록 (FIRES) 또는 규칙 fallback (NOFIRE) — Phase 0 실측 결과대로
- [ ] 백업: ~/.claude/settings.json.bak-B, ~/.codex/config.toml.bak-B, ~/.gemini/settings.json.bak-B
- [ ] GATE 2개 통과 (~/.ai-bootstrap 생성 / 전역 hook 변경) + commit GATE

## 범위 밖 (C cycle / 별도)

- 대시보드 + Hermes + Telegram
- CLAUDE.md 241KB 실제 분리
- 기존 best-consulting-hp 소급 적용 (이미 A cycle 구조 有 — 선택)

## 롤백 (Codex task10 D6 — 목록기반 안전 삭제)

```bash
cp ~/.claude/settings.json.bak-B ~/.claude/settings.json
cp ~/.codex/config.toml.bak-B ~/.codex/config.toml
cp ~/.gemini/settings.json.bak-B ~/.gemini/settings.json
# ★ rm -rf ~/.ai-bootstrap 금지 (사용자 파일 섞였을 위험) → 생성한 파일만 명시 삭제:
rm -f ~/.ai-bootstrap/init-project.sh ~/.ai-bootstrap/claude-session-wrapper.sh ~/.ai-bootstrap/last-run.log
rm -f ~/.ai-bootstrap/templates/project-CLAUDE.md ~/.ai-bootstrap/templates/project-AGENTS.md ~/.ai-bootstrap/templates/project-GEMINI.md
rmdir ~/.ai-bootstrap/templates ~/.ai-bootstrap 2>/dev/null || true   # 비었을 때만 제거
# 기존 ~/.claude/scripts/init-project.sh + hooks/session-start-scaffold.sh 보존됨 → 원복 즉시
```
