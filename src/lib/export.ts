/**
 * 导出功能总入口：PDF / HTML 阅读文档 / Word (.docx) / Markdown / 纯文本 / 复制。
 *
 * 统一管线：
 *   Markdown → renderMarkdown（markdown-it + KaTeX + highlight.js）
 *     → prepareFragment：把资源就地内联（本地图片、视频封面帧、Mermaid SVG、KaTeX 字体）
 *     → 规范化 DOM：标题加锚点 id、生成目录数据、给代码块标注语言
 *     → 三种产物分别套上各自的壳：
 *         HTML：单文件阅读文档（侧栏目录 / 亮暗主题 / 代码复制 / 图片放大 / 打印友好）
 *         PDF ：打印主题（@page 纸张与页边距、页眉页脚页码、封面、目录、分页规则）
 *         DOCX：docx 库原生构建真 .docx（Heading 样式、表格、代码块、图片、页眉页脚）
 */
import { bridge, isDesktop } from './bridge'
import { buildExportCss } from './export-paper-css'
import { decodePayload, renderMarkdown } from './markdown'
import { refreshMermaid, renderMermaid, setMermaidTheme } from './mermaid'
import {
  DEFAULT_PDF_OPTIONS,
  PAPER_SIZES,
  type ExportOptions,
} from './export-types'
import { printCss } from './export-pdf-css'
import { READER_SCRIPT, readerShellCss } from './export-html'
import { buildDocxFromContainer } from './export-docx'

/* ------------------------------ 路径与工具 ------------------------------ */

function joinPath(dir: string, relative: string) {
  const parts = `${dir}/${relative}`.split(/[\\/]/)
  const stack: string[] = []
  for (let index = 0; index < parts.length; index += 1) {
    const segment = parts[index]
    if (index === 0 && !segment) {
      stack.push('')
      continue
    }
    if (!segment || segment === '.') continue
    if (segment === '..') {
      stack.pop()
      continue
    }
    stack.push(segment)
  }
  return stack.join('/')
}

function mimeOf(path: string) {
  const ext = path.split('.').pop()?.toLowerCase() || 'png'
  switch (ext) {
    case 'jpg':
    case 'jpeg':
      return 'image/jpeg'
    case 'gif':
      return 'image/gif'
    case 'webp':
      return 'image/webp'
    case 'svg':
      return 'image/svg+xml'
    case 'bmp':
      return 'image/bmp'
    case 'avif':
      return 'image/avif'
    default:
      return 'image/png'
  }
}

