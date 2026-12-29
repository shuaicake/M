import {
  lazy,
  memo,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useState,
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
  type ReactElement,
} from 'react'
import { TitleBar } from './components/TitleBar'
import { Sidebar } from './components/Sidebar'
import { PaneTabs } from './components/PaneTabs'
import { StatusBar } from './components/StatusBar'
import { NameDialog } from './components/NameDialog'
import { FileDropOverlay } from './components/FileDropOverlay'
import { OpenFolderDialog } from './components/OpenFolderDialog'
import { SettingsDialog } from './components/SettingsDialog'
import { Icon, MMark } from './components/Icons'
import { isSelfWrite, paneIdsOf, useM } from './store'
import { bridge } from './lib/bridge'
import { matchesAction } from './lib/keymap'
import { extractHeadings } from './lib/text'
import { clearDocHistory } from './lib/doc-history'
import type { DocTab, EditorMode, PaneId, PaneNode } from './types'
import { OutlineScrollSpy } from './components/OutlineScrollSpy'
import { installOverlayScrollbars } from './lib/overlay-scrollbar'

const WysiwygEditor = lazy(() =>
  import('./components/WysiwygEditor').then((mod) => ({ default: mod.WysiwygEditor }))
)
const SourceEditor = lazy(() =>
  import('./components/SourceEditor').then((mod) => ({ default: mod.SourceEditor }))
)
const CodeFileEditor = lazy(() =>
  import('./components/CodeFileEditor').then((mod) => ({ default: mod.CodeFileEditor }))
)
const ImageViewer = lazy(() =>
  import('./components/ImageViewer').then((mod) => ({ default: mod.ImageViewer }))
)
const VideoViewer = lazy(() =>
  import('./components/VideoViewer').then((mod) => ({ default: mod.VideoViewer }))
)
const CommandPalette = lazy(() =>
  import('./components/CommandPalette').then((mod) => ({ default: mod.CommandPalette }))
)
const FindBar = lazy(() =>
  import('./components/FindBar').then((mod) => ({ default: mod.FindBar }))
)

const PaneEditor = memo(function PaneEditor({
  doc,
  pane,
  mode,
  active,
}: {
  doc: DocTab
  pane: PaneId
  mode: EditorMode
  active: boolean
}) {
  const onChange = useCallback(
    (next: string) => useM.getState().updateDoc(doc.path, next),
    [doc.path],
  )
  const paneKey = `${pane}:${doc.path}`
  if (doc.kind === 'image') {
    return (
      <Suspense fallback={<div className="editor-loading">正在打开图片…</div>}>
        <ImageViewer key={paneKey} path={doc.path} name={doc.name} />
      </Suspense>
    )
  }
  if (doc.kind === 'video') {
    return (
      <Suspense fallback={<div className="editor-loading">正在打开视频…</div>}>
        <VideoViewer key={paneKey} path={doc.path} name={doc.name} active={active} />
      </Suspense>
    )
  }
  if (doc.kind === 'code') {
    return (
      <Suspense fallback={<div className="editor-loading">正在打开文件…</div>}>
        <CodeFileEditor
          key={paneKey}
          path={doc.path}
          content={doc.content}
          active={active}
          onChange={onChange}
        />
      </Suspense>
    )
  }
  if (mode === 'source') {
    return (
      <Suspense fallback={<div className="editor-loading">正在装载编辑器…</div>}>
        <SourceEditor key={paneKey} path={doc.path} markdown={doc.content} onChange={onChange} />
      </Suspense>
    )
  }
  return (
    <Suspense fallback={<div className="editor-loading">正在铺开稿纸…</div>}>
      <WysiwygEditor
        key={paneKey}
        path={doc.path}
        markdown={doc.content}
        editable={mode !== 'read'}
        onChange={onChange}
      />
    </Suspense>
  )
})

let treeRefreshTimer: number | null = null
function scheduleTreeRefresh() {
  if (treeRefreshTimer) window.clearTimeout(treeRefreshTimer)
  treeRefreshTimer = window.setTimeout(() => {
    treeRefreshTimer = null
    void useM.getState().refreshTree()
  }, 700)
}

