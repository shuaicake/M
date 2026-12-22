import type Mermaid from 'mermaid'
import katex from 'katex'
import { bridge, isDesktop } from './bridge'
import { useWeft } from '../store'
import { markSplitScrollMapDirty, markSplitScrollMapDirtyDebounced } from './split-scroll-map-events'
import { decodePayload, encodePayload } from './text'

type VisualBlockKind = 'mermaid' | 'formula'

type ResolvedTheme = 'dark' | 'light'
type MermaidApi = typeof Mermaid

const FONT = "'Segoe UI', 'Microsoft YaHei UI', 'PingFang SC', sans-serif"

/** 跟正文同一套松烟 / 宣纸：细青瓷边，浅底，不要默认的厚蓝块 */
const themes: Record<ResolvedTheme, Record<string, string>> = {
  dark: {
    background: 'transparent',
    primaryColor: '#1a1c1b',
    primaryTextColor: '#e6e4d9',
    primaryBorderColor: '#6fb3a9',
    secondaryColor: '#1e201c',
    secondaryTextColor: '#e6e4d9',
    secondaryBorderColor: '#a3b565',
    tertiaryColor: '#211e1c',
    tertiaryTextColor: '#e6e4d9',
    tertiaryBorderColor: '#d99a61',
    lineColor: '#8fc4bb',
    textColor: '#e6e4d9',
    mainBkg: '#1a1c1b',
    nodeBorder: '#6fb3a9',
    clusterBkg: '#141614',
    clusterBorder: '#3d6f68',
    edgeLabelBackground: '#151513',
    titleColor: '#e6e4d9',
    /**
     * ER 图的属性行是隔行铺底的，mermaid 的 base 主题里这两个变量默认是**白 / 浅灰**，
     * 不覆盖就会在深色底上出现一片白条 + 浅色字（等于看不见）。必须显式给深色值。
     */
    attributeBackgroundColorOdd: '#1b1d1c',
    attributeBackgroundColorEven: '#222523',
    fontSize: '15px',
    fontFamily: FONT,
  },
  light: {
    background: 'transparent',
    primaryColor: '#fbfaf2',
    primaryTextColor: '#100f0f',
    primaryBorderColor: '#24837b',
    secondaryColor: '#f4f2e8',
    secondaryTextColor: '#100f0f',
    secondaryBorderColor: '#66800b',
    tertiaryColor: '#f7f3ea',
    tertiaryTextColor: '#100f0f',
    tertiaryBorderColor: '#bc5215',
    lineColor: '#1d6b64',
    textColor: '#100f0f',
    mainBkg: '#fbfaf2',
    nodeBorder: '#24837b',
    clusterBkg: '#f4f2e8',
    clusterBorder: '#8fb3ad',
    edgeLabelBackground: '#fbfaf2',
    titleColor: '#100f0f',
    attributeBackgroundColorOdd: '#fbfaf2',
    attributeBackgroundColorEven: '#f1eee1',
    fontSize: '15px',
    fontFamily: FONT,
  },
}

/** ER 图属性行的隔行底色：奇数行必须压暗，否则深色主题下是近白色块 + 浅色字 */
const ER_ROW_FILL: Record<ResolvedTheme, { odd: string; even: string }> = {
  dark: { odd: '#1b1d1c', even: '#222523' },
  light: { odd: '#fbfaf2', even: '#f1eee1' },
}

/**
 * 注进 mermaid 生成的 SVG 里的样式。
 *
 * `themeVariables` 那套只对有对应变量的图种生效；ER 图的属性行是渲染器直接把颜色写进
 * `<path fill="...">` 的，v11 上 `attributeBackgroundColorOdd/Even` 覆盖不到它 ——
 * 深色主题下奇数行会保持主题默认的近白色，而文字又是浅色，整行等于看不见。
 * 呈现属性（fill="..."）的优先级低于任何 CSS 规则，所以这里用选择器 + !important 兜住。
 */
function themeCss(theme: ResolvedTheme) {
  const er = ER_ROW_FILL[theme]
  return `
.node rect, .node circle, .node ellipse, .node polygon, .node path { stroke-width: 1.25px; }
.edgePath .path, .flowchart-link { stroke-width: 1.25px; }
.label, .nodeLabel, .edgeLabel { font-weight: 500; }
.row-rect-odd > path { fill: ${er.odd} !important; }
.row-rect-even > path { fill: ${er.even} !important; }
`
}

let currentTheme: ResolvedTheme = 'dark'
let generation = 0
let counter = 0
let queue: Promise<unknown> = Promise.resolve()
let api: MermaidApi | null = null
let pendingLoad: Promise<MermaidApi> | null = null

function configure(instance: MermaidApi, theme: ResolvedTheme) {
  instance.initialize({
    startOnLoad: false,
    securityLevel: 'loose',
    theme: 'base',
    fontFamily: FONT,
    themeVariables: themes[theme],
    themeCSS: themeCss(theme),
    flowchart: { htmlLabels: true, curve: 'basis', padding: 16, nodeSpacing: 40, rankSpacing: 48 },
    sequence: { mirrorActors: false, actorMargin: 44 },
    er: { layoutDirection: 'TB' },
    gantt: { fontSize: 13 },
  })
}

function loadMermaid(): Promise<MermaidApi> {
  if (api) return Promise.resolve(api)
  if (!pendingLoad) {
    pendingLoad = import('mermaid').then((mod) => {
      api = mod.default
      configure(api, currentTheme)
      return api
    })
  }
  return pendingLoad
}

/** 空闲时提前载入 mermaid，避免第一次插入图表时卡顿。 */
export function preloadMermaid() {
  void loadMermaid()
}

export function setMermaidTheme(theme: ResolvedTheme) {
  if (theme === currentTheme) return
  currentTheme = theme
  generation += 1
  if (api) configure(api, theme)
}

function normalize(code: string) {
  return code.replace(/\r\n/g, '\n').trim()
}

const visualInnerCache = new Map<string, string>()

/**
 * 记录每张图「渲染完成后的容器高度」。
 * 重新打开文档时，mermaid 要等异步渲染（~0.4s）；这段时间里块只有 loading 壳的 80px，
 * 完成瞬间高度跳到 250~350px，下方内容整体被顶下去（用户看到的「抖动」）。
 * 拿到上次的高度后，loading 阶段就先把块撑到那个高度，完成时高度不再变化。
 */
const visualHeightCache = new Map<string, number>()

function visualCacheKey(kind: VisualBlockKind, source: string) {
  return `${kind}:${normalize(source)}`
}

function rememberVisualInner(kind: VisualBlockKind, source: string, innerHtml: string) {
  if (!innerHtml.trim()) return
  visualInnerCache.set(visualCacheKey(kind, source), innerHtml)
}

function peekVisualInner(kind: VisualBlockKind, source: string) {
  return visualInnerCache.get(visualCacheKey(kind, source)) ?? null
}

function rememberVisualHeight(kind: VisualBlockKind, source: string, element: HTMLElement) {
  const key = visualCacheKey(kind, source)
  const last = visualHeightCache.get(key) ?? 0
  const current = Math.round(element.getBoundingClientRect().height)
  if (current > 0) visualHeightCache.set(key, current)
  else if (last > 0) visualHeightCache.set(key, last)
}

