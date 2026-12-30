'use strict'

/**
 * 截图模块：冻结屏幕覆盖层 + 框选标注 + 贴图置顶 + 长截图拼接 + 离线 OCR
 * 由 main.cjs 通过 init() 注入依赖后启用。
 */

const {
  app, BrowserWindow, ipcMain, screen, desktopCapturer, nativeImage,
  clipboard, globalShortcut, Menu, dialog, session: electronSession,
} = require('electron')
const path = require('node:path')
const fsp = require('node:fs/promises')
const fs = require('node:fs')
const os = require('node:os')
const { execFile, spawn } = require('node:child_process')
const scrollEngine = require('./scroll.cjs')

const isDev = process.env.WEFT_DEV === '1'

/** 默认截图快捷键：避开飞书/微信/QQ 等常用截图组合键 */
const DEFAULT_CAPTURE_SHORTCUT = 'CommandOrControl+Alt+X'

/** 由 main.cjs 注入 */
const deps = {
  getMainWindow: () => null,
  getSettings: async () => ({}),
  patchSettings: async (patch) => patch,
  saveImage: async () => '', // (docPath, dataUrl, name) => markdown url
  toast: () => {},
}

const state = {
  overlay: null,
  session: null,
  pins: new Map(), // id -> { win, dataUrl, naturalW, naturalH, scaleFactor, zoom, opacity, through }
  pinSeq: 0,
  control: null,
  scroll: null,
  wheel: null,
  rightWatch: null,
  scrollKeys: [],
  contextDocPath: null,
  shortcut: null,
  throughShortcut: false,
  pendingEdit: null,
  history: [], // 最近截图：{ id, file, at, width, height, thumb }
  probe: null,
  probeQueue: [],
  recorder: null,
  recordPayload: null,
  captureSourceId: '',
  captureAudio: false,
  captureHooks: false,
}

const DEV_URL = 'http://localhost:5173'

function historyDir() {
  return path.join(app.getPath('userData'), 'captures')
}

function pad2(value) {
  return String(value).padStart(2, '0')
}

/** 当前保留张数，取自设置（默认 20，0 表示不保留） */
async function historyLimit() {
  try {
    const settings = await deps.getSettings()
    const value = Number(settings?.captureHistoryLimit)
    if (!Number.isFinite(value)) return 20
    return Math.max(0, Math.min(200, Math.round(value)))
  } catch {
    return 20
  }
}

function historyEntry(file, { withThumb = true } = {}) {
  try {
    const stat = fs.statSync(file)
    if (!withThumb) {
      return {
        id: path.basename(file, path.extname(file)),
        file,
        at: stat.mtimeMs,
        width: 0,
        height: 0,
        thumb: '',
      }
    }
    const image = nativeImage.createFromPath(file)
    const size = image.getSize()
    if (!size.width || !size.height) return null
    const thumb = image
      .resize({ width: Math.min(220, size.width), quality: 'good' })
      .toDataURL()
    return {
      id: path.basename(file, path.extname(file)),
      file,
      at: stat.mtimeMs,
      width: size.width,
      height: size.height,
      thumb,
    }
  } catch {
    return null
  }
}

/** 启动时把磁盘上的历史读回来，重启后也能找回之前的截图 */
async function hydrateHistory() {
  try {
    const dir = historyDir()
    const files = (await fsp.readdir(dir)).filter((name) => name.endsWith('.png'))
    const stats = await Promise.all(
      files.map(async (name) => {
        const file = path.join(dir, name)
        try {
          return { file, mtime: (await fsp.stat(file)).mtimeMs }
        } catch {
          return null
        }
      })
    )
    state.history = stats
      .filter(Boolean)
      .sort((a, b) => b.mtime - a.mtime)
      .map((item) => historyEntry(item.file, { withThumb: false }))
      .filter(Boolean)
  } catch {
    state.history = []
  }
}

async function trimHistory() {
  const limit = await historyLimit()
  if (limit <= 0) {
    for (const item of state.history) {
      void fsp.unlink(item.file).catch(() => {})
    }
    state.history = []
    return
  }
  while (state.history.length > limit) {
    const stale = state.history.pop()
    if (stale) void fsp.unlink(stale.file).catch(() => {})
  }
}

/** 每次真正落地的截图都进历史，供事后找回 */
async function recordHistory(dataUrl) {
  try {
    const limit = await historyLimit()
    if (limit <= 0) return
    const image = nativeImage.createFromDataURL(String(dataUrl || ''))
    const size = image.getSize()
    if (!size.width || !size.height) return
    const dir = historyDir()
    await fsp.mkdir(dir, { recursive: true })
    const now = new Date()
    const id = `M-${now.getFullYear()}${pad2(now.getMonth() + 1)}${pad2(now.getDate())}-${pad2(now.getHours())}${pad2(now.getMinutes())}${pad2(now.getSeconds())}-${Math.random().toString(36).slice(2, 6)}`
    const file = path.join(dir, `${id}.png`)
    const buffer = Buffer.from(String(dataUrl).replace(/^data:[^;]+;base64,/, ''), 'base64')
    await fsp.writeFile(file, buffer)
    const entry = historyEntry(file)
    if (!entry) return
    state.history = [entry, ...state.history]
    await trimHistory()
  } catch (error) {
    console.warn('[m] 记录截图历史失败', error)
  }
}

function historyItem(id) {
  return state.history.find((item) => item.id === id) || null
}

function pageRel(page) {
  return page === 'capture' || page === 'pin' || page === 'record' ? `pages/${page}` : page
}

function pageUrl(page) {
  return `${DEV_URL}/${pageRel(page)}.html`
}

function devOrFile(win, page) {
  const rel = pageRel(page)
  if (isDev) return win.loadURL(pageUrl(page))
  return win.loadFile(path.join(__dirname, 'dist', `${rel}.html`))
}

function unionOf(displays) {
  const left = Math.min(...displays.map((d) => d.bounds.x))
  const top = Math.min(...displays.map((d) => d.bounds.y))
  const right = Math.max(...displays.map((d) => d.bounds.x + d.bounds.width))
  const bottom = Math.max(...displays.map((d) => d.bounds.y + d.bounds.height))
  return { x: left, y: top, width: right - left, height: bottom - top }
}

/** 截取所有显示器，得到冻结画面 */
async function buildSession() {
  const displays = screen.getAllDisplays()
  const maxW = Math.max(...displays.map((d) => Math.round(d.bounds.width * d.scaleFactor)))
  const maxH = Math.max(...displays.map((d) => Math.round(d.bounds.height * d.scaleFactor)))
  let sources = []
  try {
    sources = await desktopCapturer.getSources({
      types: ['screen'],
      thumbnailSize: { width: maxW, height: maxH },
      fetchWindowIcons: false,
    })
  } catch (err) {
    console.error('[weft] desktopCapturer failed', err)
    return null
  }
  if (!sources.length) return null

  const byId = new Map()
  for (const source of sources) {
    if (source.display_id) byId.set(String(source.display_id), source)
  }
  const union = unionOf(displays)

  const list = displays.map((display, index) => {
    const source =
      byId.get(String(display.id)) ||
      (sources.length === displays.length ? sources[index] : sources[0])
    return {
      id: display.id,
      dip: {
        x: display.bounds.x - union.x,
        y: display.bounds.y - union.y,
        width: display.bounds.width,
        height: display.bounds.height,
      },
      screen: { x: display.bounds.x, y: display.bounds.y },
      scaleFactor: display.scaleFactor,
      image: source ? source.thumbnail.toDataURL() : '',
      imageSize: source ? source.thumbnail.getSize() : { width: 0, height: 0 },
      sourceId: source ? source.id : '',
    }
  })

  // 锁屏 / 远程会话下缩略图会是空图，此时不要弹出黑屏覆盖层
  const usable = list.some((item) => item.imageSize.width > 0 && item.imageSize.height > 0)
  if (!usable) {
    console.warn('[weft] desktopCapturer 返回空缩略图，可能桌面处于锁屏状态')
    return null
  }

  return { displays: list, union }
}

/** 按住刷新时把覆盖层让开，用户看到的是实时桌面，窗口仍接收鼠标。 */
function peekCapture() {
  const overlay = state.overlay
  if (!overlay || overlay.isDestroyed()) return false
  try {
    overlay.setOpacity(0)
  } catch {
    return false
  }
  return true
}

/** 长截图期间覆盖层不只要透明，还得鼠标穿透：否则滚轮/点击都落在覆盖层上，
 *  注入到前台窗口的滚轮也会被这层置顶接管，页面永远滚不动。 */
function setOverlayThrough(through) {
  const overlay = state.overlay
  if (!overlay || overlay.isDestroyed()) return false
  try {
    overlay.setIgnoreMouseEvents(!!through, { forward: true })
  } catch {
    return false
  }
  return true
}

function unpeekCapture() {
  const overlay = state.overlay
  if (!overlay || overlay.isDestroyed()) return false
  try {
    overlay.setIgnoreMouseEvents(false)
  } catch {}
  try {
    overlay.setOpacity(1)
  } catch {
    return false
  }
  if (!overlay.isVisible()) overlay.show()
  overlay.focus()
  return true
}

/** 覆盖层还在时重新冻住屏幕。先藏起来再抓，避免把截图界面自己拍进去。 */
async function refreshCapture() {
  const overlay = state.overlay
  if (!overlay || overlay.isDestroyed()) return null
  const restore = () => {
    if (overlay.isDestroyed()) return
    try {
      overlay.setOpacity(1)
    } catch {
      /* ignore */
    }
    if (!overlay.isVisible()) overlay.show()
    overlay.focus()
  }
  try {
    overlay.setOpacity(0)
    overlay.hide()
    await new Promise((resolve) => setTimeout(resolve, 90))
    const session = await buildSession()
    if (!session) return null
    state.session = session
    return session
  } finally {
    restore()
  }
}

