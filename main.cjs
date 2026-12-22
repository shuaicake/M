'use strict'

const { app, BrowserWindow, ipcMain, dialog, shell, Menu, nativeTheme, clipboard, Tray, nativeImage, protocol } = require('electron')
const path = require('node:path')
const fs = require('node:fs')
const fsp = require('node:fs/promises')
const os = require('node:os')
const { Readable } = require('node:stream')
const { execFile } = require('node:child_process')

/**
 * 视频查看器的流式协议。必须在 app ready 之前注册为特权协议：
 * standard —— 有正常 origin，后续 Range 请求才不会被当成跨源；
 * stream —— <video> 按流式响应读取，而不是整段缓冲；
 * secure / supportFetchAPI —— 方便渲染层 fetch 与调试。
 * CSP（index.html 的 media-src）里要放行 m-media:。
 */
const MEDIA_SCHEME = 'm-media'
protocol.registerSchemesAsPrivileged([
  {
    scheme: MEDIA_SCHEME,
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      stream: true,
      // 渲染层需要用 canvas 给视频抽封面帧（getImageData / toDataURL），
      // 不标 corsEnabled 会被判成跨源污染（SecurityError）。
      corsEnabled: true,
    },
  },
])
/** 截图模块很大，延到首次使用再载入主进程，缩短冷启动 */
let captureModule
function capture() {
  captureModule ??= require('./capture.cjs')
  return captureModule
}
/** 截图模块初始化前收到的「当前文档路径」，初始化后补投一次 */
let pendingCaptureDocPath = null

const isDev = process.env.WEFT_DEV === '1'
const DEV_URL = 'http://localhost:5173'

/** @type {BrowserWindow | null} */
let mainWindow = null
let lastFocused = null
/** 额外窗口（新窗口打开的项目）；主窗口仍然是 mainWindow */
const extraWindows = new Set()
/** 每个窗口自己的目录监听（fs:watch），按 webContents.id 存 */
const watchers = new Map()
/**
 * 渲染层是否握着「原生选区表达不了」的精确选区（拖选跨进代码块时，端点在
 * contenteditable=false 的 node view 上，selectionText 是空的）。右键菜单据此决定是否给出「复制」。
 */
const copyStateByWindows = new Map()

function activeWindow() {
  const focused = BrowserWindow.getFocusedWindow()
  if (focused && !focused.isDestroyed()) return focused
  if (lastFocused && !lastFocused.isDestroyed()) return lastFocused
  if (mainWindow && !mainWindow.isDestroyed()) return mainWindow
  return null
}
/** @type {Tray | null} */
let tray = null
let quitting = false
/** @type {import('node:fs').FSWatcher | null} */
let watchTimer = null
let launchFile = null

const SILENT_START_FLAG = '--silent-start'

function isSilentStartLaunch() {
  return process.argv.includes(SILENT_START_FLAG)
}

async function consumeInstallBootstrap() {
  try {
    const dir = app.getPath('userData')
    const file = path.join(dir, 'install-bootstrap.ini')
    if (!fs.existsSync(file)) return null
    const text = await fsp.readFile(file, 'utf8')
    await fsp.unlink(file).catch(() => {})
    const map = {}
    for (const line of text.split(/\r?\n/)) {
      const trimmed = line.trim()
      if (!trimmed || trimmed.startsWith('#') || !trimmed.includes('=')) continue
      const idx = trimmed.indexOf('=')
      map[trimmed.slice(0, idx).trim()] = trimmed.slice(idx + 1).trim()
    }
    const patch = {}
    if (map.launchAtLogin === '1' || map.launchAtLogin === '0') {
      patch.launchAtLogin = map.launchAtLogin === '1'
    }
    if (map.silentStart === '1' || map.silentStart === '0') {
      patch.silentStart = map.silentStart === '1'
    }
    return Object.keys(patch).length ? patch : null
  } catch (error) {
    console.warn('[m] install-bootstrap', error)
    return null
  }
}

async function applyLaunchSettings(settings) {
  if (process.platform !== 'win32' && process.platform !== 'darwin') return settings
  const enabled = !!settings.launchAtLogin
  const silent = enabled && !!settings.silentStart
  try {
    app.setLoginItemSettings({
      openAtLogin: enabled,
      openAsHidden: silent,
      path: process.execPath,
      args: silent ? [SILENT_START_FLAG] : [],
    })
  } catch (error) {
    console.warn('[m] setLoginItemSettings failed', error)
  }
  return settings
}

const MD_EXT = new Set(['.md', '.markdown', '.mdown', '.mkd', '.txt', '.mdx'])

/** 与 src/lib/file-kinds.ts 保持一致：代码 / 纯文本文件也允许出现在树和搜索结果里 */
const CODE_EXT = new Set([
  '.sql', '.sh', '.bash', '.zsh', '.ps1', '.bat', '.cmd',
  '.java', '.kt', '.kts', '.groovy', '.gradle', '.properties',
  '.xml', '.yml', '.yaml', '.json', '.toml', '.ini', '.conf',
  '.py', '.js', '.jsx', '.mjs', '.cjs', '.ts', '.tsx', '.vue', '.html', '.htm',
  '.css', '.scss', '.less',
  '.go', '.rs', '.c', '.h', '.cc', '.cpp', '.hpp', '.hh', '.cs', '.php', '.rb', '.lua',
  '.log', '.csv', '.env',
])

const OPENABLE_EXT = new Set([...MD_EXT, ...CODE_EXT])

/** 图片文件：在 M 里以只读图片查看器打开（不是 CodeMirror 源码） */
const IMAGE_EXT = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.svg', '.ico', '.avif'])

/** 视频文件：只读视频查看器打开。与 src/lib/file-kinds.ts 的 VIDEO_EXT 保持一致 */
const VIDEO_EXT = new Set(['.mp4', '.m4v', '.webm', '.mov', '.ogv'])

/** 扩展名 → video MIME（m-media 协议响应头用） */
const VIDEO_MIME = {
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.ogv': 'video/ogg',
}

