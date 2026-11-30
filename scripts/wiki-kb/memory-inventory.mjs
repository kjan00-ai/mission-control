#!/usr/bin/env node
// 메모리 전수 목록(읽기 전용) — wiki-kb 2단계 Task 2.
// 출력: JSON 배열 [{env, project, dir, file, name, type, description, bytes, sha256, eol, bom, utf8, body}]
//   sha256 = 원본 바이트 해시(승인 원문 → concept → 적용 대상의 동일 버전 보장, L2 Codex 1차 반영 1).
// usage: node memory-inventory.mjs [--out <file.json>]
import fs from 'node:fs'
import path from 'node:path'
import { sha256 } from './journal.mjs'

export const MEMORY_DIRS = [
  { env: 'windows', project: 'best-consulting-hp', dir: '/mnt/c/Users/kjan0/.claude/projects/D--Projects-Ai-Insight-best-consulting-hp/memory' },
  { env: 'windows', project: 'StarFollow', dir: '/mnt/c/Users/kjan0/.claude/projects/D--Projects-Ai-Insight-StarFollow/memory' },
  { env: 'windows', project: 'ModuCare', dir: '/mnt/c/Users/kjan0/.claude/projects/D--Projects-Ai-Insight-ModuCare/memory' },
  { env: 'wsl', project: 'mission-control', dir: '/home/bestconsulting/.claude/projects/-home-bestconsulting-mission-control/memory' },
]

export function parseMemory(buf) {
  const bom = buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf
  const text = buf.toString('utf8')
  let utf8 = true // 엄격 디코딩으로 판정 — 본문에 U+FFFD 예시를 적은 정상 파일을 오탐하지 않게
  try { new TextDecoder('utf-8', { fatal: true }).decode(buf) } catch { utf8 = false }
  const eol = text.includes('\r\n') ? 'crlf' : 'lf'
  const norm = text.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n')
  const m = norm.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/)
  const fm = m ? m[1] : ''
  const get = (k) => { const r = fm.match(new RegExp(`^\\s*${k}:\\s*(.*)$`, 'm')); return r ? r[1].trim().replace(/^"(.*)"$/, (_, v) => v.replace(/\\"/g, '"')) : null } // YAML 큰따옴표 값의 \" 이스케이프를 푼다
  return { bom, utf8, eol, hasFrontmatter: !!m, name: get('name'), type: get('type'), description: get('description'), body: m ? m[2] : norm }
}

export function inventory() {
  const out = []
  for (const d of MEMORY_DIRS) {
    for (const f of fs.readdirSync(d.dir).sort()) {
      if (!f.endsWith('.md') || f === 'MEMORY.md') continue
      const p = path.join(d.dir, f)
      const buf = fs.readFileSync(p)
      out.push({ env: d.env, project: d.project, dir: d.dir, file: f, bytes: buf.length, sha256: sha256(buf), ...parseMemory(buf) })
    }
  }
  return out
}

if (process.argv[1] && path.resolve(process.argv[1]) === new URL(import.meta.url).pathname) {
  const i = process.argv.indexOf('--out')
  const inv = inventory()
  const json = JSON.stringify(inv, null, 1)
  if (i >= 0) { fs.mkdirSync(path.dirname(process.argv[i + 1]), { recursive: true }); fs.writeFileSync(process.argv[i + 1], json) } else process.stdout.write(json)
  const by = {}
  for (const x of inv) by[x.project] = (by[x.project] || 0) + 1
  console.error(JSON.stringify({ total: inv.length, by, nonUtf8: inv.filter(x => !x.utf8).map(x => x.project + '/' + x.file), noFrontmatter: inv.filter(x => !x.hasFrontmatter).map(x => x.project + '/' + x.file), crlf: inv.filter(x => x.eol === 'crlf').length, bom: inv.filter(x => x.bom).length }))
}
