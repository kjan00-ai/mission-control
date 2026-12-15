'use strict'
// MAIA-A4 U1(사양 v0.6 §2.11-9) 시험: 채널 서버 시작 모드 선택. 실제 채널 서버 프로세스를 임시 폴더로 띄운다(운영 기준 폴더·세션 접근 없음).
const test = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { spawn } = require('child_process')
const C = require('./channel-delivery.cjs')

test('modeFromEnv: 기본 off·단독 선택·동시 켜짐 = mode-conflict·비활성이면 disabled', () => {
  assert.deepStrictEqual(C.modeFromEnv({}, true), { mode: 'visible' })
  assert.deepStrictEqual(C.modeFromEnv({ MC_QUEUE_DOC_ONE: '1' }, true), { mode: 'doc-one-v2' })
  assert.deepStrictEqual(C.modeFromEnv({ MC_QUEUE_LOCAL_AUTO: '1' }, true), { mode: 'local-auto' })
  assert.deepStrictEqual(C.modeFromEnv({ MC_QUEUE_DOC_ONE: '1', MC_QUEUE_LOCAL_AUTO: '1' }, true), { mode: 'mode-conflict' })
  assert.deepStrictEqual(C.modeFromEnv({ MC_QUEUE_DOC_ONE: '1' }, false), { mode: 'disabled' })
  // '1'·빈 값이 아닌 값 = 의도 불명 → mode-invalid(비활성). 다른 쪽이 '1' 이어도 그 모드로 넘어가지 않는다.
  for (const v of ['true', 'yes', '01', ' 1', '0']) {
    assert.deepStrictEqual(C.modeFromEnv({ MC_QUEUE_DOC_ONE: v }, true), { mode: 'mode-invalid' }, v)
    assert.deepStrictEqual(C.modeFromEnv({ MC_QUEUE_DOC_ONE: v, MC_QUEUE_LOCAL_AUTO: '1' }, true), { mode: 'mode-invalid' }, v)
    assert.deepStrictEqual(C.mainOptions({ MC_QUEUE_LOCAL_AUTO: v }, true), { mode: 'mode-invalid', enabled: false }, v)
  }
  assert.deepStrictEqual(C.mainOptions({ MC_QUEUE_DOC_ONE: '1', MC_QUEUE_LOCAL_AUTO: '1' }, true), { mode: 'mode-conflict', enabled: false })
  assert.deepStrictEqual(C.mainOptions({ MC_QUEUE_DOC_ONE: '1', MC_QUEUE_LOCAL_AUTO: '' }, true), { mode: 'doc-one-v2', enabled: true })
})

// 서버를 띄워 initialize → initialized → 잠시 대기 → 종료. 반환: { log:[...], out:[...] }
function runServer(extraEnv, waitMs) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'chmode-')); const base = path.join(d, 'base'); const appr = path.join(d, 'appr')
  fs.mkdirSync(base, { mode: 0o700 }); fs.mkdirSync(appr, { mode: 0o700 })
  const env = { ...process.env, [C.ENABLE_ENV]: '1', [C.BASE_ENV]: base, [C.APPROVAL_ENV]: appr, MC_QUEUE_LOCAL_AUTO: '', MC_QUEUE_DOC_ONE: '', ...extraEnv }
  const p = spawn(process.execPath, [path.join(__dirname, 'channel-delivery.cjs')], { env, stdio: ['pipe', 'pipe', 'pipe'] })
  let out = ''; p.stdout.on('data', (c) => { out += c })
  p.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } }) + '\n')
  p.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n')
  return new Promise((res) => setTimeout(() => {
    p.stdin.end(); p.on('exit', () => {
      let log = []; try { log = fs.readFileSync(path.join(base, 'mc-queue-channel.log'), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) } catch (e) {}
      res({ log, out: out.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)), appr })
    })
  }, waitMs || 6500)) // 첫 tick(POLL_MS 5초) 뒤까지 기다려 실제 tick 경로를 관측한다
}

test('실제 서버: 두 모드 동시 = 비활성(mode-conflict 기록), 기본 tick 으로 폴백하지 않고 채널 주입 0', async () => {
  const r = await runServer({ MC_QUEUE_DOC_ONE: '1', MC_QUEUE_LOCAL_AUTO: '1' })
  const st = r.log.find((x) => x.ev === 'start'); assert.ok(st, JSON.stringify(r.log)); assert.strictEqual(st.mode, 'mode-conflict'); assert.strictEqual(st.enabled, false)
  assert.strictEqual(r.log.find((x) => x.ev === 'initialized').enabled, false)
  assert.ok(!r.log.some((x) => x.ev === 'tick'), '비활성인데 tick 이 돌았다')
  assert.ok(!r.out.some((m) => m.method === 'notifications/claude/channel'), '채널 주입이 있었다')
})
test('실제 서버: 값이 이상한 모드(MC_QUEUE_DOC_ONE=true, local-auto=1) = 비활성, tick 0', async () => {
  const r = await runServer({ MC_QUEUE_DOC_ONE: 'true', MC_QUEUE_LOCAL_AUTO: '1' })
  const st = r.log.find((x) => x.ev === 'start'); assert.strictEqual(st.mode, 'mode-invalid'); assert.strictEqual(st.enabled, false)
  assert.ok(!r.log.some((x) => x.ev === 'tick')); assert.ok(!r.out.some((m) => m.method === 'notifications/claude/channel'))
})

test('실제 서버: MC_QUEUE_DOC_ONE=1 = doc-one-v2 경로로 tick(루트 지문 미설치 → 보류), 설정 경로·실행본 기록, 주입 0', async () => {
  const r = await runServer({ MC_QUEUE_DOC_ONE: '1' })
  const st = r.log.find((x) => x.ev === 'start'); assert.strictEqual(st.mode, 'doc-one-v2'); assert.strictEqual(st.enabled, true)
  assert.strictEqual(st.config.rootFprFile, path.join(__dirname, 'a4-root.fpr')); assert.strictEqual(st.config.a4Dir, path.join(r.appr, 'a4'))
  assert.strictEqual(st.config.exec, process.execPath); assert.strictEqual(st.config.script, path.join(__dirname, 'channel-delivery.cjs'))
  assert.ok(Array.isArray(st.config.hookSettingsCandidates) && st.config.hookSettingsCandidates.every((f) => f.endsWith(path.join('.claude', 'settings.local.json')) || f.endsWith(path.join('.claude', 'settings.json'))))
  assert.ok(!fs.existsSync(path.join(__dirname, 'a4-root.fpr')), '시험 전제: 루트 지문 미설치')
  const tk = r.log.filter((x) => x.ev === 'tick'); assert.ok(tk.length >= 1, '첫 tick 이 관측되지 않음 ' + JSON.stringify(r.log))
  assert.strictEqual(tk[0].reason, 'root-fpr-unpinned', JSON.stringify(tk[0])) // doc-one v2 경로를 탔다는 증거(visible 경로는 이 사유를 내지 않는다)
  assert.ok(!r.out.some((m) => m.method === 'notifications/claude/channel'))
})

test('실제 서버: 기본(환경변수 없음) = visible 모드 그대로(회귀 없음)', async () => {
  const r = await runServer({})
  const st = r.log.find((x) => x.ev === 'start'); assert.strictEqual(st.mode, 'visible'); assert.strictEqual(st.enabled, true); assert.strictEqual(st.config.hookSettingsCandidates, undefined)
  const tk = r.log.filter((x) => x.ev === 'tick'); assert.ok(tk.length >= 1); assert.notStrictEqual(tk[0].reason, 'root-fpr-unpinned') // 기존 visibleTick 경로
})
