'use strict'
// 루트 키 2안(Android) 휴대폰 서명 도구 + PC root-sign 도구 — termux-keystore 대역으로 종단 시험
const test = require('node:test'), assert = require('node:assert'), fs = require('fs'), path = require('path'), os = require('os'), crypto = require('crypto'), { spawnSync } = require('child_process')
const X = require('./delegation.cjs'); const RS = require('./root-sign.cjs'); const PH = require('./phone/maia-phone-sign.cjs')
const TOOL = path.join(__dirname, 'phone', 'maia-phone-sign.cjs'); const FAKE = path.join(__dirname, 'fixtures', 'fake-termux-keystore.cjs')
const NOW = Date.parse('2026-12-18T00:00:00Z'); const iso = (ms) => new Date(ms).toISOString()
function env(over) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'phs-')); const ks = path.join(d, 'ks'); fs.mkdirSync(ks)
  const wrap = path.join(d, 'termux-keystore'); fs.writeFileSync(wrap, `#!/bin/sh\nexec "${process.execPath}" "${FAKE}" "$@"\n`, { mode: 0o755 })
  const e = { ...process.env, MAIA_KEYSTORE_CMD: wrap, FAKE_KS_DIR: ks, FAKE_KS_LOG: path.join(d, 'log'), ...(over || {}) }
  const run = (args, input) => spawnSync(process.execPath, [TOOL, ...args], { env: e, input: input || '', encoding: 'utf8' })
  return { d, run, log: () => fs.readFileSync(path.join(d, 'log'), 'utf8') }
}
const KP = crypto.generateKeyPairSync('ed25519'); const SPKI = KP.publicKey.export({ type: 'spki', format: 'der' })
function unsignedD(d, fpr) {
  const o = { schema: X.D_SCHEMA, delegation_id: 'D-MC-20261218-01', project: 'MC', route: 'MC_DESKTOP', repo: '/home/bestconsulting/mission-control-maia', root_key_fpr: fpr,
    sub_key_fpr: crypto.createHash('sha256').update(SPKI).digest('hex'), sub_key_spki: SPKI.toString('base64'), kinds: ['mc-doc-one-v1'], write_globs: ['docs/multiagent/reports/doc-one/*.md'], deny: ['push', 'secret-file'],
    max_tasks: 20, max_tasks_per_day: 5, l2_policy_min: 'none', revocation_seq: 0, revocation_head_sha: X.GENESIS, policy_version: 1, issued_at: iso(NOW - 3600000), expires_at: iso(NOW + 6 * 86400000) }
  const f = path.join(d, 'D.json'); fs.writeFileSync(f, JSON.stringify(o)); return f
}
const fprOf = (out) => out.match(/지문\(root_key_fpr\): ([0-9a-f]{64})/)[1]