async function startCapture() {
  // 截图已经打开时再按快捷键：留在当前这次，不要关掉重开
  if (state.overlay && !state.overlay.isDestroyed()) {
    if (scrollActive()) return true
    if (!state.overlay.isVisible()) state.overlay.show()
    state.overlay.focus()
    return true
  }
  const session = await buildSession()
  if (!session) {
    deps.toast('无法截取屏幕，请确认桌面已解锁后重试', 'error')
    return false
  }
  state.session = session

  const { union } = session
  const overlay = new BrowserWindow({
    x: union.x,
    y: union.y,
    width: union.width,
    height: union.height,
    frame: false,
    transparent: false,
    backgroundColor: '#000000',
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    hasShadow: false,
    show: false,
    enableLargerThanScreen: true,
    title: 'M 截图',
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      backgroundThrottling: false,
    },
  })
  state.overlay = overlay
  overlay.setAlwaysOnTop(true, 'screen-saver')
  overlay.setMenuBarVisibility(false)
  overlay.webContents.on('context-menu', (event) => event.preventDefault())
  overlay.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true })

  // 不在 ready-to-show 时显示：等渲染层把冻结画面画好再显示，避免先黑一下
  overlay.webContents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown' || input.key !== 'Escape' || input.isAutoRepeat) return
    const contents = overlay.webContents
    const timer = setTimeout(() => {
      if (state.overlay === overlay && !overlay.isDestroyed()) closeOverlay()
    }, 1200)
    contents
      .executeJavaScript('Boolean(document.querySelector(".cap-bg, .cap-frame, .cap-bar"))', true)
      .then((alive) => {
        clearTimeout(timer)
        if (!alive && state.overlay === overlay && !overlay.isDestroyed()) closeOverlay()
      })
      .catch(() => {
        clearTimeout(timer)
        if (state.overlay === overlay && !overlay.isDestroyed()) closeOverlay()
      })
  })
  overlay.on('closed', () => {
    if (state.overlay === overlay) state.overlay = null
    state.session = null
  })
  try {
    await devOrFile(overlay, 'capture')
  } catch (error) {
    // 页面没加载出来时清掉半成品窗口，避免 state.overlay 残留导致下次 start 直接复用空白窗口
    console.error('[capture] overlay page load failed:', error && error.message)
    if (!overlay.isDestroyed()) overlay.destroy()
    state.overlay = null
    state.session = null
    return false
  }
  // 兜底：渲染层若因异常没有回调 ready，也别把覆盖层一直藏着
  setTimeout(() => {
    // 已经进入长截图时覆盖层是故意藏起来的，不能再兜底显示回来
    if (scrollActive()) return
    if (state.overlay === overlay && !overlay.isDestroyed() && !overlay.isVisible()) {
      revealOverlay(overlay)
    }
  }, 4000)
  return true
}

function fadeWindow(win, from, to, done) {
  if (!win || win.isDestroyed()) return
  const steps = 8
  let i = 0
  try {
    win.setOpacity(from)
  } catch {
    done?.()
    return
  }
  const timer = setInterval(() => {
    i += 1
    if (win.isDestroyed()) {
      clearInterval(timer)
      return
    }
    const t = Math.min(1, i / steps)
    try {
      win.setOpacity(from + (to - from) * t)
    } catch {
      clearInterval(timer)
      done?.()
      return
    }
    if (t >= 1) {
      clearInterval(timer)
      done?.()
    }
  }, 16)
}

function revealOverlay(overlay) {
  if (!overlay || overlay.isDestroyed()) return
  // 直接显示：之前的 8 步淡入大约 130ms，用户会感觉截图界面「慢慢浮现」。
  try {
    overlay.setOpacity(1)
  } catch {}
  overlay.show()
  overlay.focus()
}

function closeOverlay() {
  const overlay = state.overlay
  state.overlay = null
  state.session = null
  if (!overlay || overlay.isDestroyed()) return
  // 直接销毁：淡出同样拖慢关闭手感
  try {
    overlay.destroy()
  } catch {}
}

function focusMain() {
  const main = deps.getMainWindow()
  if (main && !main.isDestroyed()) {
    if (main.isMinimized()) main.restore()
    main.show()
    main.focus()
  }
}

function dataUrlBuffer(dataUrl) {
  return Buffer.from(String(dataUrl || '').replace(/^data:[^;]+;base64,/, ''), 'base64')
}

/** 统一的「保存图片」出口：落盘，并插入当前文档（剪贴板由渲染层写） */
async function saveFromDataUrl(dataUrl, options = {}) {
  const docPath = options.docPath ?? state.contextDocPath
  const name = options.name || `截图-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '')}`
  // 演示文档没有真实路径：不落盘，直接把 data URL 插进正文
  let url = ''
  if (docPath) {
    try {
      url = await deps.saveImage(docPath, dataUrl, name)
    } catch (error) {
      console.warn('[m] 截图写入文档目录失败', error)
    }
  }
  if (options.insert !== false) {
    const main = deps.getMainWindow()
    if (main && !main.isDestroyed()) {
      const src = docPath && url ? url : String(dataUrl)
      main.webContents.send('weft:insert-image', { url: src, alt: name })
    }
  }
  return url
}

// ---------- 贴图 ----------

function pinDisplayInfo(bounds) {
  const display = screen.getDisplayNearestPoint({
    x: Math.round(bounds.x + bounds.width / 2),
    y: Math.round(bounds.y + bounds.height / 2),
  })
  return { display, scaleFactor: bounds.scaleFactor || display.scaleFactor }
}

function createPin(dataUrl, bounds = {}) {
  const image = nativeImage.createFromDataURL(dataUrl)
  const size = image.getSize()
  if (!size.width || !size.height) return null
  const scaleFactor = bounds.scaleFactor || 1
  const zoom = 1
  const width = bounds.width || Math.round(size.width / scaleFactor)
  const height = bounds.height || Math.round(size.height / scaleFactor)
  const display = screen.getDisplayNearestPoint({
    x: Math.round((bounds.x ?? 200) + width / 2),
    y: Math.round((bounds.y ?? 200) + height / 2),
  })
  const x = Number.isFinite(bounds.x)
    ? Math.round(bounds.x)
    : Math.round(display.workArea.x + (display.workArea.width - width) / 2)
  const y = Number.isFinite(bounds.y)
    ? Math.round(bounds.y)
    : Math.round(display.workArea.y + (display.workArea.height - height) / 2)

  const id = `pin-${++state.pinSeq}`
  const win = new BrowserWindow({
    x,
    y,
    width: Math.max(32, Math.round(width)),
    height: Math.max(32, Math.round(height)),
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    hasShadow: false,
    resizable: true,
    movable: true,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    show: false,
    title: 'M 贴图',
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
    },
  })
  state.pins.set(id, {
    id,
    win,
    dataUrl,
    naturalW: size.width,
    naturalH: size.height,
    scaleFactor,
    zoom,
    opacity: 1,
    through: false,
  })
  win.setAlwaysOnTop(true, 'screen-saver')
  win.setAspectRatio(width / height)
  win.on('closed', () => state.pins.delete(id))
  win.webContents.on('did-finish-load', () => {
    win.showInactive()
  })
  void devOrFile(win, 'pin').then(() => {
    if (!win.isDestroyed()) win.webContents.send('pin:init', { id })
  })
  return id
}

function applyPinZoom(entry, zoom) {
  const { win, naturalW, naturalH, scaleFactor } = entry
  if (!win || win.isDestroyed()) return
  entry.zoom = zoom
  const width = Math.max(24, Math.round((naturalW / scaleFactor) * zoom))
  const height = Math.max(24, Math.round((naturalH / scaleFactor) * zoom))
  const bounds = win.getBounds()
  win.setBounds({ x: bounds.x, y: bounds.y, width, height })
  win.setAspectRatio(width / height)
}

function pinMenu(entry) {
  const { win } = entry
  if (!win || win.isDestroyed()) return
  const opacityItems = [1, 0.8, 0.6, 0.4, 0.2].map((value) => ({
    label: `${Math.round(value * 100)}%`,
    type: 'radio',
    checked: Math.abs(entry.opacity - value) < 0.01,
    click: () => {
      entry.opacity = value
      win.setOpacity(value)
    },
  }))
  const template = [
    {
      label: '复制图片',
      click: () => clipboard.writeImage(nativeImage.createFromDataURL(entry.dataUrl)),
    },
    {
      label: '另存为…',
      click: async () => {
        const result = await dialog.showSaveDialog(win, {
          title: '保存贴图',
          defaultPath: path.join(app.getPath('pictures'), `M贴图-${Date.now()}.png`),
          filters: [{ name: 'PNG 图片', extensions: ['png'] }],
        })
        if (result.canceled || !result.filePath) return
        await fsp.writeFile(result.filePath, dataUrlBuffer(entry.dataUrl))
      },
    },
    {
      label: '识别文字',
      click: async () => {
        try {
          const text = await ocrDataUrl(entry.dataUrl)
          clipboard.writeText(text)
          deps.toast('已识别文字并复制到剪贴板')
        } catch (err) {
          deps.toast(err instanceof Error ? err.message : '识别失败', 'error')
        }
      },
    },
    { type: 'separator' },
    { label: '缩放', submenu: [0.5, 0.75, 1, 1.5, 2].map((zoom) => ({
      label: `${Math.round(zoom * 100)}%`,
      type: 'radio',
      checked: Math.abs(entry.zoom - zoom) < 0.01,
      click: () => applyPinZoom(entry, zoom),
    })) },
    { label: '透明度', submenu: opacityItems },
    {
      label: '旋转 90°',
      click: () => win.webContents.send('pin:action', { action: 'rotate' }),
    },
    { type: 'separator' },
    {
      label: entry.through ? '取消鼠标穿透' : '鼠标穿透',
      click: () => {
        entry.through = !entry.through
        win.setIgnoreMouseEvents(entry.through, { forward: true })
        if (entry.through) {
          deps.toast('贴图已穿透，按 Ctrl+Alt+P 可以恢复操作')
          ensureThroughShortcut()
        }
      },
    },
    { type: 'separator' },
    { label: '关闭贴图', click: () => win.close() },
  ]
  Menu.buildFromTemplate(template).popup({ window: win })
}

