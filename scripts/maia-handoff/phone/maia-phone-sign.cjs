#!/usr/bin/env node
// MAIA A4 루트 키 2안(Android) 휴대폰 서명 도구 — Termux + Termux:API(termux-keystore) 에서 실행. 저장소 의존 없음(이 파일 하나만 휴대폰에 복사).
// 사양: docs/multiagent/specs/2026-12-15-maia-a4-delegation-b4-wake-spec.md §2.1(2안)·§2.10. 2026-12-18 대표 결정 A안.
//   - 키: Android Keystore(보안 영역) P-256, 별칭 maia-root. 개인키는 휴대폰 밖으로 나오지 않는다. 생성 시 -u(잠금 해제 후 유효 초) 로 사용자 인증 요구.
//   - 서명 형식: OpenSSH SSHSIG(ecdsa-sha2-nistp256, 해시 sha512) — PC 의 delegation.cjs verifySshsig·ssh-keygen -Y verify 와 같은 형식.
//   - 화면 확인: 서명할 바이트를 엄격 검증(종류별 필드·순서·타입·중복·재직렬화 일치·제어문자 거부)한 뒤 모든 필드를 JSON 표기 그대로 휴대폰 화면에 보인다.
//     PC 가 장악되면 PC 화면은 믿을 수 없다 — 방어는 대표님이 **휴대폰 화면의 내용**을 읽고 승인하는 것이다. 8자 입력은 전달 일관성·주의 환기용일 뿐 위조 방어가 아니다(코드 L2 r1).
// 명령:
//   node maia-phone-sign.cjs init [초=30]        키 생성(이미 있으면 거부) + 자체 시험 + 공개키·지문 출력
//   node maia-phone-sign.cjs pubkey               공개키 줄·지문 출력(자체 시험 포함)
//   node maia-phone-sign.cjs sign <메시지 파일>    요약 표시 → PC 8자 입력 → 서명 → <파일>.sig(SSHSIG armored) 저장
// 시험용: MAIA_KEYSTORE_CMD 로 termux-keystore 대신 다른 실행 파일을 쓸 수 있다.
'use strict'
const fs = require('fs'), crypto = require('crypto'), { spawnSync } = require('child_process')
const ALIAS = 'maia-root'
const KS = process.env.MAIA_KEYSTORE_CMD || 'termux-keystore'
const NS_BY_DOMAIN = { 'maia.delegation-sig.v1': 'maia-delegation', 'maia.revocation-sig.v1': 'maia-revocation' }
// 서명 대상 종류별 필드(순서 고정, sig 제외) — delegation.cjs D_FIELDS·R_FIELDS 와 같아야 한다(시험이 대조).
const FIELDS = {
  'maia.delegation-sig.v1': ['schema', 'delegation_id', 'project', 'route', 'repo', 'root_key_fpr', 'sub_key_fpr', 'sub_key_spki', 'kinds', 'write_globs', 'deny', 'max_tasks', 'max_tasks_per_day', 'l2_policy_min', 'revocation_seq', 'revocation_head_sha', 'policy_version', 'issued_at', 'expires_at'],
  'maia.revocation-sig.v1': ['schema', 'seq', 'prev_sha', 'target_type', 'target', 'reason', 'at'],
}
const ARRAYS = new Set(['kinds', 'write_globs', 'deny']); const INTS = new Set(['max_tasks', 'max_tasks_per_day', 'revocation_seq', 'policy_version', 'seq'])
const MAX_MSG = 16384
// 허용 문자 목록(거부 목록이 아니다 — 코드 L2 r2): 인쇄 가능 ASCII 와 한글 음절만. 제어·양방향·영폭·결합 문자는 전부 거부.
const OK_CHARS = /^[\u0020-\u007e\uac00-\ud7a3]*$/
const SELF_SHA = (() => { try { return sha256Of(fs.readFileSync(__filename)) } catch (e) { return '?' } })()
function sha256Of(b) { return require('crypto').createHash('sha256').update(b).digest('hex') }
const die = (m) => { process.stderr.write('오류: ' + m + '\n'); process.exit(1) }
const wstr = (b) => { const l = Buffer.alloc(4); l.writeUInt32BE(b.length); return Buffer.concat([l, b]) }
const sha256 = (b) => crypto.createHash('sha256').update(b).digest()

