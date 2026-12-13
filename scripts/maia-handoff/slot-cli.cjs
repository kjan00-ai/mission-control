#!/usr/bin/env node
// MC·AIV 단일 슬롯 적용용 로컬 명령 (런북: docs/multiagent/runbooks/2026-12-13-mc-slot-apply-runbook.md).
// - 명시 허용 목록: MC·AIV 만(PROJECTS 표). --project 생략 = MC(기존 MC CLI 호환).
// - 기본 꺼짐: 쓰기 명령(arm·publish·close)은 프로젝트별 환경변수가 '1' 일 때만 — MC=MAIA_MC_SLOT_ENABLE, AIV=MAIA_AIV_SLOT_ENABLE.
// - 프로젝트별 분리: 슬롯 루트 이름(maia-mc-* / maia-aiv-*), 슬롯 ID 접두(MC-SLOT- / AIV-SLOT-), 세션 라우트(MC_DESKTOP / AIV_DESKTOP),
//   저장소·git(MC=Linux git + --repo, AIV=Windows git.exe + 고정 worktree, 다른 저장소 지정 불가). 한 루트에 열린 슬롯은 하나뿐.
// - 엄격 바인딩: arm --session --head 로 승인 세션·HEAD 고정(AIV 필수, MC 선택) → publish·wait 가 정확히 일치·이후 생성인지 확인.
// - 읽기 전용: preflight·status 는 파일을 만들거나 고치지 않는다. 대기(wait)는 slot-waiter.cjs 가 맡는다.
// - 외부 통신·전역 훅·스케줄러·설치 없음. git 은 로컬 읽기(rev-parse·cat-file)만, argv 로 실행(셸 결합 없음).
//
// node slot-cli.cjs arm       [--project MC|AIV] --root <abs> --slot <P-SLOT-..> --task <id> --window-sec <≤180> --approval-ref <mock-..> [--session <uuid> --head <sha>] [--repo <MC 저장소>]
// node slot-cli.cjs publish   [--project MC|AIV] --root <abs> --slot <..> [--repo <MC 저장소>] --session <uuid> --evidence "<한 줄>" [--commit <sha>]
// node slot-cli.cjs close     [--project MC|AIV] --root <abs> --slot <..> --reason <kebab>
// node slot-cli.cjs preflight [--project MC|AIV] --root <abs> --slot <..> [--repo <MC 저장소>] [--max-sec 150]   (읽기 전용)
// node slot-cli.cjs status    [--project MC|AIV] --root <abs> --slot <..>                                       (읽기 전용)
// 출력: JSON 한 줄. 종료 코드 0=성공(armed/published/closed/ok), 2=꺼짐·사용법, 4=거부.
'use strict'
const fs = require('fs')
const os = require('os')
const path = require('path')
const { spawnSync } = require('child_process')
const B = require('./handoff-bus.cjs')
const S = require('./slot-waiter.cjs')

const DEFAULT_PROJECT = 'MC'
const ENABLE_ENV = 'MAIA_MC_SLOT_ENABLE' // MC 기존 이름 유지(호환). AIV 는 MAIA_AIV_SLOT_ENABLE — 프로젝트마다 따로 켠다
const MIN_NODE_MAJOR = 22

function parseArgs(argv) {
  const out = { _: [] }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (!a.startsWith('--')) { out._.push(a); continue }
    const k = a.slice(2); const v = argv[i + 1]
    if (v === undefined || v.startsWith('--')) throw new Error('arg-' + k)
    i++
    if (k === 'evidence') (out.evidence = out.evidence || []).push(v)
    else if (k in out) throw new Error('dup-' + k)
    else out[k] = v
  }
  return out
}
const absDir = (p) => typeof p === 'string' && path.isAbsolute(p) && path.resolve(p) === p.replace(/\/+$/, '') || false