const VIEWABLE_EXT = new Set([...OPENABLE_EXT, ...IMAGE_EXT, ...VIDEO_EXT])

function isOpenableFile(fileName) {
  if (VIEWABLE_EXT.has(path.extname(fileName).toLowerCase())) {
    return true
  }
  return /^dockerfile(\.[\w-]+)?$/i.test(fileName)
}

/** 校验渲染层传来的图片绝对路径，返回规范路径 */
function guardImagePath(target) {
  if (typeof target !== 'string' || target.length === 0) throw new Error('Invalid path')
  const resolved = path.resolve(target)
  if (!IMAGE_EXT.has(path.extname(resolved).toLowerCase())) throw new Error('不是支持的图片文件')
  return resolved
}

/** 校验视频绝对路径：只允许白名单里的视频扩展名 */
function guardVideoPath(target) {
  if (typeof target !== 'string' || target.length === 0) throw new Error('Invalid path')
  const resolved = path.resolve(target)
  if (!VIDEO_EXT.has(path.extname(resolved).toLowerCase())) throw new Error('不是支持的视频文件')
  return resolved
}

/**
 * 解析 Range 头（只支持单段 bytes，多段退化为整文件）。
 * 返回 null 表示没带 Range / 不认识的写法；'unsatisfiable' 表示 416；否则 { start, end } 闭区间。
 */
function parseByteRange(header, size) {
  if (!header) return null
  const match = /^\s*bytes\s*=\s*(\d*)\s*-\s*(\d*)\s*$/i.exec(String(header))
  if (!match) return null
  const [, a, b] = match
  if (a === '' && b === '') return null
  if (size === 0) return 'unsatisfiable'
  let start
  let end
  if (a === '') {
    const suffix = Number(b)
    if (!Number.isFinite(suffix) || suffix <= 0) return 'unsatisfiable'
    start = Math.max(0, size - suffix)
    end = size - 1
  } else {
    start = Number(a)
    end = b === '' ? size - 1 : Math.min(Number(b), size - 1)
    if (!Number.isFinite(start) || start >= size || end < start) return 'unsatisfiable'
  }
  return { start, end }
}

/**
 * m-media://<absolute-path> 的请求处理。
 * Chromium 的媒体栈靠 Range/206 判断视频是否可随机访问：file:// 或 net.fetch(file://) 会返回
 * 不带 Content-Length / Accept-Ranges 的 200，video.seekable 恒为 [0, 0]，拖进度条弹回起点。
 * 所以这里手写 200 / 206 / 416，用 fs.createReadStream 按区间流式返回。
 * 渲染层请求形如 m-media://file/D%3A/a/b.mp4（见 src/lib/video-media.ts）。
 */
async function handleMediaRequest(request) {
  let file
  try {
    // CORS 预检：渲染层带 crossOrigin 的抽帧 / fetch 会先发 OPTIONS
    if (String(request.method || '').toUpperCase() === 'OPTIONS') {
      return new Response(null, {
        status: 204,
        headers: {
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
          'Access-Control-Allow-Headers': 'Range',
          'Access-Control-Max-Age': '600',
        },
      })
    }
    const url = new URL(request.url)
    const raw = decodeURIComponent(url.pathname.slice(1))
    // 渲染层统一发 m-media://file/<编码后的绝对路径>：host 固定为 file，路径全在 pathname 里，
    // 避免 Windows 盘符被标准 scheme 拆成 host（m-media://D:/a.mp4 → host 'd'）后丢盘符。
    if (url.host !== 'file') throw new Error('Forbidden')
    file = raw
    file = guardVideoPath(file)
  } catch (error) {
    return new Response(String(error?.message || 'Forbidden'), { status: 403 })
  }
  let stat
  try {
    stat = await fsp.stat(file)
  } catch {
    return new Response('Not found', { status: 404 })
  }
  if (!stat.isFile()) return new Response('Not found', { status: 404 })
  const size = stat.size
  const baseHeaders = {
    'Content-Type': VIDEO_MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'no-store',
    // 允许渲染层抽帧读像素（配合 privileges.corsEnabled）
    'Access-Control-Allow-Origin': '*',
  }
  const isHead = String(request.method || 'GET').toUpperCase() === 'HEAD'
  const range = parseByteRange(request.headers.get('range'), size)
  if (range === 'unsatisfiable') {
    return new Response(null, { status: 416, headers: { ...baseHeaders, 'Content-Range': `bytes */${size}` } })
  }
  if (!range) {
    const headers = { ...baseHeaders, 'Content-Length': String(size) }
    if (isHead || size === 0) return new Response(null, { status: 200, headers })
    return new Response(Readable.toWeb(fs.createReadStream(file)), { status: 200, headers })
  }
  const { start, end } = range
  const headers = {
    ...baseHeaders,
    'Content-Length': String(end - start + 1),
    'Content-Range': `bytes ${start}-${end}/${size}`,
  }
  if (isHead) return new Response(null, { status: 206, headers })
  return new Response(Readable.toWeb(fs.createReadStream(file, { start, end })), { status: 206, headers })
}

/**
 * 从 argv 里挑出要打开的文件。
 *
 * 这里不能只认 Markdown：资源管理器双击 / 「打开方式」走的都是这条路
 * （首次启动取 launchFile，已在运行则经 second-instance 转发），
 * 白名单只放 md/txt 的时候，双击 .sql 会静默无效 —— 窗口弹出来但什么都不打开。
 */
function fileFromArgs(argv) {
  for (const arg of argv.slice(1)) {
    if (!arg || arg.startsWith('-') || arg === '.') continue
    if (!isOpenableFile(path.basename(arg))) continue
    const full = path.resolve(arg)
    try {
      if (!fs.statSync(full).isFile()) continue
    } catch {
      continue
    }
    return full
  }
  return null
}

launchFile = fileFromArgs(process.argv)

/** 正文右键由页面自己画菜单，系统菜单让开这一下。 */
let skipEditorMenu = false
ipcMain.on('editor:context-flag', (event) => {
  skipEditorMenu = true
  event.returnValue = 1
  setTimeout(() => {
    skipEditorMenu = false
  }, 500)
})

