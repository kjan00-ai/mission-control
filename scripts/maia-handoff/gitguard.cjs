'use strict'
// MAIA-A4 관리기 git 실행 감시 [MAIA-A4-GITGUARD-1] — Windows 이전 설계 v0.3 §4-7(docs/multiagent/reports/2026-12-19-maia-a4-windows-delegation-design.md).
// 관리기(maia-issuer)는 AI 계정 소유 저장소에서 git 을 실행하면 안 된다: 그 저장소 설정(core.fsmonitor·필터 등)이 관리기 권한으로 명령을 실행시킨다.
// install(허용 저장소 목록) 뒤로 이 프로세스의 child_process 호출 중 실행 파일이 git 인 것은 "-C <허용 저장소 실제 경로>" 로 시작할 때만 통과한다.
//   - 셸 실행(exec/execSync, shell:true)은 내용과 무관하게 모두 거부한다(cmd.exe 이스케이프로 문자열 검사를 우회할 수 있음 — 코드 L2 r1 Gemini).
//   - git 호출의 실효 환경(opts.env 없으면 process.env)에 허용 목록 밖 GIT_* 변수가 있으면 거부한다(GIT_DIR 등이 -C 를 무력화 — 코드 L2 r1 Codex BLOCKER 재현).
//   - 판정은 실제 경로(realpath, Windows 는 대소문자 무시) 비교. 허용 저장소는 install 때 한 번 실제 경로로 고정한다.
// 한계: 이 감시는 관리기 코드가 실수로 위임 폴더에서 git 을 부르는 것을 막는다. 관리기 코드 자체의 무결성은 보호 배포(app\)와 require 경로 확인이 맡는다.
const cp = require('child_process')
const fs = require('fs')
const path = require('path')

const isWin = process.platform === 'win32'
const norm = (p) => (isWin ? p.toLowerCase() : p)
let state = null

function isGitExe(file) {
  if (typeof file !== 'string') return false
  const b = norm(path.basename(file.replace(/\\/g, '/')))
  return b === 'git' || b === 'git.exe' || b === 'git.cmd'
}
// 허용 GIT_* = 설정 차단용 고정값(doccommit.cleanEnv)과 커밋 작성자 신원뿐. 그 밖(GIT_DIR·GIT_WORK_TREE·GIT_CONFIG_*·GIT_EXEC_PATH 등) = 거부.
const ENV_FIXED = Object.freeze({ GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: require('os').devNull, GIT_TERMINAL_PROMPT: '0' })
const ENV_FREE = new Set(['GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_AUTHOR_DATE', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL', 'GIT_COMMITTER_DATE'])
// 관리기 git 이 쓰는 -c 설정(doccommit.git·mirror.g)만 정확한 값으로 허용
const CFG_OK = new Set(['core.autocrlf=false', 'core.fsmonitor=false', 'commit.gpgsign=false', 'core.hooksPath=' + require('os').devNull, 'i18n.commitEncoding=UTF-8', 'transfer.fsckObjects=true', 'fetch.fsckObjects=true'])
function envOk(k, v) { if (ENV_FREE.has(k)) return true; return Object.prototype.hasOwnProperty.call(ENV_FIXED, k) && ENV_FIXED[k] === v }
function realOr(p) { try { return norm(fs.realpathSync.native(p)) } catch (e) { return null } }
function check(file, args, opts) {
  if (!state) return
  if (opts && opts.shell) deny('shell')
  if (!isGitExe(file)) return
  const env = (opts && opts.env) || process.env
  for (const [k, v] of Object.entries(env)) if (/^GIT_/i.test(k) && !envOk(k, v)) deny('git-env')
  const a = Array.isArray(args) ? args : []
  if (a[0] !== '-C' || typeof a[1] !== 'string') deny('no-C')
  const r = realOr(a[1]); if (!r || !state.allowed.has(r)) deny('repo-not-allowed')
  // 첫 -C 뒤에 저장소·작업 트리·실행 경로를 다시 고르는 인자가 있으면 거부(코드 L2 r2 Codex 재현: 두 번째 -C·--git-dir 가 검사를 덮어씀)
  //   전역 옵션 구간(하위 명령 앞)은 허용 목록만: "-c <허용 설정>" 쌍. 그 밖의 전역 옵션(-C·--git-dir·붙여 쓴 -C/x·-ckey=v·--bare 등)은 모두 거부(코드 L2 r3 Gemini).
  //   하위 명령 뒤의 같은 이름(rev-parse --git-dir 등)은 다른 뜻이라 보지 않는다.
  for (let i = 2; i < a.length; i++) {
    const x = a[i]; if (typeof x !== 'string') deny('arg')
    if (!x.startsWith('-')) break
    if (x === '-c' && typeof a[i + 1] === 'string' && CFG_OK.has(a[i + 1])) { i++; continue }
    deny('global-option')
  }
}
function deny(why) { state.denied++; const e = new Error('git-guard:' + why); e.code = 'EGITGUARD'; throw e }
function splitArgs(args, opts) { return Array.isArray(args) ? [args, opts] : [[], args] }

function install(allowedRepos) {
  if (state) throw new Error('git-guard:already-installed')
  const allowed = new Set()
  for (const p of allowedRepos) { const r = realOr(p); if (!r) throw new Error('git-guard:allowed-missing'); allowed.add(r) }
  const orig = { spawn: cp.spawn, spawnSync: cp.spawnSync, execFile: cp.execFile, execFileSync: cp.execFileSync, exec: cp.exec, execSync: cp.execSync }
  state = { allowed, orig, denied: 0 }
  cp.spawn = function (file, args, opts) { const [a, o] = splitArgs(args, opts); check(file, a, o); return orig.spawn.apply(this, arguments) }
  cp.spawnSync = function (file, args, opts) { const [a, o] = splitArgs(args, opts); check(file, a, o); return orig.spawnSync.apply(this, arguments) }
  cp.execFile = function (file, args, opts) { const [a, o] = splitArgs(args, opts); check(file, a, o); return orig.execFile.apply(this, arguments) }
  cp.execFileSync = function (file, args, opts) { const [a, o] = splitArgs(args, opts); check(file, a, o); return orig.execFileSync.apply(this, arguments) }
  cp.exec = function () { deny('shell') }
  cp.execSync = function () { deny('shell') }
  return { allowed: [...allowed] }
}
function uninstall() { if (!state) return; Object.assign(cp, state.orig); state = null } // 시험 전용
const stats = () => (state ? { installed: true, denied: state.denied, allowed: [...state.allowed] } : { installed: false })

module.exports = { install, uninstall, stats, isGitExe }
