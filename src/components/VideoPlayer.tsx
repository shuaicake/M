import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
  type RefObject,
} from 'react'
import { createPortal } from 'react-dom'
import { bridge } from '../lib/bridge'
import {
  PLAYBACK_RATES,
  ZOOM_STEPS,
  captureVideoFrame,
  clamp,
  describeMediaError,
  exitFullscreen,
  extOf,
  formatBytes,
  formatDuration,
  formatLabel,
  isFullscreenElement,
  nextZoom,
  probeUnknownDuration,
  requestFullscreen,
  stampName,
} from '../lib/video-media'
import { extractVideoPoster } from '../lib/video-poster'
import { Icon } from './Icons'

/**
 * 共用视频播放器（独立播放器标签页 + Markdown 内嵌视频共用同一套控件）。
 *
 * - 底部控制栏：进度条（悬停加粗 + 圆点 + 时间气泡，可点击/拖动/键盘）、
 *   左侧播放/下一个/时间，右侧倍速 / 截图 / 设置 / 快捷键 / 画中画 / 宽屏 / 音量 / 全屏；
 * - 弹层（倍速、设置、快捷键）锚定在触发按钮正上方，fixed 定位并按视口夹紧，不会被播放器圆角裁掉；
 * - 画面缩放（独立播放器：双击全屏、滚轮缩放、放大后拖拽平移、Z/X）；
 * - 键盘快捷键、音量与倍速记忆、封面抽帧、错误兜底、时长未知兜底。
 */

export interface PlayerIndex {
  current: number
  total: number
}

interface VideoPlayerProps {
  /** 可直接播放的媒体地址（m-media://… 或 http） */
  src: string
  name: string
  /** 本地绝对路径（用于系统播放器、设置菜单里的文件信息）；网络视频不传 */
  path?: string | null
  /** player：独立标签页，全功能；embed：Markdown 内嵌，精简控件 */
  variant?: 'player' | 'embed'
  /** 非激活标签页不挂载 <video>，切走即暂停并释放解码器 */
  active?: boolean
  /** 外部重载信号（文件被替换时递增） */
  reloadToken?: number
  /** 独立播放器：同目录视频序号与切换 */
  index?: PlayerIndex | null
  onPrev?: () => void
  onNext?: () => void
  /** 内嵌视频：在播放器标签页打开 */
  onOpenPlayer?: () => void
  onOpenInSystem?: () => void
  onReveal?: () => void
  /** 元数据就绪：把真实宽高比报给外层（内嵌视频用来定尺寸，避免信封黑边） */
  onAspect?: (aspect: number) => void
}

const VOLUME_STORE_KEY = 'weft.video.volume'
const MUTE_STORE_KEY = 'weft.video.muted'
const RATE_STORE_KEY = 'weft.video.rate'
const SEEK_STEP = 5
const SEEK_BIG_STEP = 15

function readStoredNumber(key: string, fallback: number, min = 0, max = 1) {
  try {
    const raw = window.localStorage.getItem(key)
    if (raw == null) return fallback
    const value = Number(raw)
    return Number.isFinite(value) ? clamp(value, min, max) : fallback
  } catch {
    return fallback
  }
}

function readStoredRate() {
  try {
    const stored = Number(window.localStorage.getItem(RATE_STORE_KEY))
    return (PLAYBACK_RATES as readonly number[]).includes(stored) ? stored : 1
  } catch {
    return 1
  }
}

function readStoredMuted() {
  try {
    return window.localStorage.getItem(MUTE_STORE_KEY) === '1'
  } catch {
    return false
  }
}

function formatRate(rate: number) {
  return `${Number.isInteger(rate) ? rate.toFixed(1) : rate}×`
}

interface ShortcutItem {
  keys: string
  desc: string
}

const SHORTCUTS: ShortcutItem[] = [
  { keys: '空格 / K', desc: '播放 / 暂停' },
  { keys: '← / →', desc: '快退 / 快进 5 秒（Shift 15 秒）' },
  { keys: 'J / L', desc: '快退 / 快进 10 秒' },
  { keys: '↑ / ↓', desc: '音量 +5% / −5%' },
  { keys: 'M', desc: '静音' },
  { keys: 'F', desc: '全屏' },
  { keys: 'W', desc: '宽屏（网页全屏）' },
  { keys: 'P', desc: '画中画' },
  { keys: 'R', desc: '循环播放' },
  { keys: '= / −', desc: '倍速 + / −' },
  { keys: '0', desc: '倍速还原 1×' },
  { keys: 'Z / X', desc: '画面放大 / 缩小' },
  { keys: 'C / S', desc: '截图当前帧' },
  { keys: 'Home / End', desc: '跳到开头 / 结尾' },
  { keys: '[ / ]', desc: '上一个 / 下一个视频' },
  { keys: '双击画面', desc: '全屏 / 退出全屏' },
  { keys: '滚轮', desc: '缩放画面' },
  { keys: '拖拽画面（放大时）', desc: '平移画面' },
  { keys: '?', desc: '显示 / 隐藏快捷键' },
]

/** 输入类元素里不抢键盘（SVGElement 也算 Element，别用 HTMLElement 判断） */
function isTypingTarget(target: EventTarget | null) {
  if (!(target instanceof Element)) return false
  if (target instanceof HTMLElement && target.isContentEditable) return true
  return Boolean(target.closest('input, textarea, select'))
}

function isOverlayTarget(target: EventTarget | null) {
  if (!(target instanceof Element)) return false
  return Boolean(target.closest('.vp__bar, .vp__top, .vp__error, .vp__ended, .vp-pop, .vp__hint'))
}

