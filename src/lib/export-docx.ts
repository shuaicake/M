/**
 * 把导出用 DOM（已内联图片 / 视频封面 / Mermaid SVG）转换成真正的 Word .docx。
 *
 * 选型：用 docx 库原生构建 OOXML，而不是把 HTML 塞进 .doc。
 * - 标题用内置 Heading 1–6 样式，Word 导航窗格可用；
 * - 列表逐层缩进编号；表格带表头底色与按内容加权的列宽；代码块等宽 + 浅色底纹；
 * - 本地图片 / 视频封面 / Mermaid（SVG 已在资源解析阶段转成 PNG）按原比例嵌入，最大宽按版心折算；
 * - KaTeX 公式：降级为带底纹的行内源码文本（不丢内容；OMML 需要额外 LaTeX 转换器，留待后续）；
 * - 封面页、目录占位、页眉文档名、页脚 "页码 / 总页数" 均可开关。
 */

import {
  AlignmentType,
  TableOfContents,
  BorderStyle,
  Document,
  Footer,
  Header,
  HeadingLevel,
  ImageRun,
  Packer,
  PageBreak,
  PageNumber,
  Paragraph,
  ShadingType,
  Table,
  TableCell,
  TableRow,
  TextRun,
  WidthType,
} from 'docx'
import { MARGIN_PRESETS, PAPER_SIZES, type ExportOptions } from './export-types'

/** 1mm ≈ 56.7twip（1 twip = 1/20pt，1pt ≈ 0.3528mm） */
const TWIP_PER_MM = 56.7
/** CSS px → twip（1px = 0.75pt） */
const TWIP_PER_PX = 15

interface RunSpec {
  text: string
  options?: Record<string, unknown>
}

type InlineItem = RunSpec | { break: true } | { image: HTMLImageElement }

class DocxBuilder {
  private options: ExportOptions
  private maxWidthPx: number
  private maxImageHeightPx: number

  constructor(options: ExportOptions) {
    this.options = options
    const paper = PAPER_SIZES[options.paper ?? 'a4']
    const margin = MARGIN_PRESETS[options.margin ?? 'normal']
    // 版心宽度 → CSS px 约值（96dpi）；图片最大宽度与版心等宽
    this.maxWidthPx = Math.floor(((paper.width - margin.side * 2) * 96) / 25.4)
    // 图片高度上限（留出页眉页脚与段距），避免单张图超出一页
    this.maxImageHeightPx = Math.floor(((paper.height - margin.top * 2) * 96) / 25.4) * 0.82
  }

  /** 版心宽度（twip） */
  private contentWidthTwip() {
    const paper = PAPER_SIZES[this.options.paper ?? 'a4']
    const margin = MARGIN_PRESETS[this.options.margin ?? 'normal']
    return Math.round(paper.width * TWIP_PER_MM - margin.side * 2 * TWIP_PER_MM)
  }

  build(container: HTMLElement, docTitle: string): Document {
    const margin = MARGIN_PRESETS[this.options.margin ?? 'normal']
    const paper = PAPER_SIZES[this.options.paper ?? 'a4']
    const children: Array<Paragraph | Table | TableOfContents> = []

    if (this.options.cover) {
      children.push(...this.buildCover(docTitle))
    }
    if (this.options.toc !== false) {
      children.push(...this.buildToc())
    }
    children.push(...this.blocks(Array.from(container.childNodes), 0, false))

    const headerFooter =
      this.options.headerFooter !== false
        ? {
            headers: {
              default: new Header({
                children: [
                  new Paragraph({
                    alignment: AlignmentType.RIGHT,
                    children: [new TextRun({ text: docTitle || '', size: 16, color: '8A8A84' })],
                  }),
                ],
              }),
            },
            footers: {
              default: new Footer({
                children: [
                  new Paragraph({
                    alignment: AlignmentType.CENTER,
                    children: [
                      new TextRun({
                        children: [PageNumber.CURRENT, ' / ', PageNumber.TOTAL_PAGES],
                        size: 16,
                        color: '8A8A84',
                      }),
                    ],
                  }),
                ],
              }),
            },
          }
        : {}

    return new Document({
      // 打开时自动刷新域：目录里的页码由 Word/WPS 在加载时算好（docx 无法预知分页）
      features: { updateFields: true },
      creator: this.options.author || 'M',
      title: docTitle,
      description: `Exported from M${this.options.author ? ` · ${this.options.author}` : ''}`,
      styles: {
        default: {
          document: {
            run: { font: 'Microsoft YaHei', size: 21 },
            paragraph: { spacing: { line: 320, after: 160 } },
          },
          heading1: {
            run: { font: 'Microsoft YaHei', size: 36, bold: true, color: '1C1C1A' },
            paragraph: { spacing: { before: 320, after: 160 } },
          },
          heading2: {
            run: { font: 'Microsoft YaHei', size: 30, bold: true, color: '1C1C1A' },
            paragraph: { spacing: { before: 280, after: 120 } },
          },
          heading3: {
            run: { font: 'Microsoft YaHei', size: 24, bold: true, color: '1C1C1A' },
            paragraph: { spacing: { before: 240, after: 100 } },
          },
        },
      },
      sections: [
        {
          properties: {
            page: {
              size: {
                width: Math.round(paper.width * TWIP_PER_MM),
                height: Math.round(paper.height * TWIP_PER_MM),
              },
              margin: {
                top: Math.round(margin.top * TWIP_PER_MM),
                bottom: Math.round(margin.top * TWIP_PER_MM),
                left: Math.round(margin.side * TWIP_PER_MM),
                right: Math.round(margin.side * TWIP_PER_MM),
              },
            },
          },
          ...headerFooter,
          children,
        },
      ],
    })
  }

