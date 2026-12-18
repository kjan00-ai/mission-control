'use strict'
// MC-LOCAL-AIV-MD-1755 — 가시 세션 경로(route) 고정표 + 호스트 증거 어댑터.
//   채널 서버(channel-delivery)·가시 인계(visible-handoff)·로컬 자동 배정(local-auto)이 쓰던 MC 고정값(MC_DESKTOP·/home/bestconsulting/mission-control·/proc·uid/mode)을
//   이 파일 하나의 고정표로 모은다. 서버 시작 시 MC_QUEUE_ROUTE 로 표의 한 줄만 고르며(기본 MC_DESKTOP = 기존 동작과 같음), 값을 요청·승인·메시지에서 받지 않는다.
//   ★ 경로 표의 플랫폼과 실제 실행 플랫폼이 다르면(예: WSL 에서 AIV_DESKTOP) 모듈 적재 자체가 실패한다 → 서버가 뜨지 않음 = 발송 0(fail-closed).
//
// Windows(win32) 대체 증거 — /proc·uid·mode 가 없는 곳에서 같은 목적을 지키는 방법(무엇을 대신하는지 명시):
//   1) pid 재사용 차단(/proc/<pid>/stat 의 시작 시각 대조 대신): 등록 파일의 ① pidDomain = 'win32:<이 PC 이름 소문자>' ② pid 생존(process.kill(pid,0)) ③ 등록 파일의
//      messagingSocketPath(세션마다 무작위 128비트 이름의 \\.\pipe\LOCAL\cc-msg-<32hex>)가 지금 파이프 목록에 실재 ④ procStart 가 FILETIME 형식. 세 조건이 모두 맞아야
//      "그 pid 가 바로 그 세션"이다. 파이프 이름은 세션 프로세스가 만들고 종료와 함께 사라지므로 pid 재사용으로는 같은 이름이 생기지 않는다.
//      독립 검증: 운영 점검기(preflight-win)가 PowerShell Win32_Process 의 CreationDate(FILETIME, μs 정밀도)와 procStart 를, ParentProcessId 로 서버 부모를 대조한다.
//   2) 소유자·권한 비트(uid·mode&022) 대신: 심링크·정션(재분석 지점)을 열기 전에 거부하고, 연 뒤 같은 파일(dev·ino)인지 다시 확인, 실제 경로(realpath.native)가 요청 경로와
//      같아야 한다(경로 중간 정션 포함 거부). ACL 은 서버가 프로세스 실행 없이 읽을 수 없으므로 운영 점검기가 icacls 로 설치 폴더 쓰기 권한자(본인·SYSTEM·Administrators 만)를 확인한다.
//   3) 디렉터리 fsync(Windows 는 디렉터리 핸들 fsync 가 EPERM — 실측) 대신: 파일 fsync + 항목 존재 재확인(probe)만. 내구성 등급이 한 단계 낮음을 명시한다.
//   4) 경로 경계: win32 규칙(드라이브 절대 경로만·UNC/장치 경로 거부·ADS(:) 거부·'..' 거부·끝 점/공백 거부·대소문자 무시 포함관계).
const fs = require('fs')
const path = require('path')
const os = require('os')