function escapeHtml(value: string) {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

function baseName(name: string) {
  return name.replace(/\.[^.]+$/, '')
}

/** 导出阶段把绝对路径包成 m-media 地址（导出的渲染同一窗口里，协议可用） */
function withMediaProtocol(absolute: string) {
  const normalized = absolute.replace(/\\/g, '/')
  if (window.weft?.isElectron && window.weft?.video?.mediaUrl) return window.weft.video.mediaUrl(normalized)
  return `file:///${encodeURI(normalized).replace(/#/g, '%23').replace(/\?/g, '%3F')}`
}

/** 错误统一转成中文可读文案，调用方直接 toast */
function readableExportError(error: unknown, fallback = '导出失败') {
  const raw = error instanceof Error ? error.message : String(error ?? '')
  if (/failed to execute|ipc|invoking remote method/i.test(raw)) return '导出过程出错，请重试或换个文档再试'
  return raw || fallback
}

/* ------------------------------ 资源解析与内联 ------------------------------ */

/** 给导出内容里的 <img> 并排解析绝对路径；远程图尽量 fetch 内联，本地图读文件转 base64 */
async function inlineImages(container: HTMLElement, docPath: string | null) {
  const baseDir = docPath ? docPath.replace(/[\\/][^\\/]*$/, '').replace(/\\/g, '/') : ''
  const images = Array.from(container.querySelectorAll<HTMLImageElement>('img'))
  const tasks = images.map(async (image) => {
    const raw = (image.getAttribute('src') || '').trim()
    if (!raw) return
    if (/^data:/i.test(raw)) return
    if (/^https?:\/\//i.test(raw) || raw.startsWith('//')) {
      // 远程图片：尽量抓成 data URL，失败保留原地址（离线打开会裂，但内容不丢）
      try {
        const absolute = raw.startsWith('//') ? `https:${raw}` : raw
        const response = await fetch(absolute, { mode: 'cors' })
        if (!response.ok) return
        const contentType = response.headers.get('content-type') || ''
        if (!contentType.startsWith('image/')) return
        const blob = await response.blob()
        const dataUrl = await blobToDataUrl(blob)
        if (dataUrl) image.src = dataUrl
      } catch {
        /* 对方不给 CORS：保留原链接 */
      }
      return
    }
    if (!docPath || !isDesktop) return
    const absolute = raw.startsWith('file://')
      ? decodeURI(raw.replace(/^file:\/\/\//, ''))
      : joinPath(baseDir, raw)
    try {
      const base64 = await bridge.fs.readBase64(absolute)
      if (base64) image.src = `data:${mimeOf(absolute)};base64,${base64}`
    } catch {
      /* 图片缺失时保留原样 */
    }
  })
  await Promise.allSettled(tasks)
}

/**
 * 渲染文档里的 ```mermaid 块 → 内联 SVG。
 * 用与编辑器相同的 renderMermaid（同一主题、同一套配置），单个失败不中断后续图表。
 */
async function renderMermaidCharts(container: HTMLElement) {
  const charts = Array.from(container.querySelectorAll<HTMLElement>('.weft-mermaid'))
  if (!charts.length) return
  const theme = document.documentElement.dataset.theme === 'light' ? 'light' : 'dark'
  setMermaidTheme(theme)
  try {
    for (const chart of charts) {
      const source = decodePayload(chart.dataset.src || '')
      try {
        const { svg } = await renderMermaid(source)
        const figure = document.createElement('figure')
        figure.className = 'weft-figure'
        if (svg) figure.innerHTML = svg
        else {
          const pre = document.createElement('pre')
          pre.className = 'hljs'
          const code = document.createElement('code')
          code.textContent = source
          pre.appendChild(code)
          figure.appendChild(pre)
        }
        chart.replaceWith(figure)
      } catch {
        const fallback = document.createElement('pre')
        fallback.className = 'hljs'
        const code = document.createElement('code')
        code.textContent = source
        fallback.appendChild(code)
        chart.replaceWith(fallback)
      }
    }
  } finally {
    setMermaidTheme(theme)
    refreshMermaid()
  }
}

/**
 * 导出内容里的内嵌视频：补封面帧 + 路径信息，作为无播放器环境下的可读降级。
 * 在 DOM 层直接改写（不再用正则拼 HTML 字符串）。
 */
async function inlineVideos(container: HTMLElement, docPath: string | null) {
  const videos = Array.from(container.querySelectorAll<HTMLVideoElement>('video.weft-export-video'))
  if (!videos.length) return
  const baseDir = docPath ? docPath.replace(/[\\/][^\\/]*$/, '').replace(/\\/g, '/') : ''
  for (const video of videos) {
    const raw = (video.getAttribute('src') || '').trim()
    const name = video.textContent?.trim() || raw.split(/[\\/?#]/).pop() || '视频'
    const figure = document.createElement('figure')
    figure.className = 'weft-export-video'
    let absolute = ''
    if (/^https?:\/\//i.test(raw)) {
      // 在线直链：不抽帧（多数不给 CORS）
    } else if (raw) {
      absolute = /^[A-Za-z]:[\\/]/.test(raw) ? raw : docPath ? joinPath(baseDir, raw) : raw
      try {
        const stat = await bridge.fs.stat(absolute)
        if (!stat.isDir) {
          const { extractVideoPoster } = await import('./video-poster')
          const cover = await extractVideoPoster(withMediaProtocol(absolute))
          if (cover?.dataUrl) {
            const img = document.createElement('img')
            img.src = cover.dataUrl
            img.alt = name
            img.width = cover.width
            img.height = cover.height
            figure.appendChild(img)
          }
        }
      } catch {
        /* 文件不在本机 */
      }
    }
    const cap = document.createElement('figcaption')
    cap.className = 'weft-export-video__cap'
    const nameEl = document.createElement('span')
    nameEl.className = 'weft-export-video__name'
    nameEl.textContent = `▶ ${name}`
    cap.appendChild(nameEl)
    const pathText = absolute || raw
    if (pathText) {
      const pathEl = document.createElement('span')
      pathEl.className = 'weft-export-video__path'
      pathEl.textContent = pathText
      cap.appendChild(pathEl)
    }
    figure.appendChild(cap)
    video.replaceWith(figure)
  }
}

function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve) => {
    const reader = new FileReader()
    reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : '')
    reader.onerror = () => resolve('')
    reader.readAsDataURL(blob)
  })
}

/** 把 Mermaid 生成的 SVG 转成 PNG data URL（docx 里不能直接嵌 SVG） */
async function rasterizeSvg(svgMarkup: string): Promise<{ dataUrl: string; width: number; height: number } | null> {
  try {
    const blob = new Blob([svgMarkup], { type: 'image/svg+xml;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    try {
      const img = new Image()
      img.decoding = 'sync'
      await new Promise<void>((resolve, reject) => {
        img.onload = () => resolve()
        img.onerror = () => reject(new Error('svg load failed'))
        img.src = url
      })
      const vb = /viewBox\s*=\s*["']([^"']+)["']/.exec(svgMarkup)
      let width = img.naturalWidth || 800
      let height = img.naturalHeight || 600
      if (vb) {
        const parts = vb[1].trim().split(/[\s,]+/).map(Number)
        if (parts.length === 4 && parts[2] > 0 && parts[3] > 0) {
          width = parts[2]
          height = parts[3]
        }
      }
      const scale = Math.min(2, Math.max(1, 1600 / Math.max(width, height)))
      const canvas = document.createElement('canvas')
      canvas.width = Math.max(1, Math.round(width * scale))
      canvas.height = Math.max(1, Math.round(height * scale))
      const ctx = canvas.getContext('2d')
      if (!ctx) return null
      ctx.fillStyle = '#ffffff'
      ctx.fillRect(0, 0, canvas.width, canvas.height)
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height)
      return { dataUrl: canvas.toDataURL('image/png'), width: canvas.width, height: canvas.height }
    } finally {
      URL.revokeObjectURL(url)
    }
  } catch {
    return null
  }
}

/** docx 不支持内联 SVG：把 .weft-figure svg 栅格化成 <img>；失败退回源码 / 丢弃 */
async function prepareSvgForDocx(container: HTMLElement) {
  const figures = Array.from(container.querySelectorAll<HTMLElement>('.weft-figure'))
  for (const figure of figures) {
    const svg = figure.querySelector('svg')
    if (!svg) continue
    const markup = new XMLSerializer().serializeToString(svg)
    const raster = await rasterizeSvg(markup)
    if (raster) {
      const img = document.createElement('img')
      img.src = raster.dataUrl
      img.width = raster.width
      img.height = raster.height
      img.alt = '图表'
      figure.replaceChildren(img)
    }
  }
}

/* ------------------------------ 规范化 DOM ------------------------------ */

interface TocEntry {
  level: number
  id: string
  text: string
}

function slugify(text: string) {
  const base = text
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-+|-+$/g, '')
  return base || 'section'
}

