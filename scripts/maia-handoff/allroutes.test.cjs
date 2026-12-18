'use strict'
// MAIA-ALLROUTES-2310 시험: 경로 고정표(MC·AIV·MD·BC·SF) 일반화. 실제 세션·키·원장·다른 프로젝트 파일 접근 없음(문자열 규칙·임시 폴더만).
const test = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const crypto = require('crypto')
const { spawnSync } = require('child_process')
const R = require('./route-profile.cjs')
const C = require('./channel-delivery.cjs')
const BI = require('./batch-issue.cjs')
const D = require('./doc-one.cjs')

const ROUTES = Object.keys(R.PROFILES)
const win = (name) => R.make(name, R.PROFILES[name].platform === 'win32' ? 'win32' : 'linux')

test('모든 경로: 읽기 kind·사양(경로·작업 폴더 일치)·고정 해시·L2 정책·문서 1건 사양이 빠짐없이 있다', () => {
  assert.deepStrictEqual(ROUTES.sort(), ['AIV_DESKTOP', 'BC_DESKTOP', 'MC_DESKTOP', 'MC_WIN', 'MD_DESKTOP', 'SF_DESKTOP'])
  // MC_WIN = A4 위임 전용(Windows 이전 설계 v0.3): 옛 읽기 큐 kind 없음, 문서 1건 kind 는 MC 와 같고 사양 해시는 경로가 달라 다르다
  const mw = D.specFor(win('MC_WIN')); const md = D.specFor(R.make('MC_DESKTOP', 'linux'))
  assert.strictEqual(BI.READ_KIND_BY_ROUTE.MC_WIN, undefined); assert.strictEqual(mw.kind, md.kind); assert.strictEqual(mw.project, 'MC'); assert.notStrictEqual(D.specSha(mw), D.specSha(md))
  const kinds = new Set(); const docKinds = new Set()
  for (const name of ROUTES.filter((r) => r !== 'MC_WIN')) {
    const pr = R.PROFILES[name]; const k = BI.READ_KIND_BY_ROUTE[name]
    assert.ok(k, name); assert.ok(!kinds.has(k)); kinds.add(k)
    const s = C.VISIBLE_SPECS[k]; assert.ok(s, k)
    assert.strictEqual(s.route, name); assert.strictEqual(s.cwd, pr.cwd)
    assert.strictEqual(C.VISIBLE_SPEC_PINNED[k], C.visibleSpecSha(k)); assert.strictEqual(C.VISIBLE_L2_POLICY[k], 'offline-low-risk-no-change')
    assert.deepStrictEqual([...s.tools], ['Read'])
    const sp = D.specFor(win(name)); assert.strictEqual(sp.project, pr.project); assert.strictEqual(sp.route, name)
    assert.ok(!docKinds.has(sp.kind)); docKinds.add(sp.kind)
  }
  assert.throws(() => D.specFor({ route: 'XX_DESKTOP', project: 'XX' }), /doc-one-route-unknown/)
})

test('활성 경로의 kind 만 켜진다 · posix 호스트에서 BC·SF 경로로는 서버 모듈 적재 자체가 실패한다(발송 0)', () => {
  if (D.RP.win) { assert.deepStrictEqual(Object.keys(C.VISIBLE_TASKS), [BI.READ_KIND_BY_ROUTE[D.RP.route]]); return } // Windows: 자기 경로 kind 하나만
  assert.deepStrictEqual(Object.keys(C.VISIBLE_TASKS).sort(), ['mc-docs-read-v1', 'mc-visible-presence-v1'])
  for (const k of ['bc-docs-read-v1', 'sf-docs-read-v1', 'aiv-docs-read-v1']) assert.strictEqual(C.visibleKindOk(k), false)
  for (const route of ['BC_DESKTOP', 'SF_DESKTOP']) {
    const r = spawnSync(process.execPath, ['-e', "require('./channel-delivery.cjs')"], { cwd: __dirname, env: { ...process.env, MC_QUEUE_ROUTE: route }, encoding: 'utf8' })
    assert.notStrictEqual(r.status, 0); assert.match(r.stderr, new RegExp('route-platform-mismatch:' + route))
  }
})

