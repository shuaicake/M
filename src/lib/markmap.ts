import type { IMarkmapJSONOptions, IMarkmapOptions } from 'markmap-view'
import type { Transformer } from 'markmap-lib'
import {
  registerVisualBlock,
  type ResolvedTheme,
  type VisualBlockBindContext,
} from './visual-block-runtime'

/**
 * Markmap 的离线渲染封装。
 *
 * 和 mermaid.ts 一样，调用方只拿最终的 `<svg>` 字符串：布局在屏幕外完成，
 * 测量、字体加载和 d3 过渡都收在这里，正文里留下的静态 SVG 不会截获滚轮 / 拖拽，
 * 导出 HTML / PDF 时也不需要再带一份 markmap-view 运行时。
 */

type MarkmapTheme = ResolvedTheme

export interface MarkmapRenderResult {
  svg: string
  error?: string
}

interface MarkmapViewState {
  /** 0 / 未填 = 不限制层级；其余数字 = 显示到第几层 */
  level?: number
  /** 被点击折叠的节点 data-path */
  collapsed?: string[]
}

const FONT = "'Segoe UI', 'Microsoft YaHei UI', 'PingFang SC', sans-serif"
const MONO_FONT = "'Cascadia Code', 'JetBrains Mono', 'SF Mono', Consolas, monospace"

/** 单个节点的最大换行宽度：避免长句把树横向拉成几千像素 */
const DEFAULT_MAX_WIDTH = 340
const MEASURE_WIDTH = 1440
const MEASURE_HEIGHT = 900
const VIEWBOX_PAD = 18
/** 等待无动画布局落定的最长帧数；正常一两帧就够 */
const SETTLE_FRAMES = 30

const PALETTES: Record<MarkmapTheme, string[]> = {
  dark: ['#6fb3a9', '#a3b565', '#d99a61', '#b69ac9', '#d9c06a', '#7fa8c9', '#d98f8a', '#8cc9bf'],
  light: ['#24837b', '#66800b', '#bc5215', '#7a5c99', '#8a6f1c', '#2d6a9c', '#af4d43', '#356e6a'],
}

const TEXT_COLORS: Record<
  MarkmapTheme,
  {
    text: string
    link: string
    linkHover: string
    codeBg: string
    codeFg: string
    highlightBg: string
    tableBorder: string
    circleOpenBg: string
    highlightNodeBg: string
    hoverBg: string
  }
> = {
  dark: {
    text: '#e6e4d9',
    link: '#8fc4bb',
    linkHover: '#6fb3a9',
    codeBg: '#262623',
    codeFg: '#d8d6cb',
    highlightBg: '#4a3d1c',
    tableBorder: 'rgba(230, 228, 217, 0.24)',
    circleOpenBg: '#151513',
    highlightNodeBg: 'rgba(111, 179, 169, 0.14)',
    hoverBg: 'rgba(111, 179, 169, 0.13)',
  },
  light: {
    text: '#100f0f',
    link: '#1d6b64',
    linkHover: '#24837b',
    codeBg: '#f0eee2',
    codeFg: '#4b4a46',
    highlightBg: '#f5e6b3',
    tableBorder: 'rgba(16, 15, 15, 0.18)',
    circleOpenBg: '#fbfaf2',
    highlightNodeBg: 'rgba(36, 131, 123, 0.1)',
    hoverBg: 'rgba(36, 131, 123, 0.09)',
  },
}

/**
 * 跟随正文松烟 / 宣纸配色，写进 SVG 自己的 `<style>`，离线打开也有颜色。
 *
 * 内联 SVG 的 `<style>` 会作用于整张页面；每张图带自己的唯一 class，
 * 否则同文档里后插入的图会覆盖前一张图的 maxWidth / 主题变量，导致标签换行后压线。
 */
