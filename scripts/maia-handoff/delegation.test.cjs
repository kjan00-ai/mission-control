'use strict'
// MAIA-A4-DELEG-1 시험: 임시 키만. 실제 키·원장·네트워크 접근 없음.
// 루트 키 서명은 (1) 실제 OpenSSH ssh-keygen -Y sign 과 (2) 이 파일의 JS 서명기 두 가지로 만들고, JS 서명기는 ssh-keygen -Y verify 로 역검증한다.
// sk-ssh-ed25519 경로는 하드웨어 키가 없어 JS 합성 서명으로만 시험한다(독립 구현 대조 없음 — 한계).
const test = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const crypto = require('crypto')
const { spawnSync } = require('child_process')
const X = require('./delegation.cjs')

const H = 3600 * 1000
const NOW = Date.parse('2026-12-16T00:00:00.000Z')
const iso = (ms) => new Date(ms).toISOString()
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'deleg-'))

// ---- 키·SSH 도우미 ----
const rawPk = (priv) => Buffer.from(crypto.createPublicKey(priv).export({ format: 'jwk' }).x, 'base64url')
function pubBlob(priv, app) {
  if (app) return Buffer.concat([X.wstr(Buffer.from('sk-ssh-ed25519@openssh.com')), X.wstr(rawPk(priv)), X.wstr(Buffer.from(app))])
  return Buffer.concat([X.wstr(Buffer.from('ssh-ed25519')), X.wstr(rawPk(priv))])
}
function jsSshsig(priv, message, ns, opt) {
  opt = opt || {}
  const halg = opt.halg || 'sha512'
  const pb = pubBlob(priv, opt.app)
  const mh = crypto.createHash(halg).update(message).digest()
  const toSign = Buffer.concat([Buffer.from('SSHSIG'), X.wstr(Buffer.from(ns)), X.wstr(Buffer.alloc(0)), X.wstr(Buffer.from(halg)), X.wstr(mh)])
  let sigBlob
  if (opt.app) {
    const flags = opt.flags === undefined ? 0x01 : opt.flags; const ctr = Buffer.alloc(4); ctr.writeUInt32BE(7)
    const signed = Buffer.concat([crypto.createHash('sha256').update(Buffer.from(opt.app)).digest(), Buffer.from([flags]), ctr, crypto.createHash('sha256').update(toSign).digest()])
    sigBlob = Buffer.concat([X.wstr(Buffer.from('sk-ssh-ed25519@openssh.com')), X.wstr(crypto.sign(null, signed, priv)), Buffer.from([flags]), ctr])
  } else sigBlob = Buffer.concat([X.wstr(Buffer.from('ssh-ed25519')), X.wstr(crypto.sign(null, toSign, priv))])
  const ver = Buffer.alloc(4); ver.writeUInt32BE(1)
  return Buffer.concat([Buffer.from('SSHSIG'), ver, X.wstr(pb), X.wstr(Buffer.from(ns)), X.wstr(Buffer.alloc(0)), X.wstr(Buffer.from(halg)), X.wstr(sigBlob)]).toString('base64')
}

const R = crypto.generateKeyPairSync('ed25519').privateKey
const R_FPR = X.sshFpr(pubBlob(R))
const R2 = crypto.generateKeyPairSync('ed25519').privateKey
const KP = crypto.generateKeyPairSync('ed25519')
const KP_SPKI = KP.publicKey.export({ type: 'spki', format: 'der' })
const KP_FPR = crypto.createHash('sha256').update(KP_SPKI).digest('hex')
const KP2 = crypto.generateKeyPairSync('ed25519')
const REPO = '/home/bestconsulting/mission-control'

// ---- 철회 원장 ----
function revEntry(prev, seq, target_type, target, signer, mut) {
  const r = { schema: X.R_SCHEMA, seq, prev_sha: prev, target_type, target, reason: 'test', at: iso(NOW - H) }
  if (mut) mut(r)
  r.sig = jsSshsig(signer || R, X.canon(X.DOMAIN.rSig, X.R_FIELDS, r), X.NS.revocation)
  return r
}
function ledger(specs) { // specs: [[type, target], ...]
  const out = []; let prev = X.GENESIS
  specs.forEach(([t, g], k) => { const r = revEntry(prev, k + 1, t, g); out.push(X.toJson(X.R_FIELDS, r)); prev = X.digest(X.DOMAIN.rDigest, X.R_FIELDS, r) })
  return out
}
const revOf = (entries, last) => X.verifyRevocations(entries, R_FPR, last || null)

// ---- 위임서 ----
function dFields(over) {
  return Object.assign({ schema: X.D_SCHEMA, delegation_id: 'D-MC-20261216-01', project: 'MC', route: 'MC_DESKTOP', repo: REPO, root_key_fpr: R_FPR,
    sub_key_fpr: KP_FPR, sub_key_spki: KP_SPKI.toString('base64'), kinds: ['mc-doc-one-v1'], write_globs: ['docs/multiagent/reports/doc-one/*.md'], deny: ['push', 'secret-file'],
    max_tasks: 20, max_tasks_per_day: 5, l2_policy_min: 'none', revocation_seq: 0, revocation_head_sha: X.GENESIS, policy_version: 1,
    issued_at: iso(NOW - H), expires_at: iso(NOW + 6 * 24 * H) }, over || {})
}
function signD(d, signer, opt) { d.sig = jsSshsig(signer || R, X.canon(X.DOMAIN.dSig, X.D_FIELDS, d), (opt && opt.ns) || X.NS.delegation, opt); return d }
const dRaw = (over, signer, opt) => X.toJson(X.D_FIELDS, signD(dFields(over), signer, opt))
const vD = (raw, rev, now) => X.verifyDelegation(raw, { rootFpr: R_FPR, rev: rev || revOf([]), now: now === undefined ? NOW : now })

