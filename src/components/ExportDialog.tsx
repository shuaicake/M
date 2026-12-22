import { useEffect, useMemo, useRef, useState } from 'react'
import { Icon, type IconName } from './Icons'
import {
  DEFAULT_PDF_OPTIONS,
  MARGIN_PRESETS,
  PAPER_SIZES,
  type ExportOptions,
  type ExportPaper,
} from '../lib/export-types'

export type ExportFormat = 'pdf' | 'html' | 'docx'

interface Props {
  format: ExportFormat
  docName: string
  markdown: string
  docPath: string | null
  initial?: ExportOptions
  busy?: boolean
  onConfirm: (options: ExportOptions) => void
  onCancel: () => void
}

const FORMAT_LABEL: Record<ExportFormat, string> = {
  pdf: '导出 PDF 文档',
  docx: '导出 Word 文档',
  html: '导出 HTML 文档',
}
const FORMAT_EXT: Record<ExportFormat, string> = {
  pdf: '.pdf',
  docx: '.docx',
  html: '.html',
}
const FORMAT_ICON: Record<ExportFormat, IconName> = {
  pdf: 'pdf',
  docx: 'docx',
  html: 'html',
}
const HELP_TEXT: Record<ExportFormat, string> = {
  pdf: '导出为 A4 矢量 PDF：文字可选中复制，公式与图表保持矢量清晰。封面 / 目录 / 页眉页脚 / 一级标题另起一页均可开关。',
  docx: '导出真正的 Word 文档（.docx）：标题用内置「标题 1–6」样式（导航窗格可用）、原生表格、等宽代码块、图片嵌入、页眉文档名与页脚页码。导出后可用系统 Word / WPS 打开并继续编辑。',
  html: '单个自包含 HTML，离线可读：内嵌样式、图片、图表与公式；带侧栏目录（滚动高亮、可折叠）、代码一键复制、图片点击放大、右上角可切换跟随系统 / 浅色 / 深色主题；按 Ctrl+P 打印也干净。',
}


/** 应用当前解析后的深浅色（system 主题下取系统偏好），供预览桌面背景与滚动条配色 */
function resolveAppDark(): boolean {
  const declared = (document.documentElement.dataset.theme || document.documentElement.getAttribute('data-theme') || '').toLowerCase()
  if (declared === 'dark') return true
  if (declared === 'light') return false
  return window.matchMedia?.('(prefers-color-scheme: dark)').matches ?? true
}

/**
 * 导出设置对话框：左侧实时纸面预览 + 右侧紧凑选项栏。
 * 预览用 iframe 承载与最终产物「同一个构建函数」生成的结果：
 * - PDF / DOCX：导出 HTML 套上「跟随应用主题的桌面 + 白纸 + 页边距 + 投影」纸面壳（@page 在屏幕下不生效，故做屏幕模拟）；
 * - HTML：就是导出后的阅读文档本身（可点目录、复制代码、切主题）。
 */
