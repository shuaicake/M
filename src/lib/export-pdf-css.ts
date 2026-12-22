/**
 * 导出 PDF / 打印用的排版样式。
 *
 * 打印时永远走浅色（纸是白的）；分页规则按「不把代码块、表格、图拦腰截断」来写：
 * - h1 可分页起新页（可选）；h2/h3 紧跟下文同页，标题不落单在页底；
 * - pre / table / blockquote / figure 尽量整块不跨页；表格行不拆；
 * - 宽表格按版心宽度自适应（table-layout: fixed 只在超宽时启用）。
 *
 * 纸张与边距来自 ExportOptions（export-types.ts），由 export.ts 注入。
 */

import { MARGIN_PRESETS, PAPER_SIZES, type ExportOptions } from './export-types'

/** 正文排版：HTML 阅读文档与 PDF 打印共用（CSS 变量在两种场景下取值不同） */
export function proseTypographyCss(): string {
  return `
.markdown-body { word-wrap: break-word; overflow-wrap: break-word; }
.markdown-body > :first-child { margin-top: 0; }
.markdown-body > :last-child { margin-bottom: 0; }
.markdown-body h1,
.markdown-body h2,
.markdown-body h3,
.markdown-body h4,
.markdown-body h5,
.markdown-body h6 { font-family: inherit; color: var(--ink, #1a1a18); font-weight: 650; letter-spacing: -0.01em; }
.markdown-body h1 { font-size: 1.95em; line-height: 1.28; margin: 0.4em 0 0.7em; }
.markdown-body h2 {
  font-size: 1.42em;
  line-height: 1.32;
  margin: 1.7em 0 0.6em;
  padding-bottom: 0.24em;
  border-bottom: 1px solid var(--line, #e5e2dc);
}
.markdown-body h3 { font-size: 1.18em; line-height: 1.36; margin: 1.5em 0 0.5em; }
.markdown-body h4 { font-size: 1.05em; line-height: 1.4; margin: 1.3em 0 0.4em; }
.markdown-body h5 { font-size: 0.96em; line-height: 1.4; margin: 1.2em 0 0.36em; }
.markdown-body h6 {
  font-size: 0.88em;
  font-weight: 700;
  letter-spacing: 0.06em;
  text-transform: uppercase;
  color: var(--ink-3, #5c5c58);
  margin: 1.2em 0 0.36em;
}
.markdown-body p { margin: 0.78em 0; }
.markdown-body ul, .markdown-body ol { margin: 0.8em 0; padding-left: 1.6em; }
.markdown-body li { margin: 0.28em 0; }
/* 紧凑列表：markdown-it 在 loose list 里会给 li 包一层 <p>，不压掉段落间距会变成一大块空白 */
.markdown-body li > p { margin: 0.28em 0; }
.markdown-body li > p:first-child { margin-top: 0; }
.markdown-body li > p:last-child { margin-bottom: 0; }
.markdown-body li > :is(ul, ol) { margin: 0.34em 0 0.1em; }
/* 任务列表（li[data-task]）：去掉圆点，用字符复选框（PDF/Word 里同样生效） */
.markdown-body li[data-task] { list-style: none; margin-left: -1.2em; }
.markdown-body li[data-task='x']::before { content: '☑ '; color: var(--accent, #0969da); }
.markdown-body li[data-task='o']::before { content: '☐ '; color: var(--ink-3, #7a7a74); }
.markdown-body li[data-task='x'] { color: var(--ink-3, #7a7a74); }
.markdown-body a { color: var(--accent, #0969da); text-decoration: none; border-bottom: 1px solid color-mix(in srgb, var(--accent, #0969da) 32%, transparent); }
.markdown-body a:hover { border-bottom-color: currentColor; }
.markdown-body img { max-width: 100%; height: auto; border-radius: 8px; }
.markdown-body img + em,
.markdown-body em.caption { display: block; text-align: center; font-style: normal; font-size: 0.86em; color: var(--ink-3, #7a7a74); margin-top: 0.5em; }
.markdown-body hr { border: none; border-top: 1px solid var(--line, #e5e2dc); margin: 2em 0; }
.markdown-body blockquote {
  margin: 1.3em 0;
  padding: 0.2em 0 0.2em 1.1em;
  border-left: 3px solid var(--quote, #c9a227);
  color: var(--ink-2, #44443f);
}
.markdown-body blockquote > :first-child { margin-top: 0; }
.markdown-body blockquote > :last-child { margin-bottom: 0; }
.markdown-body table { border-collapse: collapse; width: 100%; margin: 1.3em 0; font-size: 0.94em; }
.markdown-body :is(th, td) { border: 1px solid var(--table-line, #ddd9d0); padding: 7px 12px; text-align: left; vertical-align: top; }
.markdown-body th { background: var(--table-head, #f6f4ef); font-weight: 600; }
.markdown-body tbody tr:nth-child(even) td { background: var(--table-zebra, #faf9f7); }
.markdown-body td p, .markdown-body th p { margin: 0; }
.markdown-body pre {
  overflow-x: auto;
  margin: 1.2em 0;
  padding: 12px 14px;
  border: 1px solid var(--code-border, transparent);
  border-radius: 8px;
  background: var(--code-bg, #f4f4f2);
  font-size: 0.88em;
  line-height: 1.65;
  tab-size: 2;
}
.markdown-body pre code { font-family: Consolas, "Cascadia Code", "SF Mono", "JetBrains Mono", monospace; }
.markdown-body :not(pre) > code {
  font-family: Consolas, "Cascadia Code", "SF Mono", monospace;
  font-size: 0.9em;
  padding: 0.12em 0.36em;
  border-radius: 4px;
  background: var(--code-bg, #f0efec);
}
.markdown-body .math-block { margin: 1.1em 0; overflow-x: auto; text-align: center; }
.markdown-body .weft-mermaid svg,
.markdown-body .weft-figure svg { max-width: 100%; height: auto; }
.markdown-body .weft-figure { margin: 1.2em 0; text-align: center; }
.markdown-body .weft-export-error { color: #c0392b; }
.markdown-body video { display: block; max-width: 100%; border-radius: 8px; }
`
}