function ensureThroughShortcut() {
  if (state.throughShortcut) return
  try {
    state.throughShortcut = globalShortcut.register('CommandOrControl+Alt+P', () => {
      let restored = 0
      for (const entry of state.pins.values()) {
        if (!entry.through) continue
        entry.through = false
        if (!entry.win.isDestroyed()) entry.win.setIgnoreMouseEvents(false)
        restored += 1
      }
      if (restored) deps.toast('已恢复贴图的鼠标操作')
    })
  } catch {
    state.throughShortcut = false
  }
}

// ---------- 长截图 ----------

function regionInDisplay(bounds) {
  const display = screen.getDisplayNearestPoint({
    x: Math.round(bounds.x + bounds.width / 2),
    y: Math.round(bounds.y + bounds.height / 2),
  })
  const pxPerDip = display.scaleFactor
  const x = Math.round((bounds.x - display.bounds.x) * pxPerDip)
  const y = Math.round((bounds.y - display.bounds.y) * pxPerDip)
  const width = Math.min(
    Math.round(bounds.width * pxPerDip),
    Math.round(display.bounds.width * pxPerDip) - x
  )
  const height = Math.min(
    Math.round(bounds.height * pxPerDip),
    Math.round(display.bounds.height * pxPerDip) - y
  )
  return { display, x, y, width, height }
}

function quickImageHash(image) {
  const data = image.toBitmap()
  if (!data.length) return ''
  const samples = Math.min(8192, data.length)
  const step = Math.max(4, Math.floor(data.length / samples))
  let hash = 2166136261
  for (let i = 0; i < data.length; i += step) {
    hash ^= data[i]
    hash = Math.imul(hash, 16777619)
  }
  return `${image.getSize().width}x${image.getSize().height}:${hash >>> 0}`
}

// 从截图冻结画面里裁出选区：进长截图时不用先隐藏覆盖层再抓屏，点下去不会闪一下桌面
function frozenRegion(bounds) {
  const session = state.session
  if (!session || !session.displays) return null
  const { display, x, y, width, height } = regionInDisplay(bounds)
  const entry =
    session.displays.find(
      (item) => item.screen && item.screen.x === display.bounds.x && item.screen.y === display.bounds.y
    ) || session.displays[0]
  if (!entry || !entry.image) return null
  const image = nativeImage.createFromDataURL(entry.image)
  const size = image.getSize()
  if (!size.width || !size.height) return null
  const physicalW = Math.round(display.bounds.width * display.scaleFactor)
  const physicalH = Math.round(display.bounds.height * display.scaleFactor)
  const kx = size.width / physicalW
  const ky = size.height / physicalH
  const cropped = cropInside(image, Math.round(x * kx), Math.round(y * ky), Math.round(width * kx), Math.round(height * ky))
  if (!cropped || cropped.isEmpty()) return null
  const sizeOut = cropped.getSize()
  return { dataUrl: cropped.toDataURL(), width: sizeOut.width, height: sizeOut.height, hash: quickImageHash(cropped) }
}

async function grabRegion(bounds, previousHash = '') {
  const { display, x, y, width, height } = regionInDisplay(bounds)
  const physicalW = Math.round(display.bounds.width * display.scaleFactor)
  const physicalH = Math.round(display.bounds.height * display.scaleFactor)
  const sources = await desktopCapturer.getSources({
    types: ['screen'],
    thumbnailSize: { width: physicalW, height: physicalH },
    fetchWindowIcons: false,
  })
  const source =
    sources.find((item) => String(item.display_id) === String(display.id)) || sources[0]
  if (!source) return null
  const image = source.thumbnail
  const size = image.getSize()
  if (!size.width || !size.height) return null
  const kx = size.width / physicalW
  const ky = size.height / physicalH
  const cropped = cropInside(image, Math.round(x * kx), Math.round(y * ky), Math.round(width * kx), Math.round(height * ky))
  if (!cropped || cropped.isEmpty()) return null
  const hash = quickImageHash(cropped)
  if (previousHash && hash === previousHash) {
    return { dataUrl: '', width, height, hash, still: true }
  }
  const sizeOut = cropped.getSize()
  return { dataUrl: cropped.toDataURL(), width: sizeOut.width, height: sizeOut.height, hash }
}

/** 四周让开选框描边，避免把蓝色边框拍进拼接。 */
function cropInside(image, x, y, width, height) {
  const size = image.getSize()
  const pad = 8
  const cx = Math.max(0, Math.min(size.width - 1, x + pad))
  const cy = Math.max(0, Math.min(size.height - 1, y + pad))
  const cw = Math.max(1, Math.min(size.width - cx, width - pad * 2))
  const ch = Math.max(1, Math.min(size.height - cy, height - pad * 2))
  try {
    return image.crop({ x: cx, y: cy, width: cw, height: ch })
  } catch {
    return null
  }
}

function displayOfBounds(bounds) {
  const display = screen.getDisplayNearestPoint({
    x: Math.round(bounds.x + Math.max(1, bounds.width) / 2),
    y: Math.round(bounds.y + Math.max(1, bounds.height) / 2),
  })
  return {
    x: display.bounds.x,
    y: display.bounds.y,
    width: display.bounds.width,
    height: display.bounds.height,
    scale: display.scaleFactor || 1,
  }
}

function clampScrollBounds(bounds, display, lockX, lockY) {
  const width = Math.max(48, Math.min(Math.round(bounds.width), display.width))
  const height = Math.max(48, Math.min(Math.round(bounds.height), display.height))
  let x = lockX == null ? Math.round(bounds.x) : lockX
  let y = lockY == null ? Math.round(bounds.y) : lockY
  x = Math.max(display.x, Math.min(x, display.x + display.width - width))
  y = Math.max(display.y, Math.min(y, display.y + display.height - height))
  return { x, y, width, height }
}

function sendScroll(channel, payload) {
  const win = state.control
  if (!win || win.isDestroyed()) return
  win.webContents.send(channel, payload)
}

function sendScrollMeta() {
  const session = state.scroll
  if (!session) return
  sendScroll('capture:scroll:meta', {
    bounds: session.bounds,
    origin: {
      x: session.display.x,
      y: session.display.y,
      width: session.display.width,
      height: session.display.height,
    },
    scale: session.display.scale,
    axis: session.axis || 'y',
    sourceId: session.sourceId || '',
  })
}

function sendScrollFlags() {
  const session = state.scroll
  if (!session) return
  sendScroll('capture:scroll:flags', {
    paused: !!session.stopped,
    auto: !!session.auto,
  })
}

function pushScrollFrame(session, frame) {
  const scale = session.display.scale || 1
  const nudgeX = Math.round((session.bounds.x - session.seen.x) * scale)
  const nudgeY = Math.round((session.bounds.y - session.seen.y) * scale)
  if (frame.hash) session.lastHash = frame.hash
  if ((frame.still || frame.dataUrl === session.lastUrl) && nudgeX === 0 && nudgeY === 0) {
    // 自动滚动靠重复的静止帧判断「已经到底」，不能把静止信号吞掉
    if (session.auto && session.live) {
      sendScroll('capture:scroll:frame', { still: true, width: frame.width, height: frame.height })
    }
    return
  }
  session.lastUrl = frame.dataUrl
  session.seen = { x: session.bounds.x, y: session.bounds.y }
  const payload = {
    dataUrl: frame.dataUrl,
    width: frame.width,
    height: frame.height,
    nudgeX,
    nudgeY,
  }
  if (!session.live) {
    session.pending.push(payload)
    if (session.pending.length > 6) session.pending.shift()
    return
  }
  sendScroll('capture:scroll:frame', payload)
}

function showScrollChrome(win) {
  if (!win || win.isDestroyed()) return
  try {
    win.setIgnoreMouseEvents(true, { forward: true })
  } catch {
    /* 穿透失败时仍显示选框，用户可以先拖把手 */
  }
  // 直接满不透明显示：透明窗口做淡入会先露一帧桌面，看起来就是闪一下
  try {
    win.setOpacity(1)
  } catch {
    /* 个别系统不支持设置透明度 */
  }
  if (typeof win.showInactive === 'function') win.showInactive()
  else win.show()
}

const WHEEL_PS = `
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class MWheel {
  [DllImport("user32.dll")]
  public static extern void mouse_event(uint f, uint dx, uint dy, int data, int extra);
  [DllImport("user32.dll")]
  public static extern void keybd_event(byte k, byte s, uint f, int extra);
}
"@
while ($true) {
  $line = [Console]::In.ReadLine()
  if ($null -eq $line -or $line -eq 'quit') { break }
  $parts = $line.Split(' ')
  $cmd = $parts[0]
  $amt = 120
  if ($parts.Length -gt 1) { $amt = [int]$parts[1] }
  if ($cmd -eq 'down') { [MWheel]::mouse_event(0x0800, 0, 0, -$amt, 0) }
  elseif ($cmd -eq 'up') { [MWheel]::mouse_event(0x0800, 0, 0, $amt, 0) }
  elseif ($cmd -eq 'hdown' -or $cmd -eq 'hup') {
    $d = $amt
    if ($cmd -eq 'hdown') { $d = -$amt }
    [MWheel]::keybd_event(0x10, 0, 0, 0)
    [MWheel]::mouse_event(0x0800, 0, 0, $d, 0)
    [MWheel]::keybd_event(0x10, 0, 2, 0)
  }
}
`

