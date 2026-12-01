// 5단계 — frontmatter refs 추가(변경 유형 ②·③) 순수 함수.
// ② 기존 frontmatter 에 refs 항목 추가(refs 가 없으면 refs 블록 추가) ③ frontmatter 없는 문서에 refs(+standalone) 만 담은 frontmatter 를 붙인다.
// 본문·다른 frontmatter 줄은 바이트 동일해야 한다(verifyRefsAdd).

const FM_RE = /^(﻿?)---(\r?\n)([\s\S]*?)\r?\n---(\r?\n|$)/

export function addRefs(text, links, { standalone = false } = {}) {
  if (!links.length && !standalone) return text
  const m = text.match(FM_RE)
  const q = quoteRef
  if (!m) {
    const nl = text.includes('\r\n') ? '\r\n' : '\n'
    const head = ['---', 'refs:', ...links.map(l => `  - ${q(l)}`), ...(standalone ? ['standalone: true'] : []), '---'].join(nl) + nl
    const bom = text.startsWith('﻿') ? '﻿' : ''
    return bom + head + text.slice(bom.length)
  }
  const [whole, bom, nl1, fm] = m
  const nl = nl1
  const lines = fm.split(/\r?\n/)
  const i = lines.findIndex(l => /^refs\s*:/.test(l))
  let out
  if (i < 0) {
    out = [...lines, 'refs:', ...links.map(l => `  - ${q(l)}`)]
  } else {
    const inline = lines[i].match(/^refs\s*:\s*\[(.*)\]\s*$/)
    if (inline) {
      const inner = inline[1].trim()
      const add = links.map(q).join(', ')
      lines[i] = `refs: [${inner ? inner + ', ' : ''}${add}]`
      out = lines
    } else if (/^refs\s*:\s*$/.test(lines[i])) {
      let j = i + 1
      while (j < lines.length && (/^\s+/.test(lines[j]) || /^-\s/.test(lines[j]))) j++
      const indent = (lines[i + 1] && lines[i + 1].match(/^(\s*)-/)) ? lines[i + 1].match(/^(\s*)-/)[1] : '  '
      out = [...lines.slice(0, j), ...links.map(l => `${indent}- ${q(l)}`), ...lines.slice(j)]
    } else {
      throw new Error('refs 형식 미지원: ' + lines[i])
    }
  }
  if (standalone && !out.some(l => /^standalone\s*:/.test(l))) out.push('standalone: true')
  return text.replace(whole, `${bom}---${nl}${out.join(nl)}${nl}---${m[4]}`)
}

// 검증: refs·standalone 관련 줄을 걷어낸 frontmatter + 본문이 원본과 같고, 추가된 링크가 refs 안에 있다.
export function verifyRefsAdd(orig, upd, links) {
  const strip = t => {
    const m = t.match(FM_RE)
    if (!m) return { fm: null, body: t.replace(/^﻿/, '') }
    const keep = []
    let inRefs = false
    for (const l of m[3].split(/\r?\n/)) {
      if (/^refs\s*:/.test(l)) { inRefs = !/\[.*\]\s*$/.test(l); continue }
      if (inRefs && (/^\s+/.test(l) || /^-\s/.test(l))) continue
      inRefs = false
      if (/^standalone\s*:/.test(l)) continue
      keep.push(l)
    }
    return { fm: keep.join('\n'), body: t.slice(m[0].length) }
  }
  const a = strip(orig), b = strip(upd)
  if (a.body !== b.body) return false
  if ((a.fm ?? '') !== (b.fm ?? '')) return false
  const m = upd.match(FM_RE)
  return !!m && links.every(l => m[3].includes(`[[${l.replace(/^\[\[|\]\]$/g, '')}`) || m[3].includes(l))
}