const IGNORED_DIRS = new Set([
  'node_modules', '.git', '.svn', '.hg', '.idea', '.vscode',
  'dist', 'out', 'build', '.next', '.cache', '__pycache__',
  '.obsidian', '.trash', '.DS_Store',
])

const settingsPath = () => path.join(app.getPath('userData'), 'settings.json')

const defaultSettings = {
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

async function readSettings() {
  try {
    const raw = await fsp.readFile(settingsPath(), 'utf8')
    return { ...defaultSettings, ...JSON.parse(raw) }
  } catch {
    return { ...defaultSettings }
  }
}

/**
 * 串行化设置写入：打开文件时 openFile（记最近文件）和 loadFolder（记最近文件夹）
 * 会几乎同时发起 settings:set，并发读旧文件再各自 rename 会互相覆盖或撞同一个 .tmp。
 */
let settingsWriteQueue = Promise.resolve()
function patchSettings(patch) {
  const run = async () => {
    const current = await readSettings()
    const next = { ...current, ...patch }
    try {
      await fsp.mkdir(path.dirname(settingsPath()), { recursive: true })
      const tmp = `${settingsPath()}.tmp`
      await fsp.writeFile(tmp, JSON.stringify(next, null, 2), 'utf8')
      await fsp.rename(tmp, settingsPath())
    } catch (err) {
      console.error('[weft] failed to persist settings', err)
    }
    return next
  }
  const task = settingsWriteQueue.then(run, run)
  settingsWriteQueue = task.catch(() => {})
  return task
}

/** 把 dataURL 图片写入文档图片目录，返回可直接写进 Markdown 的地址 */
async function persistImage(docPath, dataUrl, suggestedName) {
  const buffer = Buffer.from(String(dataUrl).replace(/^data:[^;]+;base64,/, ''), 'base64')
  const settings = await readSettings()
  const docDir = docPath ? path.dirname(guardPath(docPath)) : app.getPath('pictures')
  const mode = settings.imageDirMode || 'assets'
  let targetDir = docDir
  if (mode === 'assets') targetDir = path.join(docDir, 'assets')
  if (mode === 'custom' && settings.customImageDir) targetDir = settings.customImageDir
  await fsp.mkdir(targetDir, { recursive: true })
  const ext = (String(dataUrl).match(/^data:image\/([a-z0-9+]+)/i)?.[1] || 'png').replace('jpeg', 'jpg')
  const safe = (suggestedName || 'image').replace(/[^\w\u4e00-\u9fa5.-]+/g, '-').slice(0, 40)
  const fileName = `${Date.now()}-${safe}.${ext}`
  const target = path.join(targetDir, fileName)
  await fsp.writeFile(target, buffer)
  if (settings.imagePathMode === 'absolute') return target.split(path.sep).join('/')
  return path.relative(docDir, target).split(path.sep).join('/')
}

async function readTree(dir, depth = 0, maxDepth = 2) {
  const name = path.basename(dir)
  const node = { name, path: dir, type: 'dir', children: [] }
  if (depth >= maxDepth) {
    node.shallow = true
    return node
  }
  let entries
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true })
  } catch {
    return node
  }
  const filtered = entries.filter((entry) => {
    if (entry.name.startsWith('.') && entry.name !== '.weft') return false
    if (entry.isDirectory() && IGNORED_DIRS.has(entry.name)) return false
    return true
  })
  filtered.sort((a, b) => {
    if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1
    return a.name.localeCompare(b.name, 'zh-CN', { numeric: true })
  })

  node.children = (
    await Promise.all(
      filtered.map(async (entry) => {
        const full = path.join(dir, entry.name)
        if (entry.isDirectory()) {
          if (depth + 1 >= maxDepth) {
            return { name: entry.name, path: full, type: 'dir', children: [], shallow: true }
          }
          return readTree(full, depth + 1, maxDepth)
        }
        if (!entry.isFile()) return null
        const ext = path.extname(entry.name).toLowerCase()
        return {
          name: entry.name,
          path: full,
          type: 'file',
          ext,
          openable: VIEWABLE_EXT.has(ext) || isOpenableFile(entry.name),
          mtime: 0,
        }
      })
    )
  ).filter(Boolean)
  return node
}

async function walkFiles(root, limit = 4000) {
  const out = []
  const stack = [root]
  while (stack.length && out.length < limit) {
    const dir = stack.pop()
    let entries
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue
      if (entry.isDirectory()) {
        if (!IGNORED_DIRS.has(entry.name)) stack.push(path.join(dir, entry.name))
      } else if (entry.isFile()) {
        const ext = path.extname(entry.name).toLowerCase()
        // 图片 / 视频是二进制，搜索按 UTF-8 读只会白耗 IO（大视频还会拖慢整次搜索）
        if (IMAGE_EXT.has(ext) || VIDEO_EXT.has(ext)) continue
        if (VIEWABLE_EXT.has(ext) || isOpenableFile(entry.name)) out.push(path.join(dir, entry.name))
      }
    }
  }
  return out
}

function debounceBroadcast(channel, payload, wait = 180) {
  clearTimeout(watchTimer)
  watchTimer = setTimeout(() => {
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) win.webContents.send(channel, payload)
    }
  }, wait)
}

function showMain() {
  const win = activeWindow()
  if (!win) {
    void createWindow()
    return
  }
  if (win.isMinimized()) win.restore()
  win.show()
  win.focus()
}

function createTray() {
  if (tray) return
  const ico = path.join(__dirname, 'build', 'icon.ico')
  const png = path.join(__dirname, 'build', 'icon.png')
  const file = fs.existsSync(ico) ? ico : png
  let image = nativeImage.createFromPath(file)
  if (!image.isEmpty()) image = image.resize({ width: 16, height: 16 })
  tray = new Tray(image)
  tray.setToolTip('M')
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: '打开 M', click: () => showMain() },
      { label: '新建窗口', click: () => void createWindow({ secondary: true }) },
      { label: '截图', click: () => void capture().startCapture() },
      { type: 'separator' },
      {
        label: '退出',
        click: () => {
          quitting = true
          app.quit()
        },
      },
    ])
  )
  tray.on('click', () => showMain())
}

