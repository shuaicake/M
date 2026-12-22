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

/**
 * 高亮浮层挂点：优先挂进正文滚动容器 `.editor-scroll`（它是 position:relative 的
 * 定位容器 + overflow 裁切）。这样浮层永远只在正文区域内显示，标题滚出视口时
 * 浮层会被容器裁掉，不会画到标签栏/标题栏上面去（之前 fixed + z-index:80 会盖住它们）。
 * 找不到容器时退回 body + fixed（旧行为）。
 */
function layerHost(host: HTMLElement): { host: HTMLElement; positioned: boolean } {
  const scroller = host.closest<HTMLElement>('.editor-scroll')
  if (scroller) return { host: scroller, positioned: true }
  return { host: document.body, positioned: false }
}

/** 把一个浮层元素相对「挂点」定位：fixed 模式直接用视口坐标；容器内模式减去容器 rect 并加上容器滚动量 */
function placeFlashOverlay(
  overlay: HTMLElement,
  layer: { host: HTMLElement; positioned: boolean },
  rect: { left: number; top: number; width: number; height: number },
  pad: { x: number; top: number; bottom: number }
) {
  if (layer.positioned) {
    const box = layer.host.getBoundingClientRect()
    overlay.style.position = 'absolute'
    overlay.style.left = `${rect.left - box.left + layer.host.scrollLeft - pad.x}px`
    overlay.style.top = `${rect.top - box.top + layer.host.scrollTop + pad.top}px`
  } else {
    overlay.style.position = 'fixed'
    overlay.style.left = `${rect.left - pad.x}px`
    overlay.style.top = `${rect.top + pad.top}px`
  }
  overlay.style.width = `${Math.max(48, rect.width + pad.x * 2)}px`
  overlay.style.height = `${Math.max(rect.height + pad.bottom, 28)}px`
}

/**
 * 浮层高亮的淡入淡出：用 WAAPI 控制整体透明度（比 CSS keyframes 好调、也更好和
 * 背景色的淡出叠在一起）。开始轻微淡入 → 保持 → 末尾平滑淡出，避免「突然出现/突然消失」。
 */
function animateFlashOverlay(overlay: HTMLElement, duration: number) {
  // 淡入 + 淡出不能超过总时长（否则 offsets 会越过 1 或变负，WAAPI 直接抛错）。
  // duration 传得小的时候按比例收缩：各占一部分，中间留 1 个档位的保持期。
  const safe = Math.max(120, duration)
  const fadeIn = Math.min(180, Math.floor(safe * 0.4))
  const fadeOut = Math.min(420, Math.floor(safe * 0.4))
  const holdIn = Math.min(1, fadeIn / safe)
  const holdOut = Math.max(holdIn, 1 - fadeOut / safe)
  overlay.animate(
    [
      { opacity: 0 },
      { opacity: 1, offset: holdIn },
      { opacity: 1, offset: holdOut },
      { opacity: 0 },
    ],
    { duration: safe, easing: 'ease-out', fill: 'forwards' }
  )
}

/** 大纲跳转用：每帧按标题重新定位，避免节点被编辑器换掉后高亮停在别的块上或直接消失 */
export function flashHeading(host: HTMLElement, text: string, index = -1, duration = 1700) {
  const want = text.trim()
  if (!want) return
  const overlay = document.createElement('div')
  overlay.className = 'weft-flash'
  const layer = layerHost(host)
  const elOf = () => {
    const headings = Array.from(host.querySelectorAll('h1, h2, h3, h4, h5, h6'))
    return (
      (index >= 0 ? headings[index] : undefined) ??
      headings.find((node) => (node.textContent || '').trim() === want)
    )
  }
  const el0 = elOf()
  if (el0) {
    const rect = el0.getBoundingClientRect()
    if (rect.width > 0 && rect.height > 0) placeFlashOverlay(overlay, layer, rect, { x: 8, top: -3, bottom: 8 })
  }
  layer.host.appendChild(overlay)
  // 平滑淡入 → 保持 → 淡出（配合 CSS 背景色渐隐；透明度用 WAAPI 精确控制，比 keyframes 干净）
  animateFlashOverlay(overlay, duration)
  const started = performance.now()
  const tick = () => {
    if (!overlay.isConnected) return
    const el = elOf()
    if (el) {
      const rect = el.getBoundingClientRect()
      if (rect.width > 0 && rect.height > 0) {
        placeFlashOverlay(overlay, layer, rect, { x: 8, top: -3, bottom: 8 })
      }
    }
    if (performance.now() - started < duration) requestAnimationFrame(tick)
    else overlay.remove()
  }
  requestAnimationFrame(tick)
}

/**
 * 短暂高亮目标块。统一只走浮层（与 flashHeading 同一套观感）：
 * 不再给目标元素加 .is-flash class —— 之前 class 那套（CSS 动画 + 定时移除）和
 * 浮层那套是两套并存的机制，时长还对不上（1.4s / 1.6s vs 1.7s），
 * 会有一段「动画完了但底色还在」的残留，观感也和标题高亮不一致。
 */
export function flashElement(target: Element, duration = 1700) {
  const box = target.getBoundingClientRect()
  if (!box.width || !box.height) return
  const overlay = document.createElement('div')
  overlay.className = 'weft-flash'
  const layer = layerHost(target as HTMLElement)
  const place = (rect: DOMRect) => placeFlashOverlay(overlay, layer, rect, { x: 8, top: -3, bottom: 8 })
  place(box)
  layer.host.appendChild(overlay)
  animateFlashOverlay(overlay, duration)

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
