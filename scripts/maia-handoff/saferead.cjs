'use strict'
// MAIA-A4 AI 영역 파일 안전 읽기 [MAIA-A4-SAFEREAD-1] — Windows 이전 설계 v0.3 §5-8, 코드 L2 r1(Codex IMPORTANT 4).
// 관리기가 AI 계정이 쓸 수 있는 파일(요청·청구·번들 등)을 읽을 때: 심링크·재분석 지점 거부(openNoFollow), 연 fd 로 정규 파일·크기 상한을
// 먼저 확인하고 그만큼만 읽는다(큰 파일로 메모리 고갈 금지). 실패는 사유 코드만 — 내용·경로를 싣지 않는다.
const fs = require('fs')

const defaultOpen = (file) => fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0))
// 반환 { raw: string, buf: Buffer(원본 바이트) } | { missing: true } | { err: 'unsafe'|'not-file'|'too-large'|'short'|'io' }
function readBounded(file, max, openNoFollow) {
  let fd
  try { fd = (openNoFollow || defaultOpen)(file) } catch (e) { return e.code === 'ENOENT' ? { missing: true } : { err: 'unsafe' } }
  try {
    const st = fs.fstatSync(fd)
    if (!st.isFile()) return { err: 'not-file' }
    if (st.size > max) return { err: 'too-large' }
    const b = Buffer.alloc(st.size); let off = 0
    while (off < st.size) { const n = fs.readSync(fd, b, off, st.size - off, off); if (n <= 0) return { err: 'short' }; off += n }
    return { raw: b.toString('utf8'), buf: b }
  } catch (e) { return { err: 'io' } } finally { try { fs.closeSync(fd) } catch (e) { /* 닫힘 */ } }
}

module.exports = { readBounded }