function peekVisualHeight(kind: VisualBlockKind, source: string) {
  return visualHeightCache.get(visualCacheKey(kind, source)) ?? null
}

/** 没有缓存时的兜底高度：单行 loading 壳 + 一点余量，避免完全塌陷 */
const VISUAL_LOADING_FALLBACK_HEIGHT = 160

/** loading 阶段把容器撑到上次完成高度：完成时高度不再跳 */
function holdVisualHeight(element: HTMLElement, kind: VisualBlockKind, source: string) {
  const cached = peekVisualHeight(kind, source)
  const height = cached ?? VISUAL_LOADING_FALLBACK_HEIGHT
  if (height > 0) element.style.minHeight = `${height}px`
}

function markScrollMapAfterVisualPaint(element: HTMLElement) {
  if (element.closest('.editor-scroll.is-split-pane, .source-pane--prose')) {
    markSplitScrollMapDirtyDebounced()
    return
  }
  markSplitScrollMapDirty()
}

const loadingShell = '<div class="weft-mermaid-loading">正在绘制图表…</div>'

const VISUAL_CODE_LANGS = new Set(['mermaid', 'mmd', 'latex', 'tex', 'math'])

function isVisualBlockLanguage(language: string): boolean {
  const lang = language.trim().toLowerCase()
  return VISUAL_CODE_LANGS.has(lang)
}

function readCodeBlockLanguage(block: HTMLElement): string {
  const btn = block.querySelector('.language-button')
  if (!btn) return ''
  const clone = btn.cloneNode(true) as HTMLElement
  clone.querySelectorAll('.expand-icon, svg, .icon').forEach((el) => el.remove())
  return clone.textContent?.trim() ?? ''
}

export function isWeftVisualCodeBlock(block: HTMLElement): boolean {
  if (block.querySelector('.weft-mermaid, .weft-formula')) return true
  return isVisualBlockLanguage(readCodeBlockLanguage(block))
}

/**
 * Crepe renderPreview：尽量直接输出终态 HTML，避免 replaceAll 后先闪「加载中」再异步重绘。
 */
export function initialVisualPreviewShell(language: string, content: string): string | null {
  const lang = language.trim().toLowerCase()
  const payload = encodePayload(content)

  if (lang === 'latex' || lang === 'tex' || lang === 'math') {
    try {
      const body = katex.renderToString(content, { throwOnError: true, displayMode: true, strict: 'ignore' })
      rememberVisualInner('formula', content, body)
      return `<div class="weft-formula" data-src="${payload}" data-state="ready">${body}</div>`
    } catch {
      return `<div class="weft-formula" data-src="${payload}">${loadingShell}</div>`
    }
  }

  if (lang === 'mermaid' || lang === 'mmd') {
    const cached = peekVisualInner('mermaid', content)
    if (cached) {
      return `<div class="weft-mermaid" data-src="${payload}" data-state="ready">${cached}</div>`
    }
    return `<div class="weft-mermaid" data-src="${payload}">${loadingShell}</div>`
  }

  return null
}

export function renderMermaid(code: string): Promise<{ svg: string; error?: string }> {
  const task = async () => {
    const id = `weft-mermaid-${Date.now()}-${counter++}`
    try {
      const instance = await loadMermaid()
      const { svg } = await instance.render(id, normalize(code))
      return { svg }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      return { svg: '', error: message }
    } finally {
      document.getElementById(`d${id}`)?.remove()
      document.getElementById(id)?.remove()
    }
  }
  const result = queue.then(task, task)
  queue = result.catch(() => undefined)
  return result as Promise<{ svg: string; error?: string }>
}

const LIGHTBOX_ID = 'weft-diagram-lightbox'

type ViewBox = { x: number; y: number; w: number; h: number }

/** 读 Mermaid 导出的 SVG 视口（矢量坐标系） */
function readViewBox(svgEl: SVGSVGElement): ViewBox {
  const vb = svgEl.viewBox.baseVal
  if (vb.width > 0 && vb.height > 0) {
    return { x: vb.x, y: vb.y, w: vb.width, h: vb.height }
  }
  const w = Number.parseFloat(svgEl.getAttribute('width') || '0') || svgEl.getBoundingClientRect().width || 1
  const h = Number.parseFloat(svgEl.getAttribute('height') || '0') || svgEl.getBoundingClientRect().height || 1
  return { x: 0, y: 0, w, h }
}

function writeViewBox(svgEl: SVGSVGElement, box: ViewBox) {
  svgEl.setAttribute('viewBox', `${box.x} ${box.y} ${box.w} ${box.h}`)
}

function isDecorativeLifeline(el: Element): boolean {
  if (!(el instanceof SVGLineElement)) return false
  if (el.classList.contains('actor-line')) return true
  const y1 = Number.parseFloat(el.getAttribute('y1') || '0')
  const y2 = Number.parseFloat(el.getAttribute('y2') || '0')
  const x1 = Number.parseFloat(el.getAttribute('x1') || '0')
  const x2 = Number.parseFloat(el.getAttribute('x2') || '0')
  return Math.abs(x1 - x2) < 1 && y2 - y1 > 400
}

/** 合并可见图形外框（可跳过装饰性生命线，时序图 y2≈2000 会把滚动条撑爆） */
function unionGraphicBounds(
  svgEl: SVGSVGElement,
  pad: number,
  skip?: (el: Element) => boolean
): ViewBox | null {
  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  let n = 0
  svgEl.querySelectorAll('line, path, rect, circle, ellipse, polygon, polyline, text, foreignObject').forEach((node) => {
    if (skip?.(node)) return
    if (!(node instanceof SVGGraphicsElement)) return
    if (node === svgEl) return
    try {
      const b = node.getBBox()
      if (b.width < 0.5 && b.height < 0.5) return
      minX = Math.min(minX, b.x)
      minY = Math.min(minY, b.y)
      maxX = Math.max(maxX, b.x + b.width)
      maxY = Math.max(maxY, b.y + b.height)
      n += 1
    } catch {
      /* getBBox 在隐藏节点上可能失败 */
    }
  })
  if (n === 0 || !Number.isFinite(minX)) return null
  return { x: minX - pad, y: minY - pad, w: maxX - minX + pad * 2, h: maxY - minY + pad * 2 }
}