async function createWindow(options = {}) {
  const secondary = Boolean(options.secondary)
  const startHidden = !secondary && isSilentStartLaunch()
  const settingsPromise = readSettings()
  const win = new BrowserWindow({
    width: secondary ? 1180 : 1320,
    height: secondary ? 780 : 860,
    minWidth: 880,
    minHeight: 560,
    frame: false,
    // 立刻按背景色显示：窗口等 ready-to-show 才出现的话，渲染端装载这段时间里桌面没有任何反馈
    show: !startHidden,
    backgroundColor: '#0F0F0E',
    title: 'M',
    icon: path.join(__dirname, 'build', 'icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      spellcheck: false,
    },
  })
  if (secondary) extraWindows.add(win)
  else mainWindow = win
  lastFocused = win
  // 窗口销毁后 win.webContents 不能再访问（会抛 Object has been destroyed），
  // 关闭监听器要用的 webContents id 在创建时先记下来。
  const webContentsId = win.webContents.id

  win.once('ready-to-show', () => {
    if (isDev) win.webContents.openDevTools({ mode: 'detach' })
  })

  win.on('focus', () => {
    lastFocused = win
  })

  win.on('close', (event) => {
    if (quitting) return
    // 只有主窗口缩到托盘；新开出来的窗口直接关闭
    if (secondary) return
    event.preventDefault()
    win.hide()
  })

  const loading = isDev
    ? win.loadURL(DEV_URL)
    : win.loadFile(path.join(__dirname, 'dist', 'index.html'))

  if (!secondary) {
    const settings = await settingsPromise
    const bounds = settings.windowBounds || {}
    if (!win.isDestroyed() && Number.isInteger(bounds.width) && Number.isInteger(bounds.height)) {
      const next = {
        width: Math.max(980, bounds.width),
        height: Math.max(640, bounds.height),
      }
      if (Number.isInteger(bounds.x)) next.x = bounds.x
      if (Number.isInteger(bounds.y)) next.y = bounds.y
      win.setBounds(next)
    }
  } else {
    const b = win.getBounds()
    const offset = 36 * extraWindows.size
    win.setPosition(b.x + offset, b.y + offset)
  }
  await loading

  if (options.openFolder) {
    win.webContents.send('app:open-folder', options.openFolder)
  }

  if (!secondary) {
    const persistBounds = async () => {
      if (win.isDestroyed()) return
      if (win.isMaximized()) return
      await patchSettings({ windowBounds: win.getBounds() })
    }
    let boundsTimer = null
    win.on('resize', () => {
      clearTimeout(boundsTimer)
      boundsTimer = setTimeout(persistBounds, 500)
    })
    win.on('move', () => {
      clearTimeout(boundsTimer)
      boundsTimer = setTimeout(persistBounds, 500)
    })
  }

  const sendMaximized = () => {
    if (!win.isDestroyed()) win.webContents.send('window:maximized', win.isMaximized())
  }
  win.on('maximize', sendMaximized)
  win.on('unmaximize', sendMaximized)

  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/i.test(url)) shell.openExternal(url)
    return { action: 'deny' }
  })

  win.webContents.on('will-navigate', (event, url) => {
    if (isDev && url.startsWith(DEV_URL)) return
    event.preventDefault()
    if (/^https?:/i.test(url)) shell.openExternal(url)
  })

  const sendEditorAction = (action, payload) => {
    if (!win.isDestroyed()) win.webContents.send('editor:action', { action, payload })
  }

  win.webContents.on('context-menu', (_event, params) => {
    if (skipEditorMenu) {
      skipEditorMenu = false
      return
    }
    const hasCustomCopy = copyStateByWindows.get(webContentsId) === true
    const items = []
    if (params.linkURL) {
      items.push({ label: '在浏览器中打开链接', click: () => shell.openExternal(params.linkURL) })
      items.push({ label: '复制链接地址', click: () => clipboard.writeText(params.linkURL) })
      items.push({ type: 'separator' })
    }
    if (params.selectionText) {
      items.push({ label: '复制', role: 'copy' })
      items.push({
        label: '复制为纯文本',
        click: () => clipboard.writeText(params.selectionText),
      })
    } else if (hasCustomCopy) {
      // 跨进代码块时原生 selectionText 为空（端点在 contenteditable=false 的 node view），
      // role:'copy' 读不到，只能让渲染层用手上的精确区间取值
      items.push({ label: '复制', click: () => sendEditorAction('copy') })
    }
    if (params.isEditable) {
      if (params.selectionText) {
        items.push({ label: '剪切', role: 'cut', enabled: params.editFlags.canCut })
      }
      items.push({ label: '粘贴', role: 'paste', enabled: params.editFlags.canPaste })
      items.push({
        label: '粘贴为纯文本',
        enabled: params.editFlags.canPaste,
        click: () => sendEditorAction('paste-plain', clipboard.readText()),
      })
      items.push({ type: 'separator' })
      items.push({ label: '加粗', click: () => sendEditorAction('bold') })
      items.push({ label: '斜体', click: () => sendEditorAction('italic') })
      items.push({ label: '行内代码', click: () => sendEditorAction('code') })
      if (params.misspelledWord) {
        items.push({ type: 'separator' })
        items.push({
          label: '添加到词典',
          click: () => win.webContents.addWordToSpellCheckerDictionary(params.misspelledWord),
        })
      }
      items.push({ type: 'separator' })
      items.push({ label: '全选', role: 'selectAll' })
    }
    if (!items.length) return
    Menu.buildFromTemplate(items).popup({ window: win })
  })

  win.on('closed', () => {
    const watcher = watchers.get(webContentsId)
    if (watcher) {
      try {
        watcher.close()
      } catch {
        /* 忽略 */
      }
      watchers.delete(webContentsId)
    }
    extraWindows.delete(win)
    copyStateByWindows.delete(webContentsId)
    if (mainWindow === win) mainWindow = null
    if (lastFocused === win) lastFocused = null
  })
  return win
}

