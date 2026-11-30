// 위키 일괄 수복 핵심 로직(순수 함수 위주) — wiki-kb 4단계.
// 계획: D:\BestConsulting_OS\wiki\projects\mission-control\dev-tasks\2026-12-01-wiki-kb-stage4-plan.md
// 원칙: 링크 토큰만 바꾼다. 링크→링크는 #절 보존 + 보이는 글자(별칭) 보존, 평문화는 보이는 글자 그대로.
//       수정 금지 구간 = 코드 펜스·인라인 코드·frontmatter(refs 블록 제외).

// ── 토큰화 ────────────────────────────────────────────────────────────────
// 반환: [{start, end, raw, inner, embed, zone:'body'|'refs', tableRow}] — start/end 는 raw 의 원문 오프셋
export function frontmatterRange(text) {
  const m = text.match(/^\uFEFF?---\r?\n([\s\S]*?)\r?\n---(\r?\n|$)/)
  return m ? { start: 0, end: m[0].length, bodyStart: m[0].length } : null
}

function lineSpans(text) {
  const out = []
  let pos = 0
  while (pos <= text.length) {
    const nl = text.indexOf('\n', pos)
    const end = nl < 0 ? text.length : nl
    out.push([pos, end])
    if (nl < 0) break
    pos = nl + 1
  }
  return out
}

// refs 블록의 줄 범위(frontmatter 안): `refs:` 줄과 이어지는 들여쓰기·`-` 줄
function refsLineSet(text, fm) {
  const set = new Set()
  if (!fm) return set
  let inRefs = false
  for (const [s, e] of lineSpans(text.slice(0, fm.end))) {
    const line = text.slice(s, e).replace(/\r$/, '')
    if (/^refs\s*:/.test(line)) { inRefs = true; set.add(s); continue }
    if (inRefs && (/^\s+/.test(line) || /^-/.test(line)) && line.trim() !== '---') { set.add(s); continue }
    inRefs = false
  }
  return set
}

export function tokenize(text) {
  const fm = frontmatterRange(text)
  const refsLines = refsLineSet(text, fm)
  const toks = []
  let fence = null
  for (const [s, e] of lineSpans(text)) {
    const line = text.slice(s, e)
    const inFm = fm && s < fm.end
    if (inFm) {
      if (!refsLines.has(s)) continue
    } else {
      const m = line.match(/^\s{0,3}(`{3,}|~{3,})/)
      if (fence) {
        if (m && m[1][0] === fence[0] && m[1].length >= fence.length && line.replace(/\r$/, '').trim() === m[1]) fence = null
        continue
      }
      if (m) { fence = m[1]; continue }
    }
    // 인라인 코드 구간 표시
    const blocked = new Array(line.length).fill(false)
    if (!inFm) {
      const re = /(`+)[\s\S]*?\1/g
      let cm
      while ((cm = re.exec(line))) for (let i = cm.index; i < cm.index + cm[0].length; i++) blocked[i] = true
    }
    const lre = /\[\[([^\]\n]*)\]\]/g
    let lm
    while ((lm = lre.exec(line))) {
      if (blocked[lm.index]) continue
      toks.push({
        start: s + lm.index, end: s + lm.index + lm[0].length, raw: lm[0], inner: lm[1],
        embed: lm.index > 0 && line[lm.index - 1] === '!',
        zone: inFm ? 'refs' : 'body',
        tableRow: /^\s*\|/.test(line),
      })
    }
  }
  return toks
}

// [[inner]] → {target, anchor, alias, sep}
export function parseInner(inner) {
  const am = inner.match(/^(.*?)(\\\||\|)([\s\S]*)$/)
  const head = am ? am[1] : inner
  const alias = am ? am[3] : null
  const sep = am ? am[2] : null
  const h = head.indexOf('#')
  return { head, target: (h >= 0 ? head.slice(0, h) : head).trim(), anchor: h >= 0 ? head.slice(h + 1) : null, alias, sep }
}

export function linkTo(tok, path) {
  const p = parseInner(tok.inner)
  const sep = p.sep || (tok.tableRow ? '\\|' : '|')
  const alias = p.alias != null ? p.alias : p.head
  return `[[${path}${p.anchor != null ? '#' + p.anchor : ''}${sep}${alias}]]`
}

export function plainOf(tok) {
  const p = parseInner(tok.inner)
  return p.alias != null ? p.alias : p.head
}

// 보이는 글자: [[a|b]] → b, [[a]] → a (검증 ②용)
export function visible(text) {
  return text.replace(/\[\[([^\]\n]*)\]\]/g, (m, inner) => plainOf({ inner }))
}

// changes: [{start,end,old,new}] (원문 오프셋, 겹치지 않음) → 새 텍스트
export function applyChanges(text, changes) {
  const cs = [...changes].sort((a, b) => a.start - b.start)
  let out = '', pos = 0
  for (const c of cs) {
    if (c.start < pos) throw new Error('겹치는 변경')
    if (text.slice(c.start, c.end) !== c.old) throw new Error(`원문 불일치 @${c.start}`)
    out += text.slice(pos, c.start) + c.new
    pos = c.end
  }
  return out + text.slice(pos)
}

// 검증 ①: 변경 목록 역적용 → 원본과 동일
export function replayInverse(original, updated, changes) {
  const cs = [...changes].sort((a, b) => a.start - b.start)
  let delta = 0
  const inv = cs.map(c => { const r = { start: c.start + delta, end: c.start + delta + c.new.length, old: c.new, new: c.old }; delta += c.new.length - (c.end - c.start); return r })
  return applyChanges(updated, inv) === original
}

// 검증 ②: 보이는 글자 불변 (허용 덧붙임 suffix 제거 후)
export function visibleInvariant(original, updated, allowedSuffixes = []) {
  let u = updated
  for (const s of allowedSuffixes) u = u.split(s).join('')
  return visible(original) === visible(u)
}

export const TASK_RE = /^T-(\d+)(-[A-Z])?$/i
export const OLD_MEMORY_RE = /^(project|feedback|reference|user)[-_][a-z0-9_-]+$/i