function ensureWheel() {
  if (state.wheel && state.wheel.exitCode == null && !state.wheel.killed) return
  const scriptPath = path.join(os.tmpdir(), 'm-scroll-wheel.ps1')
  try {
    fs.writeFileSync(scriptPath, WHEEL_PS, 'utf8')
  } catch {
    return
  }
  const ps = spawn(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', scriptPath],
    { windowsHide: true, stdio: ['pipe', 'ignore', 'ignore'] }
  )
  state.wheel = ps
  ps.on('exit', () => {
    if (state.wheel === ps) state.wheel = null
  })
}

function sendWheel(dir, delta = 120) {
  try {
    ensureWheel()
    state.wheel?.stdin.write(`${dir} ${delta}\n`)
  } catch {
    /* 注入失败时，用户仍可自己滚动 */
  }
}

function stopWheel() {
  const ps = state.wheel
  state.wheel = null
  if (!ps) return
  try {
    ps.stdin.write('quit\n')
  } catch {
    /* 管道已断开 */
  }
  setTimeout(() => {
    try {
      ps.kill()
    } catch {
      /* 进程已经退出 */
    }
  }, 300)
}

function setScrollAuto(on) {
  const session = state.scroll
  if (!session) return false
  // 闭环步进：渲染层每拼好一帧才请求下一次滚轮，保证帧间始终有重叠
  session.auto = !!on && !session.stopped
  if (session.auto) ensureWheel()
  sendScrollFlags()
  return session.auto
}

function unbindScrollKeys() {
  for (const key of state.scrollKeys) {
    try {
      globalShortcut.unregister(key)
    } catch {
      /* 这个键可能已经被卸掉 */
    }
  }
  state.scrollKeys = []
  stopRightWatch()
}

/** 长截图窗口大部分区域是穿透的，右键到不了页面。这里看全局右键，和 Esc 一样取消。 */
function stopRightWatch() {
  const ps = state.rightWatch
  state.rightWatch = null
  if (!ps) return
  try {
    ps.kill()
  } catch {
    /* 进程已经退出 */
  }
}

function startRightWatch() {
  stopRightWatch()
  const script = `
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class MRight {
  [DllImport("user32.dll")]
  public static extern short GetAsyncKeyState(int vKey);
}
"@
$was = ([MRight]::GetAsyncKeyState(0x02) -band 0x8000) -ne 0
Start-Sleep -Milliseconds 250
while ($true) {
  $down = ([MRight]::GetAsyncKeyState(0x02) -band 0x8000) -ne 0
  if ($down -and -not $was) { Write-Output 'right' }
  $was = $down
  Start-Sleep -Milliseconds 40
}
`
  const scriptPath = path.join(os.tmpdir(), 'm-scroll-right.ps1')
  try {
    fs.writeFileSync(scriptPath, script, 'utf8')
  } catch {
    return
  }
  const ps = spawn(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', scriptPath],
    { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }
  )
  state.rightWatch = ps
  let buf = ''
  ps.stdout.on('data', (chunk) => {
    buf += chunk.toString()
    if (!buf.includes('right')) return
    buf = ''
    if (state.scroll) closeScrollWindows()
  })
  ps.on('exit', () => {
    if (state.rightWatch === ps) state.rightWatch = null
  })
}

function bindScrollKeys() {
  unbindScrollKeys()
  const actions = {
    Escape: () => {
      closeScrollWindows()
    },
    J: () => sendScroll('capture:scroll:crop', 'top'),
    K: () => sendScroll('capture:scroll:crop', 'bottom'),
    A: () => setScrollAuto(!(state.scroll && state.scroll.auto)),
    L: () => {
      const session = state.scroll
      if (!session) return
      if (session.stopped) {
        session.stopped = false
        startScrollTimer()
      } else {
        stopScrollTimer()
      }
      sendScrollFlags()
    },
    E: () => sendScroll('capture:scroll:cmd', 'edit'),
    'Shift+C': () => sendScroll('capture:scroll:cmd', 'ocr'),
  }
  for (const key of Object.keys(actions)) {
    try {
      if (globalShortcut.register(key, actions[key])) state.scrollKeys.push(key)
    } catch {
      /* 被别的软件占用时，工具条上的按钮仍然可用 */
    }
  }
}

async function sourceIdForDisplay(display) {
  try {
    const sources = await desktopCapturer.getSources({
      types: ['screen'],
      thumbnailSize: { width: 1, height: 1 },
      fetchWindowIcons: false,
    })
    const nearest = screen.getDisplayNearestPoint({
      x: Math.round(display.x + 8),
      y: Math.round(display.y + 8),
    })
    const hit = sources.find((item) => String(item.display_id) === String(nearest.id))
    return (hit || sources[0])?.id || ''
  } catch {
    return ''
  }
}

async function startScroll(bounds) {
  if (state.scroll) return false
  const display = displayOfBounds(bounds)
  const box = clampScrollBounds(bounds, display)
  const overlay = state.overlay && !state.overlay.isDestroyed() ? state.overlay : null
  // 首帧直接从冻结画面裁：覆盖层全程不动，点长截图不会闪一下实时桌面
  let frame = frozenRegion(box)
  if (!frame) {
    // 没有冻结图时退回抓屏，这时才需要暂时收起覆盖层
    if (overlay) overlay.hide()
    await new Promise((resolve) => setTimeout(resolve, 90))
    frame = await grabRegion(box)
    if (overlay) {
      try {
        overlay.showInactive()
      } catch {
        overlay.show()
      }
    }
  }
  if (!frame) {
    deps.toast('无法截取屏幕，长截图已取消', 'error')
    return false
  }
  const sourceId = String(bounds.sourceId || '')
  state.captureSourceId = sourceId
  state.captureAudio = false

  const control = new BrowserWindow({
    x: display.x,
    y: display.y,
    width: display.width,
    height: display.height,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    hasShadow: false,
    show: false,
    enableLargerThanScreen: true,
    title: '长截图',
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      backgroundThrottling: false,
    },
  })
  state.control = control
  control.setAlwaysOnTop(true, 'screen-saver')
  control.webContents.on('context-menu', (event) => event.preventDefault())
  try {
    control.setIgnoreMouseEvents(true, { forward: true })
  } catch {
    /* 忽略 */
  }

  state.scroll = {
    bounds: box,
    display,
    axis: 'y',
    timer: null,
    pending: [],
    lastUrl: '',
    lastHash: '',
    seen: { x: box.x, y: box.y },
    stopped: false,
    auto: false,
    live: false,
    grabbing: false,
    sourceId,
    external: false,
  }
  pushScrollFrame(state.scroll, frame)

  control.on('closed', () => {
    unbindScrollKeys()
    stopWheel()
    if (state.scroll?.timer) clearTimeout(state.scroll.timer)
    if (state.control === control) state.control = null
    state.scroll = null
  })
  control.once('ready-to-show', () => {
    showScrollChrome(control)
  })
  bindScrollKeys()
  startRightWatch()
  try {
    await devOrFile(control, 'control')
  } catch {
    closeScrollWindows()
    deps.toast('长截图窗口没有打开', 'error')
    return false
  }
  return true
}

/** 选区里是透明的，工具条都画在选区外面，抓屏不用把窗口藏起来，否则每一帧都会闪一下。 */
async function grabWithoutChrome(bounds) {
  const session = state.scroll
  const moved =
    !!session &&
    (session.bounds.x !== session.seen.x || session.bounds.y !== session.seen.y)
  return grabRegion(bounds, moved ? '' : session?.lastHash || '')
}

function startScrollTimer() {
  const session = state.scroll
  if (!session || session.timer || session.stopped) return
  const tick = async () => {
    session.timer = null
    if (!state.scroll || state.scroll !== session || session.stopped) return
    if (session.grabbing) {
      session.timer = setTimeout(tick, 120)
      return
    }
    if (session.external) return
    session.grabbing = true
    try {
      const frame = await grabWithoutChrome(session.bounds)
      if (frame && state.scroll === session) pushScrollFrame(session, frame)
    } catch {
      /* 这一帧失败就等下一次 */
    }
    session.grabbing = false
    if (state.scroll === session && !session.stopped && !session.external) {
      session.timer = setTimeout(tick, session.auto ? 240 : 720)
    }
  }
  session.timer = setTimeout(tick, 120)
}

function stopScrollTimer() {
  if (!state.scroll) return
  state.scroll.stopped = true
  state.scroll.auto = false
  if (state.scroll.timer) clearTimeout(state.scroll.timer)
  state.scroll.timer = null
}

function closeScrollWindows() {
  const session = state.scroll
  const win = state.control
  state.scroll = null
  state.control = null
  if (session?.timer) clearTimeout(session.timer)
  unbindScrollKeys()
  stopWheel()
  if (win && !win.isDestroyed()) win.destroy()
  closeOverlay()
}

/** 长截图是否正在运行（新引擎 scroll.cjs 或旧实现任一在跑） */
function scrollActive() {
  return Boolean(state.scroll || scrollEngine.state.session)
}

