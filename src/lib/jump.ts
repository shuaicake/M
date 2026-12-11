export interface JumpHit {
  line: number
  text: string
  keyword?: string
}

/**
 * 派发一次「跳到命中位置」。编辑器可能还没挂载（刚打开文件），
 * 所以反复派发，直到某个视图消费并 preventDefault。
 */
export function jumpToHit(hit: JumpHit) {
  let tries = 0
  const fire = () => {
    const handled = window.dispatchEvent(
      new CustomEvent<JumpHit>('weft:goto-line', { detail: hit, cancelable: true })
    )
    if (handled) return
    tries += 1
    if (tries < 14) window.setTimeout(fire, 120 + tries * 40)
  }
  fire()
}

/** 去掉 Markdown 行内标记，得到渲染后会出现的纯文本 */
export function plainText(line: string): string {
  return line
    .replace(/^\s{0,3}#{1,6}\s+/, '')
    .replace(/^\s*>\s?/, '')
    .replace(/^\s*([-*+]|\d+[.)])\s+/, '')
    .replace(/^\s*\[[ xX]\]\s+/, '')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/`{1,3}([^`]*)`{1,3}/g, '$1')
    .replace(/(\*\*|__|~~|\*|_)/g, '')
    .replace(/<[^>]+>/g, '')
    .replace(/\|/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function normalize(text: string) {
  return text.replace(/\s+/g, ' ').trim()
}

/** 大纲跳转用：每帧按标题重新定位，避免节点被编辑器换掉后高亮停在别的块上或直接消失 */
export function flashHeading(host: HTMLElement, text: string, index = -1, duration = 1700) {
  const want = text.trim()
  if (!want) return
  const overlay = document.createElement('div')
  overlay.className = 'weft-flash'
  document.body.appendChild(overlay)
  const started = performance.now()
  const tick = () => {
    if (!overlay.isConnected) return
    const headings = Array.from(host.querySelectorAll('h1, h2, h3, h4, h5, h6'))
    const el =
      (index >= 0 ? headings[index] : undefined) ??
      headings.find((node) => (node.textContent || '').trim() === want)
    if (el) {
      const rect = el.getBoundingClientRect()
      if (rect.width > 0 && rect.height > 0) {
        overlay.style.left = `${rect.left - 8}px`
        overlay.style.top = `${rect.top - 2}px`
        overlay.style.width = `${rect.width + 16}px`
        overlay.style.height = `${Math.max(rect.height + 6, 32)}px`
      }
    }
    if (performance.now() - started < duration) requestAnimationFrame(tick)
    else overlay.remove()
  }
  requestAnimationFrame(tick)
}

/** 短暂高亮目标块。用浮层绘制，避免编辑器重渲染把 class 抹掉 */
export function flashElement(target: Element, duration = 1700) {
  const box = target.getBoundingClientRect()
  if (!box.width || !box.height) return
  target.classList.add('is-flash')
  const overlay = document.createElement('div')
  overlay.className = 'weft-flash'
  const place = (rect: DOMRect) => {
    overlay.style.left = `${Math.max(8, rect.left - 8)}px`
    overlay.style.top = `${rect.top - 3}px`
    overlay.style.width = `${Math.max(48, rect.width + 16)}px`
    overlay.style.height = `${Math.max(rect.height + 8, 28)}px`
  }
  place(box)
  document.body.appendChild(overlay)

  let raf = 0
  const follow = () => {
    if (!overlay.isConnected || !target.isConnected) return
    place(target.getBoundingClientRect())
    raf = requestAnimationFrame(follow)
  }
  raf = requestAnimationFrame(follow)

  window.setTimeout(() => {
    cancelAnimationFrame(raf)
    overlay.remove()
    target.classList.remove('is-flash')
  }, duration)
}

const BLOCK_SELECTOR = 'h1, h2, h3, h4, h5, h6, p, li, blockquote, pre, td, th, div.milkdown-code-block'

/**
 * 在渲染结果里按文本找到对应块，滚动到视野中央并短暂高亮。
 * 文本匹配不上时，用关键词 + 行号比例兜底，避免同名文本串位。
 */
export function scrollToTextBlock(
  container: HTMLElement | null,
  text: string,
  options?: { keyword?: string; ratio?: number; align?: 'center' | 'start' }
): boolean {
  if (!container) return false
  const needle = normalize(text)
  const keyword = normalize(options?.keyword ?? '')
  if (!needle && !keyword) return false

  const nodes = Array.from(container.querySelectorAll<HTMLElement>(BLOCK_SELECTOR)).filter(
    (node) => (node.textContent || '').trim().length > 0
  )
  if (!nodes.length) return false

  const ratio = Math.min(1, Math.max(0, options?.ratio ?? 0))
  const guess = Math.round(ratio * (nodes.length - 1))

  const pick = (matches: HTMLElement[]) => {
    if (!matches.length) return null
    if (matches.length === 1) return matches[0]
    return matches.reduce((best, node) =>
      Math.abs(nodes.indexOf(node) - guess) < Math.abs(nodes.indexOf(best) - guess) ? node : best
    )
  }

  let matched = needle
    ? pick(nodes.filter((node) => normalize(node.textContent || '') === needle)) ??
      pick(nodes.filter((node) => normalize(node.textContent || '').includes(needle)))
    : null

  if (!matched && needle.length > 24) {
    const head = needle.slice(0, 24)
    matched = pick(nodes.filter((node) => normalize(node.textContent || '').includes(head)))
  }

  if (!matched && keyword) {
    const lower = keyword.toLowerCase()
    matched = pick(
      nodes.filter((node) => normalize(node.textContent || '').toLowerCase().includes(lower))
    )
  }

  if (!matched) return false
  if (options?.align === 'start' && matched instanceof HTMLElement) matched.style.scrollMarginTop = '12px'
  matched.scrollIntoView({ behavior: 'smooth', block: options?.align ?? 'center' })
  flashElement(matched)
  return true
}