/** 给 h1–h3 加唯一 id 并返回目录条目 */
function annotateHeadings(container: HTMLElement): TocEntry[] {
  const used = new Map<string, number>()
  const entries: TocEntry[] = []
  const headings = Array.from(container.querySelectorAll<HTMLElement>('h1, h2, h3'))
  for (const heading of headings) {
    const text = (heading.textContent || '').trim()
    if (!text) continue
    const level = Number(heading.tagName.slice(1))
    let id = slugify(text)
    const count = used.get(id) || 0
    used.set(id, count + 1)
    if (count > 0) id = `${id}-${count}`
    heading.id = id
    entries.push({ level, id, text })
  }
  return entries
}

/** 从 Markdown 推断文档标题：第一个 h1，否则用文件名 */
function inferDocTitle(markdown: string, fallbackName: string, override?: string) {
  if (override && override.trim()) return override.trim()
  const match = /^#\s+(.+)$/m.exec(markdown)
  if (match) return match[1].trim()
  return baseName(fallbackName)
}

/** 文档摘要（封面 / 元信息用）：沿 Markdown 文本逐字计数，忽略代码围栏 */
function docStats(container: HTMLElement) {
  const text = container.textContent || ''
  const chars = text.replace(/\s+/g, '').length
  const minutes = Math.max(1, Math.ceil(chars / 400))
  return { chars, minutes }
}

