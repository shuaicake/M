/**
 * 行比例滚动（对齐 Joplin Line-Percent Sync）：ePercent/vPercent ↔ linePercent ↔ 对侧滚动。
 */
import type { EditorView } from '@codemirror/view'

export type ScrollMapEntry = { line: number; top: number }

function scrollableHeight(el: HTMLElement): number {
  return Math.max(0, el.scrollHeight - el.clientHeight)
}

function scrollPercent(el: HTMLElement): number {
  const max = scrollableHeight(el)
  return max > 1 ? el.scrollTop / max : 0
}

/** CodeMirror：像素滚动比 → 行比例（E2L） */
function translateE2L(view: EditorView, ePercent: number): number {
  const lineCount = view.state.doc.lines
  if (lineCount <= 1) return 0
  if (ePercent <= 0) return 0
  if (ePercent >= 1) return 1
  const scrollable = scrollableHeight(view.scrollDOM)
  if (scrollable <= 1) return ePercent

  const pad = view.documentPadding.top
  const pixelY = Math.max(0, view.scrollDOM.scrollTop + pad)
  const block = view.lineBlockAtHeight(pixelY)
  const lineU = view.state.doc.lineAt(block.from).number - 1
  const blockU = view.lineBlockAt(view.state.doc.line(lineU + 1).from)
  const blockL =
    lineU + 1 < lineCount
      ? view.lineBlockAt(view.state.doc.line(lineU + 2).from)
      : blockU
  const ePercentU = Math.max(0, (blockU.top - pad) / scrollable)
  const ePercentL = Math.max(0, (blockL.top - pad) / scrollable)
  if (Math.abs(ePercentL - ePercentU) < 1e-6) return lineU / (lineCount - 1)
  const linInterp = Math.max(0, Math.min(1, (ePercent - ePercentU) / (ePercentL - ePercentU)))
  return Math.max(0, Math.min(1, (lineU + linInterp) / (lineCount - 1)))
}

export function cmLinePercentFromScroll(view: EditorView): number {
  return translateE2L(view, scrollPercent(view.scrollDOM))
}

export function cmScrollTopForLinePercent(view: EditorView, linePercent: number): number {
  const lineCount = view.state.doc.lines
  if (lineCount <= 1) return 0
  const p = Math.max(0, Math.min(1, linePercent))
  const scrollable = scrollableHeight(view.scrollDOM)
  if (p <= 0) return 0
  if (p >= 1) return scrollable
  const pad = view.documentPadding.top
  const lineFloat = 1 + p * (lineCount - 1)
  const lineLo = Math.min(lineCount - 1, Math.floor(lineFloat))
  const frac = Math.min(1, lineFloat - lineLo)
  const safeLine = (n: number) => Math.max(1, Math.min(lineCount, n))
  const blockU = view.lineBlockAt(view.state.doc.line(safeLine(lineLo)).from)
  const blockL =
    lineLo < lineCount - 1
      ? view.lineBlockAt(view.state.doc.line(safeLine(lineLo + 1)).from)
      : blockU
  const contentY = blockU.top + (blockL.top - blockU.top) * frac
  return Math.max(0, Math.min(scrollable, contentY - pad))
}

/** 与 Milkdown 一致：仅对齐可映射到 MD 行的块（跳过零高占位等） */
function collectPreviewBlocks(body: HTMLElement): HTMLElement[] {
  return Array.from(body.children).filter((node) => {
    if (!(node instanceof HTMLElement)) return false
    const rect = node.getBoundingClientRect()
    if (rect.height < 1 && !node.textContent?.trim()) return false
    return true
  }) as HTMLElement[]
}

function mathBlockEnd(lines: string[], from: number): number {
  if (!lines[from]?.trim().startsWith('$$')) return from + 1
  if (lines[from].trim().endsWith('$$') && lines[from].trim().length > 4) return from + 1
  for (let i = from + 1; i < lines.length; i += 1) {
    if (lines[i].trim().endsWith('$$')) return i + 1
  }
  return lines.length
}