/** 统一关闭长截图：新引擎浮窗 + 会话、旧实现、覆盖层一并收起 */
function closeScrollAll() {
  try {
    scrollEngine.cancel()
  } catch {}
  try {
    scrollEngine.closeWindows()
  } catch {}
  closeScrollWindows()
  // 退出长截图要把覆盖层的鼠标穿透/透明度恢复，避免下一次截图覆盖层不接收鼠标
  const overlay = state.overlay
  if (overlay && !overlay.isDestroyed()) {
    try {
      overlay.setIgnoreMouseEvents(false)
    } catch {}
  }
  closeOverlay()
}

// ---------- OCR ----------

const OCR_SCRIPT = String.raw`
param([string]$Image, [string]$Out)

$ErrorActionPreference = 'Stop'

Add-Type -AssemblyName System.Runtime.WindowsRuntime | Out-Null
$null = [Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType=WindowsRuntime]
$null = [Windows.Graphics.Imaging.BitmapDecoder, Windows.Foundation, ContentType=WindowsRuntime]
$null = [Windows.Storage.StorageFile, Windows.Foundation, ContentType=WindowsRuntime]
$null = [Windows.Storage.FileAccessMode, Windows.Foundation, ContentType=WindowsRuntime]
$null = [Windows.Storage.Streams.IRandomAccessStream, Windows.Foundation, ContentType=WindowsRuntime]
$null = [Windows.Graphics.Imaging.SoftwareBitmap, Windows.Foundation, ContentType=WindowsRuntime]
$null = [Windows.Globalization.Language, Windows.Foundation, ContentType=WindowsRuntime]
$null = [Windows.Media.Ocr.OcrResult, Windows.Foundation, ContentType=WindowsRuntime]

$asTask = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
  $_.Name -eq 'AsTask' -and
  $_.GetParameters().Count -eq 1 -and
  $_.GetParameters()[0].ParameterType.Name -like 'IAsyncOperation*1'
})[0]

function Await($op, $type) {
  $task = $asTask.MakeGenericMethod($type).Invoke($null, @($op))
  $task.Wait(-1) | Out-Null
  $task.Result
}

$file = Await ([Windows.Storage.StorageFile]::GetFileFromPathAsync($Image)) ([Windows.Storage.StorageFile])
$stream = Await ($file.OpenAsync([Windows.Storage.FileAccessMode]::Read)) ([Windows.Storage.Streams.IRandomAccessStream])
$decoder = Await ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
$bitmap = Await ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])

$engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()
if (-not $engine) {
  $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage([Windows.Globalization.Language]::new('zh-Hans'))
}
if (-not $engine) {
  [System.IO.File]::WriteAllText($Out, '$$ERROR$$NO_LANGUAGE_PACK', [System.Text.Encoding]::UTF8)
  exit 0
}

$result = Await ($engine.RecognizeAsync($bitmap)) ([Windows.Media.Ocr.OcrResult])
$list = New-Object System.Collections.Generic.List[object]
foreach ($line in $result.Lines) {
  $x = 1000000
  $y = 1000000
  $right = 0
  $bottom = 0
  foreach ($word in $line.Words) {
    $box = $word.BoundingRect
    if ($box.X -lt $x) { $x = $box.X }
    if ($box.Y -lt $y) { $y = $box.Y }
    if (($box.X + $box.Width) -gt $right) { $right = $box.X + $box.Width }
    if (($box.Y + $box.Height) -gt $bottom) { $bottom = $box.Y + $box.Height }
  }
  if ($right -le $x) { continue }
  $list.Add([pscustomobject]@{
    t = [string]$line.Text
    x = [int]$x
    y = [int]$y
    w = [int]($right - $x)
    h = [int]($bottom - $y)
  }) | Out-Null
}
$json = $list | ConvertTo-Json -Compress
if (-not $json) { $json = '[]' }
if ($json.StartsWith('{')) { $json = '[' + $json + ']' }
[System.IO.File]::WriteAllText($Out, $json, [System.Text.Encoding]::UTF8)
`

/** Windows OCR 会把中文逐字拆开并插入空格，这里还原成正常中文 */
function tidyOcr(text) {
  const cjk = '\\u3000-\\u303f\\u4e00-\\u9fff\\uff00-\\uffef'
  const between = new RegExp(`([${cjk}])\\s+(?=[${cjk}])`, 'g')
  return text
    .split(/\r?\n/)
    .map((line) => line.replace(between, '$1').replace(/[ \t]+/g, ' ').trim())
    .filter(Boolean)
    .join('\n')
}

function formatOcr(raw) {
  let rows = []
  try {
    const parsed = JSON.parse(raw)
    rows = Array.isArray(parsed) ? parsed : parsed ? [parsed] : []
  } catch {
    return { text: tidyOcr(raw), lines: [] }
  }
  rows.sort((a, b) => a.y - b.y || a.x - b.x)
  const lines = []
  let prev = null
  const kept = []
  for (const row of rows) {
    const text = tidyOcr(String(row.t || ''))
    if (!text) continue
    const item = {
      text,
      x: Number(row.x) || 0,
      y: Number(row.y) || 0,
      w: Number(row.w) || 0,
      h: Number(row.h) || 0,
    }
    if (prev && item.y - (prev.y + prev.h) > Math.max(10, prev.h * 0.75)) lines.push('')
    lines.push(text)
    kept.push(item)
    prev = item
  }
  return { text: lines.join('\n'), lines: kept }
}

async function ocrDetail(dataUrl) {
  if (process.platform !== 'win32') throw new Error('文字识别目前仅支持 Windows')
  const stamp = Date.now()
  const imagePath = path.join(os.tmpdir(), `weft-ocr-${stamp}.png`)
  const outPath = path.join(os.tmpdir(), `weft-ocr-${stamp}.txt`)
  const scriptPath = path.join(os.tmpdir(), `weft-ocr-${stamp}.ps1`)
  try {
    await Promise.all([
      fsp.writeFile(imagePath, dataUrlBuffer(dataUrl)),
      fsp.writeFile(scriptPath, OCR_SCRIPT, 'utf8'),
    ])
    await new Promise((resolve, reject) => {
      execFile(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', scriptPath, '-Image', imagePath, '-Out', outPath],
        { windowsHide: true, timeout: 30000 },
        (error) => (error ? reject(new Error(`文字识别失败：${error.message}`)) : resolve())
      )
    })
    const raw = (await fsp.readFile(outPath, 'utf8')).trim()
    if (raw.startsWith('$$ERROR$$')) {
      throw new Error(raw.includes('NO_LANGUAGE_PACK') ? '系统缺少中文 OCR 语言包' : '文字识别失败')
    }
    return formatOcr(raw)
  } finally {
    void fsp.unlink(imagePath).catch(() => {})
    void fsp.unlink(outPath).catch(() => {})
    void fsp.unlink(scriptPath).catch(() => {})
  }
}

async function ocrDataUrl(dataUrl) {
  const detail = await ocrDetail(dataUrl)
  return detail.text
}

// ---------- 界面元素、选区历史、粘贴、录屏 ----------

const ELEMENT_PS = `
Add-Type -AssemblyName UIAutomationClient
$walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker
while ($true) {
  $line = [Console]::In.ReadLine()
  if ($null -eq $line -or $line -eq 'exit') { break }
  $parts = $line.Split(',')
  try {
    $x = [double]$parts[0]
    $y = [double]$parts[1]
    $el = [System.Windows.Automation.AutomationElement]::FromPoint((New-Object System.Windows.Point($x, $y)))
    $list = New-Object System.Collections.Generic.List[string]
    $guard = 0
    while ($el -and $guard -lt 8) {
      $r = $el.Current.BoundingRectangle
      if ($r.Width -gt 4 -and $r.Height -gt 4) {
        $list.Add(('{0:0},{1:0},{2:0},{3:0}' -f $r.X, $r.Y, $r.Width, $r.Height))
      }
      $parent = $walker.GetParent($el)
      if (-not $parent) { break }
      $el = $parent
      $guard++
    }
    [Console]::Out.WriteLine(($list -join '|'))
  } catch {
    [Console]::Out.WriteLine('')
  }
  [Console]::Out.Flush()
}
`

function dipToPhys(x, y) {
  const display = screen.getDisplayNearestPoint({ x: Math.round(x), y: Math.round(y) })
  const scale = display.scaleFactor || 1
  return {
    display,
    scale,
    x: Math.round(display.bounds.x * scale + (x - display.bounds.x) * scale),
    y: Math.round(display.bounds.y * scale + (y - display.bounds.y) * scale),
  }
}

function physRectToDip(rect, display, scale) {
  return {
    x: display.bounds.x + (rect.x - display.bounds.x * scale) / scale,
    y: display.bounds.y + (rect.y - display.bounds.y * scale) / scale,
    w: rect.w / scale,
    h: rect.h / scale,
  }
}

function ensureElementProbe() {
  if (state.probe && !state.probe.killed) return
  const child = spawn(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', ELEMENT_PS],
    { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true }
  )
  state.probe = child
  let buf = ''
  child.stdout.on('data', (chunk) => {
    buf += chunk.toString('utf8')
    let index = buf.indexOf('\n')
    while (index >= 0) {
      const line = buf.slice(0, index).trim()
      buf = buf.slice(index + 1)
      const job = state.probeQueue.shift()
      if (job) job(line)
      index = buf.indexOf('\n')
    }
  })
  child.on('exit', () => {
    if (state.probe === child) state.probe = null
    while (state.probeQueue.length) state.probeQueue.shift()([])
  })
}

function elementChain(screenX, screenY) {
  if (process.platform !== 'win32') return Promise.resolve([])
  ensureElementProbe()
  const phys = dipToPhys(screenX, screenY)
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve([]), 800)
    state.probeQueue.push((line) => {
      clearTimeout(timer)
      if (!line) {
        resolve([])
        return
      }
      const rects = String(line)
        .split('|')
        .map((part) => part.split(',').map(Number))
        .filter((item) => item.length === 4 && item.every((n) => Number.isFinite(n)))
        .map(([x, y, w, h]) => physRectToDip({ x, y, w, h }, phys.display, phys.scale))
        .filter((item) => item.w > 8 && item.h > 8)
      resolve(rects)
    })
    try {
      state.probe.stdin.write(`${phys.x},${phys.y}\n`)
    } catch {
      clearTimeout(timer)
      resolve([])
    }
  })
}

