// 5단계 — frontmatter refs 추가(변경 유형 ②·③) 순수 함수.
// ② 기존 frontmatter 에 refs 항목 추가(refs 가 없으면 refs 블록 추가) ③ frontmatter 없는 문서에 refs(+standalone) 만 담은 frontmatter 를 붙인다.
// 본문·다른 frontmatter 줄은 바이트 동일해야 한다(verifyRefsAdd).

const FM_RE = /^(﻿?)---(\r?\n)([\s\S]*?)\r?\n---(\r?\n|$)/

export function addRefs(text, links, { standalone = false } = {}) {
  if (!links.length && !standalone) return text
  const m = text.match(FM_RE)
  const q = l => `"${l.replace(/"/g, '\\"')}"`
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
