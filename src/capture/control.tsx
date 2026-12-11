import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react'
import type { ScrollFrame, ScrollMeta } from '../types'
import { copyImageToClipboard } from './clipboard'
import './control.css'

const SAMPLES = 64
const MAX_STITCH = 32000

type Axis = 'y' | 'x'
type Sig = { lines: Uint8Array; n: number; energy: Float32Array }
type Bands = { top: number; bottom: number; mask: Uint8Array }
type Box = { x: number; y: number; width: number; height: number }
type Origin = { x: number; y: number; width: number; height: number }

const NO_BANDS: Bands = { top: 0, bottom: 0, mask: new Uint8Array(0) }

function loadImage(src: string) {
  return new Promise<HTMLImageElement>((resolve, reject) => {
    const image = new Image()
    image.onload = () => resolve(image)
    image.onerror = () => reject(new Error('图片载入失败'))
    image.src = src
  })
}

/**
 * 沿滚动轴取「线签名」：纵向截图比行，横向截图比列。
 * 签名先沿轴做半径 1 的均值模糊，浏览器亚像素滚动造成的重采样偏移就不会把匹配打散。
 */
function buildSig(data: Uint8ClampedArray, width: number, height: number, axis: Axis): Sig {
  const cross = axis === 'y' ? width : height
  const n = axis === 'y' ? height : width
  // 躲开边缘和滚动条：它们不跟内容走，会把对齐带偏
  const p0 = Math.floor(cross * 0.06)
  const p1 = Math.max(p0 + SAMPLES, Math.floor(cross * 0.88))
  const step = Math.max(1, Math.floor((p1 - p0) / SAMPLES))
  const raw = new Float32Array(n * SAMPLES)
  const energy = new Float32Array(n)
  for (let i = 0; i < n; i += 1) {
    let sum = 0
    let sum2 = 0
    for (let s = 0; s < SAMPLES; s += 1) {
      const p = Math.min(cross - 1, p0 + s * step)
      const index = axis === 'y' ? (i * width + p) * 4 : (p * width + i) * 4
      const value = (data[index] + data[index + 1] + data[index + 2]) / 3
      raw[i * SAMPLES + s] = value
      sum += value
      sum2 += value * value
    }
    const mean = sum / SAMPLES
    energy[i] = sum2 / SAMPLES - mean * mean
  }
  const lines = new Uint8Array(n * SAMPLES)
  for (let i = 0; i < n; i += 1) {
    const from = Math.max(0, i - 1)
    const to = Math.min(n - 1, i + 1)
    for (let s = 0; s < SAMPLES; s += 1) {
      let acc = 0
      for (let j = from; j <= to; j += 1) acc += raw[j * SAMPLES + s]
      lines[i * SAMPLES + s] = Math.round(acc / (to - from + 1))
    }
  }
  return { lines, n, energy }
}

function rowDistance(a: Sig, ai: number, b: Sig, bi: number, sampleMask?: Uint8Array) {
  let sum = 0
  let count = 0
  const ao = ai * SAMPLES
  const bo = bi * SAMPLES
  for (let s = 0; s < SAMPLES; s += 1) {
    if (sampleMask && !sampleMask[s]) continue
    sum += Math.abs(a.lines[ao + s] - b.lines[bo + s])
    count += 1
  }
  return count ? sum / count : Infinity
}

/**
 * wayscrollshot 的 band 思路：64 个采样点分成 8 条竖带，
 * 先排除同位置几乎不动的带（固定侧栏），只用真正滚动的带计算位移。
 */
function movingSamples(prev: Sig, curr: Sig) {
  const mask = new Uint8Array(SAMPLES)
  const groupSize = SAMPLES / 8
  let movingGroups = 0
  for (let group = 0; group < 8; group += 1) {
    let sum = 0
    let count = 0
    for (let y = Math.floor(curr.n * 0.04); y < Math.floor(curr.n * 0.96); y += 3) {
      const offset = y * SAMPLES + group * groupSize
      for (let s = 0; s < groupSize; s += 1) {
        sum += Math.abs(curr.lines[offset + s] - prev.lines[offset + s])
        count += 1
      }
    }
    if (count && sum / count > 5) {
      movingGroups += 1
      mask.fill(1, group * groupSize, (group + 1) * groupSize)
    }
  }
  return movingGroups ? mask : null
}

function fixedBands(prev: Sig, curr: Sig): Bands {
  const mask = new Uint8Array(curr.n)
  const cap = Math.floor(curr.n * 0.2)
  const countEdge = (edge: 'top' | 'bottom') => {
    let run = 0
    for (let i = 0; i < cap; i += 1) {
      const y = edge === 'top' ? i : curr.n - 1 - i
      if (rowDistance(curr, y, prev, y) > 5) break
      run += 1
    }
    return run >= 6 ? run : 0
  }
  let top = countEdge('top')
  let bottom = countEdge('bottom')
  if (top + bottom > curr.n * 0.42) {
    top = 0
    bottom = 0
  }
  for (let y = 0; y < top; y += 1) mask[y] = 1
  for (let y = curr.n - bottom; y < curr.n; y += 1) mask[y] = 1
  return { top, bottom, mask }
}

type FrameMatch = { shift: number; bands: Bands; error: number }

/** 只和上一张有效帧对齐；失败就停，不再到历史长图里猜位置。 */
function matchPrev(prev: Sig, curr: Sig, expected: number): FrameMatch | 'still' | null {
  const n = Math.min(prev.n, curr.n)
  const maxShift = Math.max(8, Math.floor(n * 0.55))
  const minCount = Math.max(16, Math.floor(n * 0.18))
  const allSamples = new Uint8Array(SAMPLES).fill(1)
  const scoreAt = (shift: number, samples: Uint8Array) => {
    let sad = 0
    let count = 0
    const y0 = Math.max(0, -shift)
    const y1 = Math.min(curr.n, prev.n - shift)
    for (let y = y0; y < y1; y += 2) {
      const py = y + shift
      if (curr.energy[y] < 10 && prev.energy[py] < 10) continue
      sad += rowDistance(curr, y, prev, py, samples)
      count += 1
    }
    return { mean: count >= minCount ? sad / count : Infinity, count }
  }

  const unchanged = scoreAt(0, allSamples)
  if (unchanged.count >= minCount && unchanged.mean <= 3.5) return 'still'
  const samples = movingSamples(prev, curr)
  if (!samples) return 'still'

  let bestShift = 0
  let bestMean = Infinity
  let secondShift = 0
  let secondMean = Infinity
  const consider = (shift: number, mean: number) => {
    if (mean < bestMean * 0.9) {
      if (Math.abs(shift - bestShift) >= 6) {
        secondMean = bestMean
        secondShift = bestShift
      }
      bestMean = mean
      bestShift = shift
      return
    }
    const close = mean <= bestMean * 1.12
    const nearerExpected = Math.abs(expected) >= 2 && Math.abs(shift - expected) < Math.abs(bestShift - expected)
    if (close && nearerExpected) {
      secondMean = bestMean
      secondShift = bestShift
      bestMean = mean
      bestShift = shift
      return
    }
    if (mean < secondMean && Math.abs(shift - bestShift) >= 6) {
      secondMean = mean
      secondShift = shift
    }
  }
  const search = (from: number, to: number) => {
    for (let shift = from; shift <= to; shift += 2) {
      if (Math.abs(shift) < 2) continue
      const hit = scoreAt(shift, samples)
      if (!Number.isFinite(hit.mean)) continue
      consider(shift, hit.mean)
    }
  }
  if (Math.abs(expected) >= 2) {
    const radius = Math.max(18, Math.floor(n * 0.14))
    search(Math.max(-maxShift, expected - radius), Math.min(maxShift, expected + radius))
  }
  if (!Number.isFinite(bestMean) || bestMean > 11) search(-maxShift, maxShift)
  if (!Number.isFinite(bestMean)) return null
  let refined = bestShift
  for (let shift = bestShift - 2; shift <= bestShift + 2; shift += 1) {
    if (shift < -maxShift || shift > maxShift || Math.abs(shift) < 2) continue
    const hit = scoreAt(shift, samples)
    if (hit.mean < bestMean) {
      bestMean = hit.mean
      refined = shift
    }
  }
  if (bestMean > 9) return null
  const nearExpected = Math.abs(expected) >= 2 && Math.abs(refined - expected) <= Math.max(8, Math.abs(expected) * 0.35)
  // 列表这种周期内容会有两个差不多的位移。分不出就停，避免叠出重影
  if (
    Math.abs(expected) >= 2 &&
    !nearExpected &&
    secondMean < bestMean * 1.22 &&
    Math.abs(secondShift - refined) >= 6
  ) {
    return null
  }
  return { shift: refined, bands: fixedBands(prev, curr), error: bestMean }
}