function markmapThemeCss(theme: MarkmapTheme, maxWidth: number, id: string) {
  const c = TEXT_COLORS[theme]
  return `
.markmap.${id} {
  --markmap-max-width: ${maxWidth > 0 ? maxWidth : 9999}px;
  --markmap-a-color: ${c.link};
  --markmap-a-hover-color: ${c.linkHover};
  --markmap-code-bg: ${c.codeBg};
  --markmap-code-color: ${c.codeFg};
  --markmap-highlight-bg: ${c.highlightBg};
  --markmap-table-border: 1px solid ${c.tableBorder};
  --markmap-font: 500 15px/1.6 ${FONT};
  --markmap-circle-open-bg: ${c.circleOpenBg};
  --markmap-text-color: ${c.text};
  --markmap-highlight-node-bg: ${c.highlightNodeBg};
  --markmap-hover-bg: ${c.hoverBg};
}
.markmap-foreign>div>div { padding: 1px 4px; border-radius: 4px; }
.markmap-foreign a { text-decoration: none; }
.markmap-foreign a:hover { text-decoration: underline; }
.markmap-foreign code { font-family: ${MONO_FONT}, monospace; border-radius: 3px; }
.markmap-foreign pre { padding: 4px 6px; border-radius: 4px; background: var(--markmap-code-bg); }
.markmap-node>circle { cursor: pointer; }
.markmap-node:has(> circle) { cursor: pointer; }
.markmap-node:has(> circle):hover .markmap-foreign>div>div { background: var(--markmap-hover-bg); }
`
}

let libsPromise: Promise<{
  view: typeof import('markmap-view')
  lib: typeof import('markmap-lib')
}> | null = null

let transformer: Transformer | null = null
let queue: Promise<unknown> = Promise.resolve()
let counter = 0

function loadMarkmapLibs() {
  if (!libsPromise) {
    libsPromise = Promise.all([import('markmap-lib'), import('markmap-view')])
      .then(([lib, view]) => {
        transformer = new lib.Transformer()
        return { lib, view }
      })
      .catch((error) => {
        libsPromise = null
        throw error
      })
  }
  return libsPromise
}

/** 空闲时预热 markmap-lib / markmap-view；首次插入思维导图不必等分包下载。 */
export function preloadMarkmap() {
  void loadMarkmapLibs()
}

function normalizeSource(code: string) {
  return code.replace(/\r\n?/g, '\n').trim()
}

function parseMarkmapView(view?: string): MarkmapViewState {
  if (!view) return {}
  try {
    const parsed = JSON.parse(view) as { level?: unknown; collapsed?: unknown }
    const level =
      typeof parsed.level === 'number' && Number.isFinite(parsed.level)
        ? Math.max(0, Math.floor(parsed.level))
        : undefined
    const collapsed = Array.isArray(parsed.collapsed)
      ? parsed.collapsed.filter((item): item is string => typeof item === 'string' && item.length > 0)
      : undefined
    return { level, collapsed }
  } catch {
    return {}
  }
}

function serializeMarkmapView(level: number, collapsed: Set<string>) {
  return JSON.stringify({ level, collapsed: Array.from(collapsed) })
}

function nextFrame() {
  return new Promise<void>((resolve) => {
    requestAnimationFrame(() => resolve())
  })
}

/**
 * Markmap 的布局和连线使用 d3 transition；即使 duration=0，属性也要等过渡调度跑完
 * 才落到 DOM 上。等节点都拿到最终 transform、foreignObject 不再透明再序列化。
 */
async function settleMarkmap(svg: SVGSVGElement) {
  for (let frame = 0; frame < SETTLE_FRAMES; frame += 1) {
    await nextFrame()
    const nodes = Array.from(svg.querySelectorAll<SVGGElement>('g.markmap-node'))
    if (!nodes.length) continue
    const pending = nodes.some((node) => {
      if (!node.getAttribute('transform')) return true
      const foreign = node.querySelector<SVGForeignObjectElement>('foreignObject')
      return Boolean(foreign && foreign.style.opacity === '0')
    })
    if (!pending) {
      // 再留一帧给和节点同时启动的连线 / 圆圈过渡
      await nextFrame()
      return
    }
  }
}

function safeMaxWidth(value: unknown) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return DEFAULT_MAX_WIDTH
  if (value <= 0) return 0
  return Math.min(1200, Math.max(160, Math.round(value)))
}

/**
 * 把 Markdown 源码渲染成独立 SVG。
 *
 * 返回的是静态快照：内嵌样式、viewBox、foreignObject 标签都在里面，
 * 可以缓存、直接塞进正文、放入灯箱或导出成文件。
 */