function guardPath(target) {
  if (typeof target !== 'string' || target.length === 0) throw new Error('Invalid path')
  return path.resolve(target)
}

function registerIpc() {
  // 截图模块要等窗口起来 1.2s 后才初始化，而界面一挂载就会上报当前文档路径。
  // 这条通道由主进程持有：模块没就绪先存着，就绪后转发，调用方不会撞上 No handler registered。
  ipcMain.handle('capture:context', (_e, payload = {}) => {
    pendingCaptureDocPath = payload?.docPath || null
    if (captureModule) captureModule.setContext(pendingCaptureDocPath)
    return true
  })

  ipcMain.handle('app:info', () => ({
    version: app.getVersion(),
    platform: process.platform,
    electron: process.versions.electron,
    userData: app.getPath('userData'),
  }))

  ipcMain.handle('app:takeOpenFile', () => {
    const file = launchFile
    launchFile = null
    return file
  })

  ipcMain.handle('settings:get', () => readSettings())
  ipcMain.handle('settings:set', async (_e, patch) => {
    const next = await patchSettings(patch || {})
    if (patch && patch.captureShortcut) capture().updateShortcut(patch.captureShortcut)
    if (
      patch &&
      (Object.prototype.hasOwnProperty.call(patch, 'launchAtLogin') ||
        Object.prototype.hasOwnProperty.call(patch, 'silentStart'))
    ) {
      await applyLaunchSettings(next)
    }
    return next
  })

  const windowOf = (event) => BrowserWindow.fromWebContents(event.sender) || activeWindow()
  ipcMain.handle('window:minimize', (event) => windowOf(event)?.minimize())
  ipcMain.handle('window:maximize', (event) => {
    const win = windowOf(event)
    if (!win) return false
    if (win.isMaximized()) win.unmaximize()
    else win.maximize()
    return win.isMaximized()
  })
  ipcMain.handle('window:close', (event) => windowOf(event)?.close())
  ipcMain.handle('window:isMaximized', (event) => windowOf(event)?.isMaximized() ?? false)
  ipcMain.handle('window:new', async () => {
    await createWindow({ secondary: true })
    return true
  })
  ipcMain.handle('app:open-folder-new-window', async (_event, folder) => {
    await createWindow({ secondary: true, openFolder: guardPath(folder) })
    return true
  })
  // 渲染层是否握着非原生选区（跨进代码块时的精确区间），右键菜单要用
  ipcMain.on('editor:copy-state', (event, has) => {
    copyStateByWindows.set(event.sender.id, !!has)
  })

  // 右键菜单里的剪切 / 复制 / 粘贴走系统的编辑命令，比渲染层的 execCommand 稳
  ipcMain.handle('editor:role', (event, role) => {
    const wc = windowOf(event)?.webContents
    if (!wc) return false
    const allowed = ['cut', 'copy', 'paste', 'selectAll', 'undo', 'redo']
    if (!allowed.includes(role)) return false
    wc[role]()
    return true
  })

  // 渲染层右键菜单读剪贴板：浏览器里 navigator.clipboard.readText 会被权限直接拒绝，
  // Electron 走主进程的 clipboard 模块最稳
  ipcMain.handle('clipboard:readText', () => clipboard.readText())
  ipcMain.handle('clipboard:writeText', (_e, text) => {
    clipboard.writeText(String(text ?? ''))
    return true
  })

  ipcMain.handle('dialog:openFolder', async (event) => {
    const settings = await readSettings()
    const result = await dialog.showOpenDialog(windowOf(event), {
      title: '打开文件夹',
      defaultPath: settings.lastFolder || app.getPath('documents'),
      properties: ['openDirectory', 'createDirectory'],
      buttonLabel: '打开',
    })
    if (result.canceled || !result.filePaths.length) return null
    const folder = result.filePaths[0]
    const recent = [folder, ...(settings.recentFolders || []).filter((p) => p !== folder)].slice(0, 12)
    await patchSettings({ lastFolder: folder, recentFolders: recent })
    return folder
  })

  ipcMain.handle('dialog:openFile', async (event) => {
    /**
     * Windows 原生对话框默认选中第一个过滤项。以前第一项是 Markdown，
     * 于是桌面上只躺着 .sql 时整个列表是空的 —— 用户以为「找不到文件」。
     * 第一项放「支持的文件」（Markdown + 代码/纯文本），覆盖 M 能打开的全部类型。
     */
    const result = await dialog.showOpenDialog(windowOf(event), {
      title: '打开文件',
      properties: ['openFile', 'multiSelections'],
      filters: [
        { name: '支持的文件', extensions: [...VIEWABLE_EXT].map((ext) => ext.slice(1)) },
        { name: 'Markdown', extensions: ['md', 'markdown', 'mdx', 'mdown', 'mkd', 'txt'] },
        { name: '图片', extensions: [...IMAGE_EXT].map((ext) => ext.slice(1)) },
        { name: '视频', extensions: [...VIDEO_EXT].map((ext) => ext.slice(1)) },
        { name: '所有文件', extensions: ['*'] },
      ],
    })
    if (result.canceled) return []
    return result.filePaths
  })

  ipcMain.handle('dialog:saveAs', async (event, options = {}) => {
    const result = await dialog.showSaveDialog(windowOf(event), {
      title: options.title || '保存',
      defaultPath: options.defaultPath,
      filters: options.filters || [{ name: '所有文件', extensions: ['*'] }],
      buttonLabel: '保存',
    })
    if (result.canceled || !result.filePath) return null
    return result.filePath
  })

  ipcMain.handle('fs:readTree', async (_e, root, maxDepth, remember) => {
    const dir = guardPath(root)
    const depthLimit =
      Number.isFinite(maxDepth) && maxDepth > 0 ? Math.min(64, Math.round(Number(maxDepth))) : 2
    const tree = await readTree(dir, 0, depthLimit)
    if (remember) {
      const settings = await readSettings()
      const recent = [dir, ...(settings.recentFolders || []).filter((p) => p !== dir)].slice(0, 12)
      await patchSettings({ lastFolder: dir, recentFolders: recent })
    }
    return tree
  })

  ipcMain.handle('fs:readFile', async (_e, file) => {
    const target = guardPath(file)
    // 图片不按 UTF-8 读成文本：交给渲染层用 file:// 直接展示，只回 stat
    if (IMAGE_EXT.has(path.extname(target).toLowerCase())) {
      const stat = await fsp.stat(target)
      if (!stat.isFile()) throw new Error('文件不存在')
      return { path: target, content: '', mtime: stat.mtimeMs, image: true }
    }
    // 视频同理：只回 stat，查看器走 m-media:// 流式读取，绝不把整段视频读进内存
    if (VIDEO_EXT.has(path.extname(target).toLowerCase())) {
      const stat = await fsp.stat(target)
      if (!stat.isFile()) throw new Error('文件不存在')
      return { path: target, content: '', mtime: stat.mtimeMs, video: true }
    }
    const [content, stat] = await Promise.all([
      fsp.readFile(target, 'utf8'),
      fsp.stat(target),
    ])
    return { path: target, content, mtime: stat.mtimeMs }
  })

  /** 图片查看器用：确认文件存在、是图片，并带回大小/修改时间 */
  ipcMain.handle('fs:imageInfo', async (_e, file) => {
    const target = guardImagePath(file)
    const stat = await fsp.stat(target)
    if (!stat.isFile()) throw new Error('文件不存在')
    return { path: target, size: stat.size, mtime: stat.mtimeMs }
  })

  /** 视频查看器用：确认文件存在、是视频，并带回大小/修改时间 */
  ipcMain.handle('fs:videoInfo', async (_e, file) => {
    const target = guardVideoPath(file)
    const stat = await fsp.stat(target)
    if (!stat.isFile()) throw new Error('文件不存在')
    return { path: target, size: stat.size, mtime: stat.mtimeMs }
  })

  /**
   * 嵌入视频的路径落盘策略：不复制文件，能相对就相对、不能相对就绝对。
   * - 目标文件位于「文档所在目录」（或其子目录）内 → 相对路径（如 assets/demo.mp4、../media/x.mp4）
   * - 跨盘符、目录外（桌面 / 下载 / 其他盘）→ 绝对路径（统一正斜杠）
   * 用 path.relative 的 .. 前缀判断是否跨出文档目录，跨盘符时 Windows 会直接返回绝对路径。
   */
  ipcMain.handle('file:isInside', async (_e, dir, target) => {
    const d = guardPath(dir)
    const t = guardPath(target)
    const rel = path.relative(d, t)
    return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
  })

  ipcMain.handle('file:pathForDoc', async (_e, docPath, absolute) => {
    const doc = guardPath(docPath)
    const file = guardPath(absolute)
    const docDir = path.dirname(doc)
    const rel = path.relative(docDir, file)
    const isInside = rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
    if (isInside) return rel.split(path.sep).join('/')
    return file.split(path.sep).join('/')
  })

  ipcMain.handle('fs:writeFile', async (_e, file, content) => {
    const target = guardPath(file)
    await fsp.mkdir(path.dirname(target), { recursive: true })
    await fsp.writeFile(target, content, 'utf8')
    const stat = await fsp.stat(target)
    return { path: target, mtime: stat.mtimeMs }
  })

  ipcMain.handle('fs:createFile', async (_e, file, content = '') => {
    const target = guardPath(file)
    await fsp.mkdir(path.dirname(target), { recursive: true })
    try {
      await fsp.writeFile(target, content, { encoding: 'utf8', flag: 'wx' })
    } catch (err) {
      if (err.code === 'EEXIST') throw new Error('同名文件已存在')
      throw err
    }
    return target
  })

  ipcMain.handle('fs:createFolder', async (_e, dir) => {
    const target = guardPath(dir)
    await fsp.mkdir(target, { recursive: true })
    return target
  })

  ipcMain.handle('fs:rename', async (_e, from, to) => {
    await fsp.rename(guardPath(from), guardPath(to))
    return guardPath(to)
  })

  ipcMain.handle('fs:remove', async (_e, target) => {
    await shell.trashItem(guardPath(target))
    return true
  })

  ipcMain.handle('fs:exists', async (_e, target) => {
    try {
      await fsp.access(guardPath(target))
      return true
    } catch {
      return false
    }
  })

  ipcMain.handle('fs:stat', async (_e, target) => {
    const stat = await fsp.stat(guardPath(target))
    return { size: stat.size, mtime: stat.mtimeMs, isDir: stat.isDirectory() }
  })

  ipcMain.handle('fs:showInFolder', async (_e, target) => {
    shell.showItemInFolder(guardPath(target))
    return true
  })

  ipcMain.handle('fs:openPath', async (_e, target) => {
    await shell.openPath(guardPath(target))
    return true
  })

  ipcMain.handle('fs:readBase64', async (_e, target) => {
    const buffer = await fsp.readFile(guardPath(target))
    return buffer.toString('base64')
  })

  ipcMain.handle('fs:saveImage', async (_e, docPath, dataUrl, suggestedName) =>
    persistImage(docPath, dataUrl, suggestedName)
  )

  ipcMain.handle('dialog:pickDir', async (event) => {
    const parent = BrowserWindow.fromWebContents(event.sender) || mainWindow
    if (!parent || parent.isDestroyed()) return null
    parent.focus()
    parent.show()
    let settings = {}
    try {
      settings = await readSettings()
    } catch {}
    const custom = settings.customImageDir
    const defaultPath =
      custom && typeof custom === 'string' && fs.existsSync(custom)
        ? custom
        : settings.lastFolder || app.getPath('pictures')
    const result = await dialog.showOpenDialog(parent, {
      title: '选择图片存放位置',
      defaultPath,
      properties: ['openDirectory', 'createDirectory'],
      buttonLabel: '选择',
    })
    return result.canceled || !result.filePaths.length ? null : result.filePaths[0]
  })

  ipcMain.handle('fs:search', async (_e, root, query) => {
    const keyword = String(query || '').trim()
    if (!root || !keyword) return []
    const files = await walkFiles(guardPath(root))
    const lower = keyword.toLowerCase()
    const results = []
    for (const file of files) {
      let content
      try {
        content = await fsp.readFile(file, 'utf8')
      } catch {
        continue
      }
      if (!content.toLowerCase().includes(lower)) continue
      const lines = content.split(/\r?\n/)
      const hits = []
      for (let i = 0; i < lines.length; i++) {
        const idx = lines[i].toLowerCase().indexOf(lower)
        if (idx >= 0) {
          hits.push({
            line: i + 1,
            text: lines[i].slice(Math.max(0, idx - 60), idx + 110),
          })
          if (hits.length >= 5) break
        }
      }
      results.push({ path: file, name: path.basename(file), hits })
      if (results.length >= 60) break
    }
    return results
  })

  ipcMain.handle('fs:watch', (event, root) => {
    const key = event.sender.id
    const existing = watchers.get(key)
    if (existing) {
      try {
        existing.close()
      } catch {
        /* 忽略 */
      }
      watchers.delete(key)
    }
    if (!root) return false
    try {
      const watcher = fs.watch(guardPath(root), { recursive: true }, (_event, filename) => {
        if (!filename) return
        const name = String(filename)
        if (name.includes('node_modules') || name.includes('.git')) return
        debounceBroadcast('fs:changed', { root, name })
      })
      watchers.set(key, watcher)
      return true
    } catch (err) {
      console.warn('[weft] watch failed', err)
      return false
    }
  })

  ipcMain.handle('export:pdf', async (_e, html, filePath) => {
    const target = guardPath(filePath)
    const win = new BrowserWindow({
      show: false,
      width: 920,
      height: 1200,
      // 需要在离屏窗口里执行脚本等待字体 / 图片就绪，所以必须允许 JS；
      // 导出页是本地生成的静态 HTML，禁用 Node 集成 + 沙箱 + 上下文隔离
      webPreferences: { sandbox: true, javascript: true, contextIsolation: true, nodeIntegration: false },
    })
    const tmp = path.join(os.tmpdir(), `weft-export-${Date.now()}.html`)
    try {
      await fsp.writeFile(tmp, html, 'utf8')
      await win.loadFile(tmp)
      await win.webContents.executeJavaScript(`
        new Promise((resolve) => {
          if (document.readyState === 'complete') resolve(true)
          else window.addEventListener('load', () => resolve(true), { once: true })
        })
      `)
      await win.webContents.executeJavaScript(`
        (async () => {
          if (document.fonts?.ready) await document.fonts.ready
          // 等所有内联图片解码完成，避免图片还没出来就截成空白
          const images = Array.from(document.images || [])
          await Promise.all(images.map((img) => (img.complete ? Promise.resolve() : new Promise((r) => {
            img.addEventListener('load', r, { once: true })
            img.addEventListener('error', r, { once: true })
            setTimeout(r, 3000)
          }))))
          return true
        })()
      `)
      // 纸张 / 页边距都写进了导出 HTML 的 @page，这里不再传 margins，避免两套来源互相抵消
      const pdf = await win.webContents.printToPDF({
        printBackground: true,
        preferCSSPageSize: true,
      })
      await fsp.writeFile(target, pdf)
      return target
    } finally {
      win.destroy()
      fsp.unlink(tmp).catch(() => {})
    }
  })

  ipcMain.handle('export:pdfWindow', async (_e, filePath) => {
    const target = guardPath(filePath)
    if (!mainWindow) throw new Error('窗口已关闭')
    const pdf = await mainWindow.webContents.printToPDF({
      printBackground: true,
      pageSize: 'A4',
      margins: { marginType: 'custom', top: 0.62, bottom: 0.62, left: 0.7, right: 0.7 },
    })
    await fsp.writeFile(target, pdf)
    return target
  })

  ipcMain.handle('export:writeText', async (_e, filePath, content) => {
    const target = guardPath(filePath)
    await fsp.writeFile(target, content, 'utf8')
    return target
  })

  ipcMain.handle('export:writeBase64', async (_e, filePath, base64) => {
    const target = guardPath(filePath)
    await fsp.writeFile(target, Buffer.from(String(base64), 'base64'))
    return target
  })

  ipcMain.handle('shell:openExternal', async (_e, url) => {
    if (!/^https?:/i.test(String(url))) return false
    await shell.openExternal(url)
    return true
  })

  ipcMain.handle('app:defaultApps', async () => {
    if (process.platform === 'win32') {
      await shell.openExternal('ms-settings:defaultapps')
      return true
    }
    return false
  })

  ipcMain.handle('native:theme', () => nativeTheme.shouldUseDarkColors)
}

