import { useState } from 'react'
import { useWeft } from '../store'
import { Icon } from './Icons'
import { bridge } from '../lib/bridge'
import { ContextMenu, type MenuItem } from './ContextMenu'
import { ExportDialog, type ExportFormat } from './ExportDialog'
import type { ExportOptions } from '../lib/export-types'
import type { ExportResult } from '../lib/export'

function loadExport() {
  return import('../lib/export')
}

const LAST_OPTIONS_KEY = 'weft.export.lastOptions'

function loadLastOptions(): ExportOptions | undefined {
  try {
    const raw = localStorage.getItem(LAST_OPTIONS_KEY)
    return raw ? (JSON.parse(raw) as ExportOptions) : undefined
  } catch {
    return undefined
  }
}

function saveLastOptions(options: ExportOptions) {
  try {
    localStorage.setItem(LAST_OPTIONS_KEY, JSON.stringify(options))
  } catch {
    /* 忽略 */
  }
}

export function ExportButton() {
  const docs = useWeft((state) => state.docs)
  const activePath = useWeft((state) => state.activePath)
  const showToast = useWeft((state) => state.showToast)
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null)
  const [dialog, setDialog] = useState<{ format: ExportFormat; docName: string } | null>(null)
  const [busy, setBusy] = useState(false)

  const active = docs.find((doc) => doc.path === activePath)
  const docPath = active && !active.path.startsWith('weft://') ? active.path : null
  const editableContent = active && active.kind === 'markdown' ? active.content : ''

  const reportResult = (result: ExportResult | null) => {
    if (result) showToast(`已导出 ${result.fileName}`)
  }

  const runExport = async (task: () => Promise<ExportResult | null>) => {
    try {
      reportResult(await task())
    } catch (error) {
      showToast(error instanceof Error ? error.message : '导出失败', 'error')
    }
  }

  const runFormat = async (format: ExportFormat, options?: ExportOptions) => {
    if (!active) return
    if (options) saveLastOptions(options)
    const content = editableContent
    const name = active.name
    if (format === 'pdf') {
      await runExport(async () => (await loadExport()).exportPdf(name, content, docPath, options))
    } else if (format === 'html') {
      await runExport(async () => (await loadExport()).exportHtml(content, name, docPath, options))
    } else {
      await runExport(async () => (await loadExport()).exportWord(content, name, docPath, options))
    }
  }

  const openDialog = (format: ExportFormat) => {
    if (!active || active.kind !== 'markdown') {
      showToast('只有 Markdown 文档可以导出')
      return
    }
    setMenu(null)
    setDialog({ format, docName: active.name })
  }

  const exportItems: MenuItem[] = [
    {
      label: 'PDF 文档',
      icon: 'pdf',
      hint: '.pdf',
      onClick: () => openDialog('pdf'),
    },
    {
      label: 'Word 文档',
      icon: 'docx',
      hint: '.docx',
      onClick: () => openDialog('docx'),
    },
    {
      label: 'HTML 文档',
      icon: 'html',
      hint: '.html',
      onClick: () => openDialog('html'),
    },
    { separator: true, label: 'sep' },
    {
      label: 'Markdown',
      icon: 'md',
      hint: '.md',
      onClick: () =>
        active &&
        active.kind === 'markdown' &&
        void runExport(async () => (await loadExport()).exportMarkdown(active.content, active.name)),
    },
    {
      label: '纯文本',
      icon: 'text',
      hint: '.txt',
      onClick: () =>
        active &&
        active.kind === 'markdown' &&
        void runExport(async () => (await loadExport()).exportText(active.content, active.name)),
    },
    { separator: true, label: 'sep' },
    {
      label: '在资源管理器中显示',
      icon: 'external',
      onClick: () => {
        if (!active || active.path.startsWith('weft://')) {
          showToast('当前是演示文档')
          return
        }
        void bridge.fs.showInFolder(active.path)
      },
    },
  ]

  return (
    <>
      <button
        className="icon-btn sidebar__export"
        title="导出"
        onClick={(event) => {
          const rect = (event.currentTarget as HTMLElement).getBoundingClientRect()
          setMenu({ x: rect.left, y: rect.bottom + 6 })
        }}
      >
        <Icon name="download" size={15} />
      </button>
      {menu ? (
        <ContextMenu x={menu.x} y={menu.y} items={exportItems} onClose={() => setMenu(null)} />
      ) : null}
      {dialog ? (
        <ExportDialog
          format={dialog.format}
          docName={dialog.docName}
          markdown={editableContent}
          docPath={docPath}
          initial={loadLastOptions()}
          busy={busy}
          onCancel={() => !busy && setDialog(null)}
          onConfirm={(options) => {
            setBusy(true)
            void runFormat(dialog.format, options).finally(() => {
              setBusy(false)
              setDialog(null)
            })
          }}
        />
      ) : null}
    </>
  )
}