export function renderMarkmap(
  code: string,
  theme: MarkmapTheme = 'dark',
  viewJson?: string
): Promise<MarkmapRenderResult> {
  const task = async (): Promise<MarkmapRenderResult> => {
    const source = normalizeSource(code)
    if (!source) return { svg: '', error: '思维导图内容为空' }

    let host: HTMLDivElement | null = null
    let instance: InstanceType<typeof import('markmap-view').Markmap> | null = null
    try {
      const { view } = await loadMarkmapLibs()
      if (!transformer) throw new Error('思维导图解析器尚未就绪')

      const result = transformer.transform(source)
      const data = result.root
      if (!data || (!data.content && !(data.children && data.children.length))) {
        return { svg: '', error: '没有可显示的思维导图节点' }
      }

      const derivedBase = view.deriveOptions({
        color: PALETTES[theme],
        colorFreezeLevel: 2,
        lineWidth: [1.6, 3, 2],
        maxWidth: DEFAULT_MAX_WIDTH,
        paddingX: 10,
        spacingHorizontal: 54,
        spacingVertical: 8,
        initialExpandLevel: -1,
      } satisfies Partial<IMarkmapJSONOptions>)

      const frontmatterOptions = result.frontmatter?.markmap as Partial<IMarkmapJSONOptions> | undefined
      const derivedUser = frontmatterOptions ? view.deriveOptions(frontmatterOptions) : {}
      const rawWidth = derivedUser.maxWidth ?? derivedBase.maxWidth ?? DEFAULT_MAX_WIDTH
      const maxWidth = safeMaxWidth(rawWidth)
      const viewState = parseMarkmapView(viewJson)
      const hasExplicitLevel = viewState.level !== undefined
      const effectiveExpandLevel = hasExplicitLevel
        ? viewState.level && viewState.level > 0
          ? viewState.level
          : -1
        : (derivedUser.initialExpandLevel ?? derivedBase.initialExpandLevel ?? -1)

      // 外层尺寸 / 交互由 weft 自己接管：内联必须是静态快照，不能把滚轮吞在图里
      const options: Partial<IMarkmapOptions> = {
        ...derivedBase,
        ...derivedUser,
        ...(hasExplicitLevel ? { initialExpandLevel: effectiveExpandLevel } : {}),
        maxWidth,
        autoFit: false,
        duration: 0,
        zoom: false,
        pan: false,
        scrollForPan: false,
        embedGlobalCSS: true,
        style: (id) => markmapThemeCss(theme, maxWidth, id),
      }

      host = document.createElement('div')
      host.className = 'weft-markmap-measure'
      host.setAttribute('aria-hidden', 'true')
      host.style.cssText = `position:fixed;left:-12000px;top:0;width:${MEASURE_WIDTH}px;height:${MEASURE_HEIGHT}px;overflow:hidden;visibility:hidden;pointer-events:none`

      const probeId = `weft-markmap-${Date.now()}-${counter++}`
      const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
      svg.setAttribute('id', probeId)
      svg.setAttribute('width', String(MEASURE_WIDTH))
      svg.setAttribute('height', String(MEASURE_HEIGHT))
      host.appendChild(svg)
      document.body.appendChild(host)

      instance = new view.Markmap(svg, options)
      const markmap = instance
      await markmap.setData(data)

      let maxDepth = 1
      let folded = false
      const collapsedPaths = new Set(viewState.collapsed ?? [])
      const applyViewState = (node: NonNullable<typeof markmap.state.data>) => {
        const state = node.state
        if (state) maxDepth = Math.max(maxDepth, state.depth)
        const path = state?.path
        if (node.children?.length && path && collapsedPaths.has(path) && node.payload?.fold !== 1) {
          node.payload = { ...node.payload, fold: 1 }
          folded = true
        }
        node.children?.forEach((child) => applyViewState(child))
      }
      if (markmap.state.data) applyViewState(markmap.state.data)
      if (folded) await markmap.renderData()
      await settleMarkmap(svg)

      const rect = markmap.state.rect
      if (
        !rect ||
        !Number.isFinite(rect.x1) ||
        !Number.isFinite(rect.y1) ||
        !Number.isFinite(rect.x2) ||
        !Number.isFinite(rect.y2) ||
        rect.x2 - rect.x1 < 1 ||
        rect.y2 - rect.y1 < 1
      ) {
        throw new Error('无法计算思维导图布局')
      }

      // Markmap 把 maxWidth 写在 svg 的 inline style 上；挪进内嵌 CSS 后导出也能保留换行
      svg.style.removeProperty('--markmap-max-width')
      if (!svg.getAttribute('style')?.trim()) svg.removeAttribute('style')
      svg.removeAttribute('id')
      if (!svg.getAttribute('xmlns')) svg.setAttribute('xmlns', 'http://www.w3.org/2000/svg')

      const pad = VIEWBOX_PAD
      const x = Math.floor(rect.x1 - pad)
      const y = Math.floor(rect.y1 - pad)
      const w = Math.max(1, Math.ceil(rect.x2 - rect.x1 + pad * 2))
      const h = Math.max(1, Math.ceil(rect.y2 - rect.y1 + pad * 2))
      svg.setAttribute('viewBox', `${x} ${y} ${w} ${h}`)
      svg.setAttribute('width', String(w))
      svg.setAttribute('height', String(h))
      svg.setAttribute('preserveAspectRatio', 'xMidYMid meet')
      svg.setAttribute('role', 'img')
      svg.setAttribute('aria-label', '思维导图')
      const normalizedExpand =
        typeof effectiveExpandLevel === 'number' && effectiveExpandLevel > 0
          ? Math.floor(effectiveExpandLevel)
          : 0
      const displayLevel = normalizedExpand > 0 && normalizedExpand < maxDepth ? normalizedExpand : 0
      svg.setAttribute('data-depth-max', String(maxDepth))
      svg.setAttribute('data-expand-level', String(displayLevel))

      return { svg: svg.outerHTML }
    } catch (error) {
      return { svg: '', error: error instanceof Error ? error.message : String(error) }
    } finally {
      try {
        instance?.destroy()
      } catch {
        /* 渲染失败时清理可能也不完整，忽略 */
      }
      host?.remove()
    }
  }

  const result = queue.then(task, task)
  queue = result.catch(() => undefined)
  return result as Promise<MarkmapRenderResult>
}