function ks(args, input) {
  const r = spawnSync(KS, args, { input, maxBuffer: 1 << 20 })
  if (r.error) die(KS + ' 실행 실패(' + r.error.code + ') — Termux:API 앱과 pkg install termux-api 확인')
  if (r.status !== 0) die(KS + ' ' + args[0] + ' 실패: ' + String(r.stderr || r.stdout).trim().slice(0, 300))
  return r.stdout
}
// 좌표: 16진(앞자리 0 이 빠질 수 있음) 또는 base64 → 32바이트
function coord(v) {
  if (typeof v !== 'string') return null
  if (/^[0-9a-fA-F]{1,64}$/.test(v)) return Buffer.from(v.padStart(64, '0'), 'hex')
  const b = Buffer.from(v, 'base64'); if (b.length === 32) return b; if (b.length === 33 && b[0] === 0) return b.subarray(1)
  return null
}
function readPub() {
  let list; try { list = JSON.parse(String(ks(['list', '-d']))) } catch (e) { die('키 목록 해석 실패') }
  if (!Array.isArray(list) || list.some((x) => !x || typeof x !== 'object' || typeof x.alias !== 'string')) die('키 목록 형식을 알 수 없음 — 키를 만들거나 쓰지 않는다: ' + JSON.stringify(list).slice(0, 200)) // 모르면 멈춤(코드 L2 r1)
  const ks2 = list.filter((x) => x.alias === ALIAS); if (ks2.length > 1) die('같은 별칭 키가 여러 개')
  const k = ks2[0]; if (!k) return null
  const x = coord(k.x), y = coord(k.y); if (!x || !y) die('공개키 좌표 형식을 알 수 없음: ' + JSON.stringify(k).slice(0, 300))
  const q = Buffer.concat([Buffer.from([4]), x, y])
  const key = crypto.createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: x.toString('base64url'), y: y.toString('base64url') }, format: 'jwk' })
  const blob = Buffer.concat([wstr(Buffer.from('ecdsa-sha2-nistp256')), wstr(Buffer.from('nistp256')), wstr(q)])
  return { key, blob, fpr: sha256(blob).toString('hex'), line: 'ecdsa-sha2-nistp256 ' + blob.toString('base64') + ' ' + ALIAS }
}
// DER ECDSA-Sig-Value → [r, s] (DER INTEGER 내용 = SSH mpint 내용, 둘 다 최소 2의 보수)
function derRS(der) {
  const rdLen = (b, o) => { const l = b[o]; if (l < 0x80) return [l, o + 1]; if (l === 0x81) return [b[o + 1], o + 2]; throw new Error('der') }
  if (der[0] !== 0x30) throw new Error('der'); let [len, o] = rdLen(der, 1); if (o + len !== der.length) throw new Error('der')
  const out = []
  for (let k = 0; k < 2; k++) { if (der[o] !== 0x02) throw new Error('der'); const [l, o2] = rdLen(der, o + 1); out.push(der.subarray(o2, o2 + l)); o = o2 + l }
  if (o !== der.length) throw new Error('der'); return out
}
function sigDer(raw) { // 출력이 원시 DER 이든 base64 문자열이든 받는다
  if (raw.length && raw[0] === 0x30) { try { derRS(raw); return raw } catch (e) { /* base64 로 시도 */ } }
  const t = String(raw).trim(); if (/^[A-Za-z0-9+/=\s]+$/.test(t)) { const b = Buffer.from(t.replace(/\s+/g, ''), 'base64'); derRS(b); return b }
  throw new Error('der')
}
function sshsig(pub, message, ns) {
  const halg = 'sha512'; const mh = crypto.createHash(halg).update(message).digest()
  const toSign = Buffer.concat([Buffer.from('SSHSIG'), wstr(Buffer.from(ns)), wstr(Buffer.alloc(0)), wstr(Buffer.from(halg)), wstr(mh)])
  let der; try { der = sigDer(ks(['sign', ALIAS, 'SHA256withECDSA'], toSign)) } catch (e) { die('서명 출력 형식을 알 수 없음') }
  if (!crypto.verify('sha256', toSign, { key: pub.key, dsaEncoding: 'der' }, der)) die('자체 검증 실패 — 서명이 공개키와 맞지 않음(키·형식 문제, 결과를 쓰지 않음)')
  const [r, s] = derRS(der)
  const sigBlob = Buffer.concat([wstr(Buffer.from('ecdsa-sha2-nistp256')), wstr(Buffer.concat([wstr(r), wstr(s)]))])
  const ver = Buffer.alloc(4); ver.writeUInt32BE(1)
  return Buffer.concat([Buffer.from('SSHSIG'), ver, wstr(pub.blob), wstr(Buffer.from(ns)), wstr(Buffer.alloc(0)), wstr(Buffer.from(halg)), wstr(sigBlob)]).toString('base64')
}
// 서명할 바이트(정규 직렬화 {domain, v:[[필드,값],...]})에서 직접 요약을 만든다 — PC 쪽 root-sign.cjs summarize 와 같은 줄을 낸다.
// 엄격 검증: 종류별 필드가 정해진 순서로 정확히 한 번씩, 값 타입(문자열·0 이상 정수·문자열 배열), 화면 위장 문자 없음,
//   그리고 파싱한 값을 다시 직렬화한 바이트가 원본과 완전히 같아야 한다(중복 키·공백·다른 표기 차단).
function summarize(msg) {
  if (!Buffer.isBuffer(msg) || msg.length > MAX_MSG) throw new Error('메시지 크기')
  const text = msg.toString('utf8'); if (!Buffer.from(text, 'utf8').equals(msg)) throw new Error('UTF-8 아님')
  let j; try { j = JSON.parse(text) } catch (e) { throw new Error('메시지가 JSON 이 아님') }
  if (!j || typeof j !== 'object' || Array.isArray(j) || !Array.isArray(j.v)) throw new Error('정규 직렬화 형식이 아님') // 키 집합·순서는 아래 재직렬화 일치가 강제
  if (typeof j.domain !== 'string' || !Object.prototype.hasOwnProperty.call(FIELDS, j.domain)) throw new Error('서명 대상 종류를 모름')
  const fields = FIELDS[j.domain]; const ns = NS_BY_DOMAIN[j.domain]
  if (j.v.length !== fields.length) throw new Error('필드 개수')
  const str = (x) => typeof x === 'string' && x.length <= 2048 && OK_CHARS.test(x)
  j.v.forEach((pair, k) => {
    if (!Array.isArray(pair) || pair.length !== 2 || pair[0] !== fields[k]) throw new Error('필드 순서·이름: ' + (k + 1))
    const [f, v] = pair
    if (ARRAYS.has(f)) { if (!Array.isArray(v) || v.length > 64 || !v.every(str)) throw new Error('값 형식: ' + f) }
    else if (INTS.has(f)) { if (!Number.isSafeInteger(v) || v < 0) throw new Error('값 형식: ' + f) }
    else if (!str(v)) throw new Error('값 형식: ' + f)
  })
  if (!Buffer.from(JSON.stringify({ domain: j.domain, v: j.v }), 'utf8').equals(msg)) throw new Error('정규 바이트가 아님(재직렬화 불일치)')
  const m = new Map(j.v)
  if (m.has('sub_key_spki')) { // 하위 키: Ed25519 SPKI 이고 sub_key_fpr = SHA-256(SPKI DER) 인지 휴대폰에서 직접 확인(코드 L2 r2)
    let k; try { k = crypto.createPublicKey({ key: Buffer.from(m.get('sub_key_spki'), 'base64'), format: 'der', type: 'spki' }) } catch (e) { throw new Error('sub_key_spki 해석 불가') }
    if (k.asymmetricKeyType !== 'ed25519') throw new Error('sub_key_spki 가 Ed25519 아님')
    if (sha256(k.export({ type: 'spki', format: 'der' })).toString('hex') !== m.get('sub_key_fpr')) throw new Error('sub_key_fpr 가 sub_key_spki 와 맞지 않음')
  }
  const lines = ['종류: ' + ns]
  for (const [f, v] of j.v) lines.push(f + ' = ' + JSON.stringify(v))
  const h8 = sha256(msg).toString('hex').slice(0, 8)
  lines.push('바이트 SHA-256 앞 8자: ' + h8)
  return { ns, h8, lines }
}
function readLine() { const b = Buffer.alloc(256); let n = 0; try { n = fs.readSync(0, b, 0, 256, null) } catch (e) { return '' } return b.subarray(0, n).toString('utf8').trim() }

