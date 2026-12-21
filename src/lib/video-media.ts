/**
 * 视频查看器的媒体地址与工具函数。
 *
 * 本地视频不走 file://：Electron 下 Chromium 的媒体栈靠 Range/206 判断能否随机访问，
 * file:// 在开发态（页面源 http://localhost:5173）会被拦截，打包后也常拿不到可 seek 的响应。
 * 主进程注册了特权协议 m-media://，见 main.cjs 的 handleMediaRequest。
 */
import { VIDEO_EXT } from './file-kinds'

/** 该扩展名是否属于视频（与 file-kinds.ts 共用同一份白名单） */
export function isVideoPath(path: string) {
  const match = /(\.[^./\\]+)$/.exec(path)
  return Boolean(match && VIDEO_EXT.has(match[1].toLowerCase()))
}

export function clamp(value: number, min: number, max: number) {
  return Math.min(max, Math.max(min, value))
}

/**
 * 绝对路径 → m-media://file/<编码后的路径>。
 * 路径整体放在 pathname 里、host 固定为 file：避免 Windows 盘符（D:）被标准 scheme 拆成 host 后丢失；
 * 与 CSP 的 media-src m-media://file 对应。
 * 浏览器预览没有主进程协议，退回 file:// 方便 vite 调试。
 *
 * 编辑器里的 ProseMirror 插件（非 React 组件）也需要同步构造媒体地址，走 window.weft.video.mediaUrl
 * （由 preload.cjs 用同一套规则暴露；contextBridge 暴露的对象不可扩展，不能从渲染层再挂属性）。
 */
export function mediaUrl(path: string) {
  const normalized = path.replace(/\\/g, '/')
  if (window.weft?.isElectron) return window.weft.video?.mediaUrl(normalized) ?? `m-media://file/${normalized}`
  return `file:///${encodeURI(normalized).replace(/#/g, '%23').replace(/\?/g, '%3F')}`
}

export function formatBytes(bytes: number) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB']
  let value = bytes
  let index = 0
  while (value >= 1024 && index < units.length - 1) {
    value /= 1024
    index += 1
  }
  return `${value >= 100 || index === 0 ? Math.round(value) : value.toFixed(1)} ${units[index]}`
}

/** 秒 → mm:ss / h:mm:ss；未知或非有限值显示 --:-- */
export function formatDuration(seconds: number) {
  if (!Number.isFinite(seconds) || seconds < 0) return '--:--'
  const total = Math.floor(seconds)
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = total % 60
  const pad = (n: number) => String(n).padStart(2, '0')
  if (h > 0) return `${h}:${pad(m)}:${pad(s)}`
  return `${pad(m)}:${pad(s)}`
}

/** 取扩展名（小写，不带点） */
export function extOf(path: string) {
  const match = /\.([A-Za-z0-9]+)$/.exec(path)
  return match ? match[1].toLowerCase() : ''
}

/** 常见格式的中文名，底栏展示用 */
export function formatLabel(ext: string) {
  switch (ext) {
    case 'mp4':
      return 'MP4'
    case 'm4v':
      return 'M4V'
    case 'webm':
      return 'WebM'
    case 'mov':
      return 'MOV'
    case 'ogv':
      return 'OGV'
    default:
      return ext.toUpperCase()
  }
}

/** 倍速档位（0.25 慢放查细节，3 倍速略过过程） */
export const PLAYBACK_RATES = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 2, 3] as const

export function nextRate(current: number) {
  const index = PLAYBACK_RATES.indexOf(current as (typeof PLAYBACK_RATES)[number])
  if (index < 0) return 1
  return PLAYBACK_RATES[(index + 1) % PLAYBACK_RATES.length]
}

/**
 * 让 <video> 在缺容器时长（MediaRecorder 用 timeslice 录出的 WebM 常见，duration === Infinity）时
 * 尽快解出真实时长并回到开头。只是预览层的兜底，不修复文件本身。
 */
export function probeUnknownDuration(video: HTMLVideoElement): Promise<number> {
  return new Promise((resolve) => {
    if (!video.duration || Number.isFinite(video.duration)) {
      resolve(Number.isFinite(video.duration) ? video.duration : 0)
      return
    }
    let settled = false
    const finish = () => {
      if (settled) return
      settled = true
      window.clearTimeout(timeout)
      video.removeEventListener('durationchange', onChange)
      video.removeEventListener('timeupdate', onChange)
      try {
        video.currentTime = 0
      } catch {
        /* 某些容器解出时长后仍不可 seek */
      }
      resolve(Number.isFinite(video.duration) ? video.duration : 0)
    }
    const onChange = () => {
      if (Number.isFinite(video.duration) && video.duration > 0) finish()
    }
    const timeout = window.setTimeout(finish, 3000)
    video.addEventListener('durationchange', onChange)
    video.addEventListener('timeupdate', onChange)
    try {
      // 跳到极远处迫使浏览器扫描整段数据以计算总时长
      video.currentTime = 1e101
    } catch {
      finish()
    }
  })
}