function buildTocHtml(entries: TocEntry[], title: string) {
  if (!entries.length) return ''
  const items = entries
    .map(
      (entry) =>
        `<li class="export-toc__item lvl-${entry.level}"><a href="#${escapeHtml(entry.id)}">${escapeHtml(entry.text)}</a></li>`
    )
    .join('\n')
  return `<nav class="export-toc" aria-label="目录"><div class="export-toc__title">${escapeHtml(title)}</div><ol class="export-toc__list">${items}</ol></nav>`
}

/** 封面页（仅顶级的标题页）：正文里强制分页 */
function buildCoverHtml(title: string, subtitle: string, options: ExportOptions) {
  const date = new Date().toLocaleDateString('zh-CN', { year: 'numeric', month: 'long', day: 'numeric' })
  const metaBits: string[] = []
  if (options.author) metaBits.push(`<div><strong>作者</strong>　${escapeHtml(options.author)}</div>`)
  metaBits.push(`<div><strong>日期</strong>　${escapeHtml(date)}</div>`)
  return `<section class="export-cover">
  <div class="export-cover__rule"></div>
  <h1 class="export-cover__title">${escapeHtml(title)}</h1>
  ${subtitle ? `<p class="export-cover__subtitle">${escapeHtml(subtitle)}</p>` : ''}
  <div class="export-cover__meta">${metaBits.join('')}</div>
</section>`
}

/* ------------------------------ 统一渲染准备 ------------------------------ */

interface PreparedExport {
  container: HTMLElement
  toc: TocEntry[]
  title: string
  coverSubtitle: string
  stats: { chars: number; minutes: number }
}

async function prepareFragment(markdown: string, docPath: string | null, options: ExportOptions, name: string): Promise<PreparedExport> {
  const container = document.createElement('div')
  container.className = 'markdown-body'
  container.innerHTML = renderMarkdown(markdown).html

  // 标题与封面信息
  const title = inferDocTitle(markdown, name, options.title)
  const h1s = Array.from(container.querySelectorAll('h1'))
  // 第一个 h1 就是文档标题：从正文里拿掉，避免与封面重复；没有 h1 时用文件名
  let subtitle = ''
  if (h1s.length) {
    const first = h1s[0]
    const firstText = (first.textContent || '').trim()
    if (firstText === title) {
      const next = first.nextElementSibling
      if (next && next.tagName === 'P') subtitle = (next.textContent || '').trim().slice(0, 120)
      first.remove()
    }
  }
  const stats = docStats(container)

  // 先渲染图表 / 内联资源，再做标题锚点（图表内部的 svg 标题不能被当成文档标题）
  await renderMermaidCharts(container)
  await inlineVideos(container, docPath)
  await inlineImages(container, docPath)

  // 任务列表：markdown-it 默认输出 `<li>[x] 文本</li>`，转成带标记的 li，阅读文档/Word 各自画成复选框
  container.querySelectorAll('li').forEach((li) => {
    const match = /^\s*\[([ xX])\]\s*/.exec(li.textContent || '')
    if (!match) return
    const first = document.createTreeWalker(li, NodeFilter.SHOW_TEXT).nextNode()
    if (!first || !first.nodeValue) return
    li.setAttribute('data-task', match[1].toLowerCase() === 'x' ? 'x' : 'o')
    first.nodeValue = first.nodeValue.replace(/^\s*\[[ xX]\]\s*/, '')
  })

  // 代码块：把语言名挂到 <pre> 上（HTML 阅读文档里可用来显示角标）
  container.querySelectorAll('pre > code').forEach((code) => {
    const pre = code.parentElement
    const cls = Array.from(code.classList).find((name) => name.startsWith('language-'))
    if (pre && cls) pre.dataset.lang = cls.slice('language-'.length)
  })

  const toc = annotateHeadings(container)
  return { container, toc, title, coverSubtitle: subtitle, stats }
}

