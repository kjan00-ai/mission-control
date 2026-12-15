'use strict'
// MC-LOCAL-AIV-MD-1755 시험: route-profile 의 순수 규칙(디스크·프로세스 없이). win32 규칙은 make(이름, 'win32') 로 어느 OS 에서나 시험한다.
const test = require('node:test')
const assert = require('node:assert')
const path = require('path')
const R = require('./route-profile.cjs')

test('경로 고정표: 모르는 경로·플랫폼 불일치 = 예외(서버 미기동) · 기본 = MC_DESKTOP posix', () => {
  assert.throws(() => R.make('XX_DESKTOP', 'linux'), /route-unknown/)
  assert.throws(() => R.make('BC_DESKTOP', 'linux'), /route-platform-mismatch/) // MAIA-ALLROUTES-2310: BC·SF 는 이제 등록된 Windows 경로
  assert.throws(() => R.make('SF_DESKTOP', 'linux'), /route-platform-mismatch/)
  assert.throws(() => R.make('AIV_DESKTOP', 'linux'), /route-platform-mismatch/)
  assert.throws(() => R.make('MC_DESKTOP', 'win32'), /route-platform-mismatch/)
  assert.throws(() => R.make('__proto__', 'linux'), /route-unknown/)
  const mc = R.make('MC_DESKTOP', 'linux'); assert.strictEqual(mc.cwd, '/home/bestconsulting/mission-control'); assert.strictEqual(mc.delimiter, ':')
  assert.ok(Object.isFrozen(R.PROFILES) && Object.isFrozen(R.PROFILES.AIV_DESKTOP))
})

test('MC posix 범위 검사 = 기존 inMc 식과 같은 결과(동등성 코퍼스)', () => {
  const MC = '/home/bestconsulting/mission-control'
  const old = (p) => typeof p === 'string' && path.posix.isAbsolute(p) && !p.split(/[\\/]/).includes('..') && (path.posix.normalize(p) === MC || path.posix.normalize(p).startsWith(MC + '/'))
  const mc = R.make('MC_DESKTOP', 'linux')
  for (const p of [MC, MC + '/SECURITY.md', MC + '//docs/./x.md', MC + '/../x', MC + '-evil/x', '/etc/passwd', 'SECURITY.md', '', null, 5, MC + '/a\\..\\b', '/HOME/bestconsulting/mission-control/x'])
    assert.strictEqual(mc.inScope(p), old(p), String(p))
})

test('win32 범위 검사: 드라이브 절대 경로·대소문자 무시만 허용, UNC/장치/ADS/끝 점·공백/상위/형제 접두/다른 프로젝트 거부', () => {
  const a = R.make('AIV_DESKTOP', 'win32'); const C0 = 'D:\\Projects\\Ai-Insight\\AIV-SYSTEM'
  for (const p of [C0 + '\\docs\\README_CLAUDE_CODE.md', 'd:\\projects\\ai-insight\\aiv-system\\docs\\RIGHTS_REGISTER.md', 'D:/Projects/Ai-Insight/AIV-SYSTEM/docs/README_CLAUDE_CODE.md', C0])
    assert.strictEqual(a.inScope(p), true, p)
  for (const p of ['\\\\?\\D:\\Projects\\Ai-Insight\\AIV-SYSTEM\\AGENTS.md', '\\\\.\\D:\\Projects\\Ai-Insight\\AIV-SYSTEM\\x', '\\\\server\\share\\AIV-SYSTEM\\x', '//server/share/x',
    '\\Projects\\Ai-Insight\\AIV-SYSTEM\\x', 'D:Projects\\x', C0 + '\\AGENTS.md:hidden', C0 + '\\AGENTS.md::$DATA', C0 + '\\docs.\\x.md', C0 + '\\docs \\x.md', C0 + '\\AGENTS.md.',
    C0 + '\\..\\ModuCare\\package.json', C0 + '-maia-outbox\\x.md', 'D:\\Projects\\Ai-Insight\\ModuCare\\package.json', 'C:\\Users\\kjan0\\.claude\\x', C0 + '\\a*.md', '/home/bestconsulting/mission-control/x', 'docs\\x.md', null])
    assert.strictEqual(a.inScope(p), false, String(p))
  assert.strictEqual(a.delimiter, ';')
  assert.ok(a.samePath('d:/projects/ai-insight/aiv-system/docs/x.md', C0 + '\\docs\\x.md'))
  assert.ok(!a.samePath(C0 + '\\docs\\x.md', C0 + '\\docs\\y.md'))
  const m = R.make('MD_DESKTOP', 'win32'); assert.strictEqual(m.inScope('D:\\Projects\\Ai-Insight\\ModuCare\\apps\\api\\package.json'), true); assert.strictEqual(m.inScope(C0 + '\\AGENTS.md'), false)
})