/** Ctrl+Alt+方向键：按几何位置跳到最近的相邻窗格 */
function focusPaneInDirection(dir: 'left' | 'right' | 'up' | 'down') {
  const state = useM.getState()
  const panes = Array.from(document.querySelectorAll<HTMLElement>('.editor-pane[data-pane]'))
  const current = panes.find((el) => el.dataset.pane === state.activePane)
  if (!current) return
  const from = current.getBoundingClientRect()
  const fx = from.left + from.width / 2
  const fy = from.top + from.height / 2
  let best: { id: string; dist: number } | null = null
  for (const el of panes) {
    if (el === current) continue
    const rect = el.getBoundingClientRect()
    const dx = rect.left + rect.width / 2 - fx
    const dy = rect.top + rect.height / 2 - fy
    const inDirection =
      dir === 'left' ? dx < -1 : dir === 'right' ? dx > 1 : dir === 'up' ? dy < -1 : dy > 1
    if (!inDirection) continue
    const dist = Math.abs(dx) + Math.abs(dy)
    if (!best || dist < best.dist) best = { id: el.dataset.pane!, dist }
  }
  if (best) state.focusPane(best.id)
}

/** 文档在当前工作区内的相对路径段；不在工作区内返回 null */
function rootRelativeParts(docPath: string, rootPath: string): string[] | null {
  const toSlash = (value: string) => value.replace(/\\/g, '/')
  const root = toSlash(rootPath).replace(/\/+$/, '')
  const doc = toSlash(docPath)
  const rootLower = root.toLowerCase()
  const docLower = doc.toLowerCase()
  if (docLower === rootLower) return []
  if (!docLower.startsWith(`${rootLower}/`)) return null
  return doc.slice(root.length).split('/').filter(Boolean)
}

