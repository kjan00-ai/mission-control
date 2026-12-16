'use strict'
// MAIA-A4 후보 사슬·반환 파서(candidates.cjs, 사양 §3.2·U25·U17) 표적 변이. 실행: node scripts/maia-handoff/mutation/mutate-candidates.cjs scripts/maia-handoff
// 방식: 사본 → 한 곳 치환 → candidates.test.cjs → 실패면 검출. 대조군 실패면 중단.
// 기대값(2026-12-17): 검출 32/34, 생존 2 = 등가 — "재발행: 유효 목록 무시"(목록 유효 2h = 재발행 간격 2h 라 간격 검사가 같은 답), "남은 줄바꿈 검사 제거"(JS 정규식 $ 는 m 플래그 없이 입력 끝만 맞아 같은 답. 플래그 변경 대비로 유지).
const fs = require('fs'), path = require('path'), os = require('os'), { spawnSync } = require('child_process')
const SRC = path.resolve(process.argv[2]); const F = 'candidates.cjs'
const M = [
  ['위임 범위 필터 제거', 'if (!d.kinds.includes(s.kind)) continue', ''],
  ['점유 필터 제거', 'if (o.occupied && o.occupied(s.kind, s.subject_id)) continue', ''],
  ['5개 상한 제거', 'pool.slice(0, LIMITS.MAX_CAND)', 'pool'],
  ['빈 목록 허용', "if (pool.length === 0) return { reason: 'no-candidates' }", ''],
  ['유효 2→3시간', 'LIST_TTL_MS: 2 * 3600e3', 'LIST_TTL_MS: 3 * 3600e3'],
  ['HEAD 형식 검사 제거', "if (!HEX40.test(o.head || '')) return { reason: 'head' }", ''],
  ['HEAD 를 해시에서 뺌', "['schema', 'signal_id', 'project', 'delegation_id', 'head', 'created_at'", "['schema', 'signal_id', 'project', 'delegation_id', 'created_at'"],
  ['보관 해시 대조 제거', 'if (listSha(list) !== ls) return { ok: false, reason: \'sha\' }', ''],
  ['보관본 변조 검사 제거', "raw !== canonList(j) || listSha(j) !== ls || ", ''],
  ['게시 비밀 검사 제거', "const hits = PG.scanSecrets(text); if (hits.length) return { reason: 'secret:' + hits.join(',') }", ''],
  ['작성자 검사 제거', "if (!u || u.login !== cfg.author || u.type !== 'User') { ign('author'); continue }", ''],
  ['봇 작성자 허용', " || u.type !== 'User')", ')'],
  ['편집 댓글 허용', "if (c.updated_at !== undefined && c.updated_at !== null && c.updated_at !== c.created_at) { ign('edited'); continue }", ''],
  ['한 줄 끝 정확 일치 완화', "const NEXT_RE = /^MAIA-NEXT v1 ([A-Za-z0-9][A-Za-z0-9._-]{0,95}) ([0-9a-f]{64}) (C[1-5]) ([0-9a-f]{64})$/", "const NEXT_RE = /^MAIA-NEXT v1 ([A-Za-z0-9][A-Za-z0-9._-]{0,95}) ([0-9a-f]{64}) (C[1-9]) ([0-9a-f]{64})/"],
  ['정렬: 시각 무시', '(a.at - b.at) || ', ''],
  ['정렬: 동률 ID 순 뒤집기', "(a.comment_id < b.comment_id ? -1 : a.comment_id > b.comment_id ? 1 : 0)", "(a.comment_id < b.comment_id ? 1 : a.comment_id > b.comment_id ? -1 : 0)"],
  ['원본 목록 확인 제거', "const list = o.store.get(r.signal_id, r.list_sha); if (!list) return { reason: 'list-unknown' }", "const list = o.store.lists(r.signal_id)[0]; if (!list) return { reason: 'list-unknown' }"],
  ['위임서 결합 제거', "if (list.delegation_id !== o.dv.d.delegation_id || list.project !== o.dv.d.project) return { reason: 'list-delegation' }", ''],
  ['만료 검사 제거', "if (!(r.at <= Date.parse(list.expires_at))) return { reason: 'list-expired' }", ''],
  ['만료를 수집 시각 기준으로', '(r.at <= Date.parse(list.expires_at))', '(o.now <= Date.parse(list.expires_at))'],
  ['목록 이전 반환 허용', "if (!(r.at >= Date.parse(list.created_at))) return { reason: 'return-before-list' }", ''],
  ['HEAD 변경 허용', "if (o.head !== list.head) return { reason: 'head-changed' }", ''],
  ['후보 소속 검사 제거', "const cand = list.cands.find((c) => c.candidate_id === r.candidate_id); if (!cand) return { reason: 'candidate-unknown' }", "const cand = list.cands[0]"],
  ['종류 범위 재확인 제거', "if (!o.dv.d.kinds.includes(cand.kind)) return { reason: 'kind-out-of-scope' }", ''],
  ['작업 ID 비결정(재수집 중복)', "sha(r.signal_id + '\\n' + r.list_sha + '\\n' + r.candidate_id + '\\n' + r.comment_id).slice(0, 6)", "crypto.randomBytes(3).toString('hex')"],
  ['작업 ID 에서 댓글 ID 제거', "r.candidate_id + '\\n' + r.comment_id)", "r.candidate_id)"],
  ['손상 보관본 예외 삼킴 제거', "      } catch (e) { return null }\n", "      } finally {}\n"],
  ['수용 시점 만료 검사 제거', "if (!(o.now <= Date.parse(list.expires_at))) return { reason: 'list-expired-at-accept' }", ''],
  ['남은 줄바꿈 검사 제거', "if (/[\\r\\n]/.test(line)) { ign('format'); continue }", ''],
  ['CRLF 허용 제거', "body.endsWith('\\r\\n') ? body.slice(0, -2) : ", ''],
  ['재발행: 소비 무시', "if (o.consumed) return { act: 'none', reason: 'consumed' }", ''],
  ['재발행: 72h 만료 제거', "if (o.now - o.signalAt >= LIMITS.SIGNAL_KEEP_MS) return { act: 'expire' }", ''],
  ['재발행: 간격 제한 제거', "if (o.now - Date.parse(last.created_at) < LIMITS.REISSUE_MIN_MS) return { act: 'none', reason: 'rate' }", ''],
  ['재발행: 유효 목록 무시', "if (o.now <= Date.parse(last.expires_at)) return { act: 'none', reason: 'current' }", ''],
]


function run(text, file) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cdm-')); const wd = path.join(root, 'maia-handoff')
  fs.cpSync(SRC, wd, { recursive: true, filter: (s) => !s.includes(path.sep + 'mutation') })
  if (text !== null) fs.writeFileSync(path.join(wd, file || F), text)
  const r = spawnSync(process.execPath, ['--test', 'candidates.test.cjs'], { cwd: wd, encoding: 'utf8', timeout: 120000 })
  fs.rmSync(root, { recursive: true, force: true }); return r
}
const ctl = run(null); if (ctl.error || ctl.status !== 0) { console.log('대조군 실패 — 중단'); process.exit(2) }
let killed = 0; const survived = []
for (const [name, a, b, file] of M) {
  const F2 = file || F; const orig = fs.readFileSync(path.join(SRC, F2), 'utf8')
  if (orig.split(a).length !== 2) { survived.push(name + '(적용불가)'); continue }
  const r = run(orig.replace(a, b), F2); if (r.error) survived.push(name + '(시간초과)'); else if (r.status !== 0) killed++; else survived.push(name)
}
console.log(`검출 ${killed}/${M.length}`); console.log('생존: ' + survived.join(' | '))