const ROUTE_ENV = 'MC_QUEUE_ROUTE'
const PROFILES = Object.freeze({
  MC_DESKTOP: Object.freeze({ route: 'MC_DESKTOP', project: 'MC', platform: 'posix', cwd: '/home/bestconsulting/mission-control', host: null }),
  AIV_DESKTOP: Object.freeze({ route: 'AIV_DESKTOP', project: 'AIV', platform: 'win32', cwd: 'D:\\Projects\\Ai-Insight\\AIV-SYSTEM', host: 'tenbillion' }),
  MD_DESKTOP: Object.freeze({ route: 'MD_DESKTOP', project: 'MD', platform: 'win32', cwd: 'D:\\Projects\\Ai-Insight\\ModuCare', host: 'tenbillion' }),
  // MAIA-ALLROUTES-2310: BC·SF (Windows 작업 폴더, 같은 호스트). 값은 이 표에서만 정한다.
  BC_DESKTOP: Object.freeze({ route: 'BC_DESKTOP', project: 'BC', platform: 'win32', cwd: 'D:\\Projects\\Ai-Insight\\best-consulting-hp', host: 'tenbillion' }),
  SF_DESKTOP: Object.freeze({ route: 'SF_DESKTOP', project: 'SF', platform: 'win32', cwd: 'D:\\Projects\\Ai-Insight\\StarFollow', host: 'tenbillion' }),
  // A4 Windows 이전(설계 2026-12-19 v0.3): MC 위임 작업 전용 Windows clone. 대표님 개발 경로 MC_DESKTOP(WSL)은 그대로.
  MC_WIN: Object.freeze({ route: 'MC_WIN', project: 'MC', platform: 'win32', cwd: 'D:\\Projects\\Ai-Insight\\mission-control-maia', host: 'tenbillion' }),
})
const PIPE_DIR = '\\\\.\\pipe\\'
const PIPE_RE = /^\\\\\.\\pipe\\(LOCAL\\cc-msg-[0-9a-f]{32})$/
const FILETIME_RE = /^\d{15,20}$/
const uid = () => (typeof process.getuid === 'function' ? process.getuid() : -1)
const hostPlatform = (p) => (p === 'win32' ? 'win32' : 'posix')

