/**
 * 把 Tauri 命令包装成与旧 Electron preload 完全一致的 `window.m`。
 *
 * 前端 46 个文件、120 余处调用点都按 `MBridge` 形状写，只要这里形状不变，
 * 业务代码一行都不用改 —— 这是整个迁移最省力的地方。
 */

import type { CaptureHistorySnapshot, CaptureSession, FileNode, ScrollMeta, Settings, MBridge } from '../../types'
import { assetUrl, invoke, listen } from './tauri'

/** 命令失败时回落到空值，避免某个模块出问题把整个界面拖崩 */
async function soft<T>(
  cmd: string,
  args: Record<string, unknown> | undefined,
  fallback: T
): Promise<T> {
  try {
    return await invoke<T>(cmd, args)
  } catch (error) {
    console.warn(`[m] ${cmd} 调用失败`, error)
    return fallback
  }
}

function subscribe<T>(event: string, cb: (payload: T) => void): () => void {
  let off = () => {}
  void listen<T>(event, cb).then((unlisten) => (off = unlisten))
  return () => off()
}

export function createMBridge(): MBridge {
  return {
    // 语义是「有原生外壳」而不是「真的是 Electron」：前端的 isDesktop 与 mediaUrl 都读它
    isElectron: true,
    video: { mediaUrl: (absolutePath: string) => assetUrl(absolutePath) },
    platform: 'win32',

    window: {
      minimize: () => soft('window_minimize', {}, undefined),
      maximize: () => soft('window_maximize', {}, false),
      close: () => soft('window_close', {}, undefined),
      isMaximized: () => soft('window_is_maximized', {}, false),
      openNew: () => soft('window_new', {}, false),
      onMaximized: (cb) => subscribe<boolean>('window:maximized', cb),
    },

    app: {
      info: () =>
        soft('app_info', {}, { version: '0.2.0', platform: 'win32', electron: '-', userData: '' }),
      nativeTheme: () => soft('app_native_theme', {}, false),
      openExternal: (url) => soft('app_open_external', { url }, false),
      defaultApps: () => soft('app_default_apps', {}, false),
      takeOpenFile: () => soft<string | null>('app_take_open_file', {}, null),
      onOpenFile: (cb) => subscribe<string>('app:open-file', cb),
      openFolderInNewWindow: (folder) => soft('app_open_folder_new_window', { folder }, false),
      onOpenFolder: (cb) => subscribe<string>('app:open-folder', cb),
      log: (message) => soft('app_log', { message }, undefined),
    },

    settings: {
      get: () => invoke<Settings>('settings_get'),
      set: (patch) => invoke<Settings>('settings_set', { patch }),
    },

    clipboard: {
      readText: () => soft('clipboard_read_text', {}, ''),
      writeText: (text) => soft('clipboard_write_text', { text }, false),
    },

    editor: {
      onAction: (cb) => subscribe<{ action: string; payload?: unknown }>('editor:action', cb),
      // 页面自己画菜单时让开系统菜单这一次；同步接口，丢了也不影响功能
      claimContextMenu: () => {
        void soft('editor_claim_context', {}, undefined)
      },
      role: (name) => soft('editor_role', { role: name }, false),
      copyState: (has) => {
        void soft('editor_copy_state', { has }, undefined)
      },
    },

    file: {
      /**
       * Tauri 的 WebView2 里拿不到 File 的真实路径（`webUtils.getPathForFile` 没有等价物），
       * 拖入图片/视频仍可按内容处理；只有「插入本地文件链接」这类需要路径的场景会退化。
       */
      pathForFile: () => '',
      isInside: (dir, target) => soft('file_is_inside', { dir, target }, false),
      pathForDoc: (docPath, absolute) =>
        soft('file_path_for_doc', { docPath, absolute }, absolute.replace(/\\/g, '/')),
    },

    dialog: {
      openFolder: () => soft<string | null>('dialog_open_folder', {}, null),
      openFile: () => soft<string[]>('dialog_open_file', {}, []),
      saveAs: (options) => soft<string | null>('dialog_save_as', { options }, null),
      pickDir: () => soft<string | null>('dialog_pick_dir', {}, null),
    },

    fs: {
      readTree: (root, maxDepth, remember) =>
        invoke<FileNode>('fs_read_tree', { root, maxDepth, remember }),
      readFile: (file) =>
        invoke<{ path: string; content: string; mtime: number; image?: boolean; video?: boolean }>(
          'fs_read_file',
          { file }
        ),
      imageInfo: (file) =>
        invoke<{ path: string; size: number; mtime: number }>('fs_image_info', { file }),
      videoInfo: (file) =>
        invoke<{ path: string; size: number; mtime: number }>('fs_video_info', { file }),
      writeFile: async (file, content) => {
        const stat = await invoke<{ mtime: number }>('fs_write_file', { file, content })
        return { path: file, mtime: stat.mtime }
      },
      createFile: (file, content) => invoke<string>('fs_create_file', { file, content }),
      createFolder: (dir) => invoke<string>('fs_create_folder', { dir }),
      rename: (from, to) => invoke<string>('fs_rename', { from, to }),
      remove: (target) => soft('fs_remove', { target }, false),
      exists: (target) => soft('fs_exists', { target }, false),
      stat: (target) =>
        invoke<{ size: number; mtime: number; isDir: boolean }>('fs_stat', { target }),
      showInFolder: (target) => soft('fs_show_in_folder', { target }, false),
      openPath: (target) => soft('fs_open_path', { target }, false),
      saveImage: (docPath, dataUrl, name) =>
        invoke<string>('fs_save_image', { docPath, dataUrl, name }),
      readBase64: (target) => invoke<string>('fs_read_base64', { target }),
      search: (root, query) => soft('fs_search', { root, query }, []),
      watch: (root) => soft('fs_watch', { root }, false),
      onChanged: (cb) => subscribe<{ root: string; name: string }>('fs:changed', cb),
    },

    export: {
      pdf: (html, filePath) => invoke<string>('export_pdf', { html, filePath }),
      pdfWindow: (filePath) => invoke<string>('export_pdf_window', { filePath }),
      writeText: (filePath, content) => invoke<string>('export_write_text', { filePath, content }),
      writeBase64: (filePath, base64) => invoke<string>('export_write_base64', { filePath, base64 }),
    },

    capture: {
      warm: () => soft('capture_warm', {}, false),
      start: () => soft('capture_start', {}, false),
      peek: () => soft('capture_peek', {}, false),
      unpeek: () => soft('capture_unpeek', {}, false),
      refresh: () => soft<CaptureSession | null>('capture_refresh', {}, null),
      session: () => soft<CaptureSession | null>('capture_session', {}, null),
      frame: (id) => soft<ArrayBuffer | null>('capture_frame_raw', { id }, null),
      cursorPos: () => soft<{ x: number; y: number } | null>('capture_cursor_pos', {}, null),
      ready: () => soft('capture_ready', {}, false),
      close: () => soft('capture_close', {}, false),
      save: (payload) => invoke<string>('capture_save', { payload }),
      saveAs: (dataUrl) => soft('capture_save_as', { dataUrl }, ''),
      saveTo: (dataUrl, path, quality) => soft('capture_save_to', { dataUrl, path, quality }, ''),
      defaultSaveDir: () => soft('capture_default_save_dir', {}, ''),
      copy: (dataUrl) => soft('capture_copy', { dataUrl }, false),
      copyText: (text) => soft('clipboard_write_text', { text }, false),
      pin: (dataUrl, bounds) =>
        invoke<string | null>('capture_pin', { dataUrl, bounds }).catch((error) => {
          // 贴图失败要把真实原因带出来：之前 soft() 吞掉错误只返回 null，
          // 界面上完全看不出是解码失败还是建窗失败。
          const message =
            typeof error === 'string'
              ? error
              : error instanceof Error
                ? error.message
                : JSON.stringify(error)
          console.warn('[m] capture_pin 调用失败', error)
          void soft('app_log', { message: `capture_pin 失败 — ${message}` }, undefined)
          throw new Error(message)
        }),
      ocr: (dataUrl) => soft('capture_ocr', { dataUrl }, ''),
      ocrDetail: (dataUrl) => soft('capture_ocr_detail', { dataUrl }, { text: '', lines: [] }),
      prepareCopy: (dataUrl) =>
        soft('capture_prepare_copy', { dataUrl }, { dataUrl, paste: false, sound: false }),
      paste: () => soft('capture_paste', {}, false),
      element: (point) => soft('capture_element', { point }, []),
      regions: () => soft('capture_regions', {}, []),
      rememberRegion: (rect) => soft('capture_regions_add', { rect }, []),
      scrollLive: () => soft('capture_scroll_live', {}, false),

      // 录屏正在按新架构重写（原生抓帧 + 硬件编码），接口先保留
      recordStart: (payload) => soft('capture_record_start', { payload }, false),
      recordInfo: () => soft('capture_record_info', {}, null),
      recordPass: (pass) => {
        void soft('capture_record_pass', { pass }, undefined)
      },
      recordAudio: (on) => soft('capture_record_audio', { on }, false),
      recordSave: (payload) => soft('capture_record_save', { payload }, ''),
      recordClose: () => soft('capture_record_close', {}, false),
      recordDemoStart: (options) => soft('capture_record_demo_start', { options }, false),
      recordDemoStop: () => soft('capture_record_demo_stop', {}, false),
      onRecordDemo: (cb) =>
        subscribe<{ type: 'click'; x: number; y: number } | { type: 'key'; parts: string[] }>(
          'record:demo',
          cb
        ),

      setContext: (payload) => soft('capture_set_context', { docPath: payload.docPath }, false),
      insertText: (text) => soft('capture_insert_text', { text }, false),

      // 长截图：选区抓帧 + 拼接 + 滚动注入都在 Rust 侧，这里只转发命令
      scrollStart: (bounds) => soft('capture_scroll_start', { bounds }, false),
      scrollReady: () => soft('capture_scroll_tick', {}, false),
      scrollPause: (on = true) => soft('capture_scroll_pause', { on }, false),
      scrollResume: () => soft('capture_scroll_pause', { on: false }, false),
      scrollCancel: () => soft('capture_scroll_cancel', {}, false),
      scrollDone: async () => {
        const image = await soft<{ dataUrl: string; width: number; height: number } | null>(
          'capture_scroll_finish',
          {},
          null
        )
        return image?.dataUrl ?? ''
      },
      scrollMove: async () => null,
      scrollAuto: (on) => soft('capture_scroll_auto', { on }, false),
      scrollStep: () => soft('capture_scroll_tick', {}, false),
      scrollAxis: (axis) => soft('capture_scroll_axis', { axis }, false),
      scrollWheel: (axis, amount = 1) => soft('capture_scroll_wheel', { axis, amount }, false),
      scrollTrim: (top, bottom) => soft('capture_scroll_trim', { top, bottom }, false),
      scrollShift: (dx, dy) => soft('capture_scroll_shift', { dx, dy }, false),
      scrollPeekImage: () =>
        soft<{ dataUrl: string; width: number; height: number } | null>(
          'capture_scroll_peek_image',
          {},
          null
        ),
      scrollMeta: (light) => soft<ScrollMeta | null>('capture_scroll_meta', { light: !!light }, null),
      scrollTakeFinished: () =>
        soft<{ dataUrl: string; width: number; height: number } | null>(
          'capture_scroll_take_finished',
          {},
          null
        ),
      scrollWindow: (open, x = 0, y = 0) =>
        open
          ? soft('capture_scroll_window_open', { x, y }, false)
          : soft('capture_scroll_window_close', {}, false),
      scrollMaskOpen: (x, y, width, height, sx, sy, sw, sh) =>
        soft('capture_scroll_mask_open', { x, y, width, height, sx, sy, sw, sh }, false),
      scrollPreviewOpen: (x, y, width, height) =>
        soft('capture_scroll_preview_open', { x, y, width, height }, false),
      onScrollFinish: (cb) => subscribe<{ dataUrl: string }>('scroll:finish', cb),
      onScrollCancel: (cb) => subscribe('scroll:cancel', () => cb()),
      onScrollAction: (cb) => subscribe<{ action: string }>('scroll:action', cb),
      onScrollHotkey: (cb) => subscribe<{ key: string }>('scroll:hotkey', cb),
      scrollRefocus: () => soft('capture_scroll_refocus', {}, false),
      /** 新一轮截图开始（后端在复用覆盖层窗口时发，不再整页重载） */
      onBegin: (cb: () => void) => subscribe('capture:begin', () => cb()),
      onClear: (cb: () => void) => subscribe('capture:clear', () => cb()),
      editImage: async () => false,
      takeEdit: async () => null,
      setScrollInteractive: (on) => {
        // 长截图期间让覆盖层穿透鼠标，滚轮才能落到下面要滚动的窗口
        void soft('capture_scroll_set_pass', { pass: on }, false)
      },
      setScrollKeys: async () => false,
      onScrollFrame: () => () => {},
      onScrollMeta: (cb) => subscribe('scroll:meta', cb),
      onScrollFlags: () => () => {},
      onScrollCrop: () => () => {},
      onScrollCmd: () => () => {},

      history: () => soft('capture_history', {}, []),
      historyGet: (id) => soft('capture_history_get', { id }, ''),
      historyAdd: async (payload) => {
        await soft('capture_history_add', { payload }, null)
        return true
      },
      historySnapshot: (id) =>
        soft<CaptureHistorySnapshot | null>('capture_history_snapshot', { id }, null),
      historyCopy: (id) => soft('capture_history_copy', { id }, ''),
      historyPin: (id) => soft<string | null>('capture_history_pin', { id }, null),
      historySave: (id) => soft('capture_history_save', { id }, ''),
      historyRemove: (id) => soft('capture_history_remove', { id }, false),

      pinGet: (id) =>
        soft<{ dataUrl: string; width: number; height: number; x?: number | null; y?: number | null; through?: boolean } | null>(
          'pin_get',
          { id },
          null
        ),
      pinCurrent: () => soft<{ id: string; dataUrl: string } | null>('pin_current', {}, null),
      pinSelfId: () => soft<string>('pin_self_id', {}, ''),
      pinMenu: (id, top, locked, through, shadow, textSelectable) => soft('pin_menu', { id, top, locked, through, shadow, textSelectable }, false),
      pinClose: (id) => soft('pin_close', { id }, false),
      pinSetImage: (id, dataUrl, w, h) =>
        soft('pin_set_image', { id, dataUrl, w, h }, false),
      pinMove: (id, x, y) => soft('pin_move', { id, x, y }, false),
      pinZoom: (id, factor) => soft('pin_zoom', { id, factor }, false),
      pinResize: (id, x, y, width, height) =>
        soft('pin_resize', { id, x, y, width, height }, false),
      pinSetTop: (id, top) => soft('pin_set_top', { id, top }, false),
      pinReady: (id) => soft('pin_ready', { id }, false),
      pinSetThrough: (id, through) => soft('pin_set_through', { id, through }, false),
      onPinAction: (cb) => subscribe<{ action: string }>('pin:action', cb),
      onPinInit: (cb) => subscribe<{ id: string }>('pin:init', cb),
      onToast: (cb) => subscribe<{ text: string; kind: 'info' | 'error' }>('m:toast', cb),
      onInsertImage: (cb) => subscribe<{ url: string; alt: string }>('m:insert-image', cb),
      onInsertText: (cb) => subscribe<string>('m:insert-text', cb),
    },
  }
}