test('win32 프로세스 증거: PC 이름·pidDomain·FILETIME·파이프 형식·생존·파이프 실재가 모두 맞아야 ok', () => {
  const a = R.make('AIV_DESKTOP', 'win32')
  const pipe = 'LOCAL\\cc-msg-c4c28fcf9e0eecdff7f33adba4b199f0'
  const j = { pid: 20872, pidDomain: 'win32:tenbillion', procStart: '134417480997574465', messagingSocketPath: '\\\\.\\pipe\\' + pipe }
  const dep = (o) => ({ hostname: () => 'TenBillion', kill: () => true, pipes: () => ['x', pipe], ...(o || {}) })
  assert.deepStrictEqual(a.winProcEvidence(dep(), 20872, j), { ok: true, pid: 20872, host: 'tenbillion', pipe, proc_start: j.procStart })
  assert.strictEqual(a.procOk(dep(), 20872, j), true)
  const cases = [
    [dep({ hostname: () => 'OtherPC' }), j, 'pid-domain'],
    [dep(), { ...j, pidDomain: 'win32:lottoria' }, 'pid-domain'],
    [dep(), { ...j, procStart: 'x1' }, 'proc-start-format'],
    [dep(), { ...j, procStart: 134417480997574465 }, 'proc-start-format'],
    [dep(), { ...j, messagingSocketPath: '\\\\.\\pipe\\cc-msg-c4c28fcf9e0eecdff7f33adba4b199f0' }, 'pipe-path-format'],
    [dep(), { ...j, messagingSocketPath: '\\\\.\\pipe\\LOCAL\\cc-msg-c4c28fcf9e0eecdff7f33adba4b199f0\\..\\x' }, 'pipe-path-format'],
    [dep({ kill: () => { throw Object.assign(new Error(), { code: 'ESRCH' }) } }), j, 'pid-not-alive'],
    [dep({ pipes: () => ['x'] }), j, 'pipe-absent'],
    [dep({ pipes: () => { throw new Error('x') } }), j, 'pipes-unreadable'],
  ]
  for (const [d, jj, reason] of cases) { const r = a.winProcEvidence(d, 20872, jj); assert.strictEqual(r.ok, false); assert.strictEqual(r.reason, reason); assert.strictEqual(a.procOk(d, 20872, jj), false) }
})

test('MC posix 프로세스 증거 = 기존 /proc 시작 시각 대조', () => {
  const fs = require('fs'); const os = require('os')
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'rp-proc-')); fs.mkdirSync(path.join(d, '7'))
  fs.writeFileSync(path.join(d, '7', 'stat'), '7 (a b) S ' + Array.from({ length: 19 }, (_, i) => (i === 18 ? '999' : '0')).join(' ') + '\n')
  const mc = R.make('MC_DESKTOP', 'linux')
  assert.strictEqual(mc.procOk(d, 7, { procStart: '999' }), true); assert.strictEqual(mc.procOk(d, 7, { procStart: '998' }), false); assert.strictEqual(mc.procOk(d, 8, { procStart: '999' }), false)
  fs.rmSync(d, { recursive: true })
})