export function ExportDialog({ format, docName, markdown, docPath, initial, busy, onConfirm, onCancel }: Props) {
  const [paper, setPaper] = useState<ExportPaper>(initial?.paper ?? DEFAULT_PDF_OPTIONS.paper)
  const [margin, setMargin] = useState<NonNullable<ExportOptions['margin']>>(initial?.margin ?? DEFAULT_PDF_OPTIONS.margin)
  const [cover, setCover] = useState(initial?.cover ?? DEFAULT_PDF_OPTIONS.cover)
  const [toc, setToc] = useState(initial?.toc ?? DEFAULT_PDF_OPTIONS.toc)
  const [headerFooter, setHeaderFooter] = useState(initial?.headerFooter ?? DEFAULT_PDF_OPTIONS.headerFooter)
  const [pageBreakH1, setPageBreakH1] = useState(initial?.pageBreakH1 ?? DEFAULT_PDF_OPTIONS.pageBreakH1)
  const [previewHtml, setPreviewHtml] = useState('')
  const [previewLoading, setPreviewLoading] = useState(false)
  const [previewError, setPreviewError] = useState('')
  const [reloadTick, setReloadTick] = useState(0)
  /** 预览缩放（Ctrl + 滚轮或按钮）：PDF / DOCX 纸面默认 72%，HTML 默认 100%；切换格式时重置 */
  const [zoom, setZoom] = useState(() => (format === 'html' ? 1 : 0.72))
  const stageRef = useRef<HTMLDivElement | null>(null)
  const previewSeq = useRef(0)
  const previewTimer = useRef<number | undefined>(undefined)
  const appDark = useMemo(() => resolveAppDark(), [])

  const isPdf = format === 'pdf'
  const isHtml = format === 'html'
  const isDocx = format === 'docx'

  useEffect(() => {
    setZoom(format === 'html' ? 1 : 0.72)
  }, [format])

  const baseName = useMemo(() => docName.replace(/\.[^.]+$/, ''), [docName])

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        onCancel()
      }
      if (event.key === 'Enter' && !busy && (event.target as HTMLElement | null)?.tagName !== 'SELECT') {
        event.preventDefault()
        onConfirm(buildOptions())
      }
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [onCancel, busy])

  const buildOptions = (): ExportOptions => ({
    paper,
    margin,
    cover,
    toc,
    headerFooter,
    pageBreakH1,
  })

  // 预览：与最终导出走同一个构建函数（buildExportPreview），选项变化后短延迟刷新
  useEffect(() => {
    const seq = previewSeq.current + 1
    previewSeq.current = seq
    window.clearTimeout(previewTimer.current)
    previewTimer.current = window.setTimeout(() => {
      setPreviewLoading(true)
      setPreviewError('')
      import('../lib/export')
        .then(async ({ buildExportPreview }) => {
          const options = buildOptions()
          const result = await buildExportPreview(markdown, format === 'html' ? 'html' : 'pdf', docName, docPath, options)
          if (format === 'html') return result.html
          const { wrapPdfPreview, wrapDocxPreview } = await import('../lib/export-preview')
          return format === 'pdf'
            ? wrapPdfPreview(result.html, options, { dark: appDark })
            : wrapDocxPreview(result.html, options, { dark: appDark })
        })
        .then((html) => {
          if (previewSeq.current !== seq) return
          setPreviewHtml(html)
          setPreviewLoading(false)
        })
        .catch((error) => {
          if (previewSeq.current !== seq) return
          setPreviewError(error instanceof Error ? error.message : '预览生成失败')
          setPreviewLoading(false)
        })
    }, 260)
    return () => window.clearTimeout(previewTimer.current)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [appDark, format, markdown, docName, docPath, paper, margin, cover, toc, headerFooter, pageBreakH1, reloadTick])

  // 把缩放比例同步进预览 iframe：PDF / DOCX 纸面壳读 --xp-zoom；HTML 阅读文档整体缩放（zoom 在 body 上，
  // 不动 documentElement —— 阅读文档的 fixed 顶栏/侧栏跟着一起缩放才不诡异）
  useEffect(() => {
    const stage = stageRef.current
    const frame = stage?.querySelector<HTMLIFrameElement>('iframe.export-preview__frame')
    const doc = frame?.contentDocument
    if (!doc) return
    if (format === 'html') {
      doc.body.style.zoom = zoom === 1 ? '' : String(zoom)
    } else {
      doc.documentElement.style.setProperty('--xp-zoom', String(zoom))
    }
  }, [zoom, previewHtml, format, reloadTick])

  // Ctrl + 滚轮缩放预览（PDF / DOCX 0.35 ~ 1.6，HTML 0.5 ~ 2.0）
  // 注意：滚轮事件发生在 iframe 内部时不会冒泡到外层 stage（跨文档边界不冒泡），
  // 所以监听要挂到 iframe 自己的 contentWindow 上，并且要等 iframe 加载完（预览生成）后挂。
  // 丝滑：触控板捏合 / 高精度滚轮每格 delta 很小，按 deltaY 连续换算（而不是固定 ±8%），
  // 用 rAF 合帧再 setState，避免一帧内多次渲染。
  useEffect(() => {
    const stage = stageRef.current
    const frame = stage?.querySelector<HTMLIFrameElement>('iframe.export-preview__frame')
    const win = frame?.contentWindow
    if (!win) return
    let pending = 0
    let raf = 0
    const min = format === 'html' ? 0.5 : 0.35
    const max = format === 'html' ? 2 : 1.6
    const commit = () => {
      raf = 0
      const delta = pending
      pending = 0
      if (!delta) return
      setZoom((current) => {
        // 连续缩放：当前比例 × e^(k·delta)，越小越细腻；wheel 一格 ≈ 120，对应约 ×1.06
        const next = current * Math.exp(delta * 0.0005)
        return Math.min(max, Math.max(min, Math.round(next * 1000) / 1000))
      })
    }
    const applyWheel = (event: WheelEvent) => {
      if (!event.ctrlKey && !event.metaKey) return
      event.preventDefault()
      // 归一化 wheel 单位：行/页模式换算成像素
      let dy = event.deltaY
      if (event.deltaMode === 1) dy *= 16
      else if (event.deltaMode === 2) dy *= 400
      pending += dy
      if (!raf) raf = requestAnimationFrame(commit)
    }
    win.addEventListener('wheel', applyWheel, { passive: false })
    stage?.addEventListener('wheel', applyWheel, { passive: false })
    return () => {
      if (raf) cancelAnimationFrame(raf)
      try { win.removeEventListener('wheel', applyWheel) } catch { /* iframe 可能已销毁 */ }
      stage?.removeEventListener('wheel', applyWheel)
    }
  }, [format, previewHtml, reloadTick])

  const confirm = () => onConfirm(buildOptions())

  const previewTitle = isPdf ? 'PDF 预览' : isDocx ? 'DOCX 预览' : 'HTML 预览'
  const paperLabel = PAPER_SIZES[paper].label.split(' ')[0]
  const previewMeta = previewError
    ? '预览失败'
    : previewLoading
      ? '正在生成预览…'
      : isHtml
        ? '可离线打开 · 右上角可切换主题'
        : `${paperLabel} · ${MARGIN_PRESETS[margin].label}边距`

  return (
    <div className="folder-ask__overlay" onMouseDown={onCancel}>
      <div
        className={`folder-ask export-dialog export-dialog--preview${isHtml ? ' export-dialog--single' : ''}`}
        role="dialog"
        aria-modal="true"
        aria-labelledby="export-dialog-title"
        onMouseDown={(event) => event.stopPropagation()}
      >
        <header className="export-dialog__head">
          <div className="export-dialog__heading">
            <span className="export-dialog__eyebrow">
              <Icon name={FORMAT_ICON[format]} size={12} />
              {FORMAT_LABEL[format]}
            </span>
            <h2 className="export-dialog__title" id="export-dialog-title" title={docName}>
              {baseName}
              <span className="export-dialog__ext">{FORMAT_EXT[format]}</span>
            </h2>
          </div>
          <div className="export-dialog__head-right">
            <span className="export-dialog__info" tabIndex={0} role="note" aria-label={HELP_TEXT[format]}>
              <Icon name="info" size={14} />
              <span className="export-dialog__tip" role="tooltip">
                {HELP_TEXT[format]}
              </span>
            </span>
            <button className="folder-ask__close" onClick={onCancel} aria-label="取消">
              <Icon name="close" size={13} />
            </button>
          </div>
        </header>

        <div className="export-dialog__layout">
          <section className="export-preview" aria-label={previewTitle}>
            <div className="export-preview__bar">
              <span className="export-preview__label">{previewTitle}</span>
              <span className={`export-preview__meta${previewError ? ' is-error' : ''}`}>{previewMeta}</span>
              <span className="export-preview__zoom" title="Ctrl + 滚轮缩放预览">
                <button
                  type="button"
                  className="export-preview__zoom-btn"
                  aria-label="缩小预览"
                  onClick={() => setZoom((z) => Math.max(isHtml ? 0.5 : 0.35, Math.round((z - 0.08) * 100) / 100))}
                >
                  −
                </button>
                <span className="export-preview__zoom-val">{Math.round(zoom * 100)}%</span>
                <button
                  type="button"
                  className="export-preview__zoom-btn"
                  aria-label="放大预览"
                  onClick={() => setZoom((z) => Math.min(isHtml ? 2 : 1.6, Math.round((z + 0.08) * 100) / 100))}
                >
                  +
                </button>
              </span>
              <button
                type="button"
                className="export-preview__reload"
                title="重新生成预览"
                aria-label="重新生成预览"
                onClick={() => setReloadTick((n) => n + 1)}
              >
                <Icon name="refresh" size={12} />
              </button>
            </div>

            <div ref={stageRef} className={`export-preview__stage is-${format}${appDark ? ' is-dark-ui' : ' is-light-ui'}`}>
              {previewError ? (
                <div className="export-preview__empty">
                  <span>{previewError}</span>
                  <button type="button" className="export-preview__retry" onClick={() => setReloadTick((n) => n + 1)}>
                    重试
                  </button>
                </div>
              ) : previewHtml ? (
                // sandbox 允许脚本：预览里可以真实点主题按钮、折叠目录、复制代码；同时仍阻止表单/弹窗/顶层跳转
                <iframe
                  key={`${format}:${reloadTick}`}
                  title={previewTitle}
                  className="export-preview__frame"
                  sandbox="allow-same-origin allow-scripts"
                  srcDoc={previewHtml}
                />
              ) : (
                <div className="export-preview__empty">正在生成预览…</div>
              )}
            </div>
          </section>

          {(isPdf || isDocx) && (
            <aside className="export-dialog__side" aria-label="导出设置">
              <section className="export-dialog__group">
                <div className="export-dialog__label">页面</div>
                <div className="export-dialog__col">
                  <label className="export-dialog__field">
                    <span>纸张</span>
                    <select value={paper} onChange={(event) => setPaper(event.target.value as ExportPaper)}>
                      {(Object.keys(PAPER_SIZES) as ExportPaper[]).map((key) => (
                        <option key={key} value={key}>
                          {PAPER_SIZES[key].label}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="export-dialog__field">
                    <span>页边距</span>
                    <select value={margin} onChange={(event) => setMargin(event.target.value as typeof margin)}>
                      {(Object.keys(MARGIN_PRESETS) as Array<keyof typeof MARGIN_PRESETS>).map((key) => (
                        <option key={key} value={key}>
                          {MARGIN_PRESETS[key].label}
                        </option>
                      ))}
                    </select>
                  </label>
                </div>
              </section>

              <section className="export-dialog__group">
                <div className="export-dialog__label">版式</div>
                <div className="export-dialog__checks">
                  <label className="export-dialog__check">
                    <input type="checkbox" checked={cover} onChange={(event) => setCover(event.target.checked)} />
                    <span>封面页</span>
                  </label>
                  <label className="export-dialog__check">
                    <input type="checkbox" checked={toc} onChange={(event) => setToc(event.target.checked)} />
                    <span>{isDocx ? '目录（Word 目录域）' : '目录（含页码）'}</span>
                  </label>
                  <label className="export-dialog__check">
                    <input type="checkbox" checked={headerFooter} onChange={(event) => setHeaderFooter(event.target.checked)} />
                    <span>页眉页脚（文档名 / 页码）</span>
                  </label>
                  {isPdf && (
                    <label className="export-dialog__check">
                      <input type="checkbox" checked={pageBreakH1} onChange={(event) => setPageBreakH1(event.target.checked)} />
                      <span>一级标题另起一页</span>
                    </label>
                  )}
                </div>
              </section>
            </aside>
          )}
        </div>

        <footer className="export-dialog__foot">
          <span className="export-dialog__foot-hint">Esc 取消 · Enter 导出</span>
          <div className="export-dialog__actions">
            <button className="export-dialog__cancel" onClick={onCancel} disabled={busy}>
              取消
            </button>
            <button className="export-dialog__confirm" onClick={confirm} disabled={busy}>
              {busy ? '正在导出…' : '导出'}
            </button>
          </div>
        </footer>
      </div>
    </div>
  )
}