test('BC·SF win32 범위: 자기 작업 폴더만, 다른 프로젝트·UNC·ADS·상위 경로 거부', () => {
  const bc = R.make('BC_DESKTOP', 'win32'); const sf = R.make('SF_DESKTOP', 'win32')
  assert.strictEqual(bc.inScope('D:\\Projects\\Ai-Insight\\best-consulting-hp\\README.md'), true)
  assert.strictEqual(bc.inScope('d:\\projects\\ai-insight\\BEST-CONSULTING-HP\\docs\\x.md'), true)
  for (const p of ['D:\\Projects\\Ai-Insight\\StarFollow\\README.md', 'D:\\Projects\\Ai-Insight\\best-consulting-hp-evil\\a.md', '\\\\srv\\share\\best-consulting-hp\\a.md',
    'D:\\Projects\\Ai-Insight\\best-consulting-hp\\a.md:stream', 'D:\\Projects\\Ai-Insight\\best-consulting-hp\\..\\StarFollow\\a.md']) assert.strictEqual(bc.inScope(p), false, p)
  assert.strictEqual(sf.inScope('D:\\Projects\\Ai-Insight\\StarFollow\\CLAUDE.md'), true)
  assert.strictEqual(sf.inScope('D:\\Projects\\Ai-Insight\\best-consulting-hp\\README.md'), false)
})

test('문서 1건 경계(win32 규칙, BC 기준): 고정 산출물만 Write, 저장소 밖·다른 프로젝트·상위 경로 거부', () => {
  const rp = R.make('BC_DESKTOP', 'win32'); const repo = rp.cwd; const sp = D.specFor(rp)
  const id = 'BC-DOC-20261215T230000-abcdef'; assert.ok(D.idReFor('BC').test(id)); assert.strictEqual(D.idReFor('MC').test(id), false); assert.strictEqual(D.idReFor('BC').test('MC-DOC-20261215T230000-abcdef'), false)
  const out = rp.P.join(repo, D.outputRelFor(id, sp)); assert.strictEqual(out, 'D:\\Projects\\Ai-Insight\\best-consulting-hp\\docs\\maia\\doc-one\\' + id + '.md')
  const ok = (name, input) => D.toolInBoundary({ name, input }, out, repo, rp)
  assert.strictEqual(ok('Write', { file_path: out, content: 'x' }), true)
  assert.strictEqual(ok('Write', { file_path: out.toLowerCase(), content: 'x' }), true) // Windows 대소문자 무시 = 같은 파일
  assert.strictEqual(ok('Write', { file_path: out + '.bak', content: 'x' }), false)
  assert.strictEqual(ok('Write', { file_path: 'D:\\Projects\\Ai-Insight\\best-consulting-hp\\docs\\maia\\doc-one\\..\\..\\..\\x.md', content: 'x' }), false)
  assert.strictEqual(ok('Read', { file_path: rp.P.join(repo, 'README.md') }), true)
  assert.strictEqual(ok('Read', { file_path: 'D:\\Projects\\Ai-Insight\\StarFollow\\CLAUDE.md' }), false)
  assert.strictEqual(ok('Read', { file_path: '\\\\srv\\share\\x' }), false)
  assert.strictEqual(ok('Read', { file_path: rp.P.join(repo, 'README.md') + ':hidden' }), false) // 대체 데이터 스트림
  assert.strictEqual(ok('Read', { file_path: rp.P.join(repo, 'a*.md') }), false) // 와일드카드 문자
  assert.strictEqual(ok('Grep', { pattern: 'x', path: 'C:\\Windows' }), false)
  assert.strictEqual(ok('Bash', { command: 'dir' }), false)
  // 문구: 고정 사양 + ID·nonce 만, 프로젝트별 문구·경로
  const t = D.renderText(id, '0123456789ab', sp); assert.ok(t.includes('사전 서명된 BC 문서 작성 1건(bc-doc-one-v1)')); assert.ok(t.includes('docs/maia/doc-one/' + id + '.md'))
})

