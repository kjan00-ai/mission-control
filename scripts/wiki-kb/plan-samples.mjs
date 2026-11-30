#!/usr/bin/env node
// 드라이런 plan.json → 사람용 요약(규칙별 무작위 표본 n건, 앞뒤 문맥 포함). 읽기 전용.
// usage: node plan-samples.mjs <plan.json> [n=5] [seed=1] > samples.md
import fs from 'node:fs'
const [planPath, nArg = '5', seedArg = '1'] = process.argv.slice(2)
const pl = JSON.parse(fs.readFileSync(planPath, 'utf8'))
const VAULT = process.env.WIKI_KB_VAULT || '/mnt/d/BestConsulting_OS'
let seed = Number(seedArg)
const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648
const byRule = {}
for (const f of pl.files) for (const c of (f.changes || [])) (byRule[c.rule] = byRule[c.rule] || []).push({ id: f.id, c })
const out = [`# 드라이런 표본 (plan ${pl.at}, 규칙 ${pl.rules.join(',')})`, '']
for (const r of Object.keys(byRule).sort()) {
  const all = byRule[r]
  out.push(`## ${r} — ${all.length}건`, '')
  const picks = new Set()
  while (picks.size < Math.min(Number(nArg), all.length)) picks.add(Math.floor(rnd() * all.length))
  for (const i of picks) {
    const { id, c } = all[i]
    const t = fs.readFileSync(`${VAULT}/${id}`, 'utf8')
    const ctx = (s, e) => t.slice(Math.max(0, s - 40), s).replace(/\n/g, '⏎')
    out.push(`- \`${id}\``, `  - 앞: …${ctx(c.start)}`, `  - 전: ${c.old}`, `  - 후: ${c.new}`)
  }
  out.push('')
}
if (pl.creates?.length) {
  out.push(`## 새 페이지 — ${pl.creates.length}개 (표본 2)`, '')
  for (const c of pl.creates.slice(0, 2)) out.push('```markdown', c.content.split('\n').slice(0, 16).join('\n'), '```', '')
}
const rep = {}
for (const r of pl.reports) (rep[`${r.rule}:${r.kind}`] = rep[`${r.rule}:${r.kind}`] || []).push(r)
out.push('## 보고(수정 안 함)', '')
for (const k of Object.keys(rep).sort()) out.push(`- **${k}** ${rep[k].length}건 — 예: ${rep[k].slice(0, 3).map(x => `\`${x.raw || ''}\` @ ${x.doc.split('/').pop()}`).join(' · ')}`)
console.log(out.join('\n'))
