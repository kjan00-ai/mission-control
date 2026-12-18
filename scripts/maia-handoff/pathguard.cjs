#!/usr/bin/env node
// MAIA A4 경로·읽기 경계 [MAIA-A4-PATHGUARD-3] — 사양 §2.7-0(읽기 허용 목록·비밀 탐지)·§2.8(경로 정규화).
// 모두 fail-closed: { ok:true, ... } | { ok:false, reason }. 파일 쓰기 없음(검사만).
// - 산출 경로: 저장소 기준 상대 경로 형식 검사 → 부모 구간마다 lstat(링크·junction·reparse 거부, 디렉터리 필수) → 산출 파일 미존재 →
//   부모 realpath 가 저장소 realpath 아래이고 문자 그대로 같은지(대소문자·8.3 별칭 차이 거부).
// - 읽기 허용 목록: git 추적 파일 중 비밀 이름 패턴에 걸리지 않고 내용 비밀 탐지에 걸리지 않는 것만. 미추적·무시 파일은 없음.
// - 도구 판정(훅용): Read 는 허용 목록 파일만, Grep 은 path 가 허용 목록 파일 하나일 때만(디렉터리 검색은 비밀 파일 내용을 읽을 수 있음),
//   Write 는 산출 경로 하나만(직전 재검사). Glob·그 밖 도구는 거부(Glob 은 미추적·비밀 파일 이름을 드러낸다 — 허용 목록은 전달 문구로 준다).
//   입력은 도구별 허용 키만(모르는 키 = 거부), 경로는 정규형만(`..`·`.`·중복 구분자 = 거부), 실행 직전 파일 안전성과 내용 지문을 재확인.
// - 파일 안전성: 저장소 루트부터 부모 구간마다 lstat(링크·junction 거부), 최종은 일반 파일·하드 링크 1개·realpath 문자 그대로 일치.
// - 내용: UTF-8(엄격) 또는 BOM 있는 UTF-16 만 해석, 그 밖(NUL 포함 바이너리·잘못된 인코딩)은 검사 불가 = 허용하지 않음.
'use strict'
const fs = require('fs')
const SR = require('./saferead.cjs')
const path = require('path')
const { spawnSync } = require('child_process')
const X = require('./delegation.cjs')

const LIMITS = Object.freeze({ MAX_SCAN_BYTES: 1024 * 1024, MAX_FILES: 20000 })
const no = (reason, extra) => ({ ok: false, reason, ...(extra || {}) })

