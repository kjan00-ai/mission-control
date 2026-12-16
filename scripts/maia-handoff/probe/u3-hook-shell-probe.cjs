#!/usr/bin/env node
'use strict'
// U3 실측용 무해 훅 [MAIA-A4-U3-PROBE] — 사양 §4 U3: Windows 에서 Claude Code 훅이 어떤 셸·인자로 실행되고 종료 코드가 무엇을 뜻하는지 1회 확인.
// 하는 일: 실행 환경(플랫폼·셸 변수·argv·부모 pid·작업 폴더)과 훅 입력의 "키 이름·도구 이름"만 기록 파일 1개에 남긴다. 값(파일 내용·명령·경로)은 기록하지 않는다.
// 판정: 기본 허용(종료 0). 입력에 표지 문자열 MAIA_U3_BLOCK_PROBE 가 있을 때만 종료 2 + 이유 한 줄(stderr) → '종료 2 = 차단'인지 확인.
// 등록·해제는 대표님이 프로젝트 설정에서 한다(이 파일은 설정을 바꾸지 않는다).
const fs = require('fs')
const os = require('os')
const path = require('path')
const crypto = require('crypto')

const MARK = 'MAIA_U3_BLOCK_PROBE'
const outDir = () => path.join(os.homedir(), '.maia', 'u3-probe')

function summarize(raw, env, argv, ppid, cwd, platform) {
  let j = null; try { j = JSON.parse(raw) } catch (e) { /* 입력이 JSON 이 아닐 수 있다 — 그것도 기록 대상 */ }
  return {
    schema: 'maia.u3-probe.v1', at: new Date().toISOString(), platform, cwd,
    argv: argv.map((a, i) => (i < 2 ? path.basename(a) : '<arg>')), argc: argv.length, ppid,
    shell: { SHELL: env.SHELL || null, ComSpec: env.ComSpec || env.COMSPEC || null, MSYSTEM: env.MSYSTEM || null, PSModulePath: env.PSModulePath ? 'set' : null, WSL_DISTRO_NAME: env.WSL_DISTRO_NAME || null, CLAUDE_PROJECT_DIR: env.CLAUDE_PROJECT_DIR ? 'set' : null },
    input: { bytes: Buffer.byteLength(raw, 'utf8'), json: !!j, keys: j && typeof j === 'object' ? Object.keys(j).sort() : null, hook_event_name: j && j.hook_event_name || null, tool_name: j && j.tool_name || null, tool_input_keys: j && j.tool_input && typeof j.tool_input === 'object' ? Object.keys(j.tool_input).sort() : null },
    block_marker: raw.includes(MARK),
  }
}
function decide(rec) { return rec.block_marker ? { code: 2, stderr: 'MAIA U3 probe: 표지가 있어 차단(종료 2 의미 실측)' } : { code: 0, stderr: '' } }

function main() {
  let raw = ''; try { raw = fs.readFileSync(0, 'utf8') } catch (e) { raw = '' }
  const rec = summarize(raw, process.env, process.argv, process.ppid, process.cwd(), process.platform)
  try {
    fs.mkdirSync(outDir(), { recursive: true })
    fs.writeFileSync(path.join(outDir(), `${rec.at.replace(/[:.]/g, '-')}-${crypto.randomBytes(3).toString('hex')}.json`), JSON.stringify(rec, null, 1), { flag: 'wx' })
  } catch (e) { /* 기록 실패는 판정에 영향 없음 */ }
  const d = decide(rec); if (d.stderr) process.stderr.write(d.stderr + '\n'); process.exit(d.code)
}

module.exports = { MARK, summarize, decide }
if (require.main === module) main()