// 이 루트에 "열린" 다른 슬롯(무장·미게시·미닫힘·마감 전)이 있는가 — 승인된 한 슬롯만 연다.
function openSlots(root, nowMs) {
  let names; try { names = fs.readdirSync(path.join(root, 'slots')) } catch (e) { if (e.code === 'ENOENT') return []; throw e }
  const open = []
  for (const n of names) {
    const m = /^((?:MC|AIV)-SLOT-[0-9]{8}-[a-z0-9]{4,12})\.arm\.json$/.exec(n); if (!m) continue
    const p = S.slotPaths(root, m[1])
    let arm; try { arm = JSON.parse(fs.readFileSync(p.arm, 'utf8')) } catch (e) { open.push(m[1]); continue } // 못 읽는 arm 은 열린 것으로 본다(안전 쪽)
    if (fs.existsSync(p.rec) || fs.existsSync(p.closed)) continue
    if (!(Date.parse(arm.deadline) < nowMs)) open.push(m[1])
  }
  return open
}

// PATH 에서 git 의 절대 경로를 찾는다(읽기 전용). 대기 명령은 PATH 없이도 돌도록 이 절대 경로를 넘긴다.
function findGit(env) {
  for (const d of String(env.PATH || '').split(path.delimiter)) {
    if (!path.isAbsolute(d)) continue
    const f = path.join(d, 'git'); try { fs.accessSync(f, fs.constants.X_OK); if (fs.statSync(f).isFile()) return f } catch (e) {}
  }
  return null
}
// 로컬 git 읽기(rev-parse·cat-file)만. git 은 프로젝트 표가 정한 절대 경로를 argv 로 실행한다(셸 결합 없음).
function gitHead(git, repo) {
  const r = spawnSync(git, ['-C', repo, 'rev-parse', '--verify', 'HEAD^{commit}'], { encoding: 'utf8' })
  return r.status === 0 && /^[0-9a-f]{40}$/.test(r.stdout.trim()) ? r.stdout.trim() : null
}
function isExecFile(f) { try { fs.accessSync(f, fs.constants.X_OK); return fs.statSync(f).isFile() } catch (e) { return false } }

function nodeCheck(execPath) {
  const major = Number(process.versions.node.split('.')[0])
  return { node_path: execPath, absolute: path.isAbsolute(execPath), executable: isExecFile(execPath), version: process.versions.node, version_ok: major >= MIN_NODE_MAJOR }
}

// 프로젝트 표(중앙). 명시 허용 목록 = MC·AIV. 저장소·git 을 프로젝트가 정한다:
// - MC : Linux git(PATH 에서 절대 경로를 찾음) + 호출자가 준 Linux 절대 경로 저장소(기존 MC CLI 호환).
// - AIV: Windows git.exe + Windows worktree(gitfile 이 D:/ 경로라 Linux git 으로는 못 읽는다). 저장소·git 고정 — 다른 저장소로 바꾸는 인자 없음.
const PROJECTS = Object.freeze({
  MC: Object.freeze({ enableEnv: 'MAIA_MC_SLOT_ENABLE', rootPrefix: 'maia-mc-', repo: null, git: null, requireBinding: false }),
  AIV: Object.freeze({ enableEnv: 'MAIA_AIV_SLOT_ENABLE', rootPrefix: 'maia-aiv-', repo: 'D:/Projects/Ai-Insight/AIV-SYSTEM-total-return', git: '/mnt/c/Program Files/Git/cmd/git.exe', requireBinding: true }),
})

// 저장소·git 확정. 실패하면 이유(문자열)를 돌려준다 — 경로가 없으면 대체 경로로 넘어가지 않고 명확히 실패.
function resolveRepo(cfg, a, env) {
  if (cfg.repo) {
    if (a.repo !== undefined && a.repo !== cfg.repo) return { err: 'repo-override-not-allowed' }
    if (!isExecFile(cfg.git)) return { err: 'git-not-found' }
    return { repo: cfg.repo, git: cfg.git }
  }
  if (!absDir(a.repo)) return { err: 'repo-not-absolute' }
  const git = findGit(env); if (!git) return { err: 'git-not-found' }
  return { repo: a.repo, git }
}