  private buildCover(docTitle: string): Paragraph[] {
    const dateText = new Date().toLocaleDateString('zh-CN', { year: 'numeric', month: 'long', day: 'numeric' })
    const metaParts = [this.options.author, dateText].filter(Boolean).join('  ·  ')
    return [
      new Paragraph({ spacing: { before: 3200 }, children: [] }),
      new Paragraph({
        spacing: { after: 360 },
        children: [new TextRun({ text: '———', color: '1C1C1A', size: 28 })],
      }),
      new Paragraph({
        spacing: { after: 360 },
        children: [new TextRun({ text: docTitle || '未命名文档', bold: true, size: 56 })],
      }),
      new Paragraph({
        spacing: { after: 200 },
        children: [new TextRun({ text: metaParts, size: 22, color: '7A7A74' })],
      }),
      new Paragraph({ children: [new PageBreak()] }),
    ]
  }

  private buildToc(): Array<Paragraph | TableOfContents> {
    // 真正的 Word 目录域：docx 会把正文里的标题自动生成缓存条目（超链接 + 页码占位），
    // 标 dirty 后 Word 打开时会提示「更新域」，更新后页码补齐（WPS 同样支持）
    return [
      new Paragraph({
        spacing: { before: 120, after: 200 },
        children: [new TextRun({ text: '目录', bold: true, size: 32 })],
      }),
      // \h 让条目可点击跳转；\o "1-6" 明确收录一~六级标题；内容由 docx 按标题自动缓存（不再只生成一个空域）
      new TableOfContents('目录', { hyperlink: true, headingStyleRange: '1-6' }),
      new Paragraph({ children: [new PageBreak()] }),
    ]
  }

  private blocks(nodes: Node[], depth: number, inQuote: boolean): Array<Paragraph | Table> {
    const out: Array<Paragraph | Table> = []
    for (const node of nodes) {
      out.push(...this.block(node, depth, inQuote))
    }
    return out
  }