function rowSad(
  canvas: HTMLCanvasElement,
  frame: HTMLCanvasElement,
  canvasAt: number,
  frameAt: number,
  axis: Axis,
) {
  const cross = axis === 'y' ? frame.width : frame.height
  const cctx = canvas.getContext('2d', { willReadFrequently: true })
  const fctx = frame.getContext('2d', { willReadFrequently: true })
  if (!cctx || !fctx || canvasAt < 0 || frameAt < 0) return Infinity
  const cw = axis === 'y' ? cross : 1
  const ch = axis === 'y' ? 1 : cross
  const a = cctx.getImageData(axis === 'y' ? 0 : canvasAt, axis === 'y' ? canvasAt : 0, cw, ch).data
  const b = fctx.getImageData(axis === 'y' ? 0 : frameAt, axis === 'y' ? frameAt : 0, cw, ch).data
  const step = Math.max(16, Math.floor(cross / 40) * 4)
  let sad = 0
  let count = 0
  for (let i = 0; i + 2 < a.length && i + 2 < b.length; i += step) {
    sad += Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]) + Math.abs(a[i + 2] - b[i + 2])
    count += 3
  }
  return count ? sad / count : Infinity
}

function Caret() {
  return (
    <svg width="9" height="9" viewBox="0 0 24 24" aria-hidden="true">
      <path
        d="m6 9 6 6 6-6"
        fill="none"
        stroke="currentColor"
        strokeWidth="2.2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  )
}

function Icon({ name }: { name: string }) {
  const common = {
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 1.6,
    strokeLinecap: 'round' as const,
    strokeLinejoin: 'round' as const,
  }
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" {...common}>
      {name === 'auto' ? (
        <>
          <path d="M12 4.5v15" />
          <path d="m8.6 7.9 3.4-3.4 3.4 3.4" />
          <path d="m8.6 16.1 3.4 3.4 3.4-3.4" />
        </>
      ) : null}
      {name === 'pause' ? (
        <>
          <circle cx="12" cy="12" r="8.6" />
          <path d="M10 9v6M14 9v6" />
        </>
      ) : null}
      {name === 'play' ? (
        <>
          <circle cx="12" cy="12" r="8.6" />
          <path d="M10.2 8.8 15.4 12l-5.2 3.2z" />
        </>
      ) : null}
      {name === 'info' ? (
        <>
          <circle cx="12" cy="12" r="8.6" />
          <path d="M12 11v5" />
          <path d="M12 7.8h.01" />
        </>
      ) : null}
      {name === 'scissors' ? (
        <>
          <circle cx="6.5" cy="6.5" r="2.5" />
          <circle cx="6.5" cy="17.5" r="2.5" />
          <path d="M8.7 7.8 19 18M8.7 16.2 19 6" />
        </>
      ) : null}
      {name === 'edit' ? (
        <>
          <path d="M11 5H6a2 2 0 0 0-2 2v11a2 2 0 0 0 2 2h11a2 2 0 0 0 2-2v-5" />
          <path d="M17.3 3.7a2 2 0 0 1 2.8 2.8L13 13.6l-3.6.9.9-3.6z" />
        </>
      ) : null}
      {name === 'ocr' ? (
        <>
          <path d="M4 8V5.5A1.5 1.5 0 0 1 5.5 4H8M16 4h2.5A1.5 1.5 0 0 1 20 5.5V8M20 16v2.5a1.5 1.5 0 0 1-1.5 1.5H16M8 20H5.5A1.5 1.5 0 0 1 4 18.5V16" />
          <path d="M8.8 15.5 11.3 8.5h1.4l2.5 7M9.9 13h4.2" />
        </>
      ) : null}
      {name === 'pin' ? (
        <>
          <path d="M9.5 3.5h5l-.7 5.2 3.2 3.3v1.5H7v-1.5l3.2-3.3z" />
          <path d="M12 13.5V21" />
        </>
      ) : null}
      {name === 'save' ? (
        <>
          <path d="M12 4v10" />
          <path d="m8.4 10.6 3.6 3.6 3.6-3.6" />
          <path d="M4.5 17.5v1.4A1.6 1.6 0 0 0 6.1 20.5h11.8a1.6 1.6 0 0 0 1.6-1.6v-1.4" />
        </>
      ) : null}
      {name === 'scan' ? (
        <>
          <path d="M4 8V5.5A1.5 1.5 0 0 1 5.5 4H8M16 4h2.5A1.5 1.5 0 0 1 20 5.5V8M20 16v2.5a1.5 1.5 0 0 1-1.5 1.5H16M8 20H5.5A1.5 1.5 0 0 1 4 18.5V16" />
          <path d="M7.5 12h9" />
        </>
      ) : null}
      {name === 'close' ? <path d="M6 6l12 12M18 6 6 18" /> : null}
      {name === 'copy' ? (
        <>
          <rect x="8.6" y="8.6" width="10.4" height="10.4" rx="2" />
          <path d="M15.4 8.6V6.4a2 2 0 0 0-2-2H6.4a2 2 0 0 0-2 2v7a2 2 0 0 0 2 2h2.2" />
        </>
      ) : null}
      {name === 'check' ? <path d="M5 12.5 10 17.5 19 7" /> : null}
    </svg>
  )
}