/** 锚定在触发按钮上方的弹层：fixed 定位、视口内夹紧，全屏时挂到全屏元素里 */
function Popover({
  anchorRef,
  portalRoot,
  className,
  onMount,
  children,
}: {
  anchorRef: RefObject<HTMLElement | null>
  portalRoot: HTMLElement | null
  className?: string
  onMount?: () => void
  children: ReactNode
}) {
  const ref = useRef<HTMLDivElement>(null)
  const [style, setStyle] = useState<CSSProperties>({ position: 'fixed', visibility: 'hidden', left: 0, top: 0 })

  useLayoutEffect(() => {
    const el = ref.current
    const anchor = anchorRef.current
    if (!el || !anchor) return
    const place = () => {
      const r = anchor.getBoundingClientRect()
      const w = el.offsetWidth
      const h = el.offsetHeight
      const margin = 8
      // 弹层要浮在整条控制栏（含进度条）上方，而不是只贴着按钮：40px ≈ 进度条 + 间距
      const gapUp = 40
      const gapDown = 10
      const left = clamp(r.right - w, margin, Math.max(margin, window.innerWidth - w - margin))
      const above = r.top - gapUp - h
      if (above >= margin) {
        setStyle({ position: 'fixed', left, bottom: window.innerHeight - r.top + gapUp, zIndex: 1400, visibility: 'visible' })
      } else {
        setStyle({ position: 'fixed', left, top: Math.min(window.innerHeight - h - margin, r.bottom + gapDown), zIndex: 1400, visibility: 'visible' })
      }
    }
    place()
    onMount?.()
    window.addEventListener('resize', place)
    return () => window.removeEventListener('resize', place)
  }, [anchorRef, onMount])

  return createPortal(
    <div ref={ref} className={`vp-pop${className ? ` ${className}` : ''}`} style={style}>
      {children}
    </div>,
    portalRoot || document.body
  )
}