/** 视频全屏（让容器而不是整个页面进全屏，控件仍可用） */
export function requestFullscreen(element: HTMLElement) {
  const el = element as HTMLElement & { webkitRequestFullscreen?: () => void }
  try {
    if (el.requestFullscreen) void el.requestFullscreen().catch(() => {})
    else el.webkitRequestFullscreen?.()
  } catch {
    /* 用户拒绝或无权限 */
  }
}

export function exitFullscreen() {
  const doc = document as Document & { webkitFullscreenElement?: Element; webkitExitFullscreen?: () => void }
  try {
    if (doc.exitFullscreen && doc.fullscreenElement) void doc.exitFullscreen().catch(() => {})
    else if (doc.webkitFullscreenElement) doc.webkitExitFullscreen?.()
  } catch {
    /* 忽略 */
  }
}

export function isFullscreenElement(element: HTMLElement | null) {
  if (!element) return false
  const doc = document as Document & { webkitFullscreenElement?: Element }
  return document.fullscreenElement === element || doc.webkitFullscreenElement === element
}

/** 简单防抖 */
export function debounce<A extends unknown[]>(fn: (...args: A) => void, wait: number) {
  let timer = 0
  const wrapped = (...args: A) => {
    window.clearTimeout(timer)
    timer = window.setTimeout(() => fn(...args), wait)
  }
  wrapped.cancel = () => window.clearTimeout(timer)
  return wrapped as ((...args: A) => void) & { cancel: () => void }
}

/** 读 <video> 末尾的 MediaError，转成对用户有用的中文说明（remote=true 时按在线链接场景解释） */
export function describeMediaError(video: HTMLVideoElement | null, path: string, remote = false): string {
  const err = video?.error
  const code = err?.code
  const ext = extOf(path.split(/[?#]/)[0])
  if (remote) {
    if (ext === 'm3u8') return '暂不支持 m3u8 流媒体链接，请改用 mp4 / webm 等视频文件或直链。'
    if (['html', 'htm', 'php', 'asp', 'aspx', 'jsp'].includes(ext)) {
      return '这是网页链接，不是视频直链：请填写以 .mp4 / .webm 等结尾的视频文件地址。'
    }
    if (code === 1) return '视频加载被中止。'
    if (code === 2) {
      return '无法加载这个在线视频：链接可能已失效、服务器拒绝访问（403 防盗链 / 需要登录 / 跨域限制），或当前网络不可用。'
    }
    if (code === 3) return '在线视频解码失败：编码不受支持，或服务器返回的不是完整的视频流。'
    return '无法播放这个在线视频：服务器可能返回的不是视频文件（比如网页链接）、需要登录或防盗链，也可能是编码不受支持（如 H.265 / AV1）。'
  }
  const generic = '无法播放这个视频。文件可能已损坏、编码不受支持（如 H.265 / AV1），或容器格式无法解码。'
  if (code === 1) return '视频加载被中止。'
  if (code === 2) return '读取视频时网络或磁盘出错。文件可能已被移动、删除，或正被其他程序占用。'
  if (code === 3) return '视频解码失败：编码不受支持或文件已损坏。'
  if (code === 4) {
    if (ext === 'mov' || ext === 'mp4' || ext === 'm4v') {
      return `无法播放这个 ${ext.toUpperCase()}。可能是 H.265 / HEVC 编码或手机拍摄的高码率格式，请尝试用系统播放器打开。`
    }
    if (ext === 'webm') return '无法播放这个 WebM。可能是 VP8 / VP9 / AV1 之外不支持的编码，或文件尚未写完。'
    return '无法播放这个视频。文件可能已损坏、编码不受支持（如 H.265 / AV1），或容器格式无法解码。'
  }
  return generic
}

/** 画面缩放档位：1 为适应窗口（contain），>1 逐级放大，配合拖拽平移 */
export const ZOOM_STEPS = [1, 1.25, 1.5, 2, 3] as const

export function nextZoom(current: number, direction: 1 | -1) {
  const index = ZOOM_STEPS.findIndex((step) => step >= current - 0.01)
  const safe = index < 0 ? ZOOM_STEPS.length - 1 : index
  return ZOOM_STEPS[clamp(safe + direction, 0, ZOOM_STEPS.length - 1)]
}

/**
 * 截取当前视频帧为 PNG dataURL。
 * 用临时 canvas：video 走 m-media://（带 ACAO + corsEnabled），不会污染画布。
 */
export function captureVideoFrame(video: HTMLVideoElement): string | null {
  try {
    const w = video.videoWidth
    const h = video.videoHeight
    if (!w || !h) return null
    const scale = Math.min(1, 1920 / w)
    const canvas = document.createElement('canvas')
    canvas.width = Math.round(w * scale)
    canvas.height = Math.round(h * scale)
    const ctx = canvas.getContext('2d')
    if (!ctx) return null
    ctx.drawImage(video, 0, 0, canvas.width, canvas.height)
    return canvas.toDataURL('image/png')
  } catch {
    return null
  }
}

/** 给文件名加时间戳后缀，用于截图 */
export function stampName(name: string) {
  const base = name.replace(/\.[^.]+$/, '')
  const d = new Date()
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${base}-${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`
}