function regionsPath() {
  return path.join(app.getPath('userData'), 'capture-regions.json')
}

async function readRegions() {
  try {
    const raw = JSON.parse(await fsp.readFile(regionsPath(), 'utf8'))
    return Array.isArray(raw) ? raw.slice(0, 30) : []
  } catch {
    return []
  }
}

async function rememberRegion(rect) {
  const item = {
    x: Math.round(rect.x),
    y: Math.round(rect.y),
    w: Math.round(rect.w),
    h: Math.round(rect.h),
  }
  if (item.w < 8 || item.h < 8) return readRegions()
  const prev = (await readRegions()).filter(
    (row) => !(row.x === item.x && row.y === item.y && row.w === item.w && row.h === item.h)
  )
  const next = [item, ...prev].slice(0, 30)
  await fsp.mkdir(path.dirname(regionsPath()), { recursive: true })
  await fsp.writeFile(regionsPath(), JSON.stringify(next), 'utf8')
  return next
}

function pasteIntoPrevious() {
  const script = `
Add-Type -AssemblyName System.Windows.Forms
Start-Sleep -Milliseconds 220
[System.Windows.Forms.SendKeys]::SendWait('^v')
`
  execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true }, () => {})
}

function shrinkForScreen(dataUrl) {
  const image = nativeImage.createFromDataURL(String(dataUrl || ''))
  const size = image.getSize()
  const scale = screen.getPrimaryDisplay().scaleFactor || 1
  if (!size.width || scale < 1.25) return String(dataUrl || '')
  return image
    .resize({
      width: Math.max(1, Math.round(size.width / scale)),
      height: Math.max(1, Math.round(size.height / scale)),
      quality: 'best',
    })
    .toDataURL()
}

const recordInput = require('./record-input.cjs')

function openRecorder(payload) {
  if (state.recorder && !state.recorder.isDestroyed()) {
    state.recorder.focus()
    return true
  }
  const display = screen.getDisplayNearestPoint({ x: payload.x || 0, y: payload.y || 0 })
  state.captureSourceId = String(payload.sourceId || '')
  state.captureAudio = false
  const area = display.workArea
  const rx = Math.round(payload.x || area.x)
  const ry = Math.round(payload.y || area.y)
  const rw = Math.max(1, Math.round(payload.width || 640))
  const rh = Math.max(1, Math.round(payload.height || 360))
  const barH = 52
  const barMinW = 580
  const winW = Math.max(rw, barMinW)
  const winH = Math.min(area.height, rh + barH)
  let x = Math.round(rx + rw / 2 - winW / 2)
  let y = Math.round(ry)
  x = Math.max(area.x, Math.min(x, area.x + area.width - winW))
  y = Math.max(area.y, Math.min(y, area.y + area.height - winH))
  payload.frameLeft = Math.round(rx - x)
  payload.frameTop = 0
  payload.barHeight = barH
  const win = new BrowserWindow({
    x,
    y,
    width: winW,
    height: winH,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    resizable: false,
    movable: true,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    hasShadow: false,
    show: false,
    title: '录屏',
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      backgroundThrottling: false,
    },
  })
  win.setContentProtection(true)
  win.setAlwaysOnTop(true, 'screen-saver')
  state.recorder = win
  state.recordPayload = payload
  win.on('closed', () => {
    recordInput.stop()
    if (state.recorder === win) state.recorder = null
    state.recordPayload = null
    state.captureAudio = false
    closeOverlay()
    focusMain()
  })
  win.show()
  if (state.overlay && !state.overlay.isDestroyed()) state.overlay.hide()
  void devOrFile(win, 'record')
  return true
}

function installCaptureHooks() {
  if (state.captureHooks) return
  state.captureHooks = true
  const ses = electronSession.defaultSession
  ses.setPermissionRequestHandler((_wc, _permission, callback) => callback(true))
  ses.setPermissionCheckHandler(() => true)
  ses.setDisplayMediaRequestHandler(async (_request, callback) => {
    try {
      const sources = await desktopCapturer.getSources({
        types: ['screen'],
        thumbnailSize: { width: 1, height: 1 },
        fetchWindowIcons: false,
      })
      const want = state.captureSourceId || state.scroll?.sourceId || ''
      const source = sources.find((item) => item.id === want) || sources[0]
      if (!source) {
        callback({})
        return
      }
      callback({
        video: source,
        audio: state.captureAudio && _request.audioRequested ? 'loopback' : undefined,
      })
    } catch {
      callback({})
    }
  })
}

// ---------- 快捷键 ----------

function applyShortcut(accelerator) {
  const accel = String(accelerator || DEFAULT_CAPTURE_SHORTCUT).trim()
  if (state.shortcut === accel) return true
  if (state.shortcut) {
    try {
      globalShortcut.unregister(state.shortcut)
    } catch {}
    state.shortcut = null
  }
  let ok = false
  try {
    ok = globalShortcut.register(accel, () => {
      void startCapture()
    })
  } catch {
    ok = false
  }
  if (ok) state.shortcut = accel
  return ok
}

// ---------- IPC ----------

