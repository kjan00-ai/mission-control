'use strict'
// MAIA-A4 doc-one 연쇄 결합(doccommit·committer·nextcycle 영수증 검증·doc-one 선행 결합) 표적 변이. 실행: node scripts/maia-handoff/mutation/mutate-chain.cjs scripts/maia-handoff
// 기대값(2026-12-18): 검출 35/35(등가 변이: 'srcmode 000000' 중복 검사는 코드에서 제거, 선행 결합의 dv 선검사는 RC.verify 가 같은 거부를 해 제외).
// 방식: 사본 → 한 곳 치환 → chain.test.cjs → 실패면 검출. 대조군(무변이 사본)이 실패하면 중단.
const fs = require('fs'), path = require('path'), os = require('os'), { spawnSync } = require('child_process')
const SRC = path.resolve(process.argv[2])
const M = [
  ['doccommit.cjs', '부모 개수 검사 제거', "if (parts.length !== 2) return { reason: 'parents-not-one' }", ""],
  ['doccommit.cjs', '부모 대조 제거', "if (want.parent && parent !== want.parent) return { reason: 'parent-mismatch' }", ""],
  ['doccommit.cjs', '변경 개수 검사 제거', "if (z.length !== 2) return { reason: 'change-not-one' }", ""],
  ['doccommit.cjs', '추가만 검사 제거', "if (!m || m[5] !== 'A' ||", "if (!m ||"],
  ['doccommit.cjs', '경로 대조 제거', " || z[1] !== want.output_rel)", ")"],
  ['doccommit.cjs', '내용 대조 제거', "if (want.file_sha && bsha !== want.file_sha) return { reason: 'content-mismatch' }", ""],
  ['doccommit.cjs', '기준에 있는 경로 허용', "if (git(repo, ['cat-file', '-e', f.baseline_head + ':' + f.output_rel]).status === 0) return { reason: 'output-in-baseline' }", ""],
  ['doccommit.cjs', '커밋 시각 비결정', "const date = '@' + Math.floor(t / 1000) + ' +0000'", "const date = '@' + Math.floor(Date.now() / 1000 + Math.random() * 1e6) + ' +0000'"],
  ['committer.cjs', '작업 폴더 상태 검사 제거', "if (p.status.join('\\0') !== '?? ' + rel) return { hold: 'worktree-unexpected' }", ""],
  ['committer.cjs', '파일 해시 검사 제거', "if (!buf || sha256(buf) !== r.file_sha) return { hold: 'output-differs' }", ""],
  ['committer.cjs', '참조 CAS 제거', "mk.commit, r.baseline_head]).status !== 0) return { hold: 'ref-race' }", "mk.commit]).status !== 0) return { hold: 'ref-race' }"],
  ['committer.cjs', '인덱스 맞춤 제거', "function syncIndex(repo) { return DC.git(repo, ['read-tree', 'HEAD']).status === 0 }", "function syncIndex(repo) { return true }"],
  ['committer.cjs', '재발견 정규 커밋 대조 제거', "if (mk.reason || mk.commit !== p.head) return { hold: 'head-not-canonical' }", ""],
  ['committer.cjs', '재발견 구조 검사 제거', "{ parent: r.baseline_head, output_rel: rel, file_sha: r.file_sha }); if (!v.ok) return { hold: 'head-unexpected' }", "{ output_rel: rel }); if (false) return { hold: 'head-unexpected' }"],
  ['committer.cjs', 'HEAD 부착 검사 제거', "if (!p.attached || p.head !== p.tip) return { hold: 'head-not-branch' }", ""],
  ['committer.cjs', '영수증 검증 제거', "const v = RC.verify(raw, dv, { project: o.project }); if (!v.ok)", "const v = { ok: true, r: JSON.parse(raw) }; if (!v.ok)"],
  ['committer.cjs', '청구 존재 시 재커밋', "if (claimed(hid)) { results.push({ task_id: r.task_id, status: 'claimed' }); continue }", ""],
  ['committer.cjs', '잠금 무시', "if (!release) return { busy: true, results: [] }", "if (!release) return o.never"],
  ['nextcycle.cjs', '영수증 해시 대조 제거', "if (!f || c.body_sha256 !== RC.contentSha(f))", "if (!f)"],
  ['nextcycle.cjs', '완료 시각 대조 제거', "if (c.completed_at !== t.receipt.completed_at) { skip(c, 'completed-at-mismatch'); continue }", ""],
  ['nextcycle.cjs', '커밋 검증 제거', "if (!vc.ok) { skip(c, 'commit:' + vc.reason); continue }", ""],
  ['doc-one.cjs', '선행 턴 끝 검사 제거', "if (!TURN_END(es[k]) || es[k].isSidechain) return { stop: 'predecessor-end-not-turn-end' }", ""],
  ['doc-one.cjs', '선행 완료 시각 대조 제거', ".replace('.000Z', 'Z') !== a.predecessor_completed_at) return { stop: 'predecessor-binding-mismatch' }", ".replace('.000Z', 'Z') === 'x') return { stop: 'predecessor-binding-mismatch' }"],
  ['doc-one.cjs', 'r1 선행 영수증 부모 대조 제거', "{ parent: rv.r.baseline_head, output_rel: rel, file_sha: rv.r.file_sha })", "{ output_rel: rel, file_sha: rv.r.file_sha })"],
  ['doc-one.cjs', 'r1 선행 영수증 없어도 통과', "if (!rv) return { stop: 'predecessor-receipt-missing' }", "if (!rv) rv = { ok: true, r: { baseline_head: undefined, file_sha: sha(writes[0].input.content) } }"],
  ['doccommit.cjs', 'r1 GIT_* 상속', "for (const [k, v] of Object.entries(process.env)) if (!/^GIT_/i.test(k)) env[k] = v", "Object.assign(env, process.env)"],
  ['doccommit.cjs', 'r1 인코딩 고정 제거', "'-c', 'i18n.commitEncoding=UTF-8', ", ""],
  ['progress.cjs', 'r1 최상위 대조 제거', "if (topReal !== real) return { err: 'repo-not-toplevel' }", ""],
  ['committer.cjs', 'r1 재발견 상태 엄격 대조 제거', "if (p.status.join('\\0') !== ['?? ' + rel, 'D  ' + rel].sort().join('\\0')) return { hold: 'worktree-unexpected' }", ""],
  ['committer.cjs', 'r1 인덱스 실패에도 청구', "if (!syncIndex(repo)) return { hold: 'index-sync' }", "syncIndex(repo)"],
  ['committer.cjs', 'r1 위임서 저장소 대조 제거', "if (dv.d.repo !== repo) return { results: [{ status: 'repo-not-delegated' }] }", ""],
  ['doc-one.cjs', '선행 커밋 내용 대조 제거', ", file_sha: rv.r.file_sha })", " })"],
  ['doc-one.cjs', '선행 Write ↔ 영수증 대조 제거', "if (rv.r.file_sha !== sha(writes[0].input.content)) return { stop: 'predecessor-write-mismatch' }", ""],
  ['doc-one.cjs', '선행 커밋 검증 제거', "if (!v.ok) return { stop: 'predecessor-commit:' + v.reason }", ""],
  ['doc-one.cjs', 'doc-one 선행을 옛 규칙으로', "if (ID_RE.test(a.predecessor_task_id || ''))", "if (false)"],
]
const run = (dir) => spawnSync(process.execPath, ['--test', 'chain.test.cjs'], { cwd: dir, timeout: 300000 })
const copy = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'mutch-')); const w = path.join(d, 'maia-handoff'); fs.cpSync(SRC, w, { recursive: true, filter: (x) => !x.includes(path.sep + 'mutation') })
  const sib = path.join(SRC, '..', 'mc-channel-proof'); if (fs.existsSync(sib)) fs.cpSync(sib, path.join(d, 'mc-channel-proof'), { recursive: true })
  return w }
const ctl = run(copy()); if (ctl.status !== 0) { console.error('대조군 실패 — 중단'); process.exit(2) }
let k = 0
for (const [F, name, a, b] of M) {
  const w = copy(); const p = path.join(w, F); const s = fs.readFileSync(p, 'utf8')
  if (s.split(a).length !== 2) { console.log('NOAPPLY', name); continue }
  fs.writeFileSync(p, s.replace(a, b)); const r = run(w); const kill = r.status !== 0 && !r.error; k += kill; console.log(kill ? 'KILLED' : 'SURVIVED', name)
}
console.log(`${k}/${M.length}`)
