import { bridge, isDesktop } from './bridge'
import { buildExportCss } from './export-paper-css'
import { decodePayload, renderMarkdown } from './markdown'
import { renderMermaid } from './mermaid'
import { renderMarkmap } from './markmap'
import { refreshVisualBlocks, setVisualTheme } from './visual-blocks'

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
    setVisualTheme(theme)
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
      setVisualTheme(theme)
      refreshVisualBlocks()
    }
  }

  const mindmaps = Array.from(container.querySelectorAll<HTMLElement>('.weft-markmap'))
  if (mindmaps.length) {
    // 导出 PDF / HTML 始终是白纸，思维导图固定用浅色主题，避免深色主题下浅字印在白底上
    const theme = 'light'
    for (const mindmap of mindmaps) {
      const source = decodePayload(mindmap.dataset.src || '')
      const { svg, error } = await renderMarkmap(source, theme)
      const figure = document.createElement('figure')
      figure.className = 'weft-figure weft-figure--markmap'
      if (svg) {
        figure.innerHTML = svg
      } else {
        const message = document.createElement('p')
        message.className = 'weft-export-error'
        message.textContent = `思维导图渲染失败${error ? `：${error}` : ''}`
        figure.append(message)
      }
      mindmap.replaceWith(figure)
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

  return container
}

async function buildStandaloneHtml(
  markdown: string,
  title: string,
  docPath: string | null
): Promise<string> {
  const container = await prepareFragment(markdown, docPath)
  const inner = container.innerHTML
  const paperCss = await buildExportCss(inner)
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

  const html = await buildStandaloneHtml(markdown, baseName(name), docPath)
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
  const html = await buildStandaloneHtml(markdown, baseName(name), docPath)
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
