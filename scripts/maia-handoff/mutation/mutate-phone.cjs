'use strict'
// MAIA-A4 루트 키 2안 휴대폰 서명 도구·PC root-sign 표적 변이. 실행: node scripts/maia-handoff/mutation/mutate-phone.cjs scripts/maia-handoff
// 기대값(2026-12-18): 검출 22/22(코드 L2 r1·r2 반영분 포함, 중복 겉모양 검사는 재직렬화가 대신해 코드에서 제거). 대조군(무변이 사본)이 실패하면 중단.
const fs = require('fs'), path = require('path'), os = require('os'), { spawnSync } = require('child_process')
const SRC = path.resolve(process.argv[2])
const M = [
  ['phone/maia-phone-sign.cjs', '8자 대조 제거', "if (typed !== s.h8) die(", "if (false) die("],
  ['phone/maia-phone-sign.cjs', '자체 검증 제거', "if (!crypto.verify('sha256', toSign, { key: pub.key, dsaEncoding: 'der' }, der)) die(", "if (false) die("],
  ['phone/maia-phone-sign.cjs', '잠금 해제 요구 인자 제거', "ks(['generate', ALIAS, '-a', 'EC', '-s', '256', '-u', String(sec)])", "ks(['generate', ALIAS, '-a', 'EC', '-s', '256'])"],
  ['phone/maia-phone-sign.cjs', '기존 키 덮어쓰기', "if (readPub()) die(", "if (false) die("],
  ['phone/maia-phone-sign.cjs', '좌표 앞자리 0 복원 제거', "Buffer.from(v.padStart(64, '0'), 'hex')", "Buffer.from(v.length % 2 ? '0' + v : v, 'hex')"],
  ['phone/maia-phone-sign.cjs', 'base64 서명 출력 미지원', "const t = String(raw).trim(); if (/^[A-Za-z0-9+/=\\s]+$/.test(t))", "const t = ''; if (false)"],
  ['phone/maia-phone-sign.cjs', '종류를 domain 대신 고정', "const ns = NS_BY_DOMAIN[j.domain]", "const ns = 'maia-delegation'"],
  ['phone/maia-phone-sign.cjs', 'r1 재직렬화 일치 검사 제거', "if (!Buffer.from(JSON.stringify({ domain: j.domain, v: j.v }), 'utf8').equals(msg)) throw", "if (false) throw"],
  ['phone/maia-phone-sign.cjs', 'r1 필드 개수 검사 제거', "if (j.v.length !== fields.length) throw new Error('필드 개수')", ""],
  ['phone/maia-phone-sign.cjs', 'r1 필드 순서·이름 검사 제거', " || pair[0] !== fields[k]) throw", ") throw"],
  ['phone/maia-phone-sign.cjs', 'r1 위장 문자 허용', " && OK_CHARS.test(x)", ""],
  ['phone/maia-phone-sign.cjs', 'r2 허용 목록을 거부 목록으로 약화', "const OK_CHARS = /^[\\u0020-\\u007e\\uac00-\\ud7a3]*$/", "const OK_CHARS = /^[^\\u0000-\\u001f\\u202a-\\u202e\\u200b-\\u200f]*$/"],
  ['phone/maia-phone-sign.cjs', 'r2 domain 타입 검사 제거', "if (typeof j.domain !== 'string' || !Object.prototype.hasOwnProperty.call(FIELDS, j.domain)) throw", "if (!FIELDS[j.domain]) throw"],
  ['phone/maia-phone-sign.cjs', 'r2 하위 키 지문 대조 제거', "if (sha256(k.export({ type: 'spki', format: 'der' })).toString('hex') !== m.get('sub_key_fpr')) throw", "if (false) throw"],
  ['phone/maia-phone-sign.cjs', 'r2 하위 키 Ed25519 검사 제거', "if (k.asymmetricKeyType !== 'ed25519') throw", "if (false) throw"],
  ['phone/maia-phone-sign.cjs', 'r1 정수 검사 제거', "if (!Number.isSafeInteger(v) || v < 0) throw", "if (false) throw"],
  ['phone/maia-phone-sign.cjs', 'r1 배열 경계 없는 표시', "lines.push(f + ' = ' + JSON.stringify(v))", "lines.push(f + ' = ' + (Array.isArray(v) ? v.join(', ') : String(v)))"],
  ['phone/maia-phone-sign.cjs', 'r1 알 수 없는 목록 = 키 없음', "if (!Array.isArray(list) || list.some((x) => !x || typeof x !== 'object' || typeof x.alias !== 'string')) die(", "if (!Array.isArray(list)) list = []; if (false) die("],
  ['phone/maia-phone-sign.cjs', '서명 파일 덮어쓰기', "{ flag: 'wx' }) } catch (e) { die(out", "{ flag: 'w' }) } catch (e) { die(out"],
  ['root-sign.cjs', '고정 지문 대조 제거', "if (v.fpr !== rootFpr) return no('signer-not-pinned-root')", ""],
  ['root-sign.cjs', '서명 검증 제거', "const v = X.verifySshsig(b64, l.msg, l.k.ns); if (!v.ok) return no(v.reason)", "const v = { ok: true, fpr: rootFpr }"],
  ['root-sign.cjs', '필드 검사 제거', "if (keys.length !== want.length || want.some((f) => !(f in obj))) return no('fields')", ""],
]
const run = (dir) => spawnSync(process.execPath, ['--test', 'phone-sign.test.cjs'], { cwd: dir, timeout: 240000 })
const copy = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'mutph-')); const w = path.join(d, 'maia-handoff'); fs.cpSync(SRC, w, { recursive: true, filter: (x) => !x.includes(path.sep + 'mutation') }); return w }
if (run(copy()).status !== 0) { console.error('대조군 실패 — 중단'); process.exit(2) }
let k = 0
for (const [F, name, a, b] of M) {
  const w = copy(); const p = path.join(w, F); const s = fs.readFileSync(p, 'utf8')
  if (s.split(a).length !== 2) { console.log('NOAPPLY', name); continue }
  fs.writeFileSync(p, s.replace(a, b)); const r = run(w); const kill = r.status !== 0 && !r.error; k += kill; console.log(kill ? 'KILLED' : 'SURVIVED', name)
}
console.log(`${k}/${M.length}`)
