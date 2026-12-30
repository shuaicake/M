'use strict'

const { contextBridge, ipcRenderer, webUtils } = require('electron')

const invoke = (channel, ...args) => ipcRenderer.invoke(channel, ...args)

/** 与 src/lib/video-media.ts 的 mediaUrl() 同一套规则：绝对路径 → m-media://file/<逐段编码> */
const mediaUrl = (absolutePath) => {
  const normalized = String(absolutePath || '').replace(/\\/g, '/')
  const encoded = normalized
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/')
  return `m-media://file/${encoded}`
}

contextBridge.exposeInMainWorld('m', {
  isElectron: true,
  /** 通用命令分发：前端把 Tauri 风格命令名交给主进程处理（滚动截图等新协议） */
  invokeCommand: (cmd, args) => invoke('m:cmd', cmd, args),
  /** 通用事件订阅：前端 listen(event, cb) 在 Electron 下走这里 */
  onEvent: (event, cb) => {
    const handler = (_e, payload) => cb(payload)
    ipcRenderer.on(event, handler)
    return () => ipcRenderer.removeListener(event, handler)
  },
  /** 视频媒体地址构造：给 ProseMirror 插件等非 React 模块同步调用 */
  video: {
    mediaUrl,
  },
  platform: process.platform,
  window: {
    minimize: () => invoke('window:minimize'),
    maximize: () => invoke('window:maximize'),
    close: () => invoke('window:close'),
    isMaximized: () => invoke('window:isMaximized'),
    openNew: () => invoke('window:new'),
    onMaximized: (cb) => {
      const handler = (_e, value) => cb(value)
      ipcRenderer.on('window:maximized', handler)
      return () => ipcRenderer.removeListener('window:maximized', handler)
    },
  },
  app: {
    info: () => invoke('app:info'),
    log: (message) => invoke('m:cmd', 'log', { message: String(message ?? '') }),
    nativeTheme: () => invoke('native:theme'),
    openExternal: (url) => invoke('shell:openExternal', url),
    defaultApps: () => invoke('app:defaultApps'),
    takeOpenFile: () => invoke('app:takeOpenFile'),
    onOpenFile: (cb) => {
      const handler = (_e, file) => cb(file)
      ipcRenderer.on('app:open-file', handler)
      return () => ipcRenderer.removeListener('app:open-file', handler)
    },
    openFolderInNewWindow: (folder) => invoke('app:open-folder-new-window', folder),
    onOpenFolder: (cb) => {
      const handler = (_e, folder) => cb(folder)
      ipcRenderer.on('app:open-folder', handler)
      return () => ipcRenderer.removeListener('app:open-folder', handler)
    },
  },
  settings: {
    get: () => invoke('settings:get'),
    set: (patch) => invoke('settings:set', patch),
  },
  clipboard: {
    readText: () => invoke('clipboard:readText'),
    writeText: (text) => invoke('clipboard:writeText', text),
  },
  editor: {
    onAction: (cb) => {
      const handler = (_e, payload) => cb(payload)
      ipcRenderer.on('editor:action', handler)
      return () => ipcRenderer.removeListener('editor:action', handler)
    },
    claimContextMenu: () => ipcRenderer.sendSync('editor:context-flag'),
    role: (name) => invoke('editor:role', name),
    copyState: (has) => ipcRenderer.send('editor:copy-state', !!has),
  },
  file: {
    /**
     * 系统拖进来的 File 对象拿真实路径。
     * Electron 32 起 `File.path` 被移除，官方推荐 webUtils.getPathForFile；
     * 拿不到（比如剪贴板来的 File）时返回空串，调用方跳过即可。
     */
    pathForFile: (file) => {
      try {
        return webUtils.getPathForFile(file) || ''
      } catch {
        return ''
      }
    },
    /** 判断绝对路径是否在某个目录（或其子目录）内；用于决定嵌入视频写相对还是绝对路径 */
    isInside: (dir, target) => invoke('file:isInside', dir, target),
    /** 绝对路径 → 写进 Markdown 的路径（文档目录内相对、目录外绝对；永不复制文件） */
    pathForDoc: (docPath, absolute) => invoke('file:pathForDoc', docPath, absolute),
  },
  dialog: {
    openFolder: () => invoke('dialog:openFolder'),
    openFile: () => invoke('dialog:openFile'),
    saveAs: (options) => invoke('dialog:saveAs', options),
    pickDir: () => invoke('dialog:pickDir'),
  },
  fs: {
    readTree: (root, maxDepth, remember) => invoke('fs:readTree', root, maxDepth, remember),
    readFile: (file) => invoke('fs:readFile', file),
    imageInfo: (file) => invoke('fs:imageInfo', file),
    videoInfo: (file) => invoke('fs:videoInfo', file),
    writeFile: (file, content) => invoke('fs:writeFile', file, content),
    createFile: (file, content) => invoke('fs:createFile', file, content),
    createFolder: (dir) => invoke('fs:createFolder', dir),
    rename: (from, to) => invoke('fs:rename', from, to),
    remove: (target) => invoke('fs:remove', target),
    exists: (target) => invoke('fs:exists', target),
    stat: (target) => invoke('fs:stat', target),
    showInFolder: (target) => invoke('fs:showInFolder', target),
    openPath: (target) => invoke('fs:openPath', target),
    saveImage: (docPath, dataUrl, name) => invoke('fs:saveImage', docPath, dataUrl, name),
    readBase64: (target) => invoke('fs:readBase64', target),
    search: (root, query) => invoke('fs:search', root, query),
    watch: (root) => invoke('fs:watch', root),
    onChanged: (cb) => {
      const handler = (_e, payload) => cb(payload)
      ipcRenderer.on('fs:changed', handler)
      return () => ipcRenderer.removeListener('fs:changed', handler)
    },
  },
  export: {
    pdf: (html, filePath) => invoke('export:pdf', html, filePath),
    pdfWindow: (filePath) => invoke('export:pdfWindow', filePath),
    writeText: (filePath, content) => invoke('export:writeText', filePath, content),
    writeBase64: (filePath, base64) => invoke('export:writeBase64', filePath, base64),
  },
  capture: {
    warm: () => invoke('capture:warm'),
    start: () => invoke('capture:start'),
    peek: () => invoke('capture:peek'),
    unpeek: () => invoke('capture:unpeek'),
    refresh: () => invoke('capture:refresh'),
    session: () => invoke('capture:session'),
    frame: (id) => invoke('capture:frame', id),
    cursorPos: () => invoke('capture:cursorPos'),
    ready: () => invoke('capture:ready'),
    close: () => invoke('capture:close'),
    save: (payload) => invoke('capture:save', payload),
    saveAs: (dataUrl) => invoke('capture:saveAs', dataUrl),
    saveTo: (dataUrl, path, quality) => invoke('capture:saveTo', dataUrl, path, quality),
    defaultSaveDir: () => invoke('capture:defaultSaveDir'),
    copy: (dataUrl) => invoke('capture:copy', dataUrl),
    copyText: (text) => invoke('capture:copyText', text),
    pin: (dataUrl, bounds) => invoke('capture:pin', dataUrl, bounds),
    ocr: (dataUrl) => invoke('capture:ocr', dataUrl),
    ocrDetail: (dataUrl) => invoke('capture:ocrDetail', dataUrl),
    prepareCopy: (dataUrl) => invoke('capture:prepareCopy', dataUrl),
    paste: () => invoke('capture:paste'),
    element: (point) => invoke('capture:element', point),
    regions: () => invoke('capture:regions'),
    rememberRegion: (rect) => invoke('capture:regions:add', rect),
    scrollLive: (on) => invoke('capture:scroll:live', !!on),
    recordStart: (payload) => invoke('capture:record:start', payload),
    recordInfo: () => invoke('capture:record:info'),
    recordPass: (pass) => ipcRenderer.send('capture:record:pass', !!pass),
    recordAudio: (on) => invoke('capture:record:audio', !!on),
    recordSave: (payload) => invoke('capture:record:save', payload),
    recordClose: () => invoke('capture:record:close'),
    recordDemoStart: (options) => invoke('capture:record:demo:start', options),
    recordDemoStop: () => invoke('capture:record:demo:stop'),
    onRecordDemo: (cb) => {
      const handler = (_e, payload) => cb(payload)
      ipcRenderer.on('record:demo', handler)
      return () => ipcRenderer.removeListener('record:demo', handler)
    },
    setContext: (payload) => invoke('capture:context', payload),
    insertText: (text) => invoke('capture:insertText', text),
    scrollStart: (bounds) => invoke('capture:scroll:start', bounds),
    scrollReady: () => invoke('capture:scroll:ready'),
    scrollPause: () => invoke('capture:scroll:pause'),
    scrollResume: () => invoke('capture:scroll:resume'),
    scrollCancel: () => invoke('capture:scroll:cancel'),
    scrollDone: (dataUrl, options) => invoke('capture:scroll:done', dataUrl, options),
    scrollMove: (bounds) => invoke('capture:scroll:move', bounds),
    scrollAuto: (on) => invoke('capture:scroll:auto', on),
    scrollStep: () => invoke('capture:scroll:step'),
    scrollAxis: (axis) => invoke('capture:scroll:axis', axis),
    scrollWheel: (axis, amount = 1) => invoke('capture:scroll:wheel', axis, amount),
    scrollTrim: (top, bottom) => invoke('capture:scroll:trim', top, bottom),
    scrollShift: (dx, dy) => invoke('capture:scroll:shift', dx, dy),
    scrollPeekImage: () => invoke('capture:scroll:peekImage'),
    scrollMeta: (light) => invoke('capture:scroll:meta', light),
    scrollTakeFinished: () => invoke('capture:scroll:takeFinished'),
    scrollWindow: (open, x = 0, y = 0) => invoke('capture:scroll:window', open, x, y),
    scrollMaskOpen: (x, y, width, height, sx, sy, sw, sh) =>
      invoke('capture:scroll:maskOpen', x, y, width, height, sx, sy, sw, sh),
    scrollPreviewOpen: (x, y, width, height) => invoke('capture:scroll:previewOpen', x, y, width, height),
    onScrollFinish: (cb) => {
      const handler = (_e, payload) => cb(payload)
      ipcRenderer.on('scroll:finish', handler)
      return () => ipcRenderer.removeListener('scroll:finish', handler)
    },
    onScrollCancel: (cb) => {
      const handler = () => cb()
      ipcRenderer.on('scroll:cancel', handler)
      return () => ipcRenderer.removeListener('scroll:cancel', handler)
    },
    onScrollAction: (cb) => {
      const handler = (_e, payload) => cb(payload)
      ipcRenderer.on('scroll:action', handler)
      return () => ipcRenderer.removeListener('scroll:action', handler)
    },
    onScrollHotkey: (cb) => {
      const handler = (_e, payload) => cb(payload)
      ipcRenderer.on('scroll:hotkey', handler)
      return () => ipcRenderer.removeListener('scroll:hotkey', handler)
    },
    scrollRefocus: () => invoke('capture:scroll:refocus'),
    onBegin: (cb) => {
      const handler = () => cb()
      ipcRenderer.on('capture:begin', handler)
      return () => ipcRenderer.removeListener('capture:begin', handler)
    },
    onClear: (cb) => {
      const handler = () => cb()
      ipcRenderer.on('capture:clear', handler)
      return () => ipcRenderer.removeListener('capture:clear', handler)
    },
    editImage: (dataUrl, bounds) => invoke('capture:edit', dataUrl, bounds),
    takeEdit: () => invoke('capture:edit:take'),
    setScrollInteractive: (on) => ipcRenderer.send('capture:scroll:interactive', !!on),
    setScrollKeys: (on) => invoke('capture:scroll:keys', !!on),
    onScrollFrame: (cb) => {
      const handler = (_e, frame) => cb(frame)
      ipcRenderer.on('capture:scroll:frame', handler)
      return () => ipcRenderer.removeListener('capture:scroll:frame', handler)
    },
    onScrollMeta: (cb) => {
      const handler = (_e, meta) => cb(meta)
      ipcRenderer.on('capture:scroll:meta', handler)
      return () => ipcRenderer.removeListener('capture:scroll:meta', handler)
    },
    onScrollFlags: (cb) => {
      const handler = (_e, flags) => cb(flags)
      ipcRenderer.on('capture:scroll:flags', handler)
      return () => ipcRenderer.removeListener('capture:scroll:flags', handler)
    },
    onScrollCrop: (cb) => {
      const handler = (_e, which) => cb(which)
      ipcRenderer.on('capture:scroll:crop', handler)
      return () => ipcRenderer.removeListener('capture:scroll:crop', handler)
    },
    onScrollCmd: (cb) => {
      const handler = (_e, cmd) => cb(cmd)
      ipcRenderer.on('capture:scroll:cmd', handler)
      return () => ipcRenderer.removeListener('capture:scroll:cmd', handler)
    },
    history: () => invoke('capture:history'),
    historyGet: (id) => invoke('capture:history:get', id),
    historyAdd: (payload) => invoke('capture:history:add', payload),
    historySnapshot: (id) => invoke('capture:history:snapshot', id),
    historyCopy: (id) => invoke('capture:history:copy', id),
    historyPin: (id) => invoke('capture:history:pin', id),
    historySave: (id) => invoke('capture:history:save', id),
    historyRemove: (id) => invoke('capture:history:remove', id),
    pinGet: (id) => invoke('pin:get', id),
    pinMenu: (id) => invoke('pin:menu', id),
    pinClose: (id) => invoke('pin:close', id),
    pinSetImage: (id, dataUrl, w, h) => invoke('pin:setImage', id, dataUrl, w, h),
    pinMove: (id, x, y) => invoke('pin:move', id, x, y),
    pinZoom: (id, factor) => invoke('pin:zoom', id, factor),
    pinResize: (id, x, y, width, height) => invoke('pin:resize', id, x, y, width, height),
    pinSetTop: (id, top) => invoke('pin:setTop', id, top),
    pinReady: (id) => invoke('pin:ready', id),
    pinSetThrough: (id, through) => invoke('pin:setThrough', id, through),
    pinCurrent: () => invoke('pin:current'),
    pinSelfId: () => invoke('pin:selfId'),
    onPinAction: (cb) => {
      const handler = (_e, payload) => cb(payload)
      ipcRenderer.on('pin:action', handler)
      return () => ipcRenderer.removeListener('pin:action', handler)
    },
    onPinInit: (cb) => {
      const handler = (_e, payload) => cb(payload)
      ipcRenderer.on('pin:init', handler)
      return () => ipcRenderer.removeListener('pin:init', handler)
    },
    onToast: (cb) => {
      const handler = (_e, payload) => cb(payload)
      ipcRenderer.on('weft:toast', handler)
      return () => ipcRenderer.removeListener('weft:toast', handler)
    },
    onInsertImage: (cb) => {
      const handler = (_e, payload) => cb(payload)
      ipcRenderer.on('weft:insert-image', handler)
      return () => ipcRenderer.removeListener('weft:insert-image', handler)
    },
    onInsertText: (cb) => {
      const handler = (_e, payload) => cb(payload)
      ipcRenderer.on('weft:insert-text', handler)
      return () => ipcRenderer.removeListener('weft:insert-text', handler)
    },
  },
})
