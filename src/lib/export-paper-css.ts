/** 导出 HTML / PDF 时共用的高亮配色；正文排版见 export-pdf-css.ts，阅读文档壳见 export-html.ts */

import { KATEX_EMBEDDED_CSS } from './katex-embedded-css'
import { proseTypographyCss } from './export-pdf-css'

function hljsExportCss(): string {
  return `
.markdown-body pre.hljs { background: var(--code-bg, #f6f8fa); }
.hljs { color: #24292f; background: transparent; }
.hljs-comment, .hljs-quote { color: #6e7781; font-style: italic; }
.hljs-keyword, .hljs-selector-tag, .hljs-literal, .hljs-type, .hljs-variable.language_ { color: #cf222e; }
.hljs-string, .hljs-regexp, .hljs-template-variable { color: #0a3069; }
.hljs-attr, .hljs-attribute, .hljs-number, .hljs-selector-class, .hljs-selector-id, .hljs-meta { color: #0550ae; }
.hljs-built_in, .hljs-symbol, .hljs-bullet { color: #6639ba; }
.hljs-title, .hljs-title.class_, .hljs-title.function_, .hljs-section, .hljs-function .hljs-title {
  color: #6639ba; font-weight: 600;
}
.hljs-name, .hljs-selector-tag { color: #116329; }
.hljs-variable { color: #0550ae; }
.hljs-operator, .hljs-punctuation { color: #57606a; }
.hljs-tag { color: #57606a; }
.hljs-deletion { color: #cf222e; }
.hljs-addition { color: #116329; }
`
}

/** 暗色阅读主题下的高亮配色（仅 HTML 阅读文档用，在浅色之后生效；
     auto 跟随系统时用 prefers-color-scheme 命中，避免只认显式 data-theme） */
function hljsDarkCss(): string {
  const rules: Array<[string, string]> = [
    ['.hljs', '#d6d4cd'],
    ['.hljs-comment, .hljs-quote', '#8b8a84'],
    ['.hljs-keyword, .hljs-selector-tag, .hljs-literal, .hljs-type, .hljs-variable.language_', '#ff7b72'],
    ['.hljs-string, .hljs-regexp, .hljs-template-variable', '#a5d6ff'],
    ['.hljs-attr, .hljs-attribute, .hljs-number, .hljs-selector-class, .hljs-selector-id, .hljs-meta, .hljs-variable, .hljs-operator, .hljs-punctuation', '#79c0ff'],
    ['.hljs-built_in, .hljs-symbol, .hljs-bullet, .hljs-title, .hljs-title.class_, .hljs-title.function_, .hljs-section', '#d2a8ff'],
    ['.hljs-name, .hljs-tag', '#7ee787'],
  ]
  const explicit = rules
    .map(([sel, color]) => `html[data-theme='dark'] .markdown-body ${sel} { color: ${color}; }`)
    .join('\n')
  const auto = rules
    .map(([sel, color]) => `html[data-theme='auto'] .markdown-body ${sel} { color: ${color}; }`)
    .join('\n')
  return `${explicit}\n@media (prefers-color-scheme: dark) {\n${auto}\n}`
}

function hasKatexInHtml(html: string): boolean {
  return html.includes('class="katex') || html.includes("class='katex")
}

/** 组装导出用完整 CSS：正文排版 + 高亮 + 按需追加 KaTeX 字体内嵌样式与暗色高亮 */
export function buildExportCss(htmlFragment: string, opts?: { darkHljs?: boolean }): string {
  const parts = [proseTypographyCss(), hljsExportCss()]
  if (hasKatexInHtml(htmlFragment)) parts.push(KATEX_EMBEDDED_CSS)
  if (opts?.darkHljs) parts.push(hljsDarkCss())
  return parts.join('\n')
}