export default function App() {
  const ready = useM((state) => state.ready)
  const docs = useM((state) => state.docs)
  const activePath = useM((state) => state.activePath)
  const mode = useM((state) => state.settings.editorMode)
  const fontSize = useM((state) => state.settings.fontSize)
  const focusMode = useM((state) => state.settings.focusMode)
  const theme = useM((state) => state.theme)
  const toast = useM((state) => state.toast)
  const findOpen = useM((state) => state.findOpen)
  const rootPath = useM((state) => state.rootPath)
  const layout = useM((state) => state.layout)
  const panePaths = useM((state) => state.panePaths)
  const activePane = useM((state) => state.activePane)
  const recentFiles = useM((state) => state.settings.recentFiles)
  const folderAsk = useM((state) => state.folderAsk)

  const active = docs.find((doc) => doc.path === activePath) ?? null
  const paneCount = paneIdsOf(layout).length
  const isSplit = paneCount > 1

  const renderPane = (pane: PaneId) => {
    const preferred = panePaths[pane] ?? null
    const doc =
      docs.find((item) => item.path === preferred && item.group === pane) ??
      docs.filter((item) => item.group === pane).slice(-1)[0] ??
      null
    const relativeParts =
      doc && !doc.path.startsWith('m://') && rootPath && !rootPath.startsWith('m://')
        ? rootRelativeParts(doc.path, rootPath)
        : null
    const crumbs = !relativeParts
      ? doc && !doc.path.startsWith('m://') && rootPath && !rootPath.startsWith('m://')
        ? // 工作区外的游离文件：没有可截断的相对路径，直接显示完整路径层级
          doc.path.split(/[\\/]/).filter(Boolean)
        : []
      : relativeParts
    return (
      <div
        key={pane}
        data-group={pane}
        data-pane={pane}
        className={`editor-pane${activePane === pane ? ' is-active' : ''}`}
        onFocusCapture={() => useM.getState().focusPane(pane)}
      >
        <PaneTabs
          pane={pane}
          onClosePane={paneCount > 1 ? () => useM.getState().closePane(pane) : undefined}
        />
        {crumbs.length ? (
          <div className="pane-crumbs">
            {crumbs.map((part, index) => (
              <span
                key={`${index}:${part}`}
                className={`pane-crumbs__part${index === crumbs.length - 1 ? ' is-last' : ''}`}
              >
                {part}
              </span>
            ))}
          </div>
        ) : null}
        <div className="editor-pane__body">
          {doc ? (
            <PaneEditor key={`${pane}:${doc.path}`} doc={doc} pane={pane} mode={mode} active={activePane === pane} />
          ) : (
            <div className="pane-empty">把标签拖到这里分屏</div>
          )}
        </div>
      </div>
    )
  }

  const renderLayout = (node: PaneNode, path: Array<'a' | 'b'> = []): ReactElement => {
    if (node.type === 'pane') return renderPane(node.id)
    const ratio = node.ratio ?? 0.5
    const startDrag = (event: ReactPointerEvent<HTMLDivElement>) => {
      event.preventDefault()
      const container = event.currentTarget.parentElement
      if (!container) return
      const rect = container.getBoundingClientRect()
      const move = (moveEvent: PointerEvent) => {
        const value =
          node.dir === 'row'
            ? (moveEvent.clientX - rect.left) / rect.width
            : (moveEvent.clientY - rect.top) / rect.height
        useM.getState().setSplitRatio(path, value)
      }
      const stop = () => {
        window.removeEventListener('pointermove', move)
        window.removeEventListener('pointerup', stop)
        window.removeEventListener('pointercancel', stop)
      }
      window.addEventListener('pointermove', move)
      window.addEventListener('pointerup', stop)
      window.addEventListener('pointercancel', stop)
    }
    return (
      <div className={`editor-panes${node.dir === 'col' ? ' is-column' : ''}`}>
        <div className="editor-split-child" style={{ flexGrow: ratio }}>
          {renderLayout(node.a, [...path, 'a'])}
        </div>
        <div
          className={`editor-pane__divider${node.dir === 'col' ? ' is-horizontal' : ''}`}
          onPointerDown={startDrag}
        />
        <div className="editor-split-child" style={{ flexGrow: 1 - ratio }}>
          {renderLayout(node.b, [...path, 'b'])}
        </div>
      </div>
    )
  }
  const hasFolder = !!rootPath && !rootPath.startsWith('m://')
  const rootName = rootPath ? rootPath.split(/[\\/]/).filter(Boolean).pop() ?? rootPath : ''
  const recents = useMemo(() => {
    return (recentFiles || [])
      .filter((path) => !path.startsWith('m://'))
      .slice(0, 5)
      .map((path) => {
        const parts = path.split(/[\\/]/).filter(Boolean)
        const name = parts.pop() || path
        const parent = parts.pop() || ''
        return { path, name, parent }
      })
  }, [recentFiles])
  const [createDialog, setCreateDialog] = useState<{ mode: 'file' | 'dir'; dir: string } | null>(null)
  useEffect(() => {
    if (!useM.getState().ready) void useM.getState().init()
  }, [])
  useEffect(() => installOverlayScrollbars(), [])

  useEffect(() => {
    const targetDir = () => {
      const state = useM.getState()
      const doc = state.docs.find((item) => item.path === state.activePath)
      if (doc && !doc.path.startsWith('m://')) return doc.path.replace(/[\\/][^\\/]*$/, '')
      return state.rootPath
    }
    const onCreate = (mode: 'file' | 'dir') => {
      const dir = targetDir()
      if (dir) setCreateDialog({ mode, dir })
      else if (mode === 'file') useM.getState().newUntitled()
      else useM.getState().showToast('先打开一个文件夹，才能新建文件夹', 'error')
    }
    const onFile = () => onCreate('file')
    const onFolder = () => onCreate('dir')
    window.addEventListener('m:new-file', onFile)
    window.addEventListener('m:new-folder', onFolder)
    return () => {
      window.removeEventListener('m:new-file', onFile)
      window.removeEventListener('m:new-folder', onFolder)
    }
  }, [])

  // mermaid 是 3MB+ 的大模块：以前 App 一挂载（还在 boot 页）就 import，和首屏脚本、
  // 首个文档的编辑器加载抢带宽/主线程。改到 ready 之后空闲时再加载。
  useEffect(() => {
    if (!ready) return
    let dispose: (() => void) | undefined
    let idleId: number | undefined
    let timer = 0
    const start = () => {
      void import('./lib/mermaid').then((m) => {
        dispose = m.createMermaidObserver()
      })
    }
    if (typeof requestIdleCallback === 'function') {
      idleId = requestIdleCallback(start, { timeout: 1500 })
    } else {
      timer = window.setTimeout(start, 200)
    }
    return () => {
      if (idleId !== undefined && typeof cancelIdleCallback === 'function') cancelIdleCallback(idleId)
      window.clearTimeout(timer)
      dispose?.()
    }
  }, [ready])

  // 首屏稳定后再预热截图覆盖层：预热要在后台建起第二个 WebView2 窗口（建窗必须走
  // 主线程），启动瞬间就做会和页面加载、首个文档的「正在准备编辑器…」抢主线程，
  // 两个一起变慢。延后到这里执行，热键早于此时按也没问题（capture_start 会自己建窗，
  // 抓屏帧先由原生冻结层铺满屏幕）。
  useEffect(() => {
    if (!ready) return
    const timer = window.setTimeout(() => {
      void bridge.capture.warm?.()
    }, 3500)
    return () => window.clearTimeout(timer)
  }, [ready])

  useEffect(() => bridge.capture.onToast(({ text, kind }) => useM.getState().showToast(text, kind)), [])

  useEffect(() => {
    void bridge.capture.setContext({
      docPath: activePath && !activePath.startsWith('m://') ? activePath : null,
    })
  }, [activePath])

  useEffect(() => {
    if (!ready) return
    void import('./lib/mermaid').then((m) => m.refreshMermaid())
  }, [theme, ready])

  useEffect(() => {
    document.title = active ? `${active.name}${active.dirty ? ' •' : ''} — M` : 'M'
  }, [active])

  useEffect(() => {
    const off = bridge.fs.onChanged(async ({ root, name }) => {
      const state = useM.getState()
      const normalized = name.replace(/\\/g, '/')
      const doc = state.docs.find(
        (item) =>
          !item.path.startsWith('m://') &&
          item.path.replace(/\\/g, '/').startsWith(root.replace(/\\/g, '/')) &&
          item.path.replace(/\\/g, '/').endsWith(normalized)
      )
      if (!doc) {
        scheduleTreeRefresh()
        return
      }
      try {
        const file = await bridge.fs.readFile(doc.path)
        // 这是我们自己刚写下去的内容，不算外部修改
        if (isSelfWrite(doc.path, file.content)) {
          scheduleTreeRefresh()
          return
        }
        // 图片 / 视频是只读查看器：内容恒为空，靠 mtime 判断是否换了文件，交给查看器换 src 重载
        if (file.content === doc.content && file.mtime === doc.mtime) return
        scheduleTreeRefresh()
        if (doc.kind === 'image' || doc.kind === 'video') {
          useM.setState((current) => ({
            docs: current.docs.map((item) =>
              item.path === doc.path ? { ...item, mtime: file.mtime, savedAt: Date.now() } : item
            ),
          }))
          return
        }
        if (doc.dirty) {
          state.showToast('文件已在外部修改，保存前请先确认', 'error')
          return
        }
        // 磁盘内容被外部改掉：旧撤销历史不再对应当前内容，作废
        clearDocHistory(doc.path)
        useM.setState((current) => ({
          docs: current.docs.map((item) =>
            item.path === doc.path
              ? { ...item, content: file.content, mtime: file.mtime, savedAt: Date.now() }
              : item
          ),
          headings:
            current.activePath === doc.path && doc.kind === 'markdown'
              ? extractHeadings(file.content)
              : current.headings,
        }))
      } catch {
        /* 文件可能已被删除 */
      }
    })
    return off
  }, [])

  const hasMermaid = !!active?.content.includes('```mermaid') || !!active?.content.includes('```mmd')
  useEffect(() => {
    if (!ready || !hasMermaid) return
    const timer = window.setTimeout(() => {
      void import('./lib/mermaid').then((m) => m.preloadMermaid())
    }, 6000)
    return () => window.clearTimeout(timer)
  }, [ready, hasMermaid])

  useEffect(() => {
    if (!ready) return
    const openFromShell = async (file: string) => {
      const state = useM.getState()
      const dir = file.replace(/[\\/][^\\/]*$/, '')
      const root = state.rootPath
      const hasRealFolder = !!root && !root.startsWith('m://')
      // 打开文件不等目录扫描：大文件夹的 readTree(两层) 可能要好几百毫秒到几秒，
      // 先把文件读上屏，文件树在后台加载完再展开到该文件。
      const opening = state.openFile(file)
      if (!hasRealFolder) {
        void state
          .loadFolder(dir)
          .then(() => useM.getState().syncTreeToPath(file))
          .catch(() => {})
      }
      await opening
    }
    void bridge.app.takeOpenFile().then((file) => {
      if (file) void openFromShell(file)
    })
    return bridge.app.onOpenFile((file) => {
      void openFromShell(file)
    })
  }, [ready])

  // 新窗口打开文件夹：主进程把目录发过来，关掉不属于它的恢复文档再加载
  useEffect(() => {
    if (!ready) return
    return bridge.app.onOpenFolder((folder) => {
      const state = useM.getState()
      const norm = folder.replace(/[\\/]/g, '/').toLowerCase()
      for (const doc of [...state.docs]) {
        if (doc.path.startsWith('m://') || !doc.path.replace(/[\\/]/g, '/').toLowerCase().startsWith(norm)) {
          void state.closeDoc(doc.path)
        }
      }
      void state.loadFolder(folder)
    })
  }, [ready])

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const mod = event.ctrlKey || event.metaKey
      const state = useM.getState()
      const activeDoc = state.docs.find((doc) => doc.path === state.activePath)

      if (event.key === 'Escape') {
        if (state.palette !== 'none') {
          state.setPalette('none')
          return
        }
        if (state.settings.focusMode) {
          state.setFocusMode(false)
          return
        }
      }

      if (!mod) return

      if (event.code === 'Comma') {
        event.preventDefault()
        state.setSettingsOpen(!state.settingsOpen)
        return
      }

      if (matchesAction(state.settings, event, 'find')) {
        // 代码文件的查找由代码编辑器自己的查找条处理；图片 / 视频查看器没有文字可查
        if (activeDoc?.kind === 'code' || activeDoc?.kind === 'image' || activeDoc?.kind === 'video') return
        event.preventDefault()
        state.openFind(undefined, false)
        return
      }

      if (matchesAction(state.settings, event, 'replace')) {
        // 代码文件里替换由 CodeFileEditor 捕获；Markdown 复用查找条并展开替换行
        if (activeDoc?.kind === 'code' || activeDoc?.kind === 'image' || activeDoc?.kind === 'video') return
        event.preventDefault()
        state.openFind(undefined, true)
        return
      }

      if (matchesAction(state.settings, event, 'capture')) {
        event.preventDefault()
        void bridge.capture.start()
        return
      }

      if (matchesAction(state.settings, event, 'quickOpen')) {
        event.preventDefault()
        state.setPalette('quickopen')
        return
      }

      if (matchesAction(state.settings, event, 'commandPalette')) {
        event.preventDefault()
        state.setPalette('commands')
        return
      }

      if (matchesAction(state.settings, event, 'recent')) {
        event.preventDefault()
        state.setPalette('recent')
        return
      }

      if (matchesAction(state.settings, event, 'nextTab')) {
        event.preventDefault()
        state.cycleDoc(1)
        return
      }

      if (matchesAction(state.settings, event, 'prevTab')) {
        event.preventDefault()
        state.cycleDoc(-1)
        return
      }

      if ((event.code === 'ArrowLeft' || event.code === 'ArrowRight' || event.code === 'ArrowUp' || event.code === 'ArrowDown') && event.altKey && event.ctrlKey) {
        event.preventDefault()
        focusPaneInDirection(
          event.code === 'ArrowLeft' ? 'left' : event.code === 'ArrowRight' ? 'right' : event.code === 'ArrowUp' ? 'up' : 'down'
        )
        return
      }

      if (/^Digit[1-9]$/.test(event.code) && event.ctrlKey && !event.altKey && !event.shiftKey) {
        const ids = paneIdsOf(state.layout)
        const index = Number(event.code.slice(5)) - 1
        if (ids[index]) {
          event.preventDefault()
          state.focusPane(ids[index])
        }
        return
      }

      if (matchesAction(state.settings, event, 'save')) {
        event.preventDefault()
        if (state.activePath) void state.saveDoc(state.activePath, true)
        return
      }

      if (matchesAction(state.settings, event, 'saveAs')) {
        event.preventDefault()
        void state.saveActiveAs()
        return
      }

      if (matchesAction(state.settings, event, 'closeTab')) {
        event.preventDefault()
        if (state.activePath) void state.closeDoc(state.activePath)
        return
      }

      if (matchesAction(state.settings, event, 'openFile')) {
        event.preventDefault()
        void state.openFileDialog()
        return
      }

      if (matchesAction(state.settings, event, 'openFolder')) {
        event.preventDefault()
        void state.openFolder()
        return
      }

      if (matchesAction(state.settings, event, 'newDoc')) {
        event.preventDefault()
        if (state.rootPath) window.dispatchEvent(new CustomEvent('m:new-file'))
        else state.newUntitled()
        return
      }

      if (matchesAction(state.settings, event, 'toggleMode')) {
        event.preventDefault()
        state.setMode(state.settings.editorMode === 'source' ? 'wysiwyg' : 'source')
        return
      }

      if (event.code === 'KeyM' && event.shiftKey) {
        event.preventDefault()
        window.dispatchEvent(new CustomEvent('m:insert-diagram'))
        return
      }

      if (event.code === 'KeyK' && event.shiftKey) {
        const target = event.target as HTMLElement | null
        if (target?.closest('input, textarea, .cm-content')) return
        event.preventDefault()
        if (state.settings.editorMode === 'read') {
          state.showToast('阅读模式下不能插入代码块')
          return
        }
        window.dispatchEvent(new CustomEvent('m:insert-code'))
        return
      }

      if (event.code === 'Backquote' && event.shiftKey) {
        const target = event.target as HTMLElement | null
        if (target?.closest('input, textarea, .cm-content')) return
        event.preventDefault()
        if (state.settings.editorMode === 'read') {
          state.showToast('阅读模式下不能切换行内代码')
          return
        }
        window.dispatchEvent(new CustomEvent('m:toggle-code'))
        return
      }

      if (matchesAction(state.settings, event, 'projectSearch')) {
        event.preventDefault()
        useM.setState({ sidebarTab: 'search', sidebarOpen: true })
        window.setTimeout(() => {
          document.querySelector<HTMLInputElement>('.sidebar .searchbox input')?.focus()
        }, 70)
        return
      }

      if (matchesAction(state.settings, event, 'zoomIn')) {
        event.preventDefault()
        state.setFontSize(state.settings.fontSize + 1)
        return
      }

      if (matchesAction(state.settings, event, 'zoomOut')) {
        event.preventDefault()
        state.setFontSize(state.settings.fontSize - 1)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  if (!ready) {
    return (
      <div className="app-shell">
        <div className="boot">
          <MMark size={54} />
          <div className="boot__title">M</div>
          <div className="boot__hint">正在整理纸与墨…</div>
        </div>
      </div>
    )
  }

  return (
    <div
      className={`app-shell${focusMode ? ' is-focus' : ''}`}
      style={{ '--editor-size': `${fontSize}px` } as CSSProperties}
    >
      <TitleBar />
      <OutlineScrollSpy />
      <div className="app-body">
        <Sidebar />
        <main className="main">
          <div className="editor-area" data-multi={isSplit ? 'true' : undefined}>
            {!docs.length ? (
              <div className="welcome">
                <div className="welcome__inner">
                  <div className="welcome__brand">
                    <MMark size={46} />
                    <div className="welcome__title">{hasFolder ? `已打开 ${rootName}` : '欢迎使用 M'}</div>
                    <div className="welcome__sub">
                      {hasFolder
                        ? '从左侧选择一个文件，或按 Ctrl + P 快速打开'
                        : '以文织图，以图成文。打开一个文件夹，或按 Ctrl + P 快速打开一篇文档。'}
                    </div>
                  </div>

                  <div className="welcome__actions">
                    {hasFolder ? (
                      <>
                        <button
                          className="pill-btn is-primary"
                          onClick={() => useM.getState().setPalette('quickopen')}
                        >
                          快速打开
                        </button>
                        <button className="pill-btn" onClick={() => void useM.getState().openFolder()}>
                          打开文件夹
                        </button>
                        <button className="pill-btn" onClick={() => useM.getState().newUntitled()}>
                          新建文稿
                        </button>
                      </>
                    ) : (
                      <>
                        <button className="pill-btn is-primary" onClick={() => void useM.getState().openFolder()}>
                          打开文件夹
                        </button>
                        <button className="pill-btn" onClick={() => void useM.getState().openFileDialog()}>
                          打开文件
                        </button>
                        <button
                          className="pill-btn"
                          onClick={() => useM.getState().setPalette('quickopen')}
                        >
                          快速打开
                        </button>
                      </>
                    )}
                  </div>

                  {recents.length ? (
                    <div className="welcome__recents">
                      <div className="welcome__label">最近打开</div>
                      <div className="welcome__list">
                        {recents.map((item) => (
                          <button
                            key={item.path}
                            className="welcome__item"
                            title={item.path}
                            onClick={() => void useM.getState().openFile(item.path)}
                          >
                            <Icon name="file" size={13} />
                            <span className="welcome__item-name">{item.name}</span>
                            <span className="welcome__item-parent">{item.parent}</span>
                          </button>
                        ))}
                      </div>
                    </div>
                  ) : null}

                  <div className="welcome__hints">
                    <span><kbd>Ctrl</kbd><kbd>P</kbd> 快速打开</span>
                    <span><kbd>Ctrl</kbd><kbd>E</kbd> 最近文件</span>
                    <span><kbd>Ctrl</kbd><kbd>Shift</kbd><kbd>P</kbd> 命令面板</span>
                  </div>
                </div>
              </div>
            ) : (
              renderLayout(layout)
            )}
          </div>
          <StatusBar />
        </main>
      </div>
      <Suspense fallback={null}>
        <CommandPalette />
      </Suspense>
      {findOpen && active && active.kind !== 'code' && active.kind !== 'image' && active.kind !== 'video' ? (
        <Suspense fallback={null}>
          <FindBar />
        </Suspense>
      ) : null}
      <SettingsDialog />
      <FileDropOverlay />
      {folderAsk ? (
        <OpenFolderDialog
          folder={folderAsk}
          onCancel={() => useM.getState().setFolderAsk(null)}
          onChoose={(modeChoice, rememberChoice) => {
            void useM.getState().chooseFolderMode(modeChoice, rememberChoice)
          }}
        />
      ) : null}
      {createDialog ? (
        <NameDialog
          title={createDialog.mode === 'file' ? '新建文件' : '新建文件夹'}
          placeholder={createDialog.mode === 'file' ? '例如：灵感笔记.md' : '例如：草稿箱'}
          confirmText="创建"
          onCancel={() => setCreateDialog(null)}
          onConfirm={async (name) => {
            const state = useM.getState()
            const created = await state.createNode(createDialog.dir, createDialog.mode, name)
            setCreateDialog(null)
            if (created) await state.refreshTree()
          }}
        />
      ) : null}
      {toast ? <div className={`toast ${toast.kind === 'error' ? 'is-error' : ''}`}>{toast.text}</div> : null}
    </div>
  )
}