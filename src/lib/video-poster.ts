/**
 * 视频封面抽帧：离屏 <video> 取一帧画到 canvas，返回 JPEG dataURL。
 *
 * 思路来自浏览器端抽帧的通用做法：
 * - 首帧常是黑屏 / 淡入，优先在 10% 处（最多 3 秒）取样，太暗就退到 25% / 50%；
 * - 用 requestVideoFrameCallback 等新帧真正呈现再画（Chromium 里 seeked 可能早于画面更新）；
 * - 每一步都带超时，解不了码（HEVC 等）就返回 null 交给占位图；
 * - 用完清空 src 并 load() 释放解码器，避免打开大量视频后占用硬件解码资源。
 */

const SAMPLE_WIDTH = 640

interface PosterResult {
  dataUrl: string
  width: number
  height: number
  /** 取样时间（秒），调试用 */
  at: number
}

function waitEvent(target: EventTarget, event: string, timeout: number): Promise<boolean> {
  return new Promise((resolve) => {
    let done = false
    const finish = (ok: boolean) => {
      if (done) return
      done = true
      window.clearTimeout(timer)
      target.removeEventListener(event, onEvent)
      target.removeEventListener('error', onError)
      resolve(ok)
    }
    const onEvent = () => finish(true)
    const onError = () => finish(false)
    const timer = window.setTimeout(() => finish(false), timeout)
    target.addEventListener(event, onEvent, { once: true })
    target.addEventListener('error', onError, { once: true })
  })
}

/**
 * 等下一帧画面真正呈现。
 * 先挂 requestVideoFrameCallback，但离屏、不可见的 <video> 可能永远等不到该回调（实测会超时），
 * 所以同时挂两帧 rAF 兜底：哪个先到算哪个。
 */
function nextVideoFrame(video: HTMLVideoElement, timeout = 1200): Promise<void> {
  return new Promise((resolve) => {
    const anyVideo = video as HTMLVideoElement & {
      requestVideoFrameCallback?: (cb: (now: number, metadata: unknown) => void) => number
      cancelVideoFrameCallback?: (handle: number) => void
    }
    let done = false
    let handle = 0
    let raf1 = 0
    let raf2 = 0
    const finish = () => {
      if (done) return
      done = true
      window.clearTimeout(timer)
      if (handle && anyVideo.cancelVideoFrameCallback) anyVideo.cancelVideoFrameCallback(handle)
      cancelAnimationFrame(raf1)
      cancelAnimationFrame(raf2)
      resolve()
    }
    const timer = window.setTimeout(finish, timeout)
    if (typeof anyVideo.requestVideoFrameCallback === 'function') {
      handle = anyVideo.requestVideoFrameCallback(() => finish())
    }
    raf1 = requestAnimationFrame(() => {
      raf2 = requestAnimationFrame(() => finish())
    })
  })
}

function isMostlyDark(ctx: CanvasRenderingContext2D, width: number, height: number) {
  try {
    const step = Math.max(4, Math.floor(Math.min(width, height) / 24))
    const data = ctx.getImageData(0, 0, width, height).data
    let sum = 0
    let count = 0
    for (let y = 0; y < height; y += step) {
      for (let x = 0; x < width; x += step) {
        const i = (y * width + x) * 4
        sum += 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2]
        count += 1
      }
    }
    return count > 0 && sum / count < 16
  } catch {
    return false
  }
}

function canvasToDataUrl(canvas: HTMLCanvasElement, quality: number) {
  try {
    return canvas.toDataURL('image/jpeg', quality)
  } catch {
    return ''
  }
}

/**
 * 抽取封面。失败（编码不支持 / 超时 / 音频文件）返回 null。
 * @param url 媒体地址（m-media:// 或 file://）
 */
export async function extractVideoPoster(url: string, signal?: { cancelled?: boolean }): Promise<PosterResult | null> {
  const video = document.createElement('video')
  video.muted = true
  video.playsInline = true
  video.preload = 'auto'
  // m-media:// 与页面不同源：必须走 CORS 模式（主进程协议带 Access-Control-Allow-Origin 并标了 corsEnabled），
  // 否则 drawImage 后的 canvas 被判定为跨源污染，getImageData / toDataURL 直接抛 SecurityError。
  video.crossOrigin = 'anonymous'
  video.style.cssText = 'position:fixed;left:-9999px;top:-9999px;width:1px;height:1px;opacity:0;pointer-events:none'
  document.body.appendChild(video)

  try {
    video.src = url
    const metaOk = await waitEvent(video, 'loadedmetadata', 6000)
    if (!metaOk || signal?.cancelled) return null
    if (!video.videoWidth || !video.videoHeight) return null
    if (!Number.isFinite(video.duration) || video.duration <= 0) return null

    const duration = video.duration
    const candidates = Array.from(
      new Set(
        [Math.min(3, duration * 0.1), Math.min(duration * 0.25, duration - 0.1), Math.min(duration * 0.5, duration - 0.1)]
          .map((value) => Math.max(0, Number(value.toFixed(2))))
          .filter((value) => Number.isFinite(value))
      )
    )

    const scale = Math.min(1, SAMPLE_WIDTH / video.videoWidth)
    const width = Math.max(1, Math.round(video.videoWidth * scale))
    const height = Math.max(1, Math.round(video.videoHeight * scale))
    const canvas = document.createElement('canvas')
    canvas.width = width
    canvas.height = height
    const ctx = canvas.getContext('2d', { willReadFrequently: true })
    if (!ctx) return null

    for (let index = 0; index < candidates.length; index += 1) {
      if (signal?.cancelled) return null
      const at = candidates[index]
      try {
        video.currentTime = at
      } catch {
        continue
      }
      const seeked = await waitEvent(video, 'seeked', 3500)
      if (!seeked || signal?.cancelled) continue
      await nextVideoFrame(video)
      if (signal?.cancelled) return null
      if (!video.videoWidth) continue
      ctx.drawImage(video, 0, 0, width, height)
      let dark = false
      try {
        dark = isMostlyDark(ctx, width, height)
      } catch {
        // 画布被判定污染（CORS 头缺失等）：像素读不出来，但 toDataURL 同样会抛，直接放弃
        return null
      }
      if (!dark || index === candidates.length - 1) {
        if (dark) continue
        const dataUrl = canvasToDataUrl(canvas, 0.82)
        if (!dataUrl || dataUrl.length > 900_000) return null
        return { dataUrl, width, height, at }
      }
    }
    return null
  } catch {
    return null
  } finally {
    // 释放解码器：清空 src 再 load()，并移出 DOM
    try {
      video.pause()
      video.removeAttribute('src')
      video.load()
    } catch {
      /* 忽略 */
    }
    video.remove()
  }
}

/** 封面缓存（按路径 + mtime），重复打开同一视频不重复抽帧 */
const posterCache = new Map<string, PosterResult | null>()

export async function getVideoPoster(url: string, cacheKey: string, maxEntries = 24): Promise<PosterResult | null> {
  if (posterCache.has(cacheKey)) return posterCache.get(cacheKey) ?? null
  const result = await extractVideoPoster(url)
  posterCache.set(cacheKey, result)
  // 简单 LRU 上限：超过就删最早的 key
  while (posterCache.size > maxEntries) {
    const first = posterCache.keys().next().value
    if (first === undefined) break
    posterCache.delete(first)
  }
  return result
}

export function clearPosterCache() {
  posterCache.clear()
}

export function dropPosterCache(cacheKey: string) {
  posterCache.delete(cacheKey)
}
