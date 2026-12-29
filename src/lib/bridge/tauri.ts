/**
 * Tauri 运行时的最小封装。
 *
 * 刻意不依赖 `@tauri-apps/api`：只用到 invoke / 事件 / asset 协议三件事，
 * 直接走 `window.__TAURI_INTERNALS__` 少一层打包依赖，也便于在浏览器预览里优雅降级。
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

export async function invoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  const api = internals()
  if (!api?.invoke) throw new Error('当前不在 Tauri 运行环境')
  return (await api.invoke(cmd, args)) as T
}

/** 监听后端事件，返回取消监听的函数 */
export async function listen<T>(event: string, handler: (payload: T) => void): Promise<() => void> {
  const api = internals()
  if (!api?.invoke) return () => {}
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
  return `http://asset.localhost/${encodeURIComponent(normalized)}`
}
