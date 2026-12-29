import '../lib/bridge/install'
import { useEffect, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { invoke } from '../lib/bridge/tauri'
import { encodeGif, type GifFrame } from './gif'
import {
  RECORD_FPS_OPTIONS,
  clampRecordFps,
  defaultFpsForMode,
  type RecordFinishMode,
  type RecordFps,
} from './record-config'
import {
  drawDemoLayer,
  formatKeyLabel,
  purgeRipples,
  screenToLocal,
  type KeyBadge,
  type Ripple,
} from './record-demo'
import './record.css'

type Info = {
  sourceId: string
  x: number
  y: number
  width: number
  height: number
  scale: number
  originX: number
  originY: number
  originW: number
  originH: number
  frameLeft?: number
  frameTop?: number
}

type Tool = 'rect' | 'pen' | 'arrow' | 'text' | 'step' | 'mosaic' | 'eraser'
type Mode = RecordFinishMode

type Mark =
  | { kind: 'pen'; points: number[][]; color: string; width: number }
  | { kind: 'rect'; x: number; y: number; w: number; h: number; color: string; width: number }
  | { kind: 'arrow'; x1: number; y1: number; x2: number; y2: number; color: string; width: number }
  | { kind: 'text'; x: number; y: number; text: string; color: string; size: number }
  | { kind: 'step'; x: number; y: number; n: number; color: string; size: number }
  | { kind: 'mosaic'; x: number; y: number; w: number; h: number; image: ImageData }
  | { kind: 'erase'; points: number[][]; width: number }

const INK = '#FF3B30'
const GIF_GAP = 125
const GIF_MAX = 160
const GIF_EDGE = 480

function mimeType() {
  const list = ['video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm']
  return list.find((item) => MediaRecorder.isTypeSupported(item)) || 'video/webm'
}

function toBase64(blob: Blob) {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => {
      const text = String(reader.result || '')
      resolve(text.slice(text.indexOf(',') + 1))
    }
    reader.onerror = () => reject(reader.error)
    reader.readAsDataURL(blob)
  })
}

function Icon({ name }: { name: string }) {
  const common = {
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 1.7,
    strokeLinecap: 'round' as const,
    strokeLinejoin: 'round' as const,
  }
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true" {...common}>
      {name === 'rec' ? <circle cx="12" cy="12" r="6" fill="currentColor" stroke="none" /> : null}
      {name === 'stop' ? <rect x="7" y="7" width="10" height="10" rx="1.5" fill="currentColor" stroke="none" /> : null}
      {name === 'pause' ? (
        <>
          <path d="M9 7v10" />
          <path d="M15 7v10" />
        </>
      ) : null}
      {name === 'audio' ? (
        <>
          <path d="M4 10v4h3l4 3V7L7 10H4z" />
          <path d="M16 9.5a3.5 3.5 0 0 1 0 5" />
        </>
      ) : null}
      {name === 'mode' ? (
        <>
          <rect x="4" y="7" width="16" height="11" rx="2" />
          <path d="M8 7 10 4h4l2 3" />
        </>
      ) : null}
      {name === 'rect' ? <rect x="5" y="6" width="14" height="12" rx="1.5" /> : null}
      {name === 'pen' ? (
        <>
          <path d="M4 16c2-1 3.2-4 4.2-6.2C9.4 7.2 12 5 14.2 5c1.2 2.2.2 4.2-1.2 6.2C11 13.2 8 15 6.2 16.2L4 20l4-1.2" />
        </>
      ) : null}
      {name === 'arrow' ? (
        <>
          <path d="M5 19 19 5" />
          <path d="M10 5h9v9" />
        </>
      ) : null}
      {name === 'text' ? <path d="M6 6h12M12 6v12" /> : null}
      {name === 'step' ? (
        <>
          <circle cx="12" cy="12" r="7" />
          <path d="M12 9v4" />
        </>
      ) : null}
      {name === 'mosaic' ? (
        <>
          <rect x="4" y="4" width="7" height="7" />
          <rect x="13" y="4" width="7" height="7" />
          <rect x="4" y="13" width="7" height="7" />
          <rect x="13" y="13" width="7" height="7" />
        </>
      ) : null}
      {name === 'eraser' ? (
        <>
          <path d="M4 14.5 13.5 5a2 2 0 0 1 2.8 0l2.7 2.7a2 2 0 0 1 0 2.8L10 20H5.5L4 14.5z" />
          <path d="M8 16h8" />
        </>
      ) : null}
      {name === 'undo' ? (
        <>
          <path d="M8 8 4 12l4 4" />
          <path d="M4 12h9a5 5 0 1 1 0 8" />
        </>
      ) : null}
      {name === 'move' ? (
        <>
          <path d="M12 4v16M4 12h16" />
          <path d="m12 4 2.2 2.2M12 4 9.8 6.2M12 20l2.2-2.2M12 20l-2.2-2.2M4 12l2.2-2.2M4 12l2.2 2.2M20 12l-2.2-2.2M20 12l-2.2 2.2" />
        </>
      ) : null}
      {name === 'close' ? <path d="M7 7l10 10M17 7 7 17" /> : null}
      {name === 'again' ? (
        <>
          <path d="M19 12a7 7 0 1 1-2-5" />
          <path d="M19 5v4h-4" />
        </>
      ) : null}
      {name === 'grip' ? (
        <>
          <circle cx="9" cy="8" r="1.2" fill="currentColor" stroke="none" />
          <circle cx="15" cy="8" r="1.2" fill="currentColor" stroke="none" />
          <circle cx="9" cy="12" r="1.2" fill="currentColor" stroke="none" />
          <circle cx="15" cy="12" r="1.2" fill="currentColor" stroke="none" />
          <circle cx="9" cy="16" r="1.2" fill="currentColor" stroke="none" />
          <circle cx="15" cy="16" r="1.2" fill="currentColor" stroke="none" />
        </>
      ) : null}
      {name === 'demo' ? (
        <>
          <rect x="5" y="7" width="14" height="10" rx="2" />
          <path d="M9 12h6M12 9v6" />
        </>
      ) : null}
    </svg>
  )
}

