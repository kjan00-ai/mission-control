'use strict'
// MC-DOC-ONE-CAND-2234 — MC 내부 문서 작성 1건(후보·라이브러리 전용). 사전에 고정된 단 하나의 문서 작업을, 승인자 신뢰키로 검증되는 단건 서명이 있을 때만
//   선행 작업의 실제 완료 뒤 같은 MC_DESKTOP 세션에 1회 전달하고, 실제 착수와 파일 완성을 각각 검증한다.
//
// 믿는 입력(계약):
//   - trust {key,fpr}: 호출자가 기동 때 고정해 넘기는 승인자 공개키. 이 모듈은 그 키를 쥔 사람이 대표님인지 증명하지 않는다(키 보관·서명 주체는 미연결).
//   - repo: 호출자가 고정해 넘기는 MC 저장소 절대 경로(서명된 repo 와 realpath 가 같아야 함).
//   - target {session_id}: 호출자가 확인한 "지금 살아 있는 MC_DESKTOP" 세션. 이 모듈은 프로세스를 확인하지 않는다(채널 서버 연결은 미연결).
//   - deliver(text): 호출자가 주입하는 1회 전달 함수. 이 모듈은 네트워크·프로세스·채널을 직접 건드리지 않는다.
//   - l2Pass({request_id,file_sha}): require-l2 일 때만 쓰는 주입 판정. 없으면 완료는 영원히 awaiting-l2(운영 L2 영수증 연결은 미연결).
// 하지 않는 것: 임의 프롬프트·경로·명령 수용(전달 문구는 고정 사양 + ID·nonce·고정 경로로만 만든다), 키 생성·발급, CLI, 설정 변경, 재전달.
// mock 승인과 분리: next-link/handoff-bus 의 mock- 승인·visible 승인·연결 서명은 읽지 않는다. 별도 스키마·서명 도메인·폴더·ID 이름공간(MC-DOC-…).
const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const { spawnSync } = require('child_process')
const L = require('./live-runner.cjs')
const C = require('./channel-delivery.cjs')
const B = require('./handoff-bus.cjs')
const LA = require('./local-auto.cjs')
const PX = require('../mc-channel-proof/adapter.cjs')

// ---- 고정 사양: 경로(프로젝트)마다 단 하나의 문서 작업 ----
// MAIA-ALLROUTES-2310: 사양은 활성 경로(route-profile)에서만 정해진다. 경로마다 주제·산출 폴더가 고정표에 있고, 표에 없는 경로는 사양이 없다(적재 실패).
//   MC 값은 이전 후보와 바이트 동일(같은 SPEC_SHA). 서명에 project·route·spec_sha 가 들어가므로 한 프로젝트의 승인을 다른 프로젝트에서 쓸 수 없다.
const RP = require('./route-profile.cjs').active
const DOC_TABLE = Object.freeze({
  MC_DESKTOP: { subject: 'MC 다음 작업 연결 현황 — 채널 연결 원장(approvals/links)·기존 다음 작업 기록(handoff-bus NEXT_TASK)·승인 원장의 연결 상태와 빠진 지점을 저장소 안 문서만 읽고 정리', out_dir_rel: 'docs/multiagent/reports/doc-one' },
  AIV_DESKTOP: { subject: 'AIV 저장소 문서 현황 — 저장소 안 문서만 읽고 docs 구성과 최신 인수인계·작업 지시 문서의 위치를 정리', out_dir_rel: 'docs/maia/doc-one' },
  MD_DESKTOP: { subject: 'MD 저장소 문서 현황 — 저장소 안 문서만 읽고 docs 구성과 최신 인수인계·작업 지시 문서의 위치를 정리', out_dir_rel: 'docs/maia/doc-one' },
  BC_DESKTOP: { subject: 'BC 저장소 문서 현황 — 저장소 안 문서만 읽고 docs 구성과 최신 인수인계·작업 지시 문서의 위치를 정리', out_dir_rel: 'docs/maia/doc-one' },
  MC_WIN: { subject: 'MC 다음 작업 연결 현황 — 채널 연결 원장(approvals/links)·기존 다음 작업 기록(handoff-bus NEXT_TASK)·승인 원장의 연결 상태와 빠진 지점을 저장소 안 문서만 읽고 정리', out_dir_rel: 'docs/multiagent/reports/doc-one' },
  SF_DESKTOP: { subject: 'SF 저장소 문서 현황 — 저장소 안 문서만 읽고 docs 구성과 최신 인수인계·작업 지시 문서의 위치를 정리', out_dir_rel: 'docs/maia/doc-one' },
})
function specFor(rp) {
  const t = DOC_TABLE[rp.route]; if (!t) throw new Error('doc-one-route-unknown:' + String(rp.route).slice(0, 32))
  return Object.freeze({ kind: rp.project.toLowerCase() + '-doc-one-v1', project: rp.project, route: rp.route, subject: t.subject, out_dir_rel: t.out_dir_rel, tools: Object.freeze(['Read', 'Glob', 'Grep', 'Write']), max_bytes: 64 * 1024 })
}
const specSha = (sp) => crypto.createHash('sha256').update(JSON.stringify({ domain: 'maia.mc-doc-one-spec.v1', v: Object.keys(sp).sort().map((k) => [k, sp[k]]) })).digest('hex')
const idReFor = (project) => new RegExp('^' + project + '-DOC-\\d{8}T\\d{6}-[0-9a-f]{6}$') // 읽기 큐(MC-LIVE)·다른 프로젝트와 다른 이름공간
const SPEC = specFor(RP)
const SPEC_SHA = specSha(SPEC)
const APP_SCHEMA = 'maia.mc-doc-one-approval.v1'
const APP_FIELDS = Object.freeze(['approved_at', 'expires_at', 'key_fpr', 'kind', 'l2_policy', 'nonce', 'output_rel', 'predecessor_task_id', 'project', 'repo', 'request_id', 'route', 'schema', 'session_id', 'sig', 'spec_sha', 'text_sha'])
const L2_POLICIES = Object.freeze(['none', 'require-l2'])
const ID_RE = idReFor(SPEC.project)
const NONCE_RE = /^[0-9a-f]{12}$/
const LIMITS = Object.freeze({ MAX_TTL_MS: 4 * 3600 * 1000, FUTURE_TOL_MS: 60 * 1000, DISPATCH_WINDOW_MS: 30 * 60 * 1000, START_WINDOW_MS: 15 * 60 * 1000, MAX_APPROVALS: 20, MAX_APP_BYTES: 4096 })
const iso = (ms) => new Date(ms).toISOString()
const ts = (x) => (typeof x === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(x) ? Date.parse(x) : NaN)
const isObj = (x) => !!x && typeof x === 'object' && !Array.isArray(x)
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex')
const outputRelFor = (id, sp) => (sp || SPEC).out_dir_rel + '/' + id + '.md'
const handoffMarker = (id, nonce) => `MAIA-DOC-HANDOFF ${id} ${nonce}`
const doneLine = (id, nonce) => `MAIA-DONE ${id} ${nonce} PASS`
const docEndLine = (id, nonce) => `MAIA-DOC-END ${id} ${nonce}`

// 전달 문구: 고정 사양 + ID·nonce·고정 경로만. 자유 문장 입력 없음.
function renderText(id, nonce, sp) {
  sp = sp || SPEC; const out = outputRelFor(id, sp)
  return [`[워렌 배정] ${id}`, handoffMarker(id, nonce),
    `사전 서명된 ${sp.project} 문서 작성 1건(${sp.kind})입니다. 새 파일 ${out} 하나만 Write 로 만드세요. 다른 파일 생성·수정, 명령 실행 금지. Read/Glob/Grep 은 이 저장소 안에서만.`,
    `내용: ${sp.subject}`,
    `파일 첫 줄은 "# ${id}", 파일 마지막 줄은 "${docEndLine(id, nonce)}".`,
    `응답 마지막 줄은 정확히 "${doneLine(id, nonce)}".`].join('\n')
}
const appPayload = (a) => Buffer.from(JSON.stringify({ domain: 'maia.mc-doc-one-sig.v1', v: APP_FIELDS.filter((f) => f !== 'sig').map((f) => [f, a[f]]) }), 'utf8')
const appSha = (a) => sha(JSON.stringify({ domain: 'maia.mc-doc-one-digest.v1', v: APP_FIELDS.map((f) => [f, a[f]]) }))

const dpaths = (base) => { const d = path.join(base, 'doc-one'); return { fired: path.join(d, 'fired'), sent: path.join(d, 'sent'), starts: path.join(d, 'starts'), completions: path.join(d, 'completions'), stops: path.join(d, 'stops') } }
const appDir = (approvalDir) => path.join(approvalDir, 'doc-one')
const realOr = (p) => { try { return fs.realpathSync(p) } catch (e) { return null } }
const readJ = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')) } catch (e) { return null } }

// 발급(라이브러리 전용, 개인키 파일을 읽는 CLI 없음). 서명키 공개부 지문 = 고정 신뢰 지문이어야 한다.
function signApproval(f, signKey, trust) {
  if (!trust || !trust.fpr || C.spkiFpr(crypto.createPublicKey(signKey)) !== trust.fpr) throw new Error('signer-not-pinned')
  const a = { schema: APP_SCHEMA, kind: SPEC.kind, project: SPEC.project, route: SPEC.route, spec_sha: SPEC_SHA, l2_policy: 'none', ...f, key_fpr: trust.fpr }
  a.output_rel = outputRelFor(a.request_id)
  a.text_sha = sha(renderText(a.request_id, a.nonce))
  a.sig = crypto.sign(null, appPayload(a), signKey).toString('base64')
  return a
}