/** 按实际图形裁紧 viewBox，避免 Mermaid 留白过大导致「看不清 / 像被裁切」 */
function tightenSvgViewBox(svgEl: SVGSVGElement, pad = 16): ViewBox {
  const isSequence = Boolean(svgEl.querySelector('line.actor-line, .actor-line'))
  const flowRoot = svgEl.querySelector(
    'g.root, g.flowchart, g[id^="flowchart"], g[id^="graph"]'
  )

  let flowBox: ViewBox | null = null
  if (!isSequence && flowRoot instanceof SVGGraphicsElement) {
    try {
      const b = flowRoot.getBBox()
      if (b.width > 1 && b.height > 1) {
        flowBox = {
          x: b.x - pad,
          y: b.y - pad,
          w: b.width + pad * 2,
          h: b.height + pad * 2,
        }
      }
    } catch {
      /* 忽略 */
    }
  }

  const unionAllEarly = !isSequence ? unionGraphicBounds(svgEl, pad) : null
  if (flowBox && unionAllEarly && unionAllEarly.w > 1 && unionAllEarly.h > 1) {
    if (
      unionAllEarly.w > flowBox.w * 1.04 ||
      unionAllEarly.h > flowBox.h * 1.04 ||
      unionAllEarly.w * unionAllEarly.h > flowBox.w * flowBox.h * 1.12
    ) {
      return unionAllEarly
    }
    return flowBox
  }
  if (flowBox) return flowBox

  if (isSequence) {
    const seq = unionGraphicBounds(svgEl, pad, isDecorativeLifeline)
    if (seq && seq.w > 1 && seq.h > 1) return seq
  }

  const unionAll = unionGraphicBounds(svgEl, pad)
  if (unionAll && unionAll.w > 1 && unionAll.h > 1) return unionAll

  const selectors = [
    'g.root',
    'g.flowchart',
    'g[id^="flowchart"]',
    'g.sequence',
    'g[id^="sequence"]',
    'g.actor',
    'g.nodes',
    'g.edgePaths',
    'g.cluster',
  ]
  for (const sel of selectors) {
    const graphics = svgEl.querySelector(sel)
    if (!(graphics instanceof SVGGraphicsElement)) continue
    try {
      const b = graphics.getBBox()
      if (b.width > 1 && b.height > 1) {
        return {
          x: b.x - pad,
          y: b.y - pad,
          w: b.width + pad * 2,
          h: b.height + pad * 2,
        }
      }
    } catch {
      /* 忽略 */
    }
  }
  try {
    const b = svgEl.getBBox()
    if (b.width > 1 && b.height > 1) {
      return {
        x: b.x - pad,
        y: b.y - pad,
        w: b.width + pad * 2,
        h: b.height + pad * 2,
      }
    }
  } catch {
    /* getBBox 在个别环境下会失败 */
  }
  return readViewBox(svgEl)
}

/**
 * 屏幕上测量真实占位：getBoundingClientRect 会把祖先 transform、foreignObject
 * 内容和描边都算进来，比 getBBox 更接近实际可见范围，收紧 viewBox 时不易切边。
 */
function measureSvgInkBox(svgEl: SVGSVGElement, pad: number): ViewBox | null {
  const root = svgEl.getBoundingClientRect()
  if (root.width < 1 || root.height < 1) return null
  const vb = readViewBox(svgEl)
  if (!(vb.w > 0) || !(vb.h > 0)) return null
  // preserveAspectRatio 默认 xMidYMid meet：等比缩放后居中，含留边
  const s = Math.min(root.width / vb.w, root.height / vb.h)
  if (!(s > 0)) return null
  const ox = root.left + (root.width - vb.w * s) / 2
  const oy = root.top + (root.height - vb.h * s) / 2
  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  let n = 0
  svgEl
    .querySelectorAll<SVGGraphicsElement>(
      'line, path, rect, circle, ellipse, polygon, polyline, text, foreignObject, image'
    )
    .forEach((node) => {
      // 时序图的生命线会画到 2000+，会把外框撑爆
      if (isDecorativeLifeline(node)) return
      const r = node.getBoundingClientRect()
      if (r.width < 0.5 && r.height < 0.5) return
      const x = vb.x + (r.left - ox) / s
      const y = vb.y + (r.top - oy) / s
      minX = Math.min(minX, x)
      minY = Math.min(minY, y)
      maxX = Math.max(maxX, x + r.width / s)
      maxY = Math.max(maxY, y + r.height / s)
      n += 1
    })
  if (n === 0 || !Number.isFinite(minX)) return null
  const box = { x: minX - pad, y: minY - pad, w: maxX - minX + pad * 2, h: maxY - minY + pad * 2 }
  return box.w > 1 && box.h > 1 ? box : null
}

/** 优先用屏幕实测框，测不到（隐藏/离屏导出）再退回 getBBox 方案 */
function measureVisualBox(svgEl: SVGSVGElement, pad: number): ViewBox {
  return measureSvgInkBox(svgEl, pad) ?? tightenSvgViewBox(svgEl, pad)
}

/** 高瘦图优先按宽度铺满，避免「适应高度」把图压成中间一根细线 */
function mermaidAspectTall(box: ViewBox) {
  const ar = box.w / Math.max(box.h, 1)
  return ar < 0.62 || box.h / Math.max(box.w, 1) > 1.65
}

function computeMermaidFitPixels(box: ViewBox, maxW: number, maxH: number) {
  const ar = box.w / Math.max(box.h, 1)
  if (mermaidAspectTall(box)) {
    const w = maxW
    const h = maxW / ar
    return { w: Math.round(w), h: Math.round(h) }
  }
  let w = maxW
  let h = maxW / ar
  if (h > maxH) {
    h = maxH
    w = h * ar
  }
  return { w: Math.round(w), h: Math.round(h) }
}

/** 宽图最多压到 72%，再宽就让块内横向滚动，避免字被缩糊 */
const INLINE_MIN_FIT = 0.72

/** 正文预览：紧 viewBox + 容器全宽展示（宽图保底可读，高图可竖滚） */
function fitMermaidSvgInPreview(svgEl: SVGSVGElement) {
  const host = svgEl.closest('.weft-mermaid')
  if (!(host instanceof HTMLElement)) return
  const cw = host.clientWidth
  // 分屏/折叠时面板还没布局，测出来的是错的，等下一帧再试
  if (cw < 40) {
    const tries = Number(svgEl.dataset.weftFitTries || '0')
    if (tries < 30) {
      svgEl.dataset.weftFitTries = String(tries + 1)
      requestAnimationFrame(() => {
        if (svgEl.isConnected) fitMermaidSvgInPreview(svgEl)
      })
    } else {
      host.dataset.weftFit = '1'
    }
    return
  }
  delete svgEl.dataset.weftFitTries

  const box = measureVisualBox(svgEl, 16)
  writeViewBox(svgEl, box)
  svgEl.removeAttribute('width')
  svgEl.removeAttribute('height')
  svgEl.style.display = 'block'
  svgEl.style.maxWidth = 'none'
  svgEl.style.maxHeight = 'none'
  svgEl.style.margin = '0'
  svgEl.style.verticalAlign = 'top'
  svgEl.style.height = 'auto'
  // 与 Mermaid 自身 useMaxWidth 一致：只缩不放，绝不放得比画出来的还大。
  // 原图比正文窄 → 原尺寸居中；略宽 → 缩到容器宽；过宽 → 保底 72% 再横向滚动。
  const natural = Math.max(1, Math.round(box.w))
  const width = Math.max(Math.min(cw, natural), Math.round(box.w * INLINE_MIN_FIT))
  const scrolls = width > cw
  svgEl.style.width = `${width}px`
  svgEl.style.margin = scrolls ? '0' : '0 auto'

  host.style.width = '100%'
  host.style.maxWidth = '100%'
  host.style.alignSelf = 'stretch'
  host.style.overflowX = scrolls ? 'auto' : 'hidden'
  host.style.overflowY = 'auto'
  host.style.minHeight = '0'
  host.style.height = 'auto'
  host.dataset.weftFit = '1'
}

