/**
 * 导出预览壳（设置弹窗里用 iframe 展示）。
 *
 * PDF / DOCX 预览：真实导出的分页发生在主进程 printToPDF（@page）或 Word 里，
 * 在浏览器屏幕渲染时 @page 不生效，所以这里把导出内容套成「桌面背景 + 白纸 + 页边距内边距 + 投影」的纸面。
 * 纸张宽高与页边距取自 options（与真实导出一致）。
 * 桌面 / 纸张颜色与滚动条跟随应用主题：由调用方传入 theme（取应用当前的深浅色）。
 */
import { MARGIN_PRESETS, PAPER_SIZES, type ExportOptions } from './export-types'

export interface PreviewShellTheme {
  dark: boolean
}

/** 桌面 / 滚动条颜色：浅色主题用浅灰，深色主题用深灰，与弹窗底色同一套观感 */
function shellPalette(theme?: PreviewShellTheme) {
  const dark = theme?.dark ?? true
  if (dark) {
    return {
      desk: '#262624',
      paperShadow: '0 1px 2px rgba(0,0,0,.4), 0 14px 40px rgba(0,0,0,.38)',
      tag: 'rgba(255,255,255,.5)',
      scrollThumb: 'rgba(255,255,255,.22)',
      scrollThumbHover: 'rgba(255,255,255,.4)',
    }
  }
  return {
    desk: '#d9d7d2',
    paperShadow: '0 1px 2px rgba(0,0,0,.16), 0 14px 40px rgba(0,0,0,.14)',
    tag: 'rgba(0,0,0,.45)',
    scrollThumb: 'rgba(0,0,0,.2)',
    scrollThumbHover: 'rgba(0,0,0,.36)',
  }
}

function baseShellCss(theme?: PreviewShellTheme) {
  const p = shellPalette(theme)
  return `
html { --xp-zoom: 0.72; height: 100%; -webkit-font-smoothing: subpixel-antialiased; }
html, body { height: 100%; }
body.xp-preview {
  margin: 0;
  background: ${p.desk};
}
.xp-preview .xp-pages {
  box-sizing: border-box;
  height: 100%;
  padding: 26px 18px 40px;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 22px;
  overflow: auto;
}
/* 滚动条跟随主题（Chromium 支持） */
.xp-preview ::-webkit-scrollbar { width: 10px; height: 10px; }
.xp-preview ::-webkit-scrollbar-track { background: transparent; }
.xp-preview ::-webkit-scrollbar-thumb {
  background: ${p.scrollThumb};
  border-radius: 99px;
  border: 3px solid transparent;
  background-clip: content-box;
}
.xp-preview ::-webkit-scrollbar-thumb:hover {
  background: ${p.scrollThumbHover};
  background-clip: content-box;
}
/* 纸面：外层 .xp-paper 是固定尺寸占位盒（按缩放后大小），内层 .xp-paper__inner 用 CSS zoom 缩放。
   zoom 会让 Chromium 按最终尺寸重新栅格化文字（清晰锐利）；之前直接用 transform: scale 是把内容按 1x
   画好再拉伸，文字会发虚。占位盒不能用 zoom（flex + zoom 会把纸张压成细长条），所以缩放只放内层。 */
.xp-paper {
  position: relative;
  flex: none;
  width: calc(var(--paper-real-w) * var(--zoom));
  height: calc(var(--paper-real-h) * var(--zoom));
  background: transparent;
  overflow: visible;
}
.xp-paper__inner {
  width: var(--paper-real-w);
  min-height: var(--paper-real-h);
  zoom: var(--zoom);
  background: #fff;
  box-shadow: var(--shadow-8);
  border-radius: 2px;
  display: flex;
  flex-direction: column;
}
.xp-paper__tag {
  position: absolute;
  top: -17px;
  right: 0;
  font-size: 10px;
  line-height: 1;
  letter-spacing: 0.06em;
  color: ${p.tag};
  font-family: "Segoe UI", "Microsoft YaHei", system-ui, sans-serif;
}
`
}

