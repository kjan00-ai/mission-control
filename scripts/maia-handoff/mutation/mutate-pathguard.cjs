'use strict'
// MAIA-A4 경로·읽기 경계(pathguard.cjs) 표적 변이.
// 실행: node scripts/maia-handoff/mutation/mutate-pathguard.cjs scripts/maia-handoff   (Windows: node.exe 로, 인자는 Windows 경로)
// 기대(2026-12-16, 스캐너 교체 후): WSL 47/54 · Windows 49/54. Windows 생존 5 = 등가 — assigned CAP 미적용(값 512자에 이르면 n>=CAP 로 즉시 끝나 결과·선형성 동일), escape(별칭 검사가 먼저 거부), safeFile alias(입력이 git 목록 정확 이름·구간별 lstat), toRel 루트(형식 검사가 .. 거부), Glob 허용(분기 기본값 거부). WSL 추가 생존 2(alias·toRel 정규형)는 Windows 전용 경로라 Windows 에서 검출.
// pathguard 표적 변이: 소스 문자열 치환 → 임시 폴더 사본에서 시험 실행 → 실패하면 검출.
const fs = require('fs'), path = require('path'), os = require('os'), { spawnSync } = require('child_process')
const SRC = process.argv[2]
const orig = fs.readFileSync(path.join(SRC, 'pathguard.cjs'), 'utf8')
const M = [
  ['assigned 숫자 조건 제거', 'n >= ASSIGN.MIN && dig && alp', 'n >= ASSIGN.MIN && alp'],
  ['assigned 영문 조건 제거', 'n >= ASSIGN.MIN && dig && alp', 'n >= ASSIGN.MIN && dig'],
  ['assigned 호출식 제외 제거', " && text[i + n] !== '('", ''],
  ['assigned 길이 16→24', 'MIN: 16,', 'MIN: 24,'],
  ['assigned CAP fail-closed 제거', 'if (n >= ASSIGN.CAP) return true', ''],
  ['assigned CAP 미적용(제곱 시간)', 'n < ASSIGN.CAP && VAL_CH', 'VAL_CH'],
  ['assigned 하이픈 식별자 제거', 'const IDENT = /[A-Za-z0-9_-]+/g', 'const IDENT = /[A-Za-z0-9_]+/g'],
  ['assigned 유니코드 공백 축소', 'const WS = /\\s/', 'const WS = /[ \\t\\r\\n]/'],
  ['assigned 따옴표 키 미지원', "let i = IDENT.lastIndex\n    if (text[i] === '\"' || text[i] === \"'\") i++", 'let i = IDENT.lastIndex'],
  ['assigned 콜론 미지원', "if (text[i] !== ':' && text[i] !== '=') continue", "if (text[i] !== '=') continue"],
  ['jwt 헤더 길이 검사 제거', 'm[0].length < 13 || ', ''],
  ['jwt 점 검사 제거', "text[SEG.lastIndex] !== '.'", 'false'],
  ['jwt 무력화', 'if (REST.test(text)) return true', ''],
  ['toml 줄바꿈 공백 복원(성능)', '/^[ \\t]*\\[(?:env', '/^\\s*\\[(?:env'],
  ['toml U+2028 클래스 복원(성능)', '[^\\]\\r\\n\\u2028\\u2029]+', '[^\\]\\r\\n]+'],
  ['toml 줄 끝 공백 불허', '[ \\t]*$/m', '$/m'],
  ['toml env 형식 미지원', '(?:env\\.[^', '(?:NOPE\\.[^'],
  ['env 규칙 제거', "b.startsWith('.env') || ", ''],
  ['key-file 확장자 pem 제거', '(pem|key|', '(key|'],
  ['id_ 규칙 무력화', "b.startsWith('id_')", 'false'],
  ['claude-settings 무력화', "/(^|\\/)\\.claude\\/settings[^/]*\\.json$/.test(p)", 'false'],
  ['private-key 블록 무력화', "'private-key-block', /-----BEGIN", "'private-key-block', /NEVERMATCH-----BEGIN"],
  ['github 토큰 길이 36→40', 'gh[pousr]_[A-Za-z0-9]{36,}', 'gh[pousr]_[A-Za-z0-9]{40,}'],
  ['NUL 검사 제거', 'if (buf.includes(0)) return null', ''],
  ['UTF-8 fatal 해제', "new TextDecoder('utf-8', { fatal: true })", "new TextDecoder('utf-8')"],
  ['decode 예외 전파', '} catch (e) { return null }\n}\nfunction scanSecrets', '} catch (e) { throw e }\n}\nfunction scanSecrets'],
  ['혼합경로 거부 제거', "if (/^mnt\\/[a-z]\\//i.test(rel) || /^(?:\\\\\\\\|\\/\\/)/.test(rel)) return false", ''],
  ['부모 링크 검사 제거(산출)', "if (st.isSymbolicLink()) return no('parent-link', { at", "if (false) return no('parent-link', { at"],
  ['부모 디렉터리 검사 제거(산출)', "if (!st.isDirectory()) return no('parent-not-dir', { at", "if (false) return no('parent-not-dir', { at"],
  ['escape 검사 제거', "if (!underRoot(pReal, repoReal, win)) return no('parent-escape')", ''],
  ['alias 검사 제거', "if (pReal !== parent) return no('parent-alias')", ''],
  ['산출 존재 검사 제거', "fs.lstatSync(abs); return no('output-exists')", 'fs.lstatSync(abs)'],
  ['safeFile 링크 검사 제거', "if (st.isSymbolicLink()) return no(i < segs.length - 1 ? 'parent-link' : 'link')", ''],
  ['safeFile 부모 링크만 허용', "if (st.isSymbolicLink()) return no(i < segs.length - 1 ? 'parent-link' : 'link')", "if (st.isSymbolicLink() && i === segs.length - 1) return no('link')"],
  ['safeFile not-file 제거', "if (!st.isFile()) return no('not-file')", ''],
  ['하드링크 검사 제거', "if (st.nlink !== 1) return no('hardlink')", ''],
  ['크기 한도 제거', "if (st.size > LIMITS.MAX_SCAN_BYTES) return no('too-large')", ''],
  ['safeFile alias 제거', "if (real !== cur || !underRoot(real, repoReal, isWin(o))) return no('alias')", ''],
  ['허용목록 이름검사 생략', "const nm = secretName(rel); if (nm)", 'const nm = secretName(rel); if (false)'],
  ['허용목록 내용검사 생략', 'const hits = scanSecrets(text); if (hits.length) { excluded', 'const hits = scanSecrets(text); if (false) { excluded'],
  ['허용목록 undecodable 통과', "if (text === null) { excluded.push({ rel, reason: 'undecodable' }); continue }", ''],
  ['ls-files 실패 무시', "if (r.error || r.status !== 0) return no('git-ls-files-failed')", ''],
  ['toRel 정규형 검사 제거', "if (path.normalize(p) !== p || /[\\\\/]$/.test(p)) return null", ''],
  ['toRel 루트 검사 제거', 'if (!underRoot(p, ctx.repoReal, win)) return null', ''],
  ['readOk 재검사 생략', "const sf = safeFile(ctx.repoReal, key, ctx); if (!sf.ok) return no('read-recheck:' + sf.reason)\n  if (shaHex(sf.buf) !== ctx.allow.get(key)) return no('read-changed')", ''],
  ['readOk 지문 비교 생략', "if (shaHex(sf.buf) !== ctx.allow.get(key)) return no('read-changed')", ''],
  ['입력 키 검사 제거', "for (const k of Object.keys(i)) if (!keys.includes(k)) return no('input-key:' + k)", ''],
  ['Grep path 없으면 허용', "i.path === undefined ? no('grep-needs-file')", "i.path === undefined ? { ok: true }"],
  ['Write 대상 비교 제거', "if (rel === null || !sameStr(rel, ctx.outputRel, isWin(ctx))) return no('write-not-output')", "if (rel === null) return no('write-not-output')"],
  ['Write 재검사 생략', "return re.ok ? { ok: true } : no('write-recheck:' + re.reason)", 'return { ok: true }'],
  ['Glob 허용', "Write: ['file_path', 'content'],", "Write: ['file_path', 'content'], Glob: ['pattern'],"],
  ['ctx Map 검사 제거', '!(ctx.allow instanceof Map) || ', ''],
  ['완료검사 비밀 생략', "if (hits.length) return no('output-secret', { hits })", ''],
  ['완료검사 undecodable 통과', "if (text === null) return no('output-undecodable')", ''],
]
let killed = 0; const survived = []
for (const [name, a, b] of M) {
  if (!orig.includes(a)) { console.log('적용불가:', name); survived.push(name + '(적용불가)'); continue }
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'pgm-'))
  for (const f of ['pathguard.test.cjs', 'delegation.cjs']) fs.copyFileSync(path.join(SRC, f), path.join(d, f))
  fs.writeFileSync(path.join(d, 'pathguard.cjs'), orig.replace(a, b))
  const r = spawnSync(process.execPath, ['--test', 'pathguard.test.cjs'], { cwd: d, encoding: 'utf8', timeout: 90000 })
  const dead = r.status !== 0 && !r.error
  if (r.error) survived.push(name + '(시간초과)'); else if (dead) killed++; else survived.push(name)
  fs.rmSync(d, { recursive: true, force: true })
}
console.log(`검출 ${killed}/${M.length}`); console.log('생존: ' + survived.join(' | '))
