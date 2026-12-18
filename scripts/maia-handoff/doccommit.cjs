'use strict'
// MAIA-A4 doc-one 산출 커밋 [MAIA-A4-DOCCOMMIT-1] — 설계 v0.2 §2.4·§2.5·§2.6(docs/multiagent/reports/2026-12-17-maia-a4-progress-chain-design.md).
// 커밋 = "부모 = 발사 기준, 변경 = 산출 파일 1개 추가" 뿐인 결정적 커밋(작성자·시각·메시지 고정 → 같은 영수증이면 같은 커밋 ID).
//   결정성이 재시작 복구의 근거다: 다시 계산한 커밋 = 지금 HEAD 이면 이미 만든 것(재발견), 아니면 새로 만들지 않고 보류.
// verifyDocCommit 은 커밋기·관리기(다음 신호 전)·채널(선행 결합)이 같은 규칙으로 쓰는 구조·내용 검증이다.
// 이 모듈은 작업 폴더·인덱스·참조를 바꾸지 않는다(객체 쓰기만 — 참조 없는 객체는 무해). 참조 갱신은 커밋기만 한다.
const fs = require('fs')
const os = require('os')
const path = require('path')
const crypto = require('crypto')
const { spawnSync } = require('child_process')

const COMMIT_RE = /^[0-9a-f]{40}([0-9a-f]{24})?$/
const REL_RE = /^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/
const IDENT = Object.freeze({ name: 'MAIA doc-one', email: 'maia-doc-one@localhost.invalid' })
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex')
const relOk = (rel) => typeof rel === 'string' && REL_RE.test(rel) && !rel.split('/').includes('..') && !rel.split('/').includes('.')

// 사용자·전역 git 설정(서명·훅·필터·자동 변환)과 상속된 GIT_* 환경(GIT_DIR·GIT_WORK_TREE·GIT_INDEX_FILE·GIT_CONFIG_* 등)의 영향을 끊는다(코드 L2 r1).
//   -C <repo> 만이 저장소를 정한다. 커밋 직렬화 설정(인코딩)은 고정값.
function cleanEnv(extra) {
  const env = {}; for (const [k, v] of Object.entries(process.env)) if (!/^GIT_/i.test(k)) env[k] = v
  return { ...env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: os.devNull, GIT_TERMINAL_PROMPT: '0', ...(extra || {}) }
}
function git(repo, args, o) {
  o = o || {}
  const env = cleanEnv(o.env)
  return spawnSync('git', ['-C', repo, '-c', 'core.autocrlf=false', '-c', 'core.fsmonitor=false', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=' + os.devNull, '-c', 'i18n.commitEncoding=UTF-8', ...args], { encoding: o.buffer ? 'buffer' : 'utf8', input: o.input, env, timeout: 30000, maxBuffer: 8 * 1024 * 1024, windowsHide: true })
}
const out = (r) => (r.status === 0 ? String(r.stdout).trim() : null)

// 결정적 커밋 객체를 만들고(참조 갱신 없음) ID 를 돌려준다.
//   f = { task_id, baseline_head, output_rel, completed_at(초 단위 ISO), receipt_sha(영수증 내용 해시) }, buf = 산출 파일 바이트
function makeCommit(repo, f, buf) {
  if (!COMMIT_RE.test(f.baseline_head || '') || !relOk(f.output_rel) || !/^[0-9a-f]{64}$/.test(f.receipt_sha || '')) return { reason: 'field' }
  const t = Date.parse(f.completed_at); if (!Number.isFinite(t)) return { reason: 'field' }
  if (git(repo, ['cat-file', '-e', f.baseline_head + ':' + f.output_rel]).status === 0) return { reason: 'output-in-baseline' } // 추가만(수정 아님)
  const blob = out(git(repo, ['hash-object', '-w', '--no-filters', '--stdin'], { input: buf })); if (!blob) return { reason: 'git-blob' }
  const idx = path.join(os.tmpdir(), 'maia-doccommit-' + process.pid + '-' + crypto.randomBytes(6).toString('hex'))
  try {
    const env = { GIT_INDEX_FILE: idx }
    if (git(repo, ['read-tree', f.baseline_head], { env }).status !== 0) return { reason: 'git-read-tree' }
    if (git(repo, ['update-index', '--add', '--cacheinfo', '100644,' + blob + ',' + f.output_rel], { env }).status !== 0) return { reason: 'git-update-index' }
    const tree = out(git(repo, ['write-tree'], { env })); if (!tree) return { reason: 'git-write-tree' }
    const date = '@' + Math.floor(t / 1000) + ' +0000'
    const cenv = { GIT_AUTHOR_NAME: IDENT.name, GIT_AUTHOR_EMAIL: IDENT.email, GIT_AUTHOR_DATE: date, GIT_COMMITTER_NAME: IDENT.name, GIT_COMMITTER_EMAIL: IDENT.email, GIT_COMMITTER_DATE: date }
    const msg = `docs(maia-doc-one): ${f.task_id}\n\nmaia-receipt: ${f.receipt_sha}\n`
    const commit = out(git(repo, ['commit-tree', tree, '-p', f.baseline_head, '-F', '-'], { env: cenv, input: msg })); if (!commit) return { reason: 'git-commit-tree' }
    return { commit, blob }
  } finally { try { fs.unlinkSync(idx) } catch (e) { /* 없음 */ } }
}

// 구조·내용 검증: 부모 정확히 1개(want.parent 가 있으면 그 값), 부모 대비 변경 = "A <output_rel>" 1줄(일반 파일 100644),
//   그 blob 의 sha256 = want.file_sha(있으면). 반환 { ok, parent, blob_sha256 } | { reason }
function verifyDocCommit(repo, commit, want) {
  want = want || {}
  if (!COMMIT_RE.test(commit || '') || !relOk(want.output_rel)) return { reason: 'field' }
  const ps = out(git(repo, ['rev-list', '--parents', '-n', '1', commit + '^{commit}'])); if (!ps) return { reason: 'commit-unknown' }
  const parts = ps.split(' ')
  if (parts.length !== 2) return { reason: 'parents-not-one' }
  const parent = parts[1]
  if (want.parent && parent !== want.parent) return { reason: 'parent-mismatch' }
  const d = git(repo, ['diff-tree', '--no-commit-id', '-r', '--no-renames', '-z', '--raw', parent, commit])
  if (d.status !== 0) return { reason: 'git-diff-tree' }
  const z = String(d.stdout).split('\0').filter((x) => x !== '')
  // --raw -z: ":<srcmode> <dstmode> <srcsha> <dstsha> <status>" 다음 경로
  if (z.length !== 2) return { reason: 'change-not-one' }
  const m = /^:(\d{6}) (\d{6}) ([0-9a-f]+) ([0-9a-f]+) ([A-Z])$/.exec(z[0])
  if (!m || m[5] !== 'A' || m[2] !== '100644' || z[1] !== want.output_rel) return { reason: 'change-not-add-output' }
  const blob = git(repo, ['cat-file', 'blob', m[4]], { buffer: true }); if (blob.status !== 0) return { reason: 'blob-unreadable' }
  const bsha = sha(blob.stdout)
  if (want.file_sha && bsha !== want.file_sha) return { reason: 'content-mismatch' }
  return { ok: true, parent, blob_sha256: bsha, blob: m[4] }
}

module.exports = { IDENT, makeCommit, verifyDocCommit, git, cleanEnv, relOk }