for (const [name, over] of [['원시 DER·16진 좌표', {}], ['base64 서명·base64 좌표', { FAKE_KS_FMT: 'b64', FAKE_KS_COORD: 'b64' }]]) {
  test('종단(' + name + '): init → PC prepare → 휴대폰 sign(8자 일치) → PC attach → 위임서 검증 통과', () => {
    const w = env(over); const i = w.run(['init', '20']); assert.strictEqual(i.status, 0, i.stderr)
    assert.ok(w.log().includes('["generate","maia-root","-a","EC","-s","256","-u","20"]')) // 잠금 해제 요구 인자
    const fpr = fprOf(i.stdout); const pubLine = i.stdout.match(/공개키: (\S+ \S+)/)[1]
    assert.strictEqual(crypto.createHash('sha256').update(Buffer.from(pubLine.split(' ')[1], 'base64')).digest('hex'), fpr)
    const f = unsignedD(w.d, fpr); const p = RS.prepare('d', f); assert.ok(p.ok, p.reason)
    const s = w.run(['sign', p.out], p.h8 + '\n'); assert.strictEqual(s.status, 0, s.stderr)
    for (const line of p.lines) assert.ok(s.stdout.includes(line), '휴대폰 요약에 PC 요약 줄이 그대로: ' + line)
    const a = RS.attach('d', f, p.out + '.sig', fpr); assert.ok(a.ok, a.reason)
    const v = X.verifyDelegation(fs.readFileSync(a.out, 'utf8').trim(), { rootFpr: fpr, rev: X.verifyRevocations([], fpr, null), now: NOW }); assert.strictEqual(v.ok, true, v.reason)
  })
}
test('8자 불일치 = 서명 안 함(키 사용 0회), 키 재생성 거부, 서명 파일 덮어쓰기 거부', () => {
  const w = env(); assert.strictEqual(w.run(['init']).status, 0); const fpr = fprOf(w.run(['pubkey']).stdout)
  const f = unsignedD(w.d, fpr); const p = RS.prepare('d', f)
  const before = w.log().split('\n').filter((l) => l.startsWith('["sign"')).length
  const bad = w.run(['sign', p.out], '00000000\n'); assert.notStrictEqual(bad.status, 0); assert.ok(!fs.existsSync(p.out + '.sig'))
  assert.strictEqual(w.log().split('\n').filter((l) => l.startsWith('["sign"')).length, before) // 서명 호출 없음
  assert.notStrictEqual(w.run(['init']).status, 0) // 이미 있으면 덮어쓰지 않음
  assert.strictEqual(w.run(['sign', p.out], p.h8 + '\n').status, 0); assert.notStrictEqual(w.run(['sign', p.out], p.h8 + '\n').status, 0)
})
test('PC attach: 다른 키 서명·바꾼 내용·다른 종류(r)·고정 지문 아님 = 거부', () => {
  const w = env(); w.run(['init']); const fpr = fprOf(w.run(['pubkey']).stdout)
  const f = unsignedD(w.d, fpr); const p = RS.prepare('d', f); w.run(['sign', p.out], p.h8 + '\n')
  assert.strictEqual(RS.attach('d', f, p.out + '.sig', 'a'.repeat(64)).reason, 'signer-not-pinned-root')
  const o = JSON.parse(fs.readFileSync(f, 'utf8')); o.max_tasks = 999; const f2 = path.join(w.d, 'D2.json'); fs.writeFileSync(f2, JSON.stringify(o))
  assert.strictEqual(RS.attach('d', f2, p.out + '.sig', fpr).reason, 'sshsig-invalid')
  const w2 = env(); w2.run(['init']); const p2 = RS.prepare('d', unsignedD(w2.d, fpr)); w2.run(['sign', p2.out], p2.h8 + '\n')
  assert.strictEqual(RS.attach('d', f, p2.out + '.sig', fpr).reason, 'signer-not-pinned-root') // 같은 바이트라도 다른 휴대폰 키 = 고정 지문 아님
  assert.strictEqual(RS.prepare('d', f2, w.d).ok, true)
  assert.strictEqual(RS.load('r', f).reason, 'fields')
})
test('철회 항목도 같은 절차로 서명되고 원장 검증을 통과한다', () => {
  const w = env(); w.run(['init']); const fpr = fprOf(w.run(['pubkey']).stdout)
  const r = { schema: X.R_SCHEMA, seq: 1, prev_sha: X.GENESIS, target_type: 'delegation', target: 'D-MC-20261201-01', reason: 'rotate', at: iso(NOW) }
  const f = path.join(w.d, 'R1.json'); fs.writeFileSync(f, JSON.stringify(r)); const p = RS.prepare('r', f)
  const s = w.run(['sign', p.out], p.h8 + '\n'); assert.strictEqual(s.status, 0, s.stderr); assert.ok(s.stdout.includes('종류: maia-revocation'))
  const a = RS.attach('r', f, p.out + '.sig', fpr); assert.ok(a.ok, a.reason)
  assert.strictEqual(X.verifyRevocations([fs.readFileSync(a.out, 'utf8').trim()], fpr, null).ok, true)
})
test('요약은 서명 바이트에서만: 정규 직렬화 아님·알 수 없는 종류 = 거부, 16진 좌표 앞자리 0 복원', () => {
  assert.throws(() => PH.summarize(Buffer.from('{"a":1}')), /정규 직렬화/)
  assert.throws(() => PH.summarize(Buffer.from(JSON.stringify({ domain: 'maia.task-approval-sig.v2', v: [] }))), /모름/)
  assert.strictEqual(PH.coord('ab').toString('hex'), '0'.repeat(62) + 'ab')
  assert.strictEqual(PH.coord('zz'), null)
})

