/**
 * 桌面桥接的 invoke / listen 最小封装（历史命名保留）。
 *
 * - Tauri 运行时：走 `window.__TAURI_INTERNALS__`。
 * - Electron 运行时：命令映射到 preload 暴露的 `window.m.capture.*`，无对应命令安全降级为 null。
 * - 浏览器预览：同样返回 null，不抛错，便于页面降级预览。
 */

interface TauriInternals {
  invoke: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>
  transformCallback: (callback: (payload: unknown) => void, once?: boolean) => number
  convertFileSrc?: (path: string, protocol?: string) => string
}

function internals(): TauriInternals | undefined {
  return (window as unknown as { __TAURI_INTERNALS__?: TauriInternals }).__TAURI_INTERNALS__
}

export const isTauri = Boolean(internals()?.invoke)

type ElectronBridge = {
  /** preload 提供的通用命令分发（Electron 下把 Tauri 命令名转给主进程处理） */
  invokeCommand?: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>
}

export async function invoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  const api = internals()
  if (api?.invoke) return (await api.invoke(cmd, args)) as T
  // Electron：统一走 preload 的命令分发（主进程按命令名处理）；未注册的命令安全降级 null
  const bridge = (window as unknown as { m?: ElectronBridge }).m
  if (bridge?.invokeCommand) {
    try {
      return (await bridge.invokeCommand(cmd, args)) as T
    } catch {
      return null as T
    }
  }
  return null as T
}

/** 监听后端事件，返回取消监听的函数 */
export async function listen<T>(event: string, handler: (payload: T) => void): Promise<() => void> {
  const api = internals()
  if (!api?.invoke) {
    // Electron：走 preload 的通用事件订阅
    const bridge = (window as unknown as { m?: { onEvent?: (e: string, cb: (p: T) => void) => () => void } }).m
    if (bridge?.onEvent) return bridge.onEvent(event, handler)
    return () => {}
  }
  const handlerId = api.transformCallback((raw: unknown) => {
    // Tauri 事件回调收到的是事件对象 { event, id, payload }（见 core.js / emit_js_script），
    // 这里统一解包成真正的 payload，避免上层拿到 undefined 字段
    if (
      raw &&
      typeof raw === 'object' &&
      typeof (raw as { event?: unknown }).event === 'string' &&
      'payload' in (raw as object)
    ) {
      handler((raw as { payload: T }).payload)
    } else {
      handler(raw as T)
    }
  }, false)
  const eventId = (await api.invoke('plugin:event|listen', {
    event,
    target: { kind: 'Any' },
    handler: handlerId,
  })) as number
  return () => {
    void api.invoke('plugin:event|unlisten', { event, eventId })
  }
}

/**
 * 本地绝对路径 → WebView2 可读的地址。
 *
 * 走 Tauri 的 asset 协议而不是 file://：asset 协议支持 Range/206，
 * `<video>` 才能拖进度条；file:// 在 WebView2 下 seekable 恒为 [0,0]。
 */
export function assetUrl(path: string): string {
  const normalized = path.replace(/\\/g, '/')
  const api = internals()
  if (api?.convertFileSrc) return api.convertFileSrc(normalized, 'asset')
  // Electron：沿用 preload 的 m-media:// 协议（视频流式读取）
  const bridge = (window as unknown as { m?: { video?: { mediaUrl?: (p: string) => string } } }).m
  if (bridge?.video?.mediaUrl) return bridge.video.mediaUrl(normalized)
  return `http://asset.localhost/${encodeURIComponent(normalized)}`
}
