import { useState } from 'react'
import { useWeft } from '../store'
import { Icon } from './Icons'
import { bridge } from '../lib/bridge'
import { ContextMenu, type MenuItem } from './ContextMenu'

function loadExport() {
  return import('../lib/export')
}

export function ExportButton() {
  const docs = useWeft((state) => state.docs)
  const activePath = useWeft((state) => state.activePath)
  const rootPath = useWeft((state) => state.rootPath)
  const showToast = useWeft((state) => state.showToast)
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null)

  const active = docs.find((doc) => doc.path === activePath)
  const docPath = active && !active.path.startsWith('weft://') ? active.path : null

  const runExport = async (task: () => Promise<string | null>) => {
    try {
      const target = await task()
      if (target) showToast(`已导出 ${target.split(/[\\/]/).pop()}`)
    } catch (error) {
      showToast(error instanceof Error ? error.message : '导出失败', 'error')
    }
  }

  const exportItems: MenuItem[] = [
    {
      label: 'PDF 文档',
      icon: 'pdf',
      hint: 'Ctrl+Shift+E',
      onClick: () =>
        active &&
        void runExport(async () => {
          const { exportPdf } = await loadExport()
          return exportPdf(active.name, active.content, docPath)
        }),
    },
    {
      label: 'HTML 网页',
      icon: 'html',
      onClick: () =>
        active &&
        void runExport(async () => {
          const { exportHtml } = await loadExport()
          return exportHtml(active.content, active.name, docPath)
        }),
    },
    {
      label: 'Word 文档 (.doc)',
      onClick: () =>
        active &&
        void runExport(async () => {
          const { exportWord } = await loadExport()
          return exportWord(active.content, active.name, docPath)
        }),
    },
    { separator: true, label: 'sep' },
    {
      label: 'Markdown 源文件',
      hint: '.md',
      onClick: () =>
        active &&
        void runExport(async () => {
          const { exportMarkdown } = await loadExport()
          return exportMarkdown(active.content, active.name)
        }),
    },
    {
      label: '纯文本',
      hint: '.txt',
      onClick: () =>
        active &&
        void runExport(async () => {
          const { exportText } = await loadExport()
          return exportText(active.content, active.name)
        }),
    },
    { separator: true, label: 'sep' },
    {
      label: '复制为 Markdown',
      onClick: () =>
        active &&
        void loadExport()
          .then(({ copyAsMarkdown }) => copyAsMarkdown(active.content))
          .then(() => showToast('已复制 Markdown')),
    },
    {
      label: '复制为富文本',
      onClick: () =>
        active &&
        void loadExport()
          .then(({ copyAsHtml }) => copyAsHtml(active.content, docPath))
          .then(() => showToast('已复制富文本')),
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
        title="导出 (Ctrl+Shift+E)"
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
    </>
  )
}