/**
 * 导出单文件 SVG：补上 XML 声明 / 命名空间，去掉测量时遗留的样式，
 * viewBox 已经是紧框，只需把 width / height 落成固定像素，避免在浏览器外只剩一个小角。
 */
export function prepareMarkmapSvgForExport(svgMarkup: string): string | null {
  const raw = svgMarkup.trim()
  if (!raw || !raw.includes('<svg')) return null

  const host = document.createElement('div')
  host.setAttribute('aria-hidden', 'true')
  host.style.cssText = 'position:fixed;left:-12000px;top:0;width:0;height:0;overflow:hidden;pointer-events:none'
  host.innerHTML = raw
  const svg = host.querySelector('svg')
  if (!(svg instanceof SVGSVGElement)) {
    host.remove()
    return null
  }

  document.body.appendChild(host)
  try {
    if (!svg.getAttribute('xmlns')) svg.setAttribute('xmlns', 'http://www.w3.org/2000/svg')
    if (!svg.getAttribute('xmlns:xlink')) svg.setAttribute('xmlns:xlink', 'http://www.w3.org/1999/xlink')
    svg.setAttribute('preserveAspectRatio', 'xMidYMid meet')
    // 正文里的自适应样式（display:block / width:560px / height:auto）不属于导出文件
    svg.removeAttribute('style')
    const box = svg.viewBox.baseVal
    if (box.width > 0 && box.height > 0) {
      svg.setAttribute('width', String(Math.max(1, Math.round(box.width))))
      svg.setAttribute('height', String(Math.max(1, Math.round(box.height))))
    }
    const xml = new XMLSerializer().serializeToString(svg)
    return `<?xml version="1.0" encoding="UTF-8"?>\n${xml}`
  } finally {
    host.remove()
  }
}

interface MarkmapInteractionState {
  source: string
  level: number
  collapsed: Set<string>
}

const interactionStates = new WeakMap<HTMLElement, MarkmapInteractionState>()

/**
 * 给静态 Markmap 快照重新接上交互：
 * - 点击带圆点的节点折叠 / 展开，外层重新序列化 SVG，所以正文里仍然没有滚轮 / 拖拽监听
 * - 工具条「层级」下拉选择初始展示到第几层，之后仍可单独展开更深的分支
 */
