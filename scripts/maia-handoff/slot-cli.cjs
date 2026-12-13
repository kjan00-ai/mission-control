#!/usr/bin/env node
// MC 단일 슬롯 적용용 로컬 명령 (런북: docs/multiagent/runbooks/2026-12-13-mc-slot-apply-runbook.md).
// - 기본 꺼짐: 쓰기 명령(arm·publish·close)은 MAIA_MC_SLOT_ENABLE=1 일 때만 동작한다. 꺼져 있으면 아무 파일도 만들지 않는다.
// - MC 전용: project 는 고정 MC(인자로 바꿀 수 없음). 한 루트에 열린 슬롯은 하나뿐(다른 슬롯이 열려 있으면 arm 거부).
// - 읽기 전용: preflight·status 는 파일을 만들거나 고치지 않는다. 대기(wait)는 slot-waiter.cjs 가 맡는다.
// - 외부 통신·전역 훅·스케줄러·설치 없음. git 은 로컬 읽기(rev-parse·cat-file)만.
//
// node slot-cli.cjs arm      --root <abs> --slot <MC-SLOT-..> --task <id> --window-sec <≤180> --approval-ref <mock-..>
// node slot-cli.cjs publish  --root <abs> --slot <..> --repo <abs git dir> --session <uuid> --evidence "<한 줄>" [--evidence ..] [--commit <sha>]
// node slot-cli.cjs close    --root <abs> --slot <..> --reason <kebab>
// node slot-cli.cjs preflight --root <abs> --slot <..> --repo <abs git dir> [--max-sec 150]   (읽기 전용: 절대 Node 경로·대기 명령)
// node slot-cli.cjs status   --root <abs> --slot <..>                                       (읽기 전용)
// 출력: JSON 한 줄. 종료 코드 0=성공(armed/published/closed/ok), 2=꺼짐·사용법, 4=거부.
'use strict'
const fs = require('fs')
const path = require('path')
const { spawnSync } = require('child_process')
const B = require('./handoff-bus.cjs')
const S = require('./slot-waiter.cjs')

const PROJECT = 'MC'
const ENABLE_ENV = 'MAIA_MC_SLOT_ENABLE'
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
    const m = /^(MC-SLOT-[0-9]{8}-[a-z0-9]{4,12})\.arm\.json$/.exec(n); if (!m) continue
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
function gitHead(repo) {
  const r = spawnSync('git', ['-C', repo, 'rev-parse', '--verify', 'HEAD^{commit}'], { encoding: 'utf8' })
  return r.status === 0 ? r.stdout.trim() : null
}

function nodeCheck(execPath) {
  const major = Number(process.versions.node.split('.')[0])
  let executable = false; try { fs.accessSync(execPath, fs.constants.X_OK); executable = fs.statSync(execPath).isFile() } catch (e) {}
  return { node_path: execPath, absolute: path.isAbsolute(execPath), executable, version: process.versions.node, version_ok: major >= MIN_NODE_MAJOR }
}