// ---- 승인 ----
function aFields(dv, over) {
  return Object.assign({ approved_at: iso(NOW - 60000), candidate_id: 'CAND-1', candidate_list_sha: 'a'.repeat(64), delegation_id: dv.d.delegation_id, delegation_sha: dv.sha,
    expires_at: iso(NOW + 3 * H), issuer_seq: 1, key_fpr: KP_FPR, kind: 'mc-doc-one-v1', l2_policy: 'none', nonce: '0123456789ab',
    output_rel: 'docs/multiagent/reports/doc-one/MC-DOC-1.md', predecessor_commit: 'd'.repeat(40), predecessor_completed_at: iso(NOW - 3600000).slice(0, 19) + 'Z', predecessor_end_uuid: 'e1b2c3d4-0000-4000-8000-000000000001', predecessor_task_id: 'MC-PRE-1', project: 'MC', repo: REPO, request_id: 'MC-DOC-1', route: 'MC_DESKTOP',
    session_id: 'f838a308-836d-4cb6-97eb-7b9018fb27d2', signal_id: 'MC-TASK_COMPLETED-0123456789abcdef', spec_sha: 'b'.repeat(64), text_sha: 'c'.repeat(64) }, over || {})
}
const aRaw = (dv, over, key) => X.toJson(X.A_FIELDS, X.signApproval(aFields(dv, over), key || KP.privateKey))
const vA = (raw, dv, now, repo) => X.verifyApproval(raw, dv, { now: now === undefined ? NOW : now, repo: repo === undefined ? REPO : repo })
const goodD = () => vD(dRaw())

// ================= 시험 =================
test('정상 경로: D 검증 → 승인 검증 → 수량', () => {
  const dv = goodD(); assert.strictEqual(dv.ok, true, dv.reason)
  assert.deepStrictEqual(dv.effectiveDeny, X.DENY_TOKENS.slice())
  const av = vA(aRaw(dv), dv); assert.strictEqual(av.ok, true, av.reason)
  assert.strictEqual(X.quotaOk(dv.d, { total: 19, today: 4 }).ok, true)
})

