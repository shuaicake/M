interface HighlightApi {
  highlights: Map<string, unknown>
}

const styleApi = (typeof CSS !== 'undefined' ? (CSS as unknown as Partial<HighlightApi>) : undefined)
const HighlightCtor =
  typeof window !== 'undefined'
    ? ((window as unknown as { Highlight?: new (...ranges: Range[]) => unknown }).Highlight)
    : undefined

const highlightSupported = !!(styleApi?.highlights && HighlightCtor)

function setHighlight(name: string, ranges: Range[]) {
  if (!highlightSupported || !styleApi?.highlights || !HighlightCtor) return
  if (!ranges.length) {
    styleApi.highlights.delete(name)
    return
  }
  styleApi.highlights.set(name, new HighlightCtor(...ranges))
}

function removeHighlight(name: string) {
  if (!highlightSupported || !styleApi?.highlights) return
  styleApi.highlights.delete(name)
}

/** 在渲染结果里收集关键词命中的文本区间（跨节点也能匹配） */
export interface FindOptions {
  caseSensitive?: boolean
  wholeWord?: boolean
  regexp?: boolean
}

export function isWordChar(char: string | undefined): boolean {
  // 与代码编辑器的「全词匹配」保持一致：只把 ASCII 字母/数字/下划线/$ 视为词字符，
  // 这样中文「标题」不会被相邻汉字误判成词内片段
  return !!char && /[\w$]/.test(char)
}

export function findRegExp(keyword: string, options: FindOptions = {}): RegExp | null {
  if (!keyword) return null
  try {
    return new RegExp(keyword, `g${options.caseSensitive ? '' : 'i'}`)
  } catch {
    return null
  }
}

export function collectMatches(root: HTMLElement | null, keyword: string, options: FindOptions = {}): Range[] {
  const plain = !options.regexp
  const needle = plain ? keyword.trim() : keyword
  if (!root || !needle) return []

  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      const parent = node.parentElement
      if (!parent) return NodeFilter.FILTER_REJECT
      const tag = parent.tagName
      if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'NOSCRIPT') return NodeFilter.FILTER_REJECT
      return (node.nodeValue || '').trim() ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT
    },
  })

  const nodes: Text[] = []
  const starts: number[] = []
  let text = ''
  let current = walker.nextNode()
  while (current) {
    const value = current.nodeValue || ''
    nodes.push(current as Text)
    starts.push(text.length)
    text += value
    current = walker.nextNode()
  }
  if (!nodes.length) return []

  const source = options.caseSensitive ? text : text.toLowerCase()
  const pattern = plain ? (options.caseSensitive ? needle : needle.toLowerCase()) : ''
  const regex = plain ? null : findRegExp(needle, options)
  if (!plain && !regex) return []

  const ranges: Range[] = []
  const locate = (offset: number) => {
    let low = 0
    let high = nodes.length - 1
    while (low < high) {
      const mid = (low + high + 1) >> 1
      if (starts[mid] <= offset) low = mid
      else high = mid - 1
    }
    const node = nodes[low]
    return { node, offset: Math.min(offset - starts[low], (node.nodeValue || '').length) }
  }
  const push = (at: number, end: number) => {
    if (options.wholeWord && (isWordChar(source[at - 1]) || isWordChar(source[end]))) return
    const start = locate(at)
    const finish = locate(end)
    const range = document.createRange()
    range.setStart(start.node, start.offset)
    range.setEnd(finish.node, finish.offset)
    ranges.push(range)
  }

  if (plain) {
    let at = source.indexOf(pattern)
    while (at >= 0) {
      push(at, at + pattern.length)
      if (ranges.length >= 800) break
      at = source.indexOf(pattern, at + pattern.length)
    }
  } else if (regex) {
    let match: RegExpExecArray | null
    while ((match = regex.exec(source))) {
      if (!match[0]) {
        regex.lastIndex += 1
        continue
      }
      push(match.index, match.index + match[0].length)
      if (ranges.length >= 800) break
    }
  }
  return ranges
}

export function paintMatches(ranges: Range[], active: number) {
  setHighlight('weft-find', ranges)
  const current = ranges[active]
  setHighlight('weft-find-active', current ? [current] : [])
}

export function clearMatches() {
  removeHighlight('weft-find')
  removeHighlight('weft-find-active')
}

/** 找到离视口中心最近的一处命中，用作打开时的当前项 */
export function nearestToViewport(ranges: Range[]): number {
  if (!ranges.length) return 0
  const center = window.innerHeight / 2
  let best = 0
  let bestDistance = Number.POSITIVE_INFINITY
  ranges.forEach((range, index) => {
    const rect = range.getBoundingClientRect()
    if (!rect.height && !rect.width) return
    const distance = Math.abs(rect.top + rect.height / 2 - center)
    if (distance < bestDistance) {
      bestDistance = distance
      best = index
    }
  })
  return best
}

export function scrollRangeIntoView(range: Range | undefined) {
  if (!range) return
  const block = range.startContainer.parentElement
  block?.scrollIntoView({ behavior: 'smooth', block: 'center' })
}