function registerIpc() {
  installCaptureHooks()
  ipcMain.handle('capture:start', () => startCapture())

  ipcMain.handle('capture:peek', () => peekCapture())

  ipcMain.handle('capture:unpeek', () => unpeekCapture())

  ipcMain.handle('capture:refresh', () => refreshCapture())

  ipcMain.handle('capture:session', () => state.session)

  // 预热（当前前端 calling warm，旧版没有对应；直接返回 true 即可）
  ipcMain.handle('capture:warm', () => true)

  // 抓帧：当前前端先试 frame(id) 拿 RGBA 原始像素，拿不到再走 display.image 的
  // dataURL 兜底。Electron 侧 display.image 是 dataURL，直接返回 null 让它走兜底。
  ipcMain.handle('capture:frame', () => null)

  // 光标位置（屏幕 DIP 坐标，和 union 同空间）
  ipcMain.handle('capture:cursorPos', () => {
    try {
      const p = screen.getCursorScreenPoint()
      return { x: p.x, y: p.y }
    } catch {
      return null
    }
  })

  // 默认保存目录（当前前端 defaultSaveDir 用的）
  ipcMain.handle('capture:defaultSaveDir', () => {
    try {
      return app.getPath('pictures')
    } catch {
      return ''
    }
  })

  // 保存到指定路径（当前前端 saveTo 用的）
  ipcMain.handle('capture:saveTo', async (_e, dataUrl, target, quality) => {
    const url = String(dataUrl || '')
    if (!url.startsWith('data:image/')) return ''
    try {
      await fsp.mkdir(path.dirname(String(target)), { recursive: true })
      await fsp.writeFile(String(target), dataUrlBuffer(url))
      return String(target)
    } catch {
      return ''
    }
  })

  ipcMain.handle('capture:ready', () => {
    const overlay = state.overlay
    if (!overlay || overlay.isDestroyed()) return false
    // 显示前再对齐一次全屏边界，避免任务栏/缩放导致的窗口跳动
    if (state.session) {
      const { union } = state.session
      overlay.setBounds({
        x: union.x,
        y: union.y,
        width: union.width,
        height: union.height,
      })
    }
    revealOverlay(overlay)
    return true
  })

  ipcMain.handle('capture:close', () => {
    closeScrollAll()
    return true
  })

  // 通用命令分发：前端 tauri.ts 的 invoke() 在 Electron 下把 Tauri 风格命令名发到这里
  ipcMain.handle('m:cmd', async (_event, cmd, args = {}) => {
    const a = args || {}
    switch (cmd) {
      // 诊断前端的滚动日志（window.m.app.log 在 Electron 下没有别的落点）
      case 'log': {
        const text = String(a.message || args || '')
        if (text) console.log('[m-render]', text)
        return true
      }
      case 'capture_scroll_notify': {
        if (a.kind === 'finish') {
          // 工具条「完成」：取图并广播 scroll:finish 给覆盖层
          let image = null
          try {
            image = scrollEngine.finish()
          } catch {
            image = null
          }
          if (image?.dataUrl) scrollEngine.emitToOverlay('scroll:finish', { dataUrl: image.dataUrl })
          return true
        }
        if (a.kind === 'action') {
          scrollEngine.emitToOverlay('scroll:action', { action: String(a.action || '') })
          return true
        }
        scrollEngine.emitToOverlay('scroll:cancel', {})
        return true
      }
      case 'capture_scroll_window_resize': {
        // 工具条折叠/展开：窗口高度调整（宽保持 500）
        const win = scrollEngine.state.bar
        const height = Math.max(44, Math.min(236, Number(a.height) || 58))
        if (win && !win.isDestroyed()) {
          const bounds = win.getBounds()
          win.setBounds({ x: bounds.x, y: bounds.y, width: 500, height })
        }
        return true
      }
      case 'capture_scroll_window_close': {
        closeScrollAll()
        return true
      }
      case 'capture_toolbar_position': {
        // 当前窗口在屏幕上的位置（前端拖工具条用）
        const win = BrowserWindow.fromWebContents(_event.sender)
        if (!win || win.isDestroyed()) return null
        const b = win.getBounds()
        return { x: b.x, y: b.y }
      }
      case 'capture_toolbar_move': {
        const win = BrowserWindow.fromWebContents(_event.sender)
        if (win && !win.isDestroyed()) {
          const b = win.getBounds()
          win.setBounds({ x: Math.round(Number(a.x) || b.x), y: Math.round(Number(a.y) || b.y), width: b.width, height: b.height })
        }
        return true
      }
      case 'capture_scroll_mask_info': {
        return scrollEngine.state.maskInfo || null
      }
      case 'export_ready':
        return true
      default:
        return null
    }
  })

  ipcMain.handle('capture:save', async (_e, payload = {}) => {
    const dataUrl = String(payload.dataUrl || '')
    if (!dataUrl.startsWith('data:image/')) return ''
    await recordHistory(dataUrl)
    const url = await saveFromDataUrl(dataUrl, { insert: payload.insert !== false })
    try { scrollEngine.cancel(); scrollEngine.closeWindows() } catch {}
    closeOverlay()
    focusMain()
    return url || 'ok'
  })

  ipcMain.handle('capture:saveAs', async (e, dataUrl) => {
    const win = BrowserWindow.fromWebContents(e.sender)
    const now = new Date()
    const name = `M-${now.getFullYear()}${pad2(now.getMonth() + 1)}${pad2(now.getDate())}-${pad2(now.getHours())}${pad2(now.getMinutes())}${pad2(now.getSeconds())}`
    const result = await dialog.showSaveDialog(win || undefined, {
      title: '保存截图',
      defaultPath: path.join(app.getPath('pictures'), `${name}.png`),
      filters: [{ name: 'PNG 图片', extensions: ['png'] }],
    })
    if (result.canceled || !result.filePath) return ''
    await fsp.writeFile(result.filePath, dataUrlBuffer(dataUrl))
    await recordHistory(dataUrl)
    return result.filePath
  })

  ipcMain.handle('capture:copy', async (_e, dataUrl) => {
    await recordHistory(dataUrl)
    return true
  })

  ipcMain.handle('capture:prepareCopy', async (_e, dataUrl) => {
    const settings = await deps.getSettings()
    const shrink = settings.captureHdpi !== false
    return {
      dataUrl: shrink ? shrinkForScreen(dataUrl) : String(dataUrl || ''),
      paste: settings.capturePaste !== false,
      sound: settings.captureSounds !== false,
    }
  })

  ipcMain.handle('capture:paste', () => {
    pasteIntoPrevious()
    return true
  })

  ipcMain.handle('capture:element', (_e, point) =>
    elementChain(Number(point?.x) || 0, Number(point?.y) || 0)
  )

  ipcMain.handle('capture:regions', () => readRegions())

  ipcMain.handle('capture:regions:add', (_e, rect) => rememberRegion(rect || {}))

  ipcMain.handle('capture:ocrDetail', (_e, dataUrl) => ocrDetail(String(dataUrl || '')))

  ipcMain.handle('capture:record:start', (_e, payload) => openRecorder(payload || {}))

  ipcMain.handle('capture:record:info', () => state.recordPayload)

  ipcMain.on('capture:record:pass', (_e, pass) => {
    const win = state.recorder
    if (!win || win.isDestroyed()) return
    if (pass) win.setIgnoreMouseEvents(true, { forward: true })
    else win.setIgnoreMouseEvents(false)
  })

  ipcMain.handle('capture:record:audio', (_e, on) => {
    state.captureAudio = !!on
    return true
  })

  ipcMain.handle('capture:record:save', async (e, payload = {}) => {
    const win = BrowserWindow.fromWebContents(e.sender)
    const ext = payload.kind === 'gif' ? 'gif' : 'webm'
    const now = new Date()
    const name = `M-${now.getFullYear()}${pad2(now.getMonth() + 1)}${pad2(now.getDate())}-${pad2(now.getHours())}${pad2(now.getMinutes())}${pad2(now.getSeconds())}`
    const result = await dialog.showSaveDialog(win || undefined, {
      title: ext === 'gif' ? '保存动图' : '保存录屏',
      defaultPath: path.join(app.getPath('videos') || app.getPath('pictures'), `${name}.${ext}`),
      filters: [{ name: ext === 'gif' ? 'GIF' : 'WebM', extensions: [ext] }],
    })
    if (result.canceled || !result.filePath) return ''
    const buffer = Buffer.from(String(payload.base64 || ''), 'base64')
    await fsp.writeFile(result.filePath, buffer)
    return result.filePath
  })

  ipcMain.handle('capture:record:close', () => {
    recordInput.stop()
    if (state.recorder && !state.recorder.isDestroyed()) state.recorder.close()
    return true
  })

  ipcMain.handle('capture:record:demo:start', (_e, options = {}) => {
    const win = state.recorder
    if (!win || win.isDestroyed()) return false
    const info = state.recordPayload || {}
    const region = options.region || {
      x: info.x,
      y: info.y,
      width: info.width,
      height: info.height,
    }
    return recordInput.start({
      window: win,
      region,
      clickHighlight: !!options.clickHighlight,
      keyEcho: !!options.keyEcho,
    })
  })

  ipcMain.handle('capture:record:demo:stop', () => {
    recordInput.stop()
    return true
  })

  ipcMain.handle('capture:copyText', (_e, text) => {
    clipboard.writeText(String(text || ''))
    return true
  })

  ipcMain.handle('capture:pin', async (_e, dataUrl, bounds) => {
    await recordHistory(dataUrl)
    const id = createPin(String(dataUrl || ''), bounds || {})
    closeOverlay()
    return id
  })

  ipcMain.handle('capture:history', () =>
    state.history.map((item) => {
      if (!item.thumb && item.file) {
        const hydrated = historyEntry(item.file, { withThumb: true })
        if (hydrated) {
          item.thumb = hydrated.thumb
          item.width = hydrated.width
          item.height = hydrated.height
        }
      }
      return { id: item.id, at: item.at, width: item.width, height: item.height, thumb: item.thumb }
    })
  )

  // 图片剪贴板只能由渲染层写，这里只把 PNG 交回去
  ipcMain.handle('capture:history:copy', (_e, id) => {
    const entry = historyItem(String(id))
    if (!entry) return ''
    const image = nativeImage.createFromPath(entry.file)
    if (image.isEmpty()) return ''
    return image.toDataURL()
  })

  ipcMain.handle('capture:history:pin', (_e, id) => {
    const entry = historyItem(String(id))
    if (!entry) return null
    return createPin(nativeImage.createFromPath(entry.file).toDataURL(), {})
  })

  ipcMain.handle('capture:history:save', async (e, id) => {
    const entry = historyItem(String(id))
    if (!entry) return ''
    const win = BrowserWindow.fromWebContents(e.sender)
    const result = await dialog.showSaveDialog(win || undefined, {
      title: '保存截图',
      defaultPath: path.join(app.getPath('pictures'), `${entry.id}.png`),
      filters: [{ name: 'PNG 图片', extensions: ['png'] }],
    })
    if (result.canceled || !result.filePath) return ''
    await fsp.copyFile(entry.file, result.filePath)
    return result.filePath
  })

  ipcMain.handle('capture:history:remove', async (_e, id) => {
    const index = state.history.findIndex((item) => item.id === String(id))
    if (index < 0) return false
    const [entry] = state.history.splice(index, 1)
    void fsp.unlink(entry.file).catch(() => {})
    return true
  })

  ipcMain.handle('capture:history:get', (_e, id) => {
    const entry = historyItem(String(id))
    if (!entry) return ''
    const image = nativeImage.createFromPath(entry.file)
    if (image.isEmpty()) return ''
    return image.toDataURL()
  })

  // 当前前端的 historyAdd：直接收 dataUrl（已在覆盖层里合成好最终图），落盘进历史
  ipcMain.handle('capture:history:add', async (_e, payload = {}) => {
    const dataUrl = String(payload?.dataUrl || '')
    if (!dataUrl.startsWith('data:image/')) return false
    try {
      await recordHistory(dataUrl)
      return true
    } catch {
      return false
    }
  })

  // 整屏快照（历史里恢复可继续编辑）：旧 Electron 版未持久化整个 session，先返回 null
  ipcMain.handle('capture:history:snapshot', () => null)

  ipcMain.handle('capture:ocr', (_e, dataUrl) => ocrDataUrl(String(dataUrl || '')))

  // capture:context 由主进程统一持有：截图模块延迟初始化，界面却一挂载就要上报，
  // 主进程先接住再转发到这里，避免「No handler registered」把上下文丢掉。
  ipcMain.handle('capture:insertText', (_e, text) => {
    const main = deps.getMainWindow()
    if (!main || main.isDestroyed()) return false
    main.webContents.send('weft:insert-text', String(text || ''))
    closeOverlay()
    focusMain()
    return true
  })

  // ---------- 长截图（新引擎：scroll.cjs，与 Tauri 期前端协议对齐） ----------
  ipcMain.handle('capture:scroll:start', async (_e, bounds) => {
    const ok = await scrollEngine.start(bounds || {})
    if (ok) {
      // 隐藏并穿透：长截图期间页面要接收真实滚轮/点击，覆盖层不能挡在最上层
      peekCapture()
      setOverlayThrough(true)
    }
    return ok
  })

  ipcMain.handle('capture:scroll:ready', () => scrollEngine.tickImmediate())

  ipcMain.handle('capture:scroll:tick', () => scrollEngine.tickImmediate())

  ipcMain.handle('capture:scroll:pause', (_e, on = true) => scrollEngine.setPaused(!!on))

  ipcMain.handle('capture:scroll:resume', (_e, on = false) => scrollEngine.setPaused(!!on))

  ipcMain.handle('capture:scroll:auto', (_e, on) => scrollEngine.setAuto(!!on))

  ipcMain.handle('capture:scroll:axis', (_e, axis) => scrollEngine.setAxis(axis))

  ipcMain.handle('capture:scroll:wheel', (_e, axis, amount) => {
    scrollEngine.injectWheel(axis === 'x' ? 'x' : 'y', Number(amount) || 1)
    return true
  })

  ipcMain.handle('capture:scroll:trim', (_e, top, bottom) => scrollEngine.trim(top, bottom))

  ipcMain.handle('capture:scroll:shift', (_e, dx, dy) => scrollEngine.shift(dx, dy))

  ipcMain.handle('capture:scroll:meta', (_e, light) => scrollEngine.meta(!!light))

  ipcMain.handle('capture:scroll:peekImage', () => scrollEngine.peekImage())

  ipcMain.handle('capture:scroll:window', (_e, open, x, y) => {
    if (open) {
      scrollEngine.createBarWindow(Number(x) || 0, Number(y) || 0)
      return true
    }
    closeScrollAll()
    return true
  })

  ipcMain.handle('capture:scroll:maskOpen', (_e, x, y, width, height, sx, sy, sw, sh) => {
    scrollEngine.createMaskWindow(Number(x), Number(y), Number(width), Number(height), Number(sx), Number(sy), Number(sw), Number(sh))
    return true
  })

  ipcMain.handle('capture:scroll:previewOpen', (_e, x, y, width, height) => {
    scrollEngine.createPreviewWindow(Number(x), Number(y), Number(width), Number(height))
    return true
  })

  ipcMain.handle('capture:scroll:refocus', () => {
    scrollEngine.refocus()
    return true
  })

  ipcMain.handle('capture:scroll:takeFinished', () => scrollEngine.takeFinished())

  ipcMain.handle('capture:scroll:live', (_e, on) => {
    // 当前前端未使用 live；保留旧语义：长截图期间外部接管期间暂停自动采样
    scrollEngine.setPaused(!!on)
    return true
  })

  ipcMain.handle('capture:scroll:move', (_e, next = {}) => {
    const session = scrollEngine.state.session
    if (!session) return null
    session.bounds = {
      ...session.bounds,
      x: Number(next.x ?? session.bounds.x),
      y: Number(next.y ?? session.bounds.y),
    }
    return session.bounds
  })

  ipcMain.handle('capture:scroll:step', () => {
    const session = scrollEngine.state.session
    if (!session || !session.auto) return false
    scrollEngine.injectWheel(session.axis, 1)
    return true
  })

  ipcMain.handle('capture:edit', (_e, dataUrl, bounds) => {
    if (!String(dataUrl || '').startsWith('data:image/')) return false
    state.pendingEdit = { dataUrl: String(dataUrl), bounds: bounds || null }
    closeScrollAll()
    void startCapture()
    return true
  })

  ipcMain.handle('capture:edit:take', () => {
    const edit = state.pendingEdit
    state.pendingEdit = null
    return edit || null
  })

  ipcMain.handle('capture:scroll:keys', () => true)

  ipcMain.handle('capture:scroll:cancel', () => {
    closeScrollAll()
    return true
  })

  ipcMain.handle('capture:scroll:done', async (_e, dataUrl, options = {}) => {
    // 新协议：scrollDone() 期望返回 dataUrl 字符串（tauri-bridge 里 image?.dataUrl ?? ''）
    let image
    try {
      image = scrollEngine.finish()
    } catch {
      image = null
    }
    const result = dataUrl || image?.dataUrl || ''
    if (result) {
      await recordHistory(result)
      const insert = options?.insert === true
      if (options?.save !== false) {
        await saveFromDataUrl(String(result), { insert })
      }
      if (insert) focusMain()
    }
    scrollEngine.closeWindows()
    return result
  })

  ipcMain.handle('pin:get', (_e, id) => {
    const entry = state.pins.get(id)
    return entry ? { dataUrl: entry.dataUrl, width: entry.naturalW, height: entry.naturalH } : null
  })

  ipcMain.handle('pin:menu', (_e, id) => {
    const entry = state.pins.get(id)
    if (entry) pinMenu(entry)
    return true
  })

  ipcMain.handle('pin:close', (_e, id) => {
    const entry = state.pins.get(id)
    if (entry && !entry.win.isDestroyed()) entry.win.close()
    return true
  })

  ipcMain.handle('pin:setImage', (_e, id, dataUrl, naturalW, naturalH) => {
    const entry = state.pins.get(id)
    if (!entry || entry.win.isDestroyed()) return false
    entry.dataUrl = String(dataUrl)
    if (naturalW && naturalH) {
      entry.naturalW = naturalW
      entry.naturalH = naturalH
      applyPinZoom(entry, entry.zoom)
    }
    return true
  })

  ipcMain.handle('pin:move', (_e, id, x, y) => {
    const entry = state.pins.get(id)
    if (!entry || entry.win.isDestroyed()) return false
    if (!Number.isFinite(x) || !Number.isFinite(y)) return false
    entry.win.setPosition(Math.round(x), Math.round(y))
    return true
  })

  ipcMain.handle('pin:zoom', (_e, id, factor) => {
    const entry = state.pins.get(id)
    if (!entry || entry.win.isDestroyed()) return false
    const next = Math.min(4, Math.max(0.2, entry.zoom * Number(factor || 1)))
    applyPinZoom(entry, Math.round(next * 100) / 100)
    return true
  })

  ipcMain.handle('pin:resize', (_e, id, x, y, width, height) => {
    const entry = state.pins.get(id)
    if (!entry || entry.win.isDestroyed()) return false
    const bounds = entry.win.getBounds()
    const nx = Number.isFinite(x) ? Math.round(x) : bounds.x
    const ny = Number.isFinite(y) ? Math.round(y) : bounds.y
    const nw = Number.isFinite(width) ? Math.max(24, Math.round(width)) : bounds.width
    const nh = Number.isFinite(height) ? Math.max(24, Math.round(height)) : bounds.height
    entry.win.setBounds({ x: nx, y: ny, width: nw, height: nh })
    try {
      entry.win.setAspectRatio(nw / nh)
    } catch {
      /* ignore */
    }
    return true
  })

  ipcMain.handle('pin:setTop', (_e, id, top) => {
    const entry = state.pins.get(id)
    if (!entry || entry.win.isDestroyed()) return false
    entry.win.setAlwaysOnTop(!!top, 'screen-saver')
    return true
  })

  ipcMain.handle('pin:ready', (_e, id) => {
    const entry = state.pins.get(id)
    if (!entry || entry.win.isDestroyed()) return false
    if (!entry.win.isVisible()) entry.win.showInactive()
    return true
  })

  ipcMain.handle('pin:setThrough', (_e, id, through) => {
    const entry = state.pins.get(id)
    if (!entry || entry.win.isDestroyed()) return false
    entry.through = !!through
    entry.win.setIgnoreMouseEvents(!!through, { forward: true })
    if (through) ensureThroughShortcut()
    return true
  })

  ipcMain.handle('pin:current', (event) => {
    const win = BrowserWindow.fromWebContents(event.sender)
    if (!win) return null
    for (const entry of state.pins.values()) {
      if (entry.win === win) {
        return { id: entry.id, dataUrl: entry.dataUrl }
      }
    }
    return null
  })

  ipcMain.handle('pin:selfId', (event) => {
    const win = BrowserWindow.fromWebContents(event.sender)
    if (!win) return ''
    for (const entry of state.pins.values()) {
      if (entry.win === win) return entry.id
    }
    return ''
  })
}

