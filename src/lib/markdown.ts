import MarkdownIt from 'markdown-it'
import hljs from 'highlight.js/lib/common'
import katex from 'katex'
function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

const mathBlock = (state: any, startLine: number, endLine: number, silent: boolean) => {
  const start = state.bMarks[startLine] + state.tShift[startLine]
  const max = state.eMarks[startLine]
  const line = state.src.slice(start, max)
  if (!line.startsWith('$$')) return false
  if (silent) return true

  let content = ''
  let nextLine = startLine
  const first = line.slice(2)
  if (first.trim().endsWith('$$') && first.trim().length > 2) {
    content = first.trim().slice(0, -2)
    nextLine += 1
  } else {
    content = first
    nextLine += 1
    let closed = false
    for (; nextLine < endLine; nextLine++) {
      const s = state.bMarks[nextLine] + state.tShift[nextLine]
      const e = state.eMarks[nextLine]
      const l = state.src.slice(s, e)
      if (l.trim().endsWith('$$')) {
        content += '\n' + l.slice(0, l.lastIndexOf('$$'))
        nextLine += 1
        closed = true
        break
      }
      content += '\n' + l
    }
    if (!closed) return false
  }

  const token = state.push('math_block', 'math', 0)
  token.block = true
  token.content = content
  token.map = [startLine, nextLine]
  state.line = nextLine
  return true
}

const mathInline = (state: any, silent: boolean) => {
  const start = state.pos
  if (state.src[start] !== '$') return false
  if (state.src[start + 1] === '$') return false
  let pos = start + 1
  while (pos < state.posMax) {
    if (state.src[pos] === '$' && state.src[pos - 1] !== '\\') break
    pos += 1
  }
  if (pos >= state.posMax) return false
  const content = state.src.slice(start + 1, pos)
  if (!content.trim()) return false
  if (silent) return true
  const token = state.push('math_inline', 'math', 0)
  token.markup = '$'
  token.content = content
  state.pos = pos + 1
  return true
}

const mdValidateLink = (url: string, validate: (u: string) => boolean) => {
  const trimmed = url.trim()
  if (/^data:image\//i.test(trimmed)) return true
  return validate(url)
}

export const md = new MarkdownIt({
  html: true,
  linkify: true,
  typographer: false,
  breaks: false,
  highlight(code, language) {
    if (language === 'mermaid') return ''
    if (language && hljs.getLanguage(language)) {
      try {
        return `<pre class="hljs"><code>${hljs.highlight(code, { language }).value}</code></pre>`
      } catch {}
    }
    return `<pre class="hljs"><code>${escapeHtml(code)}</code></pre>`
  },
})

if (typeof md.validateLink === 'function') {
  const base = md.validateLink.bind(md)
  md.validateLink = (url: string) => mdValidateLink(url, base)
}

/** data: SVG 等 URL 常含逗号/括号，用尖括号包起来避免 MD 提前截断 */
function normalizeDataUriImages(source: string): string {
  let out = ''
  let i = 0
  while (i < source.length) {
    const bang = source.indexOf('![', i)
    if (bang < 0) {
      out += source.slice(i)
      break
    }
    out += source.slice(i, bang)
    const closeAlt = source.indexOf('](', bang)
    if (closeAlt < 0) {
      out += source.slice(bang)
      break
    }
    const urlStart = closeAlt + 2
    if (!source.startsWith('data:image/', urlStart) && !source.startsWith('<data:image/', urlStart)) {
      out += source.slice(bang, urlStart)
      i = urlStart
      continue
    }
    if (source[urlStart] === '<') {
      const end = source.indexOf('>', urlStart)
      if (end < 0) {
        out += source.slice(bang)
        break
      }
      i = end + 1
      out += source.slice(bang, i)
      continue
    }
    let urlEnd = urlStart
    while (urlEnd < source.length && source[urlEnd] !== ')') urlEnd += 1
    const alt = source.slice(bang + 2, closeAlt)
    const url = source.slice(urlStart, urlEnd)
    out += `![${alt}](<${url}>)`
    i = urlEnd + 1
  }
  return out
}

md.inline.ruler.after('escape', 'math_inline', mathInline)
md.block.ruler.before('fence', 'math_block', mathBlock, {
  alt: ['paragraph', 'reference', 'blockquote', 'list'],
})

md.renderer.rules.math_inline = (tokens, idx) => {
  try {
    return katex.renderToString(tokens[idx].content, { throwOnError: false, displayMode: false, strict: 'ignore' })
  } catch {
    return escapeHtml(tokens[idx].content)
  }
}

md.renderer.rules.math_block = (tokens, idx) => {
  try {
    return `<div class="math-block">${katex.renderToString(tokens[idx].content, {
      throwOnError: false,
      displayMode: true,
      strict: 'ignore',
    })}</div>`
  } catch {
    return `<pre>${escapeHtml(tokens[idx].content)}</pre>`
  }
}

/**
 * 图片语法指向视频文件（`![](assets/demo.mp4)`）时渲染成 <video controls>：
 * 用于导出 HTML / PDF / Word 兜底、复制为 HTML 以及在 markdown 渲染管线里正确出视频。
 * 路径不做解析，留给导出阶段（export.ts）统一转成 data URL / 封面帧。
 */
const VIDEO_EXT_RE = /\.(mp4|m4v|webm|mov|ogv)$/i
const defaultImage = md.renderer.rules.image!
md.renderer.rules.image = (tokens, idx, options, env, self) => {
  const token = tokens[idx]
  const src = token.attrGet('src') || ''
  if (!VIDEO_EXT_RE.test(src.split(/[?#]/)[0].trim())) {
    return defaultImage(tokens, idx, options, env, self)
  }
  const alt = escapeHtml(token.content || '')
  const title = token.attrGet('title')
  const titleAttr = title ? ` title="${escapeHtml(title)}"` : ''
  return `<video class="weft-export-video" controls preload="metadata" src="${escapeHtml(src)}"${titleAttr}>${alt}</video>`
}

const defaultFence = md.renderer.rules.fence!
md.renderer.rules.fence = (tokens, idx, options, env, self) => {
  const token = tokens[idx]
  const info = token.info.trim()
  const language = info.split(/\s+/)[0]
  if (language === 'mermaid') {
    const payload = btoa(unescape(encodeURIComponent(token.content)))
    return `<div class="weft-mermaid" data-src="${payload}"><div class="weft-mermaid-loading">正在绘制图表…</div></div>`
  }
  return defaultFence(tokens, idx, options, env, self)
}

interface RenderResult {
  html: string
  mermaid: { payload: string; code: string }[]
}

function collectMermaid(markdown: string) {
  const mermaid: { payload: string; code: string }[] = []
  for (const match of markdown.matchAll(/```mermaid[^\n]*\n([\s\S]*?)```/g)) {
    mermaid.push({
      payload: btoa(unescape(encodeURIComponent(match[1]))),
      code: match[1],
    })
  }
  return mermaid
}

export function renderMarkdown(markdown: string): RenderResult {
  const html = md.render(normalizeDataUriImages(markdown))
  return { html, mermaid: collectMermaid(markdown) }
}

export { countWords, decodePayload, encodePayload, extractHeadings } from './text'
