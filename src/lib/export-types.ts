/**
 * 导出（PDF / HTML / Word）共用类型。
 * 流式排版、打印样式、HTML 阅读文档与 DOCX 各自独立成模块，由 export.ts 统一编排。
 */

export type ExportPaper = 'a4' | 'a5' | 'letter' | 'a3'

export interface ExportOptions {
  /** 纸张；默认 a4 */
  paper?: ExportPaper
  /** 页边距档位；默认 normal */
  margin?: 'narrow' | 'normal' | 'wide'
  /** 是否生成封面页（标题 + 文档名 + 日期）；PDF 默认 true */
  cover?: boolean
  /** 是否生成目录（PDF / Word）；默认 true */
  toc?: boolean
  /** 页眉页脚（PDF）：页眉文档名 + 页脚页码；默认 true */
  headerFooter?: boolean
  /** 是否在顶级标题（h1）前分页（PDF）；默认 false */
  pageBreakH1?: boolean
  /** 文档作者（导出元信息用） */
  author?: string
  /** 文档标题（覆盖从 Markdown 推断的标题） */
  title?: string
}

export const DEFAULT_PDF_OPTIONS: Required<
  Pick<ExportOptions, 'paper' | 'margin' | 'cover' | 'toc' | 'headerFooter' | 'pageBreakH1'>
> = {
  paper: 'a4',
  margin: 'normal',
  cover: true,
  toc: true,
  headerFooter: true,
  pageBreakH1: false,
}

/** 纸张尺寸（mm），供打印 CSS 与预览统一使用 */
export const PAPER_SIZES: Record<ExportPaper, { label: string; width: number; height: number }> = {
  a4: { label: 'A4 (210 × 297 mm)', width: 210, height: 297 },
  a5: { label: 'A5 (148 × 210 mm)', width: 148, height: 210 },
  letter: { label: 'Letter (216 × 279 mm)', width: 216, height: 279 },
  a3: { label: 'A3 (297 × 420 mm)', width: 297, height: 420 },
}

export const MARGIN_PRESETS: Record<'narrow' | 'normal' | 'wide', { label: string; top: number; side: number }> = {
  narrow: { label: '窄', top: 12, side: 12 },
  normal: { label: '标准', top: 20, side: 18 },
  wide: { label: '宽', top: 26, side: 26 },
}
