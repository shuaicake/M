export interface FileNode {
  name: string
  path: string
  type: 'dir' | 'file'
  children?: FileNode[]
  ext?: string
  openable?: boolean
  mtime?: number
  /** 磁盘目录尚未展开子级（需懒加载） */
  shallow?: boolean
}

export type ThemeMode = 'system' | 'dark' | 'light'
export type EditorMode = 'wysiwyg' | 'source' | 'read'
export type SidebarTab = 'files' | 'outline' | 'search'
export type ImageDirMode = 'assets' | 'same' | 'custom'
export type ImagePathMode = 'relative' | 'absolute'

export interface Settings {
  theme: ThemeMode
  lastFolder: string | null
  recentFolders: string[]
  recentFiles: string[]
  sidebarOpen: boolean
  sidebarWidth: number
  sidebarTab: SidebarTab
  editorMode: EditorMode
  /** 侧栏/命令面板切换，不在设置里展示 */
  focusMode: boolean
  fontSize: number
  imageDirMode: ImageDirMode
  customImageDir: string | null
  imagePathMode: ImagePathMode
  /** 打开文件夹时：ask 每次询问 / this 当前窗口 / new 新窗口 */
  openFolderMode: 'ask' | 'this' | 'new'
  /** 快捷键预设 */
  keymapPreset: 'm' | 'idea' | 'vscode'
  /** 用户自定义快捷键（动作 id → 组合键），覆盖预设 */
  keybindings: Record<string, string>
  windowBounds: { x?: number; y?: number; width?: number; height?: number } | null
  captureShortcut: string
  captureHistoryLimit: number
  capturePaste: boolean
  captureHdpi: boolean
  captureSounds: boolean
  captureToolMore: string[]
  /** 截图阴影、边框。remember 为真时，下次截图沿用 */
  captureDecor: CaptureDecor
  welcomed: boolean
  /** 登录 Windows 时自动启动 */
  launchAtLogin: boolean
  /** 自启时不弹出主窗口，只驻留托盘 */
  silentStart: boolean
  /** 录屏收尾：普通=停后选格式，快速=停后直存视频 */
  recordMode: 'normal' | 'fast'
  /** 录屏帧率（开录前可选） */
  recordFps: number
  recordClickHighlight: boolean
  recordKeyEcho: boolean
}

export interface CaptureDecor {
  shadow: boolean
  shadowColor: string
  border: boolean
  borderColor: string
  strength: number
  remember: boolean
}

export interface CaptureHistoryItem {
  id: string
  at: number
  width: number
  height: number
  thumb: string
}

/** 历史截图的整屏快照：整屏画面 + 原选区 + 标注向量（可恢复继续编辑/重新框选） */
export interface CaptureHistorySnapshot {
  union: { x: number; y: number; width: number; height: number }
  displays: CaptureDisplay[]
  rect: { x: number; y: number; w: number; h: number }
  ops: unknown[]
  radius?: number
  gray?: boolean
}

export interface CaptureHistoryAddPayload {
  dataUrl: string
  rect: { x: number; y: number; w: number; h: number }
  ops: unknown[]
  radius?: number
  gray?: boolean
  /** 长截图拼接图：整屏快照对不上，只存结果图 */
  skipSnapshot?: boolean
}

export type DocKind = 'markdown' | 'code' | 'image' | 'video'

/** 查找条的共享开关（区分大小写 / 全词 / 正则），Markdown 与代码共用并持久化 */
export interface FindToggles {
  caseSensitive: boolean
  wholeWord: boolean
  regexp: boolean
}

/** 编辑器窗格 id（运行期分配，最多同时存在 4 个） */
export type PaneId = string
/** 以某个窗格为基准的拆分/投放方向 */
export type PaneSide = 'right' | 'down' | 'left' | 'up'
/** 窗格布局：叶子是单个窗格，split 是横向（row）或纵向（col）二分；ratio 为前半分享 */
export type PaneNode =
  | { type: 'pane'; id: PaneId }
  | { type: 'split'; dir: 'row' | 'col'; a: PaneNode; b: PaneNode; ratio?: number }