// 단건 승인 검증: { app } | { reason, permanent }
function readApproval(o, id, nowMs) {
  const bad = (reason, permanent) => ({ reason, permanent: permanent !== false })
  const r0 = C.readTrusted(path.join(appDir(o.approvalDir), id + '.json'), LIMITS.MAX_APP_BYTES)
  if (r0.missing) return bad('approval-missing')
  let a = null; if (!r0.err) try { a = JSON.parse(r0.raw) } catch (e) { a = null }
  if (!isObj(a) || Object.keys(a).sort().join() !== APP_FIELDS.join() || a.schema !== APP_SCHEMA || a.request_id !== id) return bad('approval-invalid') // mock·visible·link 형식은 여기서 탈락
  if (typeof a.sig !== 'string' || !/^[A-Za-z0-9+/]{86}==$/.test(a.sig)) return bad('approval-invalid')
  if (!isObj(o.trust) || !o.trust.key || a.key_fpr !== o.trust.fpr) return bad('approval-key-untrusted')
  let ok = false; try { ok = crypto.verify(null, appPayload(a), o.trust.key, Buffer.from(a.sig, 'base64')) } catch (e) { ok = false }
  if (!ok) return bad('approval-sig-invalid')
  if (a.kind !== SPEC.kind || a.spec_sha !== SPEC_SHA || a.project !== SPEC.project || a.route !== SPEC.route) return bad('approval-spec-mismatch')
  if (!NONCE_RE.test(a.nonce) || a.output_rel !== outputRelFor(id) || a.text_sha !== sha(renderText(id, a.nonce))) return bad('approval-content-mismatch')
  if (!L2_POLICIES.includes(a.l2_policy)) return bad('approval-invalid')
  if (!B.RE.task.test(a.predecessor_task_id) || a.predecessor_task_id === id || !B.RE.session.test(a.session_id)) return bad('approval-invalid')
  const rr = realOr(o.repo); if (!rr || !RP.P.isAbsolute(a.repo) || !RP.samePath(realOr(a.repo), rr)) return bad('approval-repo-mismatch')
  const ap = ts(a.approved_at); const ex = ts(a.expires_at)
  if (!Number.isFinite(ap) || !Number.isFinite(ex) || ex <= ap || ex - ap > LIMITS.MAX_TTL_MS) return bad('approval-time')
  if (ap > nowMs + LIMITS.FUTURE_TOL_MS) return bad('approval-not-yet', false)
  if (nowMs >= ex) return bad('approval-expired')
  return { app: a }
}

const stopRec = (o, id, reason, nowMs, extra) => { const w = L.createDurable(path.join(dpaths(o.base).stops, id + '.json'), { request_id: id, reason, at: iso(nowMs), ...(extra || {}) }); return { request_id: id, reason, ...(w.ok ? {} : { record: 'unwritable' }) } }
// 저장소 상태 지문: 추적 변경 + 미추적 파일 전부(무시 파일 제외). 실패 = null
function repoState(repo) {
  const r = spawnSync('git', ['-C', repo, 'status', '--porcelain=v1', '-z', '--untracked-files=all'], { encoding: 'utf8' })
  return r.status === 0 ? r.stdout.split('\0').filter(Boolean).sort() : null
}