/* ------------------------------ HTML 阅读文档 ------------------------------ */

/** 阅读文档目录：按标题层级嵌套（h2 折叠 h3…），每项可展开/收起自己的子级 */
function buildReaderToc(toc: TocEntry[], hasToc: boolean): string {
  if (!hasToc) return ''
  const minLevel = Math.min(...toc.map((entry) => entry.level))
  interface Node { entry: TocEntry; children: Node[] }
  const roots: Node[] = []
  const stack: Node[] = []
  for (const entry of toc) {
    const node: Node = { entry, children: [] }
    while (stack.length && stack[stack.length - 1].entry.level >= entry.level) stack.pop()
    if (!stack.length) roots.push(node)
    else stack[stack.length - 1].children.push(node)
    stack.push(node)
  }
  const render = (node: Node): string => {
    const hasChildren = node.children.length > 0
    const link = `<a href="#${escapeHtml(node.entry.id)}" data-level="${node.entry.level}"><span class="toc__label">${escapeHtml(node.entry.text)}</span></a>`
    const depth = node.entry.level - minLevel + 1
    if (!hasChildren) return `<li class="toc__item" data-depth="${depth}">${link}</li>`
    const caret = `<button type="button" class="toc__caret" aria-label="展开 / 收起子级" aria-expanded="true"><svg viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 4.5 6 7.5 9 4.5"/></svg></button>`
    const kids = node.children.map(render).join('')
    return `<li class="toc__item has-children" data-depth="${depth}">${caret}${link}<ul class="toc__list">${kids}</ul></li>`
  }
  return `<ul class="toc__list toc__list--root">${roots.map(render).join('')}</ul>`
}

function buildReaderHtml(
  prepared: PreparedExport,
  options: ExportOptions
): string {  const { container, toc, title, coverSubtitle, stats } = prepared
  const inner = container.innerHTML
  const hasToc = toc.length >= 2
  const tocLinks = buildReaderToc(toc, hasToc)
  // 阅读文档打开后自带主题切换，导出固定为「跟随系统」，阅读者自行切换
  const themeAttr = 'auto'
  const css = [
    buildExportCss(inner, { darkHljs: true }),
    readerShellCss(hasToc),
  ].join('\n')
  const date = new Date().toLocaleDateString('zh-CN', { year: 'numeric', month: 'long', day: 'numeric' })
  const metaParts = [options.author ? `作者 ${escapeHtml(options.author)}` : '', `约 ${stats.minutes} 分钟读完`, date]
    .filter(Boolean)
    .join(' · ')

  return `<!doctype html>
<html lang="zh-CN" data-theme="${themeAttr}">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<meta name="generator" content="M" />
<title>${escapeHtml(title)}</title>
<style>${css}</style>
</head>
<body>
<div class="progress"><span id="progress-bar"></span></div>
<div class="topbar">
  <button type="button" class="icon-btn theme-btn" id="theme-btn" aria-label="切换主题（当前：跟随系统）" title="切换主题（当前：跟随系统）">
    <span class="theme-ico" id="theme-ico" aria-hidden="true"></span>
  </button>
</div>
<div class="layout">
  ${hasToc ? `<aside class="sidebar"><div class="sidebar__head"><div class="sidebar__title">目录</div><button type="button" class="toc-toggle" id="toc-toggle" aria-label="收起目录" aria-expanded="true">&laquo;</button></div><nav class="toc" aria-label="目录">${tocLinks}</nav></aside>` : ''}
  <main class="main">
    <article class="paper">
      <header class="doc-head">
        <h1>${escapeHtml(title)}</h1>
        ${coverSubtitle ? `<p class="doc-head__sub">${escapeHtml(coverSubtitle)}</p>` : ''}
        <p class="doc-head__meta">${metaParts}</p>
      </header>
      <div class="markdown-body">${inner}</div>
    </article>
  </main>
</div>
<button type="button" class="icon-btn to-top" id="to-top" aria-label="返回顶部" title="返回顶部">
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M18 15l-6-6-6 6"/></svg>
</button>
<script>${READER_SCRIPT}</script>
</body>
</html>`
}