/** 打印（PDF）专用 CSS：@page 纸张、页边距、页眉页脚、分页规则、封面、目录 */
export function printCss(options: ExportOptions, docTitle: string): string {
  const paper = PAPER_SIZES[options.paper ?? 'a4']
  const margin = MARGIN_PRESETS[options.margin ?? 'normal']
  const headerFooter = options.headerFooter !== false
  const pageBreakH1 = options.pageBreakH1 === true
  const safeTitle = (docTitle || '').replace(/["\\]/g, '')
  return `
@page {
  size: ${paper.width}mm ${paper.height}mm;
  margin: ${margin.top}mm ${margin.side}mm ${margin.top}mm ${margin.side}mm;
  ${headerFooter
    ? `@top-left { content: "${safeTitle}"; font-size: 9pt; color: #8a8a84; }
  @top-right { content: "${new Date().toLocaleDateString('zh-CN')}"; font-size: 9pt; color: #8a8a84; }
  @bottom-center { content: counter(page) " / " counter(pages); font-size: 9pt; color: #8a8a84; }`
    : `@top-left { content: none; } @top-right { content: none; } @bottom-center { content: none; }`}
}
:root { color-scheme: light; }
html, body { margin: 0; padding: 0; background: #fff; }
body {
  font-family: "Segoe UI", "PingFang SC", "Microsoft YaHei", "Noto Sans SC", "Source Han Sans SC", system-ui, sans-serif;
  font-size: 10.6pt;
  line-height: 1.72;
  color: #1c1c1a;
  -webkit-print-color-adjust: exact;
  print-color-adjust: exact;
  --ink: #1c1c1a;
  --ink-2: #44443f;
  --ink-3: #7a7a74;
  --line: #e5e2dc;
  --accent: #0969da;
  --code-bg: #f5f4f1;
  --code-border: #e7e4dd;
  --table-line: #ddd9d0;
  --table-head: #f6f4ef;
  --table-zebra: #faf9f7;
  --quote: #c9a227;
}
.markdown-body { font-size: 10.6pt; line-height: 1.72; }
.markdown-body h1 { font-size: 21pt; }
.markdown-body h2 { font-size: 15pt; }
.markdown-body h3 { font-size: 12.4pt; }
.markdown-body h4 { font-size: 11pt; }
.markdown-body h5 { font-size: 10.4pt; }
.markdown-body h6 { font-size: 9.4pt; }
.markdown-body pre { font-size: 9pt; }
.markdown-body table { font-size: 9.6pt; }
.markdown-body {
  break-after: auto;
}
${pageBreakH1 ? '.markdown-body h1 { break-before: page; }' : ''}
.markdown-body h1, .markdown-body h2, .markdown-body h3, .markdown-body h4 {
  break-after: avoid;
  page-break-after: avoid;
}
.markdown-body pre, .markdown-body table, .markdown-body blockquote, .markdown-body figure, .markdown-body img {
  break-inside: avoid;
  page-break-inside: avoid;
}
.markdown-body thead { display: table-header-group; }
.markdown-body tr { break-inside: avoid; page-break-inside: avoid; }
.markdown-body pre { overflow: visible; white-space: pre-wrap; word-break: break-word; }
.markdown-body a { color: #1c1c1a; border-bottom: 0; }
.markdown-body a[href^="http"]::after { content: ""; }

/* ---- 封面 ---- */
.export-cover {
  display: flex;
  flex-direction: column;
  justify-content: center;
  min-height: 88vh;
  padding: 12mm 0;
  page-break-after: always;
  break-after: page;
  border-bottom: 0;
}
.export-cover__rule { width: 64px; height: 3px; background: #1c1c1a; margin-bottom: 20mm; }
.export-cover__title {
  font-size: 30pt;
  font-weight: 700;
  line-height: 1.28;
  letter-spacing: -0.01em;
  margin: 0 0 10mm;
  color: #161615;
}
.export-cover__subtitle { font-size: 11pt; color: #5c5c58; margin: 0 0 4mm; }
.export-cover__meta { margin-top: auto; padding-top: 30mm; font-size: 9.6pt; color: #7a7a74; line-height: 1.9; }
.export-cover__meta strong { color: #44443f; font-weight: 600; }

/* ---- 目录 ---- */
.export-toc { page-break-after: always; break-after: page; }
.export-toc__title {
  font-size: 16pt;
  font-weight: 650;
  margin: 0 0 18px;
  padding-bottom: 8px;
  border-bottom: 1px solid #e5e2dc;
}
.export-toc__list { list-style: none; margin: 0; padding: 0; }
.export-toc__item { margin: 0; padding: 0; }
.export-toc__item a {
  display: flex;
  align-items: baseline;
  gap: 8px;
  padding: 4px 0;
  color: #1c1c1a;
  text-decoration: none;
  border-bottom: 0;
  font-size: 10.4pt;
}
.export-toc__item a::after { content: target-counter(attr(href), page); margin-left: auto; color: #8a8a84; font-size: 9.4pt; font-variant-numeric: tabular-nums; }
.export-toc__item.lvl-2 { padding-left: 16px; }
.export-toc__item.lvl-3 { padding-left: 32px; }
.export-toc__item.lvl-3 a { color: #55554f; font-size: 9.8pt; }
`
}

/** 无 TOC / 无封面时，PDF 正文容器需要的打印容器样式（.pdf-page） */
export const PDF_CONTAINER_CSS = `
.pdf-page { padding: 0; }
/* 无封面时正文顶部的文档标题（与封面标题区分：不进正文 markdown 流） */
.pdf-page > .pdf-title {
  font-family: "Segoe UI", "PingFang SC", "Microsoft YaHei", "Noto Sans SC", system-ui, sans-serif;
  font-size: 2.1em;
  font-weight: 700;
  line-height: 1.28;
  letter-spacing: -0.015em;
  color: #1c1c1a;
  margin: 0 0 0.7em;
}
/* 视频降级块：封面 + 名字 + 路径，样式与导出 HTML 一致 */
.markdown-body .weft-export-video { margin: 1.2em 0; text-align: center; }
.markdown-body .weft-export-video img { display: block; max-width: 100%; margin: 0 auto; }
.markdown-body .weft-export-video__cap { display: flex; flex-direction: column; align-items: center; gap: 3px; margin-top: 8px; }
.markdown-body .weft-export-video__name { font-size: 0.92em; font-weight: 600; color: #44443f; }
.markdown-body .weft-export-video__path { font-size: 0.8em; color: #7a7a74; word-break: break-all; }
`