function collectProseBlocks(pm: HTMLElement): HTMLElement[] {
  const direct = Array.from(pm.children).filter((node) => node instanceof HTMLElement) as HTMLElement[]
  if (!direct.length) return []
  const out: HTMLElement[] = []
  for (const node of direct) {
    if (node.classList.contains('crepe-placeholder')) continue
    // 该虚拟光标是编辑器插入的空占位，不属于 Markdown 内容
    if (node.classList.contains('prosemirror-virtual-cursor')) continue
    const rect = node.getBoundingClientRect()
    if (rect.height < 1 && !node.textContent?.trim()) continue
    if (node.classList.contains('milkdown-list-item-block')) {
      out.push(node)
      continue
    }
    out.push(node)
  }
  return out
}

function fenceOpenIndex(lines: string[], from: number): number {
  for (let i = from; i < Math.min(lines.length, from + 6); i += 1) {
    if (/^```/.test(lines[i] ?? '')) return i
    if ((lines[i] ?? '').trim()) return from
  }
  return from
}

function fenceBlockEnd(lines: string[], start: number): number {
  const open = fenceOpenIndex(lines, start)
  if (!/^```/.test(lines[open] ?? '')) return start
  for (let i = open + 1; i < lines.length; i += 1) {
    if (/^```\s*$/.test(lines[i])) return i
  }
  return lines.length - 1
}

function countListLines(lines: string[], from: number, itemHint: number): number {
  let count = 0
  const limit = Math.max(itemHint + 2, 4)
  for (let i = from; i < lines.length && count < limit; i += 1) {
    const row = lines[i]
    if (/^(\s*)([-*+]|\d+\.)\s+/.test(row) || /^(\s*)([-*+])\s\[[ xX]\]\s+/.test(row)) {
      count += 1
      continue
    }
    if (!row.trim()) continue
    break
  }
  return Math.max(1, count)
}

function escapeRegex(text: string) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function headingLineEnd(lines: string[], from: number, block: HTMLElement): number {
  const title = (block.textContent || '').trim()
  if (!title) return from + 1
  const short = escapeRegex(title.slice(0, 48))
  if (short) {
    const exact = new RegExp(`^#{1,6}\\s+${short}`)
    for (let i = from; i < Math.min(lines.length, from + 4); i += 1) {
      if (exact.test(lines[i].trim())) return i + 1
    }
  }
  for (let i = from; i < Math.min(lines.length, from + 4); i += 1) {
    if (/^#{1,6}\s/.test(lines[i])) return i + 1
  }
  return from + 1
}

function blockquoteLineEnd(lines: string[], from: number): number {
  let i = from
  while (i < lines.length && /^>\s?/.test(lines[i])) i += 1
  return Math.max(from + 1, i)
}

function hrLineEnd(lines: string[], from: number): number {
  if (/^(-{3,}|\*{3,}|_{3,})\s*$/.test((lines[from] ?? '').trim())) return from + 1
  return from + 1
}

function advanceLineCursor(block: HTMLElement, lines: string[], from: number): number {
  const tag = block.tagName.toLowerCase()
  if (tag === 'blockquote') return blockquoteLineEnd(lines, from)
  if (tag === 'hr') return hrLineEnd(lines, from)
  if (/^h[1-6]$/.test(tag)) return headingLineEnd(lines, from, block)
  if (block.classList.contains('milkdown-code-block')) {
    return fenceBlockEnd(lines, from) + 1
  }
  if (
    block.classList.contains('milkdown-list-item-block') ||
    block.matches('ul, ol') ||
    block.querySelector(':scope > li')
  ) {
    const items = block.querySelectorAll(':scope li').length
    return from + countListLines(lines, from, items)
  }
  if (block.classList.contains('milkdown-table-block') || block.querySelector('table')) {
    let rows = 0
    for (let i = from; i < lines.length && rows < 80; i += 1) {
      const row = lines[i]
      if (/^\s*\|/.test(row)) rows += 1
      else if (rows > 0 && !row.trim()) return i + 1
      else if (rows > 0 && !/^\s*\|/.test(row)) return i
    }
    return from + Math.max(1, rows)
  }
  const sample = (block.textContent || '').trim().split(/\s+/).slice(0, 6).join(' ')
  if (!sample) return from + 1
  for (let i = from; i < Math.min(lines.length, from + 64); i += 1) {
    const row = lines[i].trim()
    if (!row) continue
    if (sample.startsWith(row) || row.startsWith(sample.slice(0, Math.min(24, sample.length)))) {
      let j = i + 1
      while (j < lines.length && lines[j].trim() && j < i + 12) j += 1
      return j
    }
  }
  return from + 1
}

/** 缓存 Markdown 行号 → 预览 scrollTop */
export function buildProseScrollMap(
  markdown: string,
  proseScroller: HTMLElement,
  proseRoot: HTMLElement | null
): ScrollMapEntry[] {
  if (!proseRoot) return []

  const lines = markdown.split(/\r?\n/)

  let blocks: HTMLElement[] = []
  if (proseRoot.classList.contains('ProseMirror')) {
    blocks = collectProseBlocks(proseRoot)
  } else {
    const pm = proseRoot.querySelector('.ProseMirror')
    if (pm instanceof HTMLElement) {
      blocks = collectProseBlocks(pm)
    } else {
      const body = proseRoot.classList.contains('markdown-body')
        ? proseRoot
        : proseRoot.querySelector('.markdown-body')
      if (body instanceof HTMLElement) blocks = collectPreviewBlocks(body)
    }
  }
  if (!blocks.length) return []

  const scrollerTop = proseScroller.scrollTop
  const containerTop = proseScroller.getBoundingClientRect().top
  const entries: ScrollMapEntry[] = []
  let lineCursor = 0

  for (const block of blocks) {
    while (lineCursor < lines.length && lines[lineCursor].trim() === '') lineCursor += 1
    if (lineCursor >= lines.length) break
    if (block.classList.contains('milkdown-code-block')) {
      const open = fenceOpenIndex(lines, lineCursor)
      if (/^```/.test(lines[open] ?? '')) lineCursor = open
    }
    const line = lineCursor + 1
    const top = block.getBoundingClientRect().top - containerTop + scrollerTop
    entries.push({ line, top })
    lineCursor = advanceLineCursor(block, lines, lineCursor)
  }
  return entries
}

function topForLine(map: ScrollMapEntry[], line: number): number {
  if (!map.length) return 0
  if (line <= map[0].line) return Math.max(0, map[0].top)
  if (line >= map[map.length - 1].line) return Math.max(0, map[map.length - 1].top)
  for (let i = 1; i < map.length; i += 1) {
    const a = map[i - 1]
    const b = map[i]
    if (line < b.line) {
      const t = (line - a.line) / (b.line - a.line || 1)
      return Math.max(0, a.top + (b.top - a.top) * t)
    }
  }
  return Math.max(0, map[map.length - 1].top)
}

function lineForTop(map: ScrollMapEntry[], y: number, lineCount: number): number {
  if (!map.length || lineCount <= 1) return 0
  if (y <= map[0].top) return (map[0].line - 1) / (lineCount - 1)
  if (y >= map[map.length - 1].top) return (map[map.length - 1].line - 1) / (lineCount - 1)
  for (let i = 1; i < map.length; i += 1) {
    const a = map[i - 1]
    const b = map[i]
    if (y < b.top) {
      const t = (y - a.top) / (b.top - a.top || 1)
      const line = a.line + (b.line - a.line) * t
      return (line - 1) / (lineCount - 1)
    }
  }
  return (map[map.length - 1].line - 1) / (lineCount - 1)
}

/** 预览：当前 scrollTop → 行比例（V2L） */
export function proseLinePercentFromScroll(
  map: ScrollMapEntry[],
  scroller: HTMLElement,
  lineCount: number
): number {
  if (lineCount <= 1) return 0
  if (!map.length) return 0
  const max = scrollableHeight(scroller)
  if (max <= 1) return 0
  return Math.max(0, Math.min(1, lineForTop(map, scroller.scrollTop, lineCount)))
}

export function proseScrollTopForLinePercent(
  map: ScrollMapEntry[],
  scroller: HTMLElement,
  linePercent: number,
  lineCount: number
): number {
  if (lineCount <= 1) return 0
  const p = Math.max(0, Math.min(1, linePercent))
  const max = scrollableHeight(scroller)
  if (p <= 0) return 0
  if (p >= 1) return max
  if (!map.length) return max > 1 ? p * max : 0
  const lineFrac = 1 + p * (lineCount - 1)
  return topForLine(map, lineFrac)
}