export interface DocTab {
  path: string
  name: string
  /** 文档正文：Markdown 文档是 md 源，代码文档是源码 */
  content: string
  /** markdown 走 Milkdown，code 走 CodeMirror 代码模式，image / video 走只读查看器 */
  kind: DocKind
  /** 标签所属编辑器窗格 */
  group: PaneId
  /** 代码文档的语言名（CodeMirror language-data 匹配结果），Markdown 文档不需要 */
  language?: string
  mtime: number
  dirty: boolean
  savedAt: number
  scrollTop: number
}

interface SearchHit {
  line: number
  text: string
}

export interface SearchFileResult {
  path: string
  name: string
  hits: SearchHit[]
}

export interface Heading {
  level: number
  text: string
  line: number
  id: string
}

export interface MBridge {
  isElectron: boolean
  /** 视频媒体地址构造（preload 暴露，供非 React 模块同步使用） */
  video?: { mediaUrl: (absolutePath: string) => string }
  platform: string
  window: {
    minimize: () => Promise<void>
    maximize: () => Promise<boolean>
    close: () => Promise<void>
    isMaximized: () => Promise<boolean>
    openNew: () => Promise<boolean>
    onMaximized: (cb: (value: boolean) => void) => () => void
  }
  app: {
    info: () => Promise<{ version: string; platform: string; electron: string; userData: string }>
    /** 诊断用：把前端日志打到 `tauri dev` 终端（WebView console 在终端里看不到） */
    log?: (message: string) => Promise<void>
    nativeTheme: () => Promise<boolean>
    openExternal: (url: string) => Promise<boolean>
    defaultApps: () => Promise<boolean>
    takeOpenFile: () => Promise<string | null>
    onOpenFile: (cb: (file: string) => void) => () => void
    openFolderInNewWindow: (folder: string) => Promise<boolean>
    onOpenFolder: (cb: (folder: string) => void) => () => void
  }
  settings: {
    get: () => Promise<Settings>
    set: (patch: Partial<Settings>) => Promise<Settings>
  }
  clipboard: {
    readText: () => Promise<string>
    writeText: (text: string) => Promise<boolean>
  }
  editor: {
    onAction: (cb: (payload: { action: string; payload?: unknown }) => void) => () => void
    claimContextMenu: () => void
    role: (name: 'cut' | 'copy' | 'paste' | 'selectAll' | 'undo' | 'redo') => Promise<boolean>
    copyState: (has: boolean) => void
  }
  /**
   * 从系统拖进窗口的文件拿真实路径。
   * Electron 32 起 `File.path` 已被移除，只能走主进程的 `webUtils.getPathForFile`。
   */
  file: {
    pathForFile: (file: File) => string
    /** target 是否位于 dir 目录（含子目录）内 */
    isInside: (dir: string, target: string) => Promise<boolean>
    /** 绝对路径 → 写进 Markdown 的路径：文档目录内给相对路径，目录外给绝对路径；从不复制文件 */
    pathForDoc: (docPath: string, absolute: string) => Promise<string>
  }
  dialog: {
    openFolder: () => Promise<string | null>
    openFile: () => Promise<string[]>
    saveAs: (options: {
      title?: string
      defaultPath?: string
      filters?: { name: string; extensions: string[] }[]
    }) => Promise<string | null>
    pickDir: () => Promise<string | null>
  }
  fs: {
    readTree: (root: string, maxDepth?: number, remember?: boolean) => Promise<FileNode>
    readFile: (file: string) => Promise<{ path: string; content: string; mtime: number; image?: boolean; video?: boolean }>
    imageInfo: (file: string) => Promise<{ path: string; size: number; mtime: number }>
    videoInfo: (file: string) => Promise<{ path: string; size: number; mtime: number }>
    writeFile: (file: string, content: string) => Promise<{ path: string; mtime: number }>
    createFile: (file: string, content?: string) => Promise<string>
    createFolder: (dir: string) => Promise<string>
    rename: (from: string, to: string) => Promise<string>
    remove: (target: string) => Promise<boolean>
    exists: (target: string) => Promise<boolean>
    stat: (target: string) => Promise<{ size: number; mtime: number; isDir: boolean }>
    showInFolder: (target: string) => Promise<boolean>
    openPath: (target: string) => Promise<boolean>
    saveImage: (docPath: string, dataUrl: string, name: string) => Promise<string>
    readBase64: (target: string) => Promise<string>
    search: (root: string, query: string) => Promise<SearchFileResult[]>
    watch: (root: string | null) => Promise<boolean>
    onChanged: (cb: (payload: { root: string; name: string }) => void) => () => void
  }
  export: {
    pdf: (html: string, filePath: string) => Promise<string>
    pdfWindow: (filePath: string) => Promise<string>
    writeText: (filePath: string, content: string) => Promise<string>
    writeBase64: (filePath: string, base64: string) => Promise<string>
  }
  capture: {
    /** 首屏稳定后预热截图覆盖层（后台建窗 + 抓屏设备预热） */
    warm?: () => Promise<boolean>
    start: () => Promise<boolean>
    /** 按住刷新时把覆盖层让开，露出实时桌面 */
    peek: () => Promise<boolean>
    unpeek: () => Promise<boolean>
    /** 按当前覆盖层重新冻住屏幕，不关掉选区 */
    refresh: () => Promise<CaptureSession | null>
    session: () => Promise<CaptureSession | null>
    /** 本轮冻结帧的原始像素（8 字节宽高头 + RGBA），用于绕过 asset 协议的图片加载延迟 */
    frame?: (id: number) => Promise<ArrayBuffer | null>
    /** 当前鼠标的屏幕坐标（用于显示前把提示卡/放大镜预设到正确位置，避免首次抖动） */
    cursorPos: () => Promise<{ x: number; y: number } | null>
    ready: () => Promise<boolean>
    close: () => Promise<boolean>
    save: (payload: { dataUrl: string; insert?: boolean }) => Promise<string>
    saveAs: (dataUrl: string) => Promise<string>
    saveTo: (dataUrl: string, path: string, quality?: number) => Promise<string>
    defaultSaveDir: () => Promise<string>
    copy: (dataUrl: string) => Promise<boolean>
    copyText: (text: string) => Promise<boolean>
    pin: (dataUrl: string, bounds?: PinBounds) => Promise<string | null>
    ocr: (dataUrl: string) => Promise<string>
    ocrDetail: (dataUrl: string) => Promise<{
      text: string
      lines: {
        text: string
        x: number
        y: number
        w: number
        h: number
        words?: { text: string; x: number; y: number; w: number; h: number }[]
      }[]
    }>
    prepareCopy: (dataUrl: string) => Promise<{ dataUrl: string; paste: boolean; sound: boolean }>
    paste: () => Promise<boolean>
    element: (point: { x: number; y: number }) => Promise<{ x: number; y: number; w: number; h: number }[]>
    regions: () => Promise<{ x: number; y: number; w: number; h: number }[]>
    rememberRegion: (rect: { x: number; y: number; w: number; h: number }) => Promise<{ x: number; y: number; w: number; h: number }[]>
    scrollLive: (on: boolean) => Promise<boolean>
    recordStart: (payload: {
      sourceId: string
      x: number
      y: number
      width: number
      height: number
      scale: number
      originX: number
      originY: number
      originW: number
      originH: number
    }) => Promise<boolean>
    recordInfo: () => Promise<{
      sourceId: string
      x: number
      y: number
      width: number
      height: number
      scale: number
      originX: number
      originY: number
      originW: number
      originH: number
      frameLeft?: number
      frameTop?: number
    } | null>
    /** 录屏条透出鼠标，免得挡住正在录的画面 */
    recordPass: (pass: boolean) => void
    /** 是否把系统声音送进这次录制 */
    recordAudio: (on: boolean) => Promise<boolean>
    recordSave: (payload: { kind: 'webm' | 'gif'; base64: string }) => Promise<string>
    recordClose: () => Promise<boolean>
    recordDemoStart: (options: {
      clickHighlight: boolean
      keyEcho: boolean
      region: { x: number; y: number; width: number; height: number }
    }) => Promise<boolean>
    recordDemoStop: () => Promise<boolean>
    onRecordDemo: (cb: (payload: { type: 'click'; x: number; y: number } | { type: 'key'; parts: string[] }) => void) => () => void
    setContext: (payload: { docPath: string | null }) => Promise<boolean>
    insertText: (text: string) => Promise<boolean>
    scrollStart: (bounds: { x: number; y: number; width: number; height: number }) => Promise<boolean>
    scrollReady: () => Promise<boolean>
    scrollPause: () => Promise<boolean>
    scrollResume: () => Promise<boolean>
    scrollCancel: () => Promise<boolean>
    scrollDone: (dataUrl?: string) => Promise<string>
    scrollMove: (bounds: { x: number; y: number; width: number; height: number }) => Promise<{
      x: number
      y: number
      width: number
      height: number
    } | null>
    scrollAuto: (on: boolean) => Promise<boolean>
    scrollStep: () => Promise<boolean>
    scrollAxis: (axis: 'y' | 'x') => Promise<boolean>
    scrollWheel: (axis: 'y' | 'x', amount?: number) => Promise<boolean>
    scrollTrim?: (top: number, bottom: number) => Promise<boolean>
    scrollShift?: (dx: number, dy: number) => Promise<boolean>
    scrollPeekImage?: () => Promise<{ dataUrl: string; width: number; height: number } | null>
    onScrollAction?: (cb: (payload: { action: string }) => void) => () => void
    onScrollHotkey?: (cb: (payload: { key: string }) => void) => () => void
    scrollRefocus?: () => Promise<boolean>
    scrollMeta?: (light?: boolean) => Promise<ScrollMeta | null>
    scrollTakeFinished?: () => Promise<{ dataUrl: string; width: number; height: number } | null>
    /** 长截图工具条窗口（独立小窗） */
    scrollWindow: (open: boolean, x?: number, y?: number) => Promise<boolean>
    /** 长截图选区遮罩窗口（透明、穿透、不进抓屏） */
    scrollMaskOpen?: (
      x: number,
      y: number,
      width: number,
      height: number,
      sx: number,
      sy: number,
      sw: number,
      sh: number
    ) => Promise<boolean>
    /** 长截图侧边拼接预览窗口 */
    scrollPreviewOpen?: (x: number, y: number, width: number, height: number) => Promise<boolean>
    onScrollFinish: (cb: (payload: { dataUrl: string }) => void) => () => void
    onScrollCancel: (cb: () => void) => () => void
    /** 新一轮截图开始（后端复用覆盖层窗口时发，前端重新取 session 而非整页重载） */
    onBegin?: (cb: () => void) => () => void
    /** 截图结束：清掉覆盖层上的冻结画面，下一轮不会露出上一张 */
    onClear?: (cb: () => void) => () => void
    editImage: (
      dataUrl: string,
      bounds: { x: number; y: number; width: number; height: number }
    ) => Promise<boolean>
    takeEdit: () => Promise<{
      dataUrl: string
      bounds: { x: number; y: number; width: number; height: number } | null
    } | null>
    setScrollInteractive: (on: boolean) => void
    setScrollKeys: (on: boolean) => Promise<boolean>
    onScrollFrame: (cb: (frame: ScrollFrame) => void) => () => void
    onScrollMeta: (cb: (meta: ScrollMeta) => void) => () => void
    onScrollFlags: (cb: (flags: { paused: boolean; auto: boolean }) => void) => () => void
    onScrollCrop: (cb: (which: 'top' | 'bottom') => void) => () => void
    onScrollCmd: (cb: (cmd: 'edit' | 'ocr') => void) => () => void
    history: () => Promise<CaptureHistoryItem[]>
    historyGet: (id: string) => Promise<string>
    historyAdd: (payload: CaptureHistoryAddPayload) => Promise<boolean>
    historySnapshot: (id: string) => Promise<CaptureHistorySnapshot | null>
    historyCopy: (id: string) => Promise<string>
    historyPin: (id: string) => Promise<string | null>
    historySave: (id: string) => Promise<string>
    historyRemove: (id: string) => Promise<boolean>
    pinGet: (id: string) => Promise<{ dataUrl: string; width: number; height: number; x?: number | null; y?: number | null; through?: boolean } | null>
    pinCurrent: () => Promise<{ id: string; dataUrl: string } | null>
    pinSelfId: () => Promise<string>
    pinMenu: (id: string, top: boolean, locked: boolean, through: boolean, shadow: boolean, textSelectable: boolean) => Promise<boolean>
    pinClose: (id: string) => Promise<boolean>
    pinSetImage: (id: string, dataUrl: string, w: number, h: number) => Promise<boolean>
    pinMove: (id: string, x: number, y: number) => Promise<boolean>
    pinZoom: (id: string, factor: number) => Promise<boolean>
    pinResize: (id: string, x: number | null, y: number | null, width: number, height: number) => Promise<boolean>
    pinSetTop: (id: string, top: boolean) => Promise<boolean>
    pinReady: (id: string) => Promise<boolean>
    pinSetThrough: (id: string, through: boolean) => Promise<boolean>
    onPinAction: (cb: (payload: { action: string }) => void) => () => void
    onPinInit: (cb: (payload: { id: string }) => void) => () => void
    onToast: (cb: (payload: { text: string; kind: 'info' | 'error' }) => void) => () => void
    onInsertImage: (cb: (payload: { url: string; alt: string }) => void) => () => void
    onInsertText: (cb: (payload: string) => void) => () => void
  }
}