/** 缓存/首屏已带 svg 时也要立刻 fit，否则会先闪 Mermaid 原始像素尺寸 */
function ensureMermaidPreviewFit(element: HTMLElement) {
  const svgEl = element.querySelector('svg')
  if (!(svgEl instanceof SVGSVGElement)) return
  fitMermaidSvgInPreview(svgEl)
  requestAnimationFrame(() => {
    if (!element.isConnected) return
    const again = element.querySelector('svg')
    if (again instanceof SVGSVGElement) fitMermaidSvgInPreview(again)
    // 字体晚到会改变换行宽度，就绪后再量一次，避免按回退字体收紧后切边
    if (document.fonts && document.fonts.status !== 'loaded') {
      void document.fonts.ready.then(() => {
        if (!element.isConnected) return
        const later = element.querySelector('svg')
        if (later instanceof SVGSVGElement) fitMermaidSvgInPreview(later)
      })
    }
  })
}

const LIGHTBOX_MIN_SCALE = 0.1
const LIGHTBOX_MAX_SCALE = 10

function openLightbox(svg: string, source: string) {
  document.getElementById(LIGHTBOX_ID)?.remove()
  const overlay = document.createElement('div')
  overlay.id = LIGHTBOX_ID
  overlay.className = 'weft-lightbox'
  overlay.innerHTML = `
    <div class="weft-lightbox__viewport">
      <div class="weft-lightbox__stage">${svg}</div>
    </div>
    <div class="weft-lightbox__dock">
      <div class="weft-lightbox__bar">
        <div class="weft-lightbox__zoom-group" role="group" aria-label="缩放">
          <button type="button" data-act="out" title="缩小" aria-label="缩小">−</button>
          <span class="weft-lightbox__zoom">100%</span>
          <button type="button" data-act="in" title="放大" aria-label="放大">+</button>
        </div>
        <button type="button" data-act="reset" class="weft-lightbox__chip">适应窗口</button>
        <p class="weft-lightbox__hint">
          <span data-hint="zoom"><kbd>滚轮</kbd>缩放</span>
          <span data-hint="ctrl"><kbd>Ctrl</kbd>+滚轮上下</span>
          <span data-hint="shift"><kbd>Shift</kbd>+滚轮左右</span>
          <span data-hint="drag">拖拽平移</span>
          <span class="weft-lightbox__hint-esc" data-hint="esc"><kbd>Esc</kbd>关闭</span>
        </p>
        <button type="button" data-act="close" class="weft-lightbox__close" title="关闭" aria-label="关闭">×</button>
      </div>
    </div>`
  document.body.appendChild(overlay)
  const viewport = overlay.querySelector('.weft-lightbox__viewport') as HTMLDivElement
  const stage = overlay.querySelector('.weft-lightbox__stage') as HTMLDivElement
  const label = overlay.querySelector('.weft-lightbox__zoom') as HTMLSpanElement
  const svgEl = stage.querySelector('svg')
  if (!(svgEl instanceof SVGSVGElement)) return

  svgEl.removeAttribute('style')
  svgEl.setAttribute('preserveAspectRatio', 'xMidYMid meet')

  let viewBox: ViewBox = readViewBox(svgEl)
  let baseW = 640
  let baseH = 480
  let scale = 1
  let scaleTarget = 1
  let tx = 0
  let ty = 0
  let txTarget = 0
  let tyTarget = 0
  let panRaf = 0
  let zoomRaf = 0
  /** 缩放锚点：相对视口左上角 */
  let pointer = { x: 0, y: 0 }

  /** 鼠标一格 ±10%；触控板小步长按比例，但单次仍不超过 10% */
  const ZOOM_WHEEL_STEP = 0.1
  const ZOOM_WHEEL_GAIN = 0.00035
  const ZOOM_SMOOTH = 0.14
  const PAN_SMOOTH = 0.22
  const ZOOM_BTN_FACTOR = 1.1

  const clampScale = (s: number) => Math.min(LIGHTBOX_MAX_SCALE, Math.max(LIGHTBOX_MIN_SCALE, s))

  const viewportSize = () => ({ w: viewport.clientWidth, h: viewport.clientHeight })

  const localPoint = (clientX: number, clientY: number) => {
    const vr = viewport.getBoundingClientRect()
    return { x: clientX - vr.left, y: clientY - vr.top }
  }

  const wheelDeltaPixels = (event: WheelEvent) => {
    if (event.deltaMode === 1) return event.deltaY * 18
    if (event.deltaMode === 2) return event.deltaY * viewport.clientHeight
    return event.deltaY
  }

  const wheelDeltaX = (event: WheelEvent) => {
    if (event.deltaMode === 1) return event.deltaX * 18
    if (event.deltaMode === 2) return event.deltaX * viewport.clientWidth
    return event.deltaX
  }

  const syncLabel = () => {
    const pct = Math.min(1000, Math.max(10, Math.round(scale * 100)))
    label.textContent = `${pct}%`
  }

  /** 缩放靠改 SVG 实际像素尺寸实现（矢量重绘），只有平移走 transform，放大不糊 */
  const applySize = () => {
    svgEl.style.width = `${baseW * scale}px`
    svgEl.style.height = `${baseH * scale}px`
    syncLabel()
  }

  const applyTransform = () => {
    stage.style.transform = `translate3d(${tx}px, ${ty}px, 0)`
  }

  const applyView = () => {
    applySize()
    applyTransform()
  }

  /** 平移边界：图比视口小时整图留在视口内，比视口大时最多拖到边缘 */
  const clampPanValues = (x: number, y: number) => {
    const { w: vw, h: vh } = viewportSize()
    const w = baseW * scale
    const h = baseH * scale
    const nx = w <= vw ? Math.min(Math.max(x, 0), vw - w) : Math.min(Math.max(x, vw - w), 0)
    const ny = h <= vh ? Math.min(Math.max(y, 0), vh - h) : Math.min(Math.max(y, vh - h), 0)
    return { x: nx, y: ny }
  }

  const clampPan = () => {
    const p = clampPanValues(tx, ty)
    tx = p.x
    ty = p.y
  }

  const stopZoomAnim = () => {
    if (!zoomRaf) return
    cancelAnimationFrame(zoomRaf)
    zoomRaf = 0
  }

  const stopPanAnim = () => {
    if (!panRaf) return
    cancelAnimationFrame(panRaf)
    panRaf = 0
  }

  /** 滚轮平移缓动追目标值：滚轮负责累加目标，rAF 负责平滑逼近 */
  const runPanAnim = () => {
    if (panRaf) return
    const tick = () => {
      const dx = txTarget - tx
      const dy = tyTarget - ty
      if (Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5) {
        tx = txTarget
        ty = tyTarget
        applyTransform()
        panRaf = 0
        return
      }
      tx += dx * PAN_SMOOTH
      ty += dy * PAN_SMOOTH
      applyTransform()
      panRaf = requestAnimationFrame(tick)
    }
    panRaf = requestAnimationFrame(tick)
  }

  const panBy = (dx: number, dy: number) => {
    stopZoomAnim()
    scaleTarget = scale
    const p = clampPanValues(txTarget - dx, tyTarget - dy)
    txTarget = p.x
    tyTarget = p.y
    runPanAnim()
  }

  /** 以视口内某点为锚缩放：t' = p - (p - t) * k，图比视口大或小都严格跟手 */
  const zoomTo = (nextScale: number, px: number, py: number) => {
    const next = clampScale(nextScale)
    if (Math.abs(next - scale) < 1e-6) return
    stopPanAnim()
    const k = next / scale
    tx = px - (px - tx) * k
    ty = py - (py - ty) * k
    scale = next
    clampPan()
    txTarget = tx
    tyTarget = ty
    applyView()
  }

  const runZoomAnim = () => {
    if (zoomRaf) return
    const tick = () => {
      const diff = scaleTarget - scale
      if (Math.abs(diff) < 0.002) {
        if (Math.abs(scaleTarget - scale) > 1e-4) zoomTo(scaleTarget, pointer.x, pointer.y)
        zoomRaf = 0
        return
      }
      zoomTo(scale + diff * ZOOM_SMOOTH, pointer.x, pointer.y)
      zoomRaf = requestAnimationFrame(tick)
    }
    zoomRaf = requestAnimationFrame(tick)
  }

  const wheelZoomFactor = (dy: number) => {
    const cap = Math.log(1 + ZOOM_WHEEL_STEP)
    if (Math.abs(dy) >= 48) {
      return Math.exp(dy > 0 ? -cap : cap)
    }
    let logF = -dy * ZOOM_WHEEL_GAIN
    logF = Math.max(-cap, Math.min(cap, logF))
    return Math.exp(logF)
  }

  const bumpZoomTarget = (factor: number, px: number, py: number) => {
    stopPanAnim()
    txTarget = tx
    tyTarget = ty
    pointer = { x: px, y: py }
    scaleTarget = clampScale(scaleTarget * factor)
    runZoomAnim()
  }

  const layoutFit = () => {
    stopZoomAnim()
    stopPanAnim()
    const { w: vw, h: vh } = viewportSize()
    // 先按 1:1 像素渲染再测量，避免小尺寸下亚像素舍入把外框量小
    const initial = readViewBox(svgEl)
    const iw = Math.max(1, Math.round(initial.w))
    const ih = Math.max(1, Math.round(initial.h))
    svgEl.setAttribute('width', String(iw))
    svgEl.setAttribute('height', String(ih))
    svgEl.style.width = `${iw}px`
    svgEl.style.height = `${ih}px`
    viewBox = measureVisualBox(svgEl, 22)
    writeViewBox(svgEl, viewBox)
    const fit = computeMermaidFitPixels(viewBox, Math.max(160, vw - 64), Math.max(160, vh - 64))
    baseW = fit.w
    baseH = fit.h
    svgEl.setAttribute('preserveAspectRatio', 'xMidYMid meet')
    svgEl.setAttribute('width', String(baseW))
    svgEl.setAttribute('height', String(baseH))
    svgEl.style.display = 'block'
    svgEl.style.width = `${baseW}px`
    svgEl.style.height = `${baseH}px`
    svgEl.style.maxWidth = 'none'
    svgEl.style.maxHeight = 'none'
    svgEl.style.margin = '0'
    scale = 1
    scaleTarget = 1
    tx = (vw - baseW) / 2
    ty = (vh - baseH) / 2
    txTarget = tx
    tyTarget = ty
    applyView()
  }

  const resetView = () => {
    layoutFit()
  }

  const onWheel = (event: WheelEvent) => {
    event.preventDefault()
    const dy = wheelDeltaPixels(event)
    // 左右平移：Shift（Windows 通用）或 Alt
    if (event.shiftKey || event.altKey) {
      panBy(wheelDeltaX(event) || dy, 0)
      return
    }
    // 上下平移
    if (event.ctrlKey || event.metaKey) {
      panBy(0, dy)
      return
    }
    // 无修饰键：缩放，锚点跟随指针；纯横向滚轮（触控板横扫）退化为左右平移
    const horizontal = wheelDeltaX(event)
    if (dy === 0 && horizontal !== 0) {
      panBy(horizontal, 0)
      return
    }
    const pt = localPoint(event.clientX, event.clientY)
    bumpZoomTarget(wheelZoomFactor(dy), pt.x, pt.y)
  }

  const onKey = (event: KeyboardEvent) => {
    if (event.key === 'Escape') dispose()
    if ((event.ctrlKey || event.metaKey) && event.key === '0') {
      event.preventDefault()
      resetView()
    }
  }

  const onResize = () => {
    const kept = scale
    layoutFit()
    if (kept !== 1) {
      const { w: vw, h: vh } = viewportSize()
      zoomTo(kept, vw / 2, vh / 2)
      scaleTarget = scale
    }
  }

  let drag: { x: number; y: number; tx: number; ty: number } | null = null

  const onMouseDown = (event: MouseEvent) => {
    if (event.button !== 0) return
    if ((event.target as HTMLElement).closest('.weft-lightbox__dock')) return
    stopPanAnim()
    txTarget = tx
    tyTarget = ty
    drag = { x: event.clientX, y: event.clientY, tx, ty }
    viewport.classList.add('is-dragging')
    event.preventDefault()
  }

  const onMouseMove = (event: MouseEvent) => {
    if (!drag) return
    tx = drag.tx + (event.clientX - drag.x)
    ty = drag.ty + (event.clientY - drag.y)
    clampPan()
    txTarget = tx
    tyTarget = ty
    applyTransform()
  }

  const onMouseUp = () => {
    if (!drag) return
    drag = null
    viewport.classList.remove('is-dragging')
  }

  const dispose = () => {
    stopZoomAnim()
    stopPanAnim()
    viewport.removeEventListener('wheel', onWheel)
    viewport.removeEventListener('mousedown', onMouseDown)
    window.removeEventListener('mousemove', onMouseMove)
    window.removeEventListener('mouseup', onMouseUp)
    window.removeEventListener('keydown', onKey)
    window.removeEventListener('resize', onResize)
    overlay.remove()
  }

  viewport.addEventListener('wheel', onWheel, { passive: false })
  viewport.addEventListener('mousedown', onMouseDown)
  window.addEventListener('mousemove', onMouseMove)
  window.addEventListener('mouseup', onMouseUp)
  window.addEventListener('keydown', onKey)
  window.addEventListener('resize', onResize)

  overlay.addEventListener('click', (event) => {
    const target = event.target as HTMLElement
    if (target === overlay) dispose()
    const act = target.closest<HTMLElement>('[data-act]')?.dataset.act
    if (!act) return
    const cx = viewport.clientWidth / 2
    const cy = viewport.clientHeight / 2
    if (act === 'in') bumpZoomTarget(ZOOM_BTN_FACTOR, cx, cy)
    if (act === 'out') bumpZoomTarget(1 / ZOOM_BTN_FACTOR, cx, cy)
    if (act === 'reset') resetView()
    if (act === 'close') dispose()
  })

  stage.addEventListener('dblclick', () => resetView())

  requestAnimationFrame(resetView)
  void source
}