test('키스토어가 다른 키로 서명해 돌려주면(형식·키 해석 오류) 자체 검증에서 멈추고 .sig 를 쓰지 않는다', () => {
  const w = env(); w.run(['init']); const fpr = fprOf(w.run(['pubkey']).stdout)
  const p = RS.prepare('d', unsignedD(w.d, fpr))
  const w2 = { run: (args, input) => spawnSync(process.execPath, [TOOL, ...args], { env: { ...process.env, MAIA_KEYSTORE_CMD: path.join(w.d, 'termux-keystore'), FAKE_KS_DIR: path.join(w.d, 'ks'), FAKE_KS_WRONG: '1' }, input, encoding: 'utf8' }) }
  const r = w2.run(['sign', p.out], p.h8 + '\n'); assert.notStrictEqual(r.status, 0); assert.ok(r.stderr.includes('자체 검증 실패'), r.stderr); assert.ok(!fs.existsSync(p.out + '.sig'))
  assert.notStrictEqual(w2.run(['pubkey']).status, 0)
})

const msgOf = (domain, fields, obj) => X.canon(domain, fields, obj)
test('L2 r1: 휴대폰 표시가 값의 경계를 구별한다(배열 하나에 쉼표 vs 두 원소)', () => {
  const base = JSON.parse(fs.readFileSync(unsignedD(fs.mkdtempSync(path.join(os.tmpdir(), 'phs-')), 'a'.repeat(64)), 'utf8'))
  const a = PH.summarize(msgOf(X.DOMAIN.dSig, X.D_FIELDS, { ...base, write_globs: ['docs/a, docs/z*'] })).lines.find((l) => l.startsWith('write_globs'))
  const b = PH.summarize(msgOf(X.DOMAIN.dSig, X.D_FIELDS, { ...base, write_globs: ['docs/a', 'docs/z*'] })).lines.find((l) => l.startsWith('write_globs'))
  assert.notStrictEqual(a, b); assert.strictEqual(b, 'write_globs = ["docs/a","docs/z*"]')
  const all = PH.summarize(msgOf(X.DOMAIN.dSig, X.D_FIELDS, base)).lines.join('\n')
  for (const f of X.D_FIELDS.filter((f) => f !== 'sig')) assert.ok(all.includes(f + ' = '), '모든 필드 표시: ' + f)
})
test('L2 r1: 엄격 검증 — 빈 필드·중복 필드·중복 v 키·제어문자·양방향 문자·공백 표기·종류 필드 불일치 = 거부', () => {
  const D = X.DOMAIN.dSig
  const good = JSON.parse(msgOf(D, X.D_FIELDS, JSON.parse(fs.readFileSync(unsignedD(fs.mkdtempSync(path.join(os.tmpdir(), 'phs-')), 'a'.repeat(64)), 'utf8'))).toString())
  const bad = (raw) => assert.throws(() => PH.summarize(Buffer.from(raw)))
  bad(JSON.stringify({ domain: D, v: [] }))
  bad(JSON.stringify({ domain: X.DOMAIN.rSig, v: [['seq', 999], ['seq', 1]] }))
  bad(JSON.stringify(good).replace('{"domain"', '{"v":[],"domain"'))
  bad(JSON.stringify(good).replace('"v":', '"v":[],"v":'))
  bad(JSON.stringify(good).replace(',', ', '))
  const withReason = (r) => JSON.stringify({ domain: X.DOMAIN.rSig, v: [['schema', X.R_SCHEMA], ['seq', 1], ['prev_sha', X.GENESIS], ['target_type', 'delegation'], ['target', 'D-MC-20261201-01'], ['reason', r], ['at', '2026-12-18T00:00:00.000Z']] })
  assert.doesNotThrow(() => PH.summarize(Buffer.from(withReason('rotate'))))
  bad(withReason('a\u001b[2J\u001b[H')); bad(withReason('a\u202eb')); bad(withReason('a\u200bb'))
  for (const c of ['\u061c', '\u00ad', '\u034f', '\u2066', '\u00a0', '\u3164']) bad(withReason('a' + c + 'b')) // r2: 허용 목록 밖 전부
  assert.doesNotThrow(() => PH.summarize(Buffer.from(withReason('키 교체 rotate-01'))))
  bad(withReason('x').replace('"domain":"maia.revocation-sig.v1"', '"domain":["maia.revocation-sig.v1"]')) // r2: domain 타입
  bad(withReason('x').replace('"domain":"maia.revocation-sig.v1"', '"domain":"toString"'))
  bad(withReason('x').replace('["seq",1]', '["seq",1.5]'))
  bad(withReason('x').replace('["target_type","delegation"],["target","D-MC-20261201-01"]', '["target","delegation"],["target_type","D-MC-20261201-01"]')) // 필드 이름·순서 바꿈
  bad(withReason('x').replace('"reason"', '"note"'))
})
test('L2 r1: 키 목록 형식을 모르면 키를 만들지 않는다, 휴대폰 필드 목록 = delegation.cjs', () => {
  const w = env(); const wrap = path.join(w.d, 'odd'); fs.writeFileSync(wrap, '#!/bin/sh\nif [ "$1" = list ]; then echo "{}"; exit 0; fi\necho "$@" >> ' + path.join(w.d, 'gen') + '\n', { mode: 0o755 })
  const r = spawnSync(process.execPath, [TOOL, 'init'], { env: { ...process.env, MAIA_KEYSTORE_CMD: wrap }, encoding: 'utf8' })
  assert.notStrictEqual(r.status, 0); assert.ok(r.stderr.includes('키 목록 형식을 알 수 없음'), r.stderr); assert.ok(!fs.existsSync(path.join(w.d, 'gen')))
  assert.deepStrictEqual(PH.FIELDS[X.DOMAIN.dSig], X.D_FIELDS.filter((f) => f !== 'sig')); assert.deepStrictEqual(PH.FIELDS[X.DOMAIN.rSig], X.R_FIELDS.filter((f) => f !== 'sig'))
})