function strokeArrow(ctx: CanvasRenderingContext2D, x1: number, y1: number, x2: number, y2: number, width: number) {
  const angle = Math.atan2(y2 - y1, x2 - x1)
  const head = Math.max(10, width * 4)
  ctx.beginPath()
  ctx.moveTo(x1, y1)
  ctx.lineTo(x2, y2)
  ctx.stroke()
  ctx.beginPath()
  ctx.moveTo(x2, y2)
  ctx.lineTo(x2 - head * Math.cos(angle - 0.45), y2 - head * Math.sin(angle - 0.45))
  ctx.lineTo(x2 - head * Math.cos(angle + 0.45), y2 - head * Math.sin(angle + 0.45))
  ctx.closePath()
  ctx.fill()
}

function paintMarks(ctx: CanvasRenderingContext2D, marks: Mark[]) {
  ctx.clearRect(0, 0, ctx.canvas.width, ctx.canvas.height)
  for (const mark of marks) {
    ctx.save()
    if (mark.kind === 'erase') {
      ctx.globalCompositeOperation = 'destination-out'
      ctx.strokeStyle = '#000'
      ctx.lineWidth = mark.width
      ctx.lineCap = 'round'
      ctx.lineJoin = 'round'
      ctx.beginPath()
      mark.points.forEach(([x, y], index) => (index ? ctx.lineTo(x, y) : ctx.moveTo(x, y)))
      ctx.stroke()
      ctx.restore()
      continue
    }
    if ('color' in mark) {
      ctx.strokeStyle = mark.color
      ctx.fillStyle = mark.color
    }
    ctx.lineCap = 'round'
    ctx.lineJoin = 'round'
    if (mark.kind === 'pen') {
      ctx.lineWidth = mark.width
      ctx.beginPath()
      mark.points.forEach(([x, y], index) => (index ? ctx.lineTo(x, y) : ctx.moveTo(x, y)))
      ctx.stroke()
    } else if (mark.kind === 'rect') {
      ctx.lineWidth = mark.width
      ctx.strokeRect(mark.x, mark.y, mark.w, mark.h)
    } else if (mark.kind === 'arrow') {
      ctx.lineWidth = mark.width
      strokeArrow(ctx, mark.x1, mark.y1, mark.x2, mark.y2, mark.width)
    } else if (mark.kind === 'text') {
      ctx.font = `600 ${mark.size}px "Segoe UI", "Microsoft YaHei", sans-serif`
      ctx.textBaseline = 'top'
      ctx.fillText(mark.text, mark.x, mark.y)
    } else if (mark.kind === 'step') {
      const r = Math.max(14, mark.size || 16)
      ctx.beginPath()
      ctx.arc(mark.x, mark.y, r, 0, Math.PI * 2)
      ctx.fill()
      ctx.fillStyle = '#fff'
      ctx.font = `700 ${Math.round(r)}px "Segoe UI", sans-serif`
      ctx.textAlign = 'center'
      ctx.textBaseline = 'middle'
      ctx.fillText(String(mark.n), mark.x, mark.y + 1)
    } else if (mark.kind === 'mosaic') {
      ctx.putImageData(mark.image, Math.round(mark.x), Math.round(mark.y))
    }
    ctx.restore()
  }
}