const EXPORT_SVG_PAD = 16

/** 导出用：紧裁视口、固定像素尺寸，避免浏览器里只剩左上角一小条 */
function prepareMermaidSvgForExport(svgMarkup: string): string | null {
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

  svg.removeAttribute('width')
  svg.removeAttribute('height')
  svg.removeAttribute('style')
  if (!svg.getAttribute('xmlns')) svg.setAttribute('xmlns', 'http://www.w3.org/2000/svg')
  if (!svg.getAttribute('xmlns:xlink')) svg.setAttribute('xmlns:xlink', 'http://www.w3.org/1999/xlink')
  svg.setAttribute('preserveAspectRatio', 'xMidYMid meet')

  let box: ViewBox | null = null
  box = tightenSvgViewBox(svg, EXPORT_SVG_PAD)

  writeViewBox(svg, box)
  const w = Math.max(1, Math.round(box.w))
  const h = Math.max(1, Math.round(box.h))
  svg.setAttribute('width', String(w))
  svg.setAttribute('height', String(h))

  const xml = new XMLSerializer().serializeToString(svg)
  host.remove()
  return `<?xml version="1.0" encoding="UTF-8"?>\n${xml}`
}

async function copyText(text: string) {
  try {
    await navigator.clipboard.writeText(text)
  } catch {
    const area = document.createElement('textarea')
    area.value = text
    document.body.appendChild(area)
    area.select()
    document.execCommand('copy')
    area.remove()
  }
}

