import type { Heading } from '../types'

export function decodePayload(payload: string): string {
  try {
    return decodeURIComponent(escape(atob(payload)))
  } catch {
    try {
      return atob(payload)
    } catch {
      return ''
    }
  }
}

export function encodePayload(source: string): string {
  return btoa(unescape(encodeURIComponent(source)))
}

/** 只扫标题，不带 markdown 渲染器，启动时不要把高亮和公式库拉进来 */
export function extractHeadings(markdown: string): Heading[] {
  const lines = markdown.split(/\r?\n/)
  const headings: Heading[] = []
  let inFence = false
  let fenceMark = ''
  lines.forEach((line, index) => {
    const fence = line.match(/^\s{0,3}(`{3,}|~{3,})/)
    if (fence) {
      if (!inFence) {
        inFence = true
        fenceMark = fence[1][0]
      } else if (line.trim().startsWith(fenceMark.repeat(3))) {
        inFence = false
      }
      return
    }
    if (inFence) return
    const match = line.match(/^(#{1,6})\s+(.*)$/)
    if (match) {
      const text = match[2].replace(/\s+#+\s*$/, '').trim()
      headings.push({
        level: match[1].length,
        text,
        line: index + 1,
        id: `h-${index + 1}`,
      })
    }
  })
  return headings
}

export function countWords(markdown: string): { words: number; chars: number } {
  const plain = markdown
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`[^`]*`/g, ' ')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/[#>*_~|-]/g, ' ')
  const cjk = plain.match(/[\u4e00-\u9fa5\u3040-\u30ff]/g)?.length ?? 0
  const latin = plain.match(/[A-Za-z0-9\u00c0-\u024f]+(?:['-][A-Za-z0-9]+)*/g)?.length ?? 0
  return { words: cjk + latin, chars: plain.replace(/\s/g, '').length }
}
