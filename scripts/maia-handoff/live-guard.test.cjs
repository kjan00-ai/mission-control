// node --test scripts/maia-handoff/live-guard.test.cjs — 합성 등록부·대화 기록 폴더만. 실제 ~/.claude·/mnt/c·/proc 판정 없음(주입).
'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs'); const os = require('os'); const path = require('path'); const crypto = require('crypto')
const G = require('./live-guard.cjs')

const TMP = []
test.after(() => { for (const d of TMP) { try { fs.chmodSync(d, 0o700) } catch (e) {} fs.rmSync(d, { recursive: true, force: true }) } })
const NS = 'pid:[4026530001]'
function world() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'maia-lg-'))); TMP.push(root)
  const w = { root, live: {}, exists: new Set(), now: Date.now() }
  w.cfg = { wslRegistry: path.join(root, 'wsl-sessions'), winRegistry: path.join(root, 'win-sessions'), transcriptDirs: [path.join(root, 'tx-mc'), path.join(root, 'tx-mc-wt'), path.join(root, 'tx-win-mc')],
    wslMcCwds: ['/home/bestconsulting/mission-control', '/home/bestconsulting/mc-maia-autopilot'], winMcCwds: ['d:\\projects\\ai-insight\\mission-control'], mcNames: ['MC_DESKTOP'] }
  for (const d of [w.cfg.wslRegistry, w.cfg.winRegistry, w.cfg.transcriptDirs[0], w.cfg.transcriptDirs[2]]) fs.mkdirSync(d, { recursive: true }) // tx-mc-wt 는 없음(정상)
  w.gate = (extra) => G.ownerGate({ paths: w.cfg, nowMs: w.now, excluded: new Set(), pidNs: NS, startTicks: (pid) => (pid in w.live ? w.live[pid] : null), pidExists: (pid) => pid in w.live || w.exists.has(pid), ...(extra || {}) })
  // 등록부 항목
  w.reg = (side, pid, e) => {
    const sid = e.sessionId || crypto.randomUUID()
    const rec = { pid, sessionId: sid, cwd: '/home/bestconsulting/mission-control', procStart: String(1000 + pid), kind: 'interactive', pidDomain: side === 'wsl' ? 'linux:m:' + NS : 'win32:tenbillion', startedAt: w.now - 5 * 3600e3, ...e, sessionId: sid }
    fs.writeFileSync(path.join(side === 'wsl' ? w.cfg.wslRegistry : w.cfg.winRegistry, pid + '.json'), JSON.stringify(rec))
    return rec
  }
  w.alive = (pid) => { w.live[pid] = String(1000 + pid) }
  // 대화 기록
  w.tx = (sid, { dir = 0, ageMs = 3 * 3600e3, last = 'end_turn', tokens = 1000, lastUser = false, corrupt = false } = {}) => {
    const ts = new Date(w.now - ageMs).toISOString()
    let body
    if (corrupt) body = '{bad\n{bad2\nnot json\n'
    else {
      const recs = [{ type: 'user', sessionId: sid, timestamp: ts, message: { role: 'user', content: '지시' } }]
      if (!lastUser) recs.push({ type: 'assistant', sessionId: sid, timestamp: ts, message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }], stop_reason: last, usage: { input_tokens: tokens, output_tokens: 10 } } })
      body = recs.map((r) => JSON.stringify(r)).join('\n') + '\n'
    }
    const f = path.join(w.cfg.transcriptDirs[dir], sid + '.jsonl'); fs.writeFileSync(f, body)
    const t = (w.now - ageMs) / 1000; fs.utimesSync(f, t, t)
  }
  return w
}

test('L2 필수: 최신 기록은 idle·종료인데 더 오래된 다른 MC 세션이 살아 있으면 정지 (files[0] 만 보던 결함)', () => {
  const w = world()
  const idle = w.reg('wsl', 101, {}); w.tx(idle.sessionId, { ageMs: 20 * 60e3 }) // 최신, 프로세스 없음 = 종료
  const old = w.reg('wsl', 102, { status: 'idle' }); w.alive(102); w.tx(old.sessionId, { ageMs: 6 * 3600e3 }) // 오래됐지만 살아 있음
  const g = w.gate(); assert.equal(g.ok, false); assert.equal(g.reason, 'owner-session-open'); assert.equal(g.counts.mc_live, 1)
  delete w.live[102]; assert.equal(w.gate().ok, true) // 그 세션이 끝나면 통과
})