/** 从旧版本（页间、织言 Weft）的用户目录迁移配置，避免改名后设置丢失 */
function migrateLegacyProfile() {
  try {
    const current = app.getPath('userData')
    const target = path.join(current, 'settings.json')
    if (fs.existsSync(target)) return
    const candidates = ['页间', '织言 Weft']
      .map((name) => path.join(path.dirname(current), name))
      .filter((dir) => path.resolve(dir) !== path.resolve(current))
      .map((dir) => path.join(dir, 'settings.json'))
      .filter((file) => fs.existsSync(file))
      .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)
    if (!candidates.length) return
    fs.mkdirSync(current, { recursive: true })
    fs.copyFileSync(candidates[0], target)
  } catch (error) {
    console.warn('[m] 迁移旧配置失败', error)
  }
}

/**
 * 关联里该写哪个 exe。
 *
 * portable 版运行时 `process.execPath` 是 `%TEMP%\<随机名>\m.exe` —— 那是**解压出来的临时副本**。
 * 一旦把它写进注册表，以后双击 .md 永远启动那一份：重新打包、换新版本都无效，
 * 因为 Windows 打开的是上次解压留下的旧 exe。（就踩过这个坑：代码全改了，看到的还是旧界面。）
 *
 * electron-builder 的 portable 启动器会注入 `PORTABLE_EXECUTABLE_FILE`，指向用户双击的那个 exe，
 * 路径稳定，才是该写进注册表的。安装版没有这个变量，`process.execPath` 本身就是稳定路径。
 */
