import { create } from 'zustand'
import { bridge } from './lib/bridge'
import type {
  DocTab,
  EditorMode,
  FileNode,
  FindToggles,
  Heading,
  PaneId,
  PaneNode,
  PaneSide,
  Settings,
  SidebarTab,
  ThemeMode,
} from './types'
import { DEMO_TREE, WELCOME_MARKDOWN } from './lib/samples'
import { virtualMarkdown } from './lib/virtual-docs'
import { extractHeadings } from './lib/text'
import { kindForPath } from './lib/file-kinds'
import { findTreeNode, patchTreeDir } from './lib/tree-utils'
import { clearDocHistory, recordChange } from './lib/doc-history'

const WELCOME_PATH = 'weft://demo/欢迎使用.md'
const DEMO_ROOT = 'weft://demo'
const DRAFT_PREFIX = 'weft://draft'
const MAX_PANES = 4

let paneSeq = 2
function newPaneId(): PaneId {
  return `p${paneSeq++}`
}

export function paneIdsOf(node: PaneNode): PaneId[] {
  return node.type === 'pane' ? [node.id] : [...paneIdsOf(node.a), ...paneIdsOf(node.b)]
}

function removePaneNode(node: PaneNode, id: PaneId): PaneNode | null {
  if (node.type === 'pane') return node.id === id ? null : node
  const a = removePaneNode(node.a, id)
  const b = removePaneNode(node.b, id)
  if (!a && !b) return null
  if (!a) return b
  if (!b) return a
  return { ...node, a, b }
}

function splitPaneNode(node: PaneNode, target: PaneId, newId: PaneId, side: PaneSide): PaneNode {
  if (node.type === 'pane') {
    if (node.id !== target) return node
    const leaf: PaneNode = { type: 'pane', id: newId }
    const dir = side === 'right' || side === 'left' ? 'row' : 'col'
    return side === 'right' || side === 'down'
      ? { type: 'split', dir, a: node, b: leaf }
      : { type: 'split', dir, a: leaf, b: node }
  }
  return {
    ...node,
    a: splitPaneNode(node.a, target, newId, side),
    b: splitPaneNode(node.b, target, newId, side),
  }
}

function setSplitRatioAt(node: PaneNode, path: Array<'a' | 'b'>, ratio: number): PaneNode {
  if (node.type !== 'split') return node
  if (!path.length) return { ...node, ratio: Math.min(0.8, Math.max(0.2, ratio)) }
  const [head, ...rest] = path
  return { ...node, [head]: setSplitRatioAt(node[head], rest, ratio) }
}

/** 关闭/移除窗格时优先并回左/上邻格 */
function siblingPaneId(layout: PaneNode, id: PaneId): PaneId | null {
  const ids = paneIdsOf(layout)
  const index = ids.indexOf(id)
  if (index < 0 || ids.length < 2) return null
  return ids[index - 1] ?? ids[index + 1] ?? null
}

function paneDocPath(docs: DocTab[], pane: PaneId, preferred: string | null): string | null {
  if (preferred && docs.some((doc) => doc.path === preferred && doc.group === pane)) return preferred
  const members = docs.filter((doc) => doc.group === pane)
  return members.length ? members[members.length - 1].path : null
}

/** 关闭标签后的整体状态：空窗格自动移除，焦点落到邻近窗格 */
function closeDocPatch(state: WeftState, path: string) {
  const docs = state.docs.filter((doc) => doc.path !== path)
  const closing = state.docs.find((doc) => doc.path === path)
  let layout = state.layout
  const panePaths = { ...state.panePaths }
  if (closing) {
    const pane = closing.group
    const rest = docs.filter((doc) => doc.group === pane)
    if (!rest.length) {
      if (paneIdsOf(layout).length > 1) {
        layout = removePaneNode(layout, pane) ?? layout
        delete panePaths[pane]
      } else {
        panePaths[pane] = null
      }
    } else if (panePaths[pane] === path) {
      panePaths[pane] = rest[rest.length - 1].path
    }
  }
  const ids = paneIdsOf(layout)
  let activePane = ids.includes(state.activePane) ? state.activePane : ids[0]
  let activePath = state.activePath === path ? null : state.activePath
  if (!activePath || !docs.some((doc) => doc.path === activePath)) {
    activePath = paneDocPath(docs, activePane, panePaths[activePane] ?? null)
    if (!activePath) {
      const nextPane = ids.find((id) => docs.some((doc) => doc.group === id))
      if (nextPane) {
        activePane = nextPane
        activePath = paneDocPath(docs, nextPane, panePaths[nextPane] ?? null)
      }
    }
  }
  const nextDoc = docs.find((doc) => doc.path === activePath)
  return {
    docs,
    layout,
    panePaths,
    activePane,
    activePath,
    headings: nextDoc && nextDoc.kind === 'markdown' ? extractHeadings(nextDoc.content) : [],
  }
}

/** 批量关闭：逐条复用单条关闭的收尾逻辑（空窗格移除、焦点回落到邻格），最后一次性提交 */
function closeManyPatch(state: WeftState, paths: string[]) {
  let next: WeftState = state
  for (const path of paths) next = { ...next, ...closeDocPatch(next, path) }
  return {
    docs: next.docs,
    layout: next.layout,
    panePaths: next.panePaths,
    activePane: next.activePane,
    activePath: next.activePath,
    headings: next.headings,
  }
}

/** 测试阶段：每次启动都挂上并选中欢迎页。正式上线后改为 false。 */
const SHOW_WELCOME_ON_LAUNCH = false