  private block(node: Node, depth: number, inQuote: boolean): Array<Paragraph | Table> {
    if (node.nodeType === Node.TEXT_NODE) {
      const text = (node.textContent || '').replace(/\u00a0/g, ' ')
      if (!text.trim()) return []
      return [new Paragraph({ children: [new TextRun(text)] })]
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return []
    const el = node as HTMLElement
    const tag = el.tagName.toUpperCase()
    if (tag === 'SCRIPT' || tag === 'STYLE') return []

    const heading = HEADING_OF[tag]
    if (heading) {
      const runs = this.inlineRuns(el, {})
      if (!runs.length) return []
      return [new Paragraph({ heading, spacing: { before: 280, after: 120 }, children: runs })]
    }

    if (tag === 'P') {
      return [this.paragraph(el, inQuote)]
    }

    if (tag === 'UL' || tag === 'OL') {
      return this.list(el, tag === 'OL', depth)
    }

    if (tag === 'BLOCKQUOTE') {
      const inner = this.blocks(Array.from(el.childNodes), depth, true)
      return inner.map((block) =>
        block instanceof Paragraph ? this.withQuoteStyle(block) : block
      )
    }

    if (tag === 'PRE') {
      return this.codeBlock(el)
    }

    if (tag === 'TABLE') {
      return [this.table(el as HTMLTableElement)]
    }

    if (tag === 'HR') {
      return [
        new Paragraph({
          border: { bottom: { style: BorderStyle.SINGLE, size: 6, color: 'DDD9D0', space: 1 } },
          spacing: { before: 160, after: 160 },
          children: [],
        }),
      ]
    }

    if (tag === 'FIGURE' || el.classList.contains('weft-figure')) {
      return this.figure(el)
    }

    if (el.classList.contains('math-block')) {
      return [
        new Paragraph({
          alignment: AlignmentType.CENTER,
          spacing: { before: 120, after: 140 },
          shading: { type: ShadingType.CLEAR, fill: 'F7F6F3', color: 'auto' },
          children: [new TextRun({ text: this.formulaText(el).trim(), font: 'Consolas', size: 20 })],
        }),
      ]
    }

    if (el.classList.contains('weft-export-video')) {
      return this.videoFigure(el)
    }

    if (tag === 'IMG') {
      return this.imageParagraph(el as HTMLImageElement, true) ?? []
    }

    // 容器元素：递归子节点
    return this.blocks(Array.from(el.childNodes), depth, inQuote)
  }

  private withQuoteStyle(paragraph: Paragraph): Paragraph {
    // docx 的 Paragraph 只暴露公共 options，按它重建并加上左边框与缩进
    const opts = paragraph.options
    return new Paragraph({
      ...opts,
      indent: { left: 360, ...(opts.indent ?? {}) },
      border: { left: { style: BorderStyle.SINGLE, size: 12, color: 'C9A227', space: 8 } },
    })
  }

  private paragraph(el: Element, inQuote: boolean): Paragraph {
    const runs = this.inlineRuns(el, {})
    const onlyImage = runs.length === 1 && runs[0] instanceof ImageRun
    const base: ConstructorParameters<typeof Paragraph>[0] = {
      alignment: onlyImage ? AlignmentType.CENTER : undefined,
      spacing: { before: 80, after: 180, line: 320 },
      children: runs.length ? runs : [new TextRun('')],
    }
    const p = new Paragraph(base)
    return inQuote ? this.withQuoteStyle(p) : p
  }

  private codeBlock(pre: Element): Paragraph[] {
    const code = (pre.textContent || '').replace(/\t/g, '  ')
    const lines = code.replace(/\r\n/g, '\n').split('\n')
    return lines.map(
      (line) =>
        new Paragraph({
          shading: { type: ShadingType.CLEAR, fill: 'F5F4F1', color: 'auto' },
          spacing: { before: 0, after: 0, line: 280 },
          indent: { left: 240, right: 240 },
          children: [new TextRun({ text: line || ' ', font: 'Consolas', size: 18 })],
        })
    )
  }

  private figure(el: HTMLElement): Array<Paragraph | Table> {
    const out: Array<Paragraph | Table> = []
    const img = el.querySelector('img')
    if (img) out.push(...(this.imageParagraph(img, true) ?? []))
    const caption = el.querySelector('figcaption')?.textContent?.trim()
    if (caption) {
      out.push(
        new Paragraph({
          alignment: AlignmentType.CENTER,
          spacing: { before: 60, after: 200 },
          children: [new TextRun({ text: caption, size: 18, color: '7A7A74', italics: true })],
        })
      )
    }
    return out
  }

  private videoFigure(el: HTMLElement): Array<Paragraph | Table> {
    const out: Array<Paragraph | Table> = []
    const name = el.querySelector('.weft-export-video__name')?.textContent?.trim() || '视频'
    const path = el.querySelector('.weft-export-video__path')?.textContent?.trim() || ''
    const poster = el.querySelector('img')
    if (poster) out.push(...(this.imageParagraph(poster, true) ?? []))
    out.push(
      new Paragraph({
        alignment: AlignmentType.CENTER,
        spacing: { before: 60, after: 180 },
        children: [
          new TextRun({ text: `▶ ${name}`, bold: true, size: 20 }),
          ...(path ? [new TextRun({ text: `（${path}）`, size: 18, color: '7A7A74' })] : []),
        ],
      })
    )
    return out
  }

  private list(list: HTMLElement, ordered: boolean, depth: number): Array<Paragraph | Table> {
    const out: Array<Paragraph | Table> = []
    const items = Array.from(list.children).filter((c) => c.tagName.toUpperCase() === 'LI')
    let index = 1
    for (const li of items) {
      const indent = 240 * (depth + 1)
      // 任务列表：markdown-it 默认把 `- [x]` 当纯文本，这里从第一个文本节点里识别并去掉前缀
      let task = li.getAttribute('data-task')
      const firstText = (li.textContent || '').trim()
      if (!task && /^\[[ xX]\]/.test(firstText)) task = firstText[1].toLowerCase() === 'x' ? 'x' : 'o'
      const marker = ordered ? `${index}.` : '•'
      index += 1
      const runs: Array<TextRun | ImageRun> = []
      if (task === 'x') runs.push(new TextRun({ text: '☑  ' }))
      else if (task === 'o') runs.push(new TextRun({ text: '☐  ' }))
      else runs.push(new TextRun({ text: `${marker}  ` }))

      const nested: HTMLElement[] = []
      const inline: Node[] = []
      let taskPrefixStripped = false
      const flush = () => {
        const collected = this.collectInline(inline, {})
        inline.length = 0
        for (const item of collected) {
          if ('break' in item) runs.push(new TextRun({ text: '', break: 1 }))
          else if ('image' in item) {
            const image = this.imageRun(item.image, Math.min(520, this.maxWidthPx - indent / TWIP_PER_PX))
            if (image) runs.push(image)
          } else {
            let text = item.text
            if (task && !taskPrefixStripped) {
              const stripped = text.replace(/^\s*\[[ xX]\]\s*/, '')
              if (stripped !== text) {
                taskPrefixStripped = true
                text = stripped
                if (!text) continue
              }
            }
            runs.push(new TextRun({ text, ...(item.options as Record<string, unknown>) }))
          }
        }
      }
      for (const child of Array.from(li.childNodes)) {
        const childTag = child.nodeType === Node.ELEMENT_NODE ? (child as HTMLElement).tagName.toUpperCase() : ''
        if (childTag === 'UL' || childTag === 'OL') {
          nested.push(child as HTMLElement)
          continue
        }
        if (isBlockTag(childTag)) {
          flush()
          out.push(...this.block(child, depth + 1, false))
          continue
        }
        inline.push(child)
      }
      flush()
      out.push(
        new Paragraph({
          indent: { left: indent, hanging: 220 },
          spacing: { before: 20, after: 60, line: 300 },
          children: runs,
        })
      )
      for (const sub of nested) {
        out.push(...this.list(sub, sub.tagName.toUpperCase() === 'OL', depth + 1))
      }
    }
    return out
  }

  private table(table: HTMLTableElement): Table {
    const rows = Array.from(table.querySelectorAll('tr'))
    const colCount = Math.max(1, ...rows.map((tr) => tr.children.length))
    const contentW = this.contentWidthTwip()
    // 列宽按内容长度加权（限幅），避免某一列被挤成一条或后面平均分
    const weights: number[] = new Array(colCount).fill(1)
    for (const tr of rows) {
      Array.from(tr.children).forEach((cell, idx) => {
        if (idx >= colCount) return
        const len = Math.min(48, Math.max(4, (cell.textContent || '').trim().length))
        weights[idx] = Math.max(weights[idx], len)
      })
    }
    const sumW = weights.reduce((a, b) => a + b, 0)
    const colWidths = weights.map((w) => Math.max(600, Math.round((contentW * w) / sumW)))

    const tableRows = rows.map((tr) => {
      const isHeader = tr.parentElement?.tagName.toUpperCase() === 'THEAD' || tr.querySelector('th') !== null
      const cells: TableCell[] = []
      Array.from(tr.children).forEach((cell, idx) => {
        const el = cell as HTMLElement
        const collected = this.collectInline(Array.from(el.childNodes), isHeader ? { bold: true } : {})
        const runs: Array<TextRun | ImageRun> = []
        for (const item of collected) {
          if ('break' in item) runs.push(new TextRun({ text: '', break: 1 }))
          else if ('image' in item) {
            const image = this.imageRun(item.image, Math.min(480, colWidths[idx] / TWIP_PER_PX - 12))
            if (image) runs.push(image)
          } else runs.push(new TextRun({ text: item.text, ...(item.options as Record<string, unknown>) }))
        }
        const align = (el.getAttribute('align') || el.style.textAlign || '').toLowerCase()
        const alignment = align === 'center' ? AlignmentType.CENTER : align === 'right' ? AlignmentType.RIGHT : undefined
        cells.push(
          new TableCell({
            width: { size: colWidths[idx] || 1200, type: WidthType.DXA },
            shading: isHeader ? { type: ShadingType.CLEAR, fill: 'F6F4EF', color: 'auto' } : undefined,
            margins: { top: 80, bottom: 80, left: 120, right: 120 },
            children: [
              new Paragraph({
                alignment,
                spacing: { before: 0, after: 0, line: 280 },
                children: runs.length ? runs : [new TextRun('')],
              }),
            ],
          })
        )
      })
      while (cells.length < colCount) {
        cells.push(
          new TableCell({
            width: { size: colWidths[cells.length] || 1200, type: WidthType.DXA },
            children: [new Paragraph({ children: [new TextRun('')] })],
          })
        )
      }
      return new TableRow({ tableHeader: isHeader, children: cells })
    })

    return new Table({
      width: { size: contentW, type: WidthType.DXA },
      columnWidths: colWidths,
      rows: tableRows.length
        ? tableRows
        : [new TableRow({ children: [new TableCell({ children: [new Paragraph({ children: [new TextRun('')] })] })] })],
    })
  }

  /** 递归收集行内 run（粗体 / 斜体 / 删除线 / 行内代码 / 链接 / 行内图片 / 公式） */
  private collectInline(nodes: Node[], ctx: InlineStyle, out: InlineItem[] = []): InlineItem[] {
    for (const node of nodes) {
      if (node.nodeType === Node.TEXT_NODE) {
        const value = (node.textContent || '').replace(/\u00a0/g, ' ')
        if (value) out.push({ text: value, options: this.runOptions(ctx) })
        continue
      }
      if (node.nodeType !== Node.ELEMENT_NODE) continue
      const el = node as HTMLElement
      const tag = el.tagName.toUpperCase()
      if (tag === 'BR') {
        out.push({ break: true })
        continue
      }
      if (tag === 'IMG') {
        out.push({ image: el as HTMLImageElement })
        continue
      }
      if (tag === 'CODE') {
        out.push({ text: el.textContent || '', options: this.runOptions({ ...ctx, code: true }) })
        continue
      }
      if (tag === 'STRONG' || tag === 'B' || tag === 'MARK') {
        this.collectInline(Array.from(el.childNodes), { ...ctx, bold: true }, out)
        continue
      }
      if (tag === 'EM' || tag === 'I') {
        this.collectInline(Array.from(el.childNodes), { ...ctx, italic: true }, out)
        continue
      }
      if (tag === 'DEL' || tag === 'S') {
        this.collectInline(Array.from(el.childNodes), { ...ctx, strike: true }, out)
        continue
      }
      if (tag === 'SPAN' && (el.classList.contains('katex') || el.classList.contains('katex-display'))) {
        const text = this.formulaText(el)
        out.push({ text, options: this.runOptions({ ...ctx, code: true }) })
        continue
      }
      if (tag === 'SPAN' && el.classList.contains('katex-error')) {
        out.push({ text: el.textContent || '', options: this.runOptions(ctx) })
        continue
      }
      if (isBlockTag(tag)) continue
      this.collectInline(Array.from(el.childNodes), ctx, out)
    }
    return out
  }

  private runOptions(ctx: InlineStyle): Record<string, unknown> {
    const options: Record<string, unknown> = {}
    if (ctx.bold) options.bold = true
    if (ctx.italic) options.italics = true
    if (ctx.strike) options.strike = true
    if (ctx.code) {
      options.font = 'Consolas'
      options.shading = { type: ShadingType.CLEAR, fill: 'F0EFEC', color: 'auto' }
    }
    return options
  }

  private inlineRuns(el: Element, ctx: InlineStyle): Array<TextRun | ImageRun> {
    const collected = this.collectInline(Array.from(el.childNodes), ctx)
    const runs: Array<TextRun | ImageRun> = []
    for (const item of collected) {
      if ('break' in item) {
        runs.push(new TextRun({ text: '', break: 1 }))
      } else if ('image' in item) {
        const image = this.imageRun(item.image, this.maxWidthPx)
        if (image) runs.push(image)
      } else {
        runs.push(new TextRun({ text: item.text, ...(item.options as Record<string, unknown>) }))
      }
    }
    return runs
  }

  private formulaText(el: Element): string {
    const annotation = el.querySelector('annotation[encoding="application/x-tex"]')
    return ` ${(annotation?.textContent || el.textContent || '').trim()} `
  }

  private imageRun(img: HTMLImageElement, maxWidthPx: number): ImageRun | null {
    const src = img.getAttribute('src') || ''
    if (!src.startsWith('data:')) return null
    const match = /^data:([^;,]+)(;base64)?,(.*)$/s.exec(src)
    if (!match) return null
    const mime = match[1].toLowerCase()
    const isBase64 = match[2] === ';base64'
    let bytes: Uint8Array
    try {
      if (isBase64) {
        const binary = atob(match[3])
        const arr = new Uint8Array(binary.length)
        for (let i = 0; i < binary.length; i += 1) arr[i] = binary.charCodeAt(i)
        bytes = arr
      } else {
        bytes = new TextEncoder().encode(decodeURIComponent(match[3]))
      }
    } catch {
      return null
    }
    if (!bytes.length) return null
    const type = imageTypeOf(mime)
    let w = Number(img.getAttribute('width') || img.naturalWidth || 0)
    let h = Number(img.getAttribute('height') || img.naturalHeight || 0)
    if (!w || !h) {
      w = 640
      h = 360
    }
    // 按版心宽度与页高上限等比缩放；transformation 用 pt（1px = 0.75pt）
    const scale = Math.min(1, maxWidthPx / w, this.maxImageHeightPx / h)
    const widthPt = Math.max(24, w * scale * 0.75)
    const heightPt = Math.max(24, h * scale * 0.75)
    try {
      return new ImageRun({
        data: bytes,
        type,
        transformation: { width: widthPt, height: heightPt },
      })
    } catch {
      return null
    }
  }

  private imageParagraph(img: HTMLImageElement, center: boolean): Paragraph[] | null {
    const run = this.imageRun(img, this.maxWidthPx)
    if (!run) return null
    return [
      new Paragraph({
        alignment: center ? AlignmentType.CENTER : undefined,
        spacing: { before: 100, after: 160 },
        children: [run],
      }),
    ]
  }
}

interface InlineStyle {
  bold?: boolean
  italic?: boolean
  strike?: boolean
  code?: boolean
}

const HEADING_OF: Record<string, (typeof HeadingLevel)[keyof typeof HeadingLevel] | undefined> = {
  H1: HeadingLevel.HEADING_1,
  H2: HeadingLevel.HEADING_2,
  H3: HeadingLevel.HEADING_3,
  H4: HeadingLevel.HEADING_4,
  H5: HeadingLevel.HEADING_5,
  H6: HeadingLevel.HEADING_6,
}

const BLOCK_TAGS = new Set([
  'P', 'DIV', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'UL', 'OL', 'LI', 'BLOCKQUOTE', 'PRE', 'TABLE', 'HR',
  'FIGURE', 'SECTION', 'ARTICLE', 'HEADER', 'FOOTER', 'ASIDE', 'MAIN', 'DETAILS', 'SUMMARY',
  'THEAD', 'TBODY', 'TR', 'TD', 'TH', 'NAV',
])

function isBlockTag(tag: string) {
  return BLOCK_TAGS.has(tag)
}

function imageTypeOf(mime: string): 'png' | 'jpg' | 'gif' | 'bmp' {
  if (mime.includes('jpeg') || mime.includes('jpg')) return 'jpg'
  if (mime.includes('gif')) return 'gif'
  if (mime.includes('bmp')) return 'bmp'
  return 'png'
}

/** 把容器里的内容构建成 .docx（返回 Blob） */
export function buildDocxFromContainer(container: HTMLElement, docTitle: string, options: ExportOptions): Promise<Blob> {
  const builder = new DocxBuilder(options)
  const doc = builder.build(container, docTitle)
  return Packer.toBlob(doc)
}