export function Control() {
  const cap = window.weft?.capture
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const axisRef = useRef<Axis>('y')
  const viewportRef = useRef(0)
  const expectRef = useRef(0)
  const lostRef = useRef(false)
  const prevSigRef = useRef<Sig | null>(null)
  const liveBaselinePendingRef = useRef(false)
  const stillSinceRef = useRef(0)
  // 上一次自动滚动的请求时间，避免每帧都发滚轮
  const lastStepRef = useRef(0)
  const bandsRef = useRef<Bands>(NO_BANDS)
  const frameLenRef = useRef(0)
  const topPristineRef = useRef(true)
  const bottomPristineRef = useRef(true)
  const autoCropRef = useRef(false)
  const autoRef = useRef(false)
  const queueRef = useRef(Promise.resolve())
  const onFrameRef = useRef<(frame: ScrollFrame) => Promise<void>>(async () => {})
  const cropTopRef = useRef<() => void>(() => {})
  const cropBottomRef = useRef<() => void>(() => {})
  const editRef = useRef<() => void>(() => {})
  const ocrRef = useRef<() => void>(() => {})
  const boundsRef = useRef<Box | null>(null)
  const originRef = useRef<Origin | null>(null)
  const pausedRef = useRef(false)
  const dragRef = useRef(false)
  const hitRef = useRef(false)
  const viewRef = useRef<HTMLCanvasElement | null>(null)
  const scrollerRef = useRef<HTMLDivElement | null>(null)
  const scaleRef = useRef(1)
  const hintTimerRef = useRef(0)
  const barOffRef = useRef({ x: 0, y: 0 })
  const longBarRef = useRef<HTMLDivElement | null>(null)

  const [bounds, setBounds] = useState<Box | null>(null)
  const [origin, setOrigin] = useState<Origin | null>(null)
  const [axis, setAxis] = useState<Axis>('y')
  const [hint, setHint] = useState('')
  const [busy, setBusy] = useState(false)
  const [paused, setPaused] = useState(false)
  const [auto, setAuto] = useState(false)
  const [autoCrop, setAutoCrop] = useState(false)
  const [viewportY, setViewportY] = useState(0)
  const [frameLen, setFrameLen] = useState(0)
  const [stitchH, setStitchH] = useState(0)
  const [stitchW, setStitchW] = useState(0)
  const [rev, setRev] = useState(0)
  const [tracked, setTracked] = useState(true)
  const [dirOpen, setDirOpen] = useState(false)
  const [cropOpen, setCropOpen] = useState(false)
  const [moreOpen, setMoreOpen] = useState(false)
  const [helpOpen, setHelpOpen] = useState(false)
  const [ocrText, setOcrText] = useState<string | null>(null)
  const [previewHidden, setPreviewHidden] = useState(false)
  const [barOff, setBarOff] = useState({ x: 0, y: 0 })
  const [longBarSize, setLongBarSize] = useState({ width: 560, height: 40 })

  const note = (text: string) => {
    setHint(text)
    window.clearTimeout(hintTimerRef.current)
    hintTimerRef.current = window.setTimeout(() => setHint(''), 2600)
  }

  const alongOf = (c: HTMLCanvasElement) => (axisRef.current === 'y' ? c.height : c.width)
  const crossOf = (c: HTMLCanvasElement) => (axisRef.current === 'y' ? c.width : c.height)

  const sliceAlong = (source: HTMLCanvasElement, start: number, len: number) => {
    const next = document.createElement('canvas')
    if (axisRef.current === 'y') {
      next.width = source.width
      next.height = Math.max(1, len)
      next.getContext('2d')?.drawImage(source, 0, start, source.width, next.height, 0, 0, source.width, next.height)
    } else {
      next.width = Math.max(1, len)
      next.height = source.height
      next.getContext('2d')?.drawImage(source, start, 0, next.width, source.height, 0, 0, next.width, source.height)
    }
    return next
  }

  const publish = (nextViewport: number, bitmapChanged: boolean) => {
    viewportRef.current = nextViewport
    setViewportY(nextViewport)
    const canvas = canvasRef.current
    setStitchW(canvas ? canvas.width : 0)
    setStitchH(canvas ? canvas.height : 0)
    if (bitmapChanged) setRev((value) => value + 1)
  }

  const cropTop = () => {
    const canvas = canvasRef.current
    const top = Math.round(viewportRef.current + bandsRef.current.top)
    if (!canvas || top < 2) {
      note(axisRef.current === 'y' ? '上面没有多余的部分' : '左边没有多余的部分')
      return
    }
    canvasRef.current = sliceAlong(canvas, top, alongOf(canvas) - top)
    topPristineRef.current = false
    publish(viewportRef.current - top, true)
    note(axisRef.current === 'y' ? '已裁掉当前画面以上的部分' : '已裁掉当前画面以左的部分')
  }

  const cropBottom = () => {
    const canvas = canvasRef.current
    const bottom = Math.round(viewportRef.current + frameLenRef.current - bandsRef.current.bottom)
    if (!canvas || bottom > alongOf(canvas) - 2) {
      note(axisRef.current === 'y' ? '下面没有多余的部分' : '右边没有多余的部分')
      return
    }
    canvasRef.current = sliceAlong(canvas, 0, bottom)
    bottomPristineRef.current = false
    publish(viewportRef.current, true)
    note(axisRef.current === 'y' ? '已裁掉当前画面以下的部分' : '已裁掉当前画面以右的部分')
  }

  cropTopRef.current = cropTop
  cropBottomRef.current = cropBottom
  autoCropRef.current = autoCrop
  pausedRef.current = paused
  autoRef.current = auto

  const markTracked = (on: boolean) => {
    if (lostRef.current === !on) return
    lostRef.current = !on
    setTracked(on)
  }

  const maybeStep = () => {
    if (!autoRef.current || pausedRef.current || lostRef.current || !canvasRef.current) return
    const now = Date.now()
    // 最多每 260ms 发一次滚轮，避免把页面滚飞
    if (now - lastStepRef.current < 260) return
    lastStepRef.current = now
    void cap?.scrollStep()
  }

  // 自动滚动时画面连续不动，说明已经到底了
  const handleStill = () => {
    if (!autoRef.current) return
    const now = Date.now()
    if (!stillSinceRef.current) stillSinceRef.current = now
    if (now - stillSinceRef.current >= 900) {
      stillSinceRef.current = 0
      setAuto(false)
      autoRef.current = false
      void cap?.scrollAuto(false)
      note('已经滚到底了，自动滚动停止')
      return
    }
    // 平滑滚动要过几帧才动：隔一会儿再补一次滚轮，避免自动滚动卡死
    if (now - lastStepRef.current >= 260) {
      lastStepRef.current = now
      void cap?.scrollStep()
    }
  }

  // 只把伸出拼接图的新内容补上；吸顶/吸底那条固定带永远不进长图
  const commitFrame = (frame: HTMLCanvasElement, frameTop: number, shift: number, bands: Bands) => {
    let canvas = canvasRef.current
    if (!canvas) return false
    const axis = axisRef.current
    const len = axis === 'y' ? frame.height : frame.width
    const cross = axis === 'y' ? frame.width : frame.height
    if (crossOf(canvas) !== cross) return false
    let top = bands.top
    let bottom = bands.bottom
    // 固定头/尾一旦识别出来就记住：裁掉之后它在拼接图里就匹配不到了，
    // 但之后向上滚还得继续把它排除掉
    let stable: Bands = bands
    if (bands !== NO_BANDS && !top && !bottom) {
      const prev = bandsRef.current
      if (prev && prev.mask.length === len && (prev.top || prev.bottom)) {
        top = prev.top
        bottom = prev.bottom
        stable = { top, bottom, mask: prev.mask }
      }
    }
    // 未裁剪前的总长：下面判断「首帧尾部固定带」要用它
    const fullLen = alongOf(canvas)
    // 固定头保留第一份，只排除后续帧中的重复内容；不能把首屏标题直接切掉。
    if (bottom > 0 && bottomPristineRef.current && fullLen === viewportRef.current + len) {
      canvas = sliceAlong(canvas, 0, alongOf(canvas) - bottom)
      bottomPristineRef.current = false
    }
    const contentTop = frameTop + top
    const contentLen = len - top - bottom
    const y = Math.round(contentTop)
    const topAdd = y < 0 ? -y : 0
    const bottomAdd = Math.max(0, y + contentLen - alongOf(canvas))
    // 位移超过一屏内容或固定带把内容挤没了，说明对不上，别再往图里塞脏数据
    if (contentLen <= 8 || topAdd > contentLen || bottomAdd > contentLen) return false
    if (alongOf(canvas) + topAdd + bottomAdd > MAX_STITCH) {
      note('已经到最长了，可以先裁掉不要的部分')
      return false
    }
    const seam = (add: number, srcStart: number, canvasEnd: number) => {
      if (add < 2) return 'ok' as const
      let join = 0
      let joinN = 0
      for (let i = 1; i <= 14; i += 1) {
        const err = rowSad(canvas, frame, canvasEnd - i, srcStart - i, axis)
        if (!Number.isFinite(err)) break
        join += err
        joinN += 1
      }
      if (joinN >= 6 && join / joinN > 22) return 'lost' as const
      let dup = 0
      let dupN = 0
      const probe = Math.min(6, add)
      for (let i = 0; i < probe; i += 1) {
        dup += rowSad(canvas, frame, canvasEnd - probe + i, srcStart + i, axis)
        dupN += 1
      }
      if (dupN && dup / dupN < 7) return 'dup' as const
      return 'ok' as const
    }
    if (bottomAdd > 0) {
      const srcStart = len - bottom - bottomAdd
      if (seam(bottomAdd, srcStart, alongOf(canvas)) !== 'ok') return false
    }
    if (topAdd > 0) {
      let join = 0
      let joinN = 0
      for (let i = 0; i < 14; i += 1) {
        const err = rowSad(canvas, frame, i, top + topAdd + i, axis)
        if (!Number.isFinite(err)) break
        join += err
        joinN += 1
      }
      if (joinN >= 6 && join / joinN > 22) return false
      let dup = 0
      let dupN = 0
      const probe = Math.min(6, topAdd)
      for (let i = 0; i < probe; i += 1) {
        dup += rowSad(canvas, frame, probe - 1 - i, top + topAdd - 1 - i, axis)
        dupN += 1
      }
      if (dupN && dup / dupN < 7) return false
    }
    let output = canvas
    let viewY = frameTop
    let changed = false
    if (topAdd || bottomAdd) {
      const next = document.createElement('canvas')
      const along = alongOf(canvas) + topAdd + bottomAdd
      next.width = axis === 'y' ? cross : along
      next.height = axis === 'y' ? along : cross
      const ctx = next.getContext('2d')
      if (!ctx) return false
      if (axis === 'y') ctx.drawImage(canvas, 0, topAdd)
      else ctx.drawImage(canvas, topAdd, 0)
      if (topAdd > 0) {
        if (axis === 'y') ctx.drawImage(frame, 0, top, cross, topAdd, 0, 0, cross, topAdd)
        else ctx.drawImage(frame, top, 0, topAdd, cross, 0, 0, topAdd, cross)
      }
      if (bottomAdd > 0) {
        const srcStart = len - bottom - bottomAdd
        const dst = topAdd + alongOf(canvas)
        if (axis === 'y') ctx.drawImage(frame, 0, srcStart, cross, bottomAdd, 0, dst, cross, bottomAdd)
        else ctx.drawImage(frame, srcStart, 0, bottomAdd, cross, dst, 0, bottomAdd, cross)
      }
      output = next
      viewY = frameTop + topAdd
      changed = true
      if (topAdd) topPristineRef.current = false
      if (bottomAdd) bottomPristineRef.current = false
    }
    const reverse = expectRef.current !== 0 && Math.sign(shift) !== Math.sign(expectRef.current)
    if (autoCropRef.current && reverse && shift <= -4) {
      const end = viewY + top + contentLen
      if (end < alongOf(output) - 4) {
        output = sliceAlong(output, 0, end)
        changed = true
        note('往回滚，已裁掉多出来的尾部')
      }
    } else if (autoCropRef.current && reverse && shift >= 4) {
      const start = viewY + top
      if (start > 4) {
        output = sliceAlong(output, start, alongOf(output) - start)
        viewY -= start
        changed = true
        note('往回滚，已裁掉多出来的头部')
      }
    }
    canvasRef.current = output
    bandsRef.current = stable
    publish(viewY, changed)
    markTracked(true)
    return true
  }

  onFrameRef.current = async (frame) => {
    if (frame.still || !frame.dataUrl) {
      handleStill()
      return
    }
    const image = await loadImage(frame.dataUrl)
    if (!image.naturalWidth || !image.naturalHeight) return
    const axis = axisRef.current
    const stitch = canvasRef.current
    // 冻结首帧和后面的抓屏差一两个像素时，不能把后续帧整段丢掉
    let frameW = image.naturalWidth
    let frameH = image.naturalHeight
    if (stitch) {
      const stitchCross = axis === 'y' ? stitch.width : stitch.height
      const frameCross = axis === 'y' ? image.naturalWidth : image.naturalHeight
      if (Math.abs(frameCross - stitchCross) > 12) return
      if (axis === 'y') frameW = stitch.width
      else frameH = stitch.height
    }
    const temp = document.createElement('canvas')
    temp.width = frameW
    temp.height = frameH
    const ctx = temp.getContext('2d', { willReadFrequently: true })
    if (!ctx) return
    ctx.drawImage(image, 0, 0, frameW, frameH)
    const data = ctx.getImageData(0, 0, temp.width, temp.height)
    const sig = buildSig(data.data, temp.width, temp.height, axis)
    const len = sig.n
    frameLenRef.current = len
    setFrameLen(len)

    if (!canvasRef.current) {
      canvasRef.current = temp
      expectRef.current = 0
      stillSinceRef.current = 0
      bandsRef.current = NO_BANDS
      topPristineRef.current = true
      bottomPristineRef.current = true
      publish(0, true)
      markTracked(true)
      prevSigRef.current = sig
      liveBaselinePendingRef.current = true
      note('在蓝框里慢慢滚动，绿框是拼接预览')
      maybeStep()
      return
    }

    const nudge = axis === 'y' ? frame.nudgeY ?? 0 : frame.nudgeX ?? 0
    if (Math.abs(nudge) >= 8) {
      if (Math.abs(nudge) > len * 0.82) {
        note('拖得太快了，慢慢拖')
        return
      }
      // 拖框移动时画面里的吸顶/吸底带也跟着位移，上一帧的固定带已经失效
      if (!commitFrame(temp, viewportRef.current + nudge, nudge, NO_BANDS)) {
        markTracked(false)
        note('拖动后的画面对不齐，慢慢拖')
        return
      }
      expectRef.current = nudge
      prevSigRef.current = sig
      liveBaselinePendingRef.current = false
      return
    }

    const prev = prevSigRef.current
    const quick = prev && prev.n === sig.n ? matchPrev(prev, sig, expectRef.current) : null
    if (quick === 'still') {
      const wasLost = lostRef.current
      if (liveBaselinePendingRef.current) {
        canvasRef.current = temp
        liveBaselinePendingRef.current = false
        publish(0, true)
      }
      prevSigRef.current = sig
      if (wasLost) {
        markTracked(true)
        note('已经回到绿框，可以继续滚动')
      }
      handleStill()
      return
    }
    if (quick) {
      const viewport = viewportRef.current
      const wasLost = lostRef.current
      const reverse = expectRef.current !== 0 && Math.sign(quick.shift) !== Math.sign(expectRef.current)
      stillSinceRef.current = 0
      prevSigRef.current = sig
      liveBaselinePendingRef.current = false
      if (!commitFrame(temp, viewport + quick.shift, quick.shift, quick.bands)) {
        markTracked(false)
        note('这一帧和上一帧对不齐，已暂停拼接')
        return
      }
      expectRef.current = quick.shift
      if (wasLost) note('已经回到绿框')
      else if (reverse && !autoCropRef.current) note('方向反了：开自动裁剪可裁掉多出来的一段')
      maybeStep()
      return
    }
    markTracked(false)
    note('没有找到可靠重叠，已暂停拼接；往回滚到绿框再继续')
  }

  useEffect(() => {
    const bar = longBarRef.current
    if (!bar) return
    const sync = () =>
      setLongBarSize({
        width: Math.ceil(bar.getBoundingClientRect().width) || 560,
        height: Math.ceil(bar.getBoundingClientRect().height) || 40,
      })
    sync()
    const observer = new ResizeObserver(sync)
    observer.observe(bar)
    return () => observer.disconnect()
  }, [bounds, origin])

  useEffect(() => {
    const src = canvasRef.current
    const view = viewRef.current
    if (!src || !view) return
    const scale = scaleRef.current || (axisRef.current === 'y'
      ? Math.min(1, 220 / src.width)
      : Math.min(1, 180 / src.height))
    view.width = Math.max(1, Math.round(src.width * scale))
    view.height = Math.max(1, Math.round(src.height * scale))
    view.getContext('2d')?.drawImage(src, 0, 0, view.width, view.height)
  }, [rev, stitchH, stitchW, bounds, origin, axis])

  useEffect(() => {
    const scroller = scrollerRef.current
    if (!scroller || !frameLen) return
    const scale = scaleRef.current
    const bands = bandsRef.current
    const start = (viewportY + bands.top) * scale
    const size = Math.max(8, (frameLen - bands.top - bands.bottom) * scale)
    if (axisRef.current === 'y') {
      const top = scroller.scrollTop
      const bottom = top + scroller.clientHeight
      if (start < top + 8 || start + size > bottom - 8) {
        scroller.scrollTop = Math.max(0, start - (scroller.clientHeight - size) / 2)
      }
    } else {
      const left = scroller.scrollLeft
      const right = left + scroller.clientWidth
      if (start < left + 8 || start + size > right - 8) {
        scroller.scrollLeft = Math.max(0, start - (scroller.clientWidth - size) / 2)
      }
    }
  }, [viewportY, frameLen, stitchH, stitchW, bounds, axis])

  useEffect(() => {
    if (!cap) return
    let halt = () => {}
    let liveStarted = false
    const ensureLive = () => {
      if (liveStarted) return
      liveStarted = true
      let dead = false
      let stream: MediaStream | null = null
      let timer = 0
      let dark = 0
      let armed = false
      let lastSig = ''
      const video = document.createElement('video')
      video.muted = true
      video.playsInline = true
      const canvas = document.createElement('canvas')
      const ctx = canvas.getContext('2d', { willReadFrequently: true })
      const stop = () => {
        dead = true
        window.clearInterval(timer)
        stream?.getTracks().forEach((track) => track.stop())
        video.srcObject = null
      }
      halt = stop
      void (async () => {
        try {
          stream = await navigator.mediaDevices.getDisplayMedia({
            video: { frameRate: 12 },
            audio: false,
          })
        } catch {
          liveStarted = false
          void cap.scrollLive(false)
          return
        }
        if (dead) {
          stream.getTracks().forEach((track) => track.stop())
          return
        }
        video.srcObject = stream
        try {
          await video.play()
        } catch {
          stop()
          liveStarted = false
          void cap.scrollLive(false)
          return
        }
        timer = window.setInterval(() => {
          if (dead || !ctx || video.readyState < 2) return
          const origin = originRef.current
          const box = boundsRef.current
          if (!origin || !box || !origin.width || !origin.height || !box.width || !box.height || !video.videoWidth) return
          const rx = video.videoWidth / origin.width
          const ry = video.videoHeight / origin.height
          const pad = 8
          const sx = Math.max(0, (box.x - origin.x) * rx + pad)
          const sy = Math.max(0, (box.y - origin.y) * ry + pad)
          const sw = Math.max(1, Math.min(video.videoWidth - sx, box.width * rx - pad * 2))
          const sh = Math.max(1, Math.min(video.videoHeight - sy, box.height * ry - pad * 2))
          const w = Math.max(1, Math.round(sw))
          const h = Math.max(1, Math.round(sh))
          if (canvas.width !== w) canvas.width = w
          if (canvas.height !== h) canvas.height = h
          ctx.drawImage(video, sx, sy, sw, sh, 0, 0, w, h)
          const sample = ctx.getImageData(0, 0, Math.min(24, w), Math.min(24, h)).data
          let sum = 0
          let sum2 = 0
          let n = 0
          for (let i = 0; i < sample.length; i += 16) {
            const v = sample[i] + sample[i + 1] + sample[i + 2]
            sum += v
            sum2 += v * v
            n += 1
          }
          const mean = n ? sum / n : 0
          const variance = n ? sum2 / n - mean * mean : 0
          if (mean < 8 && variance < 12) {
            dark += 1
            if (!armed && dark >= 5) {
              stop()
              liveStarted = false
              void cap.scrollLive(false)
            }
            return
          }
          dark = 0
          if (!armed) {
            armed = true
            void cap.scrollLive(true)
          }
          let sig = w * 131 + h
          const step = Math.max(4, Math.floor(h / 24))
          const mid = Math.floor(w * 0.45)
          for (let y = 0; y < h; y += step) {
            const px = ctx.getImageData(mid, y, 1, 1).data
            sig = (Math.imul(sig, 33) + px[0] + px[1] + px[2]) >>> 0
          }
          const mark = String(sig)
          if (mark === lastSig) return
          lastSig = mark
          const dataUrl = canvas.toDataURL('image/jpeg', 0.7)
          queueRef.current = queueRef.current
            .then(() => onFrameRef.current({ dataUrl, width: w, height: h }))
            .catch(() => {})
        }, 420)
      })()
    }
    const offFrame = cap.onScrollFrame((frame) => {
      queueRef.current = queueRef.current.then(() => onFrameRef.current(frame)).catch(() => {
        note('这一帧没接上，回到绿框再滚')
      })
    })
    const offMeta = cap.onScrollMeta((meta: ScrollMeta) => {
      originRef.current = meta.origin
      setOrigin(meta.origin)
      if (!dragRef.current) {
        boundsRef.current = meta.bounds
        setBounds(meta.bounds)
      }
      if (meta.axis !== axisRef.current) {
        axisRef.current = meta.axis
        setAxis(meta.axis)
        canvasRef.current = null
        liveBaselinePendingRef.current = false
        bandsRef.current = NO_BANDS
        frameLenRef.current = 0
        expectRef.current = 0
        stillSinceRef.current = 0
        topPristineRef.current = true
        bottomPristineRef.current = true
        setFrameLen(0)
        publish(0, true)
        markTracked(true)
        note(meta.axis === 'y' ? '已切到纵向，重新滚动拼接' : '已切到横向，重新滚动拼接')
      }
      if (meta.sourceId) ensureLive()
    })
    const offFlags = cap.onScrollFlags((flags) => {
      pausedRef.current = flags.paused
      setPaused(flags.paused)
      autoRef.current = flags.auto
      setAuto(flags.auto)
      if (flags.auto) maybeStep()
    })
    const offCrop = cap.onScrollCrop((which) => {
      if (which === 'top') cropTopRef.current()
      else cropBottomRef.current()
    })
    const offCmd = cap.onScrollCmd((cmd) => {
      if (cmd === 'edit') editRef.current()
      else ocrRef.current()
    })
    void cap.scrollReady()
    return () => {
      halt()
      offFrame()
      offMeta()
      offFlags()
      offCrop()
      offCmd()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cap])

  useEffect(() => {
    const onMove = (event: MouseEvent) => {
      if (dragRef.current) return
      const el = document.elementFromPoint(event.clientX, event.clientY)
      const on = !!el?.closest('[data-hit]')
      if (on === hitRef.current) return
      hitRef.current = on
      cap?.setScrollInteractive(on)
    }
    const onLeave = () => {
      if (dragRef.current) return
      if (!hitRef.current) return
      hitRef.current = false
      cap?.setScrollInteractive(false)
    }
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseleave', onLeave)
    return () => {
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseleave', onLeave)
    }
  }, [cap])

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.target instanceof HTMLTextAreaElement || event.target instanceof HTMLInputElement) {
        if (event.key === 'Escape') setOcrText(null)
        return
      }
      const mod = event.ctrlKey || event.metaKey
      if (!mod) return
      if (event.code === 'KeyC') {
        event.preventDefault()
        void finishRef.current()
      } else if (event.code === 'KeyS') {
        event.preventDefault()
        void saveRef.current()
      } else if (event.code === 'KeyT') {
        event.preventDefault()
        void pinRef.current()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  const setHit = (on: boolean) => {
    hitRef.current = on
    cap?.setScrollInteractive(on)
  }

  const onGripDown = (event: ReactPointerEvent<HTMLButtonElement>) => {
    if (!boundsRef.current || !originRef.current) return
    event.preventDefault()
    event.stopPropagation()
    dragRef.current = true
    setHit(true)
    const startX = event.clientX
    const startY = event.clientY
    const start = boundsRef.current
    const display = originRef.current
    const move = (ev: PointerEvent) => {
      const vertical = axisRef.current === 'y'
      let x = vertical && !pausedRef.current ? start.x : start.x + (ev.clientX - startX)
      let y = !vertical && !pausedRef.current ? start.y : start.y + (ev.clientY - startY)
      const maxX = display.x + display.width - start.width
      const maxY = display.y + display.height - start.height
      const next = {
        x: Math.round(Math.max(display.x, Math.min(x, maxX))),
        y: Math.round(Math.max(display.y, Math.min(y, maxY))),
        width: start.width,
        height: start.height,
      }
      boundsRef.current = next
      setBounds(next)
      void cap?.scrollMove(next)
    }
    const up = () => {
      dragRef.current = false
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', up)
      const el = document.elementFromPoint(event.clientX, event.clientY)
      const still = !!el?.closest('[data-hit]')
      hitRef.current = still
      cap?.setScrollInteractive(still)
    }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up)
  }

  const onBarGripDown = (event: ReactPointerEvent<HTMLButtonElement>) => {
    const bar = longBarRef.current
    const display = originRef.current
    const selection = boundsRef.current
    if (!bar || !display || !selection) return
    event.preventDefault()
    event.stopPropagation()
    setHit(true)
    const startX = event.clientX
    const startY = event.clientY
    const start = { ...barOffRef.current }
    const startRect = bar.getBoundingClientRect()
    const previewRect = document.querySelector<HTMLElement>('.long-preview')?.getBoundingClientRect()
    const selectionBox = {
      x: selection.x - display.x,
      y: selection.y - display.y,
      width: selection.width,
      height: selection.height,
    }
    const intersects = (
      x: number,
      y: number,
      width: number,
      height: number,
      block: { x: number; y: number; width: number; height: number }
    ) => x < block.x + block.width && x + width > block.x && y < block.y + block.height && y + height > block.y
    const move = (ev: PointerEvent) => {
      const width = startRect.width
      const height = startRect.height
      let left = Math.max(8, Math.min(startRect.left + ev.clientX - startX, display.width - width - 8))
      let top = Math.max(8, Math.min(startRect.top + ev.clientY - startY, display.height - height - 8))
      const blocks = [
        selectionBox,
        ...(previewRect
          ? [{ x: previewRect.left, y: previewRect.top, width: previewRect.width, height: previewRect.height }]
          : []),
      ]
      if (blocks.some((block) => intersects(left, top, width, height, block))) {
        const gap = 10
        const candidates = [
          { x: selectionBox.x + (selectionBox.width - width) / 2, y: selectionBox.y + selectionBox.height + gap },
          { x: selectionBox.x + (selectionBox.width - width) / 2, y: selectionBox.y - gap - height },
          { x: selectionBox.x + selectionBox.width + gap, y: selectionBox.y },
          { x: selectionBox.x - gap - width, y: selectionBox.y },
        ].filter(
          (spot) =>
            spot.x >= 8 &&
            spot.y >= 8 &&
            spot.x + width <= display.width - 8 &&
            spot.y + height <= display.height - 8 &&
            !blocks.some((block) => intersects(spot.x, spot.y, width, height, block))
        )
        const nearest = candidates.reduce<{ x: number; y: number } | null>((best, spot) => {
          if (!best) return spot
          const distance = Math.hypot(spot.x - left, spot.y - top)
          const bestDistance = Math.hypot(best.x - left, best.y - top)
          return distance < bestDistance ? spot : best
        }, null)
        if (nearest) {
          left = nearest.x
          top = nearest.y
        } else {
          return
        }
      }
      const next = {
        x: start.x + (left - startRect.left),
        y: start.y + (top - startRect.top),
      }
      barOffRef.current = next
      setBarOff(next)
    }
    const up = (ev: PointerEvent) => {
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', up)
      const el = document.elementFromPoint(ev.clientX, ev.clientY)
      const still = !!el?.closest('[data-hit]')
      hitRef.current = still
      cap?.setScrollInteractive(still)
    }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up)
  }

  const snapshot = () => canvasRef.current?.toDataURL('image/png') || ''

  const finish = async () => {
    if (busy) return
    const dataUrl = snapshot()
    if (!dataUrl) return
    setBusy(true)
    const copied = await copyImageToClipboard(dataUrl)
    if (!copied) {
      note('写入剪贴板失败，可以再点一次复制')
      setBusy(false)
      return
    }
    await cap?.scrollDone(dataUrl, { insert: false, copy: false, save: false })
    setBusy(false)
  }

  const pin = async () => {
    const dataUrl = snapshot()
    if (!dataUrl) return
    await cap?.pin(dataUrl)
    await cap?.scrollDone(dataUrl, { insert: false, copy: false, save: false })
  }

  const save = async () => {
    const dataUrl = snapshot()
    if (!dataUrl) return
    await cap?.saveAs(dataUrl)
    await cap?.scrollDone(dataUrl, { insert: false, copy: false, save: false })
  }

  const edit = async () => {
    const dataUrl = snapshot()
    if (!dataUrl || !boundsRef.current) return
    await cap?.editImage(dataUrl, boundsRef.current)
  }

  const ocr = async () => {
    const dataUrl = snapshot()
    if (!dataUrl || busy) return
    setBusy(true)
    note('正在识别文字…')
    try {
      const text = await cap?.ocr(dataUrl)
      setOcrText(text || '（没有识别到文字）')
    } catch (error) {
      note(error instanceof Error ? error.message : '识别失败')
    } finally {
      setBusy(false)
    }
  }

  const insertDoc = async () => {
    const dataUrl = snapshot()
    if (!dataUrl) return
    setMoreOpen(false)
    await cap?.scrollDone(dataUrl, { insert: true, save: true })
  }

  const finishRef = useRef(finish)
  const saveRef = useRef(save)
  const pinRef = useRef(pin)
  finishRef.current = finish
  saveRef.current = save
  pinRef.current = pin
  editRef.current = () => void edit()
  ocrRef.current = () => void ocr()

  const togglePause = async () => {
    if (paused) {
      await cap?.scrollResume()
      setPaused(false)
      note('继续滚动拼接')
    } else {
      await cap?.scrollPause()
      setPaused(true)
      setAuto(false)
      note('已暂停。可以拖把手挪动选区')
    }
  }

  const toggleAuto = async () => {
    const next = !auto
    setAuto(next)
    autoRef.current = next
    stillSinceRef.current = 0
    lastStepRef.current = 0
    await cap?.scrollAuto(next)
    note(next ? '自动滚动：把鼠标放在蓝框里' : '已停止自动滚动')
    if (next) maybeStep()
  }

  const chooseAxis = async (next: Axis) => {
    setDirOpen(false)
    if (next === axis) return
    await cap?.scrollAxis(next)
  }

  const local = bounds && origin
    ? {
        x: bounds.x - origin.x,
        y: bounds.y - origin.y,
        w: bounds.width,
        h: bounds.height,
      }
    : null

  let previewW = 240
  let previewLeft = 0
  let previewTop = 0
  let previewH = 0
  let barLeft = 0
  let barTop = 0
  let gripLeft = 0
  let gripTop = 0
  let showGrip = false
  let scale = 1

  if (local && origin) {
    const gap = 12
    const hits = (
      x: number,
      y: number,
      w: number,
      h: number,
      box: { x: number; y: number; w: number; h: number }
    ) => x < box.x + box.w && x + w > box.x && y < box.y + box.h && y + h > box.y
    const sel = { x: local.x, y: local.y, w: local.w, h: local.h }
    const free = [
      { side: 'right', x: local.x + local.w + gap, y: local.y, w: origin.width - local.x - local.w - gap - 8, h: origin.height - local.y - 8 },
      { side: 'left', x: 8, y: local.y, w: local.x - gap - 8, h: origin.height - local.y - 8 },
      { side: 'bottom', x: local.x, y: local.y + local.h + gap, w: origin.width - local.x - 8, h: origin.height - local.y - local.h - gap - 8 },
      { side: 'top', x: local.x, y: 8, w: origin.width - local.x - 8, h: local.y - gap - 8 },
    ].filter((band) => band.w >= 104 && band.h >= 72)
    const srcW = Math.max(1, stitchW || local.w)
    const srcH = Math.max(1, stitchH || local.h)
    const preferredW = Math.min(220, Math.max(128, Math.round(local.w * 0.36)))
    const preferredH = Math.min(Math.round(origin.height * 0.58), Math.max(120, local.h))
    const slot =
      free.find((band) => (band.side === 'right' || band.side === 'left') && band.w >= 128) ||
      free.find((band) => band.side === 'bottom' || band.side === 'top') ||
      free[0]
    if (slot) {
      const innerW = Math.max(96, Math.min(slot.w, preferredW))
      const innerH = Math.max(64, Math.min(slot.h, preferredH) - 28)
      scale = Math.min(1, innerW / srcW, innerH / srcH)
      previewW = Math.max(120, Math.round(srcW * scale))
      previewH = Math.round(srcH * scale) + 28
      previewLeft = slot.side === 'left' ? slot.x + slot.w - previewW : slot.x
      previewTop = slot.side === 'top' ? slot.y + slot.h - previewH : slot.y
    }
    const previewBox = { x: previewLeft, y: previewTop, w: previewW, h: previewH }
    const barW = Math.min(longBarSize.width, origin.width - 16)
    const barH = longBarSize.height
    const barCandidates = [
      { x: local.x + (local.w - barW) / 2, y: local.y + local.h + gap },
      { x: local.x + (local.w - barW) / 2, y: local.y - gap - barH },
      { x: local.x + local.w + gap, y: local.y + local.h - barH },
      { x: local.x - gap - barW, y: local.y + local.h - barH },
    ]
    const barSpot = barCandidates.find(
      (spot) =>
        spot.x >= 8 &&
        spot.y >= 8 &&
        spot.x + barW <= origin.width - 8 &&
        spot.y + barH <= origin.height - 8 &&
        !hits(spot.x, spot.y, barW, barH, sel) &&
        !hits(spot.x, spot.y, barW, barH, previewBox)
    )
    if (barSpot) {
      barLeft = barSpot.x + barOff.x
      barTop = barSpot.y + barOff.y
      if (hits(barLeft, barTop, barW, barH, sel) || hits(barLeft, barTop, barW, barH, previewBox)) {
        barLeft = barSpot.x
        barTop = barSpot.y
      }
    } else {
      const clamped = barCandidates.map((spot) => ({
        x: Math.max(8, Math.min(spot.x, origin.width - barW - 8)),
        y: Math.max(8, Math.min(spot.y, origin.height - barH - 8)),
      }))
      const overlapArea = (spot: { x: number; y: number }) => {
        const area = (box: { x: number; y: number; w: number; h: number }) => {
          const w = Math.max(0, Math.min(spot.x + barW, box.x + box.w) - Math.max(spot.x, box.x))
          const h = Math.max(0, Math.min(spot.y + barH, box.y + box.h) - Math.max(spot.y, box.y))
          return w * h
        }
        return area(sel) * 10 + area(previewBox)
      }
      const best = clamped.reduce((winner, spot) => overlapArea(spot) < overlapArea(winner) ? spot : winner, clamped[0])
      barLeft = best.x
      barTop = best.y
    }
    const gripW = 30
    const gripH = 46
    const gripSpot = [
      { x: local.x - gap - gripW, y: local.y + (local.h - gripH) / 2 },
      { x: local.x + local.w + gap, y: local.y + (local.h - gripH) / 2 },
    ].find(
      (spot) =>
        spot.x >= 8 &&
        spot.y >= 8 &&
        spot.x + gripW <= origin.width - 8 &&
        spot.y + gripH <= origin.height - 8 &&
        !hits(spot.x, spot.y, gripW, gripH, sel) &&
        !hits(spot.x, spot.y, gripW, gripH, previewBox)
    )
    if (gripSpot) {
      gripLeft = gripSpot.x
      gripTop = gripSpot.y
      showGrip = true
    }
  }

  scaleRef.current = scale
  const bands = bandsRef.current
  const nowStart = (viewportY + bands.top) * scale
  const nowSize = Math.max(8, (frameLen - bands.top - bands.bottom) * scale)
  const stageW = Math.max(1, Math.round(stitchW * scale))
  const stageH = Math.max(1, Math.round(stitchH * scale))
  const showNow = tracked && frameLen > 0 && (axis === 'y' ? stitchH > frameLen + 6 : stitchW > frameLen + 6)
  const closeMenus = () => {
    setDirOpen(false)
    setCropOpen(false)
    setMoreOpen(false)
    setHelpOpen(false)
  }

  return (
    <div
      className="long-root"
      onPointerDown={() => closeMenus()}
      onContextMenu={(event) => {
        event.preventDefault()
        void cap?.scrollCancel()
      }}
    >
      {local && origin ? (
        <>
          <div className="long-dim" style={{ left: 0, top: 0, width: origin.width, height: local.y }} />
          <div className="long-dim" style={{ left: 0, top: local.y, width: local.x, height: local.h }} />
          <div
            className="long-dim"
            style={{ left: local.x + local.w, top: local.y, width: Math.max(0, origin.width - local.x - local.w), height: local.h }}
          />
          <div
            className="long-dim"
            style={{ left: 0, top: local.y + local.h, width: origin.width, height: Math.max(0, origin.height - local.y - local.h) }}
          />
          <div className="long-frame" style={{ left: local.x - 8, top: local.y - 8, width: local.w + 16, height: local.h + 16 }} />
          {showGrip ? (
            <button
              className="long-grip"
              data-hit
              style={{ left: gripLeft, top: gripTop }}
              title={paused ? '按住拖动，上下左右微调选区' : '按住拖动，微调选区位置'}
              onPointerDown={onGripDown}
            >
              <span />
              <span />
              <span />
              <span />
              <span />
              <span />
            </button>
          ) : null}
          {previewHidden ? (
            <button
              className="long-preview-chip"
              data-hit
              style={{ left: previewLeft, top: previewTop }}
              title="显示拼接预览"
              onClick={() => setPreviewHidden(false)}
            >
              <Icon name="scan" />
              预览
            </button>
          ) : (
            <div
              className="long-preview"
              data-hit
              style={{ left: previewLeft, top: previewTop, width: previewW, height: previewH }}
            >
              <div className="long-preview__head">
                <span>拼接预览</span>
                <button type="button" title="隐藏预览" onClick={() => setPreviewHidden(true)}>
                  <Icon name="close" />
                </button>
              </div>
              <div className="long-view" ref={scrollerRef}>
                <div className="long-stage" style={{ width: stageW, height: stageH }}>
                  <canvas ref={viewRef} />
                  {showNow ? (
                    axis === 'y' ? (
                      <div className="long-now" style={{ top: nowStart, height: nowSize, left: 0, right: 0 }} />
                    ) : (
                      <div className="long-now" style={{ left: nowStart, width: nowSize, top: 0, bottom: 0 }} />
                    )
                  ) : null}
                </div>
              </div>
            </div>
          )}
          <div
            className="long-bar"
            ref={longBarRef}
            data-hit
            style={{ left: barLeft, top: barTop }}
            onPointerDown={(event) => event.stopPropagation()}
            onMouseLeave={() => closeMenus()}
          >
            <button className="long-bar__grip" title="拖动工具条" onPointerDown={onBarGripDown}>
              <i />
              <i />
              <i />
              <i />
              <i />
              <i />
            </button>
            <span className="long-bar__size" title="选区宽度 × 已经拼上的长度">
              {bounds?.width} × {axis === 'y' ? stitchH || bounds?.height : stitchW || bounds?.width}
            </span>
            <button
              type="button"
              className={auto ? 'is-on' : ''}
              title="自动滚动 (A)：鼠标放在蓝框里才会滚"
              onClick={() => void toggleAuto()}
            >
              <Icon name="auto" />
            </button>
            <div className="long-bar__pop">
              <button type="button" className="long-bar__dir" title={axis === 'y' ? '纵向滚动' : '横向滚动'} onClick={() => { closeMenus(); setDirOpen((v) => !v) }}>
                {axis === 'y' ? '纵向' : '横向'}
                <svg width="10" height="10" viewBox="0 0 24 24" aria-hidden="true">
                  <path d="m7 10 5 5 5-5" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" />
                </svg>
              </button>
              {dirOpen ? (
                <div className="long-menu">
                  <button className={axis === 'y' ? 'is-on' : ''} onClick={() => void chooseAxis('y')}>
                    纵向滚动
                    {axis === 'y' ? <Icon name="check" /> : null}
                  </button>
                  <button className={axis === 'x' ? 'is-on' : ''} onClick={() => void chooseAxis('x')}>
                    横向滚动
                    {axis === 'x' ? <Icon name="check" /> : null}
                  </button>
                </div>
              ) : null}
            </div>
            <button type="button" title={paused ? '继续 (L)' : '暂停 (L)：暂停后可拖动选区'} onClick={() => void togglePause()}>
              <Icon name={paused ? 'play' : 'pause'} />
            </button>
            <div className="long-bar__pop">
              <button type="button" title="快捷键帮助" onClick={() => { closeMenus(); setHelpOpen((v) => !v) }}>
                <Icon name="info" />
              </button>
              {helpOpen ? (
                <div className="long-menu long-help">
                  <div><kbd>滚轮</kbd>在蓝框里滚动拼接</div>
                  <div><kbd>A</kbd>自动滚动 / 停止</div>
                  <div><kbd>L</kbd>暂停 / 继续</div>
                  <div><kbd>J</kbd><kbd>K</kbd>裁掉头部 / 尾部</div>
                  <div><kbd>E</kbd>标注拼接结果</div>
                  <div><kbd>Shift+C</kbd>识别文字</div>
                  <div><kbd>Esc</kbd>取消长截图</div>
                  <div className="is-tip">选区里别放固定侧栏、标题栏和滚动条，滚动慢一点更准</div>
                </div>
              ) : null}
            </div>
            <div className="long-bar__pop">
              <button type="button" title="裁剪 (J / K)" onClick={() => { closeMenus(); setCropOpen((v) => !v) }}>
                <Icon name="scissors" />
              </button>
              {cropOpen ? (
                <div className="long-menu">
                  <button onClick={() => { setCropOpen(false); cropTop() }}>
                    {axis === 'y' ? '裁掉顶部' : '裁掉左侧'}
                    <kbd>J</kbd>
                  </button>
                  <button onClick={() => { setCropOpen(false); cropBottom() }}>
                    {axis === 'y' ? '裁掉底部' : '裁掉右侧'}
                    <kbd>K</kbd>
                  </button>
                  <button
                    className={autoCrop ? 'is-on' : ''}
                    onClick={() => {
                      setAutoCrop((v) => !v)
                      note(!autoCrop ? '已打开自动裁剪' : '已关闭自动裁剪')
                    }}
                  >
                    回滚自动裁剪
                    {autoCrop ? <Icon name="check" /> : null}
                  </button>
                </div>
              ) : null}
            </div>
            <i className="long-bar__sep" />
            <button type="button" title="标注拼接结果 (E)" onClick={() => void edit()}>
              <Icon name="edit" />
            </button>
            <button type="button" title="识别文字 (Shift+C)" disabled={busy} onClick={() => void ocr()}>
              <Icon name="ocr" />
            </button>
            <button type="button" title="贴到桌面 (Ctrl+T)" onClick={() => void pin()}>
              <Icon name="pin" />
            </button>
            <button type="button" title="保存 (Ctrl+S)" onClick={() => void save()}>
              <Icon name="save" />
            </button>
            <div className="long-bar__pop">
              <button
                type="button"
                className={`long-bar__caret ${moreOpen ? 'is-open' : ''}`}
                title="更多"
                aria-expanded={moreOpen}
                onClick={() => {
                  closeMenus()
                  setMoreOpen((v) => !v)
                }}
              >
                <Caret />
              </button>
              {moreOpen ? (
                <div className="long-menu">
                  <button onClick={() => void insertDoc()}>插入当前文档</button>
                  <button
                    onClick={() => {
                      setMoreOpen(false)
                      void (async () => {
                        const dataUrl = snapshot()
                        if (!dataUrl) return
                        const text = (await cap?.ocr(dataUrl)) || ''
                        if (!text.trim()) {
                          note('没有识别到文字')
                          return
                        }
                        await cap?.copyText(text)
                        note('已识别并复制文字')
                      })()
                    }}
                  >
                    识别并复制文字
                  </button>
                  <button onClick={() => { setMoreOpen(false); setPreviewHidden((v) => !v) }}>
                    {previewHidden ? '显示拼接预览' : '隐藏拼接预览'}
                  </button>
                </div>
              ) : null}
            </div>
            <button type="button" className="is-close" title="取消 (Esc)" onClick={() => void cap?.scrollCancel()}>
              <Icon name="close" />
            </button>
            <button type="button" title="复制并完成 (Ctrl+C)" disabled={busy} onClick={() => void finish()}>
              <Icon name="copy" />
            </button>
            {ocrText !== null ? (
              <div className="long-ocr">
                <div className="long-ocr__head">
                  <span>识别结果</span>
                  <button onClick={() => setOcrText(null)}>关闭</button>
                </div>
                <textarea
                  value={ocrText}
                  onChange={(event) => setOcrText(event.target.value)}
                  onFocus={() => cap?.setScrollKeys(false)}
                  onBlur={() => cap?.setScrollKeys(true)}
                />
                <div className="long-ocr__acts">
                  <button
                    onClick={() => {
                      if (ocrText) void cap?.copyText(ocrText)
                      note('已复制文字')
                    }}
                  >
                    复制文字
                  </button>
                </div>
              </div>
            ) : null}
          </div>
          {hint ? <div className="long-hint">{hint}</div> : null}
        </>
      ) : null}
    </div>
  )
}