function bindMarkmapInteractions(element: HTMLElement, ctx: VisualBlockBindContext) {
  const svg = element.querySelector('svg')
  if (!(svg instanceof SVGSVGElement)) return

  const maxDepth = Math.max(1, Math.min(100, Number(svg.getAttribute('data-depth-max')) || 1))
  const initialLevel = Math.max(0, Math.min(maxDepth, Number(svg.getAttribute('data-expand-level')) || 0))
  let state = interactionStates.get(element)
  if (!state || state.source !== ctx.source) {
    const saved = parseMarkmapView(element.dataset.weftView)
    const savedLevel =
      saved.level !== undefined && saved.level > 0 && saved.level <= maxDepth ? saved.level : 0
    const level = saved.level !== undefined ? savedLevel : initialLevel
    state = {
      source: ctx.source,
      level: level > 0 && level <= maxDepth ? level : 0,
      collapsed: new Set(saved.collapsed ?? []),
    }
    interactionStates.set(element, state)
  }
  if (state.level > maxDepth) state.level = 0

  const block = element.closest<HTMLElement>('.milkdown-code-block')
  const bar =
    block?.querySelector<HTMLElement>('.weft-mermaid__bar') ??
    element.querySelector<HTMLElement>('.weft-mermaid__bar')
  if (bar) {
    bar.querySelectorAll('.weft-markmap__level-wrap').forEach((node) => node.remove())
    const wrap = document.createElement('label')
    wrap.className = 'weft-markmap__level-wrap'
    wrap.title = '显示到第几层；点击带圆点的节点可单独折叠 / 展开'
    const caption = document.createElement('span')
    caption.className = 'weft-markmap__level-caption'
    caption.textContent = '层级'
    const select = document.createElement('select')
    select.className = 'weft-markmap__level'
    select.setAttribute('aria-label', '思维导图显示层级')
    for (let value = 0; value <= maxDepth; value += 1) {
      const option = document.createElement('option')
      option.value = String(value)
      option.textContent = value === 0 ? '全部层级' : `${value} 级`
      select.append(option)
    }
    select.value = String(state.level > 0 && state.level <= maxDepth ? state.level : 0)
    select.addEventListener('click', (event) => event.stopPropagation())
    select.addEventListener('mousedown', (event) => event.stopPropagation())
    select.addEventListener('change', () => {
      state!.level = Math.max(0, Math.min(maxDepth, Number(select.value) || 0))
      state!.collapsed.clear()
      ctx.rerender(serializeMarkmapView(state!.level, state!.collapsed))
    })
    wrap.append(caption, select)
    bar.insertBefore(wrap, bar.querySelector('[data-act="copy"]'))
  }

  let clickTimer = 0
  let pendingToggle: { path: string; depth: number } | null = null
  const applyToggle = (path: string, depth: number) => {
    if (state!.level > 0 && depth >= state!.level) {
      // 当前层级边界上的节点：展开下一层，并让层级下拉同步显示新的深度
      if (depth + 1 <= maxDepth) {
        state!.level = depth + 1
        state!.collapsed.delete(path)
        ctx.rerender(serializeMarkmapView(state!.level, state!.collapsed))
      }
      return
    }
    if (state!.collapsed.has(path)) state!.collapsed.delete(path)
    else state!.collapsed.add(path)
    ctx.rerender(serializeMarkmapView(state!.level, state!.collapsed))
  }

  const onClick = (event: MouseEvent) => {
    if (event.defaultPrevented) return
    const target = event.target instanceof Element ? event.target : null
    if (!target || target.closest('a')) return
    const node = target.closest<SVGGElement>('g.markmap-node')
    if (!node || !node.querySelector(':scope > circle')) return
    const path = node.getAttribute('data-path')
    if (!path) return
    const depth = Number(node.getAttribute('data-depth')) || 0

    event.preventDefault()
    event.stopPropagation()

    // 同一节点 240ms 内的第二下是双击（沿用「双击改源码」），不折叠
    if (pendingToggle && pendingToggle.path === path) {
      window.clearTimeout(clickTimer)
      clickTimer = 0
      pendingToggle = null
      return
    }
    if (pendingToggle) {
      window.clearTimeout(clickTimer)
      clickTimer = 0
      applyToggle(pendingToggle.path, pendingToggle.depth)
    }
    pendingToggle = { path, depth }
    clickTimer = window.setTimeout(() => {
      clickTimer = 0
      if (!svg.isConnected || !pendingToggle || pendingToggle.path !== path) {
        pendingToggle = null
        return
      }
      pendingToggle = null
      applyToggle(path, depth)
    }, 240)
  }
  svg.addEventListener('click', onClick)
}

registerVisualBlock({
  kind: 'markmap',
  className: 'weft-markmap',
  languages: ['markmap'],
  loadingText: '正在绘制思维导图…',
  errorTitle: '无法渲染思维导图',
  fit: { minFit: 0.78, overflowY: 'visible' },
  export: {
    baseName: 'mindmap',
    dialogTitle: '导出思维导图 SVG',
    doneToast: '已导出思维导图 SVG',
    downloadToast: '已开始下载思维导图 SVG',
    prepareSvg: prepareMarkmapSvgForExport,
  },
  render: (source, theme, view) => renderMarkmap(source, theme, view),
  bind: bindMarkmapInteractions,
})