// ── 원인 연결(2026-12-01) — frontmatter 편집: refs 추가·제거 + 단일행 키 set/unset ──
// op = { add: [링크], remove: [대상 id], set: {키: 값}, unset: [키] }. 본문·다른 frontmatter 줄은 바이트 동일.
const linkTarget = l => String(l).replace(/^\s*"|"\s*$/g, '').replace(/^\[\[|\]\]$/g, '').split('|')[0].replace(/\.md$/i, '').trim().toLowerCase()
// 따옴표 벗기기: '…' 는 역슬래시가 글자 그대로('' → '), "…" 는 \" 만 되돌린다(기존 거동 유지)
const unq = s => { const sq = s.match(/^'(.*)'$/); return sq ? sq[1].replace(/''/g, "'") : s.replace(/^"|"$/g, '').replace(/\\"/g, '"') }
// 쓰기: 역슬래시가 든 값(Windows 경로)은 작은따옴표 — 큰따옴표면 "D:\Projects" 의 \P·\A 가 YAML escape 로 읽혀
// Obsidian 이 frontmatter 를 통째로 버린다(2026-12-01 실측 32건)
// 이미 올바른 escape 만 있는 값("D:\\Projects" 처럼 두 번 쓴 역슬래시)은 큰따옴표 그대로 둬서 읽고 쓰기가 왕복 동일하다.
const DQ_ESC_OK = new Set(['0', 'a', 'b', 't', '\t', 'n', 'v', 'f', 'r', 'e', ' ', '"', '/', '\\', 'N', '_', 'L', 'P', 'x', 'u', 'U'])
const dqSafe = l => { for (let k = 0; k < l.length; k++) if (l[k] === '\\') { if (!DQ_ESC_OK.has(l[k + 1])) return false; k++ } return true }
export const quoteRef = l => dqSafe(l) ? `"${l.replace(/"/g, '\\"')}"` : `'${l.replace(/'/g, "''")}'`
function parseRefs(lines) {
  const i = lines.findIndex(l => /^refs\s*:/.test(l))
  if (i < 0) return { i: -1, j: -1, items: [], style: 'none' }
  const inline = lines[i].match(/^refs\s*:\s*\[(.*)\]\s*$/)
  if (inline) {
    const items = (inline[1].match(/"(?:[^"\\]|\\.)*"|'(?:[^']|'')*'|[^,]+/g) || []).map(s => s.trim()).filter(Boolean).map(unq)
    return { i, j: i + 1, items, style: 'inline' }
  }
  if (!/^refs\s*:\s*$/.test(lines[i])) throw new Error('refs 형식 미지원: ' + lines[i])
  let j = i + 1; const items = []
  while (j < lines.length && (/^\s+-\s/.test(lines[j]) || /^-\s/.test(lines[j]))) { items.push(unq(lines[j].replace(/^\s*-\s*/, '').trim())); j++ }
  return { i, j, items, style: 'block', indent: (lines[i + 1] && (lines[i + 1].match(/^(\s*)-/) || [])[1]) || '  ' }
}
export function editFrontmatter(text, op = {}) {
  const m = text.match(FM_RE)
  if (!m) throw new Error('frontmatter 없음')
  const [whole, bom, nl] = m
  let lines = m[3].split(/\r?\n/)
  const q = quoteRef
  const rm = new Set((op.remove || []).map(linkTarget))
  const r = parseRefs(lines)
  let items = r.items.filter(x => !rm.has(linkTarget(x)))
  const have = new Set(items.map(linkTarget))
  for (const l of op.add || []) if (!have.has(linkTarget(l))) { items.push(l); have.add(linkTarget(l)) }
  const refsLines = r.style === 'inline' ? [`refs: [${items.map(q).join(', ')}]`] : ['refs:', ...items.map(x => `${r.indent || '  '}- ${q(x)}`)]
  if (r.i < 0) lines = [...lines, ...refsLines]
  else lines = [...lines.slice(0, r.i), ...refsLines, ...lines.slice(r.j)]
  for (const k of op.unset || []) lines = lines.filter(l => !new RegExp(`^${k}\\s*:`).test(l))
  for (const [k, v] of Object.entries(op.set || {})) {
    const s = `${k}: ${typeof v === 'string' ? q(v) : v}`
    const idx = lines.findIndex(l => new RegExp(`^${k}\\s*:`).test(l))
    if (idx >= 0) lines[idx] = s
    else { const ri = lines.findIndex(l => /^refs\s*:/.test(l)); lines.splice(ri < 0 ? lines.length : ri, 0, s) }
  }
  return text.replace(whole, `${bom}---${nl}${lines.join(nl)}${nl}---${m[4]}`)
}
export function refsOf(text) {
  const m = text.match(FM_RE); if (!m) return []
  try { return parseRefs(m[3].split(/\r?\n/)).items } catch (e) {
    const sc = m[3].split(/\r?\n/).find(l => /^refs\s*:/.test(l)) // 스칼라 refs(읽기 전용 경로에서만 관용)
    const v = sc ? sc.replace(/^refs\s*:\s*/, '').trim().replace(/^"|"$/g, '') : ''
    return v ? [v] : []
  }
}
export function verifyFmEdit(orig, upd, op = {}) {
  const mo = orig.match(FM_RE), mu = upd.match(FM_RE)
  if (!mo || !mu) return false
  if (orig.slice(mo[0].length) !== upd.slice(mu[0].length)) return false
  const keys = new Set([...(op.unset || []), ...Object.keys(op.set || {})])
  const rest = fm => { const ls = fm.split(/\r?\n/); const r = parseRefs(ls); return ls.filter((l, k) => !(r.i >= 0 && k >= r.i && k < r.j) && ![...keys].some(x => new RegExp(`^${x}\\s*:`).test(l))).join('\n') }
  if (rest(mo[3]) !== rest(mu[3])) return false
  const before = new Set(refsOf(orig).map(linkTarget)), after = new Set(refsOf(upd).map(linkTarget))
  const rm = new Set((op.remove || []).map(linkTarget))
  const want = new Set([...before].filter(x => !rm.has(x)).concat((op.add || []).map(linkTarget)))
  if (want.size !== after.size || [...want].some(x => !after.has(x))) return false
  const ul = mu[3].split(/\r?\n/)
  for (const k of op.unset || []) if (ul.some(l => new RegExp(`^${k}\\s*:`).test(l))) return false
  for (const k of Object.keys(op.set || {})) if (!ul.some(l => new RegExp(`^${k}\\s*:`).test(l))) return false
  return true
}