const FALLBACK_SHORTCUTS = ['CommandOrControl+Shift+X', 'CommandOrControl+Alt+S', 'F1']

function registerWithFallback(preferred) {
  if (applyShortcut(preferred)) return preferred
  for (const candidate of FALLBACK_SHORTCUTS) {
    if (candidate === preferred) continue
    if (applyShortcut(candidate)) return candidate
  }
  return null
}

function init(options = {}) {
  Object.assign(deps, options)
  // 长截图新引擎（scroll.cjs）：注入依赖，三窗口 + 拼接会话都在那边实现
  scrollEngine.attach({
    isDev,
    devUrl: DEV_URL,
    getOverlayWindow: () => state.overlay,
    focusPrev: () => {
      // 长截图工具条建好后把焦点还给截图前的应用：由 main.cjs 注入的窗口还原
      try {
        if (typeof deps.focusPrev === 'function') deps.focusPrev()
      } catch {
        /* 忽略 */
      }
    },
    getSettings: deps.getSettings,
    toast: deps.toast,
  })
  registerIpc()
  app.whenReady().then(async () => {
    const settings = await deps.getSettings()
    const preferred = settings.captureShortcut || DEFAULT_CAPTURE_SHORTCUT
    const effective = registerWithFallback(preferred)
    if (!effective) {
      deps.toast('截图快捷键注册失败，请在设置里换一个组合键', 'error')
    } else if (effective !== preferred) {
      deps.toast(`截图快捷键被占用，本次临时使用 ${effective}`)
    }
    setTimeout(() => {
      void hydrateHistory().then(() => trimHistory())
    }, 400)
  })
}

function updateShortcut(accelerator) {
  const preferred = String(accelerator || DEFAULT_CAPTURE_SHORTCUT)
  const effective = registerWithFallback(preferred)
  if (!effective) {
    deps.toast('该快捷键被系统或其他软件占用，请换一个', 'error')
    return false
  }
  if (effective !== preferred) {
    deps.toast(`该组合键被占用，已改用 ${effective}`, 'error')
    return false
  }
  return true
}

/** 当前文档路径：截图落地时用它决定保存目录（$docPath/assets 之类） */
function setContext(docPath) {
  state.contextDocPath = docPath || null
}

module.exports = { init, startCapture, updateShortcut, ocrDataUrl, setContext }