export function VideoPlayer({
  src,
  name,
  path = null,
  variant = 'player',
  active = true,
  reloadToken = 0,
  index = null,
  onPrev,
  onNext,
  onOpenPlayer,
  onOpenInSystem,
  onReveal,
  onAspect,
}: VideoPlayerProps) {
  const embed = variant === 'embed'
  const [failed, setFailed] = useState(false)
  const [errorText, setErrorText] = useState('')
  const [retryCount, setRetryCount] = useState(0)
  const [poster, setPoster] = useState<string | null>(null)
  const [playing, setPlaying] = useState(false)
  const [ended, setEnded] = useState(false)
  const [rate, setRate] = useState<number>(readStoredRate)
  const [menu, setMenu] = useState<'rate' | 'setting' | 'shortcuts' | null>(null)
  const [loop, setLoop] = useState(false)
  const [muted, setMuted] = useState<boolean>(readStoredMuted)
  const [volume, setVolume] = useState<number>(() => readStoredNumber(VOLUME_STORE_KEY, 1))
  const [zoom, setZoom] = useState(1)
  const [pan, setPan] = useState<{ x: number; y: number }>({ x: 0, y: 0 })
  const [wide, setWide] = useState(false)
  const [fullscreen, setFullscreen] = useState(false)
  const [pip, setPip] = useState(false)
  const [idle, setIdle] = useState(false)
  const [warning, setWarning] = useState('')
  const [currentTime, setCurrentTime] = useState(0)
  const [duration, setDuration] = useState(0)
  const [buffered, setBuffered] = useState<Array<{ start: number; end: number }>>([])
  const [hint, setHint] = useState('')
  const [hoverRatio, setHoverRatio] = useState<number | null>(null)
  const [dragging, setDragging] = useState(false)
  const [panning, setPanning] = useState(false)
  const [videoDisabled, setVideoDisabled] = useState(false)
  const [toast, setToast] = useState('')
  const [fileSize, setFileSize] = useState(0)

  const rootRef = useRef<HTMLDivElement>(null)
  const stageRef = useRef<HTMLDivElement>(null)
  const videoRef = useRef<HTMLVideoElement>(null)
  const progressRef = useRef<HTMLDivElement>(null)
  const volumeSliderRef = useRef<HTMLDivElement>(null)
  const rateBtnRef = useRef<HTMLButtonElement>(null)
  const settingBtnRef = useRef<HTMLButtonElement>(null)
  const helpBtnRef = useRef<HTMLButtonElement>(null)
  const posterTokenRef = useRef(0)
  const hintTimerRef = useRef(0)
  const toastTimerRef = useRef(0)
  const hideTimerRef = useRef(0)
  const clickTimerRef = useRef(0)
  const panRef = useRef<{ x: number; y: number; panX: number; panY: number } | null>(null)
  const volumeDragRef = useRef(false)
  const isRemote = /^https?:\/\//i.test(src)
  const ext = extOf((path || (isRemote ? src : name)).split(/[?#]/)[0])
  const totalRetry = retryCount + reloadToken

  const showHint = useCallback((text: string) => {
    setHint(text)
    window.clearTimeout(hintTimerRef.current)
    hintTimerRef.current = window.setTimeout(() => setHint(''), 1000)
  }, [])

  const showToast = useCallback((text: string) => {
    setToast(text)
    window.clearTimeout(toastTimerRef.current)
    toastTimerRef.current = window.setTimeout(() => setToast(''), 2000)
  }, [])

  // 切换视频：重置运行态
  useEffect(() => {
    setFailed(false)
    setErrorText('')
    setPoster(null)
    setPlaying(false)
    setEnded(false)
    setCurrentTime(0)
    setDuration(0)
    setBuffered([])
    setWarning('')
    setPip(false)
    setMenu(null)
    setVideoDisabled(false)
    setZoom(1)
    setPan({ x: 0, y: 0 })
    setWide(false)
    setFileSize(0)
  }, [src, path])

  // 文件大小（设置菜单显示）
  useEffect(() => {
    if (!path || !window.weft?.fs?.videoInfo) return
    let cancelled = false
    void bridge.fs
      .videoInfo(path)
      .then((info) => {
        if (!cancelled) setFileSize(info?.size ?? 0)
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [path, totalRetry])

  // 封面抽帧（只在激活时抽；失败不影响播放）。在线视频不做抽帧：对方多数不给 CORS，
  // 抽帧会额外发一轮请求且大概率拿不到可用封面，交给 <video preload="metadata"> 自己显示首帧
  useEffect(() => {
    if (!active || isRemote) return
    const token = posterTokenRef.current + 1
    posterTokenRef.current = token
    setPoster(null)
    const url = totalRetry ? `${src}${src.includes('?') ? '&' : '?'}v=${totalRetry}` : src
    void extractVideoPoster(url).then((result) => {
      if (posterTokenRef.current !== token) return
      setPoster(result?.dataUrl ?? null)
    })
  }, [active, isRemote, src, totalRetry])

  // 全屏状态
  useEffect(() => {
    const onFsChange = () => setFullscreen(isFullscreenElement(rootRef.current))
    document.addEventListener('fullscreenchange', onFsChange)
    return () => document.removeEventListener('fullscreenchange', onFsChange)
  }, [])

  // 倍速 / 循环同步
  useEffect(() => {
    const video = videoRef.current
    if (!video) return
    video.playbackRate = rate
    video.loop = loop
  }, [rate, loop, totalRetry, src])

  // 音量记忆
  useEffect(() => {
    const video = videoRef.current
    if (video) {
      video.volume = volume
      video.muted = muted
    }
    try {
      window.localStorage.setItem(VOLUME_STORE_KEY, String(volume))
      window.localStorage.setItem(MUTE_STORE_KEY, muted ? '1' : '0')
    } catch {
      /* 忽略 */
    }
  }, [volume, muted, totalRetry, src])

  useEffect(() => {
    try {
      window.localStorage.setItem(RATE_STORE_KEY, String(rate))
    } catch {
      /* 忽略 */
    }
  }, [rate])

  // 画中画状态
  useEffect(() => {
    const video = videoRef.current
    if (!video) return
    const onEnter = () => setPip(true)
    const onLeave = () => setPip(false)
    video.addEventListener('enterpictureinpicture', onEnter)
    video.addEventListener('leavepictureinpicture', onLeave)
    return () => {
      video.removeEventListener('enterpictureinpicture', onEnter)
      video.removeEventListener('leavepictureinpicture', onLeave)
    }
  }, [totalRetry, src])

  // 全屏 / 宽屏播放时，鼠标静止 2.5 秒隐藏控制栏（内嵌模式仅全屏时隐藏）
  const autoHide = embed ? fullscreen : wide || fullscreen
  const wakeControls = useCallback(() => {
    setIdle(false)
    window.clearTimeout(hideTimerRef.current)
    hideTimerRef.current = window.setTimeout(() => {
      const video = videoRef.current
      if (autoHide && !menu && !dragging && !panning && video && !video.paused) setIdle(true)
    }, 2500)
  }, [autoHide, menu, dragging, panning])

  useEffect(() => {
    wakeControls()
  }, [wakeControls, playing, menu])

  useEffect(() => {
    if (!autoHide) setIdle(false)
  }, [autoHide])

  useEffect(
    () => () => {
      window.clearTimeout(hideTimerRef.current)
      window.clearTimeout(hintTimerRef.current)
      window.clearTimeout(toastTimerRef.current)
      window.clearTimeout(clickTimerRef.current)
    },
    []
  )

  // 弹层打开时：点击外部 / Esc 关闭
  useEffect(() => {
    if (!menu) return
    const onDown = (event: PointerEvent) => {
      const target = event.target as HTMLElement | null
      if (target?.closest('.vp-pop, .vp__pop-trigger')) return
      setMenu(null)
    }
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setMenu(null)
    }
    document.addEventListener('pointerdown', onDown, true)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('pointerdown', onDown, true)
      document.removeEventListener('keydown', onKey)
    }
  }, [menu])

  const togglePlay = useCallback(() => {
    const video = videoRef.current
    if (!video || failed) return
    if (video.paused || video.ended) void video.play().catch(() => {})
    else video.pause()
  }, [failed])

  const seekTo = useCallback(
    (time: number) => {
      const video = videoRef.current
      if (!video || failed) return
      const limit = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : time
      const next = clamp(time, 0, limit)
      try {
        video.currentTime = next
      } catch {
        /* 忽略 */
      }
      setCurrentTime(next)
      setEnded(false)
    },
    [failed]
  )

  const seekBy = useCallback(
    (delta: number) => {
      const video = videoRef.current
      if (!video || failed) return
      seekTo(video.currentTime + delta)
      showHint(`${delta > 0 ? '+' : ''}${delta}s`)
    },
    [failed, seekTo, showHint]
  )

  const applyVolume = useCallback((next: number) => {
    const value = clamp(Number(next.toFixed(2)), 0, 1)
    setVolume(value)
    if (value > 0) setMuted(false)
  }, [])

  const nudgeVolume = useCallback(
    (delta: number) => {
      const next = clamp(Number((volume + delta).toFixed(2)), 0, 1)
      applyVolume(next)
      showHint(`音量 ${Math.round(next * 100)}%`)
    },
    [volume, applyVolume, showHint]
  )

  const toggleMute = useCallback(() => {
    showHint(muted || volume <= 0 ? '取消静音' : '静音')
    setMuted((prev) => !prev)
  }, [showHint, muted, volume])

  const setRateAndHint = useCallback(
    (next: number) => {
      setRate(next)
      showHint(`倍速 ${formatRate(next)}`)
    },
    [showHint]
  )

  const cycleRate = useCallback(() => {
    const pos = (PLAYBACK_RATES as readonly number[]).indexOf(rate as (typeof PLAYBACK_RATES)[number])
    const next = pos < 0 || pos >= PLAYBACK_RATES.length - 1 ? PLAYBACK_RATES[0] : PLAYBACK_RATES[pos + 1]
    setRateAndHint(next)
  }, [rate, setRateAndHint])

  const stepRate = useCallback(
    (direction: 1 | -1) => {
      const pos = (PLAYBACK_RATES as readonly number[]).indexOf(rate as (typeof PLAYBACK_RATES)[number])
      if (pos < 0) return
      const next = PLAYBACK_RATES[clamp(pos + direction, 0, PLAYBACK_RATES.length - 1)]
      if (next !== rate) setRateAndHint(next)
    },
    [rate, setRateAndHint]
  )

  const toggleLoop = useCallback(() => {
    showHint(loop ? '关闭循环' : '循环播放')
    setLoop((prev) => !prev)
  }, [showHint, loop])

  const toggleFullscreen = useCallback(() => {
    const el = rootRef.current
    if (!el) return
    if (isFullscreenElement(el)) exitFullscreen()
    else requestFullscreen(el)
  }, [])

  const toggleWide = useCallback(() => {
    showHint(wide ? '退出宽屏' : '宽屏（网页全屏）')
    setWide((prev) => !prev)
  }, [showHint, wide])

  const togglePip = useCallback(async () => {
    const video = videoRef.current
    if (!video || failed) return
    try {
      if (document.pictureInPictureElement === video) await document.exitPictureInPicture()
      else if (document.pictureInPictureEnabled) await video.requestPictureInPicture()
      else showHint('当前环境不支持画中画')
    } catch {
      showHint('无法开启画中画')
    }
  }, [failed, showHint])

  const changeZoom = useCallback(
    (next: number, hintText?: string) => {
      if (embed) return
      const value = clamp(next, ZOOM_STEPS[0], ZOOM_STEPS[ZOOM_STEPS.length - 1])
      setZoom(value)
      if (value <= 1) setPan({ x: 0, y: 0 })
      if (hintText !== '') showHint(hintText ?? (value <= 1 ? '适应窗口' : `放大 ${Math.round(value * 100)}%`))
    },
    [embed, showHint]
  )

  const stepZoom = useCallback(
    (direction: 1 | -1) => {
      const next = nextZoom(zoom, direction)
      if (next === zoom) return
      changeZoom(next)
    },
    [changeZoom, zoom]
  )

  const screenshot = useCallback(async () => {
    const video = videoRef.current
    if (!video || failed) return
    const dataUrl = captureVideoFrame(video)
    if (!dataUrl) {
      showToast(isRemote ? '在线视频受跨域限制，无法截取画面' : '没有可截取的画面')
      return
    }
    try {
      const target = await bridge.dialog.saveAs({
        title: '保存截图',
        defaultPath: `${stampName(name)}.png`,
        filters: [{ name: 'PNG 图片', extensions: ['png'] }],
      })
      if (!target) return
      await bridge.export.writeBase64(target, dataUrl.replace(/^data:image\/png;base64,/, ''))
      showToast('已保存截图')
    } catch {
      showToast('保存截图失败')
    }
  }, [failed, name, showToast])

  const copyPath = useCallback(() => {
    if (!path) return
    void bridge.clipboard.writeText(path).then(() => showToast('已复制路径'))
  }, [path, showToast])

  const openInSystem = useCallback(() => {
    if (onOpenInSystem) onOpenInSystem()
    else if (path) void bridge.fs.openPath(path)
  }, [onOpenInSystem, path])

  const reveal = useCallback(() => {
    if (onReveal) onReveal()
    else if (path) void bridge.fs.showInFolder(path)
  }, [onReveal, path])

  const copyLink = useCallback(() => {
    void bridge.clipboard.writeText(src).then(() => showToast('已复制视频链接'))
  }, [showToast, src])

  const openInBrowser = useCallback(() => {
    void bridge.app.openExternal(src)
  }, [src])

  const canOpenSystem = Boolean(onOpenInSystem || path)
  const canReveal = Boolean(onReveal || path)

  // 键盘快捷键：焦点在播放器内生效（内嵌模式同样只在点击播放器后生效，不干扰正文输入）
  useEffect(() => {
    const root = rootRef.current
    if (!root) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey) return
      if (isTypingTarget(event.target)) return
      const key = event.key
      const lower = key.toLowerCase()
      if (key === ' ' || lower === 'k') {
        event.preventDefault()
        togglePlay()
      } else if (key === 'ArrowLeft') {
        event.preventDefault()
        seekBy(event.shiftKey ? -SEEK_BIG_STEP : -SEEK_STEP)
      } else if (key === 'ArrowRight') {
        event.preventDefault()
        seekBy(event.shiftKey ? SEEK_BIG_STEP : SEEK_STEP)
      } else if (lower === 'j') {
        event.preventDefault()
        seekBy(-10)
      } else if (lower === 'l') {
        event.preventDefault()
        seekBy(10)
      } else if (key === 'ArrowUp') {
        event.preventDefault()
        nudgeVolume(0.05)
      } else if (key === 'ArrowDown') {
        event.preventDefault()
        nudgeVolume(-0.05)
      } else if (lower === 'm') {
        event.preventDefault()
        toggleMute()
      } else if (lower === 'f') {
        event.preventDefault()
        toggleFullscreen()
      } else if (lower === 'w' && !embed) {
        event.preventDefault()
        toggleWide()
      } else if (lower === 'p' && !embed) {
        event.preventDefault()
        void togglePip()
      } else if (lower === 'r') {
        event.preventDefault()
        toggleLoop()
      } else if ((lower === 'c' || lower === 's') && !embed) {
        event.preventDefault()
        void screenshot()
      } else if (lower === 'z' && !embed) {
        event.preventDefault()
        stepZoom(1)
      } else if (lower === 'x' && !embed) {
        event.preventDefault()
        stepZoom(-1)
      } else if (key === '=' || key === '+') {
        event.preventDefault()
        cycleRate()
      } else if (key === '-') {
        event.preventDefault()
        stepRate(-1)
      } else if (key === '0') {
        event.preventDefault()
        setRateAndHint(1)
      } else if (key === 'Home') {
        event.preventDefault()
        seekTo(0)
      } else if (key === 'End') {
        event.preventDefault()
        const video = videoRef.current
        if (video && Number.isFinite(video.duration)) seekTo(video.duration)
      } else if (key === '[' && !embed) {
        event.preventDefault()
        onPrev?.()
      } else if (key === ']' && !embed) {
        event.preventDefault()
        onNext?.()
      } else if (key === '?' && !embed) {
        event.preventDefault()
        setMenu((prev) => (prev === 'shortcuts' ? null : 'shortcuts'))
      }
    }
    root.addEventListener('keydown', onKeyDown)
    return () => root.removeEventListener('keydown', onKeyDown)
  }, [
    cycleRate,
    embed,
    nudgeVolume,
    onNext,
    onPrev,
    screenshot,
    seekBy,
    seekTo,
    setRateAndHint,
    stepRate,
    stepZoom,
    toggleFullscreen,
    toggleLoop,
    toggleMute,
    togglePip,
    togglePlay,
    toggleWide,
  ])

  if (!active) return null

  /* ------------------------------ 舞台交互 ------------------------------ */

  const onStageClick = (detail: number) => {
    rootRef.current?.focus({ preventScroll: true })
    if (detail > 1) return
    window.clearTimeout(clickTimerRef.current)
    clickTimerRef.current = window.setTimeout(() => togglePlay(), 180)
  }

  // 双击画面：全屏 / 退出全屏（与 B 站等主流播放器一致）
  const onStageDoubleClick = (event: React.MouseEvent) => {
    if (isOverlayTarget(event.target)) return
    window.clearTimeout(clickTimerRef.current)
    toggleFullscreen()
  }

  // 滚轮缩放（独立播放器）：用非 passive 原生监听，避免页面跟着滚动
  useEffect(() => {
    if (embed) return
    const stage = stageRef.current
    if (!stage) return
    const onWheel = (event: WheelEvent) => {
      if (!stage.contains(event.target as Node)) return
      event.preventDefault()
      if (event.deltaY < 0) stepZoom(1)
      else if (event.deltaY > 0) stepZoom(-1)
    }
    stage.addEventListener('wheel', onWheel, { passive: false })
    return () => stage.removeEventListener('wheel', onWheel)
  }, [embed, stepZoom])

  // 放大后拖拽平移（仅独立播放器）
  const onStagePointerDown = (event: React.PointerEvent) => {
    if (embed || event.button !== 0 || zoom <= 1) return
    if (isOverlayTarget(event.target)) return
    panRef.current = { x: event.clientX, y: event.clientY, panX: pan.x, panY: pan.y }
    setPanning(true)
    try {
      ;(event.currentTarget as HTMLElement).setPointerCapture(event.pointerId)
    } catch {
      /* 忽略 */
    }
  }
  const onStagePointerMove = (event: React.PointerEvent) => {
    const state = panRef.current
    if (!state) return
    const stage = stageRef.current
    const maxX = stage ? (stage.clientWidth * (zoom - 1)) / 2 : 0
    const maxY = stage ? (stage.clientHeight * (zoom - 1)) / 2 : 0
    setPan({
      x: clamp(state.panX + (event.clientX - state.x), -maxX, maxX),
      y: clamp(state.panY + (event.clientY - state.y), -maxY, maxY),
    })
  }
  const onStagePointerUp = () => {
    if (!panRef.current) return
    panRef.current = null
    setPanning(false)
  }

  /* ------------------------------ 媒体事件 ------------------------------ */

  const onTimeUpdate = () => {
    const video = videoRef.current
    if (!video) return
    setCurrentTime(video.currentTime)
    if (Number.isFinite(video.duration) && video.duration > 0) setDuration(video.duration)
    try {
      const ranges: Array<{ start: number; end: number }> = []
      for (let i = 0; i < video.buffered.length; i += 1) {
        ranges.push({ start: video.buffered.start(i), end: video.buffered.end(i) })
      }
      setBuffered(ranges)
    } catch {
      /* 忽略 */
    }
  }

  const onLoadedMetadata = () => {
    const video = videoRef.current
    if (!video) return
    setFailed(false)
    setErrorText('')
    setWarning('')
    video.playbackRate = rate
    video.loop = loop
    video.volume = volume
    video.muted = muted
    if (video.videoWidth > 0 && video.videoHeight > 0) {
      onAspect?.(video.videoWidth / video.videoHeight)
    }
    if (video.videoWidth === 0) setVideoDisabled(true)
    if (Number.isFinite(video.duration) && video.duration > 0) {
      setDuration(video.duration)
    } else if (video.duration === Infinity) {
      setWarning('正在解析时长…')
      void probeUnknownDuration(video).then((real) => {
        setWarning('')
        if (real > 0) setDuration(real)
      })
    }
  }

  const onError = () => {
    const video = videoRef.current
    setFailed(true)
    setPlaying(false)
    const source = path || (isRemote ? src.split(/[?#]/)[0] : name)
    setErrorText(describeMediaError(video, source, isRemote))
  }

  const retry = () => {
    setFailed(false)
    setErrorText('')
    setRetryCount((n) => n + 1)
  }

  /* ------------------------------ 进度条 ------------------------------ */

  const displayDuration = duration > 0 ? duration : 0
  const progressRatio = displayDuration > 0 ? clamp(currentTime / displayDuration, 0, 1) : 0

  const ratioFromPointer = (clientX: number) => {
    const bar = progressRef.current
    if (!bar) return 0
    const rect = bar.getBoundingClientRect()
    return clamp((clientX - rect.left) / Math.max(1, rect.width), 0, 1)
  }
  const onProgressPointerDown = (event: React.PointerEvent) => {
    if (failed || displayDuration <= 0 || event.button !== 0) return
    event.preventDefault()
    try {
      ;(event.currentTarget as HTMLElement).setPointerCapture(event.pointerId)
    } catch {
      /* 忽略 */
    }
    const ratio = ratioFromPointer(event.clientX)
    setDragging(true)
    setHoverRatio(ratio)
    seekTo(ratio * displayDuration)
  }
  const onProgressPointerMove = (event: React.PointerEvent) => {
    if (displayDuration <= 0) return
    const ratio = ratioFromPointer(event.clientX)
    setHoverRatio(ratio)
    if (dragging) seekTo(ratio * displayDuration)
  }
  const onProgressPointerUp = (event: React.PointerEvent) => {
    try {
      if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId)
      }
    } catch {
      /* 忽略 */
    }
    setDragging(false)
  }

  /* ------------------------------ 音量滑条 ------------------------------ */

  const volumeRatio = muted ? 0 : volume
  const volumeFromPointer = (clientY: number) => {
    const slider = volumeSliderRef.current
    if (!slider) return volume
    const rect = slider.getBoundingClientRect()
    return clamp(1 - (clientY - rect.top) / Math.max(1, rect.height), 0, 1)
  }
  const onVolumePointerDown = (event: React.PointerEvent) => {
    if (event.button !== 0) return
    event.preventDefault()
    volumeDragRef.current = true
    try {
      ;(event.currentTarget as HTMLElement).setPointerCapture(event.pointerId)
    } catch {
      /* 忽略 */
    }
    applyVolume(volumeFromPointer(event.clientY))
  }
  const onVolumePointerMove = (event: React.PointerEvent) => {
    if (!volumeDragRef.current) return
    applyVolume(volumeFromPointer(event.clientY))
  }
  const onVolumePointerUp = () => {
    volumeDragRef.current = false
  }

  /* ------------------------------ 渲染 ------------------------------ */

  const popoverRoot = fullscreen ? rootRef.current : null
  const metaLine =
    videoDisabled || failed
      ? null
      : [
          displayDuration > 0 ? formatDuration(displayDuration) : null,
          fileSize > 0 ? formatBytes(fileSize) : null,
          ext ? formatLabel(ext) : null,
          isRemote ? '在线视频' : null,
        ]
          .filter(Boolean)
          .join(' · ')

  return (
    <div
      ref={rootRef}
      className={`vp${embed ? ' vp--embed' : ''}${wide ? ' is-wide' : ''}${fullscreen ? ' is-fullscreen' : ''}${idle ? ' is-idle' : ''}`}
      data-video-player={path || src}
      tabIndex={0}
      aria-label={`视频播放器：${name}`}
      onMouseMove={wakeControls}
      onPointerDown={() => {
        rootRef.current?.focus({ preventScroll: true })
      }}
    >
      <div
        className={`vp__stage${panning ? ' is-panning' : ''}${zoom > 1 ? ' is-zoomed' : ''}`}
        ref={stageRef}
        onClick={(event) => {
          if (isOverlayTarget(event.target)) return
          if (panning) return
          onStageClick(event.detail)
        }}
        onDoubleClick={onStageDoubleClick}
        onPointerDown={onStagePointerDown}
        onPointerMove={onStagePointerMove}
        onPointerUp={onStagePointerUp}
        onPointerCancel={onStagePointerUp}
      >
        {failed ? (
          <div className="vp__error" role="alert">
            <span className="vp__error-icon">
              <Icon name="film" size={26} />
            </span>
            <div className="vp__error-title">无法播放这个视频</div>
            <div className="vp__error-detail">{errorText}</div>
            {path || isRemote ? <div className="vp__error-path">{path || src}</div> : null}
            <div className="vp__error-actions">
              {isRemote ? (
                <button type="button" className="vp__btn is-primary" onClick={openInBrowser}>
                  用浏览器打开
                </button>
              ) : canOpenSystem ? (
                <button type="button" className="vp__btn is-primary" onClick={openInSystem}>
                  用系统播放器打开
                </button>
              ) : null}
              <button type="button" className={isRemote || canOpenSystem ? 'vp__btn' : 'vp__btn is-primary'} onClick={retry}>
                重试
              </button>
              {isRemote ? (
                <button type="button" className="vp__btn" onClick={copyLink}>
                  复制链接
                </button>
              ) : canReveal ? (
                <button type="button" className="vp__btn" onClick={reveal}>
                  打开所在位置
                </button>
              ) : null}
            </div>
          </div>
        ) : (
          <>
            <div className="vp__clip">
              <div
                className="vp__frame"
                style={{
                  transform: zoom !== 1 || pan.x || pan.y ? `translate(${pan.x}px, ${pan.y}px) scale(${zoom})` : undefined,
                  transition: panning ? 'none' : 'transform 180ms ease',
                }}
              >
                <video
                  ref={videoRef}
                  key={`${src}#${totalRetry}`}
                  className="vp__video"
                  src={src}
                  poster={poster ?? undefined}
                  playsInline
                  preload="metadata"
                  controlsList="nodownload noremoteplayback"
                  onLoadedMetadata={onLoadedMetadata}
                  onLoadedData={() => setWarning('')}
                  onTimeUpdate={onTimeUpdate}
                  onProgress={onTimeUpdate}
                  onPlay={() => {
                    setPlaying(true)
                    setEnded(false)
                    setWarning('')
                  }}
                  onPause={() => setPlaying(false)}
                  onEnded={() => {
                    setPlaying(false)
                    setEnded(true)
                    setIdle(false)
                  }}
                  onWaiting={() => setWarning('正在缓冲…')}
                  onCanPlay={() => setWarning('')}
                  onError={onError}
                />
              </div>
            </div>

            {videoDisabled ? (
              <div className="vp__notice vp__notice--center">
                {isRemote ? '这个在线视频没有可显示的画面（可能只有音轨）。' : '这个文件没有可显示的画面（可能只有音轨），可用系统播放器打开。'}
              </div>
            ) : null}

            {!embed ? (
              <div className="vp__top">
                <span className="vp__name" title={path || name}>
                  <Icon name="film" size={13} />
                  <span className="vp__name-text">{name}</span>
                </span>
                {index && index.total > 1 ? (
                  <span className="vp__index" title="同目录视频序号（[ / ] 切换）">
                    {index.current} / {index.total}
                  </span>
                ) : null}
                <span className="vp__spacer" />
                {zoom > 1 ? (
                  <button type="button" className="vp__chip" onClick={() => changeZoom(1)} title="还原画面大小">
                    {Math.round(zoom * 100)}% · 还原
                  </button>
                ) : null}
                {warning ? <span className="vp__chip">{warning}</span> : null}
              </div>
            ) : warning ? (
              <div className="vp__notice vp__notice--top">{warning}</div>
            ) : null}

            {hint ? (
              <div className="vp__hint" role="status">
                {hint}
              </div>
            ) : null}

            {ended ? (
              <div className="vp__ended">
                <button
                  type="button"
                  className="vp__ended-btn is-primary"
                  onClick={() => {
                    seekTo(0)
                    void videoRef.current?.play().catch(() => {})
                  }}
                >
                  <Icon name="refresh" size={15} />
                  重播
                </button>
                {!embed && index && index.total > 1 ? (
                  <button type="button" className="vp__ended-btn" onClick={() => onNext?.()}>
                    下一个视频
                  </button>
                ) : null}
              </div>
            ) : null}
          </>
        )}

        {/* ---------- 底部控制栏 ---------- */}
        {!failed ? (
          <div className="vp__bar">
            <div
              className={`vp__progress${dragging ? ' is-dragging' : ''}`}
              ref={progressRef}
              onPointerDown={onProgressPointerDown}
              onPointerMove={onProgressPointerMove}
              onPointerUp={onProgressPointerUp}
              onPointerCancel={onProgressPointerUp}
              onPointerLeave={() => {
                if (!dragging) setHoverRatio(null)
              }}
              role="slider"
              tabIndex={-1}
              aria-label="播放进度"
              aria-valuemin={0}
              aria-valuemax={Math.round(displayDuration)}
              aria-valuenow={Math.round(currentTime)}
              style={{ ['--played' as string]: `${progressRatio * 100}%` }}
            >
              <div className="vp__progress-track">
                <div className="vp__progress-buffered">
                  {displayDuration > 0
                    ? buffered.map((range, i) => {
                        const left = clamp(range.start / displayDuration, 0, 1) * 100
                        const width = clamp((range.end - range.start) / displayDuration, 0, 1) * 100
                        return <span key={i} style={{ left: `${left}%`, width: `${width}%` }} />
                      })
                    : null}
                </div>
                <div className="vp__progress-played" />
                <div className="vp__progress-thumb" />
              </div>
              {hoverRatio != null && displayDuration > 0 ? (
                <div
                  className="vp__progress-tip"
                  style={{ ['--tip' as string]: String(hoverRatio) }}
                >
                  {formatDuration(hoverRatio * displayDuration)}
                </div>
              ) : null}
            </div>

            <div className="vp__row">
              <button
                type="button"
                className="vp__ibtn vp__ibtn--play"
                title={playing ? '暂停（空格 / K）' : '播放（空格 / K）'}
                aria-label={playing ? '暂停' : '播放'}
                onClick={togglePlay}
              >
                <Icon name={playing ? 'pause' : 'play'} size={20} />
              </button>
              {!embed && onNext ? (
                <button
                  type="button"
                  className="vp__ibtn"
                  title="下一个视频（]）"
                  aria-label="下一个视频"
                  disabled={!index || index.total < 2}
                  onClick={() => onNext()}
                >
                  <Icon name="next" size={16} />
                </button>
              ) : null}
              <span className="vp__time">
                <span className="vp__time-now">{formatDuration(currentTime)}</span>
                <span className="vp__time-sep">/</span>
                <span className="vp__time-total">{formatDuration(displayDuration)}</span>
              </span>
              <span className="vp__spacer" />

              {/* 倍速 */}
              <button
                ref={rateBtnRef}
                type="button"
                className={`vp__tbtn vp__pop-trigger${rate !== 1 ? ' is-active' : ''}${menu === 'rate' ? ' is-open' : ''}`}
                onClick={() => setMenu((prev) => (prev === 'rate' ? null : 'rate'))}
                aria-haspopup="menu"
                aria-expanded={menu === 'rate'}
                title="倍速（= / − 快速切换，0 还原）"
              >
                {formatRate(rate)}
              </button>
              {!embed ? (
                <>
                  <button
                    type="button"
                    className="vp__ibtn"
                    title="截图当前帧（C / S）"
                    aria-label="截图"
                    onClick={() => void screenshot()}
                  >
                    <Icon name="camera2" size={17} />
                  </button>
                  <button
                    ref={settingBtnRef}
                    type="button"
                    className={`vp__ibtn vp__pop-trigger${menu === 'setting' ? ' is-active' : ''}`}
                    title="设置"
                    aria-label="设置"
                    aria-haspopup="menu"
                    aria-expanded={menu === 'setting'}
                    onClick={() => setMenu((prev) => (prev === 'setting' ? null : 'setting'))}
                  >
                    <Icon name="settings" size={17} />
                  </button>
                  <button
                    ref={helpBtnRef}
                    type="button"
                    className={`vp__ibtn vp__pop-trigger${menu === 'shortcuts' ? ' is-active' : ''}`}
                    title="快捷键（?）"
                    aria-label="快捷键"
                    aria-haspopup="dialog"
                    aria-expanded={menu === 'shortcuts'}
                    onClick={() => setMenu((prev) => (prev === 'shortcuts' ? null : 'shortcuts'))}
                  >
                    <Icon name="help" size={17} />
                  </button>
                  <button
                    type="button"
                    className={`vp__ibtn${pip ? ' is-active' : ''}`}
                    title="画中画（P）"
                    aria-label="画中画"
                    onClick={() => void togglePip()}
                  >
                    <Icon name="pip" size={17} />
                  </button>
                  <button
                    type="button"
                    className={`vp__ibtn${wide ? ' is-active' : ''}`}
                    title="宽屏 / 网页全屏（W）"
                    aria-label="宽屏"
                    onClick={toggleWide}
                  >
                    <Icon name="ratio" size={17} />
                  </button>
                </>
              ) : null}

              {/* 音量：悬停展开竖向滑条 */}
              <div className="vp__volume">
                <button
                  type="button"
                  className="vp__ibtn"
                  title={muted || volume <= 0 ? '取消静音（M）' : '静音（M）· ↑↓ 调节音量'}
                  aria-label={muted || volume <= 0 ? '取消静音' : '静音'}
                  onClick={toggleMute}
                >
                  <Icon name={muted || volume <= 0 ? 'volume-mute' : 'volume'} size={18} />
                </button>
                <div className="vp__vol-pop">
                  <div className="vp__vol-panel">
                    <div
                      className="vp__vol-slider"
                      ref={volumeSliderRef}
                      role="slider"
                      aria-label="音量"
                      aria-valuemin={0}
                      aria-valuemax={100}
                      aria-valuenow={Math.round(volumeRatio * 100)}
                      onPointerDown={onVolumePointerDown}
                      onPointerMove={onVolumePointerMove}
                      onPointerUp={onVolumePointerUp}
                      onPointerCancel={onVolumePointerUp}
                    >
                      <div className="vp__vol-track">
                        <div className="vp__vol-fill" style={{ height: `${volumeRatio * 100}%` }} />
                        <div className="vp__vol-thumb" style={{ bottom: `${volumeRatio * 100}%` }} />
                      </div>
                    </div>
                    <span className="vp__vol-pct">{Math.round(volumeRatio * 100)}%</span>
                  </div>
                </div>
              </div>

              <button
                type="button"
                className="vp__ibtn"
                title={fullscreen ? '退出全屏（F / Esc）' : '全屏（F）'}
                aria-label={fullscreen ? '退出全屏' : '全屏'}
                onClick={toggleFullscreen}
              >
                <Icon name={fullscreen ? 'exit-fullscreen' : 'fullscreen'} size={17} />
              </button>
            </div>
          </div>
        ) : null}
      </div>

      {/* ---------- 锚定弹层 ---------- */}
      {menu === 'rate' ? (
        <Popover anchorRef={rateBtnRef} portalRoot={popoverRoot} className="vp-pop--rate">
          <div className="vp-menu" role="menu" aria-label="播放倍速">
            <div className="vp-menu__title">倍速播放</div>
            {[...PLAYBACK_RATES].reverse().map((item) => (
              <button
                key={item}
                type="button"
                role="menuitemradio"
                aria-checked={item === rate}
                className={`vp-menu__item${item === rate ? ' is-active' : ''}`}
                onClick={() => {
                  setRateAndHint(item)
                  setMenu(null)
                }}
              >
                <span>{formatRate(item)}{item === 1 ? '  原速' : ''}</span>
                {item === rate ? (
                  <span className="vp-menu__check">
                    <Icon name="check" size={14} />
                  </span>
                ) : null}
              </button>
            ))}
          </div>
        </Popover>
      ) : null}

      {menu === 'setting' && !embed ? (
        <Popover anchorRef={settingBtnRef} portalRoot={popoverRoot} className="vp-pop--setting">
          <div className="vp-menu" role="menu" aria-label="播放设置">
            <div className="vp-menu__title">画面缩放</div>
            <div className="vp-menu__zoom">
              <button type="button" className="vp-menu__step" aria-label="缩小画面" title="缩小（X）" onClick={() => stepZoom(-1)}>
                <Icon name="zoom-out" size={16} />
              </button>
              <span className="vp-menu__zoom-value">{Math.round(zoom * 100)}%</span>
              <button type="button" className="vp-menu__step" aria-label="放大画面" title="放大（Z）" onClick={() => stepZoom(1)}>
                <Icon name="zoom" size={16} />
              </button>
            </div>
            <button
              type="button"
              role="menuitem"
              className="vp-menu__item"
              onClick={() => {
                changeZoom(1)
                setMenu(null)
              }}
            >
              适应窗口
            </button>
            <div className="vp-menu__sep" />
            <button
              type="button"
              role="menuitemcheckbox"
              aria-checked={loop}
              className="vp-menu__item"
              onClick={toggleLoop}
            >
              <span>循环播放</span>
              {loop ? (
                <span className="vp-menu__check">
                  <Icon name="check" size={14} />
                </span>
              ) : null}
            </button>
            <button
              type="button"
              role="menuitem"
              className="vp-menu__item"
              onClick={() => {
                setMenu(null)
                void screenshot()
              }}
            >
              截图当前帧
            </button>
            <div className="vp-menu__sep" />
            {canOpenSystem ? (
              <button
                type="button"
                role="menuitem"
                className="vp-menu__item"
                onClick={() => {
                  setMenu(null)
                  openInSystem()
                }}
              >
                用系统播放器打开
              </button>
            ) : null}
            {canReveal ? (
              <button
                type="button"
                role="menuitem"
                className="vp-menu__item"
                onClick={() => {
                  setMenu(null)
                  reveal()
                }}
              >
                打开所在位置
              </button>
            ) : null}
            {path ? (
              <button
                type="button"
                role="menuitem"
                className="vp-menu__item"
                onClick={() => {
                  setMenu(null)
                  copyPath()
                }}
              >
                复制文件路径
              </button>
            ) : null}
            {isRemote ? (
              <>
                <button
                  type="button"
                  role="menuitem"
                  className="vp-menu__item"
                  onClick={() => {
                    setMenu(null)
                    copyLink()
                  }}
                >
                  复制视频链接
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="vp-menu__item"
                  onClick={() => {
                    setMenu(null)
                    openInBrowser()
                  }}
                >
                  在浏览器中打开
                </button>
              </>
            ) : null}
            {metaLine ? (
              <>
                <div className="vp-menu__sep" />
                <div className="vp-menu__meta">{metaLine}</div>
              </>
            ) : null}
          </div>
        </Popover>
      ) : null}

      {menu === 'shortcuts' && !embed ? (
        <Popover anchorRef={helpBtnRef} portalRoot={popoverRoot} className="vp-pop--shortcuts">
          <div className="vp-menu vp-menu--shortcuts" role="dialog" aria-label="快捷键">
            <div className="vp-menu__head">
              <span>快捷键</span>
              <button type="button" className="vp-menu__close" title="关闭（?）" onClick={() => setMenu(null)}>
                <Icon name="close" size={14} />
              </button>
            </div>
            <div className="vp-menu__shortcuts">
              {SHORTCUTS.map((item) => (
                <div key={item.keys} className="vp-shortcut">
                  <kbd className="vp-shortcut__keys">{item.keys}</kbd>
                  <span className="vp-shortcut__desc">{item.desc}</span>
                </div>
              ))}
            </div>
          </div>
        </Popover>
      ) : null}

      {toast ? (
        <div className="vp__toast" role="status">
          {toast}
        </div>
      ) : null}
    </div>
  )
}