// projects 인자는 합성 시험용 주입점(모듈 호출에서만). CLI 진입점은 항상 고정 PROJECTS 를 쓴다.
function run(argv, env, nowMs, execPath, projects) {
  const TABLE = projects || PROJECTS
  let a; try { a = parseArgs(argv) } catch (e) { return { status: 'usage', reason: e.message } }
  const cmd = a._[0]
  const writeCmd = ['arm', 'publish', 'close'].includes(cmd)
  if (!writeCmd && !['preflight', 'status'].includes(cmd)) return { status: 'usage', reason: 'command' }
  const project = a.project === undefined ? DEFAULT_PROJECT : a.project // 기존 MC CLI 호환: 생략 = MC
  if (!Object.prototype.hasOwnProperty.call(TABLE, project) || !S.PILOT_PROJECTS.includes(project)) return { status: 'rejected', reason: 'project-not-allowed' }
  const cfg = TABLE[project]
  if (writeCmd && env[cfg.enableEnv] !== '1') return { status: 'disabled', reason: cfg.enableEnv + '!=1' }
  if (!absDir(a.root)) return { status: 'rejected', reason: 'root-not-absolute' }
  if (!path.basename(a.root).startsWith(cfg.rootPrefix)) return { status: 'rejected', reason: 'root-project-mismatch' }
  if (!S.SLOT_RE.test(a.slot || '')) return { status: 'rejected', reason: 'slot-id' }
  if (S.slotProject(a.slot) !== project) return { status: 'rejected', reason: 'slot-project-mismatch' }
  const p = S.slotPaths(a.root, a.slot)
  const route = B.ROUTES[project]
  const readArm = () => { try { return JSON.parse(fs.readFileSync(p.arm, 'utf8')) } catch (e) { return null } }

  if (cmd === 'arm') {
    const others = openSlots(a.root, nowMs).filter((x) => x !== a.slot)
    if (others.length) return { status: 'rejected', reason: 'another-slot-open', open: others }
    const bind = a.session !== undefined || a.head !== undefined
    if (cfg.requireBinding && !bind) return { status: 'rejected', reason: 'binding-required' }
    let binding = {}
    if (bind) {
      const rr = resolveRepo(cfg, a, env); if (rr.err) return { status: 'rejected', reason: rr.err }
      const head = gitHead(rr.git, rr.repo); if (!head) return { status: 'rejected', reason: 'repo-head' }
      if (a.head !== head) return { status: 'rejected', reason: 'head-not-current', head } // 승인 HEAD = 지금 저장소의 실제 HEAD
      binding = { sessionId: a.session, commit: a.head, repo: rr.repo }
    }
    const r = S.armSlot(a.root, a.slot, { project, taskId: a.task, approvalRef: a['approval-ref'], windowSec: Number(a['window-sec']), armedAtMs: nowMs, ...binding })
    return r.status === 'armed' ? { status: 'armed', project, route, slot_id: a.slot, task_id: r.rec.task_id, session_id: r.rec.session_id || null, commit: r.rec.commit || null, armed_at: r.rec.armed_at, deadline: r.rec.deadline } : r
  }
  if (cmd === 'publish') {
    const rr = resolveRepo(cfg, a, env); if (rr.err) return { status: 'rejected', reason: rr.err }
    const arm = readArm(); if (!arm) return { status: 'rejected', reason: 'not-armed' }
    if (arm.project !== project) return { status: 'rejected', reason: 'target-mismatch' }
    if (cfg.requireBinding && arm.session_id == null) return { status: 'rejected', reason: 'binding-required' }
    if (arm.repo != null && arm.repo !== rr.repo) return { status: 'rejected', reason: 'repo-mismatch' }
    if (arm.session_id != null && a.session !== arm.session_id) return { status: 'rejected', reason: 'session-mismatch' }
    const head = gitHead(rr.git, rr.repo); if (!head) return { status: 'rejected', reason: 'repo-head' }
    if (a.commit && a.commit !== head) return { status: 'rejected', reason: 'head-mismatch', head }
    if (arm.commit != null && arm.commit !== head) return { status: 'rejected', reason: 'head-mismatch', head }
    if (!a.evidence || a.evidence.length < 1 || a.evidence.length > 5) return { status: 'rejected', reason: 'evidence-count' }
    const pr = B.promoteCompletion({ project, session_id: a.session, task_id: arm.task_id, synthetic: false, commit: head, evidence: a.evidence, at: B.utcNow(nowMs) }, rr.repo, rr.git)
    if (!pr.ok) return { status: 'rejected', reason: pr.reason }
    if (B.validateEvent(pr.event)) return { status: 'rejected', reason: 'event-' + B.validateEvent(pr.event) }
    const r = S.publishToSlot(a.root, a.slot, pr.event, nowMs)
    return r.status === 'published' ? { status: 'published', project, route, slot_id: a.slot, event_id: pr.event.event_id, task_id: arm.task_id, session_id: a.session, commit: head, published_at: B.utcNow(nowMs) } : r
  }
  if (cmd === 'close') {
    const arm = readArm(); if (arm && arm.project !== project) return { status: 'rejected', reason: 'target-mismatch' }
    const r = S.closeSlot(a.root, a.slot, nowMs, a.reason)
    return r.status === 'closed' ? { status: 'closed', project, slot_id: a.slot, closed_at: B.utcNow(nowMs) } : r
  }
  // ---- 읽기 전용 ----
  if (cmd === 'status') {
    const has = (f) => fs.existsSync(f)
    return { status: 'ok', project, route, slot_id: a.slot, armed: has(p.arm), published: has(p.rec), closed: has(p.closed), open_slots: openSlots(a.root, nowMs) }
  }
  // preflight: 워렌 관리 Codex 에 넘길 대기 명령을 절대 경로로 만든다(q8n4 PATH 실패·git PATH 의존 재발 방지).
  const problems = []
  const rr = resolveRepo(cfg, a, env); if (rr.err) problems.push(rr.err)
  const node = nodeCheck(execPath)
  const waiter = path.join(__dirname, 'slot-waiter.cjs')
  const maxSec = a['max-sec'] === undefined ? 150 : Number(a['max-sec'])
  if (!node.absolute) problems.push('node-not-absolute')
  if (!node.executable) problems.push('node-not-executable')
  if (!node.version_ok) problems.push('node-version')
  if (!fs.existsSync(waiter)) problems.push('waiter-missing')
  const head = rr.err ? null : gitHead(rr.git, rr.repo); if (!rr.err && !head) problems.push('repo-head')
  if (!Number.isInteger(maxSec) || maxSec < 1 || maxSec > S.MAX_WAIT_SEC) problems.push('max-sec')
  const arm = readArm()
  if (!arm) problems.push('not-armed')
  else {
    if (arm.project !== project) problems.push('target-mismatch')
    if (cfg.requireBinding && arm.session_id == null) problems.push('binding-required')
    if (arm.repo != null && !rr.err && arm.repo !== rr.repo) problems.push('repo-mismatch')
    if (arm.commit != null && head && arm.commit !== head) problems.push('head-moved')
  }
  const wait_argv = [node.node_path, waiter, 'wait', '--root', a.root, '--slot', a.slot, '--repo', rr.repo || '', '--git', rr.git || '', '--max-sec', String(maxSec)]
  const out = { status: problems.length ? 'rejected' : 'ok', reason: problems.join(',') || null, project, route, ...node, git_path: rr.git || null, repo: rr.repo || null, head, wait_argv }
  // AIV 게시자(Windows 의 AIV Claude 세션)용 좁은 명령: WSL 의 이 CLI publish 하나만, 고정 프로젝트·루트·슬롯·세션·커밋. 증거 한 줄만 채운다.
  if (project === 'AIV') out.publish_argv_windows = ['wsl.exe', '-d', 'Ubuntu', '-u', os.userInfo().username, '--cd', path.resolve(__dirname, '..', '..'), '--', '/usr/bin/env', cfg.enableEnv + '=1', node.node_path, __filename, 'publish', '--project', 'AIV', '--root', a.root, '--slot', a.slot, '--session', (arm && arm.session_id) || '<SESSION>', '--commit', (arm && arm.commit) || '<HEAD>', '--evidence', '<EVIDENCE_ONE_LINE>']
  return out
}

module.exports = { run, parseArgs, openSlots, resolveRepo, PROJECTS, DEFAULT_PROJECT, ENABLE_ENV }

if (require.main === module) {
  let res
  try { res = run(process.argv.slice(2), process.env, Date.now(), process.execPath) } catch (e) { res = { status: 'rejected', reason: 'error-' + String(e.message).slice(0, 40) } }
  console.log(JSON.stringify(res))
  process.exitCode = ['armed', 'published', 'closed', 'ok'].includes(res.status) ? 0 : ['disabled', 'usage'].includes(res.status) ? 2 : 4
}
