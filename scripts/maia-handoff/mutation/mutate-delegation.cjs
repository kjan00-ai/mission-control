'use strict'
// MAIA-A4 위임 검증(delegation.cjs) 표적 변이 — 사본에 하나씩 적용해 시험이 실패하면 검출.
// 실행: node scripts/maia-handoff/mutation/mutate-delegation.cjs scripts/maia-handoff   (Windows: node.exe 로, 인자는 Windows 경로)
// 기대(2026-12-16): 검출 35/37, 생존 2 = 등가(코드 L2 후 판정).
// 표적 변이: 각 변이를 임시 폴더 사본에 적용 → 시험 실행 → 실패하면 '검출'.
const fs = require('fs'), path = require('path'), os = require('os'), { spawnSync } = require('child_process')
const SRC = process.argv[2]
const orig = fs.readFileSync(path.join(SRC, 'delegation.cjs'), 'utf8')
const M = [
  ['서명 검증 생략(SSHSIG)', "if (!crypto.verify(null, signed, edKey(pub.pk), sig)) return no('sshsig-invalid')", ''],
  ['namespace 검사 생략', "if (ns !== namespace) return no('sshsig-namespace')", ''],
  ['sk 접촉 플래그 생략', "if ((flags & 0x01) !== 0x01) return no('sshsig-no-user-presence')", ''],
  ['D 서명자 지문 대조 생략', "if (v.fpr !== o.rootFpr) return no('d-signer')", ''],
  ['D 루트 지문 필드 생략', "if (d.root_key_fpr !== o.rootFpr) return no('d-root-fpr')", ''],
  ['하위 키 지문 대조 생략', "!== d.sub_key_fpr) return no('d-sub-fpr')", "=== 'never') return no('d-sub-fpr')"],
  ['D 7일 상한 생략', "if (ex - is > LIMITS.MAX_D_MS) return no('d-too-long')", ''],
  ['D 만료 경계 > 로', "if (now >= ex) return no('d-expired')", "if (now > ex) return no('d-expired')"],
  ['deny 토큰 검사 생략', "for (const t of d.deny) if (!DENY_TOKENS.includes(t)) return no('d-deny-token')", ''],
  ['require-l2 종류 허용', "if (K.l2 !== 'none') return no('d-kind-l2');", ''],
  ['철회 롤백 검사 생략', "if (entries.length < lastSeen.seq) return no('rev-rollback')", ''],
  ['철회 분기 검사 생략', "if (heads[lastSeen.seq] !== lastSeen.head) return no('rev-fork')", ''],
  ['철회 체인 검사 생략', "if (r.prev_sha !== head) return no('rev-chain@' + (k + 1))", ''],
  ['철회 서명자 검사 생략', "if (v.fpr !== rootFpr) return no('rev-signer@' + (k + 1))", ''],
  ['D 철회 앞섬 검사 생략', "if (d.revocation_seq > o.rev.seq) return no('d-rev-ahead')", ''],
  ['철회된 위임 무시', "if (o.rev.revokedDelegations.has(d.delegation_id)) return no('d-revoked')", ''],
  ['철회된 하위 키 무시', "if (o.rev.revokedKeys.has(d.sub_key_fpr)) return no('d-sub-key-revoked')", ''],
  ['승인 서명 검증 생략', "if (!crypto.verify(null, canon(DOMAIN.aSig, A_FIELDS, a), dv.subKey, Buffer.from(a.sig, 'base64'))) return no('a-sig-invalid')", ''],
  ['delegation_sha 결합 생략', " || a.delegation_sha !== dv.sha", ''],
  ['승인 저장소 실물 대조 생략', " || !o || a.repo !== o.repo", ''],
  ['승인 4h 상한 생략', "if (ex > Math.min(ap + LIMITS.MAX_APP_MS, dEx)) return no('a-too-long')", "if (ex > dEx) return no('a-too-long')"],
  ['승인 위임 만료 상한 생략', "if (ex > Math.min(ap + LIMITS.MAX_APP_MS, dEx)) return no('a-too-long')", "if (ex > ap + LIMITS.MAX_APP_MS) return no('a-too-long')"],
  ['종류 경계 생략', "if (!(a.output_rel.startsWith(K.out_dir_rel + '/') && a.output_rel.indexOf('/', K.out_dir_rel.length + 1) === -1)) return no('a-output-kind')", ''],
  ['glob 교집합 생략', "if (!d.write_globs.some((g) => globMatch(g, a.output_rel))) return no('a-output-glob')", ''],
  ['상위 경로(..) 허용', "s !== '..' && ", ''],
  ['수량 누적 off-by-one', "if (counts.total + 1 > d.max_tasks) return no('quota-total')", "if (counts.total > d.max_tasks) return no('quota-total')"],
  ['수량 일일 생략', "if (counts.today + 1 > d.max_tasks_per_day) return no('quota-day')", ''],
  ['중복 키 허용', "if (seen.has(k)) return no('parse-duplicate-key');", ''],
  ['배열 정렬 검사 생략', "for (let j = 1; j < v.length; j++) if (!(v[j - 1] < v[j])) return no('shape-array-order:' + f)", ''],
  ['NFC 검사 생략', " && s === s.normalize('NFC')", ''],
  ['서명 대상에서 필드 누락', "fields.filter((f) => withSig || f !== 'sig')", "fields.filter((f) => withSig || (f !== 'sig' && f !== 'max_tasks'))"],
  ['now 수치 검사 생략', "if (!Number.isFinite(now)) return no('d-now');", ''],
  ['l2Rank 대신 in 연산자', "if (l2Rank(d.l2_policy_min) < 0) return no('d-l2-policy')", "if (!(d.l2_policy_min in { 'none': 0, 'require-l2': 1 })) return no('d-l2-policy')"],
  ['체크포인트 falsy 를 최초로', "if (lastSeen !== null && lastSeen !== undefined) {", "if (lastSeen) {"],
  ['수량 상한 검증 생략', "if (!isObj(d) || !Number.isSafeInteger(d.max_tasks) || !Number.isSafeInteger(d.max_tasks_per_day) || d.max_tasks < 1 || d.max_tasks_per_day < 1) return no('quota-limits')", ''],
  ['Windows 예약 이름 허용', " && !WIN_RESERVED.test(s)", ''],
  ['예약 이름 확장자 무시', "(\\..*)?$/i", "$/i"],
]
let killed = 0; const survived = []
for (const [name, from, to] of M) {
  if (orig.split(from).length !== 2) { console.log('적용불가(문자열 불일치):', name); survived.push(name + ' [적용불가]'); continue }
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'mut-'))
  fs.writeFileSync(path.join(d, 'delegation.cjs'), orig.replace(from, to))
  fs.copyFileSync(path.join(SRC, 'delegation.test.cjs'), path.join(d, 'delegation.test.cjs'))
  const r = spawnSync(process.execPath, ['--test', 'delegation.test.cjs'], { cwd: d, timeout: 60000, encoding: 'utf8' })
  const caught = r.status !== 0 && !r.error
  if (r.error) console.log('시간초과/오류(검출 아님):', name)
  if (caught) killed++; else survived.push(name)
  fs.rmSync(d, { recursive: true, force: true })
}
console.log(`검출 ${killed}/${M.length}`); if (survived.length) console.log('생존:', survived.join(' | '))