/** 阅读文档里用于居中标题区的样式（追加在 readerShellCss 之后） */
/* 已合并进 export-html.ts 的 readerShellCss */

/* ------------------------------ PDF ------------------------------ */

function buildPdfHtml(prepared: PreparedExport, options: ExportOptions): string {
  const { container, toc, title, coverSubtitle } = prepared
  const inner = container.innerHTML
  const css = [
    buildExportCss(inner),
    printCss(options, title),
  ].join('\n')
  const cover = options.cover ? buildCoverHtml(title, coverSubtitle, options) : ''
  const tocHtml = options.toc !== false && toc.length >= 2 ? buildTocHtml(toc, '目录') : ''
  const head = options.cover
    ? ''
    : `<h1 class="pdf-title">${escapeHtml(title)}</h1>`
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<meta name="generator" content="M" />
<title>${escapeHtml(title)}</title>
<style>${css}</style>
</head>
<body>
<main class="pdf-page">
${cover}
${tocHtml}
${head}
<div class="markdown-body">${inner}</div>
</main>
</body>
</html>`
}

/* ------------------------------ 公开 API ------------------------------ */

/**
 * 导出目标选择：弹系统另存对话框。
 * 探针（CDP）在 contextBridge 下无法替换 window.weft.dialog.saveAs，
 * 因此预留一个只在页面显式设置时才生效的旁路口：window.__weftExportSaveTarget(fileName) → 目标路径。
 * 生产环境不会设置它，始终走系统对话框。
 */
async function pickSaveTarget(options: { title: string; defaultPath: string; filters: { name: string; extensions: string[] }[] }) {
  const probe = (window as unknown as { __weftExportSaveTarget?: (fileName: string) => string | null | undefined }).__weftExportSaveTarget
  if (typeof probe === 'function') {
    const result = probe(options.defaultPath)
    if (result !== undefined) return result
  }
  return bridge.dialog.saveAs(options)
}

export interface ExportResult {
  /** 写入的完整路径（浏览器预览下没有路径，返回 null） */
  target: string | null
  /** 写出的文件名（提示用） */
  fileName: string
  /** 导出过程中的非致命提示（例如某张图片失败） */
  warnings?: string[]
}

function mergeOptions(options?: ExportOptions) {
  return {
    ...DEFAULT_PDF_OPTIONS,
    ...options,
  } as Required<Pick<ExportOptions, 'paper' | 'margin' | 'cover' | 'toc' | 'headerFooter' | 'pageBreakH1'>> &
    ExportOptions
}

export async function exportHtml(
  markdown: string,
  name: string,
  docPath: string | null,
  options?: ExportOptions
): Promise<ExportResult | null> {
  const merged = mergeOptions(options)
  const target = await pickSaveTarget({
    title: '导出 HTML',
    defaultPath: `${baseName(name)}.html`,
    filters: [{ name: 'HTML', extensions: ['html'] }],
  })
  if (!target) return null
  try {
    const prepared = await prepareFragment(markdown, docPath, merged, name)
    const html = buildReaderHtml(prepared, merged)
    await bridge.export.writeText(target, html)
  } catch (error) {
    throw new Error(readableExportError(error, 'HTML 导出失败'))
  }
  return { target, fileName: target.split(/[\\/]/).pop() || `${baseName(name)}.html` }
}

export async function exportPdf(
  name: string,
  markdown: string,
  docPath: string | null,
  options?: ExportOptions
): Promise<ExportResult | null> {
  const merged = mergeOptions(options)
  const target = await pickSaveTarget({
    title: '导出 PDF',
    defaultPath: `${baseName(name)}.pdf`,
    filters: [{ name: 'PDF', extensions: ['pdf'] }],
  })
  if (!target) return null
  try {
    const prepared = await prepareFragment(markdown, docPath, merged, name)
    const html = buildPdfHtml(prepared, merged)
    await bridge.export.pdf(html, target)
  } catch (error) {
    throw new Error(readableExportError(error, 'PDF 导出失败'))
  }
  return { target, fileName: target.split(/[\\/]/).pop() || `${baseName(name)}.pdf` }
}

export async function exportWord(
  markdown: string,
  name: string,
  docPath: string | null,
  options?: ExportOptions
): Promise<ExportResult | null> {
  const merged = mergeOptions(options)
  const target = await pickSaveTarget({
    title: '导出 Word',
    defaultPath: `${baseName(name)}.docx`,
    filters: [{ name: 'Word 文档', extensions: ['docx'] }],
  })
  if (!target) return null
  try {
    const prepared = await prepareFragment(markdown, docPath, merged, name)
    // 图片 / 视频已内联、Mermaid 已渲染成 SVG；docx 里把 SVG 栅格化成图片
    await prepareSvgForDocx(prepared.container)
    const blob = await buildDocxFromContainer(prepared.container, prepared.title, merged)
    const base64 = await blobToBase64(blob)
    await bridge.export.writeBase64(target, base64)
  } catch (error) {
    throw new Error(readableExportError(error, 'Word 导出失败'))
  }
  return { target, fileName: target.split(/[\\/]/).pop() || `${baseName(name)}.docx` }
}

export async function exportMarkdown(markdown: string, name: string): Promise<ExportResult | null> {
  const target = await pickSaveTarget({
    title: '导出 Markdown',
    defaultPath: `${baseName(name)}.md`,
    filters: [{ name: 'Markdown', extensions: ['md'] }],
  })
  if (!target) return null
  await bridge.export.writeText(target, markdown)
  return { target, fileName: target.split(/[\\/]/).pop() || `${baseName(name)}.md` }
}

export async function exportText(markdown: string, name: string): Promise<ExportResult | null> {
  const target = await pickSaveTarget({
    title: '导出纯文本',
    defaultPath: `${baseName(name)}.txt`,
    filters: [{ name: '纯文本', extensions: ['txt'] }],
  })
  if (!target) return null
  await bridge.export.writeText(target, toPlainText(markdown))
  return { target, fileName: target.split(/[\\/]/).pop() || `${baseName(name)}.txt` }
}

/** 复制为纯 Markdown 文本 */
export async function copyAsMarkdown(markdown: string) {
  try {
    await bridge.clipboard.writeText(markdown)
  } catch (error) {
    throw new Error(readableExportError(error, '复制失败'))
  }
}

/** 复制为富文本（HTML 片段 + 纯文本兜底） */
export async function copyAsHtml(markdown: string, docPath: string | null) {
  try {
    const prepared = await prepareFragment(markdown, docPath, mergeOptions(), '未命名文档')
    const inner = prepared.container.innerHTML
    const css = buildExportCss(inner)
    const wrapped = `<!DOCTYPE html><html><head><meta charset="utf-8"><style>${css}</style></head><body><article class="markdown-body">${inner}</article></body></html>`
    if (navigator.clipboard?.write && typeof ClipboardItem !== 'undefined') {
      try {
        await navigator.clipboard.write([
          new ClipboardItem({
            'text/html': new Blob([wrapped], { type: 'text/html' }),
            'text/plain': new Blob([toPlainText(markdown)], { type: 'text/plain' }),
          }),
        ])
        return
      } catch {
        /* 降级：走 execCommand */
      }
    }
    const holder = document.createElement('div')
    holder.contentEditable = 'true'
    holder.style.position = 'fixed'
    holder.style.left = '-9999px'
    holder.innerHTML = inner
    document.body.appendChild(holder)
    const range = document.createRange()
    range.selectNodeContents(holder)
    const selection = window.getSelection()
    selection?.removeAllRanges()
    selection?.addRange(range)
    const ok = document.execCommand('copy')
    holder.remove()
    if (!ok) throw new Error('当前环境不支持复制富文本')
  } catch (error) {
    throw new Error(readableExportError(error, '复制富文本失败'))
  }
}

/* ------------------------------ 纯文本 ------------------------------ */

/** Markdown → 可读纯文本（标题、列表、引用、代码围栏都保留基本结构，链接保留文字与 URL） */
export function toPlainText(markdown: string) {
  const lines = markdown.replace(/\r\n?/g, '\n').split('\n')
  const out: string[] = []
  let inCode = false
  for (const rawLine of lines) {
    if (/^\s*```/.test(rawLine)) {
      inCode = !inCode
      continue
    }
    if (inCode) {
      out.push(rawLine)
      continue
    }
    let line = rawLine
    // 标题
    line = line.replace(/^\s{0,3}#{1,6}\s+/, '')
    // 引用
    line = line.replace(/^\s{0,3}(>\s?)+/, '')
    // 无序 / 有序列表
    line = line.replace(/^\s{0,3}[-*+]\s+\[([ xX])\]\s+/, (_m, mark) => (mark.toLowerCase() === 'x' ? '☑ ' : '☐ '))
    line = line.replace(/^\s{2,}/, '  ')
    // 图片：保留 alt；视频保留文件路径
    line = line.replace(/!\[([^\]]*)\]\(([^)\s]+)[^)]*\)/g, (_m, alt: string, url: string) => {
      if (/\.(mp4|m4v|webm|mov|ogv)(\?|#|$)/i.test(url)) return `[视频：${alt || url}] ${url}`
      return alt ? `[图片：${alt}]` : '[图片]'
    })
    // 链接：[文字](地址) → 文字（地址）
    line = line.replace(/\[([^\]]*)\]\(([^)\s]+)[^)]*\)/g, (_m, text: string, url: string) => {
      return text && text !== url ? `${text}（${url}）` : url
    })
    // 行内代码与强调
    line = line.replace(/`([^`]*)`/g, '$1')
    line = line.replace(/(\*\*|__)(.+?)\1/g, '$2')
    line = line.replace(/(\*|_)(.+?)\1/g, '$2')
    line = line.replace(/~~(.+?)~~/g, '$1')
    // 分隔线
    if (/^\s*([-*_])\1{2,}\s*$/.test(line)) {
      out.push('────────')
      continue
    }
    out.push(line.trimEnd())
  }
  return out.join('\n').replace(/\n{3,}/g, '\n\n').trim()
}

async function blobToBase64(blob: Blob): Promise<string> {
  const buffer = await blob.arrayBuffer()
  const bytes = new Uint8Array(buffer)
  let binary = ''
  const chunk = 0x8000
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk))
  }
  return btoa(binary)
}

/**
 * 预览用：把当前 Markdown 渲染成与「真实导出」同款的 PDF / HTML 文档字符串。
 * 与导出走同一套 prepareFragment + build*，保证预览看到的版式/配色与最终产物一致。
 */
export async function buildExportPreview(
  markdown: string,
  kind: 'pdf' | 'html',
  name: string,
  docPath: string | null,
  options?: ExportOptions
): Promise<{ html: string }> {
  const merged = mergeOptions(options)
  const prepared = await prepareFragment(markdown, docPath, merged, name)
  if (kind === 'pdf') return { html: buildPdfHtml(prepared, merged) }
  return { html: buildReaderHtml(prepared, merged) }
}

export { PAPER_SIZES }
export type { ExportOptions }