function main(argv) {
  const cmd = argv[0]
  process.stderr.write('maia-phone-sign 파일 SHA-256: ' + SELF_SHA + '\n') // 설치·갱신 때 기록한 값과 같은지 볼 수 있게
  if (cmd === 'init') {
    if (readPub()) die('키 ' + ALIAS + ' 가 이미 있음 — 덮어쓰지 않는다(교체는 철회·재등록 절차로)')
    const sec = argv[1] === undefined ? 30 : Number(argv[1]); if (!Number.isInteger(sec) || sec < 1 || sec > 300) die('잠금 해제 유효 시간은 1~300초')
    ks(['generate', ALIAS, '-a', 'EC', '-s', '256', '-u', String(sec)])
    const pub = readPub(); if (!pub) die('생성 후 키를 찾지 못함')
    sshsig(pub, crypto.randomBytes(32), 'maia-selftest')
    console.log('공개키: ' + pub.line + '\n지문(root_key_fpr): ' + pub.fpr + '\n자체 시험 통과. 위 공개키 줄을 PC 설치 단계에 그대로 전달하세요.'); return
  }
  if (cmd === 'pubkey') { const pub = readPub(); if (!pub) die('키 없음 — init 먼저'); sshsig(pub, crypto.randomBytes(32), 'maia-selftest'); console.log('공개키: ' + pub.line + '\n지문(root_key_fpr): ' + pub.fpr); return }
  if (cmd === 'sign') {
    const file = argv[1]; if (!file) die('사용법: sign <메시지 파일>')
    const msg = fs.readFileSync(file); let s; try { s = summarize(msg) } catch (e) { die(e.message) }
    const pub = readPub(); if (!pub) die('키 없음 — init 먼저')
    console.log(s.lines.join('\n') + '\n\n위 내용을 이 휴대폰 화면에서 직접 읽고 승인할 때만 진행하세요(PC 화면은 장악되면 믿을 수 없음).\n승인하면 위 "바이트 SHA-256 앞 8자" 를 입력:')
    const typed = readLine().toLowerCase()
    if (typed !== s.h8) die('입력값이 이 휴대폰이 계산한 값과 다름 — 서명하지 않았습니다')
    const b64 = sshsig(pub, msg, s.ns)
    const out = file + '.sig'; try { fs.writeFileSync(out, '-----BEGIN SSH SIGNATURE-----\n' + b64.match(/.{1,70}/g).join('\n') + '\n-----END SSH SIGNATURE-----\n', { flag: 'wx' }) } catch (e) { die(out + ' 를 쓸 수 없음(' + e.code + ') — 이전 서명 파일이 있으면 옮긴 뒤 다시') }
    console.log('서명 완료: ' + out + ' — 이 파일을 PC 로 옮기세요.'); return
  }
  die('명령: init [초] | pubkey | sign <메시지 파일>')
}
if (require.main === module) main(process.argv.slice(2))
module.exports = { summarize, derRS, sigDer, coord, FIELDS }
