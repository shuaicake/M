import { bridge, isDesktop } from './bridge'
import { buildExportCss } from './export-paper-css'
import { decodePayload, renderMarkdown } from './markdown'
import { refreshMermaid, renderMermaid, setMermaidTheme } from './mermaid'

function joinPath(dir: string, relative: string) {
  const parts = `${dir}/${relative}`.split(/[\\/]/)
  const stack: string[] = []
  parts.forEach((part, index) => {
    if (!part && index === 0) {
      stack.push('')
      return
    }
    if (part === '.' || part === '') return
    if (part === '..') {
      stack.pop()
      return
    }
    stack.push(part)
  })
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
    default:
      return 'image/png'
  }
}

async function prepareFragment(markdown: string, docPath: string | null) {
  const container = document.createElement('div')
  container.className = 'markdown-body'
  container.innerHTML = renderMarkdown(markdown).html

  const charts = Array.from(container.querySelectorAll<HTMLElement>('.weft-mermaid'))
  if (charts.length) {
    const theme = document.documentElement.dataset.theme === 'light' ? 'light' : 'dark'
    setMermaidTheme(theme)
    try {
      for (const chart of charts) {
        const source = decodePayload(chart.dataset.src || '')
        const { svg } = await renderMermaid(source)
        const figure = document.createElement('figure')
        figure.className = 'weft-figure'
        figure.innerHTML = svg || '<p class="weft-export-error">图表渲染失败</p>'
        chart.replaceWith(figure)
      }
    } finally {
      setMermaidTheme(theme)
      refreshMermaid()
    }
  }

  if (docPath && isDesktop) {
    const baseDir = docPath.replace(/[\\/][^\\/]*$/, '').replace(/\\/g, '/')
    const images = Array.from(container.querySelectorAll('img'))
    for (const image of images) {
      const raw = image.getAttribute('src') || ''
      if (!raw || /^(https?:|data:|blob:)/i.test(raw)) continue
      const absolute = raw.startsWith('file://')
        ? decodeURI(raw.replace('file:///', ''))
        : joinPath(baseDir, raw)
      try {
        const base64 = await bridge.fs.readBase64(absolute)
        if (base64) image.src = `data:${mimeOf(absolute)};base64,${base64}`
      } catch {
        /* 图片缺失时保留原样 */
      }
    }
  }

  // 内嵌视频的导出兜底：PDF / Word 播不了视频，HTML 导出保留 <video> 标签。
  // 统一在这里给 <video> 补 poster（抽帧封面）与原路径说明，缺文件时也保留可读信息。
  const videos = Array.from(container.querySelectorAll<HTMLVideoElement>('video.weft-export-video'))
  for (const video of videos) {
    const raw = video.getAttribute('src') || ''
    if (!raw) continue
    // 在线视频直链：保留原始地址，不当作本地路径去 stat / 抽帧（对方多数不给 CORS）
    if (/^https?:\/\//i.test(raw)) continue
    let absolute = raw
    if (docPath) {
      const baseDir = docPath.replace(/[\\/][^\\/]*$/, '').replace(/\\/g, '/')
      absolute = /^[A-Za-z]:[\\/]/.test(raw) ? raw : joinPath(baseDir, raw)
    }
    try {
      const stat = await bridge.fs.stat(absolute)
      if (!stat.isDir) {
        video.setAttribute('data-export-path', absolute)
        video.setAttribute('preload', 'metadata')
        // 先尝试抽封面：抽不到也不影响 HTML 里保留 video
        if (!video.getAttribute('poster')) {
          const { extractVideoPoster } = await import('./video-poster')
          const cover = await extractVideoPoster(withMediaProtocol(absolute))
          if (cover?.dataUrl) video.setAttribute('poster', cover.dataUrl)
        }
      }
    } catch {
      /* 文件不在本机：导出里保留原始 src 与文字说明 */
    }
  }

  return container
}

/** 导出阶段把绝对路径包成 m-media 地址（导出的渲染同一窗口里，协议可用） */
function withMediaProtocol(absolute: string) {
  const normalized = absolute.replace(/\\/g, '/')
  if (window.weft?.isElectron && window.weft?.video?.mediaUrl) return window.weft.video.mediaUrl(normalized)
  return `file:///${encodeURI(normalized).replace(/#/g, '%23').replace(/\?/g, '%3F')}`
}

/** PDF / Word 里 <video> 播不了：降级成封面图 + 路径说明（HTML 导出保留 <video>） */
export function degradeVideosForStaticTargets(html: string): string {
  return html.replace(/<video\b([^>]*)>([\s\S]*?)<\/video>/gi, (_match, attrs: string, inner: string) => {
    const attr = (name: string) => {
      const m = new RegExp(`\\b${name}\\s*=\\s*"([^"]*)"`, 'i').exec(attrs)
      return m ? m[1] : ''
    }
    const poster = attr('poster')
    const src = attr('src')
    const exportPath = attr('data-export-path')
    const caption = inner.trim() ? `<figcaption>${inner}</figcaption>` : ''
    const source = exportPath || src
    const isRemote = /^https?:\/\//i.test(source)
    const pathLine = source
      ? `<div class="weft-video-fallback-path">${isRemote ? '视频链接' : '视频文件'}：${escapeHtmlText(source)}</div>`
      : ''
    const media = poster
      ? `<img class="weft-video-fallback-poster" src="${poster}" alt="视频封面" />`
      : ''
    return `<figure class="weft-video-fallback">${media}${caption}${pathLine}</figure>`
  })
}

function escapeHtmlText(value: string) {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

const VIDEO_FALLBACK_CSS = `
.weft-video-fallback { margin: 12px 0; }
.weft-video-fallback-poster { display: block; max-width: 100%; border-radius: 6px; }
.weft-video-fallback-path { margin-top: 4px; font-size: 11px; color: #888; word-break: break-all; }
.weft-video-fallback figcaption { margin-top: 4px; font-size: 12px; color: #666; }
`

async function buildStandaloneHtml(
  markdown: string,
  title: string,
  docPath: string | null,
  mode: 'html' | 'static' = 'html'
): Promise<string> {
  const container = await prepareFragment(markdown, docPath)
  const inner = mode === 'static' ? degradeVideosForStaticTargets(container.innerHTML) : container.innerHTML
  const paperCss = `${await buildExportCss(inner)}${mode === 'static' ? VIDEO_FALLBACK_CSS : ''}`
  const safeTitle = title.replace(/[<>&]/g, '')
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${safeTitle}</title>
<style>${paperCss}</style>
</head>
<body><main class="page"><article class="markdown-body">${inner}</article></main></body>
</html>`
}

function baseName(name: string) {
  return name.replace(/\.[^.]+$/, '')
}

export async function exportPdf(name: string, markdown: string, docPath: string | null) {
  const target = await bridge.dialog.saveAs({
    title: '导出 PDF',
    defaultPath: `${baseName(name)}.pdf`,
    filters: [{ name: 'PDF', extensions: ['pdf'] }],
  })
  if (!target) return null

  const html = await buildStandaloneHtml(markdown, baseName(name), docPath, 'static')
  await bridge.export.pdf(html, target)
  return target
}

export async function exportHtml(
  markdown: string,
  name: string,
  docPath: string | null
) {
  const target = await bridge.dialog.saveAs({
    title: '导出 HTML',
    defaultPath: `${baseName(name)}.html`,
    filters: [{ name: 'HTML', extensions: ['html'] }],
  })
  if (!target) return null
  const html = await buildStandaloneHtml(markdown, baseName(name), docPath)
  await bridge.export.writeText(target, html)
  return target
}

export async function exportMarkdown(markdown: string, name: string) {
  const target = await bridge.dialog.saveAs({
    title: '导出 Markdown',
    defaultPath: `${baseName(name)}.md`,
    filters: [{ name: 'Markdown', extensions: ['md'] }],
  })
  if (!target) return null
  await bridge.export.writeText(target, markdown)
  return target
}

function toPlainText(markdown: string) {
  return markdown
    .replace(/^```[\s\S]*?^```$/gm, '')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/[*_~`>]/g, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

export async function exportText(markdown: string, name: string) {
  const target = await bridge.dialog.saveAs({
    title: '导出纯文本',
    defaultPath: `${baseName(name)}.txt`,
    filters: [{ name: '纯文本', extensions: ['txt'] }],
  })
  if (!target) return null
  await bridge.export.writeText(target, toPlainText(markdown))
  return target
}

export async function exportWord(markdown: string, name: string, docPath: string | null) {
  const target = await bridge.dialog.saveAs({
    title: '导出 Word',
    defaultPath: `${baseName(name)}.doc`,
    filters: [{ name: 'Word 文档', extensions: ['doc'] }],
  })
  if (!target) return null
  const html = await buildStandaloneHtml(markdown, baseName(name), docPath, 'static')
  const word = html
    .replace('<html lang="zh-CN">', '<html lang="zh-CN" xmlns:o="urn:schemas-microsoft-com:office:office" xmlns:w="urn:schemas-microsoft-com:office:word">')
    .replace('<head>', '<head><meta name="ProgId" content="Word.Document" />')
  await bridge.export.writeText(target, word)
  return target
}

export async function copyAsMarkdown(markdown: string) {
  await navigator.clipboard.writeText(markdown)
}

export async function copyAsHtml(markdown: string, docPath: string | null) {
  const container = await prepareFragment(markdown, docPath)
  const inner = container.innerHTML
  const css = await buildExportCss(inner)
  const wrapped = `<!DOCTYPE html><html><head><meta charset="utf-8"><style>${css}</style></head><body><article class="markdown-body">${inner}</article></body></html>`
  await navigator.clipboard.write([
    new ClipboardItem({
      'text/html': new Blob([wrapped], { type: 'text/html' }),
      'text/plain': new Blob([toPlainText(markdown)], { type: 'text/plain' }),
    }),
  ])
}
