'use strict'
// 공용 배타 잠금 [MAIA-LOCK-1] — wake-sender·lifecycle·cand-poster·nextcycle 공용. 원장(ledger.cjs) 잠금과 같은 회수 규칙.
// 1) 잠금 파일은 내용이 다 쓰인 뒤에만 보인다: 임시 파일 fsync → link(배타·원자). 빈 잠금이 보이는 순간이 없다.
//    (2026-12-17 재현: 배타 생성 뒤 내용 쓰기 사이에 다른 프로세스가 빈 잠금을 '죽은 보유자'로 치워 둘 다 잡음)
// 2) 죽은 보유자 회수는 회수 파일(<f>.recover) 아래에서만, 다시 읽어 같은 죽은 보유자(pid·start·nonce)일 때만 지운다.
//    (코드 L2 재현: A·B 가 같은 죽은 잠금을 보고 B 가 먼저 회수·획득하면, A 가 B 의 새 잠금을 치워 둘 다 획득 — 회수 직렬화로 차단)
// 3) 해제는 내 잠금(nonce 일치)일 때만 지운다.
// 4) 읽을 수 없는 잠금(손상)은 '사용 중'으로 본다(상한 쪽 실패). 손상 잠금은 대표님이 확인 후 치운다.
// 5) 회수 도중 죽은 회수자의 <f>.recover 는 자동으로 지우지 않는다 — 막힘(recoverStuck)으로 보고하고 대표님 명령(clearStuckRecover, 순서는 그 함수 주석)으로만 치운다.
//    (코드 L2 r2 재현: 두 프로세스가 같은 죽은 회수 파일을 보고 하나가 지운 뒤 새 회수자가 만든 회수 파일을 다른 하나가 지워 회수가 둘로 갈라짐.
//     OS 잠금 없이 '죽은 회수 파일'을 안전하게 지울 방법이 없고, WSL 은 일시정지될 수 있어 경과 시간 기준도 안전하지 않다. 영구 막힘은 보이고 되돌릴 수 있지만 이중 획득은 되돌릴 수 없다.)
const fs = require('fs')
const crypto = require('crypto')

function pidAlive(pid) { try { process.kill(pid, 0); return true } catch (e) { return e.code === 'EPERM' } }
// 프로세스 시작 시각(/proc/<pid>/stat 22번째 칸): pid 재사용을 살아있는 보유자로 오인하지 않게. /proc 이 없으면(Windows) null.
function procStart(pid) { try { const s = fs.readFileSync(`/proc/${pid}/stat`, 'utf8'); return s.slice(s.lastIndexOf(')') + 2).split(' ')[19] || null } catch (e) { return null } }
function defaultAlive(pid, start) { return pidAlive(pid) && (start == null || procStart(pid) === String(start)) }

function readHolder(f) {
  let raw; try { raw = fs.readFileSync(f, 'utf8') } catch (e) { return e.code === 'ENOENT' ? null : { bad: true } }
  try { const j = JSON.parse(raw); if (j && Number.isSafeInteger(j.pid) && j.pid > 0) return j } catch (e) { /* 예전 형식 */ }
  const pid = parseInt(raw, 10); return Number.isSafeInteger(pid) && pid > 0 && String(pid) === raw.trim() ? { pid, start: null, nonce: null } : { bad: true }
}
function linkExclusive(f, obj) {
  const tmp = `${f}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`
  const fd = fs.openSync(tmp, 'wx', 0o600)
  try { const b = Buffer.from(JSON.stringify(obj), 'utf8'); let off = 0; while (off < b.length) { const k = fs.writeSync(fd, b, off, b.length - off); if (!(k > 0)) throw new Error('short-write'); off += k } fs.fsyncSync(fd) } finally { fs.closeSync(fd) }
  try { fs.linkSync(tmp, f) } finally { try { fs.unlinkSync(tmp) } catch (e) { /* 이미 없음 */ } }
}
const same = (a, b) => a && b && !a.bad && !b.bad && a.pid === b.pid && String(a.start) === String(b.start) && a.nonce === b.nonce