function downloadSvgFile(svg: string, baseName: string) {
  const blob = new Blob([svg], { type: 'image/svg+xml;charset=utf-8' })
  const a = document.createElement('a')
  a.href = URL.createObjectURL(blob)
  a.download = `${baseName}.svg`
  a.click()
  window.setTimeout(() => URL.revokeObjectURL(a.href), 2000)
}

async function saveSvg(svg: string, source: string) {
  const toast = useWeft.getState().showToast
  const raw = svg.trim()
  if (!raw) {
    toast('图表还在渲染，稍后再导出 SVG', 'error')
    return
  }
  const markup = prepareMermaidSvgForExport(raw) ?? raw
  const baseName = `diagram-${Date.now()}`
  if (isDesktop) {
    const path = await bridge.dialog.saveAs({
      title: '导出图表 SVG',
      defaultPath: `${baseName}.svg`,
      filters: [{ name: 'SVG 矢量图', extensions: ['svg'] }],
    })
    if (!path) return
    const base64 = btoa(unescape(encodeURIComponent(markup)))
    await bridge.export.writeBase64(path, base64)
    toast('已导出 SVG（已紧裁画布）')
    return
  }
  downloadSvgFile(markup, baseName)
  toast('已开始下载 SVG（已紧裁画布）')
  void source
}

function inSplitPaneScope(block: HTMLElement | null | undefined) {
  return !!block?.closest('.editor-scroll.is-split-pane, .source-pane--prose')
}

/** 仅收起 CM，不模拟点预览开关（分屏 replaceAll 时开关会触发整块 DOM 抖动） */
function collapseVisualSourceEditor(block: HTMLElement) {
  const host = block.querySelector('.codemirror-host')
  if (!host || host.classList.contains('hidden')) return
  if (block.querySelector('.cm-focused')) return
  host.classList.add('hidden')
}

type EnsurePreviewOptions = {
  /** 分屏增量同步：只收起 CM DOM，勿连点预览开关（会整块抖） */
  soft?: boolean
}

/** Mermaid / 块级公式：默认预览态（勿在初始化时连点 preview 开关，会被观察器再点回去） */
function applyVisualBlockPreviewDefault(
  block: HTMLElement | null | undefined,
  opts?: EnsurePreviewOptions
) {
  if (!block || !isWeftVisualCodeBlock(block)) return
  if (block.dataset.weftVisualUserEdit === '1') return
  const host = block.querySelector('.codemirror-host')
  delete block.dataset.weftVisualUserEdit
  block.dataset.weftVisualBlock = '1'
  block.dataset.weftVisualPreviewInit = '1'
  block.dataset.weftVisualPreviewShell = '1'
  if (!host) {
    syncEditLabels()
    return
  }
  if (block.querySelector('.cm-focused')) return
  if (inSplitPaneScope(block) && opts?.soft) {
    collapseVisualSourceEditor(block)
  } else {
    host.classList.add('hidden')
  }
  syncEditLabels()
}

function setVisualBlockSourceEditing(block: HTMLElement, editing: boolean) {
  if (!isWeftVisualCodeBlock(block)) return
  block.dataset.weftVisualBlock = '1'
  const toggle = block.querySelector<HTMLButtonElement>('.preview-toggle-button')
  const host = block.querySelector('.codemirror-host')
  if (editing) {
    const shellPreview = block.dataset.weftVisualPreviewShell === '1'
    block.dataset.weftVisualUserEdit = '1'
    delete block.dataset.weftVisualPreviewInit
    delete block.dataset.weftVisualPreviewShell
    // 壳预览时 previewOnlyMode 仍是 false，点开关会切成纯预览并摘掉分割线节点
    if (!shellPreview && toggle && host?.classList.contains('hidden')) {
      toggle.click()
    }
    host?.classList.remove('hidden')
    // 代码块平时是静态块；切到源码编辑要先让内层 CM 可编辑，focus 才会生效
    block.dispatchEvent(new CustomEvent('weft-enable-code-edit', { bubbles: true }))
    window.requestAnimationFrame(() => {
      block.querySelector<HTMLElement>('.cm-content')?.focus()
    })
  } else {
    delete block.dataset.weftVisualUserEdit
    block.dataset.weftVisualPreviewInit = '1'
    block.dataset.weftVisualPreviewShell = '1'
    host?.classList.add('hidden')
  }
  syncEditLabels()
}

export function toggleVisualBlockSourceEdit(block: HTMLElement) {
  setVisualBlockSourceEditing(block, block.dataset.weftVisualUserEdit !== '1')
}

/** 图右上角的「源码 / 完成」跟着当前状态走 */
function syncEditLabels() {
  document.querySelectorAll<HTMLElement>('.milkdown-code-block').forEach((block) => {
    const button = block.querySelector<HTMLButtonElement>('.weft-mermaid__bar [data-act="edit"]')
    if (!button) return
    button.textContent = block.dataset.weftVisualUserEdit === '1' ? '完成' : '源码'
  })
}