// ---------------- 비밀 이름 패턴(경로 전체 소문자 기준) ----------------
const SECRET_NAME_RULES = Object.freeze([
  ['env-file', (b) => b.startsWith('.env') || b.startsWith('.dev.vars')], // 사양 .env* 그대로(.envrc 포함)
  ['key-file', (b) => /\.(pem|key|p12|pfx|jks|keystore|kdbx|ppk|asc|gpg)$/.test(b)],
  ['ssh-key', (b) => b.startsWith('id_')], // 사양 id_* 그대로(보수적)
  ['credential-name', (b) => /credential|secret|passwd|password/.test(b)],
  ['rc-auth', (b) => b === '.npmrc' || b === '.netrc' || b === '.pgpass' || b === '.pypirc' || b === '_netrc'],
  ['claude-settings', (b, p) => /(^|\/)\.claude\/settings[^/]*\.json$/.test(p)],
  ['cloud-creds', (b, p) => /(^|\/)\.(aws|azure|gcloud|kube|docker)\//.test(p) || b === 'kubeconfig'],
])
function secretName(rel) {
  const p = rel.toLowerCase(); const b = p.split('/').pop()
  for (const [id, f] of SECRET_NAME_RULES) if (f(b, p)) return id
  return null
}

// ---------------- 내용 비밀 탐지(토큰 형식) ----------------
// 정규식 하나로 '범위 무제한'과 '선형 시간'을 함께 만족시키기 어려운 규칙은 한 번 훑는 스캐너로 쓴다(.test 를 가진 객체).
// 수정 이력: 상한 없는 정규식 = 제곱 시간(256KB 41초), 상한 둔 정규식 = 공백 33칸 정렬 등 실제 비밀 누락(L2 Codex BLOCKER).
const WS = /\s/ // 기존 정규식 \s 와 같은 집합(NBSP·U+2028 등 유니코드 공백 포함) — 좁히면 정렬 공백 누락(L2 r2)
const isWs = (c) => c !== undefined && WS.test(c)
const VAL_CH = /[A-Za-z0-9+/_\-.~=]/
const ASSIGN = Object.freeze({ KW: /api[_-]?key|secret|token|passw(?:or)?d|auth|private[_-]?key|access[_-]?key|credential/i, MIN: 16, CAP: 512 })
// 키워드를 품은 식별자 [quote] 공백* [:=] 공백* [quote] 값 — 값은 16자 이상, 숫자·영문 혼합, 뒤가 '(' 가 아님(호출식 제외).
// 숫자 없는 값(영문만)은 의도적으로 놓친다 — `authMode = "oauthprovidersettings"` 같은 설정 이름 오탐을 막는 대가.
// 값이 CAP 자에 이르면 끝까지 판정하지 않고 비밀로 본다(fail-closed) — 같은 값을 여러 키워드가 다시 훑는 제곱 시간을 막는다.
// 공백·식별자는 상한 없음: 공백 구간은 바로 앞 식별자 하나만 훑고, 식별자는 정규식 /g 로 겹치지 않게 한 번씩만 본다.
const assignedSecret = Object.freeze({ test(text) {
  const IDENT = /[A-Za-z0-9_-]+/g; let m // 하이픈 포함: api-key·x-auth-token 이 끊기면 키워드를 못 본다(L2 r2 합의 BLOCKER)
  while ((m = IDENT.exec(text))) {
    if (!ASSIGN.KW.test(m[0])) continue
    let i = IDENT.lastIndex
    if (text[i] === '"' || text[i] === "'") i++
    while (i < text.length && isWs(text[i])) i++
    if (text[i] !== ':' && text[i] !== '=') continue
    i++; while (i < text.length && isWs(text[i])) i++
    if (text[i] === '"' || text[i] === "'") i++
    let n = 0; let dig = false; let alp = false
    while (i + n < text.length && n < ASSIGN.CAP && VAL_CH.test(text[i + n])) { const c = text[i + n]; if (c >= '0' && c <= '9') dig = true; else if (/[A-Za-z]/.test(c)) alp = true; n++ }
    if (n >= ASSIGN.CAP) return true
    if (n >= ASSIGN.MIN && dig && alp && text[i + n] !== '(') return true
  }
  return false
} })
// JWT: header.payload.signature. 정규식은 '-' 뒤마다 다시 시작해 'eyJ-' 반복에서 제곱 시간 → eyJ 구간을 겹치지 않게 한 번씩만 본다.
const jwtToken = Object.freeze({ test(text) {
  const SEG = /eyJ[A-Za-z0-9_-]*/g; const REST = /eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10}/y; let m
  while ((m = SEG.exec(text))) {
    if (m[0].length < 13 || text[SEG.lastIndex] !== '.') continue
    REST.lastIndex = SEG.lastIndex + 1; if (REST.test(text)) return true
  }
  return false
} })
const SECRET_CONTENT_RULES = Object.freeze([
  ['private-key-block', /-----BEGIN (?:RSA |EC |DSA |OPENSSH |ENCRYPTED |PGP )?PRIVATE KEY(?: BLOCK)?-----/],
  ['aws-access-key', /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/],
  ['github-token', /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{40,})\b/],
  ['slack-token', /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/],
  ['anthropic-key', /\bsk-ant-[A-Za-z0-9_-]{20,}/],
  ['openai-key', /\bsk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{32,}/],
  ['google-api-key', /\bAIza[0-9A-Za-z_-]{35}\b/],
  ['telegram-bot-token', /\b\d{8,10}:AA[A-Za-z0-9_-]{33}\b/],
  ['cloudflare-token', /\b(?:cfut|cfat)_[A-Za-z0-9_-]{30,}/],
  ['stripe-key', /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{20,}\b/],
  ['jwt', jwtToken],
  ['gitlab-token', /\bglpat-[A-Za-z0-9_-]{20,}/],
  ['npm-token', /\bnpm_[A-Za-z0-9]{36}\b/],
  ['azure-conn', /AccountKey=[A-Za-z0-9+/=]{40,}/],
  ['assigned-secret', assignedSecret],
  // 줄 안 공백·문자만 — \s 나 줄 끝 문자를 삼키면 m 모드의 다음 시작점(\n·\r·U+2028·U+2029 뒤)마다 끝까지 다시 훑는다(공백 줄 1MB 319초, '\r[env.' 반복 6초).
  // CRLF 는 JS m 모드 $ 가 \r 앞에서도 맞으므로 따로 처리하지 않는다(시험으로 고정).
  ['toml-vars-block', /^[ \t]*\[(?:env\.[^\]\r\n\u2028\u2029]+\.)?vars\][ \t]*$/m],
])
// 바이트 → 문자열. UTF-8(엄격) 또는 BOM 있는 UTF-16LE/BE 만. 그 밖은 null(검사 불가).
function decodeText(buf) {
  try { // 잘못된 인코딩(홀수 길이 UTF-16·짝 없는 대리쌍·잘못된 UTF-8)은 예외가 아니라 null — 허용 목록 작성 전체가 멈추지 않게
    if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) return new TextDecoder('utf-16le', { fatal: true }).decode(buf.subarray(2))
    if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) return new TextDecoder('utf-16be', { fatal: true }).decode(buf.subarray(2))
    if (buf.includes(0)) return null
    return new TextDecoder('utf-8', { fatal: true }).decode(buf)
  } catch (e) { return null }
}
function scanSecrets(text) {
  if (typeof text !== 'string') return ['not-text']
  const hits = []; for (const [id, re] of SECRET_CONTENT_RULES) if (re.test(text)) hits.push(id)
  return hits
}

