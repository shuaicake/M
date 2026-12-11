import { useCallback, useEffect, useRef, useState } from 'react'
import { useWeft } from '../store'
import { Icon, type IconName } from './Icons'
import { FileTree } from './FileTree'
import { OutlinePanel } from './OutlinePanel'
import { SearchPanel } from './SearchPanel'
import { ExportButton } from './ExportButton'
import { ContextMenu, type MenuItem } from './ContextMenu'
import { bridge } from '../lib/bridge'
import type { SidebarTab } from '../types'

const tabs: { id: SidebarTab; icon: IconName; label: string }[] = [
  { id: 'files', icon: 'folder', label: '文件' },
  { id: 'outline', icon: 'outline', label: '大纲' },
  { id: 'search', icon: 'search', label: '搜索' },
]

const titles: Record<SidebarTab, string> = {
  files: '文件',
  outline: '大纲',
  search: '搜索',
}

export function Sidebar() {
  const sidebarTab = useWeft((state) => state.sidebarTab)
  const sidebarOpen = useWeft((state) => state.sidebarOpen)
  const setSidebarTab = useWeft((state) => state.setSidebarTab)
  const toggleSidebar = useWeft((state) => state.toggleSidebar)
  const width = useWeft((state) => state.settings.sidebarWidth)
  const setSidebarWidth = useWeft((state) => state.setSidebarWidth)
  const setSettingsOpen = useWeft((state) => state.setSettingsOpen)
  const focusMode = useWeft((state) => state.settings.focusMode)
  const setFocusMode = useWeft((state) => state.setFocusMode)
  const rootPath = useWeft((state) => state.rootPath)
  const refreshTree = useWeft((state) => state.refreshTree)
  const headings = useWeft((state) => state.headings)
  const settings = useWeft((state) => state.settings)
  const openFolder = useWeft((state) => state.openFolder)
  const openFileDialog = useWeft((state) => state.openFileDialog)
  const loadFolder = useWeft((state) => state.loadFolder)
  const openFile = useWeft((state) => state.openFile)
  const refreshOutline = useWeft((state) => state.refreshOutline)
  const [openMenu, setOpenMenu] = useState<{ x: number; y: number } | null>(null)
  const [newMenu, setNewMenu] = useState<{ x: number; y: number } | null>(null)
  const [outlineCollapsed, setOutlineCollapsed] = useState<Set<string>>(new Set())

  const dragging = useRef(false)

  const onMove = useCallback(
    (event: MouseEvent) => {
      if (!dragging.current) return
      setSidebarWidth(event.clientX - 52)
    },
    [setSidebarWidth]
  )

  useEffect(() => {
    const up = () => {
      dragging.current = false
      document.body.style.cursor = ''
    }
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', up)
    return () => {
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', up)
    }
  }, [onMove])

  const folderName = rootPath ? rootPath.split(/[\\/]/).filter(Boolean).pop() : '未打开文件夹'

  const leafName = (path: string) => path.split(/[\\/]/).filter(Boolean).pop() ?? path
  const parentName = (path: string) => {
    const parts = path.split(/[\\/]/).filter(Boolean)
    return parts.length > 1 ? parts[parts.length - 2] : ''
  }

  // 类似 IDE 的「打开」：随时切换文件夹、打开单个文件，并列出最近使用项
  const buildOpenMenu = (): MenuItem[] => {
    const items: MenuItem[] = [
      { label: '打开文件夹…', icon: 'folder-open', hint: 'Ctrl+O', onClick: () => void openFolder() },
      { label: '打开文件…', icon: 'file', hint: 'Ctrl+Shift+O', onClick: () => void openFileDialog() },
    ]
    const folders = (settings.recentFolders || []).filter((path) => !path.includes('://')).slice(0, 5)
    const files = Array.from(new Set(settings.recentFiles || []))
      .filter((path) => !path.includes('://'))
      .slice(0, 5)
    if (folders.length) {
      items.push({ label: '最近打开的文件夹', separator: true })
      for (const folder of folders) {
        items.push({
          label: leafName(folder),
          icon: 'folder',
          hint: parentName(folder),
          onClick: () => void loadFolder(folder),
        })
      }
    }
    if (files.length) {
      items.push({ label: '最近打开的文件', separator: true })
      for (const file of files) {
        items.push({
          label: leafName(file),
          icon: 'file',
          hint: parentName(file),
          onClick: () => void openFile(file),
        })
      }
    }
    if (rootPath && !rootPath.includes('://')) {
      items.push({ label: 'sep-current', separator: true })
      items.push({
        label: '在资源管理器中显示当前文件夹',
        icon: 'external',
        onClick: () => void bridge.fs.showInFolder(rootPath),
      })
    }
    return items
  }

  // 新建类操作合并成一个菜单，避免顶栏并排堆四个按钮
  const buildNewMenu = (): MenuItem[] => [
    {
      label: '新建文件',
      icon: 'file',
      hint: 'Ctrl+N',
      onClick: () => window.dispatchEvent(new CustomEvent('weft:new-file')),
    },
    {
      label: '新建文件夹',
      icon: 'folder-plus',
      onClick: () => window.dispatchEvent(new CustomEvent('weft:new-folder')),
    },
  ]

  return (
    <>
      <div className="rail">
        <button
          className={`rail__btn ${sidebarOpen ? 'is-active' : ''}`}
          title="显示 / 收起侧栏 (Ctrl+\\)"
          onClick={toggleSidebar}
        >
          <Icon name="panel" size={18} />
        </button>
        <div className="rail__spacer" />
        <button
          className={`rail__btn ${focusMode ? 'is-active' : ''}`}
          title="专注模式"
          onClick={() => setFocusMode(!focusMode)}
        >
          <Icon name="focus" size={18} />
        </button>
        <button className="rail__btn" title="设置 (Ctrl+,)" onClick={() => setSettingsOpen(true)}>
          <Icon name="settings" size={18} />
        </button>
      </div>

      {sidebarOpen ? (
        <aside className="sidebar" style={{ width }}>
          <div className="sidebar__header">
            <div className="sidebar__tabs">
              <div
                className="sidebar__seg"
                style={{ gridTemplateColumns: `repeat(${tabs.length}, minmax(0, 1fr))` }}
                role="tablist"
                aria-label="侧栏视图"
              >
                {tabs.map((tab) => (
                  <button
                    key={tab.id}
                    type="button"
                    role="tab"
                    aria-selected={sidebarTab === tab.id}
                    className={sidebarTab === tab.id ? 'is-active' : ''}
                    title={tab.label}
                    onClick={() => {
                      setSidebarTab(tab.id)
                      setOpenMenu(null)
                      setNewMenu(null)
                    }}
                  >
                    <Icon name={tab.icon} size={15} />
                    <span className="sidebar__tab-label">{tab.label}</span>
                  </button>
                ))}
              </div>
            </div>
            <div className="sidebar__strip">
              <div className="sidebar__eyebrow" title={rootPath ?? ''}>
                {sidebarTab === 'files' ? folderName : titles[sidebarTab]}
              </div>
              <div className="sidebar__actions">
                {sidebarTab === 'files' ? (
                  <>
                    <button
                      className="icon-btn"
                      title="打开文件或文件夹 (Ctrl+O)"
                      onClick={(event) => {
                        const rect = (event.currentTarget as HTMLElement).getBoundingClientRect()
                        setOpenMenu({ x: Math.max(8, rect.right - 210), y: rect.bottom + 6 })
                      }}
                    >
                      <Icon name="folder-open" size={15} />
                    </button>
                    <button
                      className="icon-btn"
                      title="新建文件或文件夹"
                      onClick={(event) => {
                        const rect = (event.currentTarget as HTMLElement).getBoundingClientRect()
                        setNewMenu({ x: Math.max(8, rect.right - 172), y: rect.bottom + 6 })
                      }}
                    >
                      <Icon name="plus" size={15} />
                    </button>
                    <button className="icon-btn" title="刷新" onClick={() => void refreshTree()}>
                      <Icon name="refresh" size={14} />
                    </button>
                  </>
                ) : null}
                {sidebarTab === 'outline' ? (
                  <>
                    <button className="icon-btn" title="刷新大纲" onClick={() => void refreshOutline()}>
                      <Icon name="refresh" size={14} />
                    </button>
                    {headings.length ? (
                      <button
                        className={`icon-btn sidebar__fold ${outlineCollapsed.size ? 'is-collapsed' : ''}`}
                        title={outlineCollapsed.size ? '全部展开' : '收起二级'}
                        onClick={() =>
                          setOutlineCollapsed((prev) =>
                            prev.size
                              ? new Set()
                              : new Set(headings.filter((item) => item.level <= 2).map((item) => item.id))
                          )
                        }
                      >
                        <Icon name="chevron" size={13} />
                      </button>
                    ) : null}
                    <ExportButton />
                  </>
                ) : null}
                {sidebarTab === 'search' ? (
                  <button
                    className="icon-btn"
                    title="刷新搜索结果"
                    onClick={() => window.dispatchEvent(new CustomEvent('weft:refresh-search'))}
                  >
                    <Icon name="refresh" size={14} />
                  </button>
                ) : null}
              </div>
            </div>
          </div>
          <div className="sidebar__body">
            {sidebarTab === 'files' ? <FileTree /> : null}
            {sidebarTab === 'outline' ? (
              <OutlinePanel collapsed={outlineCollapsed} setCollapsed={setOutlineCollapsed} />
            ) : null}
            {sidebarTab === 'search' ? <SearchPanel /> : null}
          </div>
          <div
            style={{
              position: 'absolute',
              top: 0,
              bottom: 0,
              right: -2,
              width: 6,
              cursor: 'col-resize',
              zIndex: 5,
            }}
            onMouseDown={() => {
              dragging.current = true
              document.body.style.cursor = 'col-resize'
            }}
          />
        </aside>
      ) : null}

      {openMenu ? (
        <ContextMenu x={openMenu.x} y={openMenu.y} items={buildOpenMenu()} onClose={() => setOpenMenu(null)} />
      ) : null}
      {newMenu ? (
        <ContextMenu x={newMenu.x} y={newMenu.y} items={buildNewMenu()} onClose={() => setNewMenu(null)} />
      ) : null}
    </>
  )
}