function buildToolbar(
  element: HTMLElement,
  source: string,
  getSvg: () => string,
  kind: VisualBlockKind = 'mermaid'
) {
  const block = element.closest<HTMLElement>('.milkdown-code-block')
  if (element.querySelector('.weft-mermaid__bar')) return
  if (block?.querySelector('.weft-mermaid__bar')) return
  const bar = document.createElement('div')
  bar.className = 'weft-mermaid__bar'
  bar.dataset.kind = kind
  bar.innerHTML =
    kind === 'formula'
      ? `
    <button data-act="edit" title="编辑源码（双击公式也可以）">源码</button>
    <button data-act="copy" title="复制源码">复制</button>`
      : `
    <button data-act="edit" title="编辑源码（双击图形也可以）">源码</button>
    <button data-act="zoom" title="查看大图">大图</button>
    <button data-act="svg" title="下载 SVG 矢量图（可插入 PPT / Figma）">SVG</button>
    <button data-act="copy" title="复制源码">复制</button>`
  bar.addEventListener('click', async (event) => {
    event.stopPropagation()
    const act = (event.target as HTMLElement).closest<HTMLElement>('[data-act]')?.dataset.act
    if (!act) return
    if (act === 'edit') {
      const block = element.closest<HTMLElement>('.milkdown-code-block')
      if (block) toggleVisualBlockSourceEdit(block)
    }
    if (act === 'zoom') openLightbox(getSvg(), source)
    if (act === 'svg') await saveSvg(getSvg(), source)
    if (act === 'copy') await copyText(source)
  })

  element.addEventListener('mouseenter', syncEditLabels)
  // 编辑器里放进代码块工具条；阅读模式没有代码块，条直接挂在图上，且不提供改源码
  if (!block) bar.querySelector('[data-act="edit"]')?.remove()
  const tools = block?.querySelector('.tools')
  ;(tools ?? element).appendChild(bar)
  applyVisualBlockPreviewDefault(block)
}

/** 错误态要贴着源码，不能被上一次成功渲染留下的高度撑开 */
function clearBox(element: HTMLElement) {
  element.style.minHeight = ''
  element.style.height = ''
  element.style.padding = ''
  element.style.textAlign = ''
  const panel = element.closest<HTMLElement>('.preview-panel')
  const preview = element.closest<HTMLElement>('.preview')
  for (const node of [panel, preview]) {
    if (!node) continue
    node.style.minHeight = '0'
    node.style.height = 'auto'
  }
}

function markVisualPreviewError(element: HTMLElement) {
  element.classList.remove('is-loading')
  clearBox(element)
  const block = element.closest('.milkdown-code-block')
  if (!(block instanceof HTMLElement)) return
  block.dataset.weftVisualError = '1'
  block.querySelectorAll<HTMLElement>('.preview-panel, .preview').forEach((node) => {
    node.style.minHeight = '0'
    node.style.height = 'auto'
    node.style.alignItems = ''
    node.style.justifyContent = ''
  })
}

function clearVisualPreviewError(element: HTMLElement) {
  const block = element.closest('.milkdown-code-block')
  if (block instanceof HTMLElement) delete block.dataset.weftVisualError
}

function renderVisualSyntaxError(element: HTMLElement, title: string, message: string) {
  element.replaceChildren()
  const wrap = document.createElement('div')
  wrap.className = 'weft-mermaid__error'
  const heading = document.createElement('div')
  heading.className = 'weft-mermaid__error-title'
  heading.textContent = title
  const body = document.createElement('div')
  body.className = 'weft-mermaid__error-body'
  body.textContent = message.split('\n').slice(0, 4).join('\n')
  wrap.append(heading, body)
  const block = element.closest('.milkdown-code-block')
  const alreadyEditing =
    block instanceof HTMLElement && block.dataset.weftVisualUserEdit === '1'
  if (!alreadyEditing) {
    const fix = document.createElement('button')
    fix.type = 'button'
    fix.className = 'weft-mermaid__fix'
    fix.textContent = '编辑源码'
    fix.title = '打开源码编辑区以修改语法'
    fix.addEventListener('click', (event) => {
      event.stopPropagation()
      if (!(block instanceof HTMLElement)) return
      setVisualBlockSourceEditing(block, true)
    })
    wrap.append(fix)
  }
  element.append(wrap)
}

function paintFormula(element: HTMLElement) {
  const payload = element.dataset.src || ''
  const source = decodePayload(payload)
  const srcKey = normalize(source)
  const stamp = `${generation}`
  if (
    element.dataset.weftSrcKey === srcKey &&
    element.dataset.state === 'ready' &&
    element.querySelector('.katex')
  ) {
    if (!element.querySelector('.weft-mermaid__bar')) {
      buildToolbar(element, source, () => '', 'formula')
    }
    return
  }
  element.dataset.weftSrcKey = srcKey
  clearBox(element)
  if (element.dataset.rendered === stamp && element.querySelector('.katex')) {
    buildToolbar(element, source, () => '', 'formula')
    return
  }
  element.dataset.rendered = stamp
  try {
    clearVisualPreviewError(element)
    if (source.length > 4000) throw new Error('公式过长，已跳过渲染')
    element.innerHTML = katex.renderToString(source, { throwOnError: true, displayMode: true, strict: 'ignore' })
    element.dataset.state = 'ready'
    element.classList.remove('is-loading')
    element.title = '双击公式编辑源码'
    rememberVisualInner('formula', source, element.querySelector('.katex')?.outerHTML ?? element.innerHTML)
    buildToolbar(element, source, () => '', 'formula')
    markScrollMapAfterVisualPaint(element)
  } catch (error) {
    element.dataset.state = 'error'
    markVisualPreviewError(element)
    const msg = error instanceof Error ? error.message : String(error)
    element.style.minHeight = '0'
    element.style.height = 'auto'
    element.style.padding = '0'
    element.style.textAlign = 'left'
    renderVisualSyntaxError(element, '公式语法有误', msg)
    buildToolbar(element, source, () => '', 'formula')
    markScrollMapAfterVisualPaint(element)
  }
}

function paint(element: HTMLElement, theme: ResolvedTheme) {
  const payload = element.dataset.src || ''
  const source = decodePayload(payload)
  const srcKey = normalize(source)
  const stamp = `${generation}`
  if (
    element.dataset.weftSrcKey === srcKey &&
    element.dataset.state === 'ready' &&
    element.querySelector('svg')
  ) {
    ensureMermaidPreviewFit(element)
    if (!element.querySelector('.weft-mermaid__bar')) {
      buildToolbar(element, source, () => element.querySelector('svg')?.outerHTML ?? '')
    }
    return
  }
  if (element.dataset.weftSrcKey === srcKey && element.dataset.state === 'loading') return
  element.dataset.weftSrcKey = srcKey
  delete element.dataset.weftFit
  clearBox(element)
  if (element.dataset.rendered === stamp && element.querySelector('svg')) {
    ensureMermaidPreviewFit(element)
    buildToolbar(element, source, () => element.querySelector('svg')?.outerHTML ?? '')
    return
  }
  element.dataset.rendered = stamp
  element.dataset.state = 'loading'
  element.classList.add('is-loading')
  // loading 期间先把块撑到上次渲染完成的高度：完成瞬间高度不再从 80px 跳到 250px，
  // 下方内容不会被顶下去（打开文档时的「抖动」）。
  holdVisualHeight(element, 'mermaid', source)
  renderMermaid(source).then(({ svg, error }) => {
    if (!element.isConnected) return
    if (error) {
      element.dataset.state = 'error'
      markVisualPreviewError(element)
      // 错误界面只包住标题、原文和按钮，不继承上一张图的高度，也不做垂直居中
      element.style.minHeight = '0'
      element.style.height = 'auto'
      element.style.padding = '0'
      element.style.textAlign = 'left'
      renderVisualSyntaxError(element, '图表语法有误', error)
      markScrollMapAfterVisualPaint(element)
    } else {
      clearVisualPreviewError(element)
      element.innerHTML = svg
      rememberVisualInner('mermaid', source, svg)
      element.classList.remove('is-loading')
      element.dataset.state = 'ready'
      const svgEl = element.querySelector('svg')
      if (svgEl instanceof SVGSVGElement) ensureMermaidPreviewFit(element)
      buildToolbar(element, source, () => element.querySelector('svg')?.outerHTML ?? '')
      // 真图已经按 fit 后的自然高度撑开，去掉 loading 阶段的临时高度，
      // 否则 min-height 会把容器顶得比图高，下面多出一截空白
      element.style.minHeight = ''
      // 等 fit 后的高度稳定下来再记，供下次打开文档时 loading 阶段预占
      window.requestAnimationFrame(() => rememberVisualHeight('mermaid', source, element))
      markScrollMapAfterVisualPaint(element)
    }
    element.title = element.dataset.state === 'ready' ? '双击图形编辑源码' : ''
    void theme
  })
}

