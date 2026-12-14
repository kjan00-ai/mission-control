// live-runner 운영 가드 (MC-LIVE-GUARD-1349, 런북 §16). 세 가지를 맡는다:
//   1) 대표님 MC 세션 게이트 — Claude Code 세션 등록부(~/.claude/sessions/<pid>.json)를 신뢰 기준으로, 이 PC 소유자의 명시적 WSL·Windows MC 경로만 본다.
//      살아 있거나 판정 불가인 MC 세션이 하나라도 있으면 실행 0. 죽은 세션·오래된 기록은 '보존'으로 분류해 영구 정지하지 않는다.
//   2) 실행 무결성 고정 — 실행 HEAD + runner·의존 코드·승인 증거·unit 파일의 sha256 목록(manifest). 하나라도 다르면 즉시 중지(HALT).
//   3) 승인 증거 — 환경 변수만으로는 요청을 만들 수 없다. 저장소에 커밋된 오늘의 좁은 범위 대표님 승인 증거 + 워렌 승인 기록(위키 reviews/ 고정 경로)이
//      같은 실행 커밋·manifest 를 가리켜야 pin·approve·tick 이 진행된다.
// 경계: 모든 사용자·다른 프로젝트(AIV 등) 경로를 훑지 않는다. 등록부 파일 안의 cwd 는 읽지만 그 경로로 가지 않는다. 쓰기 없음(판정만).
'use strict'
const fs = require('fs')
const path = require('path')
const crypto = require('crypto')

const sha = (s) => crypto.createHash('sha256').update(s).digest('hex')
const HOUR = 3600 * 1000

// ---- 1) 명시적 경로 (이 PC 소유자 것만. 늘리려면 코드 변경 + 승인) ----
const OWNER_PATHS = Object.freeze({
  wslRegistry: '/home/bestconsulting/.claude/sessions',
  winRegistry: '/mnt/c/Users/kjan0/.claude/sessions',
  transcriptDirs: Object.freeze([
    '/home/bestconsulting/.claude/projects/-home-bestconsulting-mission-control',
    '/home/bestconsulting/.claude/projects/-home-bestconsulting-mc-maia-autopilot',
    '/home/bestconsulting/.claude/projects/-home-bestconsulting-mc-maia-handoff',
    '/mnt/c/Users/kjan0/.claude/projects/C--Users-user-OneDrive-Documents-Projects-Ai-Insight-mission-control',
    '/mnt/c/Users/kjan0/.claude/projects/D--Projects-Ai-Insight-mission-control',
  ]),
  wslMcCwds: Object.freeze(['/home/bestconsulting/mission-control', '/home/bestconsulting/mc-maia-autopilot', '/home/bestconsulting/mc-maia-handoff']),
  winMcCwds: Object.freeze(['c:\\users\\user\\onedrive\\documents\\projects\\ai-insight\\mission-control', 'c:\\users\\kjan0\\onedrive\\documents\\projects\\ai-insight\\mission-control', 'd:\\projects\\ai-insight\\mission-control']),
  mcNames: Object.freeze(['MC_DESKTOP']),
})
const GATE = Object.freeze({ ACTIVE_MS: 15 * 60 * 1000, RETAIN_MS: 24 * HOUR, FUTURE_TOL_MS: 5 * 60 * 1000, WINDOW_TOKENS: 200000, CONTEXT_PCT: 60, MAX_REG_BYTES: 64 * 1024 })

