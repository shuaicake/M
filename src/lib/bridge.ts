import type { Settings, MBridge } from '../types'
import { DEMO_FILES, DEMO_TREE } from './samples'

const DB_KEY = 'm.demo.files'
const SETTINGS_KEY = 'm.demo.settings'

const defaultSettings: Settings = {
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
  openFolderMode: 'ask',
  keymapPreset: 'm',
  keybindings: {},
  captureShortcut: 'CommandOrControl+Q',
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

function loadDemoFiles(): Record<string, string> {
  try {
    const raw = localStorage.getItem(DB_KEY)
    if (raw) return { ...DEMO_FILES, ...JSON.parse(raw) }
  } catch {}
  return { ...DEMO_FILES }
}

function saveDemoFiles(files: Record<string, string>) {
  try {
    localStorage.setItem(DB_KEY, JSON.stringify(files))
  } catch {}
}

/** 浏览器环境下的降级实现，便于在开发时直接预览界面。 */
function createMockBridge(): MBridge {
  let files = loadDemoFiles()
  let settings: Settings = defaultSettings
  try {
    const raw = localStorage.getItem(SETTINGS_KEY)
    if (raw) settings = { ...defaultSettings, ...JSON.parse(raw) }
  } catch {}

  const cloneTree = () => JSON.parse(JSON.stringify(DEMO_TREE))

  const persistSettings = async (patch: Partial<Settings>) => {
    settings = { ...settings, ...patch }
    try {
      localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings))
    } catch {}
    return settings
  }

  return {
    isElectron: false,
    video: { mediaUrl: (absolutePath: string) => `file:///${encodeURI(absolutePath.replace(/\\/g, '/'))}` },
    platform: 'web',
    window: {
      minimize: async () => {},
      maximize: async () => false,
      close: async () => {},
      isMaximized: async () => false,
      openNew: async () => false,
      onMaximized: () => () => {},
    },
    app: {
      info: async () => ({ version: '0.1.0', platform: 'web', electron: '-', userData: '' }),
      nativeTheme: async () => window.matchMedia('(prefers-color-scheme: dark)').matches,
      openExternal: async (url) => {
        window.open(url, '_blank')
        return true
      },
      defaultApps: async () => false,
      takeOpenFile: async () => null,
      onOpenFile: () => () => {},
      openFolderInNewWindow: async () => false,
      onOpenFolder: () => () => {},
    },
    settings: {
      get: async () => settings,
      set: persistSettings,
    },
    clipboard: {
      readText: async () => '',
      writeText: async (text) => {
        try {
          await navigator.clipboard?.writeText(text)
        } catch {
          /* 浏览器预览下可能没有权限 */
        }
        return true
      },
    },
    editor: {
      onAction: () => () => {},
      claimContextMenu: () => {},
      role: async () => false,
      copyState: () => {},
    },
    // 浏览器里拿不到本地路径（File.path 已废弃，也没有 webUtils），
    // 拖文件进窗口一律当「不支持」处理。
    file: {
      pathForFile: () => '',
      isInside: async () => false,
      pathForDoc: async (_docPath, absolute) => absolute.replace(/\\/g, '/'),
    },
    dialog: {
      openFolder: async () => null,
      openFile: async () => [],
      // 浏览器预览没有系统另存对话框：直接返回一个文件名，由下面的 writeText / writeBase64 触发下载
      saveAs: async (options) => options?.defaultPath || '未命名文档',
      pickDir: async () => null,
    },
    fs: {
      readTree: async () => cloneTree(),
      // maxDepth ignored in web mock
      readFile: async (file) => ({
        path: file,
        content: files[file] ?? '',
        mtime: Date.now(),
      }),
      imageInfo: async (file) => ({ path: file, size: 0, mtime: Date.now() }),
      videoInfo: async (file) => ({ path: file, size: 0, mtime: Date.now() }),
      writeFile: async (file, content) => {
        files[file] = content
        saveDemoFiles(files)
        return { path: file, mtime: Date.now() }
      },
      createFile: async (file, content = '') => {
        files[file] = content
        saveDemoFiles(files)
        return file
      },
      createFolder: async (dir) => dir,
      rename: async (from, to) => {
        files[to] = files[from] ?? ''
        delete files[from]
        saveDemoFiles(files)
        return to
      },
      remove: async (target) => {
        delete files[target]
        saveDemoFiles(files)
        return true
      },
      exists: async (target) => target in files,
      stat: async () => ({ size: 0, mtime: Date.now(), isDir: false }),
      showInFolder: async () => true,
      openPath: async () => true,
      saveImage: async (_doc, dataUrl) => dataUrl,
      readBase64: async () => '',
      search: async (_root, query) => {
        const lower = query.toLowerCase()
        return Object.entries(files)
          .filter(([, content]) => content.toLowerCase().includes(lower))
          .map(([file, content]) => {
            const lines = content.split(/\r?\n/)
            const hits = lines
              .map((text, index) => ({ text, line: index + 1 }))
              .filter((item) => item.text.toLowerCase().includes(lower))
              .slice(0, 5)
            return { path: file, name: file.split('/').pop() || file, hits }
          })
      },
      watch: async () => false,
      onChanged: () => () => {},
    },
    export: {
      pdf: async (html) => {
        const win = window.open('', '_blank')
        win?.document.write(html)
        win?.document.close()
        win?.print()
        return ''
      },
      pdfWindow: async () => {
        window.print()
        return ''
      },
      writeText: async (filePath, content) => {
        const blob = new Blob([content], { type: 'text/html;charset=utf-8' })
        const a = document.createElement('a')
        a.href = URL.createObjectURL(blob)
        a.download = filePath.split(/[\\/]/).pop() || 'M导出.html'
        a.click()
        return a.download
      },
      writeBase64: async (filePath, base64) => {
        const binary = atob(base64)
        const bytes = new Uint8Array(binary.length)
        for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i)
        const blob = new Blob([bytes], { type: 'application/octet-stream' })
        const a = document.createElement('a')
        a.href = URL.createObjectURL(blob)
        a.download = filePath.split(/[\\/]/).pop() || 'M导出.docx'
        a.click()
        return a.download
      },
    },
    capture: {
      warm: async () => false,
      start: async () => false,
      peek: async () => false,
      unpeek: async () => false,
      refresh: async () => null,
      session: async () => null,
      frame: async () => null,
      cursorPos: async () => null,
      ready: async () => false,
      close: async () => false,
      save: async () => '',
      saveAs: async () => '',
      saveTo: async () => '',
      defaultSaveDir: async () => '',
      copy: async () => false,
      copyText: async () => false,
      pin: async () => null,
      ocr: async () => '',
      ocrDetail: async () => ({ text: '', lines: [] }),
      prepareCopy: async (dataUrl) => ({ dataUrl, paste: false, sound: false }),
      paste: async () => false,
      element: async () => [],
      regions: async () => [],
      rememberRegion: async () => [],
      scrollLive: async () => false,
      recordStart: async () => false,
      recordInfo: async () => null,
      recordPass: () => {},
      recordAudio: async () => false,
      recordSave: async () => '',
      recordClose: async () => false,
      recordDemoStart: async () => false,
      recordDemoStop: async () => false,
      onRecordDemo: () => () => {},
      setContext: async () => false,
      insertText: async () => false,
      scrollStart: async () => false,
      scrollReady: async () => false,
      scrollPause: async () => false,
      scrollResume: async () => false,
      scrollCancel: async () => false,
      scrollDone: async () => '',
      scrollMove: async () => null,
      scrollAuto: async () => false,
      scrollStep: async () => false,
      scrollAxis: async () => false,
      scrollWheel: async () => false,
      scrollTrim: async () => false,
      scrollShift: async () => false,
      scrollPeekImage: async () => null,
      onScrollAction: () => () => {},
      onScrollHotkey: () => () => {},
      scrollRefocus: async () => false,
      scrollWindow: async () => false,
      scrollMaskOpen: async () => false,
      scrollPreviewOpen: async () => false,
      onScrollFinish: () => () => {},
      onScrollCancel: () => () => {},
      onBegin: () => () => {},
      onClear: () => () => {},
      editImage: async () => false,
      takeEdit: async () => null,
      setScrollInteractive: () => {},
      setScrollKeys: async () => false,
      onScrollFrame: () => () => {},
      onScrollMeta: () => () => {},
      onScrollFlags: () => () => {},
      onScrollCrop: () => () => {},
      onScrollCmd: () => () => {},
      history: async () => [],
      historyGet: async () => '',
      historyAdd: async () => false,
      historySnapshot: async () => null,
      historyCopy: async () => '',
      historyPin: async () => null,
      historySave: async () => '',
      historyRemove: async () => false,
      pinGet: async () => null,
      pinCurrent: async () => null,
      pinSelfId: async () => '',
      pinMenu: async () => false,
      pinClose: async () => false,
      pinSetImage: async () => false,
      pinMove: async () => false,
      pinZoom: async () => false,
      pinResize: async () => false,
      pinSetTop: async () => false,
      pinReady: async () => false,
      pinSetThrough: async () => false,
      onPinAction: () => () => {},
      onPinInit: () => () => {},
      onToast: () => () => {},
      onInsertImage: () => () => {},
      onInsertText: () => () => {},
    },
  }
}

export const bridge: MBridge = window.m ?? createMockBridge()
export const isDesktop = Boolean(window.m?.isElectron)
