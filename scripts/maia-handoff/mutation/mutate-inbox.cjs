'use strict'
// MAIA-A4 WSL→Windows 인계(inbox.cjs, 사양 §3.1·U12) 표적 변이. 실행: node scripts/maia-handoff/mutation/mutate-inbox.cjs scripts/maia-handoff
// 방식: 사본 → 한 곳 치환 → release.test.cjs → 실패면 검출. 대조군 실패면 중단.
// 기대값(2026-12-17): 검출 30/30(코드 L2 r1 반영 8종 포함, 생존 "거부 사유 해시 생략"을 시험으로 고정).
const fs = require('fs'), path = require('path'), os = require('os'), { spawnSync } = require('child_process')
const SRC = path.resolve(process.argv[2]); const F = 'inbox.cjs'
const M = [
  ['송신 ack 대조 제거', 'if (ack.raw !== undefined && ackOk(ack.raw, id, d.claim.sha256)) {', 'if (ack.raw !== undefined) {'],
  ['송신 만료 제거', "if (now() - Date.parse(d.claim.completed_at) > LIMITS.CLAIM_KEEP_MS) { moveKeep(src, OUT.expired, n); return { id, status: 'expired' } }", ''],
  ['송신 거부 바이트 재게시', "if (rejectedSame(IN, id, mine.raw)) return { id, status: 'rejected' }", ''],
  ['송신 충돌을 pending 으로', "        return { id, status: 'conflict' }", "        return { id, status: 'pending' }"],
  ['송신 게시를 rename(덮어쓰기)로', "try { if (IS.publishExclusive(tgt, mine.raw)) return { id, status: 'published' } }", "try { fs.writeFileSync(tgt + '.t', mine.raw); fs.renameSync(tgt + '.t', tgt); return { id, status: 'published' } }"],
  ['청구 재등록 충돌 허용', "return { ok: false, reason: cur.raw !== undefined ? 'outbox-conflict' : 'outbox-unreadable' }", "return { ok: true }"],
  ['닫힌 청구 재등록 허용', "for (const d of [OUT.acked, OUT.expired]) if (fs.existsSync(path.join(d, c.handoff_id + '.json'))) return { ok: false, reason: 'already-closed' }", ''],
  ['크기 제한 제거', "if (Buffer.byteLength(raw, 'utf8') > LIMITS.MAX_BYTES) return { reason: 'too-large' }", ''],
  ['키 집합 검사 제거', "if (keys.length !== FIELDS.length + 1 || !FIELDS.every((k) => keys.includes(k)) || !keys.includes('sha256')) return { reason: 'claim-keys' }", ''],
  ['파일명 대조 제거', "if (j.handoff_id !== nameId) return { reason: 'name-mismatch' }", ''],
  ['해시 검사 제거', "if (j.sha256 !== sha(canon(j))) return { reason: 'sha-mismatch' }", ''],
  ['정규형 검사 제거', "if (encodeClaim(j).raw !== raw) return { reason: 'not-canonical' }", ''],
  ['커밋 형식 제거', "if (!COMMIT_RE.test(c.commit || '')) return 'claim-commit'", ''],
  ['시각 형식 제거', "if (!TS_RE.test(c.completed_at || '') || !Number.isFinite(Date.parse(c.completed_at))) return 'claim-time'", ''],
  ['ID 형식 제거', "if (!hidOk(c.handoff_id) || !ID_RE.test(c.task_id) || !ID_RE.test(c.session_id)) return 'claim-id'", ''],
  ['예약어 허용', '&& !RESERVED.test(x)', ''],
  ['소문자 ID 허용', 'const HID_RE = /^[A-Z0-9](?:[A-Z0-9._-]{0,94}[A-Z0-9])?$/', 'const HID_RE = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,94}[A-Za-z0-9.])?$/'],
  ['문자열 형식 검사 제거', "if (!FIELDS.every((k) => typeof c[k] === 'string')) return 'claim-type'", ''],
  ['만료를 ack 판정 뒤로', "      if (now() - Date.parse(d.claim.completed_at) > LIMITS.CLAIM_KEEP_MS) { moveKeep(src, OUT.expired, n); return { id, status: 'expired' } } // 청구 보존 72h(완료 시각 기준) — 해소 안 된 모든 청구에 먼저 적용(코드 L2)\n      if (ack.raw !== undefined) return { id, status: 'ack-mismatch' } // 다른 내용의 ack = 보류(보고)", "      if (ack.raw !== undefined) return { id, status: 'ack-mismatch' }\n      if (now() - Date.parse(d.claim.completed_at) > LIMITS.CLAIM_KEEP_MS) { moveKeep(src, OUT.expired, n); return { id, status: 'expired' } }"],
  ['충돌 표지 생략', "try { IS.publishExclusive(conflictFile(IN, id), JSON.stringify({ handoff_id: id, sender_sha256: d.claim.sha256 })) }", 'try { }'],
  ['수신 충돌 표지 무시', "if (fs.existsSync(conflictFile(IN, id))) { out.push({ id, status: 'conflict-marked' }); continue }", ''],
  ['수신함 정리 생략', "try { const cur = readMaybe(path.join(IN.root, n)); if (cur.raw === mine.raw) moveKeep(path.join(IN.root, n), IN.done, n); moveKeep(ackF, IN.done, id + '.ack') }", 'try { }'],
  ['거부 사유 해시 생략', "raw_sha: sha(r.raw), at:", 'at:'],
  ['본문 해시 형식 제거', "if (!HEX64.test(c.body_sha256 || '')) return 'claim-body-sha'", ''],
  ['수신 원장 기록 전 ack', "const rec = o.ledger.receiveHandoff(id, d.claim.sha256)\n    if (!rec.ok) {", "const rec = { ok: true }\n    if (!rec.ok) {"],
  ['수신 원장 충돌 무시', "if (!rec.ok) { out.push({ id, status: rec.reason === 'handoff-conflict' ? 'conflict' : 'ledger-failed', reason: rec.reason }); continue }", ''],
  ['수신 ack 기존값 대조 제거', "if (!made) { const a = readMaybe(af); if (a.raw === undefined || !ackOk(a.raw, id, d.claim.sha256)) { out.push({ id, status: 'ack-mismatch' }); continue } }", ''],
  ['임시 파일 1시간 무시', "if (now() - st.mtimeMs > LIMITS.STALE_TMP_MS)", 'if (true)'],
  ['거부 사유 파일 생략', "fs.writeFileSync(dst + '.reason', JSON.stringify({ reason: d.reason, raw_sha: sha(r.raw), at: new Date(now()).toISOString() }))", 'void dst'],
  ['원장 충돌 = 덮어쓰기', "if (cur) return no('handoff-conflict')", '', 'ledger.cjs'],
]

function run(text, file) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ibm-')); const wd = path.join(root, 'maia-handoff')
  fs.cpSync(SRC, wd, { recursive: true, filter: (s) => !s.includes(path.sep + 'mutation') })
  if (text !== null) fs.writeFileSync(path.join(wd, file || F), text)
  const r = spawnSync(process.execPath, ['--test', 'inbox.test.cjs'], { cwd: wd, encoding: 'utf8', timeout: 120000 })
  fs.rmSync(root, { recursive: true, force: true }); return r
}
const ctl = run(null); if (ctl.error || ctl.status !== 0) { console.log('대조군 실패 — 중단'); process.exit(2) }
let killed = 0; const survived = []
for (const [name, a, b, file] of M) {
  const F2 = file || F; const orig = fs.readFileSync(path.join(SRC, F2), 'utf8')
  if (orig.split(a).length !== 2) { survived.push(name + '(적용불가)'); continue }
  const r = run(orig.replace(a, b), F2); if (r.error) survived.push(name + '(시간초과)'); else if (r.status !== 0) killed++; else survived.push(name)
}
console.log(`검출 ${killed}/${M.length}`); console.log('생존: ' + survived.join(' | '))
