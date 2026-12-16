#!/usr/bin/env node
'use strict'
// MAIA-A4 게이트 규칙 적용(대표님 전용) — 사양 v0.7 §2.5A-0 완화①. a4-gate-rules.json 의 highRiskPaths(T3) 4건을 정책에 더한다.
// 게이트 정책은 에이전트가 고칠 수 없다(A2 자기보호). 대표님이 직접 `!` 로 실행:
//   ! node <이 파일> --check     # 바뀔 내용만 출력(쓰기 없음)
//   ! node <이 파일> --apply     # 백업(.bak-a4-<시각>) → 추가(같은 id 가 있으면 건너뜀, 멱등) → 다시 읽어 검증
// 적용 뒤: node ~/.ai-bootstrap/maia-deploy.js (Windows 동기) → node ~/.ai-bootstrap/gate-ssot-ledger.js --seal --reason "A4 채널·교환·전사 쓰기 차단"
// 되돌리기: 백업 파일을 정책 파일로 복사한 뒤 같은 배포·봉인.
const fs = require('fs')
const os = require('os')
const path = require('path')

const POLICY = path.join(os.homedir(), '.ai-bootstrap', 'decision-policy.json')
const RULES = require('./a4-gate-rules.json')
const mode = process.argv[2]
if (mode !== '--check' && mode !== '--apply') { console.error('사용: --check | --apply'); process.exit(2) }

const raw = fs.readFileSync(POLICY, 'utf8'); const pol = JSON.parse(raw)
if (!Array.isArray(pol.highRiskPaths)) { console.error('정책 형식 이상: highRiskPaths 없음 — 중단'); process.exit(2) }
const have = new Set(pol.highRiskPaths.map((h) => h.id))
const add = RULES.filter((r) => !have.has(r.id))
console.log(`추가 ${add.length}건 / 이미 있음 ${RULES.length - add.length}건`)
for (const r of add) console.log(`  + ${r.id}  ${r.class}  ${r.glob}`)
if (mode === '--check' || add.length === 0) process.exit(0)

const bak = POLICY + '.bak-a4-' + new Date().toISOString().replace(/[:.]/g, '-')
fs.copyFileSync(POLICY, bak, fs.constants.COPYFILE_EXCL)
pol.highRiskPaths = [...pol.highRiskPaths, ...add]
const out = JSON.stringify(pol, null, 2) + (raw.endsWith('\n') ? '\n' : '') // 현행 파일 = 2칸 들여쓰기(재직렬화 무손실 확인 2026-12-17)
const tmp = POLICY + '.tmp-' + process.pid
fs.writeFileSync(tmp, out, { flag: 'wx' }); fs.renameSync(tmp, POLICY)
const back = JSON.parse(fs.readFileSync(POLICY, 'utf8'))
const ok = RULES.every((r) => back.highRiskPaths.some((h) => h.id === r.id && h.glob === r.glob && h.class === r.class))
console.log(ok ? `적용 완료(백업 ${bak})` : '검증 실패 — 백업으로 되돌리세요: ' + bak)
process.exit(ok ? 0 : 1)
