/** 导出 HTML / PDF 时的内联排版（不依赖应用壳与 CSS 变量） */

function paperTypographyCss(): string {
  return `
@page { margin: 18mm 16mm; }
:root { color-scheme: light; }
body {
  margin: 0;
  font-family: "Segoe UI", "PingFang SC", "Microsoft YaHei", "Noto Sans SC", system-ui, sans-serif;
  font-size: 16px;
  line-height: 1.82;
  letter-spacing: 0.003em;
  color: #1a1a18;
  background: #fff;
}
.page {
  box-sizing: border-box;
  max-width: 720px;
  margin: 0 auto;
  padding: 48px 32px 96px;
}
.markdown-body { word-wrap: break-word; overflow-wrap: break-word; }
.markdown-body > :first-child { margin-top: 0; }
.markdown-body :is(h1, h2, h3, h4, h5, h6) {
  font-family: "Segoe UI", "PingFang SC", "Microsoft YaHei", system-ui, sans-serif;
  color: #1a1a18;
  font-weight: 600;
}
.markdown-body h1 {
  font-size: 2.12em;
  letter-spacing: -0.022em;
  line-height: 1.28;
  margin: 0.35em 0 0.68em;
}
.markdown-body h2 {
  font-size: 1.48em;
  letter-spacing: -0.014em;
  line-height: 1.3;
  margin: 1.65em 0 0.55em;
  padding-bottom: 0.2em;
  border-bottom: 1px solid #e5e2dc;
}
.markdown-body h3 { font-size: 1.2em; line-height: 1.32; margin: 1.7em 0 0.52em; }
.markdown-body h4 { font-size: 1.05em; line-height: 1.32; margin: 1.5em 0 0.45em; }
.markdown-body h5 { font-size: 0.98em; line-height: 1.32; margin: 1.3em 0 0.4em; }
.markdown-body h6 {
  font-size: 0.9em;
  font-weight: 700;
  letter-spacing: 0.06em;
  text-transform: uppercase;
  color: #5c5c58;
  margin: 1.3em 0 0.4em;
}
.markdown-body p { margin: 0.82em 0; }
.markdown-body ul, .markdown-body ol { margin: 0.85em 0; padding-left: 1.55em; }
.markdown-body li { margin: 0.28em 0; }
.markdown-body li > :is(ul, ol) { margin: 0.38em 0 0.12em; }
.markdown-body a { color: #0969da; text-decoration: none; }
.markdown-body a:hover { text-decoration: underline; }
.markdown-body img { max-width: 100%; height: auto; border-radius: 8px; }
.markdown-body hr { border: none; border-top: 1px solid #e5e2dc; margin: 2em 0; }
.markdown-body blockquote {
  margin: 1.5em 0;
  padding: 0.15em 0 0.15em 1.15em;
  border-left: 2px solid #c9a227;
  color: #44443f;
}
.markdown-body :is(th, td) p { margin: 0; }
.markdown-body pre {
  overflow-x: auto;
  margin: 1.4em 0;
  padding: 12px 14px;
  border-radius: 8px;
  background: #f4f4f2;
  font-size: 0.9em;
  line-height: 1.68;
}
.markdown-body :not(pre) > code {
  font-family: Consolas, "Cascadia Code", "SF Mono", monospace;
  font-size: 0.92em;
  padding: 0.12em 0.35em;
  border-radius: 4px;
  background: #f0efec;
}
.markdown-body table { border-collapse: collapse; width: 100%; margin: 1.35em 0; font-size: 0.95em; }
.markdown-body th, .markdown-body td {
  border: 1px solid #ddd9d0;
  padding: 7px 14px;
  text-align: left;
}
.markdown-body th {
  background: #f6f4ef;
  font-weight: 600;
}
.markdown-body tbody tr:nth-child(even) td { background: #faf9f7; }
.math-block { margin: 1.2em 0; overflow-x: auto; }
.weft-figure { margin: 1.25em 0; text-align: center; break-inside: avoid; }
.weft-figure svg { max-width: 100%; height: auto; }
.weft-export-error { color: #c0392b; }
@media print {
  body { background: #fff; }
  .page { max-width: none; padding: 0; }
}
`
}

function hljsExportCss(): string {
  return `
.markdown-body pre.hljs { background: #f6f8fa; }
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

export function hasKatexInHtml(html: string): boolean {
  return html.includes('class="katex') || html.includes("class='katex")
}

let katexLoad: Promise<string> | null = null

async function loadKatexEmbeddedCss(): Promise<string> {
  if (!katexLoad) {
    katexLoad = import('./katex-embedded-css').then((m) => m.KATEX_EMBEDDED_CSS)
  }
  return katexLoad
}

/** 组装导出用完整 CSS（按需加载 KaTeX 字体内嵌样式） */
export async function buildExportCss(htmlFragment: string): Promise<string> {
  const parts = [paperTypographyCss(), hljsExportCss()]
  if (hasKatexInHtml(htmlFragment)) {
    parts.push(await loadKatexEmbeddedCss())
  }
  return parts.join('\n')
}

/** @deprecated 使用 buildExportCss */
export function buildPaperCss(): string {
  return paperTypographyCss() + hljsExportCss()
}