test('훅 명령: posix = 기존 sh 형식, win32 = 큰따옴표·절대 node, 따옴표·% 포함 값은 거부', () => {
  const bc = R.make('BC_DESKTOP', 'win32')
  const w = D.gateCommand('C:\\Users\\u\\.maia\\doc-one\\BC', 'D:\\Projects\\Ai-Insight\\best-consulting-hp', bc, 'C:\\Program Files\\nodejs\\node.exe', 'C:\\Users\\u\\.maia\\gate\\doc-one-gate.cjs')
  assert.strictEqual(w, '"C:\\Program Files\\nodejs\\node.exe" "C:\\Users\\u\\.maia\\gate\\doc-one-gate.cjs" --base "C:\\Users\\u\\.maia\\doc-one\\BC" --repo "D:\\Projects\\Ai-Insight\\best-consulting-hp"')
  assert.throws(() => D.gateCommand('C:\\a"b', 'D:\\r', bc, 'C:\\node.exe', 'C:\\g.cjs'), /gate-command-unquotable/)
  assert.throws(() => D.gateCommand('C:\\%PATH%', 'D:\\r', bc, 'C:\\node.exe', 'C:\\g.cjs'), /gate-command-unquotable/)
  if (!D.RP.win) { const p = D.gateCommand('/tmp/b', '/tmp/r'); assert.strictEqual(p, [process.execPath, D.GATE_SCRIPT, '--base', '/tmp/b', '--repo', '/tmp/r'].map((x) => JSON.stringify(x)).join(' ')) }
})

test('교차 프로젝트 승인 재사용 거부: 다른 경로로 서명한 단건 승인은 활성 경로 서버에서 spec 불일치로 정지', () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'allr-')); const appr = path.join(d, 'appr'); fs.mkdirSync(path.join(appr, 'doc-one'), { recursive: true })
  const repo = path.join(d, 'repo'); fs.mkdirSync(repo)
  const kp = crypto.generateKeyPairSync('ed25519'); const trust = { key: kp.publicKey, fpr: C.spkiFpr(kp.publicKey) }
  const foreign = D.RP.route === 'BC_DESKTOP' ? 'SF_DESKTOP' : 'BC_DESKTOP'
  const bcSpec = D.specFor(R.make(foreign, 'win32')); const id = D.RP.project + '-DOC-20261215T230000-abcdef'; const now = Date.parse('2026-12-15T14:00:00Z')
  const a = D.signApproval({ request_id: id, nonce: '0123456789ab', predecessor_task_id: 'PRE', session_id: 'f838a308-836d-4cb6-97eb-7b9018fb27d2', repo, approved_at: new Date(now - 1000).toISOString(), expires_at: new Date(now + 3600000).toISOString(),
    project: bcSpec.project, route: bcSpec.route, kind: bcSpec.kind, spec_sha: D.specSha(bcSpec) }, kp.privateKey, trust)
  fs.writeFileSync(path.join(appr, 'doc-one', id + '.json'), JSON.stringify(a))
  assert.strictEqual(D.readApproval({ approvalDir: appr, trust, repo }, id, now).reason, 'approval-spec-mismatch')
})

// Windows node.exe 에서만(MC_QUEUE_ROUTE=BC_DESKTOP|SF_DESKTOP): 문서 1건 경계 증거 — 등록된 훅 명령을 실제 cmd 셸로 실행해 Bash 거부·저장소 Read 허용
test('[win32] 문서 1건 경계 증거: 실제 cmd 로 훅 명령 실행(거부 2 · 허용 0), 미등록 = 보류', { skip: !D.RP.win }, () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'allr-win-')); const base = path.join(d, 'base'); fs.mkdirSync(base)
  const repo = D.RP.cwd; const id = D.RP.project + '-DOC-20261215T230000-abcdef' // 실제 작업 폴더는 경로 문자열로만 쓴다(읽기·쓰기 없음)
  const settings = path.join(d, 'settings.json')
  fs.writeFileSync(settings, JSON.stringify({ hooks: { PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: D.gateCommand(base, repo) }] }] } }))
  assert.deepStrictEqual(D.boundaryEvidence({ base, hookSettings: settings }, id, repo), { ok: true })
  fs.writeFileSync(settings, JSON.stringify({ hooks: { PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: 'echo ok' }] }] } }))
  assert.strictEqual(D.boundaryEvidence({ base, hookSettings: settings }, id, repo).reason, 'boundary-not-registered')
})
