'use strict'
// MAIA-A4 관리기 운영 진입점 [MAIA-A4-MANAGER-MAIN-1] — Windows 이전 설계 v0.3 §2·§4-7·§5-9.
// 순서가 보장의 일부다:
//   1) 설정 JSON 만 읽는다(다른 모듈 적재 전).
//   2) git 감시(gitguard)를 미러 하나만 허용하도록 설치한다 — 이후 적재되는 모듈이 child_process 를 구조 분해해 가져가도 감시된 함수를 잡는다.
//   3) 관리기 모듈을 적재하고, require.cache 의 모든 파일이 이 파일이 있는 폴더(보호 배포 app\) 아래인지 확인한다. 아니면 멈춘다.
// 명령: --run <설정> | --once <설정> | --provision-subkey <설정>(maia-issuer 로 1회) | --refresh <설정> [--force](대표님 기준 갱신) | --print-install <PROJECT> <node.exe> <이 파일> <설정>
const fs = require('fs')
const path = require('path')

// 배포 루트 = 이 파일 기준 두 단계 위(app\scripts\maia-handoff\ → app\). 관리기 적재 범위에 scripts\mc-channel-proof\adapter.cjs 가 있어 폴더 구조를 그대로 둔다.
const APP = fs.realpathSync.native(path.resolve(__dirname, '..', '..'))
const isWin = process.platform === 'win32'
const key = (p) => (isWin ? p.toLowerCase() : p)

function insideApp(f) { const k = key(f); return k === key(APP) || k.startsWith(key(APP) + path.sep) }
function checkModules() {
  const bad = Object.keys(require.cache).filter((f) => !insideApp(f))
  if (bad.length) { const e = new Error('module-outside-app:' + bad.length); e.code = 'EMODPATH'; throw e } // 경로는 싣지 않는다(개수만)
}
// 적재 범위(배포 목록용): 감시·미러·관리기를 적재했을 때 require.cache 에 들어오는 파일(APP 기준 상대 경로, '/' 구분)
function closure() { require('./gitguard.cjs'); require('./mirror.cjs'); require('./manager.cjs'); return Object.keys(require.cache).filter(insideApp).map((f) => path.relative(APP, f).split(path.sep).join('/')).sort() }
// 모듈 적재 전 환경: 상속 GIT_* 제거(감시는 남은 것도 거부), 경로 이름 고정(route-profile 이 적재 시점에 읽는다 — 코드 L2 r1: 없으면 Windows 에서 MC_DESKTOP 로 실패)
function prepareEnv(cfg, env) {
  for (const k of Object.keys(env)) if (/^GIT_/i.test(k)) delete env[k]
  if (typeof cfg.route !== 'string' || !/^[A-Z_]+$/.test(cfg.route)) throw new Error('config-missing:route')
  env.MC_QUEUE_ROUTE = cfg.route
  return env
}
function readCfg(file) { const c = JSON.parse(fs.readFileSync(file, 'utf8')); if (typeof c.mirror !== 'string' || !c.mirror) throw new Error('config-missing:mirror'); return c }

function main(argv) {
  const a = argv.slice(2)
  if (a[0] === '--print-install' && a.length === 5) { const M = require('./manager.cjs'); console.log(M.installScript({ project: a[1], node: a[2], script: a[3], config: a[4] })); return 0 }
  if (!['--run', '--once', '--provision-subkey', '--refresh'].includes(a[0]) || !a[1]) { console.error('사용: --run|--once|--provision-subkey|--refresh <설정.json> [--force] | --print-install <PROJECT> <node.exe> <manager-main.cjs> <설정.json>'); return 2 }
  const cfg = readCfg(a[1])
  // 감시는 다른 모듈보다 먼저(구조 분해로 가져간 spawnSync 도 감시된 것이어야 한다). 허용 경로를 실제 경로로 고정하려면 폴더가 있어야 하므로 빈 폴더부터.
  prepareEnv(cfg, process.env)
  fs.mkdirSync(cfg.mirror, { recursive: true })
  require('./gitguard.cjs').install([cfg.mirror])
  const MI = require('./mirror.cjs'); const M = require('./manager.cjs'); checkModules()
  if (a[0] === '--provision-subkey') { console.log(JSON.stringify(M.provisionSubKey(cfg.subKeyFile))); return 0 }
  { const r = MI.init(cfg.mirror); if (!r.ok) { console.error('mirror-init'); return 4 } }
  if (a[0] === '--refresh') {
    if (typeof cfg.upstreamUrl !== 'string') { console.error('config-missing:upstreamUrl'); return 2 }
    const LF = require('./lockfile.cjs'); fs.mkdirSync(cfg.stateDir, { recursive: true })
    const release = LF.acquire(path.join(cfg.stateDir, 'manager.lock')); if (!release) { console.error('manager-running — 관리기 작업을 멈춘 뒤 다시'); return 3 }
    try { console.log(JSON.stringify(MI.refresh(cfg.mirror, { url: cfg.upstreamUrl, ref: cfg.upstreamRef || 'main', branch: cfg.branch || 'maia/doc-one', force: a.includes('--force') }))) } finally { release() }
    return 0
  }
  const r = M.run(a[1], { once: a[0] === '--once' })
  if (a[0] === '--once') console.log(JSON.stringify(r, null, 1))
  return 0
}

module.exports = { main, checkModules, insideApp, closure, prepareEnv, APP }
if (require.main === module) { try { process.exitCode = main(process.argv) } catch (e) { console.error(String(e.code || e.message).slice(0, 80)); process.exitCode = 1 } }