const under = (p, roots, sep) => roots.some((r) => p === r || p.startsWith(r + sep))
function isMc(e, side, cfg) {
  if (typeof e.name === 'string' && cfg.mcNames.includes(e.name)) return true
  if (typeof e.cwd !== 'string') return false
  return side === 'wsl' ? under(path.posix.normalize(e.cwd), cfg.wslMcCwds, '/') : under(e.cwd.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase(), cfg.winMcCwds, '\\')
}
const ownPidNs = () => { try { return fs.readlinkSync('/proc/self/ns/pid') } catch (e) { return null } }
const startTicks = (pid) => { try { return fs.readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ')[1].split(' ')[19] } catch (e) { return null } }
const pidExists = (pid) => { try { fs.statSync(`/proc/${pid}`); return true } catch (e) { return false } }

// 대표님 세션 판정. o: { paths?, nowMs, excluded:Set<sessionId>, procRoot? } → { ok, reason, holds:[…], fp, counts }
function ownerGate(o) {
  const cfg = o.paths || OWNER_PATHS
  const nowMs = o.nowMs; const excluded = o.excluded || new Set()
  const holds = []; const fpParts = []; const counts = { mc_live: 0, mc_retained: 0, mc_unverifiable: 0, registry_files: 0, registry_retained_corrupt: 0, transcripts: 0 }
  const hold = (reason, x) => holds.push({ reason, ...(x || {}) })
  const myNs = o.pidNs === undefined ? ownPidNs() : o.pidNs
  const alive = o.startTicks || startTicks; const exists = o.pidExists || pidExists
  // 대화 기록(명시적 폴더만): 이름 → {file, mtime, size}
  const tx = new Map()
  for (const d of cfg.transcriptDirs) {
    let ns
    try { ns = fs.readdirSync(d) } catch (e) { if (e.code === 'ENOENT') { fpParts.push('txdir-absent:' + d); continue } hold('owner-unmeasurable', { where: 'transcript-dir' }); continue }
    for (const n of ns) {
      if (!n.endsWith('.jsonl')) continue
      const id = n.slice(0, -6); if (excluded.has(id)) continue
      let st; try { st = fs.statSync(path.join(d, n)) } catch (e) { hold('owner-unmeasurable', { where: 'transcript-stat' }); continue }
      tx.set(id, { file: path.join(d, n), mtime: st.mtimeMs, size: st.size })
      fpParts.push(`tx:${id}:${Math.round(st.mtimeMs)}:${st.size}`)
      if (st.mtimeMs > nowMs + GATE.FUTURE_TOL_MS) hold('owner-clock-suspect')
      else if (nowMs - st.mtimeMs < GATE.ACTIVE_MS) hold('owner-active') // 등록부에 없더라도 최근 기록이 있으면 활동 중으로 본다
    }
  }
  counts.transcripts = tx.size
  // 등록부: WSL·Windows 소유자 것만
  for (const [side, dir] of [['wsl', cfg.wslRegistry], ['win', cfg.winRegistry]]) {
    let ns
    try { ns = fs.readdirSync(dir) } catch (e) { hold(e.code === 'ENOENT' ? 'owner-registry-missing' : 'owner-unmeasurable', { where: side + '-registry' }); continue }
    ns = ns.filter((n) => /^\d+\.json$/.test(n)).sort()
    counts.registry_files += ns.length
    fpParts.push(side + '-names:' + sha(ns.join(',')).slice(0, 16)) // 전체 목록이 바뀌면 지문이 바뀐다
    for (const n of ns) {
      const f = path.join(dir, n); const pid = Number(n.slice(0, -5))
      let st; let e = null
      try { st = fs.statSync(f); if (st.size > GATE.MAX_REG_BYTES) throw new Error('size'); const j = JSON.parse(fs.readFileSync(f, 'utf8')); if (j && typeof j === 'object' && Number.isInteger(j.pid) && j.pid === pid && typeof j.sessionId === 'string') e = j } catch (err) {
        if (err.code === 'EACCES' || err.code === 'EPERM') { hold('owner-unmeasurable', { where: side + '-registry-file' }); continue }
      }
      if (!e) {
        // 손상된 등록: 살아 있을 수 있으면 정지, 확실히 끝난 것이면 보존
        if (side === 'wsl' ? exists(pid) : !st || nowMs - st.mtimeMs < GATE.RETAIN_MS) { hold('owner-registry-corrupt', { side }); fpParts.push(`bad:${side}:${n}`) } else counts.registry_retained_corrupt++
        continue
      }
      if (excluded.has(e.sessionId) || !isMc(e, side, cfg)) continue // MC 아님: cwd 경로로 가지 않는다
      // 생존 판정: 같은 pid 네임스페이스의 WSL 세션만 /proc 로 확정. 그 밖(Windows·다른 ns·ns 없음)은 판정 불가 → 최근이면 정지, 24시간 넘게 조용하면 보존
      const nsOk = side === 'wsl' && myNs && (typeof e.pidDomain !== 'string' || e.pidDomain.endsWith(':' + myNs))
      let cls
      if (side === 'wsl' && nsOk && typeof e.pidDomain === 'string') cls = alive(pid) != null && alive(pid) === String(e.procStart) ? 'live' : 'ended'
      else {
        const t = tx.get(e.sessionId)
        const last = Math.max(Number(e.updatedAt) || 0, Number(e.statusUpdatedAt) || 0, Number(e.startedAt) || 0, st.mtimeMs, t ? t.mtime : 0)
        cls = nowMs - last >= GATE.RETAIN_MS ? 'ended' : 'unverifiable'
      }
      fpParts.push(`mc:${side}:${n}:${e.sessionId}:${cls}:${e.status || ''}`)
      if (cls === 'ended') { counts.mc_retained++; continue }
      if (cls === 'unverifiable') { counts.mc_unverifiable++; hold('owner-session-unverifiable', { side }); continue }
      counts.mc_live++
      hold(liveReason(e, tx.get(e.sessionId)), { side })
    }
  }
  const fp = sha(fpParts.sort().join('\n'))
  if (holds.length) return { ok: false, reason: holds[0].reason, holds: holds.map((h) => h.reason), fp, counts }
  return { ok: true, reason: 'owner-clear', holds: [], fp, counts }
}
// 살아 있는 MC 세션은 무조건 정지. 이유만 구체적으로.
function liveReason(e, t) {
  if (e.status === 'busy') return 'owner-in-progress'
  if (/wait|permission|requires/i.test(String(e.status || ''))) return 'owner-permission-wait'
  if (!t) return 'owner-live-transcript-missing'
  let text; try { text = fs.readFileSync(t.file, 'utf8') } catch (err) { return 'owner-live-transcript-unreadable' }
  const conv = []; let bad = 0
  for (const line of text.split('\n')) { if (!line.trim()) continue; let r; try { r = JSON.parse(line) } catch (err) { bad++; continue } if ((r.type === 'user' || r.type === 'assistant') && r.message && !r.isSidechain) conv.push(r) }
  if (!conv.length || bad > 1) return 'owner-live-transcript-corrupt' // 마지막 한 줄은 쓰는 중일 수 있다
  const last = conv[conv.length - 1]
  if (last.type === 'user') return 'owner-in-progress'
  if (last.message.stop_reason === 'tool_use') return 'owner-permission-wait'
  if (last.message.stop_reason !== 'end_turn') return 'owner-state-unknown'
  let u = null; for (const r of conv) if (r.type === 'assistant' && r.message.usage) u = r.message.usage
  if (!u) return 'owner-context-unknown'
  const pct = ((u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.output_tokens || 0)) / GATE.WINDOW_TOKENS * 100
  if (pct >= GATE.CONTEXT_PCT) return 'owner-context-60'
  return 'owner-session-open'
}

// ---- 2) 실행 무결성 ----
const PIN_FILES = Object.freeze([
  'scripts/maia-handoff/live-runner.cjs', 'scripts/maia-handoff/live-guard.cjs', 'scripts/maia-handoff/autopilot.cjs', 'scripts/maia-handoff/handoff-bus.cjs',
  'scripts/maia-handoff/next-link.cjs', 'scripts/maia-handoff/slot-waiter.cjs', 'scripts/maia-handoff/slot-cli.cjs',
  'scripts/maia-handoff/standing-batch.cjs', 'scripts/maia-handoff/approved-bridge.cjs',
  'ops/systemd-user/maia-live-runner.service', 'ops/systemd-user/maia-live-runner.timer', 'docs/multiagent/approvals/2026-12-14-mc-live-owner-scope.json',
])
function manifest(repo, files) {
  const out = []
  for (const f of files || PIN_FILES) { let b; try { b = fs.readFileSync(path.join(repo, f)) } catch (e) { return null } out.push([f, sha(b)]) }
  return { files: out, manifest_sha: sha(JSON.stringify(out)) }
}

// ---- 3) 승인 증거 ----
const OWNER_EVIDENCE_REL = 'docs/multiagent/approvals/2026-12-14-mc-live-owner-scope.json'
const OWNER_FIELDS = ['authority', 'forbidden', 'host', 'kinds', 'max_daily_runs', 'project', 'repo', 'requires', 'schema', 'source_instructions', 'tz', 'valid_date']
const kstDate = (ms) => new Date(ms + 9 * HOUR).toISOString().slice(0, 10)
// 상시 범위 증거(대안 버전): 날짜 1일 대신 명시적 유효 구간(최대 7일, 자정 통과 가능). 같은 경로·같은 manifest 고정을 쓰므로 자동 갱신은 없다 —
// 구간이 끝나면 거부, 내용이 바뀌면 sha 가 달라져 pin·워렌 승인과 어긋난다. 종류는 고정 1개뿐, 알 수 없는 필드·추가 필드는 거부.
const STANDING_SCHEMA = 'maia.live-owner-scope.standing.v1'
const STANDING_KIND = 'mc-verify-summary-v1'
const STANDING_MAX_MS = 7 * 24 * HOUR
const STANDING_FIELDS = ['authority', 'forbidden', 'host', 'kinds', 'max_daily_runs', 'project', 'repo', 'requires', 'revoked', 'schema', 'source_instructions', 'tz', 'valid_from', 'valid_until']
const STANDING_MAX_DAILY = 4 // runner LIMITS.MAX_DAILY_RUNS 와 같은 하드 상한(여기서 높일 수 없다)
const STANDING_FORBIDDEN = Object.freeze(['arbitrary-prompt', 'shell', 'github-push-pr-merge', 'deploy', 'other-projects', 'production-db', 'permission-relaxation', 'user-privilege-change'])
const STANDING_REQUIRES = Object.freeze(['warren-approval-same-commit-and-manifest', 'root-l2-before-install', 'owner-sessions-closed'])
const normTime = (s) => { const ms = Date.parse(s); if (isNaN(ms)) return null; const back = s.endsWith('Z') ? new Date(ms).toISOString().slice(0, 19) + 'Z' : new Date(ms + 9 * HOUR).toISOString().slice(0, 19) + '+09:00'; return back === s ? ms : null }
const STANDING_TIME_RE =/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(Z|\+09:00)$/
// 하루 상한 없음(대표님 2026-12-14 명시 지시): 별도 엄격 스키마에서만, daily_run_cap 이 정확히 'none' 일 때만. max_daily_runs 와 함께 쓸 수 없다(필드 집합이 다름).
// 날짜형·상시형 각각의 만료(valid_date / valid_from~valid_until)·범위·금지·요건·종류 1개 고정은 그대로다. 숫자 상한을 쓰는 기존 스키마의 해석은 바뀌지 않는다.
const NO_CAP = 'none'
const NO_CAP_DATE_SCHEMA = 'maia.live-owner-scope.no-daily-cap.v1'
const NO_CAP_STANDING_SCHEMA = 'maia.live-owner-scope.standing.no-daily-cap.v1'
const swapCap = (fields) => fields.filter((k) => k !== 'max_daily_runs').concat('daily_run_cap').sort()
const NO_CAP_DATE_FIELDS = Object.freeze(swapCap(OWNER_FIELDS))
const NO_CAP_STANDING_FIELDS = Object.freeze(swapCap(STANDING_FIELDS))
// 범위·제한·출처: 상시형·하루 상한 없음 스키마 공통(엄격)
function strictScope(e, want) {
  if (e.project !== want.project || e.host !== want.host || e.repo !== want.repo) return 'owner-evidence-scope'
  if (!Array.isArray(e.kinds) || e.kinds.length !== 1 || e.kinds[0] !== STANDING_KIND || !want.kinds.includes(STANDING_KIND)) return 'owner-evidence-scope'
  // 제한 필드는 키 존재만이 아니라 값이 정확해야 한다(기존 대표님 범위의 금지·요건과 동일, 순서까지 고정)
  if (JSON.stringify(e.forbidden) !== JSON.stringify(STANDING_FORBIDDEN) || JSON.stringify(e.requires) !== JSON.stringify(STANDING_REQUIRES)) return 'owner-evidence-restrictions'
  if (!Array.isArray(e.source_instructions) || !e.source_instructions.length || e.source_instructions.length > 10 || e.source_instructions.some((s) => typeof s !== 'string' || !s || s !== s.trim() || s.length > 200)) return 'owner-evidence-invalid'
  return null
}
function checkStanding(e, nowMs, want, noCap) {
  if (Object.keys(e).sort().join() !== (noCap ? NO_CAP_STANDING_FIELDS : STANDING_FIELDS).join() || e.authority !== 'owner-direct' || e.tz !== 'Asia/Seoul' || e.revoked !== false && e.revoked !== true) return 'owner-evidence-invalid'
  if (e.revoked === true) return 'owner-evidence-revoked'
  const sc = strictScope(e, want); if (sc) return sc
  if (noCap ? e.daily_run_cap !== NO_CAP : !Number.isInteger(e.max_daily_runs) || e.max_daily_runs < 1 || e.max_daily_runs > STANDING_MAX_DAILY) return 'owner-evidence-invalid'
  if (typeof e.valid_from !== 'string' || typeof e.valid_until !== 'string' || !STANDING_TIME_RE.test(e.valid_from) || !STANDING_TIME_RE.test(e.valid_until)) return 'owner-evidence-invalid'
  const a = normTime(e.valid_from); const v = normTime(e.valid_until) // 달력상 없는 날짜(2월 31일 등)·24시 같은 보정 입력은 거부
  if (a == null || v == null) return 'owner-evidence-invalid'
  if (v <= a || v - a > STANDING_MAX_MS) return 'owner-evidence-window'
  if (nowMs < a) return 'owner-evidence-not-yet-valid'
  if (nowMs >= v) return 'owner-evidence-expired'
  return null
}
// 오늘(KST) 날짜의 좁은 범위 승인(기존) 또는 상시 범위 증거(대안)인지. 반환: { ev, sha } 또는 { err }
function readOwnerEvidence(repo, nowMs, want) {
  let raw; try { raw = fs.readFileSync(path.join(repo, OWNER_EVIDENCE_REL)) } catch (e) { return { err: 'owner-evidence-missing' } }
  let e; try { e = JSON.parse(raw) } catch (err) { return { err: 'owner-evidence-invalid' } }
  if (e && typeof e === 'object' && e.schema === STANDING_SCHEMA) { const bad = checkStanding(e, nowMs, want, false); return bad ? { err: bad } : { ev: e, sha: sha(raw) } }
  if (e && typeof e === 'object' && e.schema === NO_CAP_STANDING_SCHEMA) { const bad = checkStanding(e, nowMs, want, true); return bad ? { err: bad } : { ev: e, sha: sha(raw) } }
  if (e && typeof e === 'object' && e.schema === NO_CAP_DATE_SCHEMA) { const bad = checkNoCapDate(e, nowMs, want); return bad ? { err: bad } : { ev: e, sha: sha(raw) } }
  if (!e || Object.keys(e).sort().join() !== OWNER_FIELDS.join() || e.schema !== 'maia.live-owner-scope.v1' || e.authority !== 'owner-direct' || e.tz !== 'Asia/Seoul') return { err: 'owner-evidence-invalid' }
  if (e.project !== want.project || e.host !== want.host || e.repo !== want.repo || !Array.isArray(e.kinds) || !e.kinds.length || e.kinds.some((k) => !want.kinds.includes(k))) return { err: 'owner-evidence-scope' }
  if (e.valid_date !== kstDate(nowMs)) return { err: 'owner-evidence-not-today' }
  return { ev: e, sha: sha(raw) }
}
// 하루 상한 없음 · 날짜형(그 KST 하루만)
function checkNoCapDate(e, nowMs, want) {
  if (Object.keys(e).sort().join() !== NO_CAP_DATE_FIELDS.join() || e.authority !== 'owner-direct' || e.tz !== 'Asia/Seoul') return 'owner-evidence-invalid'
  const sc = strictScope(e, want); if (sc) return sc
  if (e.daily_run_cap !== NO_CAP) return 'owner-evidence-invalid'
  if (typeof e.valid_date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(e.valid_date) || isNaN(Date.parse(e.valid_date + 'T00:00:00+09:00')) || kstDate(Date.parse(e.valid_date + 'T00:00:00+09:00')) !== e.valid_date) return 'owner-evidence-invalid'
  if (e.valid_date !== kstDate(nowMs)) return 'owner-evidence-not-today'
  return null
}
// 검증된 대표님 증거의 하루 실행 상한. 하루 상한 없음 스키마 + 'none' = Infinity(세기는 계속, 막지 않음).
// 숫자 상한(기존 날짜형·상시형) = min(하드 상한, 값) — 기존 해석 그대로. 그 밖(해석 불가·혼합)은 0 = 아무것도 보내지 않는다(fail-closed).
function dailyCapOf(ev, hardMax) {
  if (!ev || typeof ev !== 'object') return 0
  const noCapSchema = ev.schema === NO_CAP_DATE_SCHEMA || ev.schema === NO_CAP_STANDING_SCHEMA
  if (noCapSchema) return ev.daily_run_cap === NO_CAP && !Object.prototype.hasOwnProperty.call(ev, 'max_daily_runs') ? Infinity : 0
  if (Object.prototype.hasOwnProperty.call(ev, 'daily_run_cap')) return 0
  return Number.isInteger(ev.max_daily_runs) && ev.max_daily_runs >= 1 && Number.isInteger(hardMax) && hardMax >= 1 ? Math.min(hardMax, ev.max_daily_runs) : 0
}
const WARREN_DIR = '/mnt/d/BestConsulting_OS/wiki/projects/mission-control/reviews'
const WARREN_FIELDS = ['approved_at', 'exec_commit', 'host', 'kinds', 'manifest_sha', 'owner_evidence_sha', 'project', 'repo', 'review_refs', 'reviewer', 'schema', 'valid_until', 'verdict']
const warrenFile = (dir, commit) => path.join(dir || WARREN_DIR, `mc-live-runner-warren-approval-${String(commit).slice(0, 12)}.json`)
// 워렌 승인: 고정 경로·엄격 필드, 같은 실행 커밋·manifest·대표님 증거, 근거 리뷰 파일이 같은 폴더에 실제로 있어야 한다.
function readWarrenApproval(o) {
  const f = warrenFile(o.warrenDir, o.commit)
  let raw; try { raw = fs.readFileSync(f) } catch (e) { return { err: e.code === 'ENOENT' ? 'warren-approval-missing' : 'warren-approval-unreadable' } }
  let w; try { w = JSON.parse(raw) } catch (e) { return { err: 'warren-approval-invalid' } }
  if (!w || Object.keys(w).sort().join() !== WARREN_FIELDS.join() || w.schema !== 'maia.live-warren-approval.v1' || w.reviewer !== 'warren' || w.verdict !== 'approved') return { err: 'warren-approval-invalid' }
  if (w.project !== o.project || w.host !== o.host || w.repo !== o.repo || w.exec_commit !== o.commit) return { err: 'warren-approval-scope' }
  if (!Array.isArray(w.kinds) || !w.kinds.length || w.kinds.some((k) => !o.kinds.includes(k))) return { err: 'warren-approval-scope' }
  if (w.manifest_sha !== o.manifestSha) return { err: 'warren-approval-manifest' }
  if (w.owner_evidence_sha !== o.ownerEvidenceSha) return { err: 'warren-approval-owner-evidence' }
  const a = Date.parse(w.approved_at); const v = Date.parse(w.valid_until)
  if (isNaN(a) || isNaN(v) || a > o.nowMs + GATE.FUTURE_TOL_MS || o.nowMs >= v || v - a > 7 * 24 * HOUR) return { err: 'warren-approval-time' }
  if (!Array.isArray(w.review_refs) || !w.review_refs.length) return { err: 'warren-approval-refs' }
  for (const r of w.review_refs) if (typeof r !== 'string' || r !== path.basename(r) || !r.endsWith('.md') || !fs.existsSync(path.join(o.warrenDir || WARREN_DIR, r))) return { err: 'warren-approval-refs' }
  return { w, sha: sha(raw), file: f }
}

module.exports = { OWNER_PATHS, GATE, ownerGate, isMc, PIN_FILES, manifest, OWNER_EVIDENCE_REL, readOwnerEvidence, dailyCapOf, NO_CAP, NO_CAP_DATE_SCHEMA, NO_CAP_STANDING_SCHEMA, NO_CAP_DATE_FIELDS, NO_CAP_STANDING_FIELDS, STANDING_SCHEMA, STANDING_FIELDS, STANDING_FORBIDDEN, STANDING_REQUIRES, kstDate, WARREN_DIR, warrenFile, readWarrenApproval, sha }