/** PDF 预览壳：把导出 HTML 包成「纸面 + 应用主题的桌面」 */
export function wrapPdfPreview(html: string, options: ExportOptions, theme?: PreviewShellTheme): string {
  const size = PAPER_SIZES[options.paper ?? 'a4']
  const margin = MARGIN_PRESETS[options.margin ?? 'normal']
  const paperLabel = String(options.paper ?? 'a4').toUpperCase()
  const zoom = 0.72
  const css = `${baseShellCss(theme)}
:root {
  --zoom: var(--xp-zoom, ${zoom});
  --paper-real-w: ${size.width}mm;
  --paper-real-h: ${size.height}mm;
  --content-h: ${size.height}mm;
  --shadow-8: ${shellPalette(theme).paperShadow};
}
.xp-preview .xp-paper__inner > .pdf-page {
  box-sizing: border-box;
  padding: ${margin.top}mm ${margin.side}mm;
  min-height: var(--content-h);
  width: 100%;
  flex: 1 1 auto;
  display: flex;
  flex-direction: column;
}
.xp-preview .xp-paper__inner > .pdf-page > .markdown-body { flex: 1 1 auto; }
/* 预览里正文按屏幕宽度自然换行：避免打印专用的 vh 单位把封面/段落撑高 */
.xp-preview .export-cover { min-height: 0; height: auto; padding: 20mm 0 12mm; }
.xp-preview .export-cover__meta { margin-top: auto; }
`
  const cleaned = html.replace(/@page\s*\{[^}]*\}/g, '')
  return cleaned
    .replace(/<body>/, '<body class="xp-preview">')
    .replace(/<\/head>/, `<style>${css}</style></head>`)
    .replace(
      '<main class="pdf-page">',
      `<div class="xp-pages"><div class="xp-paper"><div class="xp-paper__tag">${paperLabel} · PDF 预览</div><div class="xp-paper__inner"><main class="pdf-page">`
    )
    .replace('</main>', '</main></div></div></div>')
}

/**
 * DOCX 预览壳：用同一份 HTML（A4 网页排版近似 Word 的版式）做「纸面预览」，
 * 外层纸面样式与 PDF 预览一致；真正的 Word 结构由 docx 库生成。
 */
export function wrapDocxPreview(html: string, options: ExportOptions, theme?: PreviewShellTheme): string {
  const size = PAPER_SIZES[options.paper ?? 'a4']
  const margin = MARGIN_PRESETS[options.margin ?? 'normal']
  const zoom = 0.72
  const css = `${baseShellCss(theme)}
:root {
  --zoom: var(--xp-zoom, ${zoom});
  --paper-real-w: ${size.width}mm;
  --paper-real-h: ${size.height}mm;
  --content-h: ${size.height}mm;
  --shadow-8: ${shellPalette(theme).paperShadow};
}
.xp-preview .xp-docx-page {
  box-sizing: border-box;
  width: 100%;
  flex: 1 1 auto;
  padding: ${margin.top}mm ${margin.side}mm;
  font-family: "Microsoft YaHei", "Segoe UI", system-ui, sans-serif;
  font-size: 10.5pt;
  line-height: 1.75;
  color: #1c1c1a;
}
.xp-preview .xp-docx-page .pdf-title { display: none; }
.xp-preview .xp-docx-page h1,
.xp-preview .xp-docx-page h2,
.xp-preview .xp-docx-page h3,
.xp-preview .xp-docx-page h4 { font-family: inherit; color: #1c1c1a; }
.xp-preview .xp-docx-page h1 { font-size: 20pt; }
.xp-preview .xp-docx-page h2 { font-size: 15pt; border-bottom: 1px solid #e5e2dc; padding-bottom: 0.2em; }
.xp-preview .xp-docx-page h3 { font-size: 12pt; }
.xp-preview .xp-docx-page table { font-size: 9.6pt; }
.xp-preview .xp-docx-page pre { font-size: 8.8pt; white-space: pre-wrap; }
`
  const cleaned = html.replace(/@page\s*\{[^}]*\}/g, '')
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8" /><style>${css}</style></head>
<body class="xp-preview"><div class="xp-pages"><div class="xp-paper"><div class="xp-paper__tag">${size.label.split(' ')[0]} · DOCX 预览</div><div class="xp-paper__inner"><div class="xp-docx-page"><div class="markdown-body">${extractMarkdownBody(cleaned)}</div></div></div></div></div></body></html>`
}

function extractMarkdownBody(html: string) {
  const match = /<div class="markdown-body">([\s\S]*)<\/div>\s*<\/main>/.exec(html)
  return match ? match[1] : html
}