export interface CaptureDisplay {
  id: number
  dip: { x: number; y: number; width: number; height: number }
  screen: { x: number; y: number }
  scaleFactor: number
  image: string
  imageSize: { width: number; height: number }
  sourceId: string
}

export interface CaptureCursor {
  /** 相对 union 的 DIP 坐标 + 尺寸 */
  x: number
  y: number
  width: number
  height: number
  /** 抓屏瞬间光标位图的 PNG dataURL（物理像素） */
  image: string
}

export interface CaptureSession {
  displays: CaptureDisplay[]
  union: { x: number; y: number; width: number; height: number }
  cursor?: CaptureCursor | null
}

export interface ScrollFrame {
  dataUrl?: string
  width: number
  height: number
  nudgeX?: number
  nudgeY?: number
  still?: boolean
}

export interface ScrollMeta {
  width: number
  height: number
  viewTop: number
  frameHeight: number
  frameCount: number
  message?: string | null
  trimTop?: number
  trimBottom?: number
  axis?: 'y' | 'x'
  /** 自动滚动是否在运行 */
  auto?: boolean
  /** 拼接结果缩略图 dataURL，用来显示绿色当前视口框 */
  preview?: string | null
}

interface PinBounds {
  x?: number
  y?: number
  width?: number
  height?: number
  scaleFactor?: number
}

declare global {
  interface Window {
    m?: MBridge
  }
}

/** 大纲 / 命令面板跳转到标题时携带的事件负载（m:goto-heading） */
export interface GotoHeadingDetail {
  text: string
  line?: number
  keyword?: string
}