function assocTargetExe() {
  const portable = process.env.PORTABLE_EXECUTABLE_FILE
  if (portable && fs.existsSync(portable)) return portable
  /**
   * 目录版（`release\win-unpacked\m.exe`）也写进关联。
   *
   * 它每次打包会被整体改名挪走再重建，但**最终路径不变**，所以关联长期有效；
   * 代价只是打包那 2~5 秒窗口内双击会失败，而打包时本来也不该用。
   * 指向它才能让「双击 .md」直接跑最新代码 —— 不用装包，也不用碰 portable
   * （portable 每次启动都要解压 239MB 到新的 %TEMP% 随机目录，那是双击慢的真因）。
   */
  return process.execPath
}

/** 在用户级注册 .md 关联，让「打开方式」里能找到 M（可重复执行） */
function registerFileAssociation() {
  if (process.platform !== 'win32' || !app.isPackaged) return
  const exe = assocTargetExe()
  if (!exe) return
  const exeName = path.basename(exe)
  /**
   * 写注册表失败必须闭嘴。
   *
   * `reg.exe` 可能被安全软件 / 组策略拦掉，此时 `execFile` 会 **同步抛 spawn EPERM**，
   * 而这里跑在定时器里、没有 try —— 整个主进程直接弹「A JavaScript error occurred
   * in the main process」。文件关联只是顺手做的好事，不该把应用搞崩。
   */
  const reg = (args) => {
    try {
      const child = execFile('reg.exe', args, { windowsHide: true }, () => {})
      child.on('error', () => {})
    } catch {
      /* 拦掉 / 不存在都不影响使用 */
    }
  }
  const progId = 'HKCU\\Software\\Classes\\M.Markdown'
  reg(['add', progId, '/ve', '/d', 'M Markdown Document', '/f'])
  reg(['add', `${progId}\\DefaultIcon`, '/ve', '/d', `"${exe}",0`, '/f'])
  reg(['add', `${progId}\\shell\\open\\command`, '/ve', '/d', `"${exe}" "%1"`, '/f'])

  // 「右键 → 打开方式」和 Win11 的应用列表都读这几处
  const appKey = `HKCU\\Software\\Classes\\Applications\\${exeName}`
  reg(['add', appKey, '/ve', '/d', 'M', '/f'])
  reg(['add', `${appKey}\\shell\\open\\command`, '/ve', '/d', `"${exe}" "%1"`, '/f'])

  for (const ext of ['.md', '.markdown']) {
    reg(['add', `HKCU\\Software\\Classes\\${ext}\\OpenWithProgids`, '/v', 'M.Markdown', '/t', 'REG_NONE', '/d', '', '/f'])
    reg(['add', `HKCU\\Software\\Classes\\${ext}\\OpenWithList`, '/v', exeName, '/d', '', '/f'])
    reg(['add', `${appKey}\\SupportedTypes`, '/v', ext, '/t', 'REG_NONE', '/d', '', '/f'])
  }
}