// 반환: release 함수 | null(사용 중). opts.alive(pid, start) 주입 가능(시험).
function acquire(f, opts) {
  const alive = (opts && opts.alive) || defaultAlive
  const me = { pid: process.pid, start: procStart(process.pid), nonce: crypto.randomBytes(8).toString('hex') }
  const release = () => { const cur = readHolder(f); if (same(cur, me)) try { fs.unlinkSync(f) } catch (e) { /* 이미 없음 */ } }
  try { linkExclusive(f, me); return release } catch (e) { if (e.code !== 'EEXIST') throw e }
  const cur = readHolder(f)
  if (!cur || cur.bad || alive(cur.pid, cur.start)) return null // 없어짐(경합)·손상·살아있음 = 이번엔 포기
  const rf = f + '.recover'
  try { linkExclusive(rf, me) } catch (e) {
    if (e.code !== 'EEXIST') throw e
    return null // 회수 중인 다른 프로세스, 또는 회수 도중 죽은 회수자의 흔적 — 어느 쪽이든 자동으로 지우지 않는다(아래 5)
  }
  try {
    const again = readHolder(f)
    if (!same(again, cur)) return null // 그 사이 다른 회수자가 새로 잡음
    fs.unlinkSync(f); linkExclusive(f, me); return release
  } catch (e) { return null } finally { const rc = readHolder(rf); if (same(rc, me)) try { fs.unlinkSync(rf) } catch (e) { /* 이미 없음 */ } }
}

// 보고용: 회수 파일이 죽은 회수자의 것인가(막힘). 판정 불가·없음 = false.
function recoverStuck(f, alive) { const rc = readHolder(f + '.recover'); return !!(rc && !rc.bad && !((alive || defaultAlive)(rc.pid, rc.start))) }
// 대표님 명령 전용 막힘 해제. 반환 { ok, reason? }.
// 순서가 핵심(코드 L2 r3: 해제 명령 둘이 겹치면 한쪽이 새 회수자의 파일을 지워 이중 획득이 재발):
//   ① 해제 명령끼리 직렬화(<f>.clear 배타 생성 — 자동 회수 없음, 남으면 사람이 치움)
//   ② 회수 파일이 확인한 그 내용이고 보유자가 죽었는지 다시 확인
//   ③ 죽은 회수 파일이 남아 있는 동안(=모든 회수 시도가 막힌 동안) 죽은 본 잠금부터 치운다 — 이때 본 잠금을 지우는 주체는 해제 명령뿐
//   ④ 그다음 회수 파일을 지운다. 이후 본 잠금은 없거나 살아있는 보유자 것이라 같은 죽은 보유자를 회수하러 들어갈 프로세스가 없다.
function clearStuckRecover(f, expectNonce, alive) {
  alive = alive || defaultAlive
  const cf = f + '.clear'; const rf = f + '.recover'
  try { linkExclusive(cf, { pid: process.pid, start: procStart(process.pid), nonce: crypto.randomBytes(8).toString('hex') }) } catch (e) { return { ok: false, reason: e.code === 'EEXIST' ? 'clear-busy' : 'clear-io' } }
  try {
    const rc = readHolder(rf)
    if (!rc || rc.bad || rc.nonce !== expectNonce || alive(rc.pid, rc.start)) return { ok: false, reason: 'recover-not-as-confirmed' }
    const cur = readHolder(f)
    if (cur && cur.bad) return { ok: false, reason: 'main-lock-unreadable' } // 사람이 본 잠금 내용부터 확인
    if (cur && !alive(cur.pid, cur.start)) fs.unlinkSync(f)
    fs.unlinkSync(rf); return { ok: true }
  } catch (e) { return { ok: false, reason: 'clear-io' } } finally { try { fs.unlinkSync(cf) } catch (e) { /* 이미 없음 */ } }
}

module.exports = { recoverStuck, clearStuckRecover, acquire, pidAlive, procStart, defaultAlive, readHolder, linkExclusive }