// ---- 착수·완료 판정 (전달 뒤, 같은 세션 트랜스크립트) ----
// 경계: 전달 레코드 다음부터 그 턴 끝까지 모든 도구 호출이 사양 도구이고, Write 는 정확히 고정 경로 1회, 읽기 도구는 저장소 안.
// 경로 규칙은 활성 경로의 플랫폼을 따른다(win32 = 대소문자 무시·드라이브 절대 경로만·UNC/장치/ADS/'..'/금지 문자 거부). rp 는 시험 주입용.
function inRepoFor(rp, repoReal) {
  return (p) => {
    if (typeof p !== 'string' || !rp.P.isAbsolute(p) || p.split(/[\\/]/).includes('..')) return false
    if (rp.win && (!/^[A-Za-z]:[\\/]/.test(p) || p.indexOf(':', 2) >= 0 || /[*?"<>|\u0000-\u001f]/.test(p))) return false
    return rp.inside(rp.P.normalize(p), repoReal)
  }
}
function toolInBoundary(u, outAbs, repoReal, rp) {
  rp = rp || RP; const sp = rp === RP ? SPEC : specFor(rp)
  const i = isObj(u.input) ? u.input : null
  if (!sp.tools.includes(u.name) || !i) return false
  const inRepo = inRepoFor(rp, repoReal)
  if (u.name === 'Write') return inRepo(i.file_path) && rp.samePath(i.file_path, outAbs)
  if (u.name === 'Read') return inRepo(i.file_path)
  return i.path == null ? true : inRepo(i.path) // Glob·Grep: 경로 없음 = 세션 cwd(호출자가 확인한 작업 폴더)
}
const TURN_END = (e) => e.type === 'system' && e.subtype === 'stop_hook_summary' && e.preventedContinuation !== true
function scanTurn(es, from, app, outAbs, repoReal, rp) { // rp: 위임 세션 플랫폼의 경로 규칙(관리기가 다른 플랫폼에서 판정할 때). 생략 = 현재 플랫폼
  const ids = new Map(); let first = null; const writes = []; let end = null
  for (let j = from; j < es.length; j++) {
    const e = es[j]; if (e.isSidechain) continue
    if (PX.isOwnerPrompt(e)) return { stop: 'owner-intervened' }
    if (TURN_END(e)) { end = j; break }
    if (!isObj(e.message) || !Array.isArray(e.message.content)) continue
    if (e.type === 'assistant') {
      for (const x of e.message.content) {
        if (!x || x.type !== 'tool_use') continue
        if (typeof x.id !== 'string' || !x.id || ids.has(x.id)) return { fail: 'tool-use-invalid' }
        if (!toolInBoundary(x, outAbs, repoReal, rp)) return { fail: 'out-of-boundary:' + String(x.name).slice(0, 30) }
        ids.set(x.id, { u: x, e, results: [] })
        if (!first) first = x.id
        if (x.name === 'Write') writes.push(x.id)
      }
    } else if (e.type === 'user') {
      for (const c of e.message.content) {
        if (!c || c.type !== 'tool_result') continue
        const t = ids.get(c.tool_use_id); if (!t) return { fail: 'tool-result-unlinked' }
        t.results.push({ c, e })
      }
    }
  }
  // 무결성(코드 L2 r2): 모든 도구 호출의 결과는 최대 1건 — 첫 도구만이 아니다
  for (const t of ids.values()) if (t.results.length > 1) return { fail: 'tool-result-duplicate' }
  const out = { first: null, end, writes }
  if (first) { const t = ids.get(first); if (t.results.length > 1) return { fail: 'tool-result-duplicate' }; if (t.results.length === 1) out.first = C.toolResultOk(t.results[0].c).ok ? { t, ok: true } : { fail: 'first-tool-error' } }
  if (out.first && out.first.fail) return { fail: out.first.fail }
  if (writes.length > 1) return { ...out, fail: 'write-duplicate' } // Write 1회 계약 위반은 완료 표지 여부와 무관(코드 L2 r2)
  if (end == null) return out
  // 턴 끝: 최종 end_turn 마지막 줄 = 완료 표지, Write 정확히 1회·성공
  let last = null; for (let j = end - 1; j >= from; j--) { const e = es[j]; if (e.type === 'assistant' && !e.isSidechain && isObj(e.message)) { last = e; break } }
  const text = last && Array.isArray(last.message.content) ? last.message.content.filter((x) => x && x.type === 'text').map((x) => x.text).join('\n') : ''
  const ll = text.split('\n').map((x) => x.trim()).filter(Boolean)
  if (!last || last.message.stop_reason !== 'end_turn' || ll[ll.length - 1] !== doneLine(app.request_id, app.nonce)) return { ...out, fail: 'done-line-missing' }
  if (writes.length !== 1) return { ...out, fail: writes.length ? 'write-duplicate' : 'write-missing' }
  const w = ids.get(writes[0]); if (w.results.length !== 1 || !C.toolResultOk(w.results[0].c).ok) return { ...out, fail: 'write-not-ok' }
  out.write = w.u; out.lastAt = last.timestamp
  return out
}
// 파일 실물: 고정 경로 정규 파일(링크·경로 우회 없음)·크기·첫/끝 줄·Write 내용과 바이트 동일
function checkFile(app, outAbs, repoReal, write) {
  let st; try { st = fs.lstatSync(outAbs) } catch (e) { return 'file-missing' }
  if (!st.isFile() || st.isSymbolicLink()) return 'file-not-regular'
  if (!RP.samePath(realOr(outAbs), RP.P.join(repoReal, app.output_rel))) return 'file-path-escaped'
  if (st.size > SPEC.max_bytes || st.size === 0) return 'file-size'
  const buf = fs.readFileSync(outAbs); const text = buf.toString('utf8')
  const ls = text.split('\n').map((x) => x.replace(/\r$/, '')).filter((x) => x.trim() !== '')
  if (ls[0] !== '# ' + app.request_id || ls[ls.length - 1] !== docEndLine(app.request_id, app.nonce)) return 'file-content-contract'
  if (!isObj(write.input) || typeof write.input.content !== 'string' || sha(write.input.content) !== sha(text)) return 'file-differs-from-write'
  return null
}

// ---- MC-DOC-ONE-HARDEN-2247 ----
// 결정 원장: doc-one/fired/<ID>.json 하나가 "발송" 과 "철회" 의 유일한 배타 결정이다(decision: 'fire' | 'revoked'). 둘 중 먼저 만든 쪽만 성공한다.
// 발송 진행 중: 결정에 deliver_by(실시간 기한)를 적고, 그 전까지 전달 기록이 없어도 '전달 중' 으로 본다(재기동 손실로 오판 안 함). 기한 뒤 = 전달 미확인 정지(재전달 0).
// 교차 종류: 같은 base 의 가시 읽기 큐(활성 계획·닫히지 않은 local-auto 발사)가 열려 있으면 보류. 결정 뒤 다시 확인해 열려 있으면 전달 없이 정지.
//   반대 방향은 local-auto.linkedSelect 가 openTask 로 확인한다(앞·뒤 두 번). 동시에 겹치면 둘 다 멈출 수는 있어도 둘 다 보내지는 않는다.
// 경계 활성 증거: 발송 전 hookSettings 에 고정 명령의 PreToolUse 훅이 등록돼 있고, 훅 파일 해시가 고정값이며, 그 명령을 실제로 실행한 탐침이
//   경계 밖(Bash)은 거부·경계 안(저장소 Read)은 허용해야 한다. 하나라도 아니면 기록 없이 보류.
const H = require('./visible-handoff.cjs')
const A = require('./autopilot.cjs')
const GATE_SCRIPT = path.join(__dirname, 'doc-one-gate.cjs')
const DELIVER_TIMEOUT_MS = 30 * 1000 // 실시간(벽시계). 주입 now 와 무관
const fileSha = (f) => { try { return sha(fs.readFileSync(f)) } catch (e) { return null } }
const GATE_SHA = fileSha(GATE_SCRIPT) // 모듈 적재 시 고정

// 열린 단건 작업: { id } | { none:true } | { err }
function openTask(base) {
  const dp = dpaths(base); let names
  try { names = fs.readdirSync(dp.fired).filter((n) => n.endsWith('.json')).sort() } catch (e) { return e.code === 'ENOENT' ? { none: true } : { err: 'state-unknown' } }
  for (const n of names) {
    const d = readJ(path.join(dp.fired, n)); if (!d || (d.decision !== 'fire' && d.decision !== 'revoked')) return { err: 'state-unknown' }
    if (d.decision === 'revoked') continue
    const pr = [path.join(dp.completions, n), path.join(dp.stops, n)].map(L.probe); if (pr.includes(null)) return { err: 'state-unknown' }
    if (!pr.some(Boolean)) return { id: n.slice(0, -5), rec: d }
  }
  return { none: true }
}
// 가시 읽기 큐 쪽이 열려 있는가: true / false / null(판정 불가)
function visibleBusy(base) {
  const ap = C.activePlan(base); if (ap.reason) return null; if (ap.plan) return true
  const fd = LA.apaths(base).fired; let names
  try { names = fs.readdirSync(fd).filter((n) => n.endsWith('.json')) } catch (e) { return e.code === 'ENOENT' ? false : null }
  const hp = H.hpaths(base)
  for (const n of names) {
    const pr = [path.join(C.vpaths(base).completions, n), path.join(LA.apaths(base).stops, n), path.join(hp.hholds, n)].map(L.probe)
    if (pr.includes(null)) return null
    if (!pr.some(Boolean)) return true
  }
  return false
}

// 훅 명령: node 실행 파일을 절대 경로로 고정(PATH 비의존). posix = sh 따옴표(JSON), win32 = cmd 큰따옴표(값에 " 금지).
//   ★ win32 에서 Claude Code 가 훅 명령을 어떤 셸(cmd·Git Bash)로 실행하는지는 미실측 — 등록 전 실측 필요.
// a4 = { exDir, approvalDir } 이면 v2 판정표(§2.5A-F) 모드 — 인자가 명령 문자열에 들어가므로 등록 검사도 같은 a4 로 만든 명령과 대조한다.
function gateCommand(base, repoReal, rp, nodeExe, gateScript, a4) {
  rp = rp || RP; const parts = [nodeExe || process.execPath, gateScript || GATE_SCRIPT, '--base', base, '--repo', repoReal, ...(a4 ? ['--a4', a4.exDir, '--appr', a4.approvalDir] : [])]
  if (!rp.win) return parts.map((x) => JSON.stringify(x)).join(' ')
  if (parts.some((x) => /["%\r\n]/.test(x))) throw new Error('gate-command-unquotable')
  return parts.map((x) => (x.startsWith('--') ? x : '"' + x + '"')).join(' ')
}
function runGate(cmd, payload, probeId) {
  const opt = { input: JSON.stringify({ session_id: 'maia-boundary-probe', ...payload }), encoding: 'utf8', timeout: 10000, env: { ...process.env, MAIA_DOC_ONE_PROBE: probeId || '' }, windowsHide: true }
  const r = RP.win ? spawnSync(cmd, { ...opt, shell: true }) : spawnSync('/bin/sh', ['-c', cmd], opt)
  return r.status
}
// 고정 명령이 전체 matcher('*'·''·없음)로 PreToolUse 에 등록돼 있는가 — 경계 증거와 설정 파일 선택이 같은 조건을 쓴다
function gateRegistered(s, cmd) {
  return isObj(s) && isObj(s.hooks) && Array.isArray(s.hooks.PreToolUse) && s.hooks.PreToolUse.some((m) => isObj(m) && (m.matcher === '*' || m.matcher === '' || m.matcher == null) && Array.isArray(m.hooks) && m.hooks.some((h) => isObj(h) && h.type === 'command' && h.command === cmd))
}
// 경계 활성 증거: { ok:true } | { reason }
function boundaryEvidence(o, id, repoReal) {
  if (typeof o.hookSettings !== 'string' || !RP.P.isAbsolute(o.hookSettings)) return { reason: 'boundary-settings-missing' }
  const s = readJ(o.hookSettings); if (!isObj(s) || !isObj(s.hooks) || !Array.isArray(s.hooks.PreToolUse)) return { reason: 'boundary-not-registered' }
  const cmd = gateCommand(o.base, repoReal, undefined, undefined, undefined, o.a4 ? { exDir: o.a4.exDir, approvalDir: o.approvalDir } : undefined)
  if (!gateRegistered(s, cmd)) return { reason: 'boundary-not-registered' }
  if (!GATE_SHA || fileSha(GATE_SCRIPT) !== GATE_SHA) return { reason: 'boundary-gate-changed' }
  if (runGate(cmd, { tool_name: 'Bash', tool_input: { command: 'true' } }, id) !== 2) return { reason: 'boundary-probe-not-denied' }
  if (runGate(cmd, { tool_name: 'Read', tool_input: { file_path: RP.P.join(repoReal, 'README.md') } }, id) !== 0) return { reason: 'boundary-probe-not-allowed' }
  return { ok: true }
}

// ---- tick: (1) 열린 작업 판정 (2) 없으면 승인된 1건 전달 ----
// o: { base, approvalDir, trust, repo, target:{session_id}, txDir, hookSettings, deliver(text,id)->{ok}, now(), l2Pass? }
async function tick(o) {
  const nowMs = o.now ? o.now() : Date.now(); const dp = dpaths(o.base)
  const repoReal = realOr(o.repo); if (!repoReal) return { status: 'held', reason: 'repo-unreadable' }
  // (1) 결정 원장: 철회는 정지로 닫고, 열린 발송이 있으면 새 전달 없음(단건)
  let fired; try { fired = fs.readdirSync(dp.fired).filter((n) => n.endsWith('.json')).sort() } catch (e) { if (e.code !== 'ENOENT') return { status: 'held', reason: 'state-unreadable' }; fired = [] }
  for (const n of fired) {
    const id = n.slice(0, -5)
    const done = [path.join(dp.completions, n), path.join(dp.stops, n)].map(L.probe); if (done.includes(null)) return { status: 'held', reason: 'state-unknown', request_id: id }
    if (done.some(Boolean)) continue
    const d = readJ(path.join(dp.fired, n)); if (!d) return { status: 'held', reason: 'state-unknown', request_id: id }
    if (d.decision === 'revoked') { stopRec(o, id, 'revoked', nowMs); continue }
    if (d.decision !== 'fire') return { status: 'held', reason: 'state-unknown', request_id: id }
    return verifyProgress(o, id, nowMs, repoReal, d)
  }
  // (2) 새 전달 후보
  const V2 = o.v2 != null // v2(사양 v0.6 §2.11): 위임서·철회·승인 v2 검증 + 선행 완료 결합 + 승인 기산 전달 창. 승인 폴더도 분리(doc-one-v2).
  let names; try { names = fs.readdirSync(V2 ? appDirV2(o.approvalDir) : appDir(o.approvalDir)).filter((n) => n.endsWith('.json')).sort() } catch (e) { return { status: 'idle', reason: 'no-approval' } }
  if (names.length > LIMITS.MAX_APPROVALS) return { status: 'held', reason: 'approvals-overfull' }
  const skipped = []
  for (const n of names) {
    const id = n.slice(0, -5); if (!ID_RE.test(id)) continue
    const pr = [dp.stops, dp.completions, dp.fired].map((d) => L.probe(path.join(d, n))); if (pr.includes(null)) return { status: 'held', reason: 'state-unknown', request_id: id }
    if (pr.some(Boolean)) continue // 정지·완료·결정(발송 또는 철회) 있음
    const r = V2 ? readApprovalV2(o, id, nowMs) : readApproval(o, id, nowMs)
    if (r.reason) { if (r.permanent) skipped.push(stopRec(o, id, r.reason, nowMs)); else skipped.push({ request_id: id, reason: r.reason, wait: true }); continue }
    const a = r.app
    if (!o.target || a.session_id !== o.target.session_id) { skipped.push(stopRec(o, id, 'session-mismatch', nowMs)); continue } // 낡은 세션·재시작
    const outAbs = RP.P.join(repoReal, a.output_rel)
    const ex = L.probe(outAbs); if (ex === null) return { status: 'held', reason: 'state-unknown', request_id: id }
    if (ex) { skipped.push(stopRec(o, id, 'output-exists', nowMs)); continue } // 신규 산출물만
    const tx = H.readTranscript(path.join(o.txDir, a.session_id + '.jsonl')); if (tx.err) return { status: 'held', reason: tx.err, request_id: id }
    const tf = C.verifyTargetFresh(tx.entries, { session_id: a.session_id, route: SPEC.route }); if (tf) return { status: 'held', reason: tf, request_id: id }
    const es = tx.entries.filter((e) => e.sessionId === a.session_id)
    const pe = V2 ? predecessorBound(es, a, repoReal, { dv: r.dv, exDir: o.a4 && o.a4.exDir }) : LA.predecessorEnd(es, { predecessor_task_id: a.predecessor_task_id, approved_at: a.approved_at }, a.session_id, [repoReal])
    if (pe.wait) { skipped.push({ request_id: id, reason: pe.wait, wait: true }); continue }
    if (pe.stop) { skipped.push(stopRec(o, id, pe.stop, nowMs)); continue }
    if (es.slice(pe.idx + 1).some((e) => PX.isOwnerPrompt(e))) { skipped.push(stopRec(o, id, 'owner-intervened', nowMs, { completed_at: pe.at })); continue }
    // 전달 창: v1 = 완료 기산 30분, v2 = 승인 기산 20분(§2.11-4, 발급 10분과 합계 30분)
    if (V2 ? nowMs - Date.parse(a.approved_at) > V2_LIMITS.DISPATCH_MS : nowMs - Date.parse(pe.at) > LIMITS.DISPATCH_WINDOW_MS) { skipped.push(stopRec(o, id, 'dispatch-window-expired', nowMs)); continue }
    const lastConv = [...es].reverse().find((e) => (e.type === 'user' || e.type === 'assistant') && !e.isSidechain)
    if (!lastConv || lastConv.type !== 'assistant' || !isObj(lastConv.message) || lastConv.message.stop_reason !== 'end_turn') return { status: 'held', reason: 'session-busy', request_id: id } // 세션 턴 진행 중 = 기다림, 기록 없음
    const base0 = repoState(repoReal); if (!base0) return { status: 'held', reason: 'repo-state-unknown', request_id: id }
    if (base0.some((l) => l.slice(3) === a.output_rel || l.slice(3).startsWith(a.output_rel))) { skipped.push(stopRec(o, id, 'output-exists', nowMs)); continue }
    const text = renderText(id, a.nonce); if (sha(text) !== a.text_sha) { skipped.push(stopRec(o, id, 'approval-content-mismatch', nowMs)); continue }
    const be = boundaryEvidence(o, id, repoReal); if (be.reason) return { status: 'held', reason: be.reason, request_id: id } // 경계 활성 증거 없음 = 무조건 보류(기록 없음)
    let pg = null
    if (V2) { pg = permitGate(o, id, a, r, nowMs); if (pg.status) return pg } // §2.5A-C: 관리기 허가 없이는 주입하지 않는다
    return fireOnce(o, { id, n, a, pe, base0, text, nowMs, skipped, asha: V2 ? r.sha : appSha(a), v: V2 ? 2 : 1, permit: pg && pg.permit, psha: pg && pg.psha })
  }
  return { status: 'idle', reason: skipped.some((s) => s.wait) ? 'awaiting-predecessor' : 'no-eligible', skipped }
}

// 잠금(가시 step 과 같은 tick.lock) 안: 교차 확인 → 배타 결정 → 교차 재확인 → 1회 전달(기한) → 전달 기록
async function fireOnce(o, x) {
  const { id, n, a, pe, base0, text, nowMs, skipped, asha, v, permit, psha } = x; const dp = dpaths(o.base); const hp = H.hpaths(o.base)
  const lk = (() => { try { return A.acquireLock(hp.lock) } catch (e) { return { ok: false } } })()
  if (!lk.ok) return { status: 'held', reason: 'queue-locked', request_id: id }
  try {
    const vb = visibleBusy(o.base); if (vb !== false) return { status: 'held', reason: vb === null ? 'state-unknown' : 'other-kind-active', request_id: id }
    // v2(코드 L2 BLOCKER): 읽기 허용 목록(git 추적·비밀 아님, pathguard)을 소비 전에 만들어 내구 기록 — 훅 9행은 이 목록으로만 판정
    let allowSha = null
    if (permit) {
      const al = PG.readAllowlist(o.repo); if (!al.ok) return { status: 'held', reason: 'allowlist-' + al.reason, request_id: id }
      const raw = JSON.stringify({ request_id: id, output_rel: a.output_rel, files: [...al.files.entries()].sort((x, y) => (x[0] < y[0] ? -1 : 1)) })
      allowSha = sha(raw); const af = allowFile(o.base, id)
      try { fs.mkdirSync(path.dirname(af), { recursive: true, mode: 0o700 }); if (!IS.publishExclusive(af, raw) && sha(fs.readFileSync(af)) !== allowSha) return { status: 'held', reason: 'allowlist-conflict', request_id: id } } catch (e) { return { status: 'held', reason: 'allowlist-unwritable', request_id: id } }
    }
    const rec = { decision: 'fire', v: v || 1, request_id: id, approval_sha: asha, text_sha: a.text_sha, session_id: a.session_id, predecessor_task_id: a.predecessor_task_id, predecessor_commit: pe.commit, predecessor_end_uuid: pe.uuid,
      repo_state: base0, at: iso(nowMs), deliver_by_real: Date.now() + DELIVER_TIMEOUT_MS,
      ...(permit ? { permit_id: permit.permit_id, permit_sha: psha, fired_seq: permit.fired_seq, not_after: permit.not_after, allow_sha: allowSha } : {}) } // v2 소비 기록(§2.5A-C3)
    const fw = L.createDurable(path.join(dp.fired, n), rec)
    if (!fw.ok) return { status: 'held', reason: 'decision-unwritable', request_id: id }
    if (!fw.created) { const cur = readJ(path.join(dp.fired, n)); return { status: 'held', reason: cur && cur.decision === 'revoked' ? 'revoked' : 'concurrent-fire', request_id: id } } // 철회·다른 tick 이 먼저 = 전달 0
    // 발사 직전 기한 재확인(코드 L2 지적): tick 시작 뒤 git 조회·훅 탐침으로 시간이 흘러 창·승인 만료를 넘겼으면 전달 없이 정지
    if (v === 2) {
      const t1 = o.now ? o.now() : Date.now(); if (t1 - Date.parse(a.approved_at) > V2_LIMITS.DISPATCH_MS || t1 >= Date.parse(a.expires_at)) return { status: 'stopped', ...stopRec(o, id, 'dispatch-window-expired', t1) }
      // §2.5A-C3: 소비 기록을 다시 읽어 내 허가인지 확인, 허가 시한 재확인, 전사에 같은 표지가 이미 있으면 주입하지 않는다(이중 방어)
      const back = readJ(path.join(dp.fired, n)); if (!back || back.permit_id !== permit.permit_id || back.permit_sha !== psha) return { status: 'stopped', ...stopRec(o, id, 'consume-record-mismatch', t1) }
      if (!(t1 < Date.parse(permit.not_after))) { report(o, id, permit.permit_id, 'stopped', 'permit-expired', t1); return { status: 'stopped', ...stopRec(o, id, 'permit-expired', t1) } }
      const tx2 = H.readTranscript(path.join(o.txDir, a.session_id + '.jsonl')); if (tx2.err) return { status: 'stopped', ...stopRec(o, id, 'pre-inject-transcript-unreadable', t1) }
      if (markerSeen(tx2.entries, a.session_id, handoffMarker(id, a.nonce))) return { status: 'stopped', ...stopRec(o, id, 'marker-already-present', t1) }
      report(o, id, permit.permit_id, 'consumed', '', t1)
    }
    const vb2 = visibleBusy(o.base); if (vb2 !== false) return { status: 'stopped', ...stopRec(o, id, vb2 === null ? 'cross-check-unknown' : 'other-kind-active', nowMs) } // 결정 뒤 겹침 = 전달 없이 정지
    let timer; const timeout = new Promise((res) => { timer = setTimeout(() => res({ ok: false, timeout: true }), DELIVER_TIMEOUT_MS); if (timer.unref) timer.unref() })
    let d; try { d = await Promise.race([Promise.resolve().then(() => o.deliver(text, id)), timeout]) } catch (e) { d = { ok: false } } finally { clearTimeout(timer) }
    if (!d || d.ok !== true) { if (permit) report(o, id, permit.permit_id, d && d.timeout ? 'stopped' : 'inject-failed', d && d.timeout ? 'delivery-unconfirmed' : 'delivery-failed', nowMs); return { status: 'stopped', ...stopRec(o, id, d && d.timeout ? 'delivery-unconfirmed' : 'delivery-failed', nowMs) } } // 재전달 없음
    L.createDurable(path.join(dp.sent, n), { request_id: id, at: iso(nowMs) })
    if (permit) report(o, id, permit.permit_id, 'injected', '', nowMs)
    return { status: 'sent', request_id: id, skipped }
  } finally { A.releaseLock(hp.lock, lk.me) }
}

function verifyProgress(o, id, nowMs, repoReal, f) {
  const dp = dpaths(o.base); const n = id + '.json'
  const sent = readJ(path.join(dp.sent, n))
  if (!sent) {
    if (Number.isFinite(f.deliver_by_real) && Date.now() < f.deliver_by_real) return { status: 'delivering', request_id: id } // 다른 tick 이 전달 중일 수 있다 = 손대지 않음
    return { status: 'stopped', ...stopRec(o, id, 'delivery-unconfirmed', nowMs) } // 기한 뒤에도 전달 기록 없음 = 재전달 0, 대표님 확인
  }
  const a = f.v === 2 ? approvalAfterFireV2(o, id, f) : (() => {
    const r = readApproval(o, id, nowMs)
    const x = r.app || (() => { const y = readJ(path.join(appDir(o.approvalDir), n)); return y && y.request_id === id && y.nonce && y.output_rel === outputRelFor(id) ? y : null })()
    return x && appSha(x) === f.approval_sha ? x : null
  })()
  if (!a) return { status: 'stopped', ...stopRec(o, id, 'approval-changed-after-fire', nowMs) }
  const tx = H.readTranscript(path.join(o.txDir, f.session_id + '.jsonl')); if (tx.err) return { status: 'held', reason: tx.err, request_id: id }
  const es = tx.entries.filter((e) => e.sessionId === f.session_id)
  const h = C.findHandoff(es, f.session_id, handoffMarker(id, a.nonce), Date.parse(sent.at))
  if (h.reason === 'handoff-not-received') return nowMs - Date.parse(sent.at) > LIMITS.START_WINDOW_MS ? { status: 'stopped', ...stopRec(o, id, 'start-timeout', nowMs) } : { status: 'awaiting-start', request_id: id }
  if (h.reason) return { status: 'stopped', ...stopRec(o, id, h.reason, nowMs) }
  const outAbs = RP.P.join(repoReal, a.output_rel)
  const s = scanTurn(es, h.idx + 1, a, outAbs, repoReal)
  if (s.stop) return { status: 'stopped', ...stopRec(o, id, s.stop, nowMs) }
  // 착수: 전달 레코드 뒤 같은 턴 첫 도구 호출(경계 안) + 같은 호출 ID 성공 결과 정확히 1건
  // 착수 창(§2.11-5, v1 공통 — 코드 L2 지적): 전달 뒤 15분 안의 첫 도구만 착수로 인정. 늦은 첫 도구·창이 지나도록 착수 없음 = 정지.
  //   기산 = 실제 수신(전사의 인계 메시지 시각). sent.at 은 tick 시작 시각이라 검사 시간만큼 이르다(코드 L2 r2).
  const recvAt = Date.parse(es[h.idx] && es[h.idx].timestamp); const startDeadline = (Number.isFinite(recvAt) ? recvAt : Date.parse(sent.at)) + LIMITS.START_WINDOW_MS; const hasStart = L.probe(path.join(dp.starts, n))
  if (hasStart === false && s.first && s.first.ok && !(Date.parse(s.first.t.e.timestamp) <= startDeadline)) return { status: 'stopped', ...stopRec(o, id, 'start-timeout', nowMs) }
  if (hasStart === false && !(s.first && s.first.ok) && nowMs > startDeadline) return { status: 'stopped', ...stopRec(o, id, 'start-timeout', nowMs) }
  if (s.first && s.first.ok && hasStart === false) {
    const t = s.first.t
    L.createDurable(path.join(dp.starts, n), { request_id: id, session_id: f.session_id, handoff_uuid: h.uuid, tool: t.u.name, tool_use_id: t.u.id, use_uuid: String(t.e.uuid || ''), result_uuid: String(t.results[0].e.uuid || ''), at: t.e.timestamp })
  }
  if (s.fail) return finalize(o, id, 'FAIL', s.fail, nowMs)
  if (s.end == null) return { status: L.probe(path.join(dp.starts, n)) ? 'started' : 'awaiting-start', request_id: id }
  if (L.probe(path.join(dp.starts, n)) !== true) return finalize(o, id, 'FAIL', 'start-unverified', nowMs)
  const fe = checkFile(a, outAbs, repoReal, s.write); if (fe) return finalize(o, id, 'FAIL', fe, nowMs)
  // 저장소 경계: 전달 시점 상태 + 정확히 산출물 1개 추가 외 변경 없음
  const now0 = repoState(repoReal); if (!now0) return { status: 'held', reason: 'repo-state-unknown', request_id: id }
  const expect = [...f.repo_state, '?? ' + a.output_rel].sort()
  if (now0.join('\0') !== expect.join('\0')) return finalize(o, id, 'FAIL', 'repo-changed-outside-output', nowMs)
  const fsha = sha(fs.readFileSync(outAbs))
  if (a.l2_policy === 'require-l2') {
    let pass = false; try { pass = typeof o.l2Pass === 'function' && o.l2Pass({ request_id: id, file_sha: fsha }) === true } catch (e) { pass = false }
    if (!pass) return { status: 'awaiting-l2', request_id: id, file_sha: fsha } // L2 통과 전 완료 기록 없음
  }
  return finalize(o, id, 'PASS', null, nowMs, { file_sha: fsha, output_rel: a.output_rel, done_at: s.lastAt })
}
function finalize(o, id, verdict, reason, nowMs, extra) {
  const w = L.createDurable(path.join(dpaths(o.base).completions, id + '.json'), { request_id: id, verdict, reason, at: iso(nowMs), ...(extra || {}) })
  if (!w.ok) return { status: 'held', reason: 'completion-unwritable', request_id: id }
  const rec = readJ(path.join(dpaths(o.base).completions, id + '.json'))
  return { status: 'completed', request_id: id, verdict: rec ? rec.verdict : verdict, reason: rec ? rec.reason : reason }
}

// 철회: 발송과 같은 결정 파일을 배타 생성. 먼저 만든 쪽만 이긴다(둘 다 성공 불가).
function revoke(o, id, nowMs) {
  if (!ID_RE.test(id || '')) return { ok: false, reason: 'id-invalid' }
  const f = path.join(dpaths(o.base).fired, id + '.json')
  const w = L.createDurable(f, { decision: 'revoked', request_id: id, at: iso(nowMs) })
  if (!w.ok) return { ok: false, reason: 'revoke-unwritable' }
  if (w.created) return { ok: true }
  const cur = readJ(f); if (!cur) return { ok: false, reason: 'state-unknown' }
  return cur.decision === 'revoked' ? { ok: true, already: true } : { ok: false, reason: 'revoke-too-late' }
}

// 실행 전 경계(PreToolUse 훅 doc-one-gate.cjs 가 부른다): 열린 단건 작업이 있으면 그 경계 밖 도구는 거부. 판단 불가 = 거부.
//   probeId: 증거 탐침용(열린 작업이 없을 때만 그 ID 로 열린 것처럼 판정 — 더 좁아질 뿐 넓어지지 않는다; 허용 쓰기는 고정 폴더의 그 ID 파일뿐).
function toolGate(o, toolUse, probeId, sessionId) {
  if (o.a4) return toolGateV2(o, toolUse, probeId, sessionId)
  const ot = openTask(o.base); if (ot.err) return { allow: false, reason: ot.err }
  const id = ot.id || (probeId && ID_RE.test(probeId) ? probeId : null)
  if (!id) return { allow: true }
  const repoReal = realOr(o.repo); if (!repoReal) return { allow: false, reason: 'repo-unreadable' }
  if (!isObj(toolUse) || typeof toolUse.name !== 'string') return { allow: false, reason: 'tool-unknown' }
  return toolInBoundary(toolUse, RP.P.join(repoReal, outputRelFor(id)), repoReal) ? { allow: true } : { allow: false, reason: 'doc-one-boundary', request_id: id }
}

// ---- U27 훅 판정표(사양 v0.7 §2.5A-F) ----
// o: { base, repo, a4:{exDir}, approvalDir, rootFprFile?, now? }. 판정은 위에서부터, 어느 행에도 맞지 않으면 전면 거부.
//   해제의 권위는 관리기 게시 하나: ledger_seq ≥ 소비 기록 fired_seq 인 유효 게시에 그 작업이 없으면 해제 증명(active 는 미해제 발사 작업을 생략하지 않음).
function gateState(o, nowMs) {
  const lv = loadV2(o.approvalDir, o.rootFprFile); if (lv.reason) return { reason: lv.reason }
  const cp = readCheckpoint(o.base); if (cp && cp.err) return { reason: cp.err }
  const rev = X.verifyRevocations(lv.v2.revEntries, lv.v2.rootFpr, lastSeenOf(cp)); if (!rev.ok) return { reason: rev.reason }
  const dv = X.verifyDelegation(lv.v2.delegationRaw, { rootFpr: lv.v2.rootFpr, rev, now: nowMs }); if (!dv.ok) return { reason: dv.reason }
  if (!o.a4 || !IS.exDirOk(o.a4.exDir)) return { reason: 'a4-exchange-missing' }
  const sr = C.readTrusted(path.join(IS.exPaths(o.a4.exDir).state, SPEC.project + '.json'), PM.LIMITS.MAX_BYTES); if (sr.missing || sr.err) return { reason: 'state-unreadable' }
  const sv = PM.verifyState(sr.raw, dv, nowMs, cp ? { ledger_seq: cp.ledger_seq, pub_n: cp.pub_n } : null); if (!sv.ok) return { reason: sv.reason }
  // 게시가 본 철회 머리를 승인 폴더 체인과 대조(코드 L2): 체인보다 앞서거나 다르면 무효
  if (sv.s.rev_seq >= rev.heads.length || rev.heads[sv.s.rev_seq] !== sv.s.rev_head) return { reason: 'state-rev-mismatch' }
  // 훅도 관측한 게시 최고값을 체크포인트에 남긴다(코드 L2: 12 관측 뒤 11 수용 방지). 잠금 경합 시 실패해도 판정은 이미 저장분 기준으로 닫혀 있다.
  if (!cp || sv.s.ledger_seq > cp.ledger_seq || (sv.s.ledger_seq === cp.ledger_seq && sv.s.pub_n > cp.pub_n)) writeCheckpoint(o.base, { rev_seq: cp ? cp.rev_seq : 0, rev_head: cp ? cp.rev_head : X.GENESIS, ledger_seq: sv.s.ledger_seq, pub_n: sv.s.pub_n })
  return { sv }
}
function toolGateV2(o, toolUse, probeId, sessionId) {
  const deny = (reason, row) => ({ allow: false, reason, row })
  const nowMs = o.now ? o.now() : Date.now(); const dp = dpaths(o.base)
  if (typeof sessionId !== 'string' || sessionId === '') return deny('session-unknown', 0)
  // 1행: 채널 폴더 읽기 오류·소비 기록 파싱 불가(불완전 포함)
  let names; try { names = fs.readdirSync(dp.fired).filter((n) => n.endsWith('.json')) } catch (e) { if (e.code !== 'ENOENT') return deny('state-unknown', 1); names = [] }
  const mine = []
  for (const n of names) {
    const d = readJ(path.join(dp.fired, n)); if (!isObj(d)) return deny('consume-record-unparsable', 1)
    // 세션으로 거르기 전에 모든 기록의 모양을 검사(코드 L2 BLOCKER: '{}' 같은 불완전 기록이 세션 필터를 빠져나가 2행 허용)
    if (d.decision === 'revoked') { if (d.request_id !== n.slice(0, -5)) return deny('consume-record-invalid', 1); continue }
    if (d.decision !== 'fire' || typeof d.session_id !== 'string' || d.request_id !== n.slice(0, -5)) return deny('consume-record-invalid', 1)
    if (d.v === 2 && (typeof d.permit_id !== 'string' || !Number.isSafeInteger(d.fired_seq) || typeof d.allow_sha !== 'string')) return deny('consume-record-invalid', 1)
    if (d.session_id !== sessionId) continue
    if (d.v !== 2) return deny('consume-record-v1-in-v2', 1) // v1 발사 기록이 이 세션에 있으면 v2 판정 불가 = 거부
    mine.push(d)
  }
  const gs = gateState(o, nowMs); const sv = gs.sv || null
  const act = sv ? sv.active.filter((x) => x.session_id === sessionId) : null
  const repoReal = realOr(o.repo); const within = (id) => (repoReal && isObj(toolUse) && typeof toolUse.name === 'string' && toolInBoundary(toolUse, RP.P.join(repoReal, outputRelFor(id)), repoReal) ? { allow: true, row: 9, request_id: id } : deny('doc-one-boundary', 9))
  // 2행: 소비 기록 없음 · (게시 무효 또는 active 에 이 세션 없음) — 주입이 없었다. 경계 증거 탐침(probeId)은 그 ID 경계로만 좁힌다.
  if (mine.length === 0 && (!sv || act.length === 0)) return probeId && ID_RE.test(probeId) ? within(probeId) : { allow: true, row: 2 }
  // 3행: 게시 무효
  if (!sv) return deny('state-' + gs.reason, 3)
  // 4행: 발사 전 게시
  if (mine.some((d) => sv.s.ledger_seq < d.fired_seq)) return deny('state-before-fire', 4)
  // 5행: 관리기 해제 증명 — 게시에 없는 소비 기록은 해제된 것
  const actIds = new Set(act.map((x) => x.task_id)); const open = mine.filter((d) => actIds.has(d.request_id))
  if (act.length === 0) return { allow: true, row: 5 }
  // 6행: 불일치·중복
  if (act.length > 1 || open.length > 1) return deny('active-duplicate', 6)
  const e = act[0]; const rec = open[0] || null
  if (rec && rec.approval_sha !== e.approval_sha) return deny('source-mismatch', 6)
  if (!rec && mine.length > 0) return deny('source-mismatch', 6) // 이 세션에 미해제 기록이 있는데 게시는 다른 작업을 가리킴
  // 7행: 정지
  if (sv.s.halted === 'yes') return deny('halted', 7)
  // 8행: 실패·만료 또는 채널 정지 기록(해제 전까지 전면 거부)
  const stopped = L.probe(path.join(dp.stops, e.task_id + '.json')); if (stopped === null) return deny('state-unknown', 8)
  if (e.state === 'failed' || e.state === 'expired' || stopped) return deny('task-closed-unreleased', 8)
  // 9행: 진행·완료 = 종류별 화이트리스트(소비 기록이 없으면 게시 항목의 작업 경계로)
  if (['fired', 'delivered', 'started', 'delivery-unconfirmed', 'done'].includes(e.state)) {
    if (!rec) return deny('allowlist-missing', 9) // 소비 기록이 없으면 허용 목록도 없다 = 더 좁게(전면 거부)
    if (!repoReal || !isObj(toolUse) || typeof toolUse.name !== 'string') return deny('tool-unknown', 9)
    const g = allowGate(o, rec, toolUse, repoReal); return g.ok ? { allow: true, row: 9, request_id: e.task_id } : deny('boundary:' + g.reason, 9)
  }
  return deny('unclassified', 10)
}

// ---- MAIA-A4 v2: 위임 체인 승인(사양 v0.6 §2.4·§2.7-1~5·§2.11) ----
// o.v2 = { rootFpr, delegationRaw, revEntries, lastSeen? } — 루트 지문은 설치본 고정 파일(ROOT_FPR_FILE), 위임서·철회는 승인 폴더 a4/(loadV2).
// 한계(§2.11-8): 원장 결합(issued→fired 전이·신호 소유권·수량)은 U27(5단계). 그 전까지 철회 체크포인트 lastSeen 은 없고(null = 최초 실행),
//   롤백은 D.revocation_seq ≤ 원장 길이로만 막힌다. 그래서 v2 결선은 기본 off 이고 운영 판정에 쓰지 않는다.
const X = require('./delegation.cjs')
const V2_LIMITS = Object.freeze({ DISPATCH_MS: 20 * 60 * 1000 })
const appDirV2 = (approvalDir) => path.join(approvalDir, 'doc-one-v2')
// 훅 설정 위치 고정(코드 L2 BLOCKER): 환경변수로 받으면 Claude 가 읽지 않는 사본으로 경계 증거를 통과한다.
//   Claude Code 가 실제로 읽는 프로젝트 설정 두 곳만. 세션에 실제 적용됐다는 증거는 U4(대표 훅 등록 후 관측)에서 결합한다.
const HOOK_SETTINGS_FOR = (repo) => [path.join(repo, '.claude', 'settings.local.json'), path.join(repo, '.claude', 'settings.json')]
const ROOT_FPR_FILE = path.join(__dirname, 'a4-root.fpr') // 설치본과 함께 고정(U2 설치 해시 대상). 환경변수로 바꾸지 않는다(§2.7-1).
const a4Dir = (approvalDir) => path.join(approvalDir, 'a4')
// 정지/보류(코드 L2 지적 반영): 철회 원장·위임서 단계 실패는 현재 설정 탓일 수 있으므로(다른 D 의 철회·교체 전 만료) 보류.
//   다만 승인 파일 자체의 expires_at 이 지났으면(형식만 읽어 판정) 어떤 설정이 와도 유효해질 수 없으므로 영구 정지. 전달은 어느 쪽이든 0.
const V2_PERMANENT = new Set(['d-revoked', 'd-sub-key-revoked'])
function v2Field(raw, k) { const p = X.parseStrict(raw, X.LIMITS.MAX_APP_BYTES); return p.ok && isObj(p.value) && typeof p.value[k] === 'string' ? p.value[k] : null }
function v2ExpiredByOwnTime(raw, nowMs) { const e = v2Field(raw, 'expires_at'); const ex = e ? Date.parse(e) : NaN; return Number.isFinite(ex) && nowMs >= ex }
// 철회가 '이 승인이 묶인' 위임·하위 키를 가리킬 때만 영구(그 승인은 다시 유효해질 수 없다). 다른 위임의 철회·교체 전 설정은 보류.
//   (승인 서명은 아직 검증 전이지만 영구 정지는 전달을 더 막는 쪽이라 안전: 위조 승인이 남의 ID 를 적어도 그 ID 의 정지 기록만 생긴다.)
function v2RevokedBinds(raw, reason, v) {
  const d = X.parseStrict(v.delegationRaw, X.LIMITS.MAX_D_BYTES); if (!d.ok || !isObj(d.value)) return false
  if (reason === 'd-revoked') return v2Field(raw, 'delegation_id') === d.value.delegation_id
  if (reason === 'd-sub-key-revoked') return v2Field(raw, 'key_fpr') === d.value.sub_key_fpr
  return false
}
function readApprovalV2(o, id, nowMs) {
  const bad = (reason, permanent) => ({ reason, permanent: permanent !== false })
  const v = o.v2; if (!isObj(v)) return bad('v2-config-missing', false)
  const r0 = C.readTrusted(path.join(appDirV2(o.approvalDir), id + '.json'), X.LIMITS.MAX_APP_BYTES)
  if (r0.missing) return bad('approval-missing'); if (r0.err) return bad('approval-invalid')
  const rev = X.verifyRevocations(v.revEntries, v.rootFpr, v.lastSeen === undefined ? null : v.lastSeen)
  if (!rev.ok) return v2ExpiredByOwnTime(r0.raw, nowMs) ? bad('approval-expired') : bad('v2-' + rev.reason, false)
  const dv = X.verifyDelegation(v.delegationRaw, { rootFpr: v.rootFpr, rev, now: nowMs })
  if (!dv.ok) return v2ExpiredByOwnTime(r0.raw, nowMs) ? bad('approval-expired') : bad('v2-' + dv.reason, !!V2_PERMANENT.has(dv.reason) && v2RevokedBinds(r0.raw, dv.reason, v))
  const rr = realOr(o.repo); if (!rr) return bad('repo-unreadable', false)
  const av = X.verifyApproval(r0.raw, dv, { now: nowMs, repo: rr }); if (!av.ok) return bad('v2-' + av.reason, av.reason !== 'a-not-yet')
  const a = av.a
  if (a.request_id !== id) return bad('approval-invalid')
  if (a.kind !== SPEC.kind || a.spec_sha !== SPEC_SHA || a.project !== SPEC.project || a.route !== SPEC.route) return bad('approval-spec-mismatch')
  if (!NONCE_RE.test(a.nonce) || a.output_rel !== outputRelFor(id) || a.text_sha !== sha(renderText(id, a.nonce))) return bad('approval-content-mismatch')
  if (!B.RE.task.test(a.predecessor_task_id) || a.predecessor_task_id === id || !B.RE.session.test(a.session_id)) return bad('approval-invalid')
  return { app: a, sha: av.sha, dv, rev }
}
// 선행 완료 결합(§2.11-1): 승인이 서명한 완료(턴 끝 ID·커밋·초 단위 시각)를 같은 세션에서 다시 찾아 셋 다 같아야 한다.
//   기산 = 서명된 완료 시각(승인 시각이 아님). 찾지 못하거나(승인이 완료를 앞지를 수 없다) 다르면 정지.
// 선행이 doc-one 작업(설계 v0.2 §2.6): MAIA-TASK-END 대신 관리기가 서명한 승인의 predecessor_* 와 세션 전사·저장소를 독립 대조.
//   ① predecessor_end_uuid = 같은 세션의 턴 끝(stop_hook_summary) ② 그 직전 assistant(end_turn) 마지막 줄 = MAIA-DONE <선행ID> <nonce> PASS,
//   그 시각(초 단위) = predecessor_completed_at ③ 같은 nonce 의 인계 레코드 뒤·턴 끝 전 Write 정확히 1회, 경로 = 선행 산출 경로
//   ④ 선행 완료 영수증(교환 폴더 receipts/ 또는 receipts/done/, D 의 sub_key_spki 로 검증)의 작업·세션·턴 끝·완료 시각 = 승인 값
//   ⑤ predecessor_commit = 부모 = 영수증 기준 커밋·변경 = 그 산출 1개 추가·blob = 영수증 파일 해시 = 그 Write 내용(doccommit.verifyDocCommit, 코드 L2 r1 부모 대조).
const DOC_DONE_RE = (pre) => new RegExp('^MAIA-DONE ' + pre.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + ' ([0-9a-f]{32}) PASS$')
function docPredecessorEnd(es, a, repoReal, ctx) {
  const DC = require('./doccommit.cjs'); const RC = require('./receipt.cjs')
  ctx = ctx || {}
  const pre = a.predecessor_task_id
  const k = es.findIndex((e) => e.uuid === a.predecessor_end_uuid)
  if (k < 0) return { wait: 'predecessor-not-complete' }
  if (!TURN_END(es[k]) || es[k].isSidechain) return { stop: 'predecessor-end-not-turn-end' }
  let j = -1; for (let q = k - 1; q >= 0; q--) { const e = es[q]; if (e.isSidechain) continue; if (e.type === 'assistant' && isObj(e.message)) { j = q; break } if (e.type === 'user') break }
  if (j < 0) return { stop: 'predecessor-done-missing' }
  const last = es[j]; const text = Array.isArray(last.message.content) ? last.message.content.filter((x) => x && x.type === 'text').map((x) => x.text).join('\n') : ''
  const ll = text.split('\n').map((x) => x.trim()).filter(Boolean); const m = DOC_DONE_RE(pre).exec(ll[ll.length - 1] || '')
  if (last.message.stop_reason !== 'end_turn' || !m) return { stop: 'predecessor-done-missing' }
  const at = Date.parse(last.timestamp)
  if (!Number.isFinite(at) || new Date(Math.floor(at / 1000) * 1000).toISOString().replace('.000Z', 'Z') !== a.predecessor_completed_at) return { stop: 'predecessor-binding-mismatch' }
  const h = C.findHandoff(es.slice(0, j), a.session_id, handoffMarker(pre, m[1]), 0)
  if (h.reason) return { stop: 'predecessor-handoff:' + h.reason }
  const rel = outputRelFor(pre)
  const writes = []
  for (let q = h.idx + 1; q < j; q++) { const e = es[q]; if (e.isSidechain || e.type !== 'assistant' || !isObj(e.message) || !Array.isArray(e.message.content)) continue; for (const x of e.message.content) if (x && x.type === 'tool_use' && x.name === 'Write') writes.push(x) }
  if (writes.length !== 1 || !isObj(writes[0].input) || typeof writes[0].input.content !== 'string' || !RP.samePath(writes[0].input.file_path, RP.P.join(repoReal, rel))) return { stop: 'predecessor-write-mismatch' }
  if (!ctx.dv || ctx.dv.ok !== true || !ctx.exDir) return { stop: 'predecessor-receipt-unavailable' }
  const RD = IS.exPaths(ctx.exDir).receipts; let rv = null
  for (const f of [path.join(RD, pre + '.json'), path.join(RD, 'done', pre + '.json')]) { const x = C.readTrusted(f, RC.LIMITS.MAX_BYTES); if (x.err) return { stop: 'predecessor-receipt-unreadable' }; if (x.raw !== undefined) { rv = RC.verify(x.raw, ctx.dv, { task_id: pre, session_id: a.session_id, end_uuid: a.predecessor_end_uuid, completed_at: a.predecessor_completed_at, output_rel: rel }); break } }
  if (!rv) return { stop: 'predecessor-receipt-missing' }
  if (!rv.ok) return { stop: 'predecessor-receipt:' + rv.reason }
  if (rv.r.file_sha !== sha(writes[0].input.content)) return { stop: 'predecessor-write-mismatch' }
  const v = DC.verifyDocCommit(repoReal, a.predecessor_commit, { parent: rv.r.baseline_head, output_rel: rel, file_sha: rv.r.file_sha })
  if (!v.ok) return { stop: 'predecessor-commit:' + v.reason }
  return { ok: true, at: a.predecessor_completed_at, uuid: es[k].uuid, commit: a.predecessor_commit, idx: k }
}
function predecessorBound(es, a, repoReal, ctx) {
  if (ID_RE.test(a.predecessor_task_id || '')) { const d = docPredecessorEnd(es, a, repoReal, ctx); if (d.wait || d.stop) return { stop: 'predecessor-binding-missing:' + (d.wait || d.stop) }; return d }
  const pe = LA.predecessorEnd(es, { predecessor_task_id: a.predecessor_task_id, approved_at: a.predecessor_completed_at }, a.session_id, [repoReal])
  if (pe.wait || pe.stop) return { stop: 'predecessor-binding-missing:' + (pe.wait || pe.stop) }
  if (pe.uuid !== a.predecessor_end_uuid || pe.commit !== a.predecessor_commit || pe.at !== a.predecessor_completed_at) return { stop: 'predecessor-binding-mismatch' }
  return pe
}
// 발송 뒤 승인 재확인: 서명은 발송 때 검증했으므로 내용 지문만 대조(만료돼도 진행 판정은 계속).
function approvalAfterFireV2(o, id, f) {
  const r0 = C.readTrusted(path.join(appDirV2(o.approvalDir), id + '.json'), X.LIMITS.MAX_APP_BYTES); if (r0.missing || r0.err) return null
  const p = X.parseStrict(r0.raw, X.LIMITS.MAX_APP_BYTES); if (!p.ok) return null
  const sh = X.checkShape(p.value, X.A_FIELDS, [], ['issuer_seq']); if (!sh.ok) return null
  const a = p.value; if (a.request_id !== id || a.output_rel !== outputRelFor(id) || !NONCE_RE.test(a.nonce)) return null
  return X.digest(X.DOMAIN.aDigest, X.A_FIELDS, a) === f.approval_sha ? a : null
}
// ---- U27 채널 측(사양 v0.7 §2.5A-C·D) ----
const PM = require('./permit.cjs')
const IS = require('./issuer.cjs')
const PG = require('./pathguard.cjs')
const allowFile = (base, id) => path.join(path.dirname(dpaths(base).fired), 'allow', id + '.json')
// 훅 9행: 소비 기록의 허용 목록(지문 대조)으로 pathguard 판정. 목록이 없거나 다르면 거부.
function allowGate(o, rec, toolUse, repoReal) {
  let raw; try { raw = fs.readFileSync(allowFile(o.base, rec.request_id), 'utf8') } catch (e) { return { ok: false, reason: 'allowlist-missing' } }
  if (typeof rec.allow_sha !== 'string' || sha(raw) !== rec.allow_sha) return { ok: false, reason: 'allowlist-mismatch' }
  let j; try { j = JSON.parse(raw) } catch (e) { return { ok: false, reason: 'allowlist-invalid' } }
  if (!isObj(j) || j.request_id !== rec.request_id || j.output_rel !== outputRelFor(rec.request_id) || !Array.isArray(j.files)) return { ok: false, reason: 'allowlist-invalid' }
  return PG.toolAllowed({ repoReal, allow: new Map(j.files), outputRel: j.output_rel }, toolUse)
}
const userText = (e) => { const c = isObj(e.message) ? e.message.content : null; return typeof c === 'string' ? c : Array.isArray(c) ? c.filter((x) => x && x.type === 'text' && typeof x.text === 'string').map((x) => x.text).join('\n') : '' }
// 출처와 무관하게 표지 줄이 전사에 하나라도 있는가(주입 직전 이중 방어 — 있으면 주입하지 않는다)
const markerSeen = (es, sid, mk) => es.some((e) => e.type === 'user' && e.sessionId === sid && userText(e).split('\n').map((l) => l.trim()).includes(mk))
const cpFile = (base) => path.join(path.dirname(dpaths(base).fired), 'a4-checkpoint.json')
// 체크포인트(§2.5A-C·F): { rev_seq, rev_head, ledger_seq, pub_n } — 후퇴하지 않는다. 없으면 null(최초), 손상이면 { err }.
function readCheckpoint(base) {
  let raw; try { raw = fs.readFileSync(cpFile(base), 'utf8') } catch (e) { return e.code === 'ENOENT' ? null : { err: 'checkpoint-unreadable' } }
  const j = (() => { try { return JSON.parse(raw) } catch (e) { return null } })()
  if (!isObj(j) || !Number.isSafeInteger(j.rev_seq) || j.rev_seq < 0 || !/^[0-9a-f]{64}$/.test(j.rev_head || '') || !Number.isSafeInteger(j.ledger_seq) || !Number.isSafeInteger(j.pub_n)) return { err: 'checkpoint-invalid' }
  return j
}
// 체크포인트 쓰기(코드 L2): 큐 잠금 아래 다시 읽어 필드별 최고값으로 병합(동시 tick 의 후퇴 방지) → 임시 파일 fsync → rename → 디렉터리 fsync.
//   철회 쌍(rev_seq·rev_head)과 게시 쌍(ledger_seq·pub_n)은 각각 사전식 최고값을 고른다.
function writeCheckpoint(base, cp) {
  const hp = H.hpaths(base); const lk = (() => { try { return A.acquireLock(hp.lock) } catch (e) { return { ok: false } } })()
  if (!lk.ok) return false
  try {
    const cur = readCheckpoint(base); if (cur && cur.err) return false
    const m = cur ? { ...cur } : { ...cp }
    if (cur) {
      if (cp.rev_seq > cur.rev_seq) { m.rev_seq = cp.rev_seq; m.rev_head = cp.rev_head } else if (cp.rev_seq === cur.rev_seq && cp.rev_head !== cur.rev_head) return false // 같은 seq 다른 머리 = 분기
      if (cp.ledger_seq > cur.ledger_seq || (cp.ledger_seq === cur.ledger_seq && cp.pub_n > cur.pub_n)) { m.ledger_seq = cp.ledger_seq; m.pub_n = cp.pub_n }
    }
    IS.replaceAtomic(cpFile(base), JSON.stringify({ rev_seq: m.rev_seq, rev_head: m.rev_head, ledger_seq: m.ledger_seq, pub_n: m.pub_n })); return true
  } catch (e) { return false } finally { A.releaseLock(hp.lock, lk.me) }
}
const lastSeenOf = (cp) => (cp && !cp.err ? { seq: cp.rev_seq, head: cp.rev_head } : null)
// 철회 체크포인트 올리기: 서명 객체(허가·게시)의 rev_seq 가 더 높으면 승인 폴더 체인의 같은 seq 머리와 대조 후 올림. 낮으면 무시.
function raiseRev(cp, rev, seq, head) {
  const cur = cp && !cp.err ? cp : { rev_seq: 0, rev_head: X.GENESIS, ledger_seq: 0, pub_n: 0 }
  if (seq <= cur.rev_seq) return { cp: cur }
  if (!rev || !Array.isArray(rev.heads) || seq >= rev.heads.length || rev.heads[seq] !== head) return { reason: 'revocations-behind' }
  return { cp: { ...cur, rev_seq: seq, rev_head: head }, changed: true }
}
function report(o, id, permitId, event, detail, nowMs) {
  if (!o.a4 || !o.a4.exDir) return
  L.createDurable(path.join(IS.exPaths(o.a4.exDir).reports, id + '-' + event + '.json'), { task_id: id, permit_id: permitId, event, detail: String(detail || '').slice(0, 80), at: iso(nowMs) })
}
// 허가 관문: 내구 미결 요청 → (관리기) → 허가 검증. 반환 { permit, psha } | tick 결과(보류·정지).
function permitGate(o, id, a, r, nowMs) {
  if (!o.a4 || !IS.exDirOk(o.a4.exDir)) return { status: 'held', reason: 'a4-exchange-missing', request_id: id } // 절대 경로 + 고정 이름(게이트 보호 glob)
  const P = IS.exPaths(o.a4.exDir); const reqF = path.join(P.requests, id + '.json')
  const cur = C.readTrusted(reqF, IS.LIMITS.MAX_REQ_BYTES)
  if (cur.err) return { status: 'held', reason: 'request-unreadable', request_id: id }
  if (cur.missing) {
    const q = { task_id: id, approval_sha: r.sha, session_id: a.session_id, signal_id: a.signal_id, req_nonce: crypto.randomBytes(16).toString('hex'), at: iso(nowMs) }
    // 정규 순서(관리기 엄격 파서가 읽는 형식) + 내구 생성. 이 파일이 곧 채널의 미결 요청(재시작해도 남는다).
    const fd = (() => { try { fs.mkdirSync(P.requests, { recursive: true, mode: 0o700 }); return IS.publishExclusive(reqF, JSON.stringify(Object.fromEntries(IS.REQ_FIELDS.map((k) => [k, q[k]])))) } catch (e) { return null } })()
    if (fd === null) return { status: 'held', reason: 'request-unwritable', request_id: id }
    return { status: 'held', reason: 'awaiting-permit', request_id: id }
  }
  const want = (() => { try { return JSON.parse(cur.raw) } catch (e) { return null } })()
  if (!isObj(want) || want.task_id !== id || want.approval_sha !== r.sha || want.session_id !== a.session_id) return { status: 'stopped', ...stopRec(o, id, 'request-mismatch', nowMs) }
  const pr = C.readTrusted(path.join(P.permits, id + '.json'), PM.LIMITS.MAX_BYTES)
  if (pr.missing) return { status: 'held', reason: 'awaiting-permit', request_id: id }
  if (pr.err) return { status: 'held', reason: 'permit-unreadable', request_id: id }
  const pv = PM.verifyPermit(pr.raw, r.dv, want, nowMs)
  if (!pv.ok) { if (pv.reason === 'p-expired') report(o, id, '', 'not-consumed', 'permit-expired', nowMs); return { status: 'stopped', ...stopRec(o, id, pv.reason === 'p-expired' ? 'permit-expired' : 'permit-invalid:' + pv.reason, nowMs) } }
  // 철회 체크포인트 비후퇴(§2.5A-C): 허가가 본 철회 머리를 승인 폴더 체인과 대조
  const cp = readCheckpoint(o.base); if (cp && cp.err) return { status: 'held', reason: cp.err, request_id: id }
  const up = raiseRev(cp, r.rev, pv.p.rev_seq, pv.p.rev_head); if (up.reason) return { status: 'held', reason: up.reason, request_id: id }
  if (up.changed && !writeCheckpoint(o.base, up.cp)) return { status: 'held', reason: 'checkpoint-unwritable', request_id: id }
  return { permit: pv.p, psha: pv.sha }
}
// 상태 게시 관측(tick 마다): 유효하면 게시 순서(ledger_seq,pub_n) 최고값을 체크포인트에 올린다 — 훅의 후퇴 판정 기준(§2.5A-F 3행).
function observeState(o, dv, rev, nowMs) {
  if (!o.a4 || !IS.exDirOk(o.a4.exDir)) return { reason: 'a4-exchange-missing' }
  const sr = C.readTrusted(path.join(IS.exPaths(o.a4.exDir).state, SPEC.project + '.json'), PM.LIMITS.MAX_BYTES); if (sr.missing || sr.err) return { reason: 'state-unreadable' }
  const cp = readCheckpoint(o.base); if (cp && cp.err) return { reason: cp.err }
  const sv = PM.verifyState(sr.raw, dv, nowMs, cp ? { ledger_seq: cp.ledger_seq, pub_n: cp.pub_n } : null); if (!sv.ok) return { reason: sv.reason }
  const up = raiseRev(cp, rev, sv.s.rev_seq, sv.s.rev_head); if (up.reason) return { reason: up.reason }
  const next = { ...up.cp, ledger_seq: sv.s.ledger_seq, pub_n: sv.s.pub_n }
  if (!writeCheckpoint(o.base, next)) return { reason: 'checkpoint-unwritable' }
  return { ok: true, state: sv }
}

// 설정 적재: 루트 지문 파일 + 승인 폴더 a4/delegation.json + a4/revocations/<6자리 seq>.json(연속). { v2 } | { reason }
function loadV2(approvalDir, rootFprFile) {
  let fpr; try { fpr = fs.readFileSync(rootFprFile || ROOT_FPR_FILE, 'utf8').trim() } catch (e) { return { reason: 'root-fpr-unpinned' } }
  if (!/^[0-9a-f]{64}$/.test(fpr)) return { reason: 'root-fpr-unpinned' }
  const dr = C.readTrusted(path.join(a4Dir(approvalDir), 'delegation.json'), X.LIMITS.MAX_D_BYTES); if (dr.missing) return { reason: 'delegation-missing' }; if (dr.err) return { reason: 'delegation-unreadable' }
  const rd = path.join(a4Dir(approvalDir), 'revocations'); let names
  try { names = fs.readdirSync(rd).sort() } catch (e) { if (e.code !== 'ENOENT') return { reason: 'revocations-unreadable' }; names = [] }
  const revEntries = []
  for (let k = 0; k < names.length; k++) {
    if (names[k] !== String(k + 1).padStart(6, '0') + '.json') return { reason: 'revocations-gap' } // 다른 파일·빈 번호 = 판단 불가
    const r = C.readTrusted(path.join(rd, names[k]), X.LIMITS.MAX_REV_BYTES); if (r.missing || r.err) return { reason: 'revocations-unreadable' }
    revEntries.push(r.raw)
  }
  return { v2: { rootFpr: fpr, delegationRaw: dr.raw, revEntries } }
}

// 채널 서버(serve) 의 fire 포트용 어댑터(후보 — 운영 서버에는 연결하지 않았다). 대상 = handoff-target 이 가리키고 지금 살아 있는 MC_DESKTOP 하나.
function liveTarget(base, ctx) {
  const t = H.readTarget(H.hpaths(base)); if (t.err) return { reason: t.err }
  if (t.target.route !== SPEC.route) return { reason: 'target-route' }
  const live = C.liveNamed(ctx.sessionsDir, ctx.procDir, SPEC.route); if (!live) return { reason: 'live-session-unknown' }
  if (live.length !== 1 || live[0].session_id !== t.target.session_id) return { reason: 'live-session-mismatch' }
  return { target: t.target }
}
// v2 어댑터(U1): tick 마다 위임서·철회를 다시 읽는다(철회 즉시 반영). 신뢰키(v1)는 쓰지 않는다.
async function serveFireV2(x, cfg) {
  const lv = loadV2(x.approvalDir, cfg.rootFprFile); if (lv.reason) return { status: 'held', reason: lv.reason }
  // U27: 철회 체크포인트(lastSeen)는 채널 체크포인트에서(§2.5A-C). 손상 = 보류. 상태 게시를 tick 마다 관측해 게시 순서 최고값을 올린다(훅 후퇴 판정).
  const cp = readCheckpoint(x.base); if (cp && cp.err) return { status: 'held', reason: cp.err }
  lv.v2.lastSeen = lastSeenOf(cp)
  const a4 = { exDir: cfg.exDir }
  { const rev = X.verifyRevocations(lv.v2.revEntries, lv.v2.rootFpr, lv.v2.lastSeen); const dv = rev.ok ? X.verifyDelegation(lv.v2.delegationRaw, { rootFpr: lv.v2.rootFpr, rev, now: x.now ? x.now() : Date.now() }) : rev
    if (dv.ok) observeState({ base: x.base, a4 }, dv, rev, x.now ? x.now() : Date.now()) } // 관측 실패는 여기서 막지 않는다 — 훅이 3행으로 거부
  const lt = liveTarget(x.base, x.ctx); if (lt.reason) return { status: 'held', reason: lt.reason }
  // 고정 두 위치 중 이 경계의 고정 명령이 실제 등록된 파일(없으면 null → tick 이 boundary-settings-missing 으로 보류)
  const rr = realOr(cfg.repo); const gc = rr ? gateCommand(x.base, rr, undefined, undefined, undefined, { exDir: a4.exDir, approvalDir: x.approvalDir }) : null
  const hs = gc ? HOOK_SETTINGS_FOR(cfg.repo).find((f) => gateRegistered(readJ(f), gc)) || null : null
  return tick({ base: x.base, approvalDir: x.approvalDir, v2: lv.v2, a4, repo: cfg.repo, target: lt.target, txDir: x.txDir, now: x.now, hookSettings: hs,
    deliver: async (text, id) => { if (!x.ctx.initialized()) return { ok: false }; x.ctx.notify({ content: text, meta: { request: id } }); return { ok: true } } })
}
async function serveFire(x, cfg) {
  if (!isObj(x.trust) || !x.trust.key) return { status: 'held', reason: x.trustErr || 'trust-missing' }
  const lt = liveTarget(x.base, x.ctx); if (lt.reason) return { status: 'held', reason: lt.reason }
  return tick({ base: x.base, approvalDir: x.approvalDir, trust: x.trust, repo: cfg.repo, target: lt.target, txDir: x.txDir, now: x.now, hookSettings: cfg.hookSettings, l2Pass: cfg.l2Pass,
    deliver: async (text, id) => { if (!x.ctx.initialized()) return { ok: false }; x.ctx.notify({ content: text, meta: { request: id } }); return { ok: true } } })
}

module.exports = { scanTurn, TURN_END, repoState, toolGateV2, gateState, permitGate, observeState, readCheckpoint, writeCheckpoint, raiseRev, markerSeen, gateRegistered, HOOK_SETTINGS_FOR, V2_LIMITS, ROOT_FPR_FILE, appDirV2, a4Dir, readApprovalV2, predecessorBound, approvalAfterFireV2, loadV2, serveFireV2, RP, DOC_TABLE, specFor, specSha, idReFor, inRepoFor, SPEC, SPEC_SHA, APP_SCHEMA, APP_FIELDS, ID_RE, LIMITS, DELIVER_TIMEOUT_MS, GATE_SCRIPT, renderText, outputRelFor, handoffMarker, doneLine, docEndLine, signApproval, readApproval, tick, revoke, toolGate, openTask, visibleBusy, gateCommand, boundaryEvidence, liveTarget, serveFire, dpaths, appDir, toolInBoundary }