function pixelate(image: ImageData, block: number) {
  const { width, height, data } = image
  const source = new Uint8ClampedArray(data)
  for (let y = 0; y < height; y += block) {
    for (let x = 0; x < width; x += block) {
      const i = (y * width + x) * 4
      const r = source[i] || 0
      const g = source[i + 1] || 0
      const b = source[i + 2] || 0
      const a = source[i + 3] || 255
      const x2 = Math.min(width, x + block)
      const y2 = Math.min(height, y + block)
      for (let yy = y; yy < y2; yy += 1) {
        for (let xx = x; xx < x2; xx += 1) {
          const j = (yy * width + xx) * 4
          data[j] = r
          data[j + 1] = g
          data[j + 2] = b
          data[j + 3] = a
        }
      }
    }
  }
  return image
}

function Recorder() {
  const [info, setInfo] = useState<Info | null>(null)
  const [seconds, setSeconds] = useState(0)
  const [paused, setPaused] = useState(false)
  const [running, setRunning] = useState(false)
  const [phase, setPhase] = useState<'ready' | 'live' | 'review'>('ready')
  const [mode, setMode] = useState<Mode>('normal')
  const [fps, setFps] = useState<RecordFps>(30)
  const [clickHl, setClickHl] = useState(false)
  const [keyEcho, setKeyEcho] = useState(false)
  const [sysOn, setSysOn] = useState(false)
  const [micOn, setMicOn] = useState(false)
  const [menu, setMenu] = useState<'audio' | 'mode' | 'fps' | 'demo' | 'save' | null>(null)
  const [tool, setTool] = useState<Tool | null>(null)
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState(false)
  const [textAt, setTextAt] = useState<{ x: number; y: number } | null>(null)
  const [markCount, setMarkCount] = useState(0)
  const barDragRef = useRef<{ startY: number; startTop: number; originX: number } | null>(null)
  const onBarGripDown = async (event: React.PointerEvent) => {
    event.preventDefault()
    event.currentTarget.setPointerCapture(event.pointerId)
    barDragRef.current = null
    try {
      const origin = await invoke<{ x: number; y: number }>('capture_toolbar_position')
      barDragRef.current = { startY: event.screenY, startTop: origin.y, originX: origin.x }
    } catch {
      barDragRef.current = null
    }
  }
  const onBarGripMove = (event: React.PointerEvent) => {
    const drag = barDragRef.current
    if (!drag) return
    void invoke('capture_toolbar_move', {
      x: drag.originX,
      y: drag.startTop + (event.screenY - drag.startY),
    }).catch(() => {})
  }
  const onBarGripUp = () => {
    barDragRef.current = null
  }
  const pausedRef = useRef(false)
  const toolRef = useRef<Tool | null>(null)
  const micRef = useRef<MediaStream | null>(null)
  const sysRef = useRef<MediaStreamTrack | null>(null)
  const audioRef = useRef<AudioContext | null>(null)
  const recorderRef = useRef<MediaRecorder | null>(null)
  const chunksRef = useRef<Blob[]>([])
  const framesRef = useRef<GifFrame[]>([])
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const videoRef = useRef<HTMLCanvasElement | null>(null)
  const inkRef = useRef<HTMLCanvasElement | null>(null)
  const demoRef = useRef<HTMLCanvasElement | null>(null)
  const gifCanvasRef = useRef<HTMLCanvasElement | null>(null)
  const marksRef = useRef<Mark[]>([])
  const ripplesRef = useRef<Ripple[]>([])
  const badgeRef = useRef<KeyBadge | null>(null)
  const rafRef = useRef(0)
  const dragRef = useRef<{ kind: Tool; x: number; y: number; points: number[][] } | null>(null)
  const stepRef = useRef(0)
  const lastGif = useRef(0)
  const stopRef = useRef<() => void>(() => {})
  const passRef = useRef(true)
  const sizedRef = useRef(false)
  const modeRef = useRef<Mode>('normal')
  const fpsRef = useRef<RecordFps>(30)
  const sysFlag = useRef(false)
  const micFlag = useRef(false)

  toolRef.current = tool
  modeRef.current = mode
  fpsRef.current = fps
  sysFlag.current = sysOn
  micFlag.current = micOn

  const persistPrefs = (patch: {
    recordMode?: Mode
    recordFps?: number
    recordClickHighlight?: boolean
    recordKeyEcho?: boolean
  }) => {
    void window.m?.settings.set(patch)
  }

  useEffect(() => {
    pausedRef.current = paused
  }, [paused])

  useEffect(() => {
    void window.m?.settings.get().then((raw) => {
      const m = raw.recordMode === 'fast' ? 'fast' : 'normal'
      setMode(m)
      setFps(clampRecordFps(raw.recordFps ?? defaultFpsForMode(m)))
      setClickHl(!!raw.recordClickHighlight)
      setKeyEcho(!!raw.recordKeyEcho)
    })
    void window.m?.capture.recordInfo().then((next) => {
      if (next) setInfo(next as Info)
    })
    const setPass = (pass: boolean) => {
      if (passRef.current === pass) return
      passRef.current = pass
      window.m?.capture.recordPass(pass)
    }
    setPass(true)
    const onMove = (event: PointerEvent) => {
      if (toolRef.current) {
        setPass(false)
        return
      }
      const target = event.target as HTMLElement | null
      setPass(!target?.closest('.rec-bar, .rec-pop, .rec-text, .rec-grip'))
    }
    window.addEventListener('pointermove', onMove)
    return () => {
      window.removeEventListener('pointermove', onMove)
      stopRef.current()
    }
  }, [])

  useEffect(() => {
    const off = window.m?.capture.onRecordDemo?.((payload) => {
      const canvas = inkRef.current
      if (!info || !canvas) return
      const region = { x: info.x, y: info.y, width: info.width, height: info.height }
      if (payload.type === 'click' && clickHl) {
        const pt = screenToLocal(payload.x, payload.y, region, canvas.width, canvas.height)
        if (!pt) return
        const now = performance.now()
        ripplesRef.current = [...purgeRipples(ripplesRef.current, now), { x: pt.x, y: pt.y, at: now }]
      }
      if (payload.type === 'key' && keyEcho) {
        const text = formatKeyLabel(payload.parts)
        if (text) badgeRef.current = { text, until: performance.now() + 2400 }
      }
    })
    return off
  }, [info, clickHl, keyEcho])

  const redrawInk = () => {
    const canvas = inkRef.current
    const ctx = canvas?.getContext('2d')
    if (!canvas || !ctx) return
    paintMarks(ctx, marksRef.current)
  }

  const putMarks = (next: Mark[]) => {
    marksRef.current = next
    setMarkCount(next.length)
    redrawInk()
  }

  useEffect(() => {
    const ink = inkRef.current
    if (!ink || !info || sizedRef.current) return
    ink.width = Math.max(1, Math.round(info.width * (info.scale || 1)))
    ink.height = Math.max(1, Math.round(info.height * (info.scale || 1)))
  }, [info])

  const release = () => {
    if (rafRef.current) cancelAnimationFrame(rafRef.current)
    rafRef.current = 0
    void window.m?.capture.recordDemoStop?.()
    stopRef.current()
    stopRef.current = () => {}
  }

  const begin = async () => {
    const cap = window.m?.capture
    if (!cap || running || busy) return
    release()
    setNote('')
    const next = (await cap.recordInfo()) as Info | null
    if (!next?.originW || !next.originH) {
      setNote('没有区域')
      return
    }
    setInfo(next)
    await cap.recordAudio(sysFlag.current)
    let display: MediaStream | null = null
    const rate = fpsRef.current
    try {
      display = await navigator.mediaDevices.getDisplayMedia({
        video: { frameRate: rate },
        audio: sysFlag.current,
      })
    } catch {
      try {
        display = await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: rate }, audio: false })
      } catch {
        setNote('没有录到画面')
        return
      }
    }
    const video = document.createElement('video')
    video.muted = true
    video.playsInline = true
    video.srcObject = display
    try {
      await video.play()
    } catch {
      display.getTracks().forEach((track) => track.stop())
      setNote('画面没有起来')
      return
    }
    if (!video.videoWidth) {
      await new Promise((resolve) => {
        video.onloadeddata = () => resolve(null)
      })
    }
    const rx = video.videoWidth / next.originW
    const ry = video.videoHeight / next.originH
    const sx = Math.max(0, (next.x - next.originX) * rx)
    const sy = Math.max(0, (next.y - next.originY) * ry)
    const sw = Math.max(1, Math.min(video.videoWidth - sx, next.width * rx))
    const sh = Math.max(1, Math.min(video.videoHeight - sy, next.height * ry))
    const w = Math.max(1, Math.round(sw))
    const h = Math.max(1, Math.round(sh))
    const canvas = document.createElement('canvas')
    const plate = document.createElement('canvas')
    const demoCanvas = document.createElement('canvas')
    const gifCanvas = document.createElement('canvas')
    canvas.width = w
    canvas.height = h
    plate.width = w
    plate.height = h
    canvasRef.current = canvas
    videoRef.current = plate
    demoRef.current = demoCanvas
    demoCanvas.width = w
    demoCanvas.height = h
    gifCanvasRef.current = gifCanvas
    const ink = inkRef.current
    if (ink && (ink.width !== w || ink.height !== h)) {
      const snapshot = document.createElement('canvas')
      snapshot.width = ink.width
      snapshot.height = ink.height
      snapshot.getContext('2d')?.drawImage(ink, 0, 0)
      ink.width = w
      ink.height = h
      ink.getContext('2d')?.drawImage(snapshot, 0, 0, w, h)
    }
    sizedRef.current = true
    const ctx = canvas.getContext('2d')
    const plateCtx = plate.getContext('2d')
    const gifCtx = gifCanvas.getContext('2d', { willReadFrequently: true })
    sysRef.current = sysFlag.current ? display.getAudioTracks()[0] || null : null
    if (micFlag.current) {
      try {
        micRef.current = await navigator.mediaDevices.getUserMedia({ audio: true, video: false })
      } catch {
        micRef.current = null
        setMicOn(false)
        setNote('麦克风没打开，继续录画面')
      }
    }
    const draw = () => {
      if (!ctx || !plateCtx || video.readyState < 2) return
      plateCtx.drawImage(video, sx, sy, sw, sh, 0, 0, w, h)
      ctx.drawImage(plate, 0, 0)
      if (inkRef.current) ctx.drawImage(inkRef.current, 0, 0, w, h)
      const demo = demoRef.current
      const demoCtx = demo?.getContext('2d')
      if (demo && demoCtx) {
        demoCtx.clearRect(0, 0, w, h)
        const now = performance.now()
        drawDemoLayer(
          demoCtx,
          w,
          h,
          purgeRipples(ripplesRef.current, now),
          badgeRef.current,
          now
        )
        ctx.drawImage(demo, 0, 0, w, h)
      }
      if (pausedRef.current || !gifCtx || framesRef.current.length >= GIF_MAX) return
      const now = performance.now()
      if (now - lastGif.current < GIF_GAP) return
      lastGif.current = now
      const edge = Math.max(w, h)
      const fit = edge > GIF_EDGE ? GIF_EDGE / edge : 1
      const gw = Math.max(1, Math.round(w * fit))
      const gh = Math.max(1, Math.round(h * fit))
      if (gifCanvas.width !== gw) gifCanvas.width = gw
      if (gifCanvas.height !== gh) gifCanvas.height = gh
      gifCtx.drawImage(canvas, 0, 0, gw, gh)
      framesRef.current.push({
        width: gw,
        height: gh,
        pixels: new Uint8ClampedArray(gifCtx.getImageData(0, 0, gw, gh).data),
        delay: GIF_GAP,
      })
    }
    const loop = () => {
      draw()
      rafRef.current = requestAnimationFrame(loop)
    }
    rafRef.current = requestAnimationFrame(loop)
    const clock = window.setInterval(() => {
      if (!pausedRef.current) setSeconds((value) => value + 1)
    }, 1000)
    stopRef.current = () => {
      if (rafRef.current) cancelAnimationFrame(rafRef.current)
      rafRef.current = 0
      window.clearInterval(clock)
      display?.getTracks().forEach((track) => track.stop())
      micRef.current?.getTracks().forEach((track) => track.stop())
      micRef.current = null
      void audioRef.current?.close()
      audioRef.current = null
      video.srcObject = null
    }
    try {
      const mixed = new MediaStream()
      canvas.captureStream(rate).getVideoTracks().forEach((track) => mixed.addTrack(track))
      if (sysRef.current || micRef.current) {
        const audio = new AudioContext()
        audioRef.current = audio
        void audio.resume()
        const dest = audio.createMediaStreamDestination()
        if (sysRef.current) audio.createMediaStreamSource(new MediaStream([sysRef.current])).connect(dest)
        if (micRef.current) audio.createMediaStreamSource(micRef.current).connect(dest)
        dest.stream.getAudioTracks().forEach((track) => mixed.addTrack(track))
      }
      const recorder = new MediaRecorder(mixed, { mimeType: mimeType() })
      chunksRef.current = []
      framesRef.current = []
      recorder.ondataavailable = (event) => {
        if (event.data.size) chunksRef.current.push(event.data)
      }
      recorderRef.current = recorder
      recorder.start(1000)
      const demoOk = await cap.recordDemoStart?.({
        clickHighlight: clickHl,
        keyEcho,
        region: { x: next.x, y: next.y, width: next.width, height: next.height },
      })
      if ((clickHl || keyEcho) && demoOk === false) {
        setNote('操作演示需要安装 uiohook（npm i uiohook-napi）')
      }
      setRunning(true)
      setPaused(false)
      setPhase('live')
      setMenu(null)
    } catch {
      release()
      setNote('录制没有开始')
    }
  }

  const togglePause = () => {
    const recorder = recorderRef.current
    if (!recorder) return
    if (recorder.state === 'recording') {
      recorder.pause()
      setPaused(true)
    } else if (recorder.state === 'paused') {
      recorder.resume()
      setPaused(false)
    }
  }

  const finish = () =>
    new Promise<Blob>((resolve, reject) => {
      const recorder = recorderRef.current
      if (!recorder || recorder.state === 'inactive') {
        resolve(new Blob(chunksRef.current, { type: mimeType() }))
        return
      }
      recorder.onstop = () => resolve(new Blob(chunksRef.current, { type: recorder.mimeType || 'video/webm' }))
      recorder.onerror = () => reject(new Error('录制失败'))
      if (recorder.state === 'paused') recorder.resume()
      recorder.stop()
    })

  const saveVideo = async () => {
    const cap = window.m?.capture
    if (!cap || busy) return
    setBusy(true)
    setNote('保存视频')
    try {
      const blob = await finish()
      release()
      setRunning(false)
      const file = await cap.recordSave({ kind: 'webm', base64: await toBase64(blob) })
      if (file) await cap.recordClose()
      else setPhase('review')
    } catch {
      setNote('保存失败')
    } finally {
      setBusy(false)
    }
  }

  const saveGif = async () => {
    const cap = window.m?.capture
    if (!cap || busy) return
    if (!framesRef.current.length) {
      setNote('还没有画面')
      return
    }
    setBusy(true)
    setNote('生成动图')
    try {
      const recorder = recorderRef.current
      if (recorder && recorder.state === 'recording') recorder.pause()
      const bytes = encodeGif(framesRef.current)
      let binary = ''
      const block = 0x8000
      for (let i = 0; i < bytes.length; i += block) {
        binary += String.fromCharCode(...bytes.subarray(i, i + block))
      }
      release()
      setRunning(false)
      const file = await cap.recordSave({ kind: 'gif', base64: btoa(binary) })
      if (file) await cap.recordClose()
      else setPhase('review')
    } catch {
      setNote('动图失败')
    } finally {
      setBusy(false)
    }
  }

  const stopTake = async () => {
    if (modeRef.current === 'fast') {
      await saveVideo()
      return
    }
    const recorder = recorderRef.current
    if (recorder && recorder.state !== 'inactive') {
      if (recorder.state === 'paused') recorder.resume()
      await finish()
    }
    setRunning(false)
    setPaused(false)
    setPhase('review')
    setMenu('save')
  }

  const resetTake = () => {
    const recorder = recorderRef.current
    if (recorder && recorder.state !== 'inactive') recorder.stop()
    release()
    recorderRef.current = null
    chunksRef.current = []
    framesRef.current = []
    marksRef.current = []
    ripplesRef.current = []
    badgeRef.current = null
    stepRef.current = 0
    setMarkCount(0)
    sizedRef.current = false
    redrawInk()
    setSeconds(0)
    setRunning(false)
    setPaused(false)
    setPhase('ready')
    setMenu(null)
    setNote('')
  }

  const pointOf = (event: React.PointerEvent<HTMLCanvasElement>) => {
    const canvas = event.currentTarget
    const box = canvas.getBoundingClientRect()
    return {
      x: ((event.clientX - box.left) * canvas.width) / Math.max(1, box.width),
      y: ((event.clientY - box.top) * canvas.height) / Math.max(1, box.height),
    }
  }

  const inkScale = () => {
    const canvas = inkRef.current
    const width = info?.width || canvas?.clientWidth || 1
    return (canvas?.width || 1) / Math.max(1, width)
  }

  const onInkDown = (event: React.PointerEvent<HTMLCanvasElement>) => {
    if (!tool || event.button !== 0) return
    const point = pointOf(event)
    const scale = inkScale()
    if (tool === 'text') {
      setTextAt(point)
      return
    }
    if (tool === 'step') {
      stepRef.current += 1
      putMarks([
        ...marksRef.current,
        { kind: 'step', x: point.x, y: point.y, n: stepRef.current, color: INK, size: 16 * scale },
      ])
      return
    }
    event.currentTarget.setPointerCapture(event.pointerId)
    dragRef.current = { kind: tool, x: point.x, y: point.y, points: [[point.x, point.y]] }
  }

  const onInkMove = (event: React.PointerEvent<HTMLCanvasElement>) => {
    const drag = dragRef.current
    const canvas = inkRef.current
    const ctx = canvas?.getContext('2d')
    if (!drag || !canvas || !ctx) return
    const point = pointOf(event)
    if (drag.kind === 'pen' || drag.kind === 'eraser') drag.points.push([point.x, point.y])
    paintMarks(ctx, marksRef.current)
    const scale = inkScale()
    const width = (drag.kind === 'eraser' ? 22 : 3) * scale
    const preview: Mark =
      drag.kind === 'rect'
        ? {
            kind: 'rect',
            x: Math.min(drag.x, point.x),
            y: Math.min(drag.y, point.y),
            w: Math.abs(point.x - drag.x),
            h: Math.abs(point.y - drag.y),
            color: INK,
            width,
          }
        : drag.kind === 'arrow'
          ? { kind: 'arrow', x1: drag.x, y1: drag.y, x2: point.x, y2: point.y, color: INK, width }
          : drag.kind === 'mosaic'
            ? {
                kind: 'rect',
                x: Math.min(drag.x, point.x),
                y: Math.min(drag.y, point.y),
                w: Math.abs(point.x - drag.x),
                h: Math.abs(point.y - drag.y),
                color: INK,
                width,
              }
            : drag.kind === 'eraser'
              ? { kind: 'erase', points: drag.points, width }
              : { kind: 'pen', points: drag.points, color: INK, width }
    paintMarks(ctx, [...marksRef.current, preview])
  }

  const onInkUp = (event: React.PointerEvent<HTMLCanvasElement>) => {
    const drag = dragRef.current
    dragRef.current = null
    if (!drag) return
    const point = pointOf(event)
    const scale = inkScale()
    const width = 3 * scale
    if (drag.kind === 'pen') {
      putMarks([...marksRef.current, { kind: 'pen', points: drag.points, color: INK, width }])
      return
    } else if (drag.kind === 'eraser') {
      putMarks([...marksRef.current, { kind: 'erase', points: drag.points, width: 22 * scale }])
      return
    } else if (drag.kind === 'rect' || drag.kind === 'mosaic') {
      const x = Math.min(drag.x, point.x)
      const y = Math.min(drag.y, point.y)
      const w = Math.abs(point.x - drag.x)
      const h = Math.abs(point.y - drag.y)
      if (w < 4 || h < 4) {
        redrawInk()
        return
      }
      if (drag.kind === 'mosaic') {
        const plate = videoRef.current
        const plateCtx = plate?.getContext('2d')
        if (!plate || !plateCtx) {
          setNote('开始录制后才能打码')
          redrawInk()
          return
        }
        const ix = Math.max(0, Math.min(plate.width - 1, Math.round(x)))
        const iy = Math.max(0, Math.min(plate.height - 1, Math.round(y)))
        const iw = Math.max(1, Math.min(plate.width - ix, Math.round(w)))
        const ih = Math.max(1, Math.min(plate.height - iy, Math.round(h)))
        const image = plateCtx.getImageData(ix, iy, iw, ih)
        pixelate(image, Math.max(6, Math.round(10 * scale)))
        putMarks([...marksRef.current, { kind: 'mosaic', x: ix, y: iy, w: iw, h: ih, image }])
      } else {
        putMarks([...marksRef.current, { kind: 'rect', x, y, w, h, color: INK, width }])
      }
    } else if (drag.kind === 'arrow') {
      putMarks([...marksRef.current, { kind: 'arrow', x1: drag.x, y1: drag.y, x2: point.x, y2: point.y, color: INK, width }])
    }
  }

  const commitText = (value: string) => {
    const at = textAt
    setTextAt(null)
    const text = value.trim()
    if (!at || !text) return
    putMarks([...marksRef.current, { kind: 'text', x: at.x, y: at.y, text, color: INK, size: 22 * inkScale() }])
  }

  const clock = `${String(Math.floor(seconds / 60)).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`
  const tools: { id: Tool; label: string }[] = [
    { id: 'rect', label: '矩形' },
    { id: 'pen', label: '画笔' },
    { id: 'arrow', label: '箭头' },
    { id: 'text', label: '文字' },
    { id: 'step', label: '序号' },
    { id: 'mosaic', label: '马赛克' },
    { id: 'eraser', label: '橡皮' },
  ]

  return (
    <div className="rec-root">
      {info ? (
        <div
          className="rec-stage"
          style={{ left: info.frameLeft || 0, top: info.frameTop || 0, width: info.width, height: info.height }}
        >
          <canvas
            ref={inkRef}
            style={{ pointerEvents: tool ? 'auto' : 'none', cursor: tool ? 'crosshair' : 'default' }}
            onPointerDown={onInkDown}
            onPointerMove={onInkMove}
            onPointerUp={onInkUp}
          />
          <div className="rec-frame" />
          {textAt ? (
            <input
              className="rec-text"
              autoFocus
              style={{ left: (textAt.x / Math.max(1, inkRef.current?.width || 1)) * info.width, top: (textAt.y / Math.max(1, inkRef.current?.height || 1)) * info.height }}
              onKeyDown={(event) => {
                if (event.key === 'Enter') commitText(event.currentTarget.value)
                if (event.key === 'Escape') setTextAt(null)
              }}
              onBlur={(event) => commitText(event.currentTarget.value)}
            />
          ) : null}
        </div>
      ) : null}

      {note ? <div className="rec-note">{note}</div> : null}

      <div className="rec-bar">
        <button
          type="button"
          className="rec-grip"
          title="拖动工具条"
          aria-label="拖动"
          onPointerDown={(event) => void onBarGripDown(event)}
          onPointerMove={onBarGripMove}
          onPointerUp={onBarGripUp}
          onPointerCancel={onBarGripUp}
        >
          <Icon name="grip" />
        </button>
        <span className="rec-time">{clock}</span>
        <button
          type="button"
          className={`rec-fps ${menu === 'fps' ? 'is-active' : ''}`}
          title="帧率"
          disabled={running}
          onClick={() => setMenu((current) => (current === 'fps' ? null : 'fps'))}
        >
          {fps}FPS
        </button>
        {phase === 'live' ? (
          <button className="is-rec is-live" title="停止" onClick={() => void stopTake()}>
            <Icon name="stop" />
          </button>
        ) : (
          <button className="is-rec" title="开始录制" disabled={busy} onClick={() => void begin()}>
            <Icon name="rec" />
          </button>
        )}
        <button title={paused ? '继续' : '暂停'} disabled={phase !== 'live'} onClick={togglePause}>
          <Icon name="pause" />
        </button>
        <span className="rec-gap" />
        <button
          className={menu === 'audio' || sysOn || micOn ? 'is-on' : ''}
          title="声音"
          onClick={() => setMenu((current) => (current === 'audio' ? null : 'audio'))}
        >
          <Icon name="audio" />
        </button>
        <button
          className={menu === 'mode' ? 'is-on' : ''}
          title="录制模式"
          disabled={running}
          onClick={() => setMenu((current) => (current === 'mode' ? null : 'mode'))}
        >
          <Icon name="mode" />
        </button>
        <button
          className={menu === 'demo' || clickHl || keyEcho ? 'is-on' : ''}
          title="操作演示"
          disabled={running}
          onClick={() => setMenu((current) => (current === 'demo' ? null : 'demo'))}
        >
          <Icon name="demo" />
        </button>
        <span className="rec-gap" />
        {tools.map((item) => (
          <button
            key={item.id}
            className={tool === item.id ? 'is-on' : ''}
            title={item.label}
            onClick={() => {
              setTool((current) => (current === item.id ? null : item.id))
              setMenu(null)
            }}
          >
            <Icon name={item.id} />
          </button>
        ))}
        <span className="rec-gap" />
        <button
          title="撤销"
          disabled={!markCount}
          onClick={() => putMarks(marksRef.current.slice(0, -1))}
        >
          <Icon name="undo" />
        </button>
        <button title="关闭" onClick={() => void window.m?.capture.recordClose()}>
          <Icon name="close" />
        </button>
        <button title="重新录" onClick={resetTake}>
          <Icon name="again" />
        </button>

        {menu === 'audio' ? (
          <div className="rec-pop" style={{ left: 108 }}>
            <label>
              <input
                type="checkbox"
                checked={sysOn}
                onChange={(event) => {
                  setSysOn(event.target.checked)
                  void window.m?.capture.recordAudio(event.target.checked)
                }}
              />
              录制系统音频
            </label>
            <label>
              <input type="checkbox" checked={micOn} onChange={(event) => setMicOn(event.target.checked)} />
              录制麦克风声音
            </label>
          </div>
        ) : null}
        {menu === 'mode' ? (
          <div className="rec-pop" style={{ left: 146 }}>
            <div style={{ padding: '2px 8px 6px', fontSize: 12, color: 'rgba(255,255,255,0.55)' }}>录制模式</div>
            <button
              className={mode === 'normal' ? 'is-on' : ''}
              onClick={() => {
                setMode('normal')
                persistPrefs({ recordMode: 'normal' })
                setMenu(null)
              }}
            >
              普通录制
            </button>
            <button
              className={mode === 'fast' ? 'is-on' : ''}
              onClick={() => {
                setMode('fast')
                persistPrefs({ recordMode: 'fast' })
                setMenu(null)
              }}
            >
              快速录制
            </button>
          </div>
        ) : null}
        {menu === 'fps' ? (
          <div className="rec-pop rec-pop--fps" style={{ left: 52 }}>
            <div style={{ padding: '2px 8px 6px', fontSize: 12, color: 'rgba(255,255,255,0.55)' }}>帧率</div>
            {RECORD_FPS_OPTIONS.map((item) => (
              <button
                key={item}
                className={fps === item ? 'is-on' : ''}
                onClick={() => {
                  const next = item as RecordFps
                  setFps(next)
                  persistPrefs({ recordFps: next })
                  setMenu(null)
                }}
              >
                {item} FPS
              </button>
            ))}
          </div>
        ) : null}
        {menu === 'demo' ? (
          <div className="rec-pop" style={{ left: 178 }}>
            <div style={{ padding: '2px 8px 6px', fontSize: 12, color: 'rgba(255,255,255,0.55)' }}>操作演示</div>
            <label>
              <input
                type="checkbox"
                checked={clickHl}
                onChange={(event) => {
                  const on = event.target.checked
                  setClickHl(on)
                  persistPrefs({ recordClickHighlight: on })
                }}
              />
              点击高亮
            </label>
            <label>
              <input
                type="checkbox"
                checked={keyEcho}
                onChange={(event) => {
                  const on = event.target.checked
                  setKeyEcho(on)
                  persistPrefs({ recordKeyEcho: on })
                }}
              />
              按键回显
            </label>
          </div>
        ) : null}
        {menu === 'save' ? (
          <div className="rec-pop" style={{ left: 70 }}>
            <button onClick={() => void saveVideo()}>保存视频</button>
            <button onClick={() => void saveGif()}>保存动图</button>
          </div>
        ) : null}
      </div>
    </div>
  )
}

const container = document.getElementById('root')
if (container) createRoot(container).render(<Recorder />)
