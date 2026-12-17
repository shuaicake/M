import type Mermaid from 'mermaid'
import {
  getVisualTheme,
  registerVisualBlock,
  tightenSvgViewBox,
  writeViewBox,
  type ResolvedTheme,
  type ViewBox,
} from './visual-block-runtime'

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

let counter = 0
let queue: Promise<unknown> = Promise.resolve()
let api: MermaidApi | null = null
let pendingLoad: Promise<MermaidApi> | null = null

function normalizeMermaidSource(code: string) {
  return code.replace(/\r\n/g, '\n').trim()
}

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
      configure(api, getVisualTheme())
      return api
    })
  }
  return pendingLoad
}

/** 空闲时提前载入 mermaid，避免第一次插入图表时卡顿。 */
export function preloadMermaid() {
  void loadMermaid()
}

export function renderMermaid(code: string): Promise<{ svg: string; error?: string }> {
  const task = async () => {
    const id = `weft-mermaid-${Date.now()}-${counter++}`
    try {
      const instance = await loadMermaid()
      const { svg } = await instance.render(id, normalizeMermaidSource(code))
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

registerVisualBlock({
  kind: 'mermaid',
  className: 'weft-mermaid',
  languages: ['mermaid', 'mmd'],
  loadingText: '正在绘制图表…',
  errorTitle: '图表语法有误',
  fit: { minFit: 0.72, overflowY: 'auto', remeasureSvg: true },
  export: {
    baseName: 'diagram',
    dialogTitle: '导出图表 SVG',
    doneToast: '已导出 SVG（已紧裁画布）',
    downloadToast: '已开始下载 SVG（已紧裁画布）',
    prepareSvg: prepareMermaidSvgForExport,
  },
  render: (source) => renderMermaid(source),
  onThemeChange: (theme) => {
    if (api) configure(api, theme)
  },
})