function run(argv, env, nowMs, execPath) {
  let a; try { a = parseArgs(argv) } catch (e) { return { status: 'usage', reason: e.message } }
  const cmd = a._[0]
  const writeCmd = ['arm', 'publish', 'close'].includes(cmd)
  if (!writeCmd && !['preflight', 'status'].includes(cmd)) return { status: 'usage', reason: 'command' }
  if (writeCmd && env[ENABLE_ENV] !== '1') return { status: 'disabled', reason: ENABLE_ENV + '!=1' }
  if (!absDir(a.root)) return { status: 'rejected', reason: 'root-not-absolute' }
  if (!S.SLOT_RE.test(a.slot || '')) return { status: 'rejected', reason: 'slot-id' }
  const p = S.slotPaths(a.root, a.slot)

  if (cmd === 'arm') {
    if (a.project && a.project !== PROJECT) return { status: 'rejected', reason: 'mc-only' }
    const others = openSlots(a.root, nowMs).filter((x) => x !== a.slot)
    if (others.length) return { status: 'rejected', reason: 'another-slot-open', open: others }
    const r = S.armSlot(a.root, a.slot, { project: PROJECT, taskId: a.task, approvalRef: a['approval-ref'], windowSec: Number(a['window-sec']), armedAtMs: nowMs })
    return r.status === 'armed' ? { status: 'armed', slot_id: a.slot, task_id: r.rec.task_id, armed_at: r.rec.armed_at, deadline: r.rec.deadline } : r
  }
  if (cmd === 'publish') {
    if (!absDir(a.repo)) return { status: 'rejected', reason: 'repo-not-absolute' }
    let arm; try { arm = JSON.parse(fs.readFileSync(p.arm, 'utf8')) } catch (e) { return { status: 'rejected', reason: 'not-armed' } }
    const head = gitHead(a.repo); if (!head) return { status: 'rejected', reason: 'repo-head' }
    if (a.commit && a.commit !== head) return { status: 'rejected', reason: 'head-mismatch', head }
    if (!a.evidence || a.evidence.length < 1 || a.evidence.length > 5) return { status: 'rejected', reason: 'evidence-count' }
    const pr = B.promoteCompletion({ project: PROJECT, session_id: a.session, task_id: arm.task_id, synthetic: false, commit: head, evidence: a.evidence }, a.repo)
    if (!pr.ok) return { status: 'rejected', reason: pr.reason }
    if (B.validateEvent(pr.event)) return { status: 'rejected', reason: 'event-' + B.validateEvent(pr.event) }
    const r = S.publishToSlot(a.root, a.slot, pr.event, nowMs)
    return r.status === 'published' ? { status: 'published', slot_id: a.slot, event_id: pr.event.event_id, task_id: arm.task_id, commit: head, published_at: B.utcNow(nowMs) } : r
  }
  if (cmd === 'close') {
    const r = S.closeSlot(a.root, a.slot, nowMs, a.reason)
    return r.status === 'closed' ? { status: 'closed', slot_id: a.slot, closed_at: B.utcNow(nowMs) } : r
  }
  // ---- 읽기 전용 ----
  if (cmd === 'status') {
    const has = (f) => fs.existsSync(f)
    return { status: 'ok', slot_id: a.slot, armed: has(p.arm), published: has(p.rec), closed: has(p.closed), open_slots: openSlots(a.root, nowMs) }
  }
  // preflight: 워렌 관리 Codex 에 넘길 대기 명령을 절대 경로로 만든다(q8n4 첫 시도의 PATH 실패 재발 방지).
  if (!absDir(a.repo)) return { status: 'rejected', reason: 'repo-not-absolute' }
  const node = nodeCheck(execPath)
  const waiter = path.join(__dirname, 'slot-waiter.cjs')
  const maxSec = a['max-sec'] === undefined ? 150 : Number(a['max-sec'])
  const problems = []
  if (!node.absolute) problems.push('node-not-absolute')
  if (!node.executable) problems.push('node-not-executable')
  if (!node.version_ok) problems.push('node-version')
  if (!fs.existsSync(waiter)) problems.push('waiter-missing')
  const git = findGit(env); if (!git) problems.push('git-not-found')
  if (!gitHead(a.repo)) problems.push('repo-head')
  if (!Number.isInteger(maxSec) || maxSec < 1 || maxSec > S.MAX_WAIT_SEC) problems.push('max-sec')
  if (!fs.existsSync(p.arm)) problems.push('not-armed')
  const wait_argv = [node.node_path, waiter, 'wait', '--root', a.root, '--slot', a.slot, '--repo', a.repo, '--git', git || '', '--max-sec', String(maxSec)]
  return { status: problems.length ? 'rejected' : 'ok', reason: problems.join(',') || null, ...node, git_path: git, wait_argv }
}

module.exports = { run, parseArgs, openSlots, ENABLE_ENV, PROJECT }

if (require.main === module) {
  let res
  try { res = run(process.argv.slice(2), process.env, Date.now(), process.execPath) } catch (e) { res = { status: 'rejected', reason: 'error-' + String(e.message).slice(0, 40) } }
  console.log(JSON.stringify(res))
  process.exitCode = ['armed', 'published', 'closed', 'ok'].includes(res.status) ? 0 : ['disabled', 'usage'].includes(res.status) ? 2 : 4
}
