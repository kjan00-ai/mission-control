'use strict'
// MAIA-A4-PATHGUARD-3 시험: 임시 git 저장소만. Windows 에서는 실제 junction, Linux 에서는 실제 심볼릭 링크로 시험한다.
const test = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { spawnSync } = require('child_process')
const G = require('./pathguard.cjs')

const WIN = process.platform === 'win32'
const git = (repo, ...a) => spawnSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'core.autocrlf=false', ...a], { encoding: 'utf8' })
const FAKE_GH = 'ghp_' + 'A'.repeat(36)
function repo() {
  const d = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'pg-'))); const r = path.join(d, 'repo'); fs.mkdirSync(r)
  git(r, 'init', '-q')
  const w = (rel, txt) => { const f = path.join(r, ...rel.split('/')); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, txt) }
  w('README.md', '# hi\n'); w('docs/multiagent/doc-one/.keep', ''); w('src/app.ts', 'export const x = 1\n')
  w('.env', 'A=1\n'); w('src/config.ts', `const t = "${FAKE_GH}"\n`); w('keys/server.pem', 'x'); w('big.txt', 'x'.repeat(G.LIMITS.MAX_SCAN_BYTES + 1))
  w('wrangler.toml', 'name = "x"\n[vars]\nA = "b"\n'); w('.claude/settings.local.json', '{}')
  assert.strictEqual(git(r, 'add', '-A').status, 0); git(r, 'add', '-f', '.claude/settings.local.json', '.env') // 전역 무시 규칙과 무관하게 추적
  assert.strictEqual(git(r, 'commit', '-qm', 'init').status, 0)
  w('untracked.md', 'u')
  return { d, r }
}
const link = (target, at) => fs.symlinkSync(target, at, WIN ? 'junction' : 'dir')

test('비밀 이름 패턴', () => {
  for (const p of ['.env', 'a/.env.local', '.envrc', '.env-production', '.dev.vars', 'x/server.pem', 'id_ed25519', 'id_rsa.pub', 'id_custom', 'id_mapping.ts', 'config/credentials.json', 'my_secret.txt', '.npmrc', '.claude/settings.local.json', 'home/.aws/config', 'a/b.KEY']) assert.ok(G.secretName(p), p)
  for (const p of ['README.md', 'src/identity.ts', 'docs/keyboard.md', 'environment.md', 'my.env.md']) assert.strictEqual(G.secretName(p), null, p)
})