test('L2 r2: sub_key_spki 는 원문 그대로 표시, 다른 키·지문 불일치·Ed25519 아님 = 거부', () => {
  const base = JSON.parse(fs.readFileSync(unsignedD(fs.mkdtempSync(path.join(os.tmpdir(), 'phs-')), 'a'.repeat(64)), 'utf8'))
  const L = PH.summarize(X.canon(X.DOMAIN.dSig, X.D_FIELDS, base)).lines; assert.ok(L.includes('sub_key_spki = ' + JSON.stringify(base.sub_key_spki)))
  const other = crypto.generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'der' }).toString('base64')
  assert.throws(() => PH.summarize(X.canon(X.DOMAIN.dSig, X.D_FIELDS, { ...base, sub_key_spki: other })), /맞지 않음/)
  const ec = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' }).publicKey.export({ type: 'spki', format: 'der' })
  assert.throws(() => PH.summarize(X.canon(X.DOMAIN.dSig, X.D_FIELDS, { ...base, sub_key_spki: ec.toString('base64'), sub_key_fpr: crypto.createHash('sha256').update(ec).digest('hex') })), /Ed25519/)
  assert.throws(() => PH.summarize(X.canon(X.DOMAIN.dSig, X.D_FIELDS, { ...base, sub_key_spki: 'AAAA' })), /해석/)
})