test('L2 필수: 살아 있는 세션의 기록 누락·손상 → 정지; 손상 등록 파일은 pid 가 있으면 정지, 없으면 보존', () => {
  let w = world(); w.reg('wsl', 201, {}); w.alive(201)
  assert.equal(w.gate().reason, 'owner-live-transcript-missing')
  w = world(); const e = w.reg('wsl', 202, {}); w.alive(202); w.tx(e.sessionId, { corrupt: true })
  assert.equal(w.gate().reason, 'owner-live-transcript-corrupt')
  w = world(); fs.writeFileSync(path.join(w.cfg.wslRegistry, '203.json'), '\0\0\0'); w.exists.add(203)
  assert.equal(w.gate().reason, 'owner-registry-corrupt')
  w = world(); fs.writeFileSync(path.join(w.cfg.wslRegistry, '204.json'), '\0\0\0')
  const g = w.gate(); assert.equal(g.ok, true); assert.equal(g.counts.registry_retained_corrupt, 1)
  w = world(); fs.writeFileSync(path.join(w.cfg.winRegistry, '205.json'), '{'); assert.equal(w.gate().reason, 'owner-registry-corrupt') // Windows 는 확인 불가 → 최근이면 정지
})

test('L2 필수: 승인(권한) 대기·진행 중·60% 이상·상태 불명 → 정지', () => {
  const cases = [[{ last: 'tool_use' }, {}, 'owner-permission-wait'], [{}, { status: 'waiting_for_permission' }, 'owner-permission-wait'], [{ lastUser: true }, {}, 'owner-in-progress'],
    [{}, { status: 'busy' }, 'owner-in-progress'], [{ tokens: 150000 }, {}, 'owner-context-60'], [{ last: 'max_tokens' }, {}, 'owner-state-unknown']]
  for (const [t, r, reason] of cases) {
    const w = world(); const e = w.reg('wsl', 301, r); w.alive(301); w.tx(e.sessionId, t)
    assert.equal(w.gate().reason, reason, JSON.stringify([t, r]))
  }
})

test('종료/보존: 끝난 세션의 60%·도구 대기 기록, 다른 ns·Windows 의 24시간 넘은 항목은 영구 정지 사유가 아니다', () => {
  const w = world()
  const a = w.reg('wsl', 401, { procStart: '1' }); w.live[401] = '999'; w.tx(a.sessionId, { tokens: 190000, ageMs: 5 * 3600e3 }) // pid 재사용(시작 시각 다름) = 종료
  const b = w.reg('wsl', 402, {}); w.tx(b.sessionId, { last: 'tool_use', ageMs: 3 * 3600e3 })
  w.reg('wsl', 403, { pidDomain: 'linux:m:pid:[4026539999]', updatedAt: w.now - 30 * 3600e3, startedAt: w.now - 40 * 3600e3 })
  w.reg('win', 404, { cwd: 'D:\\Projects\\Ai-Insight\\mission-control', updatedAt: w.now - 30 * 3600e3, startedAt: w.now - 40 * 3600e3 })
  for (const n of ['403', '404']) { const f = path.join(n === '403' ? w.cfg.wslRegistry : w.cfg.winRegistry, n + '.json'); const t = (w.now - 30 * 3600e3) / 1000; fs.utimesSync(f, t, t) }
  const g = w.gate(); assert.equal(g.ok, true, JSON.stringify(g)); assert.equal(g.counts.mc_retained, 4)
  // 같은 항목이 최근이면 판정 불가 → 정지
  w.reg('win', 405, { cwd: 'd:/projects/ai-insight/mission-control/sub', updatedAt: w.now - 60e3 })
  assert.equal(w.gate().reason, 'owner-session-unverifiable')
})