test('내용 비밀 탐지: 양성·음성', () => {
  const pos = { 'private-key-block': '-----BEGIN OPENSSH PRIVATE KEY-----', 'aws-access-key': 'AKIAABCDEFGHIJKLMNOP', 'github-token': FAKE_GH, 'anthropic-key': 'sk-ant-' + 'a'.repeat(30), 'google-api-key': 'AIza' + 'b'.repeat(35), 'telegram-bot-token': '123456789:AA' + 'c'.repeat(33), 'jwt': 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijklmnop', 'assigned-secret': 'API_KEY = "abcdefghijklmnop1234"', 'toml-vars-block': 'name="x"\n[vars]\n' }
  for (const [id, t] of Object.entries(pos)) assert.ok(G.scanSecrets(t).includes(id), id)
  for (const t of ['const token = getToken()', 'password: process.env.PW', '# 비밀번호 정책 문서', 'sk-short', 'export const x = 1']) assert.deepStrictEqual(G.scanSecrets(t), [], t)
})

test('산출 경로: 정상·형식 위반·부모 없음·이미 있음', () => {
  const { r } = repo()
  const ok = G.checkOutputPath(r, 'docs/multiagent/doc-one/MC-DOC-1.md'); assert.strictEqual(ok.ok, true, ok.reason)
  assert.strictEqual(ok.abs, path.join(r, 'docs', 'multiagent', 'doc-one', 'MC-DOC-1.md'))
  for (const bad of ['../x.md', 'docs/../x.md', '/etc/x', 'C:/x.md', 'docs\\x.md', 'docs/CON.md', 'docs/x.md:ads', 'docs/PROGRA~1/x.md', 'docs/x.md.', 'mnt/c/x.md', '']) assert.strictEqual(G.checkOutputPath(r, bad).reason, 'path-shape', bad)
  assert.strictEqual(G.checkOutputPath(r, 'nope/x.md').reason, 'parent-missing')
  assert.strictEqual(G.checkOutputPath(r, 'README.md/x.md').reason, 'parent-not-dir')
  assert.strictEqual(G.checkOutputPath(r, 'docs/multiagent/doc-one/.keep').reason, 'output-exists')
  assert.strictEqual(G.checkOutputPath('relative/repo', 'a.md').reason, 'repo-not-absolute')
})

test('산출 경로: 부모 구간의 링크(Linux 심볼릭 링크 / Windows junction) 거부 — 밖을 가리켜도, 안을 가리켜도', () => {
  const { d, r } = repo(); const outside = path.join(d, 'outside'); fs.mkdirSync(outside)
  link(outside, path.join(r, 'docs', 'escape')); assert.strictEqual(G.checkOutputPath(r, 'docs/escape/x.md').reason, 'parent-link')
  link(path.join(r, 'src'), path.join(r, 'docs', 'inside')); assert.strictEqual(G.checkOutputPath(r, 'docs/inside/x.md').reason, 'parent-link')
})

test('산출 경로: 대소문자 별칭(Windows) / 대소문자 구분(Linux)', () => {
  const { r } = repo()
  if (WIN) assert.strictEqual(G.checkOutputPath(r, 'DOCS/multiagent/doc-one/x.md').reason, 'parent-alias')
  else assert.strictEqual(G.checkOutputPath(r, 'DOCS/multiagent/doc-one/x.md').reason, 'parent-missing')
})

test('읽기 허용 목록: 추적·비밀 아님·내용 깨끗한 파일만', () => {
  const { r } = repo(); const al = G.readAllowlist(r); assert.strictEqual(al.ok, true, al.reason)
  assert.deepStrictEqual([...al.files.keys()].sort(), ['README.md', 'docs/multiagent/doc-one/.keep', 'src/app.ts'])
  const why = Object.fromEntries(al.excluded.map((x) => [x.rel, x.reason]))
  assert.strictEqual(why['.env'], 'name:env-file'); assert.strictEqual(why['keys/server.pem'], 'name:key-file')
  assert.match(why['src/config.ts'], /^content:.*github-token/); assert.strictEqual(why['big.txt'], 'too-large')
  assert.match(why['wrangler.toml'], /toml-vars-block/); assert.strictEqual(why['.claude/settings.local.json'], 'name:claude-settings')
  assert.ok(!al.files.has('untracked.md'))
  assert.strictEqual(G.readAllowlist(path.join(r, 'nope')).reason, 'repo-missing')
})

test('읽기 허용 목록: 추적된 링크는 제외', { skip: WIN }, () => {
  const { r } = repo(); fs.symlinkSync('/etc/hostname', path.join(r, 'lnk')); git(r, 'add', 'lnk'); git(r, 'commit', '-qm', 'l')
  const al = G.readAllowlist(r); assert.ok(!al.files.has('lnk')); assert.strictEqual(al.excluded.find((x) => x.rel === 'lnk').reason, 'link')
})

test('도구 판정: Read·Grep·Glob·Write·그 밖', () => {
  const { r } = repo(); const al = G.readAllowlist(r)
  const ctx = { repoReal: al.repoReal, allow: al.files, outputRel: 'docs/multiagent/doc-one/MC-DOC-1.md' }
  const T = (name, input) => G.toolAllowed(ctx, { name, input })
  assert.strictEqual(T('Read', { file_path: path.join(r, 'README.md') }).ok, true)
  assert.strictEqual(T('Read', { file_path: 'src/app.ts' }).ok, true)
  assert.strictEqual(T('Read', { file_path: path.join(r, '.env') }).reason, 'read-not-allowed')
  assert.strictEqual(T('Read', { file_path: path.join(r, 'src', 'config.ts') }).reason, 'read-not-allowed')
  assert.strictEqual(T('Read', { file_path: path.join(r, 'untracked.md') }).reason, 'read-not-allowed')
  assert.strictEqual(T('Read', { file_path: path.join(r, 'docs', '..', '..', 'outside.md') }).reason, 'read-not-allowed')
  assert.strictEqual(T('Read', { file_path: path.join(r, 'docs') + '/../README.md' }).reason, 'read-not-allowed') // 비정규형 거부
  assert.strictEqual(T('Read', { file_path: 'docs/../README.md' }).reason, 'read-not-allowed')
  assert.strictEqual(T('Grep', { pattern: 'x' }).reason, 'grep-needs-file')
  assert.strictEqual(T('Grep', { pattern: 'x', path: r }).reason, 'read-not-allowed') // 디렉터리는 허용 목록에 없다
  assert.strictEqual(T('Grep', { pattern: 'x', path: path.join(r, 'src') }).reason, 'read-not-allowed')
  assert.strictEqual(T('Grep', { pattern: 'x', path: path.join(r, 'src', 'app.ts') }).ok, true)
  assert.strictEqual(T('Glob', { pattern: '**/*.md' }).reason, 'tool-not-allowed') // 이름 노출 방지
  assert.strictEqual(T('Grep', { pattern: 'x', path: path.join(r, 'src', 'app.ts'), dir_path: '/' }).reason, 'input-key:dir_path')
  assert.strictEqual(T('Grep', { pattern: 'x', path: path.join(r, 'src', 'app.ts'), glob: '*' }).reason, 'input-key:glob')
  assert.strictEqual(T('Read', { file_path: path.join(r, 'README.md'), extra: 1 }).reason, 'input-key:extra')
  assert.strictEqual(T('Write', { file_path: path.join(r, 'docs', 'multiagent', 'doc-one', 'MC-DOC-1.md'), content: 'x' }).ok, true)
  assert.strictEqual(T('Write', { file_path: path.join(r, 'README.md'), content: 'x' }).reason, 'write-not-output')
  for (const n of ['Bash', 'Edit', 'NotebookEdit', 'WebFetch', 'PowerShell']) assert.strictEqual(T(n, {}).reason, 'tool-not-allowed', n)
  assert.strictEqual(G.toolAllowed({ repoReal: r, allow: new Set(), outputRel: 'x' }, { name: 'Read', input: {} }).reason, 'ctx-invalid')
})

test('도구 판정: Write 직전 재검사 — 산출 부모가 링크로 바뀌었거나 파일이 이미 있으면 거부', () => {
  const { d, r } = repo(); const al = G.readAllowlist(r)
  const ctx = { repoReal: al.repoReal, allow: al.files, outputRel: 'docs/multiagent/doc-one/MC-DOC-1.md' }
  fs.writeFileSync(path.join(r, 'docs', 'multiagent', 'doc-one', 'MC-DOC-1.md'), 'pre')
  assert.strictEqual(G.toolAllowed(ctx, { name: 'Write', input: { file_path: path.join(r, ctx.outputRel) } }).reason, 'write-recheck:output-exists')
  const ctx2 = { ...ctx, outputRel: 'docs/multiagent/sw/x.md' }; const outside = path.join(d, 'out2'); fs.mkdirSync(outside)
  link(outside, path.join(r, 'docs', 'multiagent', 'sw'))
  assert.strictEqual(G.toolAllowed(ctx2, { name: 'Write', input: { file_path: path.join(r, 'docs', 'multiagent', 'sw', 'x.md') } }).reason, 'write-recheck:parent-link')
})

test('완료 후 산출물 검사: 정상·비밀 포함·없음', () => {
  const { r } = repo(); const rr = fs.realpathSync.native(r); const rel = 'docs/multiagent/doc-one/MC-DOC-1.md'; const f = path.join(rr, ...rel.split('/'))
  assert.strictEqual(G.checkOutputFile(rr, rel).reason, 'output-missing')
  fs.writeFileSync(f, '# MC-DOC-1\n내용\n'); assert.strictEqual(G.checkOutputFile(rr, rel).ok, true)
  fs.writeFileSync(f, '# x\n' + FAKE_GH + '\n'); const r2 = G.checkOutputFile(rr, rel); assert.strictEqual(r2.reason, 'output-secret'); assert.ok(r2.hits.includes('github-token'))
})

// ---- 코드 L2(2026-12-16) 지적 회귀 ----
test('L2 회귀: `..` 와 링크를 결합한 경로는 Write·Read 모두 거부', () => {
  const { d, r } = repo(); const al = G.readAllowlist(r); const outside = path.join(d, 'outside', 'sub'); fs.mkdirSync(outside, { recursive: true })
  link(outside, path.join(r, 'jump'))
  const ctx = { repoReal: al.repoReal, allow: al.files, outputRel: 'docs/multiagent/doc-one/MC-DOC-1.md' }
  assert.strictEqual(G.toolAllowed(ctx, { name: 'Write', input: { file_path: path.join(r, 'jump') + path.sep + '..' + path.sep + 'docs' + path.sep + 'multiagent' + path.sep + 'doc-one' + path.sep + 'MC-DOC-1.md' } }).reason, 'write-not-output')
  assert.strictEqual(G.toolAllowed(ctx, { name: 'Read', input: { file_path: 'jump/../README.md' } }).reason, 'read-not-allowed')
})
test('L2 회귀: 부모가 링크인 추적 파일은 허용 목록에서 제외', () => {
  const { d, r } = repo(); const outside = path.join(d, 'ext'); fs.mkdirSync(outside); fs.writeFileSync(path.join(outside, 'a.md'), 'outside')
  fs.mkdirSync(path.join(r, 'lk')); fs.writeFileSync(path.join(r, 'lk', 'a.md'), 'inside'); git(r, 'add', 'lk/a.md'); git(r, 'commit', '-qm', 'a')
  fs.rmSync(path.join(r, 'lk'), { recursive: true }); link(outside, path.join(r, 'lk'))
  const al = G.readAllowlist(r); assert.ok(!al.files.has('lk/a.md')); assert.strictEqual(al.excluded.find((x) => x.rel === 'lk/a.md').reason, 'parent-link')
})
test('L2 회귀: 목록 작성 뒤 내용 변경·디렉터리 교체·링크 교체는 Read/Grep 거부', () => {
  const { d, r } = repo(); const al = G.readAllowlist(r); const ctx = { repoReal: al.repoReal, allow: al.files, outputRel: 'docs/multiagent/doc-one/X.md' }
  const T = (name, input) => G.toolAllowed(ctx, { name, input })
  fs.writeFileSync(path.join(r, 'src', 'app.ts'), 'changed\n'); assert.strictEqual(T('Read', { file_path: 'src/app.ts' }).reason, 'read-changed')
  fs.rmSync(path.join(r, 'README.md')); fs.mkdirSync(path.join(r, 'README.md')); fs.writeFileSync(path.join(r, 'README.md', 'secret.txt'), 'x')
  assert.strictEqual(T('Grep', { pattern: '.', path: path.join(r, 'README.md'), output_mode: 'content' }).reason, 'read-recheck:not-file')
  const o2 = path.join(d, 'o2'); fs.mkdirSync(o2); fs.writeFileSync(path.join(o2, '.keep'), '')
  fs.rmSync(path.join(r, 'docs', 'multiagent', 'doc-one'), { recursive: true }); link(o2, path.join(r, 'docs', 'multiagent', 'doc-one'))
  assert.strictEqual(T('Read', { file_path: 'docs/multiagent/doc-one/.keep' }).reason, 'read-recheck:parent-link')
})
test('L2 회귀: 하드 링크 파일은 허용 목록·완료 검사 모두 거부', () => {
  const { r } = repo(); fs.linkSync(path.join(r, '.env'), path.join(r, 'public.txt')); git(r, 'add', 'public.txt'); git(r, 'commit', '-qm', 'h')
  const al = G.readAllowlist(r); assert.ok(!al.files.has('public.txt')); assert.strictEqual(al.excluded.find((x) => x.rel === 'public.txt').reason, 'hardlink')
  const rr = fs.realpathSync.native(r); const rel = 'docs/multiagent/doc-one/H.md'; fs.linkSync(path.join(rr, '.env'), path.join(rr, ...rel.split('/')))
  assert.strictEqual(G.checkOutputFile(rr, rel).reason, 'output-hardlink')
})
test('L2 회귀: 따옴표 없는·접두사 붙은 할당, GitLab·npm 토큰 탐지, 호출식은 오탐 안 함', () => {
  for (const t of ['API_KEY=AAAAAAAAAAAAAAAAAAAA1234567890', 'DATABASE_PASSWORD="abcdefghijklmnopqrstuv9"', 'api_key: abcdef1234567890abcd', 'MY_SECRET_TOKEN = Zx9Zx9Zx9Zx9Zx9Zx9Zx9']) assert.ok(G.scanSecrets(t).includes('assigned-secret'), t)
  assert.ok(G.scanSecrets('glpat-' + 'a'.repeat(20)).includes('gitlab-token')); assert.ok(G.scanSecrets('npm_' + 'a'.repeat(36)).includes('npm-token'))
  for (const t of ['const token = getTokenFromRequestHeader1()', 'password: process.env.PW', 'authMode = "oauth"', 'const secretName = rel']) assert.deepStrictEqual(G.scanSecrets(t), [], t)
})
test('L2 회귀: UTF-16(BOM) 은 해석해 탐지, BOM 없는 NUL·잘못된 UTF-8 은 검사 불가로 제외', () => {
  const le = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(FAKE_GH, 'utf16le')]); assert.ok(G.scanSecrets(G.decodeText(le)).includes('github-token'))
  const be = Buffer.from([0xfe, 0xff, ...Buffer.from(FAKE_GH, 'utf16le').swap16()]); assert.ok(G.scanSecrets(G.decodeText(be)).includes('github-token'))
  assert.strictEqual(G.decodeText(Buffer.from(FAKE_GH, 'utf16le')), null); assert.strictEqual(G.decodeText(Buffer.from([0xc3, 0x28])), null)
  const { r } = repo(); fs.writeFileSync(path.join(r, 'u16.txt'), Buffer.from('plain', 'utf16le')); git(r, 'add', 'u16.txt'); git(r, 'commit', '-qm', 'u')
  assert.strictEqual(G.readAllowlist(r).excluded.find((x) => x.rel === 'u16.txt').reason, 'undecodable')
})
test('회귀: 숫자 없는 긴 설정값은 assigned-secret 오탐 안 함(의도된 대가), CRLF 의 [vars] 는 탐지', () => {
  for (const t of ['authMode = "oauthprovidersettings"', 'TOKEN_TYPE=BearerAuthorizationHeader']) assert.deepStrictEqual(G.scanSecrets(t), [], t)
  assert.ok(G.scanSecrets('name = "x"\r\n[vars]\r\nA = "b"\r\n').includes('toml-vars-block'))
  assert.ok(G.scanSecrets('[env.production.vars]').includes('toml-vars-block'))
  assert.ok(G.scanSecrets('a = 1\n  [vars]  \t\nB = "c"').includes('toml-vars-block')) // 앞뒤 줄 안 공백
})
test('L2 r2 회귀: 정렬 공백·긴 변수명·512자 넘는 값도 탐지(상한이 누락을 만들지 않음), 호출식은 여전히 제외', () => {
  const v = '="abcdefghijklmnop1234"'
  for (const t of ['API_KEY' + ' '.repeat(33) + v, 'API_KEY' + 'X'.repeat(65) + v, 'token="' + 'a'.repeat(513) + '1"', 'x_auth_token\n  =\n  "Zx9Zx9Zx9Zx9Zx9Zx9Zx9"', '"api_key": "abcdef1234567890abcd"'])
    assert.ok(G.scanSecrets(t).includes('assigned-secret'), t.slice(0, 60))
  for (const t of ['token = getTokenFromRequestHeader1()', 'const token = abcdefghijklmn1', 'tokenCount = 1234567890123456']) assert.ok(!G.scanSecrets(t).includes('assigned-secret'), t) // 짧은 값·영문 없는 값
  // L2 r3: 하이픈 키·유니코드 공백 정렬, 값 길이 경계(CAP=512 에서 fail-closed), 메서드 체인 호출식 제외
  for (const t of ['"api-key": "abcdef1234567890abcd"', 'private-key = Zx9Zx9Zx9Zx9Zx9Zx9Zx9', 'X-Access-Key: abcdef1234567890abcd', 'token\u00a0=\u00a0"abcdef1234567890abcd"', 'token\u2003=\u3000abcdef1234567890abcd'])
    assert.ok(G.scanSecrets(t).includes('assigned-secret'), JSON.stringify(t))
  assert.ok(G.scanSecrets('token=' + 'a'.repeat(512)).includes('assigned-secret')) // 숫자 없어도 512자면 판정 포기 = 비밀
  assert.ok(!G.scanSecrets('token=' + 'a'.repeat(511)).includes('assigned-secret')) // 511자·숫자 없음 = 아님
  assert.ok(!G.scanSecrets('token = a.b1234567890123456.c(').includes('assigned-secret')) // 값 뒤가 '(' 인 호출식은 통째로 제외(의도)
  assert.ok(!G.scanSecrets('re-authenticate the user').includes('assigned-secret'))
  assert.ok(G.scanSecrets('a = 1\u2028[vars]\u2028B = "c"').includes('toml-vars-block'))
  assert.ok(G.scanSecrets('x eyJ-eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijklmnop').includes('jwt')) // 앞에 붙은 eyJ 구간이 있어도
  assert.ok(!G.scanSecrets('eyJhbGciOiJIUzI1NiJ9.notapayload.abcdefghijklmnop').includes('jwt'))
  assert.ok(!G.scanSecrets('eyJabcdefghi.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijklmnop').includes('jwt')) // 헤더 eyJ+9자 = 짧음
  assert.ok(G.scanSecrets('eyJabcdefghij.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijklmnop').includes('jwt')) // 헤더 eyJ+10자 = 경계
  assert.ok(!G.scanSecrets('eyJaaaaaaaaaaaa eyJbbbbbbbbbbbb.cccccccccc').includes('jwt')) // 첫 구간 뒤가 '.' 아님 → 다음 구간을 payload 로 보지 않음
})
test('회귀: 1MB 최악 입력에서 비밀 탐지가 제곱 시간으로 멈추지 않음(수정 전 256KB=41초, 공백 줄 1MB=319초)', async () => {
  // 정규식은 동기라 같은 스레드에서는 끊을 수 없다 → worker 에서 돌리고 기한이 지나면 terminate(느린 변이가 시간 초과가 아니라 실패로 드러나게)
  const { Worker } = require('worker_threads')
  const code = `const { parentPort, workerData } = require('worker_threads'); const G = require(workerData.mod); const N = G.LIMITS.MAX_SCAN_BYTES
    const rep = (s) => s.repeat(Math.floor(N / s.length))
    const cases = { x: rep('x'), tokEq: rep('token='), blankLines: rep(' \\n'), mixed: rep('ab1='), tokLong: 'token=' + 'a1'.repeat(N / 2 - 4),
      jwtDash: rep('eyJ-'), crEnv: rep('\\r[env.'), lsEnv: rep('\\u2028[env.'), psEnv: rep('\\u2029[env.'), hyTok: rep('token-'), tokSp: rep('token '), tokQ: rep('token="'), kwIdent: rep('tokenx'), wsOnly: 'token' + ' '.repeat(N - 5) }
    for (const [k, t] of Object.entries(cases)) { G.scanSecrets(t); parentPort.postMessage(k) } parentPort.postMessage('done')`
  const w = new Worker(code, { eval: true, workerData: { mod: path.join(__dirname, 'pathguard.cjs') } }); let last = '(시작 전)'
  const done = await new Promise((res) => { const t = setTimeout(() => res(false), 10000); w.on('message', (m) => { last = m; if (m === 'done') { clearTimeout(t); res(true) } }); w.on('error', () => { clearTimeout(t); res(false) }) })
  await w.terminate(); assert.ok(done, '10초 안에 끝나지 않음 — 마지막 완료: ' + last)
})
test('회귀: git 저장소가 아니면 허용 목록은 거부(빈 목록으로 통과하지 않음)', () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-nogit-')); fs.writeFileSync(path.join(d, 'a.md'), 'x')
  const save = process.env.GIT_CEILING_DIRECTORIES; process.env.GIT_CEILING_DIRECTORIES = path.dirname(d) // 상위 폴더의 저장소를 찾지 않게
  try { assert.strictEqual(G.readAllowlist(d).reason, 'git-ls-files-failed') } finally { if (save === undefined) delete process.env.GIT_CEILING_DIRECTORIES; else process.env.GIT_CEILING_DIRECTORIES = save }
})
test('회귀: BOM 있는 잘못된 UTF-16(홀수 길이·짝 없는 대리쌍)은 예외가 아니라 검사 불가로 제외', () => {
  for (const b of [[0xff, 0xfe, 0x41], [0xfe, 0xff, 0x00], [0xff, 0xfe, 0x00, 0xd8], [0xfe, 0xff, 0xd8, 0x00]]) assert.strictEqual(G.decodeText(Buffer.from(b)), null, b.join(','))
  const { r } = repo(); fs.writeFileSync(path.join(r, 'odd.txt'), Buffer.from([0xff, 0xfe, 0x41])); git(r, 'add', 'odd.txt'); git(r, 'commit', '-qm', 'o')
  const al = G.readAllowlist(r); assert.strictEqual(al.ok, true); assert.strictEqual(al.excluded.find((x) => x.rel === 'odd.txt').reason, 'undecodable')
  const rr = fs.realpathSync.native(r); const rel = 'docs/multiagent/doc-one/U.md'; fs.writeFileSync(path.join(rr, ...rel.split('/')), Buffer.from([0xfe, 0xff, 0x00]))
  assert.strictEqual(G.checkOutputFile(rr, rel).reason, 'output-undecodable')
})
test('L2 회귀: 완료 검사 중 읽기 오류는 예외가 아니라 거부', () => {
  const { r } = repo(); const rr = fs.realpathSync.native(r); const rel = 'docs/multiagent/doc-one/E.md'; fs.writeFileSync(path.join(rr, ...rel.split('/')), 'ok\n')
  const orig = fs.readFileSync; fs.readFileSync = function (f, ...a) { if (String(f).endsWith('E.md')) { const e = new Error('EACCES'); e.code = 'EACCES'; throw e } return orig.call(this, f, ...a) }
  try { assert.strictEqual(G.checkOutputFile(rr, rel).reason, 'output-io-error') } finally { fs.readFileSync = orig }
})