const gotLock = app.requestSingleInstanceLock()
if (!gotLock) {
  app.quit()
} else {
  app.on('second-instance', (_event, argv) => {
    const file = fileFromArgs(argv)
    const target = mainWindow && !mainWindow.isDestroyed() ? mainWindow : null
    // 已有主窗口就直接发给它；没有则留给新建窗口启动后通过 takeOpenFile 取走
    if (file && !target) launchFile = file
    // 先把窗口亮出来唤醒渲染进程（藏在托盘时渲染进程是被节流的），再发打开文件的 IPC，
    // 反过来会让窗口的显示被前面排队的打开流程拖慢。
    showMain()
    if (file && target) target.webContents.send('app:open-file', file)
  })

  app.whenReady().then(async () => {
    // 与 electron-builder 的 appId 对齐，让任务栏把目录版 / 安装版认成同一个应用
    // （否则从 win-unpacked 直接启动时 AUMID 退回 exe 路径，任务栏分组和标题/图标对不上）
    if (process.platform === 'win32') app.setAppUserModelId('com.miao.m')
    Menu.setApplicationMenu(null)
    protocol.handle(MEDIA_SCHEME, handleMediaRequest)
    registerIpc()
    // 先把窗口立起来，托盘 / 迁移 / 开机自启这些都不该挡在首屏前面
    const windowReady = createWindow()
    createTray()
    migrateLegacyProfile()
    void (async () => {
      const bootstrap = await consumeInstallBootstrap()
      if (bootstrap) await patchSettings(bootstrap)
      await applyLaunchSettings(await readSettings())
    })()
    await windowReady
    const captureInitOptions = {
      getMainWindow: () => activeWindow(),
      getSettings: readSettings,
      patchSettings,
      saveImage: persistImage,
      toast: (text, kind) => {
        const win = activeWindow()
        if (win) win.webContents.send('weft:toast', { text, kind: kind || 'info' })
      },
    }
    setTimeout(() => {
      const mod = capture()
      mod.init(captureInitOptions)
      // 把初始化期间攒下的上下文补投进去
      mod.setContext(pendingCaptureDocPath)
    }, 1200)
    setTimeout(() => registerFileAssociation(), 4000)

    app.on('browser-window-focus', (_event, win) => {
      lastFocused = win
    })

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) void createWindow()
      else showMain()
    })
  })

  app.on('before-quit', () => {
    quitting = true
  })

  app.on('window-all-closed', () => {
    for (const watcher of watchers.values()) {
      try {
        watcher.close()
      } catch {
        /* 忽略 */
      }
    }
    watchers.clear()
    if (process.platform !== 'darwin' && quitting) app.quit()
  })
}