test('누락·권한 불가·최근 기록·미래 시각 → 정지; 전체 목록이 바뀌면 지문이 바뀐다(비 MC 항목 추가 포함)', () => {
  let w = world(); fs.rmdirSync(w.cfg.winRegistry); assert.equal(w.gate().reason, 'owner-registry-missing')
  if (process.getuid && process.getuid() !== 0) { w = world(); fs.chmodSync(w.cfg.transcriptDirs[0], 0o000); assert.equal(w.gate().reason, 'owner-unmeasurable'); fs.chmodSync(w.cfg.transcriptDirs[0], 0o700) }
  w = world(); w.tx(crypto.randomUUID(), { ageMs: 60e3 }); assert.equal(w.gate().reason, 'owner-active') // 등록부에 없어도 최근 기록 = 활동
  w = world(); w.tx(crypto.randomUUID(), { ageMs: -60 * 60e3 }); assert.equal(w.gate().reason, 'owner-clock-suspect')
  w = world(); const f0 = w.gate().fp
  w.reg('wsl', 501, { cwd: '/home/bestconsulting' }); const f1 = w.gate().fp; assert.notEqual(f0, f1)
  w.tx(crypto.randomUUID()); assert.notEqual(w.gate().fp, f1)
  assert.equal(w.gate().fp, w.gate().fp) // 그대로면 같다
})

test('L2 필수: AIV 등 외부 경로 탐색 0 — 등록부 안 다른 프로젝트 cwd 로 가지 않고, 명시 폴더 밖은 읽지 않는다', () => {
  const w = world()
  const aivDir = path.join(w.root, 'AIV-SYSTEM-transcripts'); fs.mkdirSync(aivDir); fs.writeFileSync(path.join(aivDir, crypto.randomUUID() + '.jsonl'), '{}') // 최근 기록이 있지만 대상 아님
  w.reg('win', 601, { cwd: 'D:\\Projects\\Ai-Insight\\AIV-SYSTEM', updatedAt: w.now })
  w.reg('wsl', 602, { cwd: aivDir }); w.alive(602)
  w.reg('win', 603, { cwd: 'D:\\Projects\\Ai-Insight\\mission-control-old', updatedAt: w.now }) // 접두어만 같은 다른 폴더
  const seen = []; const orig = {}
  for (const k of ['readdirSync', 'readFileSync', 'statSync', 'lstatSync', 'existsSync', 'readlinkSync', 'openSync', 'accessSync']) { orig[k] = fs[k]; fs[k] = function (p, ...a) { seen.push(String(p)); return orig[k].call(fs, p, ...a) } }
  let g; try { g = w.gate() } finally { Object.assign(fs, orig) }
  assert.equal(g.ok, true, JSON.stringify(g))
  const allowed = [w.cfg.wslRegistry, w.cfg.winRegistry, ...w.cfg.transcriptDirs]
  for (const p of seen) assert.ok(allowed.some((a) => p === a || p.startsWith(a + '/')), p)
  assert.ok(!seen.some((p) => /AIV/i.test(p)))
})

test('MC_DESKTOP 이름은 cwd 가 달라도 MC 로 본다; runner 자신의 실행 세션은 제외', () => {
  const w = world(); const e = w.reg('wsl', 701, { cwd: '/home/bestconsulting', name: 'MC_DESKTOP' }); w.alive(701); w.tx(e.sessionId, {})
  assert.equal(w.gate().reason, 'owner-session-open')
  assert.equal(w.gate({ excluded: new Set([e.sessionId]) }).ok, true)
})

test('isMc: 명시 목록만(접두어 우연 일치 금지)', () => {
  const c = G.OWNER_PATHS
  assert.equal(G.isMc({ cwd: '/home/bestconsulting/mission-control/src' }, 'wsl', c), true)
  assert.equal(G.isMc({ cwd: '/home/bestconsulting/mission-control-x' }, 'wsl', c), false)
  assert.equal(G.isMc({ cwd: '/home/bestconsulting' }, 'wsl', c), false)
  assert.equal(G.isMc({ cwd: 'D:\\Projects\\Ai-Insight\\AIV-SYSTEM' }, 'win', c), false)
  assert.equal(G.isMc({ cwd: 'D:\\Projects\\Ai-Insight\\mission-control' }, 'win', c), true)
  assert.ok(!JSON.stringify(c).includes('/mnt/c/Users/*') && c.winRegistry === '/mnt/c/Users/kjan0/.claude/sessions')
})