function normalizePath(path: string) {
  return path.replace(/\//g, '\\').toLowerCase()
}

function samePath(a: string, b: string) {
  return normalizePath(a) === normalizePath(b)
}

function withinPath(root: string, file: string) {
  const base = normalizePath(root).replace(/\\$/, '')
  return normalizePath(file).startsWith(`${base}\\`)
}

// 记录本应用刚写入的内容，用于过滤自己写盘引起的文件监听事件，
// 否则「边输入边自动保存」会把自己写出的旧内容当成外部修改
const selfWrites = new Map<string, string>()

function markSelfWrite(path: string, content: string) {
  selfWrites.set(normalizePath(path), content)
}

export function isSelfWrite(path: string, content: string) {
  return selfWrites.get(normalizePath(path)) === content
}

const defaultSettings: Settings = {
  openFolderMode: 'ask',
  keymapPreset: 'm',
  keybindings: {},
  theme: 'system',
  lastFolder: null,
  recentFolders: [],
  recentFiles: [],
  sidebarOpen: true,
  sidebarWidth: 268,
  sidebarTab: 'files',
  editorMode: 'wysiwyg',
  focusMode: false,
  fontSize: 17,
  imageDirMode: 'assets',
  customImageDir: null,
  imagePathMode: 'relative',
  windowBounds: null,
  captureShortcut: 'CommandOrControl+Alt+X',
  captureHistoryLimit: 20,
  capturePaste: true,
  captureHdpi: true,
  captureSounds: true,
  captureToolMore: [],
  captureDecor: {
    shadow: false,
    shadowColor: '#f3f0e8',
    border: false,
    borderColor: '#ffffff',
    strength: 13,
    remember: false,
  },
  welcomed: false,
  launchAtLogin: false,
  silentStart: false,
  recordMode: 'normal',
  recordFps: 30,
  recordClickHighlight: false,
  recordKeyEcho: false,
}

const saveTimers = new Map<string, ReturnType<typeof setTimeout>>()
let headingTimer: ReturnType<typeof setTimeout> | null = null

const FIND_OPTS_KEY = 'weft:find-options'
const defaultFindToggles: FindToggles = { caseSensitive: false, wholeWord: false, regexp: false }

function loadFindToggles(): FindToggles {
  try {
    const raw = localStorage.getItem(FIND_OPTS_KEY)
    const parsed = raw ? JSON.parse(raw) : null
    return { ...defaultFindToggles, ...(parsed && typeof parsed === 'object' ? parsed : {}) }
  } catch {
    return { ...defaultFindToggles }
  }
}

function persistFindToggles(toggles: FindToggles) {
  try {
    localStorage.setItem(FIND_OPTS_KEY, JSON.stringify(toggles))
  } catch {}
}

type Palette = 'none' | 'commands' | 'quickopen' | 'recent'

interface Toast {
  id: number
  text: string
  kind: 'info' | 'error'
}

interface WeftState {
  ready: boolean
  settings: Settings
  theme: 'dark' | 'light'
  rootPath: string | null
  tree: FileNode | null
  expanded: Record<string, boolean>
  docs: DocTab[]
  activePath: string | null
  /** 窗格布局树（最多 4 个叶子窗格） */
  layout: PaneNode
  /** 每个窗格当前显示的文档 */
  panePaths: Record<PaneId, string | null>
  /** 当前获得焦点的窗格 */
  activePane: PaneId
  headings: Heading[]
  sidebarTab: SidebarTab
  sidebarOpen: boolean
  findOpen: boolean
  /** 打开的是查找替换（Markdown / 源码模式） */
  findReplace: boolean
  findQuery: string
  /** 查找替换共享：替换文本 */
  findReplaceText: string
  /** 查找替换共享：Aa / 全词 / 正则（Markdown 与代码一致，并持久化） */
  findOptions: FindToggles
  /** 每次 openFind 递增，查找条聚焦并全选 */
  findFocusToken: number
  activeHeadingId: string | null
  palette: Palette
  toast: Toast | null
  loading: boolean
  settingsOpen: boolean

  init: () => Promise<void>
  setThemeMode: (mode: ThemeMode) => Promise<void>
  toggleTheme: () => Promise<void>
  setSettingsOpen: (open: boolean) => void
  updateSettings: (patch: Partial<Settings>) => Promise<void>
  openFolder: () => Promise<void>
  /**
   * 把从系统拖进窗口的路径打开：目录当工作区（走"在哪个窗口打开"的既有偏好），
   * 文件在当前工作区打开；当前没有工作区时，用文件所在目录建工作区。
   */
  openDroppedPaths: (paths: string[]) => Promise<void>
  /** 未记住偏好时弹出的「在哪个窗口打开」；null 表示不显示 */
  folderAsk: string | null
  setFolderAsk: (folder: string | null) => void
  /** 在弹窗里选定打开方式，remember 时记住为默认行为 */
  chooseFolderMode: (mode: 'this' | 'new', remember: boolean) => Promise<void>
  openFileDialog: () => Promise<void>
  loadFolder: (root: string) => Promise<void>
  refreshTree: () => Promise<void>
  refreshFromDisk: () => Promise<void>
  refreshOutline: () => Promise<void>
  openFile: (path: string, options?: { silent?: boolean; pane?: PaneId }) => Promise<void>
  /** 在当前/指定窗格旁分屏并打开文档；side 指定新窗格出现的方向 */
  openInSplit: (path: string, side?: PaneSide) => Promise<void>
  /** 以 targetPane 为基准分屏，并把标签移入新窗格；达到 4 格时返回 false */
  splitPaneWithDoc: (path: string, targetPane: PaneId, side: PaneSide) => boolean
  /** 把标签移动到指定窗格 */
  moveDocToPane: (path: string, pane: PaneId) => void
  /** 关闭窗格：标签并入邻格后移除该窗格 */
  closePane: (pane: PaneId) => void
  /** 窗格内拖动排序：index 为去掉被拖标签后的插入位置 */
  reorderDocInGroup: (path: string, index: number) => void
  /** 调整某次二分的大小（path 为从根到该 split 的 a/b 序列） */
  setSplitRatio: (path: Array<'a' | 'b'>, ratio: number) => void
  focusPane: (pane: PaneId) => void
  newUntitled: () => void
  closeDoc: (path: string) => Promise<void>
  /** 批量关闭：未保存的先静默保存，再一次性移除，只弹一次提示 */
  closeDocs: (paths: string[]) => Promise<void>
  activateDoc: (path: string) => void
  /** Ctrl+Tab / Ctrl+Shift+Tab：按标签顺序切换文档 */
  cycleDoc: (dir: 1 | -1) => void
  /** options.skipHistory：统一撤销 / 重做下发内容时用，不再往历史里记一步 */
  updateDoc: (path: string, markdown: string, options?: { skipHistory?: boolean }) => void
  saveDoc: (path: string, force?: boolean) => Promise<void>
  saveActiveAs: () => Promise<void>
  createNode: (dirPath: string, kind: 'file' | 'dir', name: string) => Promise<string | null>
  renameNode: (path: string, newName: string) => Promise<void>
  deleteNode: (path: string) => Promise<void>
  toggleExpanded: (path: string) => void
  expandDirChildren: (path: string) => Promise<void>
  /** 在文件树里展开并定位到该路径；侧栏收起时也会打开 */
  revealInTree: (path: string) => Promise<void>
  /** 只把文件树展开到该路径（补读浅层目录），不动侧栏开关；侧栏收起时点标签用 */
  syncTreeToPath: (path: string) => Promise<boolean>
  setSidebarTab: (tab: SidebarTab) => void
  openFind: (query?: string, replace?: boolean) => void
  setFindReplace: (open: boolean) => void
  setFindQuery: (query: string) => void
  setFindReplaceText: (text: string) => void
  setFindOptions: (patch: Partial<FindToggles>) => void
  closeFind: () => void
  setActiveHeadingId: (id: string | null) => void
  toggleSidebar: () => void
  setSidebarWidth: (width: number) => void
  setMode: (mode: EditorMode) => void
  setFocusMode: (value: boolean) => void
  setFontSize: (size: number) => void
  setPalette: (palette: Palette) => void
  showToast: (text: string, kind?: 'info' | 'error') => void
  recordRecent: (path: string) => Promise<void>
}

function patchSettingsSafe(patch: Partial<Settings>) {
  void bridge.settings.set(patch)
}

function resolveTheme(mode: ThemeMode): 'dark' | 'light' {
  if (mode === 'dark' || mode === 'light') return mode
  return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'
}

function applyTheme(theme: 'dark' | 'light') {
  document.documentElement.dataset.theme = theme
  void import('./lib/mermaid').then((m) => m.setMermaidTheme(theme))
}

function refreshMermaidLazy() {
  void import('./lib/mermaid').then((m) => m.refreshMermaid())
}

function baseName(path: string) {
  const parts = path.split(/[\\/]/)
  return parts[parts.length - 1] || path
}

function dirName(path: string) {
  const normalized = path.replace(/[\\/][^\\/]*$/, '')
  return normalized || path
}

export const useWeft = create<WeftState>((set, get) => ({
  ready: false,
  settings: defaultSettings,
  theme: 'dark',
  rootPath: null,
  tree: null,
  expanded: {},
  docs: [],
  activePath: null,
  layout: { type: 'pane', id: 'p1' },
  panePaths: { p1: null },
  activePane: 'p1',
  headings: [],
  sidebarTab: 'files',
  sidebarOpen: true,
  findOpen: false,
  findReplace: false,
  findQuery: '',
  findReplaceText: '',
  findOptions: { caseSensitive: false, wholeWord: false, regexp: false },
  findFocusToken: 0,
  activeHeadingId: null,
  palette: 'none',
  toast: null,
  loading: false,
  settingsOpen: false,
  folderAsk: null,

  async init() {
    // 界面默认带一份演示树（用于纯浏览器预览 / 首屏）；真实启动时先清掉，否则渲染层会一直
    // 显示演示数据，之后 openFile 打开的文档也挂不上去。真实会话由下面 restoreSession 重建。
    set({ rootPath: null, tree: null, expanded: {}, docs: [], activePath: null, panePaths: { p1: null } })
    const raw = await bridge.settings.get()
    set({ findOptions: loadFindToggles() })
    const merged = { ...defaultSettings, ...raw }
    const sidebarTab =
      (merged.sidebarTab as string) === 'diagrams' ? 'outline' : merged.sidebarTab
    const settings = sidebarTab === merged.sidebarTab ? merged : { ...merged, sidebarTab }
    if (sidebarTab !== merged.sidebarTab) void bridge.settings.set({ sidebarTab })
    const theme = resolveTheme(settings.theme)
    applyTheme(theme)
    const needWelcome =
      SHOW_WELCOME_ON_LAUNCH || (!settings.welcomed && !settings.lastFolder && !(settings.recentFiles?.length))

    if (needWelcome) {
      const welcomeDoc: DocTab = {
        path: WELCOME_PATH,
        name: '欢迎使用.md',
        content: WELCOME_MARKDOWN,
        kind: 'markdown',
        group: 'p1',
        mtime: Date.now(),
        dirty: false,
        savedAt: Date.now(),
        scrollTop: 0,
      }
      set({
        settings,
        theme,
        ready: true,
        sidebarTab,
        sidebarOpen: settings.sidebarOpen,
        docs: [welcomeDoc],
        activePath: WELCOME_PATH,
        layout: { type: 'pane', id: 'p1' },
        panePaths: { p1: WELCOME_PATH },
        activePane: 'p1',
        headings: extractHeadings(welcomeDoc.content),
        rootPath: DEMO_ROOT,
        tree: DEMO_TREE,
        expanded: { [DEMO_ROOT]: true, 'weft://demo/写作': false, 'weft://demo/流程': false },
      })
    } else {
      set({
        settings,
        theme,
        ready: true,
        sidebarTab,
        sidebarOpen: settings.sidebarOpen,
        docs: [],
        activePath: null,
        layout: { type: 'pane', id: 'p1' },
        panePaths: { p1: null },
        activePane: 'p1',
        headings: [],
      })
    }

    const folder = settings.lastFolder
    const lastFile = settings.recentFiles?.[0]
    const restoreSession = () => {
      const fileTask =
        !SHOW_WELCOME_ON_LAUNCH && folder && lastFile && withinPath(folder, lastFile)
          ? get().openFile(lastFile, { silent: true })
          : Promise.resolve()
      const folderTask =
        !SHOW_WELCOME_ON_LAUNCH && folder ? get().loadFolder(folder).catch(() => undefined) : Promise.resolve()
      void Promise.all([fileTask, folderTask]).then(() => {
        if (needWelcome) return
        if (!get().docs.length) {
          const welcomeDoc: DocTab = {
            path: WELCOME_PATH,
            name: '欢迎使用.md',
            content: WELCOME_MARKDOWN,
            kind: 'markdown',
            group: 'p1',
            mtime: Date.now(),
            dirty: false,
            savedAt: Date.now(),
            scrollTop: 0,
          }
          set({
            docs: [welcomeDoc],
            activePath: WELCOME_PATH,
            layout: { type: 'pane', id: 'p1' },
            panePaths: { p1: WELCOME_PATH },
            activePane: 'p1',
            headings: extractHeadings(welcomeDoc.content),
          })
        }
      })
    }

    if (typeof requestIdleCallback === 'function') {
      requestIdleCallback(() => restoreSession(), { timeout: 2500 })
    } else {
      window.setTimeout(restoreSession, 80)
    }

    const media = window.matchMedia('(prefers-color-scheme: dark)')
    media.addEventListener('change', () => {
      if (get().settings.theme === 'system') {
        const next = resolveTheme('system')
        applyTheme(next)
        set({ theme: next })
        refreshMermaidLazy()
      }
    })
  },

  async setThemeMode(mode) {
    const settings = await bridge.settings.set({ theme: mode })
    const theme = resolveTheme(mode)
    applyTheme(theme)
    set({ settings, theme })
    refreshMermaidLazy()
  },

  async toggleTheme() {
    const order: ThemeMode[] = ['system', 'light', 'dark']
    const next = order[(order.indexOf(get().settings.theme) + 1) % order.length]
    await get().setThemeMode(next)
  },

  setSettingsOpen(open) {
    set({ settingsOpen: open })
  },

  async updateSettings(patch) {
    const settings = await bridge.settings.set(patch)
    set({ settings })
    if (patch.theme) {
      applyTheme(resolveTheme(patch.theme))
      refreshMermaidLazy()
    }
  },

  async openFolder() {
    const folder = await bridge.dialog.openFolder()
    if (!folder) return
    const mode = get().settings.openFolderMode ?? 'ask'
    if (mode === 'new') {
      await bridge.app.openFolderInNewWindow(folder)
      return
    }
    if (mode === 'this') {
      await get().loadFolder(folder)
      return
    }
    // 先选文件夹再问「在哪打开」：弹窗里能显示具体是哪个目录，
    // 少一次「选了打开方式又取消选择」的空转
    set({ folderAsk: folder })
  },

  async openDroppedPaths(paths) {
    const list = paths.filter(Boolean)
    if (!list.length) return
    let root = get().rootPath
    const failures: string[] = []

    for (const target of list) {
      let isDir = false
      try {
        isDir = (await bridge.fs.stat(target)).isDir
      } catch {
        failures.push(target)
        continue
      }

      if (isDir) {
        const mode = get().settings.openFolderMode ?? 'ask'
        if (mode === 'new') await bridge.app.openFolderInNewWindow(target)
        else if (mode === 'this') await get().loadFolder(target)
        else set({ folderAsk: target })
        // 目录会连带换掉工作区，后面的文件按新工作区判断
        root = get().rootPath
        continue
      }

      // 已有真实工作区时，外部文件作为游离标签打开，不替换当前文件夹；空工作区才加载所在目录
      const dir = target.replace(/[\\/][^\\/]*$/, '')
      if (!root || root.startsWith('weft://')) {
        await get().loadFolder(dir)
        root = get().rootPath
      }
      await get().openFile(target)
    }

    if (failures.length) {
      get().showToast(
        failures.length === 1
          ? `打不开：${failures[0].split(/[\\/]/).pop()}`
          : `${failures.length} 个文件打不开`,
        'error'
      )
    }
  },

  setFolderAsk(folder) {
    set({ folderAsk: folder })
  },

  async chooseFolderMode(mode, remember) {
    const folder = get().folderAsk
    set({ folderAsk: null })
    if (!folder) return
    if (remember) await get().updateSettings({ openFolderMode: mode })
    if (mode === 'new') {
      await bridge.app.openFolderInNewWindow(folder)
      return
    }
    await get().loadFolder(folder)
  },

  async openFileDialog() {
    const files = await bridge.dialog.openFile()
    if (!files.length) return
    const first = files[0]
    const root = get().rootPath
    if (!root || root.startsWith('weft://')) {
      await get().loadFolder(dirName(first))
    }
    for (const file of files) {
      await get().openFile(file)
    }
  },

  newUntitled() {
    const draftCount = get().docs.filter((doc) => doc.path.startsWith(`${DRAFT_PREFIX}/`)).length
    let index = draftCount + 1
    while (get().docs.some((doc) => doc.path === `${DRAFT_PREFIX}/${index}`)) index += 1
    const group = get().activePane
    const doc: DocTab = {
      path: `${DRAFT_PREFIX}/${index}`,
      name: `未命名-${index}.md`,
      content: '',
      kind: 'markdown',
      group,
      mtime: Date.now(),
      dirty: true,
      savedAt: 0,
      scrollTop: 0,
    }
    set((state) => ({
      docs: [...state.docs, doc],
      activePath: doc.path,
      activePane: group,
      panePaths: { ...state.panePaths, [group]: doc.path },
      headings: [],
    }))
  },

  async loadFolder(root) {
    set({ loading: true })
    try {
      const tree = await bridge.fs.readTree(root, 2, true)
      await bridge.fs.watch(root)
      const expanded: Record<string, boolean> = {}
      expanded[root] = true
      if (tree.children) {
        for (const child of tree.children) {
          if (child.type === 'dir') expanded[child.path] = false
        }
      }
      set({ rootPath: root, tree, expanded })
      // 记录最近打开的文件夹，供侧栏「打开」菜单快速切换
      if (!root.startsWith('weft://')) {
        const settings = get().settings
        const recentFolders = [root, ...(settings.recentFolders || []).filter((p) => p !== root)].slice(0, 10)
        const next = await bridge.settings.set({ recentFolders, lastFolder: root })
        set({ settings: next })
      }
    } catch (error) {
      get().showToast(error instanceof Error ? error.message : '打开文件夹失败', 'error')
    } finally {
      set({ loading: false })
    }
  },

  async refreshTree() {
    const { rootPath } = get()
    if (!rootPath || rootPath.startsWith('weft://')) return
    try {
      let tree = await bridge.fs.readTree(rootPath, 2)
      // 浅层重建会把已展开目录的懒加载子树清空（表现为「标签是展开的，内容却没了」），
      // 对仍展开的目录补读一次子树
      for (const path of Object.keys(get().expanded)) {
        if (!get().expanded[path]) continue
        const node = findTreeNode(tree, path)
        if (!node || node.type !== 'dir' || !node.shallow) continue
        try {
          const loaded = await bridge.fs.readTree(path, 64)
          tree = patchTreeDir(tree, path, loaded)
        } catch {
          /* 目录已不存在，保留浅层节点 */
        }
      }
      set({ tree })
    } catch {
      /* ignore */
    }
  },

  async refreshFromDisk() {
    await get().refreshTree()
    const active = get().docs.find((doc) => doc.path === get().activePath)
    if (!active || active.path.startsWith('weft://')) return
    try {
      const file = await bridge.fs.readFile(active.path)
      if (file.content === active.content) return
      if (active.dirty) {
        get().showToast('当前文件有未保存的修改，已只刷新文件树', 'info')
        return
      }
      set((state) => ({
        docs: state.docs.map((doc) =>
          doc.path === active.path
            ? { ...doc, content: file.content, mtime: file.mtime, savedAt: Date.now() }
            : doc
        ),
        headings:
          state.activePath === active.path && active.kind === 'markdown'
            ? extractHeadings(file.content)
            : state.headings,
      }))
      get().showToast('已从磁盘重新加载')
    } catch {
      get().showToast('读取文件失败，可能已被移动或删除', 'error')
    }
  },

  async refreshOutline() {
    const activePath = get().activePath
    if (!activePath) return
    await get().refreshFromDisk()
    // 有未保存修改时 refreshFromDisk 会跳过重载，这里仍按编辑器里的最新内容重建一次，
    // 避免标题防抖还没落库时点刷新看不到变化
    const doc = get().docs.find((item) => samePath(item.path, activePath))
    set({ headings: doc && doc.kind === 'markdown' ? extractHeadings(doc.content) : [] })
  },

  async openFile(path, options) {
    const targetPane = options?.pane ?? get().activePane
    const placeExisting = (doc: DocTab) => {
      const pane = doc.group
      return {
        activePath: path,
        activePane: pane,
        panePaths: { ...get().panePaths, [pane]: path },
        headings: doc.kind === 'markdown' ? extractHeadings(doc.content) : [],
      }
    }
    if (path.startsWith('weft://')) {
      const existing = get().docs.find((doc) => samePath(doc.path, path))
      if (existing) {
        set(placeExisting(existing))
        return
      }
      const content = virtualMarkdown(path)
      if (content == null) {
        get().showToast('找不到该演示文档', 'error')
        return
      }
      const doc: DocTab = {
        path,
        name: baseName(path),
        content,
        kind: 'markdown',
        group: targetPane,
        mtime: Date.now(),
        dirty: false,
        savedAt: Date.now(),
        scrollTop: 0,
      }
      set((state) => ({
        docs: [...state.docs, doc],
        activePath: path,
        activePane: targetPane,
        panePaths: { ...state.panePaths, [targetPane]: path },
        headings: extractHeadings(content),
      }))
      return
    }
    const existing = get().docs.find((doc) => samePath(doc.path, path))
    if (existing) {
      set(placeExisting(existing))
      await get().recordRecent(path)
      return
    }
    try {
      const file = await bridge.fs.readFile(path)
      const doc: DocTab = {
        path: file.path,
        name: baseName(file.path),
        content: file.content,
        kind: kindForPath(file.path),
        group: targetPane,
        mtime: file.mtime,
        dirty: false,
        savedAt: Date.now(),
        scrollTop: 0,
      }
      set((state) => ({
        docs: [...state.docs, doc],
        activePath: doc.path,
        activePane: targetPane,
        panePaths: { ...state.panePaths, [targetPane]: doc.path },
        headings: doc.kind === 'markdown' ? extractHeadings(doc.content) : [],
        loading: false,
      }))
      await get().recordRecent(path)
    } catch (error) {
      get().showToast(error instanceof Error ? error.message : '无法打开文件', 'error')
    }
  },

  async openInSplit(path, side = 'right') {
    const state = get()
    const existing = state.docs.find((doc) => samePath(doc.path, path))
    const sourcePane = existing?.group ?? state.activePane
    if (paneIdsOf(state.layout).length >= MAX_PANES) {
      get().showToast(`最多同时显示 ${MAX_PANES} 个窗格`, 'info')
      return
    }
    const newId = newPaneId()
    set({
      layout: splitPaneNode(state.layout, sourcePane, newId, side),
      panePaths: { ...state.panePaths, [newId]: null },
    })
    if (existing) get().moveDocToPane(path, newId)
    else await get().openFile(path, { pane: newId })
  },

  splitPaneWithDoc(path, targetPane, side) {
    const state = get()
    if (!paneIdsOf(state.layout).includes(targetPane)) return false
    if (paneIdsOf(state.layout).length >= MAX_PANES) {
      get().showToast(`最多同时显示 ${MAX_PANES} 个窗格`, 'info')
      return false
    }
    const newId = newPaneId()
    set({
      layout: splitPaneNode(state.layout, targetPane, newId, side),
      panePaths: { ...state.panePaths, [newId]: null },
    })
    get().moveDocToPane(path, newId)
    return true
  },

  moveDocToPane(path, targetPane) {
    const state = get()
    const doc = state.docs.find((item) => samePath(item.path, path))
    if (!doc) return
    const source = doc.group
    if (source === targetPane) {
      get().focusPane(targetPane)
      return
    }
    const docs = state.docs.map((item) => (samePath(item.path, path) ? { ...item, group: targetPane } : item))
    const panePaths = { ...state.panePaths, [targetPane]: path }
    let layout = state.layout
    const rest = docs.filter((item) => item.group === source)
    if (!rest.length) {
      if (paneIdsOf(layout).length > 1) {
        layout = removePaneNode(layout, source) ?? layout
      }
      delete panePaths[source]
    } else if (panePaths[source] === path) {
      panePaths[source] = rest[rest.length - 1].path
    }
    const nextDoc = docs.find((item) => samePath(item.path, path))
    set({
      docs,
      layout,
      panePaths,
      activePane: targetPane,
      activePath: path,
      headings: nextDoc && nextDoc.kind === 'markdown' ? extractHeadings(nextDoc.content) : [],
    })
  },

  closePane(pane) {
    const state = get()
    const ids = paneIdsOf(state.layout)
    if (ids.length < 2) return
    const target = siblingPaneId(state.layout, pane)
    if (!target) return
    const docs = state.docs.map((item) => (item.group === pane ? { ...item, group: target } : item))
    const layout = removePaneNode(state.layout, pane) ?? state.layout
    const panePaths = { ...state.panePaths }
    delete panePaths[pane]
    panePaths[target] = paneDocPath(docs, target, panePaths[target] ?? null)
    const activePath = paneDocPath(docs, target, state.activePath)
    const nextDoc = docs.find((item) => item.path === activePath)
    set({
      docs,
      layout,
      panePaths,
      activePane: target,
      activePath,
      headings: nextDoc && nextDoc.kind === 'markdown' ? extractHeadings(nextDoc.content) : [],
    })
  },

  reorderDocInGroup(path, index) {
    const state = get()
    const doc = state.docs.find((item) => samePath(item.path, path))
    if (!doc) return
    const members = state.docs.filter((item) => item.group === doc.group)
    const from = members.findIndex((item) => samePath(item.path, path))
    const rest = members.filter((item) => !samePath(item.path, path))
    const to = Math.max(0, Math.min(index, rest.length))
    if (from === to) return
    const ordered = [...rest]
    ordered.splice(to, 0, doc)
    const first = state.docs.findIndex((item) => item.group === doc.group)
    const before = state.docs.slice(0, first)
    const after = state.docs.slice(first).filter((item) => item.group !== doc.group)
    set({ docs: [...before, ...ordered, ...after] })
  },

  setSplitRatio(path, ratio) {
    set((state) => ({ layout: setSplitRatioAt(state.layout, path, ratio) }))
  },

  focusPane(pane) {
    const state = get()
    if (!paneIdsOf(state.layout).includes(pane)) return
    const path = paneDocPath(state.docs, pane, state.panePaths[pane] ?? null)
    const doc = path ? state.docs.find((item) => samePath(item.path, path)) : null
    set({
      activePane: pane,
      activePath: path ?? state.activePath,
      panePaths: path ? { ...state.panePaths, [pane]: path } : state.panePaths,
      headings: doc && doc.kind === 'markdown' ? extractHeadings(doc.content) : state.headings,
    })
  },

  async closeDoc(path) {
    const doc = get().docs.find((item) => item.path === path)
    if (doc?.dirty) await get().saveDoc(path)
    set(closeDocPatch(get(), path))
    clearDocHistory(path)
    if (path === WELCOME_PATH && !get().settings.welcomed) {
      const next = await bridge.settings.set({ welcomed: true })
      set({ settings: next })
    }
  },

  async closeDocs(paths) {
    const wanted = new Set(paths)
    const targets = get().docs.filter((doc) => wanted.has(doc.path))
    if (!targets.length) return
    for (const doc of targets) {
      if (get().docs.some((item) => item.path === doc.path && item.dirty)) await get().saveDoc(doc.path)
    }
    set(closeManyPatch(get(), targets.map((doc) => doc.path)))
    for (const doc of targets) clearDocHistory(doc.path)
    if (targets.length > 1) get().showToast(`已关闭 ${targets.length} 个标签`, 'info')
  },

  activateDoc(path) {
    const state = get()
    const doc = state.docs.find((item) => samePath(item.path, path))
    if (!doc) return
    const pane = doc.group
    set({
      activePath: path,
      activePane: pane,
      panePaths: { ...state.panePaths, [pane]: path },
      headings: doc.kind === 'markdown' ? extractHeadings(doc.content) : [],
    })
    if (path && !path.startsWith('weft://')) void get().recordRecent(path)
  },

  cycleDoc(dir) {
    const state = get()
    const group = state.activePane
    const docs = state.docs.filter((item) => item.group === group)
    if (docs.length < 2) return
    const index = Math.max(0, docs.findIndex((item) => samePath(item.path, state.activePath ?? '')))
    const next = docs[(index + dir + docs.length) % docs.length]
    if (next) get().activateDoc(next.path)
  },

  updateDoc(path, content, options) {
    const previous = get().docs.find((doc) => doc.path === path)
    // 图片 / 视频是只读查看器，不参与文本编辑 / 自动保存
    if (previous?.kind === 'image' || previous?.kind === 'video') return
    if (!options?.skipHistory && previous && previous.kind === 'markdown' && previous.content !== content) {
      recordChange(path, previous.content, content)
    }
    set((state) => ({
      docs: state.docs.map((doc) => (doc.path === path ? { ...doc, content, dirty: true } : doc)),
    }))
    if (samePath(get().activePath ?? '', path)) {
      if (headingTimer) clearTimeout(headingTimer)
      headingTimer = setTimeout(() => {
        headingTimer = null
        if (!samePath(get().activePath ?? '', path)) return
        const doc = get().docs.find((item) => item.path === path)
        if (doc && doc.kind === 'markdown') set({ headings: extractHeadings(doc.content) })
      }, 320)
    }
    if (path.startsWith('weft://')) return
    const timer = saveTimers.get(path)
    if (timer) clearTimeout(timer)
    saveTimers.set(
      path,
      setTimeout(() => {
        void get().saveDoc(path)
      }, 800)
    )
  },

  async saveDoc(path, force = false) {
    const doc = get().docs.find((item) => item.path === path)
    if (!doc) return
    if (doc.path.startsWith('weft://')) {
      if (force) await get().saveActiveAs()
      return
    }
    const payload = doc.content
    // 写盘前先登记，监听事件可能比 writeFile 的 Promise 更早到达
    markSelfWrite(doc.path, payload)
    try {
      const result = await bridge.fs.writeFile(doc.path, payload)
      set((state) => ({
        docs: state.docs.map((item) =>
          item.path === path
            ? {
                ...item,
                // 写盘期间若又有新输入，保持 dirty，交给下一轮自动保存
                dirty: item.content === payload ? false : item.dirty,
                mtime: result.mtime,
                savedAt: Date.now(),
              }
            : item
        ),
      }))
      if (force) get().showToast('已保存')
    } catch (error) {
      get().showToast(error instanceof Error ? error.message : '保存失败', 'error')
    }
  },

  async saveActiveAs() {
    const active = get().docs.find((doc) => doc.path === get().activePath)
    if (!active) return
    const target = await bridge.dialog.saveAs({
      title: '另存为',
      defaultPath: active.name,
      filters: [{ name: 'Markdown', extensions: ['md'] }],
    })
    if (!target) return
    const payload = active.content
    markSelfWrite(target, payload)
    try {
      const result = await bridge.fs.writeFile(target, payload)
      set((state) => ({
        docs: state.docs.map((doc) =>
          doc.path === active.path
            ? {
                ...doc,
                path: target,
                name: baseName(target),
                dirty: doc.content === payload ? false : doc.dirty,
                mtime: result.mtime,
                savedAt: Date.now(),
              }
            : doc
        ),
        activePath: target,
        panePaths: Object.fromEntries(
          Object.entries(get().panePaths).map(([pane, value]) => [pane, value === active.path ? target : value])
        ),
      }))
      await get().refreshTree()
      get().showToast(`已保存到 ${baseName(target)}`)
    } catch (error) {
      get().showToast(error instanceof Error ? error.message : '保存失败', 'error')
    }
  },

  async createNode(dirPath, kind, name) {
    const cleaned = name.trim()
    if (!cleaned) return null
    const sep = dirPath.includes('\\') ? '\\' : '/'
    const parent = dirPath.replace(/[\\/]$/, '')
    const base = kind === 'file' && !cleaned.includes('.') ? `${cleaned}.md` : cleaned
    const target = `${parent}${sep}${base}`
    try {
      if (kind === 'file') {
        await bridge.fs.createFile(target, `# ${cleaned.replace(/\.md$/, '')}\n\n`)
        await get().refreshTree()
        set((state) => ({ expanded: { ...state.expanded, [dirPath]: true } }))
        await get().openFile(target, { silent: true })
      } else {
        await bridge.fs.createFolder(target)
        await get().refreshTree()
        set((state) => ({ expanded: { ...state.expanded, [dirPath]: true, [target]: true } }))
      }
      return target
    } catch (error) {
      get().showToast(error instanceof Error ? error.message : '创建失败', 'error')
      return null
    }
  },

  async renameNode(path, newName) {
    const cleaned = newName.trim()
    if (!cleaned) return
    const parent = path.replace(/[\\/][^\\/]*$/, '')
    const target = `${parent}/${cleaned}`
    if (target === path) return
    try {
      await bridge.fs.rename(path, target)
      set((state) => ({
        docs: state.docs.map((doc) =>
          doc.path === path ? { ...doc, path: target, name: baseName(target) } : doc
        ),
        activePath: state.activePath === path ? target : state.activePath,
      }))
      await get().refreshTree()
    } catch (error) {
      get().showToast(error instanceof Error ? error.message : '重命名失败', 'error')
    }
  },

  async deleteNode(path) {
    try {
      await bridge.fs.remove(path)
      const open = get().docs.find((doc) => doc.path === path)
      if (open) {
        set(closeDocPatch(get(), path))
      }
      await get().refreshTree()
      get().showToast('已移入回收站')
    } catch (error) {
      get().showToast(error instanceof Error ? error.message : '删除失败', 'error')
    }
  },

  toggleExpanded(path) {
    set((state) => ({ expanded: { ...state.expanded, [path]: !state.expanded[path] } }))
  },

  async expandDirChildren(path) {
    const { tree, rootPath } = get()
    if (!tree || !rootPath || path.startsWith('weft://')) return
    const node = findTreeNode(tree, path)
    if (!node || node.type !== 'dir' || !node.shallow) return
    try {
      const loaded = await bridge.fs.readTree(path, 64)
      set({ tree: patchTreeDir(tree, path, loaded) })
    } catch {
      get().showToast('无法读取该文件夹内容', 'error')
    }
  },

  async syncTreeToPath(path) {
    const root = get().rootPath
    if (!root) return false
    const norm = (value: string) => value.replace(/\//g, '\\').toLowerCase()
    const rootKey = norm(root)
    const targetKey = norm(path)
    if (targetKey !== rootKey && !targetKey.startsWith(`${rootKey}\\`)) return false

    // 目标路径上每一级目录（不含文件本身），从根往下
    const parts = path.slice(root.length).split(/[\\/]/).filter(Boolean)
    const dirs: string[] = [root]
    let cursor = root
    for (const part of parts.slice(0, -1)) {
      cursor = `${cursor}\\${part}`
      dirs.push(cursor)
    }

    const expandedFlags: Record<string, boolean> = { [root]: true }
    const patches: { dir: string; loaded: FileNode }[] = []
    let tree = get().tree
    // 逐级展开：文件树只预读两层，更深的目录是 shallow（children 为空），
    // 只改 expanded 会展开出一个空文件夹，所以先把路径上的浅层目录补读出来。
    // 读回来的子树先攒在本地，最后和 expanded 一次性 set：否则侧栏里每一级
    // 各自触发一次渲染，展开会一层一层往里蹦（小步进）。
    for (const dir of dirs) {
      const node = tree ? findTreeNode(tree, dir) : null
      if (!node || node.type !== 'dir') break
      // expanded 的 key 必须和 FileTree 读的 node.path 完全一致（大小写敏感匹配）
      expandedFlags[node.path] = true
      if (!node.shallow) continue
      try {
        const loaded = await bridge.fs.readTree(node.path, 64)
        patches.push({ dir: node.path, loaded })
        tree = tree ? patchTreeDir(tree, node.path, loaded) : tree
      } catch {
        break
      }
    }

    // 等待期间树可能被刷新或别处的懒加载改过，补丁要打在最新树上
    let nextTree = get().tree
    if (nextTree) {
      for (const patch of patches) nextTree = patchTreeDir(nextTree, patch.dir, patch.loaded)
    }
    set((state) => ({
      tree: nextTree ?? state.tree,
      expanded: { ...state.expanded, ...expandedFlags },
    }))
    return true
  },

  async revealInTree(path) {
    const ok = await get().syncTreeToPath(path)
    if (!ok) return
    set({ sidebarTab: 'files', sidebarOpen: true })
    patchSettingsSafe({ sidebarTab: 'files', sidebarOpen: true })

    const root = get().rootPath
    if (!root) return
    const norm = (value: string) => value.replace(/\//g, '\\').toLowerCase()
    const targetKey = norm(path)
    if (targetKey === norm(root)) return

    // 子树加载是异步的，等目标行真的渲染出来再滚动 + 高亮。
    // 不用 requestAnimationFrame：窗口被遮挡时 Electron 会把它暂停，回调根本不跑。
    const deadline = Date.now() + 2500
    const findRow = () => {
      const rows = document.querySelectorAll<HTMLElement>('[data-tree-path]')
      for (const row of rows) {
        if (norm(row.dataset.treePath || '') === targetKey) return row
      }
      return null
    }
    const settle = () => {
      const row = findRow()
      if (!row) {
        if (Date.now() < deadline) window.setTimeout(settle, 40)
        return
      }
      row.scrollIntoView({ block: 'center', behavior: 'smooth' })
      row.classList.remove('is-flash')
      void row.offsetWidth
      row.classList.add('is-flash')
      // 与正文标题高亮同一套节奏：淡入 180ms → 保持 → 淡出 420ms（约 1.4s 总时长）
      const total = 1400
      const fadeIn = 180
      const fadeOut = 420
      try {
        row.animate(
          [
            { opacity: 0 },
            { opacity: 1, offset: fadeIn / total },
            { opacity: 1, offset: 1 - fadeOut / total },
            { opacity: 0 },
          ],
          { duration: total, easing: 'ease-out', fill: 'forwards' }
        )
      } catch {
        /* WAAPI 不可用时退回 CSS 直接显示/disappear */
      }
      window.setTimeout(() => row.classList.remove('is-flash'), total)
    }
    window.setTimeout(settle, 0)
  },

  setSidebarTab(tab) {
    set((state) => {
      const sidebarOpen = state.sidebarTab === tab ? !state.sidebarOpen : true
      patchSettingsSafe({ sidebarTab: tab, sidebarOpen })
      return { sidebarTab: tab, sidebarOpen }
    })
  },

  openFind(query, replace = false) {
    if (!get().activePath) return
    set((state) => ({
      findOpen: true,
      findReplace: replace,
      // 新开一轮时清空关键词/替换文本（选中文本会随后带入）；已开着时只切换形态
      findQuery: query ?? (state.findOpen ? state.findQuery : ''),
      findReplaceText: state.findOpen ? state.findReplaceText : '',
      findFocusToken: state.findFocusToken + 1,
    }))
  },

  setFindReplace(open) {
    set({ findReplace: open })
  },

  setFindQuery(query) {
    set({ findQuery: query })
  },

  setFindReplaceText(text) {
    set({ findReplaceText: text })
  },

  setFindOptions(patch) {
    const next = { ...get().findOptions, ...patch }
    set({ findOptions: next })
    persistFindToggles(next)
  },

  setActiveHeadingId(id) {
    set((state) => (state.activeHeadingId === id ? state : { activeHeadingId: id }))
  },

  closeFind() {
    set({ findOpen: false, findReplace: false })
  },

  toggleSidebar() {
    set((state) => {
      patchSettingsSafe({ sidebarOpen: !state.sidebarOpen })
      return { sidebarOpen: !state.sidebarOpen }
    })
  },

  setSidebarWidth(width) {
    const clamped = Math.min(420, Math.max(200, width))
    set({ settings: { ...get().settings, sidebarWidth: clamped } })
    patchSettingsSafe({ sidebarWidth: clamped })
  },

  setMode(mode) {
    set({ settings: { ...get().settings, editorMode: mode } })
    patchSettingsSafe({ editorMode: mode })
  },

  setFocusMode(value) {
    set({ settings: { ...get().settings, focusMode: value } })
    patchSettingsSafe({ focusMode: value })
  },

  setFontSize(size) {
    const clamped = Math.min(24, Math.max(13, size))
    set({ settings: { ...get().settings, fontSize: clamped } })
    patchSettingsSafe({ fontSize: clamped })
  },

  setPalette(palette) {
    set({ palette })
  },

  showToast(text, kind = 'info') {
    const id = Date.now()
    set({ toast: { id, text, kind } })
    setTimeout(() => {
      if (get().toast?.id === id) set({ toast: null })
    }, 2400)
  },

  async recordRecent(path) {
    const settings = get().settings
    const recentFiles = [path, ...(settings.recentFiles || []).filter((p) => p !== path)].slice(0, 20)
    const next = await bridge.settings.set({ recentFiles })
    set({ settings: next })
  },
}))

export { WELCOME_PATH, dirName, baseName }
