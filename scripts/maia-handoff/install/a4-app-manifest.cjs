'use strict'
// MAIA-A4 관리기 배포 목록 [MAIA-A4-APP-MANIFEST-1] — Windows 이전 설계 v0.3 §2·§5-9.
// 관리기가 적재하는 파일(manager-main.cjs 의 require 범위)과 SHA-256 을 JSON 으로 낸다. 대표님 관리자 스크립트(a4-win-setup.ps1 deploy)가
// 이 목록대로 복사하고 해시를 다시 대조한다. 목록에 없는 파일은 배포하지 않는다.
// 사용: node a4-app-manifest.cjs > manifest.json   (원천 = 이 파일이 있는 저장소)
const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const MM = require('../manager-main.cjs')

function manifest() {
  // 적재 범위는 깨끗한 자식 프로세스에서 계산(이 프로세스·시험이 적재한 모듈이 섞이지 않게)
  const r = require('child_process').spawnSync(process.execPath, ['-e', 'process.stdout.write(JSON.stringify(require(' + JSON.stringify(require.resolve('../manager-main.cjs')) + ').closure()))'], { encoding: 'utf8' })
  if (r.status !== 0) throw new Error('closure-failed')
  const files = JSON.parse(r.stdout).filter((rel) => !rel.startsWith('scripts/maia-handoff/install/')).map((rel) => ({ path: rel, sha256: crypto.createHash('sha256').update(fs.readFileSync(path.join(MM.APP, ...rel.split('/')))).digest('hex') }))
  if (!files.some((f) => f.path === 'scripts/maia-handoff/manager-main.cjs')) throw new Error('manifest-missing-entry')
  return { schema: 'maia.a4-app-manifest.v1', entry: 'scripts/maia-handoff/manager-main.cjs', files }
}
module.exports = { manifest }
if (require.main === module) process.stdout.write(JSON.stringify(manifest(), null, 1) + '\n')