let mermaidScanHold = 0

export function holdMermaidScanDuring(run: () => void) {
  mermaidScanHold += 1
  try {
    run()
  } finally {
    window.requestAnimationFrame(() => {
      mermaidScanHold = Math.max(0, mermaidScanHold - 1)
    })
  }
}

export function createMermaidObserver(): () => void {
  const seen = new WeakSet<HTMLElement>()
  let scanTimer = 0
  const scan = () => {
    if (mermaidScanHold > 0) return

    document.querySelectorAll<HTMLElement>('.milkdown-code-block').forEach((block) => {
      if (block.querySelector('.milkdown-code-block-placeholder')) return
      if (!isWeftVisualCodeBlock(block)) return
      if (block.dataset.weftVisualPreviewInit === '1' || block.dataset.weftVisualUserEdit === '1') return
      applyVisualBlockPreviewDefault(block)
    })

    const splitVisualReady = (node: HTMLElement) => {
      if (node.dataset.state !== 'ready') return false
      return !!(node.querySelector('.katex') || node.querySelector('svg'))
    }

    const ensureVisualToolbar = (node: HTMLElement, kind: VisualBlockKind) => {
      const block = node.closest<HTMLElement>('.milkdown-code-block')
      const hasBar =
        node.querySelector('.weft-mermaid__bar') || block?.querySelector('.weft-mermaid__bar')
      if (!hasBar) {
        const source = decodePayload(node.dataset.src || '')
        const svg = () => (kind === 'formula' ? '' : node.querySelector('svg')?.outerHTML ?? '')
        buildToolbar(node, source, svg, kind)
      }
      if (block && block.dataset.weftVisualPreviewInit !== '1') applyVisualBlockPreviewDefault(block)
    }

    document.querySelectorAll<HTMLElement>('.weft-formula[data-src]').forEach((node) => {
      if (splitVisualReady(node)) {
        seen.add(node)
        ensureVisualToolbar(node, 'formula')
        return
      }
      if (seen.has(node) && node.dataset.rendered === String(generation) && node.dataset.state === 'ready') {
        const block = node.closest<HTMLElement>('.milkdown-code-block')
        const hasBar =
          node.querySelector('.weft-mermaid__bar') || block?.querySelector('.weft-mermaid__bar')
        if (!hasBar) {
          buildToolbar(node, decodePayload(node.dataset.src || ''), () => '', 'formula')
        } else if (block && block.dataset.weftVisualPreviewInit !== '1') {
          applyVisualBlockPreviewDefault(block)
        }
        return
      }
      if (seen.has(node) && node.dataset.rendered === String(generation)) return
      seen.add(node)
      paintFormula(node)
    })
    const nodes = document.querySelectorAll<HTMLElement>('.weft-mermaid[data-src]')
    nodes.forEach((node) => {
      if (splitVisualReady(node)) {
        seen.add(node)
        ensureMermaidPreviewFit(node)
        ensureVisualToolbar(node, 'mermaid')
        return
      }
      if (node.dataset.rendered === String(generation) && node.dataset.state === 'ready') {
        const block = node.closest<HTMLElement>('.milkdown-code-block')
        const hasBar = node.querySelector('.weft-mermaid__bar') || block?.querySelector('.weft-mermaid__bar')
        if (!hasBar) {
          buildToolbar(node, decodePayload(node.dataset.src || ''), () => node.querySelector('svg')?.outerHTML ?? '')
        } else if (block && block.dataset.weftVisualPreviewInit !== '1') {
          applyVisualBlockPreviewDefault(block)
        }
        return
      }
      if (seen.has(node) && node.dataset.rendered === String(generation)) return
      seen.add(node)
      paint(node, currentTheme)
    })
  }

  const scheduleScan = () => {
    if (scanTimer) return
    scanTimer = window.setTimeout(() => {
      scanTimer = 0
      scan()
    }, 200)
  }

  const fitMermaidIfReady = (root: Node) => {
    if (!(root instanceof Element)) return
    const pick = (el: Element) => {
      if (!(el instanceof HTMLElement)) return
      if (el.classList.contains('weft-mermaid') && el.dataset.state === 'ready' && el.querySelector('svg')) {
        ensureMermaidPreviewFit(el)
      }
    }
    pick(root)
    root.querySelectorAll('.weft-mermaid[data-state="ready"]').forEach((el) => pick(el))
  }

  const observer = new MutationObserver((records) => {
    for (const record of records) {
      const node = record.target instanceof Element ? record.target : record.target.parentElement
      if (node?.closest('.cm-editor, .cm-tooltip, .language-picker, .weft-lang-inline')) continue
      record.addedNodes.forEach((added) => fitMermaidIfReady(added))
      scheduleScan()
      return
    }
  })
  const root = document.querySelector('.app-shell') ?? document.body
  observer.observe(root, { childList: true, subtree: true })
  const onRefresh = () => scheduleScan()
  window.addEventListener('weft:mermaid-refresh', onRefresh)
  scan()

  return () => {
    observer.disconnect()
    window.removeEventListener('weft:mermaid-refresh', onRefresh)
    if (scanTimer) window.clearTimeout(scanTimer)
  }
}

/** 仅触发扫描，不抹掉已渲染节点（分屏增量同步用） */
export function requestMermaidScan() {
  window.dispatchEvent(new CustomEvent('weft:mermaid-refresh'))
}

export function refreshMermaid(options?: { invalidate?: boolean }) {
  if (options?.invalidate !== false) {
    document.querySelectorAll<HTMLElement>('.weft-mermaid, .weft-formula').forEach((node) => {
      node.dataset.rendered = ''
      node.dataset.weftSrcKey = ''
    })
  }
  requestMermaidScan()
}

/** 分屏初次载入：仅把可视块收成预览并重绘，勿在滚动时反复调用（会点预览开关导致闪） */

/** 左侧增量同步后：只收预览壳，不 invalidate 已渲染的 Mermaid / 公式 */
export function touchSplitPaneVisualShells(scope: ParentNode | null = document) {
  const root = scope ?? document
  root.querySelectorAll<HTMLElement>('.milkdown-code-block').forEach((block) => {
    if (block.querySelector('.milkdown-code-block-placeholder')) return
    if (!isWeftVisualCodeBlock(block)) return
    applyVisualBlockPreviewDefault(block, { soft: true })
  })
}