test('OpenSSH 상호운용: ssh-keygen -Y sign 서명을 검증한다', (t) => {
  const has = spawnSync('ssh-keygen', ['-?'], { encoding: 'utf8' }); if (has.error && has.error.code === 'ENOENT') { t.skip('ssh-keygen 없음'); return }; assert.ok(!has.error, String(has.error))
  const d = tmp(); const kf = path.join(d, 'r')
  assert.strictEqual(spawnSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', kf]).status, 0)
  const pubLine = fs.readFileSync(kf + '.pub', 'utf8').trim(); const pb = Buffer.from(pubLine.split(' ')[1], 'base64'); const fpr = X.sshFpr(pb)
  const msg = Buffer.from('{"domain":"x","v":[["a","한글"]]}', 'utf8'); const mf = path.join(d, 'm'); fs.writeFileSync(mf, msg)
  const s = spawnSync('ssh-keygen', ['-Y', 'sign', '-f', kf, '-n', X.NS.delegation, mf], { encoding: 'utf8' }); assert.strictEqual(s.status, 0, s.stderr)
  const armored = fs.readFileSync(mf + '.sig', 'utf8'); const b64 = armored.replace(/-----[^-]+-----/g, '').replace(/\s+/g, '')
  const v = X.verifySshsig(b64, msg, X.NS.delegation); assert.strictEqual(v.ok, true, v.reason); assert.strictEqual(v.fpr, fpr)
  assert.strictEqual(X.verifySshsig(b64, Buffer.concat([msg, Buffer.from(' ')]), X.NS.delegation).reason, 'sshsig-invalid')
  assert.strictEqual(X.verifySshsig(b64, msg, X.NS.revocation).reason, 'sshsig-namespace')
})

test('역방향 상호운용: JS SSHSIG 를 ssh-keygen -Y verify 가 받는다', (t) => {
  const has = spawnSync('ssh-keygen', ['-?'], { encoding: 'utf8' }); if (has.error && has.error.code === 'ENOENT') { t.skip('ssh-keygen 없음'); return }; assert.ok(!has.error, String(has.error))
  const d = tmp(); const msg = Buffer.from('maia-interop', 'utf8'); const mf = path.join(d, 'm'); fs.writeFileSync(mf, msg)
  const b64 = jsSshsig(R, msg, X.NS.delegation)
  fs.writeFileSync(mf + '.sig', '-----BEGIN SSH SIGNATURE-----\n' + b64.match(/.{1,70}/g).join('\n') + '\n-----END SSH SIGNATURE-----\n')
  const allowed = path.join(d, 'allowed'); fs.writeFileSync(allowed, 'owner ssh-ed25519 ' + rawSshPub(R) + '\n')
  const r = spawnSync('ssh-keygen', ['-Y', 'verify', '-f', allowed, '-I', 'owner', '-n', X.NS.delegation, '-s', mf + '.sig'], { input: msg, encoding: 'utf8' })
  assert.strictEqual(r.status, 0, r.stdout + r.stderr)
})
const rawSshPub = (priv) => pubBlob(priv).toString('base64')

test('sk-ssh-ed25519: 접촉 플래그 있으면 통과, 없으면 거부, 위조 거부', () => {
  const msg = Buffer.from('m'); const ok = X.verifySshsig(jsSshsig(R, msg, 'n', { app: 'ssh:' }), msg, 'n')
  assert.strictEqual(ok.ok, true, ok.reason); assert.strictEqual(ok.fpr, X.sshFpr(pubBlob(R, 'ssh:')))
  assert.strictEqual(X.verifySshsig(jsSshsig(R, msg, 'n', { app: 'ssh:', flags: 0x04 }), msg, 'n').reason, 'sshsig-no-user-presence')
  assert.strictEqual(X.verifySshsig(jsSshsig(R, msg, 'n', { app: 'ssh:' }), Buffer.from('x'), 'n').reason, 'sshsig-invalid')
})

test('엄격 파서: 중복 키·부동소수·음수·중첩·불리언·후행 문자·크기 초과 거부', () => {
  assert.strictEqual(X.parseStrict('{"a":"1","a":"2"}', 100).reason, 'parse-duplicate-key')
  assert.strictEqual(X.parseStrict('{"a":1.5}', 100).reason, 'parse-number')
  assert.strictEqual(X.parseStrict('{"a":1e3}', 100).reason, 'parse-number')
  assert.strictEqual(X.parseStrict('{"a":-1}', 100).reason, 'parse-value-type')
  assert.strictEqual(X.parseStrict('{"a":{"b":"c"}}', 100).reason, 'parse-value-type')
  assert.strictEqual(X.parseStrict('{"a":true}', 100).reason, 'parse-value-type')
  assert.strictEqual(X.parseStrict('{"a":[1]}', 100).reason, 'parse-array-type')
  assert.strictEqual(X.parseStrict('{"a":"1"} x', 100).reason, 'parse-trailing')
  assert.strictEqual(X.parseStrict('{"a":"' + 'x'.repeat(200) + '"}', 100).reason, 'parse-size')
  assert.deepStrictEqual({ ...X.parseStrict('{"a":"\\u00e9","b":[ "x","y" ],"c":0}', 100).value }, { a: 'é', b: ['x', 'y'], c: 0 })
})

test('값 규칙: 추가·누락 필드, 배열 정렬·중복, 비NFC, 제어문자 거부', () => {
  assert.strictEqual(vD(dRaw({ kinds: ['mc-doc-one-v1', 'mc-doc-one-v1'] })).reason, 'd-shape-array-order:kinds')
  assert.strictEqual(vD(dRaw({ deny: ['secret-file', 'push'] })).reason, 'd-shape-array-order:deny')
  assert.strictEqual(vD(dRaw({ delegation_id: 'D-é' })).reason, 'd-shape-string:delegation_id')
  assert.strictEqual(vD(dRaw({ repo: REPO + '\n' })).reason, 'd-shape-string:repo')
  const extra = JSON.parse(dRaw()); extra.x = 'y'; assert.strictEqual(vD(JSON.stringify(extra)).reason, 'd-shape-fields')
  const miss = JSON.parse(dRaw()); delete miss.deny; assert.strictEqual(vD(JSON.stringify(miss)).reason, 'd-shape-fields')
})

test('위임서: 서명·지문·하위 키 위조 거부', () => {
  assert.strictEqual(vD(dRaw({}, R2)).reason, 'd-signer')
  assert.strictEqual(vD(dRaw({ root_key_fpr: X.sshFpr(pubBlob(R2)) }, R2)).reason, 'd-root-fpr')
  assert.strictEqual(vD(dRaw({}, R, { ns: X.NS.revocation })).reason, 'd-sshsig-namespace')
  const t = JSON.parse(dRaw()); t.max_tasks = 50; assert.strictEqual(vD(JSON.stringify(t)).reason, 'd-sshsig-invalid') // 서명 후 변조
  assert.strictEqual(vD(dRaw({ sub_key_fpr: 'f'.repeat(64) })).reason, 'd-sub-fpr')
  const ec = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' }).publicKey.export({ type: 'spki', format: 'der' })
  assert.strictEqual(vD(dRaw({ sub_key_spki: ec.toString('base64'), sub_key_fpr: crypto.createHash('sha256').update(ec).digest('hex') })).reason, 'd-sub-key-type')
  assert.strictEqual(X.verifyDelegation(dRaw(), { rootFpr: '', rev: revOf([]), now: NOW }).reason, 'root-fpr-unpinned')
})

test('위임서: 시간·범위·수량 상한', () => {
  assert.strictEqual(vD(dRaw(), undefined, NOW + 6 * 24 * H).reason, 'd-expired')
  assert.strictEqual(vD(dRaw({ issued_at: iso(NOW + 2 * 60000) })).reason, 'd-not-yet')
  assert.strictEqual(vD(dRaw({ expires_at: iso(NOW - H + 7 * 24 * H + 1) })).reason, 'd-too-long')
  assert.strictEqual(vD(dRaw({ expires_at: iso(NOW - H + 7 * 24 * H) })).ok, true) // 정확히 7일은 허용
  assert.strictEqual(vD(dRaw({ kinds: ['xx-unknown'] })).reason, 'd-kind-unknown')
  assert.strictEqual(vD(dRaw({ kinds: ['bc-doc-one-v1'] })).reason, 'd-kind-project')
  assert.strictEqual(vD(dRaw({ kinds: [] })).reason, 'd-kinds-empty')
  assert.strictEqual(vD(dRaw({ deny: ['push', 'rm'] })).reason, 'd-deny-token')
  assert.strictEqual(vD(dRaw({ write_globs: ['../x/*.md'] })).reason, 'd-glob')
  assert.strictEqual(vD(dRaw({ write_globs: ['**'] })).reason, 'd-glob')
  assert.strictEqual(vD(dRaw({ write_globs: ['a**/x'] })).reason, 'd-glob')
  assert.strictEqual(vD(dRaw({ l2_policy_min: 'maybe' })).reason, 'd-l2-policy')
  assert.strictEqual(vD(dRaw({ max_tasks: 51 })).reason, 'd-max-tasks')
  assert.strictEqual(vD(dRaw({ max_tasks: 0 })).reason, 'd-max-tasks')
  assert.strictEqual(vD(dRaw({ max_tasks_per_day: 11 })).reason, 'd-max-per-day')
  assert.strictEqual(vD(dRaw({ max_tasks: 3, max_tasks_per_day: 4 })).reason, 'd-max-per-day')
})

test('철회 원장: 정상 체인, 간격·체인·서명자·위조 거부', () => {
  const L = ledger([['delegation', 'D-OLD'], ['sub-key', 'e'.repeat(64)]])
  const rv = revOf(L); assert.strictEqual(rv.ok, true, rv.reason); assert.strictEqual(rv.seq, 2)
  assert.ok(rv.revokedDelegations.has('D-OLD')); assert.ok(rv.revokedKeys.has('e'.repeat(64)))
  assert.strictEqual(revOf([L[1]]).reason, 'rev-seq-gap@1')
  const bad = revEntry('1'.repeat(64), 2, 'delegation', 'D-X'); assert.strictEqual(revOf([L[0], X.toJson(X.R_FIELDS, bad)]).reason, 'rev-chain@2')
  const foreign = revEntry(X.GENESIS, 1, 'delegation', 'D-X', R2); assert.strictEqual(revOf([X.toJson(X.R_FIELDS, foreign)]).reason, 'rev-signer@1')
  const t = JSON.parse(L[0]); t.target = 'D-OTHER'; assert.strictEqual(revOf([JSON.stringify(t)]).reason, 'rev-sshsig-invalid@1')
  assert.strictEqual(revOf([X.toJson(X.R_FIELDS, revEntry(X.GENESIS, 1, 'everything', 'x'))]).reason, 'rev-target-type@1')
})

test('철회 원장: 롤백(짧아짐)·분기 탐지', () => {
  const L = ledger([['delegation', 'D-A'], ['delegation', 'D-B']]); const full = revOf(L)
  assert.strictEqual(revOf(L.slice(0, 1), { seq: 2, head: full.head }).reason, 'rev-rollback')
  const other = ledger([['delegation', 'D-A'], ['delegation', 'D-C']])
  assert.strictEqual(revOf(other, { seq: 2, head: full.head }).reason, 'rev-fork')
  assert.strictEqual(revOf(L, { seq: 2, head: full.head }).ok, true)
  assert.strictEqual(revOf(L, { seq: 1, head: full.heads[1] }).ok, true) // 늘어난 원장은 허용
  assert.strictEqual(revOf(L, { seq: -1, head: full.head }).reason, 'rev-checkpoint-invalid')
})

test('위임서 × 철회: 철회된 위임·하위 키, D 서명 시점보다 짧은 원장, 다른 머리', () => {
  const L1 = ledger([['delegation', 'D-OTHER']]); const r1 = revOf(L1)
  assert.strictEqual(vD(dRaw({ revocation_seq: 1, revocation_head_sha: r1.head }), r1).ok, true)
  assert.strictEqual(vD(dRaw({ revocation_seq: 1, revocation_head_sha: r1.head }), revOf([])).reason, 'd-rev-ahead')
  assert.strictEqual(vD(dRaw({ revocation_seq: 1, revocation_head_sha: 'd'.repeat(64) }), r1).reason, 'd-rev-fork')
  assert.strictEqual(vD(dRaw(), revOf(ledger([['delegation', 'D-MC-20261216-01']]))).reason, 'd-revoked')
  assert.strictEqual(vD(dRaw(), revOf(ledger([['sub-key', KP_FPR]]))).reason, 'd-sub-key-revoked')
  assert.strictEqual(X.verifyDelegation(dRaw(), { rootFpr: R_FPR, rev: { ok: false }, now: NOW }).reason, 'rev-unverified')
})

test('승인: 서명·위임 결합·키 지문', () => {
  const dv = goodD()
  assert.strictEqual(vA(aRaw(dv, {}, KP2.privateKey), dv).reason, 'a-sig-invalid')
  assert.strictEqual(vA(aRaw(dv, { delegation_sha: 'd'.repeat(64) }), dv).reason, 'a-delegation')
  assert.strictEqual(vA(aRaw(dv, { delegation_id: 'D-OTHER' }), dv).reason, 'a-delegation')
  assert.strictEqual(vA(aRaw(dv, { key_fpr: 'f'.repeat(64) }), dv).reason, 'a-key-fpr')
  const t = JSON.parse(aRaw(dv)); t.output_rel = 'docs/multiagent/reports/doc-one/OTHER.md'; assert.strictEqual(vA(JSON.stringify(t), dv).reason, 'a-sig-invalid')
  assert.strictEqual(X.verifyApproval(aRaw(dv), { ok: false }, { now: NOW, repo: REPO }).reason, 'd-unverified')
})

test('승인: 범위(프로젝트·저장소·종류·L2·경로)', () => {
  const dv = goodD()
  assert.strictEqual(vA(aRaw(dv, { project: 'BC' }), dv).reason, 'a-scope-project')
  assert.strictEqual(vA(aRaw(dv, { route: 'BC_DESKTOP' }), dv).reason, 'a-scope-project')
  assert.strictEqual(vA(aRaw(dv, { repo: '/tmp/other' }), dv).reason, 'a-scope-repo')
  assert.strictEqual(vA(aRaw(dv), dv, NOW, '/tmp/other').reason, 'a-scope-repo')
  assert.strictEqual(X.verifyApproval(aRaw(dv), dv, { now: NOW }).reason, 'a-scope-repo')
  assert.strictEqual(vA(aRaw(dv, { kind: 'bc-doc-one-v1' }), dv).reason, 'a-kind')
  assert.strictEqual(vA(aRaw(dv, { l2_policy: 'require-l2' }), dv).reason, 'a-l2-unsupported')
  const dv2 = vD(dRaw({ l2_policy_min: 'require-l2' })); assert.strictEqual(vA(aRaw(dv2), dv2).reason, 'a-l2-policy')
  assert.strictEqual(vA(aRaw(dv, { output_rel: 'docs/multiagent/reports/doc-one/../../x.md' }), dv).reason, 'a-output-path')
  assert.strictEqual(vA(aRaw(dv, { output_rel: '/etc/x.md' }), dv).reason, 'a-output-path')
  assert.strictEqual(vA(aRaw(dv, { output_rel: 'docs\\multiagent\\doc-one\\x.md' }), dv).reason, 'a-output-path')
  assert.strictEqual(vA(aRaw(dv, { output_rel: 'docs/multiagent/reports/doc-one/x.md:ads' }), dv).reason, 'a-output-path')
  assert.strictEqual(vA(aRaw(dv, { output_rel: 'docs/multiagent/reports/doc-one/PROGRA~1.md' }), dv).reason, 'a-output-path')
  assert.strictEqual(vA(aRaw(dv, { output_rel: 'docs/multiagent/reports/doc-one/sub/x.md' }), dv).reason, 'a-output-kind')
  assert.strictEqual(vA(aRaw(dv, { output_rel: 'src/x.md' }), dv).reason, 'a-output-kind')
  assert.strictEqual(vA(aRaw(dv, { output_rel: 'docs/multiagent/reports/doc-one/x.txt' }), dv).reason, 'a-output-glob')
})

test('승인: 시간(4h·위임 만료·위임 이전·미래·만료)', () => {
  const dv = goodD()
  assert.strictEqual(vA(aRaw(dv, { expires_at: iso(NOW - 60000 + 4 * H + 1) }), dv).reason, 'a-too-long')
  assert.strictEqual(vA(aRaw(dv, { expires_at: iso(NOW - 60000 + 4 * H) }), dv).ok, true)
  const dShort = vD(dRaw({ expires_at: iso(NOW + H) }))
  assert.strictEqual(vA(aRaw(dShort, { expires_at: iso(NOW + 2 * H) }), dShort).reason, 'a-too-long')
  assert.strictEqual(vA(aRaw(dv, { approved_at: iso(NOW - 2 * H) }), dv).reason, 'a-before-delegation')
  assert.strictEqual(vA(aRaw(dv, { approved_at: iso(NOW + 2 * 60000), expires_at: iso(NOW + H) }), dv).reason, 'a-not-yet')
  assert.strictEqual(vA(aRaw(dv), dv, NOW + 3 * H).reason, 'a-expired')
  assert.strictEqual(vA(aRaw(dv, { approved_at: '2026-12-16T00:00:00Z' }), dv).reason, 'a-time') // 밀리초 없는 형식
})

test('승인: 후보 결합 필드 형식', () => {
  const dv = goodD()
  assert.strictEqual(vA(aRaw(dv, { candidate_list_sha: 'xyz' }), dv).reason, 'a-candidate')
  assert.strictEqual(vA(aRaw(dv, { signal_id: '../x' }), dv).reason, 'a-candidate')
})

test('수량: 누적·일일 상한, 잘못된 집계', () => {
  const d = goodD().d
  assert.strictEqual(X.quotaOk(d, { total: 20, today: 0 }).reason, 'quota-total')
  assert.strictEqual(X.quotaOk(d, { total: 0, today: 5 }).reason, 'quota-day')
  assert.strictEqual(X.quotaOk(d, { total: -1, today: 0 }).reason, 'quota-counts')
  assert.strictEqual(X.quotaOk(d, {}).reason, 'quota-counts')
})

test('glob: ** 는 0개 이상 구간, * 는 구간 안', () => {
  assert.ok(X.globMatch('docs/**/*.md', 'docs/a.md')); assert.ok(X.globMatch('docs/**/*.md', 'docs/a/b/c.md'))
  assert.ok(!X.globMatch('docs/*.md', 'docs/a/b.md')); assert.ok(!X.globMatch('docs/*.md', 'docsx/a.md'))
  assert.ok(!X.globMatch('docs/a.md', 'docs/aXmd'))
})

// ---- 코드 L2(2026-12-16) 지적 회귀 ----
test('L2 회귀: 현재 시각이 수치가 아니면 위임 거부(만료 우회 방지)', () => {
  const expired = dRaw({ issued_at: iso(NOW - 10 * 24 * H), expires_at: iso(NOW - 4 * 24 * H) })
  for (const bad of [undefined, NaN, 'nonsense', null]) assert.strictEqual(X.verifyDelegation(expired, { rootFpr: R_FPR, rev: revOf([]), now: bad }).reason, 'd-now', String(bad))
})
test('L2 회귀: 상속 프로퍼티 이름의 L2 정책 거부', () => {
  for (const bad of ['toString', 'constructor', '__proto__', 'hasOwnProperty']) assert.strictEqual(vD(dRaw({ l2_policy_min: bad })).reason, 'd-l2-policy', bad)
  const dv = goodD(); for (const bad of ['toString', 'constructor']) assert.strictEqual(vA(aRaw(dv, { l2_policy: bad }), dv).reason, 'a-l2-policy', bad)
})
test('L2 회귀: 루트 지문 = SSH 공개키 blob SHA-256 (독립 계산: ssh-keygen 출력 기준)', (t) => {
  const has = spawnSync('ssh-keygen', ['-?'], { encoding: 'utf8' }); if (has.error && has.error.code === 'ENOENT') { t.skip('ssh-keygen 없음'); return }; assert.ok(!has.error, String(has.error))
  const d = tmp(); const kf = path.join(d, 'r'); assert.strictEqual(spawnSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', kf]).status, 0)
  const lf = spawnSync('ssh-keygen', ['-l', '-E', 'sha256', '-f', kf + '.pub'], { encoding: 'utf8' }).stdout // "256 SHA256:<base64 무패딩> ..."
  const b64 = lf.split(' ')[1].replace(/^SHA256:/, ''); const expectHex = Buffer.from(b64, 'base64').toString('hex')
  const pb = Buffer.from(fs.readFileSync(kf + '.pub', 'utf8').split(' ')[1], 'base64')
  assert.strictEqual(X.sshFpr(pb), expectHex)
})
test('L2 회귀: 손상 체크포인트(false·0·빈 문자열·배열)는 최초 실행으로 취급하지 않음', () => {
  for (const bad of [false, 0, '', [], 'x']) assert.strictEqual(X.verifyRevocations([], R_FPR, bad).reason, 'rev-checkpoint-invalid', JSON.stringify(bad))
  assert.strictEqual(X.verifyRevocations([], R_FPR, null).ok, true)
  assert.strictEqual(X.verifyRevocations([], R_FPR, undefined).ok, true)
})
test('L2 회귀: 수량 상한 누락·비정수 거부', () => {
  assert.strictEqual(X.quotaOk({}, { total: 999, today: 999 }).reason, 'quota-limits')
  assert.strictEqual(X.quotaOk({ max_tasks: 5 }, { total: 0, today: 0 }).reason, 'quota-limits')
  assert.strictEqual(X.quotaOk(null, { total: 0, today: 0 }).reason, 'quota-limits')
})
test('L2 회귀: Windows 예약 이름 거부(확장자 포함, 대소문자 무관)', () => {
  const dv = goodD()
  for (const n of ['CON.md', 'con.md', 'NUL.md', 'COM1.md', 'lpt9.md', 'AUX.txt.md', 'CONIN$.md']) assert.strictEqual(vA(aRaw(dv, { output_rel: 'docs/multiagent/reports/doc-one/' + n }), dv).reason, 'a-output-path', n)
  assert.strictEqual(vA(aRaw(dv, { output_rel: 'docs/multiagent/reports/doc-one/CONSOLE.md' }), dv).ok, true)
})

// ---- v0.6 §2.11 선행 완료 결합·순서·수명 ----
test('v0.6 승인 v2: 선행 완료 시각 정규형·순서·72h 수명·커밋/턴 끝 ID 형식', () => {
  const dv = goodD(); const tcIso = (ms) => iso(ms).slice(0, 19) + 'Z'
  const ap = NOW - 60000
  // 정상 경계: 완료가 승인 60초 뒤까지(시계 허용오차), 72h 정확히
  assert.strictEqual(vA(aRaw(dv, { predecessor_completed_at: tcIso(ap + 60000) }), dv).ok, true)
  assert.strictEqual(vA(aRaw(dv, { predecessor_completed_at: tcIso(ap + 61000) }), dv).reason, 'a-before-completion')
  assert.strictEqual(vA(aRaw(dv, { predecessor_completed_at: tcIso(ap - 72 * H) }), dv).ok, true)
  assert.strictEqual(vA(aRaw(dv, { predecessor_completed_at: tcIso(ap - 72 * H - 60000) }), dv).reason, 'a-completion-stale')
  assert.strictEqual(vA(aRaw(dv, { predecessor_completed_at: tcIso(ap - 2 * H - 50 * 60000) }), dv).ok, true) // 지연 반환·예약 폴백
  // 정규형: 밀리초·오프셋·날짜만·존재하지 않는 날짜 거부
  for (const bad of [iso(ap - H), '2026-12-15T23:00:00+09:00', '2026-12-15', '2026-02-30T00:00:00Z', '2026-12-15T23:00:00z', 123])
    assert.strictEqual(vA(aRaw(dv, { predecessor_completed_at: bad }), dv).reason, typeof bad === 'number' ? 'a-shape-string:predecessor_completed_at' : 'a-completed-at-form', String(bad))
  for (const [k, v] of [['predecessor_commit', 'D'.repeat(40)], ['predecessor_commit', 'd'.repeat(39)], ['predecessor_end_uuid', ''], ['predecessor_end_uuid', 'a/b'], ['predecessor_end_uuid', 'x'.repeat(65)]])
    assert.strictEqual(vA(aRaw(dv, { [k]: v }), dv).reason, 'a-predecessor', k + '=' + v)
  // 서명 대상: 결합 필드를 바꾸면 서명 무효
  const t = JSON.parse(aRaw(dv)); t.predecessor_end_uuid = 'other-turn'; assert.strictEqual(vA(JSON.stringify(t), dv).reason, 'a-sig-invalid')
})

// ---- P-256 루트 키(2안 Android, 2026-12-18) ----
const mp = (b) => { let v = Buffer.from(b); while (v.length > 1 && v[0] === 0 && !(v[1] & 0x80)) v = v.subarray(1); if (v[0] & 0x80) v = Buffer.concat([Buffer.alloc(1), v]); return v }
function ecPubBlob(priv, app) {
  const j = crypto.createPublicKey(priv).export({ format: 'jwk' }); const q = Buffer.concat([Buffer.from([4]), Buffer.from(j.x, 'base64url'), Buffer.from(j.y, 'base64url')])
  const t = app ? 'sk-ecdsa-sha2-nistp256@openssh.com' : 'ecdsa-sha2-nistp256'
  return Buffer.concat([X.wstr(Buffer.from(t)), X.wstr(Buffer.from('nistp256')), X.wstr(q), ...(app ? [X.wstr(Buffer.from(app))] : [])])
}
function ecSshsig(priv, message, ns, opt) {
  opt = opt || {}; const halg = 'sha512'; const pb = opt.pub || ecPubBlob(priv, opt.app)
  const mh = crypto.createHash(halg).update(message).digest()
  const toSign = Buffer.concat([Buffer.from('SSHSIG'), X.wstr(Buffer.from(ns)), X.wstr(Buffer.alloc(0)), X.wstr(Buffer.from(halg)), X.wstr(mh)])
  const t = opt.app ? 'sk-ecdsa-sha2-nistp256@openssh.com' : 'ecdsa-sha2-nistp256'
  const flags = opt.flags === undefined ? 0x01 : opt.flags; const ctr = Buffer.alloc(4); ctr.writeUInt32BE(3)
  const signed = opt.app ? Buffer.concat([crypto.createHash('sha256').update(Buffer.from(opt.app)).digest(), Buffer.from([flags]), ctr, crypto.createHash('sha256').update(toSign).digest()]) : toSign
  const rs = crypto.sign('sha256', signed, { key: priv, dsaEncoding: 'ieee-p1363' })
  const r = opt.rawR || mp(rs.subarray(0, 32)); const s = mp(rs.subarray(32))
  const inner = Buffer.concat([X.wstr(r), X.wstr(s)])
  const sigBlob = Buffer.concat([X.wstr(Buffer.from(t)), X.wstr(inner), ...(opt.app ? [Buffer.from([flags]), ctr] : [])])
  const ver = Buffer.alloc(4); ver.writeUInt32BE(1)
  return Buffer.concat([Buffer.from('SSHSIG'), ver, X.wstr(pb), X.wstr(Buffer.from(ns)), X.wstr(Buffer.alloc(0)), X.wstr(Buffer.from(halg)), X.wstr(sigBlob)]).toString('base64')
}
const EC = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey

test('P-256: OpenSSH ecdsa-sha2-nistp256 서명을 검증하고, JS 서명(일반·sk)을 ssh-keygen 이 받는다', (t) => {
  const has = spawnSync('ssh-keygen', ['-?'], { encoding: 'utf8' }); if (has.error && has.error.code === 'ENOENT') { t.skip('ssh-keygen 없음'); return }; assert.ok(!has.error, String(has.error))
  const d = tmp(); const kf = path.join(d, 'r')
  assert.strictEqual(spawnSync('ssh-keygen', ['-q', '-t', 'ecdsa', '-b', '256', '-N', '', '-f', kf]).status, 0)
  const pb = Buffer.from(fs.readFileSync(kf + '.pub', 'utf8').trim().split(' ')[1], 'base64')
  const msg = Buffer.from('{"domain":"x","v":[["a","한글"]]}', 'utf8'); const mf = path.join(d, 'm'); fs.writeFileSync(mf, msg)
  for (let k = 0; k < 8; k++) { // r·s 앞자리 0x00 패딩이 섞이도록 여러 번
    try { fs.unlinkSync(mf + '.sig') } catch (e) { /* 없음 */ }
    const s = spawnSync('ssh-keygen', ['-Y', 'sign', '-f', kf, '-n', X.NS.delegation, mf], { encoding: 'utf8' }); assert.strictEqual(s.status, 0, s.stderr)
    const b64 = fs.readFileSync(mf + '.sig', 'utf8').replace(/-----[^-]+-----/g, '').replace(/\s+/g, '')
    const v = X.verifySshsig(b64, msg, X.NS.delegation); assert.strictEqual(v.ok, true, v.reason); assert.strictEqual(v.fpr, X.sshFpr(pb))
    assert.strictEqual(X.verifySshsig(b64, Buffer.concat([msg, Buffer.from(' ')]), X.NS.delegation).reason, 'sshsig-invalid')
  }
  for (const app of [undefined, 'ssh:']) {
    const b64 = ecSshsig(EC, msg, X.NS.delegation, { app }); fs.writeFileSync(mf + '.sig', '-----BEGIN SSH SIGNATURE-----\n' + b64.match(/.{1,70}/g).join('\n') + '\n-----END SSH SIGNATURE-----\n')
    const allowed = path.join(d, 'allowed'); fs.writeFileSync(allowed, 'owner ' + (app ? 'sk-ecdsa-sha2-nistp256@openssh.com ' : 'ecdsa-sha2-nistp256 ') + ecPubBlob(EC, app).toString('base64') + '\n')
    const r = spawnSync('ssh-keygen', ['-Y', 'verify', '-f', allowed, '-I', 'owner', '-n', X.NS.delegation, '-s', mf + '.sig'], { input: msg, encoding: 'utf8' })
    assert.strictEqual(r.status, 0, (app || 'plain') + ' ' + r.stdout + r.stderr)
    assert.strictEqual(X.verifySshsig(b64, msg, X.NS.delegation).ok, true)
  }
})

test('P-256: sk 접촉 플래그·비정규 정수·다른 곡선·곡선 밖 점·지문 결합', () => {
  const msg = Buffer.from('m')
  const sk = X.verifySshsig(ecSshsig(EC, msg, 'n', { app: 'ssh:' }), msg, 'n'); assert.strictEqual(sk.ok, true, sk.reason); assert.strictEqual(sk.fpr, X.sshFpr(ecPubBlob(EC, 'ssh:')))
  assert.strictEqual(X.verifySshsig(ecSshsig(EC, msg, 'n', { app: 'ssh:', flags: 0x04 }), msg, 'n').reason, 'sshsig-no-user-presence')
  assert.strictEqual(X.verifySshsig(ecSshsig(EC, msg, 'n'), Buffer.from('x'), 'n').reason, 'sshsig-invalid')
  // 형식 다운그레이드: sk 공개키에 일반 ECDSA 서명(접촉 플래그 없음), 일반 공개키에 Ed25519 형식 이름
  assert.strictEqual(X.verifySshsig(ecSshsig(EC, msg, 'n', { pub: ecPubBlob(EC, 'ssh:') }), msg, 'n').reason, 'sshsig-sigtype')
  // 비정규 mpint(불필요한 0x00 접두 — 다음 바이트 최상위 비트 0)
  assert.strictEqual(X.verifySshsig(ecSshsig(EC, msg, 'n', { rawR: Buffer.concat([Buffer.from([0x00, 0x01]), crypto.randomBytes(31)]) }), msg, 'n').reason, 'sshsig-ssh-sig-int')
  // 음수(최상위 비트) mpint
  assert.strictEqual(X.verifySshsig(ecSshsig(EC, msg, 'n', { rawR: Buffer.concat([Buffer.from([0x80]), crypto.randomBytes(31)]) }), msg, 'n').reason, 'sshsig-ssh-sig-int')
  // 다른 곡선 이름
  const j = crypto.createPublicKey(EC).export({ format: 'jwk' }); const q = Buffer.concat([Buffer.from([4]), Buffer.from(j.x, 'base64url'), Buffer.from(j.y, 'base64url')])
  const p384 = Buffer.concat([X.wstr(Buffer.from('ecdsa-sha2-nistp256')), X.wstr(Buffer.from('nistp384')), X.wstr(q)])
  assert.strictEqual(X.verifySshsig(ecSshsig(EC, msg, 'n', { pub: p384 }), msg, 'n').reason, 'sshsig-ssh-pub')
  // 곡선 밖 점
  const off = Buffer.from(q); off[64] ^= 1
  assert.strictEqual(X.verifySshsig(ecSshsig(EC, msg, 'n', { pub: Buffer.concat([X.wstr(Buffer.from('ecdsa-sha2-nistp256')), X.wstr(Buffer.from('nistp256')), X.wstr(off)]) }), msg, 'n').ok, false)
  // nistp384 형식 자체는 미지원
  assert.strictEqual(X.verifySshsig(ecSshsig(EC, msg, 'n', { pub: Buffer.concat([X.wstr(Buffer.from('ecdsa-sha2-nistp384')), X.wstr(Buffer.from('nistp384')), X.wstr(q)]) }), msg, 'n').reason, 'sshsig-ssh-pub-type')
})

test('P-256 루트로 서명한 위임서·철회 원장이 고정 지문 아래에서 검증된다(sk·일반)', () => {
  for (const app of [undefined, 'ssh:']) {
    const fpr = X.sshFpr(ecPubBlob(EC, app))
    const d = dFields({ root_key_fpr: fpr }); d.sig = ecSshsig(EC, X.canon(X.DOMAIN.dSig, X.D_FIELDS, d), X.NS.delegation, { app })
    const r = { schema: X.R_SCHEMA, seq: 1, prev_sha: X.GENESIS, target_type: 'delegation', target: 'D-OTHER', reason: 'test', at: iso(NOW - H) }
    r.sig = ecSshsig(EC, X.canon(X.DOMAIN.rSig, X.R_FIELDS, r), X.NS.revocation, { app })
    const rev = X.verifyRevocations([X.toJson(X.R_FIELDS, r)], fpr, null); assert.strictEqual(rev.ok, true, rev.reason)
    const v = X.verifyDelegation(X.toJson(X.D_FIELDS, d), { rootFpr: fpr, rev, now: NOW }); assert.strictEqual(v.ok, true, (app || 'plain') + ' ' + v.reason)
    assert.strictEqual(X.verifyDelegation(X.toJson(X.D_FIELDS, d), { rootFpr: R_FPR, rev: revOf([]), now: NOW }).ok, false) // 다른 고정 지문
  }
})
