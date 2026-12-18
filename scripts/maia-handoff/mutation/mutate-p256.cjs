'use strict'
// MAIA-A4 루트 키 P-256(2안 Android) SSHSIG 검증 표적 변이. 실행: node scripts/maia-handoff/mutation/mutate-p256.cjs scripts/maia-handoff
// 기대값(2026-12-18): 전부 검출. 대조군(무변이 사본)이 실패하면 중단.
const fs = require('fs'), path = require('path'), os = require('os'), { spawnSync } = require('child_process')
const SRC = path.resolve(process.argv[2])
const M = [
  ['곡선 이름 대조 제거', "if (curve !== 'nistp256' || pk.length !== 65 || pk[0] !== 0x04) throw new Error('ssh-pub')", "if (pk.length !== 65) throw new Error('ssh-pub')"],
  ['mpint 음수 허용', "if (b.length === 0 || b.length > 33 || (b[0] & 0x80)) throw new Error('ssh-sig-int')", "if (b.length === 0 || b.length > 33) throw new Error('ssh-sig-int')"],
  ['mpint 비정규 0 허용', "if (b[0] === 0 && (b.length === 1 || !(b[1] & 0x80))) throw new Error('ssh-sig-int')", ""],
  ['sk 판정 고장(접촉 플래그 생략)', "const isSk = (type) => type.startsWith('sk-')", "const isSk = (type) => type === 'sk-ssh-ed25519@openssh.com'"],
  ['ECDSA 해시 sha512', "crypto.verify('sha256', signed, { key: p256Key(pub.pk)", "crypto.verify('sha512', signed, { key: p256Key(pub.pk)"],
  ['ECDSA 무조건 통과', "const ok = ec ? crypto.verify(", "const ok = ec ? true || crypto.verify("],
  ['EC 형식 미등록', "const EC_TYPES = new Set(['ecdsa-sha2-nistp256', 'sk-ecdsa-sha2-nistp256@openssh.com'])", "const EC_TYPES = new Set([])"],
  ['서명 형식-공개키 형식 대조 제거', "if (stype !== pub.type || (!ec && sig.length !== 64)) return no('sshsig-sigtype')", "if (!ec && sig.length !== 64) return no('sshsig-sigtype')"],
  ['P-256 y 좌표 무시', "y: q.subarray(33, 65).toString('base64url')", "y: q.subarray(1, 33).toString('base64url')"],
]
const run = (dir) => spawnSync(process.execPath, ['--test', 'delegation.test.cjs'], { cwd: dir, timeout: 240000 })
const copy = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'mutp-')); const w = path.join(d, 'maia-handoff'); fs.cpSync(SRC, w, { recursive: true, filter: (x) => !x.includes(path.sep + 'mutation') }); return w }
if (run(copy()).status !== 0) { console.error('대조군 실패 — 중단'); process.exit(2) }
let k = 0
for (const [name, a, b] of M) {
  const w = copy(); const p = path.join(w, 'delegation.cjs'); const s = fs.readFileSync(p, 'utf8')
  if (s.split(a).length !== 2) { console.log('NOAPPLY', name); continue }
  fs.writeFileSync(p, s.replace(a, b)); const r = run(w); const kill = r.status !== 0 && !r.error; k += kill; console.log(kill ? 'KILLED' : 'SURVIVED', name)
}
console.log(`${k}/${M.length}`)