// 경로 이름 + 실행 플랫폼 → 호스트 어댑터. 표에 없거나 플랫폼이 다르면 예외(호출자는 적재 실패 = 서버 미기동).
function make(name, platform) {
  if (!Object.prototype.hasOwnProperty.call(PROFILES, name)) throw new Error('route-unknown:' + String(name).slice(0, 32))
  const pr = PROFILES[name]
  if (pr.platform !== hostPlatform(platform)) throw new Error('route-platform-mismatch:' + name)
  const win = pr.platform === 'win32'
  const P = win ? path.win32 : path.posix
  const key = (p) => (win ? p.toLowerCase() : p)
  const inside = (child, parent) => !!child && !!parent && (key(child) === key(parent) || key(child).startsWith(key(parent) + P.sep))
  // 도구 대상 경로가 작업 폴더 안인지(문자열 규칙만, 디스크를 보지 않는다)
  const inScope = (p) => {
    if (typeof p !== 'string' || !P.isAbsolute(p) || p.split(/[\\/]/).includes('..')) return false
    if (win) {
      if (!/^[A-Za-z]:[\\/]/.test(p)) return false // UNC(\\srv)·장치(\\?\ \\.\)·드라이브 상대(\x) 거부
      if (p.indexOf(':', 2) >= 0) return false // 대체 데이터 스트림(file:stream)
      if (/[*?"<>|\u0000-\u001f]/.test(p)) return false
      if (p.slice(3).split(/[\\/]/).some((s) => /[. ]$/.test(s) && s !== '')) return false // Windows 가 지우는 끝 점·공백(다른 이름이 같은 파일로 풀림)
    }
    return inside(P.normalize(p), pr.cwd)
  }
  const samePath = (a, b) => typeof a === 'string' && typeof b === 'string' && key(P.normalize(a)) === key(P.normalize(b))
  // 심링크를 따라가지 않고 열기. posix = O_NOFOLLOW(기존과 같음). win32 = 연 앞뒤 재분석 지점·동일 파일·실제 경로 확인.
  function openNoFollow(file) {
    if (!win) return fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW)
    const l = fs.lstatSync(file, { bigint: true })
    if (l.isSymbolicLink()) { const e = new Error('reparse-point'); e.code = 'ELOOP'; throw e }
    const fd = fs.openSync(file, 'r')
    try {
      const s = fs.fstatSync(fd, { bigint: true })
      if (s.ino !== l.ino || s.dev !== l.dev) { const e = new Error('swapped'); e.code = 'ELOOP'; throw e }
      const rp = fs.realpathSync.native(file)
      if (key(rp) !== key(P.resolve(file))) { const e = new Error('path-redirected'); e.code = 'ELOOP'; throw e }
      return fd
    } catch (e) { try { fs.closeSync(fd) } catch (x) {} throw e }
  }
  // 신뢰 파일·폴더의 소유/쓰기 권한(posix = 기존 uid·mode&022 검사). win32 = 프로세스 밖 ACL 확인(운영 점검기 icacls)으로 대체 → 여기서는 참.
  const trustedStat = (st) => (win ? true : Number(st.uid) === uid() && (Number(st.mode) & 0o022) === 0)
  const ownStat = (st) => (win ? true : Number(st.uid) === uid())
  // 디렉터리 항목 내구성
  function fsyncDir(dir) {
    if (!win) { let fd = null; try { fd = fs.openSync(dir, 'r'); fs.fsyncSync(fd); return true } catch (e) { return false } finally { if (fd != null) try { fs.closeSync(fd) } catch (e) {} } }
    try { const s = fs.lstatSync(dir); return s.isDirectory() && !s.isSymbolicLink() } catch (e) { return false }
  }
  // 등록 파일 j(pid 일치 확인 뒤)가 지금 살아 있는 바로 그 프로세스인가. procDir: posix = '/proc'(시험은 가짜 폴더), win32 = PIPE_DIR 또는 시험 주입 { kill, pipes, hostname }.
  function procOk(procDir, pid, j) {
    if (!win) {
      let ps = null
      try { const s = fs.readFileSync(path.join(procDir, String(pid), 'stat'), 'utf8'); ps = s.trim().slice(s.lastIndexOf(')') + 2).split(' ')[19] || null } catch (e) { ps = null }
      return !!ps && String(j.procStart) === ps
    }
    return winProcEvidence(procDir, pid, j).ok
  }
  function winProcEvidence(procDir, pid, j) {
    const d = procDir && typeof procDir === 'object' ? procDir : {}
    const hn = String((d.hostname || os.hostname)()).toLowerCase()
    const out = { ok: false, pid, host: hn }
    if (hn !== pr.host || j.pidDomain !== 'win32:' + pr.host) return { ...out, reason: 'pid-domain' }
    if (typeof j.procStart !== 'string' || !FILETIME_RE.test(j.procStart)) return { ...out, reason: 'proc-start-format' }
    const m = typeof j.messagingSocketPath === 'string' ? PIPE_RE.exec(j.messagingSocketPath) : null
    if (!m) return { ...out, reason: 'pipe-path-format' }
    try { (d.kill || process.kill)(pid, 0) } catch (e) { return { ...out, reason: 'pid-not-alive' } }
    let names; try { names = (d.pipes || (() => fs.readdirSync(typeof procDir === 'string' ? procDir : PIPE_DIR)))() } catch (e) { return { ...out, reason: 'pipes-unreadable' } }
    if (!names.includes(m[1])) return { ...out, reason: 'pipe-absent' }
    return { ok: true, pid, host: hn, pipe: m[1], proc_start: j.procStart }
  }
  const delimiter = win ? ';' : ':'
  return Object.freeze({ ...pr, win, P, PIPE_DIR, delimiter, inside, inScope, samePath, openNoFollow, trustedStat, ownStat, fsyncDir, procOk, winProcEvidence,
    procDir: win ? PIPE_DIR : '/proc', ownerCheck: win ? 'preflight-acl' : 'uid-mode', dirDurability: win ? 'file-fsync+probe' : 'dir-fsync' })
}
// 서버 시작 시 1회: env 의 경로(없으면 MC_DESKTOP).
const active = make(process.env[ROUTE_ENV] || 'MC_DESKTOP', process.platform)
module.exports = { ROUTE_ENV, PROFILES, PIPE_DIR, PIPE_RE, make, active }