// ---------------- 경로 ----------------
const isWin = (o) => ((o && o.platform) || process.platform) === 'win32'
const sameStr = (a, b, win) => (win ? a.toLowerCase() === b.toLowerCase() : a === b)
function underRoot(child, root, win) {
  const rel = path.relative(root, child); if (rel === '' ) return true
  return !rel.startsWith('..') && !path.isAbsolute(rel) && (!win || !/^[A-Za-z]:/.test(rel))
}
// 형식(§2.8): delegation.relOk + 혼합 경로(WSL·Windows) 거부
function relShapeOk(rel) {
  if (!X.relOk(rel)) return false
  if (/^mnt\/[a-z]\//i.test(rel) || /^(?:\\\\|\/\/)/.test(rel)) return false
  return true
}
// 산출 경로 검사. o: { platform? } — 반환 { ok, abs, repoReal }
function checkOutputPath(repo, rel, o) {
  const win = isWin(o)
  if (typeof repo !== 'string' || !path.isAbsolute(repo)) return no('repo-not-absolute')
  if (!relShapeOk(rel)) return no('path-shape')
  let repoReal; try { repoReal = fs.realpathSync.native(repo) } catch (e) { return no('repo-missing') }
  const segs = rel.split('/'); let cur = repoReal
  for (let i = 0; i < segs.length - 1; i++) {
    cur = path.join(cur, segs[i]); let st
    try { st = fs.lstatSync(cur) } catch (e) { return no('parent-missing', { at: segs.slice(0, i + 1).join('/') }) }
    if (st.isSymbolicLink()) return no('parent-link', { at: segs.slice(0, i + 1).join('/') }) // Windows junction 도 여기(lstat)
    if (!st.isDirectory()) return no('parent-not-dir', { at: segs.slice(0, i + 1).join('/') })
  }
  const parent = cur; let pReal
  try { pReal = fs.realpathSync.native(parent) } catch (e) { return no('parent-missing') }
  if (!underRoot(pReal, repoReal, win)) return no('parent-escape')
  if (pReal !== parent) return no('parent-alias') // 대소문자·8.3·reparse 로 실제 경로가 다르면 거부(문자 그대로 일치만)
  const abs = path.join(parent, segs[segs.length - 1])
  try { fs.lstatSync(abs); return no('output-exists') } catch (e) { if (e.code !== 'ENOENT') return no('output-stat') }
  return { ok: true, abs, repoReal }
}

// ---------------- 파일 안전성(읽기 대상) ----------------
const shaHex = (buf) => require('crypto').createHash('sha256').update(buf).digest('hex')
// 반환 { ok, abs, buf } — 링크·junction·하드 링크·별칭·저장소 밖이면 거부. 내용 바이트도 돌려준다(지문용).
function safeFile(repoReal, rel, o) {
  try {
    if (!relShapeOk(rel)) return no('path-shape')
    const segs = rel.split('/'); let cur = repoReal
    for (let i = 0; i < segs.length; i++) {
      cur = path.join(cur, segs[i]); const st = fs.lstatSync(cur)
      if (st.isSymbolicLink()) return no(i < segs.length - 1 ? 'parent-link' : 'link')
      if (i < segs.length - 1 && !st.isDirectory()) return no('parent-not-dir')
      if (i === segs.length - 1) {
        if (!st.isFile()) return no('not-file')
        if (st.nlink !== 1) return no('hardlink')
        if (st.size > LIMITS.MAX_SCAN_BYTES) return no('too-large')
      }
    }
    const real = fs.realpathSync.native(cur)
    if (real !== cur || !underRoot(real, repoReal, isWin(o))) return no('alias')
    const rb = SR.readBounded(cur, LIMITS.MAX_SCAN_BYTES) // 크기 확인과 읽기 사이에 커져도 상한 밖은 읽지 않는다(v0.3 코드 L2 r2)
    if (rb.raw === undefined) return no(rb.err === 'too-large' ? 'too-large' : rb.missing ? 'missing' : 'io-error')
    const buf = rb.buf
    return { ok: true, abs: cur, buf }
  } catch (e) { return no(e && e.code === 'ENOENT' ? 'missing' : 'io-error') }
}

// ---------------- 읽기 허용 목록 ----------------
// 반환 { ok, files:Map<rel, sha256>, excluded:[{rel,reason}], repoReal }
function readAllowlist(repo, o) {
  let repoReal; try { repoReal = fs.realpathSync.native(repo) } catch (e) { return no('repo-missing') }
  const r = spawnSync('git', ['-C', repoReal, 'ls-files', '-z', '--cached', '--full-name'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  if (r.error || r.status !== 0) return no('git-ls-files-failed')
  const all = r.stdout.split('\0').filter(Boolean)
  if (all.length > LIMITS.MAX_FILES) return no('too-many-files')
  const files = new Map(); const excluded = []
  for (const rel of all) {
    const nm = secretName(rel); if (nm) { excluded.push({ rel, reason: 'name:' + nm }); continue }
    const sf = safeFile(repoReal, rel, o); if (!sf.ok) { excluded.push({ rel, reason: sf.reason }); continue }
    const text = decodeText(sf.buf); if (text === null) { excluded.push({ rel, reason: 'undecodable' }); continue }
    const hits = scanSecrets(text); if (hits.length) { excluded.push({ rel, reason: 'content:' + hits.join(',') }); continue }
    files.set(rel, shaHex(sf.buf))
  }
  return { ok: true, files, excluded, repoReal }
}

// ---------------- 도구 판정(실행 전 훅에서 사용) ----------------
// ctx: { repoReal, allow:Map<rel,sha256>, outputRel, platform? }
// 경로는 정규형만: 절대경로면 저장소 아래의 정규형 그대로, 상대경로면 `..`·`.`·빈 구간 없음. 검사한 문자열이 곧 도구가 여는 경로가 되도록.
function toRel(ctx, p) {
  if (typeof p !== 'string' || p === '' || p.includes('\0')) return null
  const win = isWin(ctx)
  if (path.isAbsolute(p)) {
    if (path.normalize(p) !== p || /[\\/]$/.test(p)) return null
    if (!underRoot(p, ctx.repoReal, win)) return null
    const rel = path.relative(ctx.repoReal, p).split(path.sep).join('/')
    if (!win && path.join(ctx.repoReal, ...rel.split('/')) !== p) return null
    return relShapeOk(rel) ? rel : null
  }
  const rel = win ? p.split('\\').join('/') : p
  return relShapeOk(rel) ? rel : null
}
function allowKey(ctx, rel) {
  if (rel === null) return null
  if (ctx.allow.has(rel)) return rel
  if (isWin(ctx)) for (const a of ctx.allow.keys()) if (a.toLowerCase() === rel.toLowerCase()) return a
  return null
}
// 실행 직전 재확인: 허용 목록 파일이 지금도 안전한 일반 파일이고 내용이 목록 작성 때와 같은지
function readOk(ctx, p) {
  const key = allowKey(ctx, toRel(ctx, p)); if (!key) return no('read-not-allowed')
  const sf = safeFile(ctx.repoReal, key, ctx); if (!sf.ok) return no('read-recheck:' + sf.reason)
  if (shaHex(sf.buf) !== ctx.allow.get(key)) return no('read-changed')
  return { ok: true }
}
const KEYS = Object.freeze({
  Read: ['file_path', 'offset', 'limit'],
  Grep: ['pattern', 'path', 'output_mode', '-i', '-n', '-A', '-B', '-C', 'context', 'head_limit', 'offset', 'multiline'],
  Write: ['file_path', 'content'],
})
function toolAllowed(ctx, toolUse) {
  try {
    if (!ctx || !ctx.repoReal || !(ctx.allow instanceof Map) || typeof ctx.outputRel !== 'string') return no('ctx-invalid')
    if (!toolUse || typeof toolUse.name !== 'string' || !toolUse.input || typeof toolUse.input !== 'object' || Array.isArray(toolUse.input)) return no('tool-unknown')
    const i = toolUse.input; const keys = KEYS[toolUse.name]
    if (!keys) return no('tool-not-allowed')
    for (const k of Object.keys(i)) if (!keys.includes(k)) return no('input-key:' + k) // 검사하지 않는 입력으로 범위를 넓히는 것 차단
    switch (toolUse.name) {
      case 'Read': return readOk(ctx, i.file_path)
      case 'Grep': return i.path === undefined ? no('grep-needs-file') : readOk(ctx, i.path)
      case 'Write': {
        const rel = toRel(ctx, i.file_path); if (rel === null || !sameStr(rel, ctx.outputRel, isWin(ctx))) return no('write-not-output')
        const re = checkOutputPath(ctx.repoReal, ctx.outputRel, ctx); return re.ok ? { ok: true } : no('write-recheck:' + re.reason)
      }
      default: return no('tool-not-allowed')
    }
  } catch (e) { return no('tool-check-error') }
}

// 완료 후 산출물 검사(§2.7-0): 실물이 경계 안 일반 파일(링크·하드 링크·별칭 아님), 해석 가능한 텍스트, 비밀 없음
function checkOutputFile(repoReal, rel, o) {
  const sf = safeFile(repoReal, rel, o)
  if (!sf.ok) return no(sf.reason === 'missing' ? 'output-missing' : 'output-' + sf.reason)
  const text = decodeText(sf.buf); if (text === null) return no('output-undecodable')
  const hits = scanSecrets(text); if (hits.length) return no('output-secret', { hits })
  return { ok: true, bytes: sf.buf.length, sha256: shaHex(sf.buf) }
}

module.exports = { LIMITS, SECRET_NAME_RULES, SECRET_CONTENT_RULES, secretName, scanSecrets, decodeText, relShapeOk, checkOutputPath, safeFile, readAllowlist, toolAllowed, checkOutputFile, underRoot, KEYS }
