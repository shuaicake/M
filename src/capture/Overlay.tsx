import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { CaptureDecor, CaptureDisplay, CaptureHistoryItem, CaptureHistorySnapshot, CaptureSession, ScrollMeta } from '../types'
import { COLORS, arrowCtrl, arrowMid, buildTextOp, measureOpText, measureTextWidth, renderOps, type Op, type Tool } from './draw'
import { copyImageToClipboard } from './clipboard'

type Phase = 'idle' | 'drag' | 'done'

interface Rect {
  x: number
  y: number
  w: number
  h: number
}

type GroupId = 'shape' | 'pen' | 'arrow' | 'text' | 'mosaic'

/**
 * 等「这一帧已经提交给合成器」。
 *
 * 窗口在 ready() 之前一直是隐藏的（`visible(false)`），隐藏窗口的 rAF 会被
 * 彻底暂停。这里必须有纯时间的兜底：用 `setTimeout` 而不是 rAF 作为主路径，
 * 否则整个初始化链就会卡在这里，ready() 永远执行不到。
 *
 * 超时从 120ms 降到 32ms：隐藏窗口里 rAF 本来就不跑，等 120ms 纯属浪费，
 * 32ms 足够覆盖合成器的一次提交（60fps 下约两帧）。
 */
function nextFrame(maxWait = 32): Promise<void> {
  return new Promise((resolve) => {
    let settled = false
    const done = () => {
      if (settled) return
      settled = true
      resolve()
    }
    // rAF 能跑就跑（窗口已可见时），跑不了就交给超时
    requestAnimationFrame(() => requestAnimationFrame(done))
    window.setTimeout(done, maxWait)
  })
}

/** 纯定时器等待：不依赖 rAF，隐藏窗口里也一定会到点。 */
function wait(ms: number): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, ms))
}

const GROUPS: { id: GroupId; variants: { id: Tool; label: string; key: string }[] }[] = [
  {
    id: 'shape',
    variants: [
      { id: 'rect', label: '矩形', key: 'R' },
      { id: 'ellipse', label: '椭圆', key: 'O' },
      { id: 'highlight', label: '高亮', key: 'U' },
    ],
  },
  {
    id: 'pen',
    variants: [
      { id: 'pen', label: '画笔', key: 'P' },
      { id: 'marker', label: '荧光笔', key: 'H' },
    ],
  },
  {
    id: 'arrow',
    variants: [
      { id: 'arrow', label: '箭头', key: 'A' },
      { id: 'line', label: '直线', key: 'I' },
      { id: 'poly', label: '折线', key: 'K' },
      { id: 'magnifier', label: '放大镜', key: 'Q' },
      { id: 'spotlight', label: '聚光', key: 'J' },
      { id: 'ruler', label: '标尺', key: 'F' },
    ],
  },
  {
    id: 'text',
    variants: [
      { id: 'text', label: '文字', key: 'T' },
      { id: 'watermark', label: '水印', key: 'Y' },
      { id: 'sticker', label: '贴纸', key: 'E' },
    ],
  },
  {
    id: 'mosaic',
    variants: [
      { id: 'mosaic', label: '马赛克', key: 'M' },
      { id: 'blur', label: '模糊', key: 'B' },
      { id: 'automosaic', label: '自动马赛克', key: 'X' },
      { id: 'eraser', label: '橡皮擦', key: 'Z' },
    ],
  },
]

const KEY_TOOL = new Map<string, Tool>()
for (const group of GROUPS) {
  for (const variant of group.variants) {
    if (variant.key) KEY_TOOL.set(variant.key.toLowerCase(), variant.id)
  }
}
KEY_TOOL.set('n', 'step')

const STICKERS = ['✅', '❌', '❗', '⭐', '❤️', '🔥', '💡', '👍']

/** 快捷键提示面板：文案随阶段变化（参照 PixPin 的三段式） */
interface KeyTip {
  caps: string[]
  label: string
}

const KEY_TIPS: Record<'idle' | 'drag' | 'done', KeyTip[]> = {
  idle: [
    { caps: ['W', 'A', 'S', 'D'], label: '移动鼠标光标' },
    { caps: ['鼠标滚轮'], label: '选择上层或下层 UI 元素' },
    { caps: ['Shift+C'], label: '检测文本并复制' },
    { caps: [',', '.'], label: '查看截图历史记录' },
    { caps: ['R', 'Shift+R'], label: '使用历史截图区域' },
    { caps: ['`'], label: '显示/隐藏截图里的鼠标' },
    { caps: ['Ctrl+Tab'], label: '切换至自由截图' },
    { caps: ['Tab'], label: '切换检测窗口或元素' },
    { caps: ['L', 'G'], label: '长截图/录制视频' },
    { caps: ['Ctrl+T'], label: '贴图' },
    { caps: ['F1'], label: '显示/隐藏快捷键提示' },
  ],
  drag: [
    { caps: ['W', 'A', 'S', 'D'], label: '移动鼠标光标' },
    { caps: ['`'], label: '显示/隐藏截图里的鼠标' },
    { caps: ['F1'], label: '显示/隐藏快捷键提示' },
  ],
  done: [
    { caps: ['W', 'A', 'S', 'D'], label: '移动鼠标光标' },
    { caps: ['Shift+C'], label: '检测文本并复制' },
    { caps: ['`'], label: '显示/隐藏截图里的鼠标' },
    { caps: ['L', 'G'], label: '长截图/录制视频' },
    { caps: ['Ctrl+T'], label: '贴图' },
    { caps: ['Ctrl+Shift+S'], label: '快速保存到上次目录' },
    { caps: ['空格'], label: '隐藏/显示工具条' },
    { caps: ['Ctrl+Shift+Z'], label: '清除所有标注' },
    { caps: ['F1'], label: '显示/隐藏快捷键提示' },
  ],
}

/** 这些工具支持滚轮调粗细 */
const WHEEL_WIDTH_TOOLS = new Set<Tool>(['rect', 'ellipse', 'arrow', 'line', 'pen', 'marker', 'text', 'step'])

function clamp(value: number, min: number, max: number) {
  return Math.min(max, Math.max(min, value))
}

/** 把颜色按比例和白色混合（PixPin 箭头中点手柄内部就是标注色 50% + 白） */
function mixWithWhite(hex: string, ratio = 0.5) {
  const raw = hex.replace('#', '')
  if (!/^[0-9a-fA-F]{6}$/.test(raw)) return '#f4f4f5'
  const r = Number.parseInt(raw.slice(0, 2), 16)
  const g = Number.parseInt(raw.slice(2, 4), 16)
  const b = Number.parseInt(raw.slice(4, 6), 16)
  const mix = (v: number) => Math.round(v * (1 - ratio) + 255 * ratio)
  return `rgb(${mix(r)}, ${mix(g)}, ${mix(b)})`
}

/** Slider 进度百分比（给 CSS 画填充轨道用） */
function rangePct(value: number, min: number, max: number) {
  if (max <= min) return '0%'
  return `${Math.round(((value - min) / (max - min)) * 100)}%`
}

const LINE_STYLES = [
  { id: 'solid', label: '实线', preview: undefined },
  { id: 'dash', label: '虚线', preview: '10 7' },
  { id: 'dot', label: '点线', preview: '1.5 7' },
  { id: 'long', label: '长虚线', preview: '18 8' },
  { id: 'dashdot', label: '点划线', preview: '14 6 2 6' },
  { id: 'sparse', label: '疏点', preview: '2 10' },
] as const

type LineStyleId = (typeof LINE_STYLES)[number]['id']

function dashFor(id: LineStyleId, width: number): number[] {
  if (id === 'dash') return [Math.max(4, width * 2.5), Math.max(3, width * 1.6)]
  if (id === 'dot') return [Math.max(1, width * 0.35), Math.max(3, width * 1.8)]
  if (id === 'long') return [Math.max(8, width * 4.2), Math.max(4, width * 1.8)]
  if (id === 'dashdot') return [Math.max(6, width * 3), Math.max(3, width * 1.3), Math.max(1, width * 0.4), Math.max(3, width * 1.3)]
  if (id === 'sparse') return [Math.max(1, width * 0.4), Math.max(5, width * 2.8)]
  return []
}

function LineSample({ dash }: { dash?: string }) {
  return (
    <svg viewBox="0 0 120 16" aria-hidden="true">
      <path d="M4 8h112" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeDasharray={dash} />
    </svg>
  )
}
const EDGE = 8
const HANDLES = ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w']

function edgeDir(rect: Rect, point: { x: number; y: number }, edge = EDGE): string | null {
  const nearL = Math.abs(point.x - rect.x) <= edge
  const nearR = Math.abs(point.x - (rect.x + rect.w)) <= edge
  const nearT = Math.abs(point.y - rect.y) <= edge
  const nearB = Math.abs(point.y - (rect.y + rect.h)) <= edge
  const inX = point.x >= rect.x - edge && point.x <= rect.x + rect.w + edge
  const inY = point.y >= rect.y - edge && point.y <= rect.y + rect.h + edge
  if (!inX || !inY || !(nearL || nearR || nearT || nearB)) return null
  let dir = ''
  if (nearT && !nearB) dir += 'n'
  else if (nearB && !nearT) dir += 's'
  if (nearL && !nearR) dir += 'w'
  else if (nearR && !nearL) dir += 'e'
  return dir || null
}

function cursorForDir(dir: string) {
  if (dir === 'n' || dir === 's') return 'ns-resize'
  if (dir === 'e' || dir === 'w') return 'ew-resize'
  if (dir === 'nw' || dir === 'se') return 'nwse-resize'
  return 'nesw-resize'
}

function resizeRect(
  origin: Rect,
  dir: string,
  dx: number,
  dy: number,
  bounds: { x: number; y: number; width: number; height: number },
  ratio: number | null
): Rect {
  let x1 = origin.x
  let y1 = origin.y
  let x2 = origin.x + origin.w
  let y2 = origin.y + origin.h
  if (dir.includes('w')) x1 += dx
  if (dir.includes('e')) x2 += dx
  if (dir.includes('n')) y1 += dy
  if (dir.includes('s')) y2 += dy
  if (ratio && ratio > 0) {
    const width = Math.max(24, Math.abs(x2 - x1))
    const height = Math.max(24, Math.abs(y2 - y1))
    const edgeH = dir === 'e' || dir === 'w'
    const edgeV = dir === 'n' || dir === 's'
    if (edgeH) {
      const nextH = Math.max(24, width / ratio)
      const cy = origin.y + origin.h / 2
      y1 = cy - nextH / 2
      y2 = cy + nextH / 2
      if (x2 < x1) [x1, x2] = [x2, x1]
    } else if (edgeV) {
      const nextW = Math.max(24, height * ratio)
      const cx = origin.x + origin.w / 2
      x1 = cx - nextW / 2
      x2 = cx + nextW / 2
      if (y2 < y1) [y1, y2] = [y2, y1]
    } else if (Math.abs(dx) >= Math.abs(dy) * ratio) {
      const nextH = Math.max(24, width / ratio)
      if (dir.includes('n')) y1 = y2 - nextH
      else y2 = y1 + nextH
    } else {
      const nextW = Math.max(24, height * ratio)
      if (dir.includes('w')) x1 = x2 - nextW
      else x2 = x1 + nextW
    }
  }
  const left = clamp(Math.min(x1, x2), bounds.x, bounds.x + bounds.width - 24)
  const top = clamp(Math.min(y1, y2), bounds.y, bounds.y + bounds.height - 24)
  const right = clamp(Math.max(x1, x2), left + 24, bounds.x + bounds.width)
  const bottom = clamp(Math.max(y1, y2), top + 24, bounds.y + bounds.height)
  return {
    x: Math.round(left),
    y: Math.round(top),
    w: Math.round(right - left),
    h: Math.round(bottom - top),
  }
}

function selectionHole(unionW: number, unionH: number, rect: Rect, radius: number) {
  const rad = Math.max(0, Math.min(radius, rect.w / 2, rect.h / 2))
  const outer = `M0 0H${unionW}V${unionH}H0Z`
  const x = rect.x
  const y = rect.y
  const x2 = rect.x + rect.w
  const y2 = rect.y + rect.h
  if (rad < 0.5) return `${outer}M${x} ${y}H${x2}V${y2}H${x}Z`
  return `${outer}M${x + rad} ${y}H${x2 - rad}A${rad} ${rad} 0 0 1 ${x2} ${y + rad}V${y2 - rad}A${rad} ${rad} 0 0 1 ${x2 - rad} ${y2}H${x + rad}A${rad} ${rad} 0 0 1 ${x} ${y2 - rad}V${y + rad}A${rad} ${rad} 0 0 1 ${x + rad} ${y}Z`
}

/** 屏幕冻结帧的「可绘制图片」：原始像素做成的 ImageBitmap（或 asset 兜底的 Image）。 */
type FrameImage = { naturalWidth: number; naturalHeight: number; source: CanvasImageSource }

/** 按 , / . 翻看历史截图时，暂存当前这一轮真实截图的全部状态，方便按 . 或 Esc 回来 */
type HistoryLiveSnapshot = {
  session: CaptureSession
  images: Map<number, FrameImage>
  phase: Phase
  rect: Rect | null
  ops: Op[]
  undo: Op[][]
  redo: Op[][]
  lastOp: Op | null
  base: HTMLCanvasElement | null
  scale: number
}

function loadDataUrlImage(src: string) {
  return new Promise<HTMLImageElement>((resolve) => {
    const image = new Image()
    image.onload = () => resolve(image)
    image.onerror = () => resolve(image)
    image.src = src
  })
}

/** 加载历史快照里的整屏帧（和当前 raw 帧 id 会冲突，不能走 loadDisplayImages） */
async function loadHistoryDisplayImages(displays: CaptureDisplay[]) {
  const images = new Map<number, FrameImage>()
  await Promise.all(
    displays.map(
      (display) =>
        new Promise<void>((resolve) => {
          if (!display.image) {
            resolve()
            return
          }
          const image = new Image()
          image.crossOrigin = 'anonymous'
          image.onload = () => {
            if (image.naturalWidth && image.naturalHeight) {
              images.set(display.id, {
                naturalWidth: image.naturalWidth,
                naturalHeight: image.naturalHeight,
                source: image,
              })
            }
            resolve()
          }
          image.onerror = () => resolve()
          image.src = display.image
        })
    )
  )
  return images
}

/** 按选区从整屏帧里裁出底图（历史快照恢复用） */
function cropBaseFromDisplays(
  displays: CaptureDisplay[],
  images: Map<number, FrameImage>,
  area: Rect
) {
  let best: CaptureDisplay | null = null
  let bestArea = -1
  for (const display of displays) {
    const box = display.dip
    const ix = Math.max(0, Math.min(area.x + area.w, box.x + box.width) - Math.max(area.x, box.x))
    const iy = Math.max(0, Math.min(area.y + area.h, box.y + box.height) - Math.max(area.y, box.y))
    const amount = ix * iy
    if (amount > bestArea) {
      bestArea = amount
      best = display
    }
  }
  if (!best) return null
  const image = images.get(best.id)
  if (!image?.naturalWidth || !image.naturalHeight) return null
  const k = image.naturalWidth / best.dip.width
  const sx = clamp((area.x - best.dip.x) * k, 0, image.naturalWidth)
  const sy = clamp((area.y - best.dip.y) * k, 0, image.naturalHeight)
  const sw = clamp(area.w * k, 1, image.naturalWidth - sx)
  const sh = clamp(area.h * k, 1, image.naturalHeight - sy)
  const base = document.createElement('canvas')
  base.width = Math.max(1, Math.round(sw))
  base.height = Math.max(1, Math.round(sh))
  const ctx = base.getContext('2d')
  if (!ctx) return null
  ctx.fillStyle = '#101114'
  ctx.fillRect(0, 0, base.width, base.height)
  ctx.drawImage(image.source, sx, sy, sw, sh, 0, 0, base.width, base.height)
  return { base, k }
}

function loadDisplayImages(displays: CaptureDisplay[], images: Map<number, FrameImage>) {
  return Promise.all(
    displays.map(async (display) => {
      const id = display.id
      // 快路径：后端把本轮冻结帧的原始 RGBA 像素（8 字节宽高头 + 像素）直接
      // 通过 IPC 给过来。走 asset 协议加载 8MB BMP 要 60~90ms（磁盘读 + CORS +
      // 解码 + 上传纹理），这几十一百毫秒里屏幕还是实时的、流式文字还在继续
      // 输出 —— 等覆盖层出来时文字已经「退回去了」。原始字节拿来直接
      // createImageBitmap，通常只要几毫秒。
      try {
        const buffer = await window.m?.capture?.frame?.(id)
        if (buffer && buffer.byteLength >= 8) {
          const head = new DataView(buffer)
          const width = head.getUint32(0, true)
          const height = head.getUint32(4, true)
          if (width > 0 && height > 0 && buffer.byteLength >= 8 + width * height * 4) {
            const pixels = new Uint8ClampedArray(buffer, 8, width * height * 4)
            // 后端给的是 BGRA（抓屏原生顺序），canvas 要 RGBA：用 Uint32 一次换好
            // R/B（V8 里 2M 像素只要几毫秒，比在调试版 Rust 里逐像素循环快得多）。
            const words = new Uint32Array(buffer, 8, width * height)
            for (let i = 0; i < words.length; i += 1) {
              const value = words[i]
              words[i] = (value & 0xff00ff00) | ((value & 0x00ff0000) >>> 16) | ((value & 0x000000ff) << 16)
            }
            const bitmap = await createImageBitmap(new ImageData(pixels, width, height))
            images.set(id, { naturalWidth: width, naturalHeight: height, source: bitmap })
            return
          }
        }
      } catch {
        // 失败落到下面的 asset 兜底
      }
      if (!display.image) return
      // 兜底：老路径（asset 协议加载 BMP 文件）
      await new Promise<void>((resolve) => {
        const image = new Image()
        // 底图来自 http://asset.localhost，和页面（dev 下是 localhost:5173）不同源。
        // 不设 crossOrigin 的话 canvas 会被判定为 tainted，之后 toDataURL()
        // 直接抛 SecurityError —— 表现就是「回车/保存全都没反应」。
        // 设成 anonymous 后，Tauri 的 asset 协议会带 CORS 头，canvas 就能导出。
        image.crossOrigin = 'anonymous'
        image.onload = () => {
          images.set(id, { naturalWidth: image.naturalWidth, naturalHeight: image.naturalHeight, source: image })
          resolve()
        }
        image.onerror = () => resolve()
        image.src = display.image
      })
    })
  )
}

function shiftOps(ops: Op[], dx: number, dy: number): Op[] {
  if (!dx && !dy) return ops
  return ops.map((op) => {
    if (op.kind === 'shape' || op.kind === 'ruler') {
      return { ...op, x1: op.x1 + dx, y1: op.y1 + dy, x2: op.x2 + dx, y2: op.y2 + dy }
    }
    if (op.kind === 'pen' || op.kind === 'poly') {
      return { ...op, points: op.points.map(([x, y]) => [x + dx, y + dy]) }
    }
    if (op.kind === 'watermark') return op
    if (op.kind === 'erase') return { ...op, x: op.x + dx, y: op.y + dy }
    return { ...op, x: op.x + dx, y: op.y + dy }
  })
}

/** 以 anchor 为不动点把标注等比缩放 s 倍（画笔/文字/序号/马赛克/贴纸/标尺…通用选中框缩放用） */
function scaleOpAbout(
  op: Op,
  ax: number,
  ay: number,
  s: number,
  ctx: { rectW: number; rectH: number }
): Op {
  const map = (x: number, y: number): [number, number] => [ax + (x - ax) * s, ay + (y - ay) * s]
  if (op.kind === 'erase' || op.kind === 'watermark') return op
  if (op.kind === 'shape') {
    const [x1, y1] = map(op.x1, op.y1)
    const [x2, y2] = map(op.x2, op.y2)
    return { ...op, x1, y1, x2, y2, width: op.width * s }
  }
  if (op.kind === 'ruler') {
    const [x1, y1] = map(op.x1, op.y1)
    const [x2, y2] = map(op.x2, op.y2)
    return { ...op, x1, y1, x2, y2 }
  }
  if (op.kind === 'pen' || op.kind === 'poly') {
    return { ...op, points: op.points.map(([x, y]) => map(x, y)), width: op.width * s }
  }
  if (op.kind === 'text') {
    const [x, y] = map(op.x, op.y)
    const size = Math.max(8, op.size * s)
    const maxWidth = Math.max(60, ctx.rectW - x)
    const rebuilt = buildTextOp({
      x,
      y,
      raw: op.raw ?? op.lines.join('\n'),
      color: op.color,
      size,
      bold: op.bold,
      italic: op.italic,
      strokeWidth: op.strokeWidth ? op.strokeWidth * s : 0,
      strokeColor: op.strokeColor,
      bg: op.bg
        ? { ...op.bg, radius: op.bg.radius * s, padding: op.bg.padding * s }
        : null,
      maxWidth,
    })
    return rebuilt
  }
  if (op.kind === 'step') {
    const [x, y] = map(op.x, op.y)
    return { ...op, x, y, radius: Math.max(6, op.radius * s) }
  }
  if (op.kind === 'sticker') {
    const [x, y] = map(op.x, op.y)
    return { ...op, x, y, size: Math.max(12, op.size * s) }
  }
  if (op.kind === 'pixel' || op.kind === 'spotlight') {
    const [x1, y1] = map(op.x, op.y)
    const [x2, y2] = map(op.x + op.w, op.y + op.h)
    return { ...op, x: Math.min(x1, x2), y: Math.min(y1, y2), w: Math.abs(x2 - x1), h: Math.abs(y2 - y1) }
  }
  if (op.kind === 'magnifier') {
    const [x1, y1] = map(op.x, op.y)
    const [x2, y2] = map(op.x + op.w, op.y + op.h)
    return {
      ...op,
      x: Math.min(x1, x2),
      y: Math.min(y1, y2),
      w: Math.abs(x2 - x1),
      h: Math.abs(y2 - y1),
    }
  }
  return op
}

function intersect(a: Rect, b: { x: number; y: number; width: number; height: number }) {
  const x = Math.max(a.x, b.x)
  const y = Math.max(a.y, b.y)
  const right = Math.min(a.x + a.w, b.x + b.width)
  const bottom = Math.min(a.y + a.h, b.y + b.height)
  return Math.max(0, right - x) * Math.max(0, bottom - y)
}

function distToSegment(px: number, py: number, x1: number, y1: number, x2: number, y2: number) {
  const dx = x2 - x1
  const dy = y2 - y1
  const len2 = dx * dx + dy * dy
  const t = len2 ? clamp(((px - x1) * dx + (py - y1) * dy) / len2, 0, 1) : 0
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy))
}

/** 弯曲箭头/直线的采样点（画布坐标） */
function curvePoints(op: { x1: number; y1: number; x2: number; y2: number; bend?: number }, steps = 20) {
  const ctrl = arrowCtrl(op.x1, op.y1, op.x2, op.y2, op.bend || 0)
  const pts: [number, number][] = []
  for (let i = 0; i <= steps; i += 1) {
    const t = i / steps
    const mt = 1 - t
    pts.push([
      mt * mt * op.x1 + 2 * mt * t * ctrl.cx + t * t * op.x2,
      mt * mt * op.y1 + 2 * mt * t * ctrl.cy + t * t * op.y2,
    ])
  }
  return pts
}

/** 点是否落在这条标注上。橡皮不再靠它整段删除。 */
function hitOp(op: Op, x: number, y: number, k: number): boolean {
  if (op.kind === 'erase') return false
  const tol = 8 * k
  if (op.kind === 'shape') {
    const x0 = Math.min(op.x1, op.x2)
    const y0 = Math.min(op.y1, op.y2)
    const w = Math.abs(op.x2 - op.x1)
    const h = Math.abs(op.y2 - op.y1)
    if (op.shape === 'highlight' && op.form === 'ellipse') {
      const rx = w / 2 + tol
      const ry = h / 2 + tol
      const dx = (x - (x0 + w / 2)) / Math.max(1, rx)
      const dy = (y - (y0 + h / 2)) / Math.max(1, ry)
      return dx * dx + dy * dy <= 1
    }
    if (op.shape === 'rect' || op.shape === 'highlight') {
      const pad = op.shape === 'rect' ? op.width : 0
      return x >= x0 - pad - tol && x <= x0 + w + pad + tol && y >= y0 - pad - tol && y <= y0 + h + pad + tol
    }
    if (op.shape === 'ellipse') {
      const rx = w / 2 + op.width + tol
      const ry = h / 2 + op.width + tol
      const dx = (x - (x0 + w / 2)) / Math.max(1, rx)
      const dy = (y - (y0 + h / 2)) / Math.max(1, ry)
      return dx * dx + dy * dy <= 1
    }
    const reach = tol + op.width * (op.shape === 'arrow' ? 2.5 : 1)
    if (Math.abs(op.bend || 0) > 0.01) {
      const pts = curvePoints(op)
      for (let i = 1; i < pts.length; i += 1) {
        if (distToSegment(x, y, pts[i - 1][0], pts[i - 1][1], pts[i][0], pts[i][1]) <= reach) return true
      }
      return false
    }
    return distToSegment(x, y, op.x1, op.y1, op.x2, op.y2) <= reach
  }
  if (op.kind === 'pen' || op.kind === 'poly') {
    const pad = tol + ('width' in op ? op.width : 4)
    const pts = op.points
    if (pts.length === 1) return Math.hypot(pts[0][0] - x, pts[0][1] - y) <= pad
    for (let i = 1; i < pts.length; i += 1) {
      if (distToSegment(x, y, pts[i - 1][0], pts[i - 1][1], pts[i][0], pts[i][1]) <= pad) return true
    }
    return false
  }
  if (op.kind === 'watermark') return true
  if (op.kind === 'text') {
    const { width: w, height: h } = measureOpText(op)
    return x >= op.x - tol && x <= op.x + w + tol && y >= op.y - tol && y <= op.y + h + tol
  }
  if (op.kind === 'step') return Math.hypot(op.x - x, op.y - y) <= op.radius + tol
  if (op.kind === 'sticker') {
    return Math.abs(op.x - x) <= op.size / 2 + tol && Math.abs(op.y - y) <= op.size / 2 + tol
  }
  if (op.kind === 'pixel' || op.kind === 'spotlight' || op.kind === 'magnifier') {
    return x >= op.x - tol && x <= op.x + op.w + tol && y >= op.y - tol && y <= op.y + op.h + tol
  }
  return distToSegment(x, y, op.x1, op.y1, op.x2, op.y2) <= tol
}

const ICON_STROKE = {
  fill: 'none',
  stroke: 'currentColor',
  strokeWidth: 2.15,
  strokeLinecap: 'round' as const,
  strokeLinejoin: 'round' as const,
}

/** 工具图标：统一 24 网格 / 1.8 描边 / 圆头圆角，轮廓比 PixPin 那套更利落 */
function ToolIcon({ id }: { id: Tool | 'eraser' }) {
  return (
    <svg width="20" height="20" viewBox="0 0 24 24" {...ICON_STROKE}>
      {id === 'rect' ? <rect x="3.75" y="5.25" width="16.5" height="13.5" rx="2.6" /> : null}
      {id === 'ellipse' ? <ellipse cx="12" cy="12" rx="8.25" ry="6.25" /> : null}
      {id === 'arrow' ? (
        <>
          <path d="M6.4 17.6 17.6 6.4" />
          <path d="M8.6 6.4h9v9" />
        </>
      ) : null}
      {id === 'line' ? <path d="M5.5 18.5 18.5 5.5" /> : null}
      {id === 'poly' ? <path d="M3.75 16.5 8.8 8.25l4.1 5L19.75 4.5" /> : null}
      {id === 'highlight' ? (
        <>
          <path d="M9.3 16.2 17.6 7.9a2.15 2.15 0 0 0-3-3L6.3 13.2z" />
          <path d="M9.3 16.2 6.3 13.2" />
          <path d="M4.5 20.25h15" />
        </>
      ) : null}
      {id === 'watermark' ? (
        <>
          <path d="M4.5 19 18.5 5" />
          <path d="M4.5 20.5h15" />
        </>
      ) : null}
      {id === 'automosaic' ? (
        <>
          <rect x="3.9" y="3.9" width="7" height="7" rx="1.4" />
          <rect x="13.1" y="3.9" width="7" height="7" rx="1.4" />
          <rect x="3.9" y="13.1" width="7" height="7" rx="1.4" />
          <path d="M13.1 16.6h7M16.6 13.1v7" />
        </>
      ) : null}
      {id === 'pen' ? (
        <>
          <path d="M4 20h4.2L20 8.2a2.95 2.95 0 0 0-4.2-4.2L4 15.8z" />
          <path d="m14.4 5.4 4.2 4.2" />
        </>
      ) : null}
      {id === 'marker' ? (
        <>
          <path d="M9 15.2 4.5 19.7V21H9l1.4-1.4" />
          <path d="m9 15.2 8.4-8.4a2.15 2.15 0 0 1 3 3L12 18.2z" />
          <path d="M14 21h7" />
        </>
      ) : null}
      {id === 'text' ? (
        <>
          <path d="M5.5 6.5h13" />
          <path d="M12 6.5V19" />
        </>
      ) : null}
      {id === 'step' ? (
        <>
          <circle cx="12" cy="12" r="8.25" />
          <path d="M10.5 9.6 12 8.4v7.2" />
        </>
      ) : null}
      {id === 'mosaic' ? (
        <path
          fill="currentColor"
          stroke="none"
          fillRule="evenodd"
          clipRule="evenodd"
          d="M6.4 3.2h11.2a3.2 3.2 0 0 1 3.2 3.2v11.2a3.2 3.2 0 0 1-3.2 3.2H6.4a3.2 3.2 0 0 1-3.2-3.2V6.4a3.2 3.2 0 0 1 3.2-3.2zM9.9 5h4.2v4.2H9.9zM5 9.9h4.2v4.2H5zM14.8 9.9H19v4.2h-4.2zM9.9 14.8h4.2V19H9.9z"
        />
      ) : null}
      {id === 'blur' ? (
        <path d="M12 3.4c3.6 4.5 6 7.6 6 10.7a6 6 0 0 1-12 0c0-3.1 2.4-6.2 6-10.7z" />
      ) : null}
      {id === 'spotlight' ? (
        <>
          <rect x="3.75" y="3.75" width="16.5" height="16.5" rx="2.6" opacity="0.38" />
          <circle cx="12" cy="12" r="3.8" />
        </>
      ) : null}
      {id === 'magnifier' ? (
        <>
          <circle cx="10.6" cy="10.6" r="6.5" />
          <path d="m15.4 15.4 4.2 4.2" />
          <path d="M10.6 8v5.2M8 10.6h5.2" />
        </>
      ) : null}
      {id === 'ruler' ? (
        <>
          <path d="M3.4 14.4 14.4 3.4l6.2 6.2L9.6 20.6z" />
          <path d="m7.4 12.7 1.9 1.9M10.3 9.8l1.9 1.9M13.2 6.9l1.9 1.9" />
        </>
      ) : null}
      {id === 'sticker' ? (
        <>
          <circle cx="12" cy="12" r="8.25" />
          <path d="M8.9 10h.02M15.1 10h.02" strokeWidth="2.2" />
          <path d="M8.6 14c.9 1.4 2.1 2 3.4 2s2.5-.6 3.4-2" />
        </>
      ) : null}
      {id === 'eraser' ? (
        <>
          <path d="m7.2 20.8-4-4a2 2 0 0 1 0-2.8l9.6-9.6a2 2 0 0 1 2.8 0l5.2 5.2a2 2 0 0 1 0 2.8l-8 8" />
          <path d="M20.8 20.8H7.2" />
          <path d="m5 11.2 8.6 8.6" />
        </>
      ) : null}
    </svg>
  )
}

function ActIcon({ name }: { name: string }) {
  const thin = { ...ICON_STROKE, strokeWidth: 2.05 }
  return (
    <svg width="19" height="19" viewBox="0 0 24 24" {...thin}>
      {name === 'undo' ? (
        <>
          <path d="M8.75 13.75 4 9l4.75-4.75" />
          <path d="M4 9h10.4a5.35 5.35 0 0 1 0 10.7h-3.15" />
        </>
      ) : null}
      {name === 'redo' ? (
        <>
          <path d="M15.25 13.75 20 9l-4.75-4.75" />
          <path d="M20 9H9.6a5.35 5.35 0 0 0 0 10.7h3.15" />
        </>
      ) : null}
      {name === 'qr' ? (
        <>
          <rect x="4" y="4" width="6" height="6" rx="1.4" />
          <rect x="14" y="4" width="6" height="6" rx="1.4" />
          <rect x="4" y="14" width="6" height="6" rx="1.4" />
          <path d="M14.5 14.5h2.6v2.6h-2.6zM17.2 17.2h2.6v2.6h-2.6z" fill="currentColor" stroke="none" />
        </>
      ) : null}
      {name === 'long' ? (
        <>
          <circle cx="6" cy="6" r="2.8" />
          <circle cx="6" cy="18" r="2.8" />
          <path d="M8.1 8.1 12 12" />
          <path d="M19.8 4.2 8.1 15.9" />
          <path d="M14.9 14.9 19.8 19.8" />
        </>
      ) : null}
      {name === 'longshot' ? (
        <>
          {/* PixPin 长截图：上方三边框住屏幕，下方剪刀（左右两个圆环 + 开口向上的 V 形刀刃） */}
          <path d="M4.9 12.3V6.1a2.1 2.1 0 0 1 2.1-2.1h10a2.1 2.1 0 0 1 2.1 2.1v6.2" />
          <circle cx="8" cy="17.1" r="3.05" />
          <circle cx="16" cy="17.1" r="3.05" />
          <path d="M6.3 6.7 11.2 12.8" />
          <path d="M17.7 6.7 12.8 12.8" />
        </>
      ) : null}
      {name === 'record' ? (
        <>
          <rect x="3.2" y="6.4" width="12.8" height="11.2" rx="2.8" />
          <path d="M16 10.5 20.6 8v8l-4.6-2.5z" />
        </>
      ) : null}
      {name === 'ocr' ? (
        <>
          <path d="M4 8.2V5.6A1.6 1.6 0 0 1 5.6 4h2.6M15.8 4h2.6A1.6 1.6 0 0 1 20 5.6v2.6M20 15.8v2.6a1.6 1.6 0 0 1-1.6 1.6h-2.6M8.2 20H5.6A1.6 1.6 0 0 1 4 18.4v-2.6" />
          <path d="m8.7 15.4 2.55-7.2h1.5l2.55 7.2M9.85 13h4.3" />
        </>
      ) : null}
      {name === 'pin' ? (
        <>
          {/* PixPin 贴图：斜放的图钉（针尖朝左下） */}
          <g transform="rotate(45 12 12)">
            <path d="M9.1 3.3h5.8v1.9l-1.1 1.3v5.6l2.8 2.4v1.3H7.4v-1.3l2.8-2.4V6.5L9.1 5.2z" />
            <path d="M12 15.8v4.9" />
          </g>
        </>
      ) : null}
      {name === 'save' ? (
        <>
          <path d="M12 4.2v10.6" />
          <path d="m8.2 11.2 3.8 3.8 3.8-3.8" />
          <path d="M4.6 17.2v1.7a1.7 1.7 0 0 0 1.7 1.7h11.4a1.7 1.7 0 0 0 1.7-1.7v-1.7" />
        </>
      ) : null}
      {name === 'close' ? <path d="M6.2 6.2 17.8 17.8M17.8 6.2 6.2 17.8" /> : null}
      {name === 'copy' ? (
        <>
          <rect x="4.6" y="8.6" width="10.8" height="10.8" rx="2.2" />
          <path d="M8.4 8.6V6.4a2.1 2.1 0 0 1 2.1-2.1h6.9a2.1 2.1 0 0 1 2.1 2.1v6.9a2.1 2.1 0 0 1-2.1 2.1h-2.2" />
        </>
      ) : null}
      {name === 'rounded' ? (
        <rect x="4.75" y="4.75" width="14.5" height="14.5" rx="4.2" strokeDasharray="2.6 2" />
      ) : null}
      {name === 'ratio' ? (
        <>
          <path d="M9 4.75H4.75V9" />
          <path d="M15 4.75h4.25V9" />
          <path d="M4.75 15v4.25H9" />
          <path d="M19.25 15v4.25H15" />
          <path d="M9.4 9.4 15 15" />
          <path d="M11 15h4v-4" />
        </>
      ) : null}
      {name === 'shadow' ? (
        <>
          <circle cx="12" cy="12" r="8.2" />
          <path d="M10.1 4.3v15.4" />
          <path d="M10.1 8.1h6.6M10.1 12h7.5M10.1 15.9h6.6" />
        </>
      ) : null}
      {name === 'expand' ? (
        <>
          <path d="M15.2 3.4h5.4v5.4" />
          <path d="M8.8 20.6H3.4v-5.4" />
          <path d="M20.6 3.4 13.8 10.2" />
          <path d="M3.4 20.6 10.2 13.8" />
        </>
      ) : null}
      {name === 'gray' ? (
        <>
          <circle cx="12" cy="12" r="8.25" />
          <path d="M12 3.75a8.25 8.25 0 0 1 0 16.5z" fill="currentColor" stroke="none" />
        </>
      ) : null}
      {name === 'refresh' ? (
        <>
          <path d="M4.7 12.4a7.3 7.3 0 0 1 12.7-4.9" />
          <path d="M17.5 3.7v3.9h-3.9" />
          <path d="M19.3 11.6a7.3 7.3 0 0 1-12.7 4.9" />
          <path d="M6.5 20.3v-3.9h3.9" />
        </>
      ) : null}
      {name === 'check' ? <path d="M5.2 12.4 9.9 17.1 18.8 7.2" strokeWidth="2" /> : null}
      {name === 'more' ? (
        <>
          <circle cx="5.6" cy="12" r="1.75" fill="currentColor" stroke="none" />
          <circle cx="12" cy="12" r="1.75" fill="currentColor" stroke="none" />
          <circle cx="18.4" cy="12" r="1.75" fill="currentColor" stroke="none" />
        </>
      ) : null}
    </svg>
  )
}

function Caret() {
  return (
    <svg viewBox="0 0 12 8" width="9" height="6" aria-hidden="true">
      <path
        d="M1.6 1.6 6 6l4.4-4.4"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  )
}

function tone(freq: number) {
  const Ctx = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
  if (!Ctx) return
  const ctx = new Ctx()
  const osc = ctx.createOscillator()
  const gain = ctx.createGain()
  osc.frequency.value = freq
  gain.gain.value = 0.035
  osc.connect(gain)
  gain.connect(ctx.destination)
  osc.start()
  osc.stop(ctx.currentTime + 0.07)
  osc.onended = () => void ctx.close()
}

export function Overlay() {
  const cap = window.m?.capture
  const [session, setSession] = useState<CaptureSession | null>(null)
  const [phase, setPhase] = useState<Phase>('idle')
  const [rect, setRect] = useState<Rect | null>(null)
  // 长截图（滚动拼接）：进入后选区固定，持续抓帧拼接，预览贴在选区旁
  const [scrollMode, setScrollMode] = useState(false)
  const [scrollMeta, setScrollMeta] = useState<ScrollMeta | null>(null)
  const [scrollBusy, setScrollBusy] = useState(false)
  // 给轮询兜底用的 ref 守卫（轮询闭包里的 state 是旧快照，不会随渲染更新）
  const scrollBusyRef = useRef(false)
  const [tool, setTool] = useState<Tool | null>(null)
  const [lastVariant, setLastVariant] = useState<Record<GroupId, Tool>>({
    shape: 'rect',
    pen: 'pen',
    arrow: 'arrow',
    text: 'text',
    mosaic: 'mosaic',
  })
  const [openMenu, setOpenMenu] = useState<string | null>(null)
  const [showColors, setShowColors] = useState(false)
  const [color, setColor] = useState(COLORS[0])
  const [lineWidth, setLineWidth] = useState(3)
  const [highlightAlpha, setHighlightAlpha] = useState(70)
  const [highlightStroke, setHighlightStroke] = useState(false)
  const [highlightStrokeWidth, setHighlightStrokeWidth] = useState(2)
  const [highlightForm, setHighlightForm] = useState<'rect' | 'ellipse'>('rect')
  const [geometryShape, setGeometryShape] = useState<'rect' | 'ellipse'>('rect')
  const [shapePick, setShapePick] = useState<number | null>(null)
  const [shapeBox, setShapeBox] = useState<Rect | null>(null)
  /** 当前选中的标注（任意类型）：点选后可拖动、改颜色/粗细、Delete 删除 */
  const [pick, setPick] = useState<number | null>(null)
  const [pickBox, setPickBox] = useState<Rect | null>(null)
  const [styleMenu, setStyleMenu] = useState(false)
  // 文字字号（文字工具下由子工具条滑杆控制）、粗斜体样式
  const [textSize, setTextSize] = useState(22)
  const [textBold, setTextBold] = useState(false)
  const [textItalic, setTextItalic] = useState(false)
  // 文字描边（PixPin 的「描边」）：默认关，开后可调宽度与颜色
  const [textStroke, setTextStroke] = useState(false)
  const [textStrokeWidth, setTextStrokeWidth] = useState(3)
  const [textStrokeColor, setTextStrokeColor] = useState('#000000')
  // 文字背景（PixPin 的「背景」）：圆角底色块 + 不透明度/圆角/内边距/颜色
  const [textBg, setTextBg] = useState(false)
  const [textBgAlpha, setTextBgAlpha] = useState(55)
  const [textBgRadius, setTextBgRadius] = useState(8)
  const [textBgPadding, setTextBgPadding] = useState(8)
  const [textBgColor, setTextBgColor] = useState('#000000')
  // 文字描边/背景的悬浮设置面板
  const [textPop, setTextPop] = useState<'stroke' | 'bg' | null>(null)
  // 水印文字 / 透明度(%) / 字号
  const [watermarkText, setWatermarkText] = useState('水印')
  const [watermarkAlpha, setWatermarkAlpha] = useState(28)
  const [watermarkSize, setWatermarkSize] = useState(34)
  const [stepSize, setStepSize] = useState(18)
  // 马赛克 / 模糊强度（基准像素：颗粒块大小 / 模糊半径）
  const [pixelStrength, setPixelStrength] = useState(11)
  // 空格键隐藏工具条（看被工具条挡住的画面）
  const [barHidden, setBarHidden] = useState(false)
  // 放大镜倍数
  const [magnifierZoom, setMagnifierZoom] = useState(2)
  // 矩形 / 椭圆是否填充（PixPin 的填充开关）
  const [filled, setFilled] = useState(false)
  // 默认给矩形一点圆角（PixPin 风格），直角太生硬；可在子栏调到 0
  const [corner, setCorner] = useState(8)
  const [lineStyle, setLineStyle] = useState<LineStyleId>('solid')
  const [arrowHeads, setArrowHeads] = useState<'end' | 'both' | 'start' | 'none'>('end')
  const [historyTick, setHistoryTick] = useState(0)
  const [busy, setBusy] = useState('')
  const [hint, setHint] = useState('')
  const [cursor, setCursor] = useState({ x: 0, y: 0, color: '#000000', rgb: '0, 0, 0', visible: false })
  const [colorFormat, setColorFormat] = useState<'rgb' | 'hex'>('rgb')
  const colorFormatRef = useRef<'rgb' | 'hex'>('rgb')
  const [resizing, setResizing] = useState(false)
  const [moving, setMoving] = useState(false)
  const [frameCursor, setFrameCursor] = useState('default')
  const [textDraft, setTextDraft] = useState<{ x: number; y: number; value: string } | null>(null)
  const textDraftRef = useRef<{ x: number; y: number; value: string } | null>(null)
  /** 正在二次编辑已有文字时的原始信息（index / 开始前的 ops 快照 / 原始 op） */
  const textEditRef = useRef<{
    index: number
    snapshot: Op[]
    original: Extract<Op, { kind: 'text' }>
  } | null>(null)
  /** 文字工具下按下已有文字：没拖动就进入编辑，拖了就是移动 */
  const textClickEditRef = useRef<number | null>(null)
  const textPopTimer = useRef<number | null>(null)
  const textElRef = useRef<HTMLTextAreaElement | null>(null)
  const textOpenedAt = useRef(0)
  const [ocrText, setOcrText] = useState<string | null>(null)
  // 保存面板（M 自己设计的深色抽屉）
  const [saveOpen, setSaveOpen] = useState(false)
  const [saveName, setSaveName] = useState('')
  const [saveDir, setSaveDir] = useState('')
  const [saveFormat, setSaveFormat] = useState<'png' | 'jpg' | 'webp'>('png')
  const [saveQuality, setSaveQuality] = useState(92)
  const [savePreview, setSavePreview] = useState('')
  const [saveInfo, setSaveInfo] = useState<{ width: number; height: number; bytes: number } | null>(null)
  const [saveScale, setSaveScale] = useState(100)
  const [saveLockRatio, setSaveLockRatio] = useState(true)
  const [saveWidth, setSaveWidth] = useState(0)
  const [saveHeight, setSaveHeight] = useState(0)
  const [saveBusy, setSaveBusy] = useState(false)
  const [emoji, setEmoji] = useState(STICKERS[0])
  const [showHistory, setShowHistory] = useState(false)
  const [history, setHistory] = useState<CaptureHistoryItem[]>([])
  /** 正在用 , / . 翻看历史截图时的索引与总数（null 表示看的是当前屏幕） */
  const [historyBrowse, setHistoryBrowse] = useState<{ index: number; total: number } | null>(null)
  const [showKeys, setShowKeys] = useState(true)
  const [guides, setGuides] = useState(false)
  /** 隐藏「截图里的鼠标」（抓屏那一刻的光标快照），不是隐藏实时光标。默认隐藏：截图里不带鼠标 */
  const [hideCursor, setHideCursor] = useState(true)
  const hideCursorRef = useRef(true)
  /** 光标快照加载/显隐切换后自增，触发背景与标注画布重绘 */
  const [cursorTick, setCursorTick] = useState(0)
  const toggleHideCursor = () => {
    const next = !hideCursorRef.current
    hideCursorRef.current = next
    setHideCursor(next)
    setCursorTick((value) => value + 1)
  }
  /** 线宽 / 圆角胶囊 hover 出来的滑块气泡（抄 PixPin：胶囊上悬停出滑杆 + 数值 + 滚轮提示） */
  const [rangeTip, setRangeTip] = useState<{ kind: 'width' | 'corner'; left: number } | null>(null)
  const rangeTipTimer = useRef(0)
  const queueRangeTip = (kind: 'width' | 'corner', el: HTMLElement) => {
    window.clearTimeout(rangeTipTimer.current)
    rangeTipTimer.current = window.setTimeout(() => {
      const sub = el.closest('.cap-sub') as HTMLElement | null
      if (!sub) return
      const left = Math.round(el.getBoundingClientRect().left - sub.getBoundingClientRect().left)
      setRangeTip({ kind, left })
    }, 140)
  }
  const cancelRangeTip = () => {
    window.clearTimeout(rangeTipTimer.current)
    rangeTipTimer.current = window.setTimeout(() => setRangeTip(null), 160)
  }
  const keepRangeTip = () => window.clearTimeout(rangeTipTimer.current)
  const [moreTools, setMoreTools] = useState<Tool[]>([])
  const [ocrLines, setOcrLines] = useState<{ text: string; x: number; y: number; w: number; h: number }[]>([])
  const detectRef = useRef<Rect[]>([])
  /** 元素识别请求序号：UIA 是跨进程调用可能乱序返回，只认最后一次请求 */
  const detectSeq = useRef(0)
  /** 供异步回调读取当前阶段（避免闭包里拿到旧值） */
  const phaseRef = useRef<Phase>('idle')
  phaseRef.current = phase
  const regionCursor = useRef(-1)
  const detectAt = useRef(0)
  const detectRectRef = useRef<Rect | null>(null)
  /** 高亮框直接改 DOM（不走 React state）：悬停/滚轮切层级时零重渲染延迟，
   *  再配 CSS transition 才有平滑的滑动/缩放过渡（之前每次 setState 都要重渲染
   *  整个 Overlay，切起来一顿一顿的）。 */
  const detectElRef = useRef<HTMLDivElement>(null)
  const detectSizeElRef = useRef<HTMLSpanElement>(null)
  /** 最近一次指针位置（本地坐标） */
  const pointerRef = useRef({ x: 0, y: 0 })
  /** 滚轮/Tab 选定层级后钉住：鼠标没离开超过 4px 前，悬停识别不要把它冲掉 */
  const detectPinRef = useRef<{ x: number; y: number } | null>(null)
  const paintDetect = (rect: Rect | null) => {
    detectRectRef.current = rect && rect.w > 2 && rect.h > 2 ? rect : null
    const el = detectElRef.current
    if (!el) return
    const current = detectRectRef.current
    if (!current) {
      el.style.display = 'none'
      return
    }
    const wasHidden = el.style.display !== 'block'
    if (wasHidden) el.style.transition = 'none'
    el.style.display = 'block'
    el.style.left = `${current.x}px`
    el.style.top = `${current.y}px`
    el.style.width = `${current.w}px`
    el.style.height = `${current.h}px`
    const sizeEl = detectSizeElRef.current
    if (sizeEl) {
      if (current.w > 24 && current.h > 10) {
        sizeEl.style.display = 'block'
        // 标签默认在框外左上角；框顶贴近屏幕顶部时改放框内左上角，避免标签飞出屏幕看不见
        if (current.y < 26) {
          sizeEl.style.top = '2px'
          sizeEl.style.bottom = 'auto'
        } else {
          sizeEl.style.top = 'auto'
          sizeEl.style.bottom = 'calc(100% + 6px)'
        }
        sizeEl.textContent = `${Math.round(current.w)} × ${Math.round(current.h)}`
      } else {
        sizeEl.style.display = 'none'
      }
    }
    if (wasHidden) {
      // 首次出现不要从 0 尺寸滑过来：强制回流后再恢复 transition
      void el.offsetWidth
      el.style.transition = ''
    }
  }
  const [shotRadius, setShotRadius] = useState(0)
  const [aspectLock, setAspectLock] = useState(false)
  const [shotShadow, setShotShadow] = useState(false)
  const [shotShadowColor, setShotShadowColor] = useState('#f3f0e8')
  const [shotBorder, setShotBorder] = useState(false)
  const [shotBorderColor, setShotBorderColor] = useState('#ffffff')
  const [shotStrength, setShotStrength] = useState(13)
  const [shotRemember, setShotRemember] = useState(false)
  const [sidePanel, setSidePanel] = useState<'radius' | 'decor' | null>(null)
  const [gray] = useState(false)
  const [barOff, setBarOff] = useState({ x: 0, y: 0 })
  const [barSize, setBarSize] = useState({ width: 640, height: 46 })

  const barRef = useRef<HTMLDivElement>(null)
  const barOffRef = useRef({ x: 0, y: 0 })
  const cursorRef = useRef({ x: 0, y: 0, color: '#000000', rgb: '0, 0, 0' })
  /** 提示卡当前在哪个角（注意：直接就是卡片所在的边，不是「鼠标所在的边」）：默认左下角，鼠标压到时让到右上角 */
  const keySideRef = useRef<{ vertical: 'top' | 'bottom'; horizontal: 'left' | 'right' }>({
    vertical: 'bottom',
    horizontal: 'left',
  })
  /** 最近一次换角的时间（ms）：换角后冷却一小段时间，避免边界来回抖 */
  const keyFlipAtRef = useRef(0)
  /** 键盘微调光标时的起点，鼠标一动就清掉，避免连按时漂移 */
  const cursorOrigin = useRef<{ x: number; y: number } | null>(null)
  /** 上次取色时刻：getImageData 太贵，限频到 150ms 一次 */
  const colorAtRef = useRef(0)
  /** 放大镜绘制排队：同一帧内多次 pointermove 只画一次 */
  const magPendingRef = useRef<{ x: number; y: number } | null>(null)
  const magRafRef = useRef(0)

  const rootRef = useRef<HTMLDivElement>(null)
  /** 最近一次鼠标按下（pointerdown）的时刻 + 按键号。用来区分「真实右键」和
   *  WebView2 在热键松开时误发的 contextmenu（那种没有右击 pointerdown）。 */
  const lastPointerDownAt = useRef(0)
  const lastPointerDownButton = useRef(-1)
  /** 最近一次鼠标移动（pointermove）的时刻：用来识别 WebView2 误发的 contextmenu
   *  （真实右键前，鼠标一定刚移动过；误发时鼠标没动）。 */
  const lastPointerMoveAt = useRef(0)
  /** 本轮画面「显示」的时刻（beginSession 里、cap.ready 前后刷新）。刚显示后短
   * 时间内 WebView2 会误发一个右键 contextmenu，用它挡掉。 */
  const shownAtRef = useRef(0)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const baseRef = useRef<HTMLCanvasElement | null>(null)
  const scaleRef = useRef(1)
  const imagesRef = useRef(new Map<number, FrameImage>())
  /** 抓屏瞬间的鼠标快照（位置相对 union，单位 DIP） */
  const capturedCursorRef = useRef<{
    x: number
    y: number
    width: number
    height: number
    image: HTMLImageElement
  } | null>(null)
  const opsRef = useRef<Op[]>([])
  const undoRef = useRef<Op[][]>([])
  const redoRef = useRef<Op[][]>([])
  const draftRef = useRef<Op | null>(null)
  // 刚画完（或刚调整过）的标注：画完还能用滚轮 / 滑杆继续改粗细
  const lastOpRef = useRef<Op | null>(null)
  const drawRef = useRef<{ x: number; y: number; points: number[][] } | null>(null)
  const eraseRef = useRef<{ x: number; y: number; saved: boolean } | null>(null)
  const dragRef = useRef<{ x: number; y: number; display: CaptureDisplay } | null>(null)
  const dragBoxRef = useRef<Rect | null>(null)
  const rectRef = useRef<Rect | null>(null)
  const shapePickRef = useRef<number | null>(null)
  const pickRef = useRef<number | null>(null)
  const opDragRef = useRef<{
    index: number
    start: { x: number; y: number }
    op: Op
    moved: boolean
  } | null>(null)
  /** 箭头 / 直线选中后的端点手柄拖动（start=起点, end=终点, move=整体移动） */
  const endDragRef = useRef<{
    index: number
    which: 'start' | 'end' | 'bend'
    start: { x: number; y: number }
    op: Op
    saved: boolean
  } | null>(null)
  /** 通用标注选中框的角点缩放 */
  const pickScaleRef = useRef<{
    index: number
    anchor: { x: number; y: number }
    opposite: { x: number; y: number }
    orig: Op
    saved: boolean
  } | null>(null)
  /** 矩形四角的小圆点：直接拖动改圆角半径（PixPin 同款） */
  const cornerDragRef = useRef<{
    index: number
    startRadius: number
    start: { x: number; y: number }
    saved: boolean
  } | null>(null)
  const shapeEditRef = useRef<{
    index: number
    mode: 'move' | 'resize'
    dir: string
    left: number
    top: number
    right: number
    bottom: number
    px: number
    py: number
    saved: boolean
  } | null>(null)
  const bgRef = useRef<HTMLCanvasElement>(null)
  const paintScreenRef = useRef<() => void>(() => {})
  const redrawRef = useRef<() => void>(() => {})
  const sessionRef = useRef<CaptureSession | null>(null)
  const historyBrowseRef = useRef<{ index: number; total: number } | null>(null)
  const historyLiveRef = useRef<HistoryLiveSnapshot | null>(null)
  const historyItemsRef = useRef<CaptureHistoryItem[]>([])
  const historyBusyRef = useRef(false)
  const historyRecordedRef = useRef(false)
  /** 当前编辑的是长截图拼接结果（整屏快照对不上，历史只保存结果图） */
  const longResultRef = useRef(false)
  const stepHistoryRef = useRef<(dir: 'older' | 'newer' | 'live') => void>(() => {})
  const resizeRef = useRef<{
    dir: string
    origin: Rect
    x: number
    y: number
    display: CaptureDisplay
    /** 开始缩放时的标注快照：实时按选区偏移平移，标注钉在屏幕原位置 */
    ops: Op[]
  } | null>(null)
  const moveRef = useRef<{
    origin: Rect
    x: number
    y: number
    ops: Op[]
    display: CaptureDisplay
  } | null>(null)
  const magRef = useRef<HTMLCanvasElement>(null)
  const stepRef = useRef(0)
  const toolRef = useRef<Tool | null>(null)
  const colorRef = useRef(COLORS[0])
  const widthRef = useRef(3)
  const highlightAlphaRef = useRef(70)
  const highlightStrokeRef = useRef(false)
  const highlightStrokeWidthRef = useRef(2)
  const highlightFormRef = useRef<'rect' | 'ellipse'>('rect')
  const textSizeRef = useRef(22)
  const textBoldRef = useRef(false)
  const textItalicRef = useRef(false)
  const textStrokeRef = useRef(false)
  const textStrokeWidthRef = useRef(3)
  const textStrokeColorRef = useRef('#000000')
  const textBgRef = useRef(false)
  const textBgAlphaRef = useRef(55)
  const textBgRadiusRef = useRef(8)
  const textBgPaddingRef = useRef(8)
  const textBgColorRef = useRef('#000000')
  const watermarkTextRef = useRef('水印')
  const watermarkAlphaRef = useRef(28)
  const watermarkSizeRef = useRef(34)
  const pixelStrengthRef = useRef(11)
  /** 上次保存的目录（快速保存用）：保存面板里改过目录后同步 */
  const lastSaveDirRef = useRef('')
  const stepSizeRef = useRef(18)
  const zoomRef = useRef(2)
  const fillRef = useRef(false)
  const cornerRef = useRef(8)
  const lineStyleRef = useRef<LineStyleId>('solid')
  const arrowHeadsRef = useRef<'end' | 'both' | 'start' | 'none'>('end')
  const colorInputRef = useRef<HTMLInputElement | null>(null)
  const grayRef = useRef(false)
  const radiusRef = useRef(0)
  const aspectRef = useRef(false)
  const decorRef = useRef<CaptureDecor>({
    shadow: false,
    shadowColor: '#f3f0e8',
    border: false,
    borderColor: '#ffffff',
    strength: 13,
    remember: false,
  })
  const shadowColorRef = useRef<HTMLInputElement | null>(null)
  const borderColorRef = useRef<HTMLInputElement | null>(null)
  const peekingRef = useRef(false)
  const refreshLock = useRef(false)
  const capChain = useRef(Promise.resolve())
  const beginPeekRef = useRef<() => void>(() => {})
  const finishRefreshRef = useRef<() => Promise<void>>(async () => {})
  const enqueueCapRef = useRef<(fn: () => Promise<unknown>) => Promise<unknown>>(async (fn) => fn())

  toolRef.current = tool
  shapePickRef.current = shapePick
  pickRef.current = pick
  colorRef.current = color
  widthRef.current = lineWidth
  highlightAlphaRef.current = highlightAlpha
  highlightStrokeRef.current = highlightStroke
  highlightStrokeWidthRef.current = highlightStrokeWidth
  highlightFormRef.current = highlightForm
  textSizeRef.current = textSize
  textBoldRef.current = textBold
  textItalicRef.current = textItalic
  textStrokeRef.current = textStroke
  textStrokeWidthRef.current = textStrokeWidth
  textStrokeColorRef.current = textStrokeColor
  textBgRef.current = textBg
  textBgAlphaRef.current = textBgAlpha
  textBgRadiusRef.current = textBgRadius
  textBgPaddingRef.current = textBgPadding
  textBgColorRef.current = textBgColor
  watermarkTextRef.current = watermarkText
  watermarkAlphaRef.current = watermarkAlpha
  watermarkSizeRef.current = watermarkSize
  pixelStrengthRef.current = pixelStrength
  stepSizeRef.current = stepSize
  zoomRef.current = magnifierZoom
  fillRef.current = filled
  cornerRef.current = corner
  lineStyleRef.current = lineStyle
  arrowHeadsRef.current = arrowHeads
  grayRef.current = gray
  radiusRef.current = shotRadius
  aspectRef.current = aspectLock
  rectRef.current = rect
  sessionRef.current = session
  decorRef.current = {
    shadow: shotShadow,
    shadowColor: shotShadowColor,
    border: shotBorder,
    borderColor: shotBorderColor,
    strength: shotStrength,
    remember: shotRemember,
  }

  const frameRadius = rect ? Math.min(shotRadius, rect.w / 2, rect.h / 2) : 0

  const shotMetrics = () => {
    const area = rectRef.current
    const k = Math.max(0.001, scaleRef.current)
    const decor = decorRef.current
    const cssRadius = area ? Math.min(radiusRef.current, area.w / 2, area.h / 2) : 0
    const radius = cssRadius * k
    const blur = decor.shadow && decor.strength > 0 ? decor.strength * k : 0
    const border = decor.border && decor.strength > 0 ? Math.max(1, decor.strength / 5) * k : 0
    const pad = Math.ceil((blur > 0 ? blur * 2 : 0) + border + (blur > 0 || border > 0 ? 2 : 0))
    return { radius, blur, border, pad, padCss: pad / k, decor }
  }

  const paintBase = useCallback((ctx: CanvasRenderingContext2D, base: HTMLCanvasElement) => {
    if (grayRef.current) ctx.filter = 'grayscale(1)'
    ctx.drawImage(base, 0, 0)
    ctx.filter = 'none'
  }, [])

  const redraw = useCallback(() => {
    const canvas = canvasRef.current
    const base = baseRef.current
    const area = rectRef.current
    if (!canvas || !base || !area) return
    const k = Math.max(0.001, scaleRef.current)
    // 画布铺满整个 union（物理像素），选区外的标注也能显示出来（和 PixPin 一样）
    const unionW = session?.union.width ?? area.w
    const unionH = session?.union.height ?? area.h
    const bw = Math.max(1, Math.round(unionW * k))
    const bh = Math.max(1, Math.round(unionH * k))
    canvas.style.width = '100%'
    canvas.style.height = '100%'
    if (canvas.width !== bw || canvas.height !== bh) {
      canvas.width = bw
      canvas.height = bh
    }
    const ctx = canvas.getContext('2d')
    if (!ctx) return
    ctx.clearRect(0, 0, bw, bh)
    const offX = area.x * k
    const offY = area.y * k
    // 底图（选区裁剪出来的画面）按圆角裁切后画在选区位置
    ctx.save()
    const cssRadius = Math.min(radiusRef.current, area.w / 2, area.h / 2)
    const clipRadius = cssRadius * k
    ctx.beginPath()
    if (clipRadius > 0.5) ctx.roundRect(offX, offY, base.width, base.height, clipRadius)
    else ctx.rect(offX, offY, base.width, base.height)
    ctx.clip()
    ctx.translate(offX, offY)
    paintBase(ctx, base)
    // 截图里的鼠标 = 抓屏那一刻的光标快照（随「隐藏截图鼠标」显隐，跟着底图缩放）
    const shotCursor = capturedCursorRef.current
    if (shotCursor && !hideCursorRef.current && !historyBrowseRef.current) {
      ctx.drawImage(
        shotCursor.image,
        (shotCursor.x - area.x) * k,
        (shotCursor.y - area.y) * k,
        shotCursor.width * k,
        shotCursor.height * k
      )
    }
    ctx.restore()
    // 标注不裁在选区里：超出选区的部分照样画出来（导出时仍只输出选区范围）。
    // 传 offX/offY：标注坐标相对选区原点，选区移动后上/左外侧的标注会是负坐标，
    // 必须在临时层里平移到整屏坐标，否则会被临时层 0,0 边界裁掉。
    ctx.save()
    renderOps(ctx, opsRef.current, draftRef.current, base, k, offX, offY)
    ctx.restore()
  }, [paintBase, cursorTick, session])

  redrawRef.current = redraw

  useEffect(() => {
    void window.m?.settings.get().then((settings) => {
      if (Array.isArray(settings.captureToolMore)) setMoreTools(settings.captureToolMore as Tool[])
      if (settings.captureSounds !== false) tone(740)
      const decor = settings.captureDecor
      if (decor?.remember) {
        setShotShadow(!!decor.shadow)
        setShotShadowColor(decor.shadowColor || '#f3f0e8')
        setShotBorder(!!decor.border)
        setShotBorderColor(decor.borderColor || '#ffffff')
        setShotStrength(clamp(Number(decor.strength) || 13, 0, 40))
        setShotRemember(true)
      }
    })
  }, [])

  // 长截图：订阅后端进度（拼接高度 / 当前视口位置 / 匹配失败原因）
  useEffect(() => {
    if (!scrollMode) return
    const off = cap?.onScrollMeta((meta) => {
      // 轻量比较：meta 每 100ms 广播一次，无变化时不触发覆盖层重渲染
      setScrollMeta((prev) => {
        if (
          prev &&
          prev.width === meta.width &&
          prev.height === meta.height &&
          prev.frameCount === meta.frameCount &&
          prev.viewTop === meta.viewTop &&
          prev.frameHeight === meta.frameHeight &&
          prev.axis === meta.axis &&
          (prev.message || '') === (meta.message || '')
        ) {
          return prev
        }
        return meta
      })
      if (meta.message) setHint(meta.message)
    })
    // 工具条窗口点「完成」/「取消」时通知覆盖层
    const offFinish = cap?.onScrollFinish(({ dataUrl }) => {
      void finishScroll(dataUrl)
    })
    const offCancel = cap?.onScrollCancel(() => {
      // 关闭长截图：整次截图直接结束（回到普通截图选区页是错的）
      void window.m?.app.log?.('scroll cancel event')
      cancelScrollExit()
    })
    const offAction = cap?.onScrollAction?.(({ action }) => {
      if (action) void handleScrollAction(action)
    })
    // 兜底：工具条点「完成」后覆盖层可能因订阅晚到而错过 scroll:finish 事件，
    // 此时会话已被 take 走、但完成图暂存在后端；轮询到就接过来。
    const timer = window.setInterval(() => {
      void cap?.scrollTakeFinished?.().then((image) => {
        if (image?.dataUrl) void finishScroll(image.dataUrl)
      })
    }, 400)
    return () => {
      window.clearInterval(timer)
      off?.()
      offFinish?.()
      offCancel?.()
      offAction?.()
    }
  }, [scrollMode])

  // 长截图期间覆盖层是隐藏的，滚轮在覆盖层上收不到；
  // 真正的滚轮由下面目标窗口接收，这里只负责抓帧时机（工具条窗口里的自动滚动定时器）。

  useEffect(() => {
    const onPointerUp = () => {
      void finishRefreshRef.current()
    }
    const onKeyUp = (event: KeyboardEvent) => {
      if (event.key !== 'F5') return
      event.preventDefault()
      void finishRefreshRef.current()
    }
    window.addEventListener('pointerup', onPointerUp)
    window.addEventListener('pointercancel', onPointerUp)
    window.addEventListener('keyup', onKeyUp)
    return () => {
      window.removeEventListener('pointerup', onPointerUp)
      window.removeEventListener('pointercancel', onPointerUp)
      window.removeEventListener('keyup', onKeyUp)
    }
  }, [])

  useEffect(() => {
    const down = (event: KeyboardEvent) => {
      if (event.key === 'Alt') setGuides(true)
    }
    const up = (event: KeyboardEvent) => {
      if (event.key === 'Alt') setGuides(false)
    }
    window.addEventListener('keydown', down)
    window.addEventListener('keyup', up)
    return () => {
      window.removeEventListener('keydown', down)
      window.removeEventListener('keyup', up)
    }
  }, [])

  // 把冻结画面画进背景 canvas（同步绘制，不依赖 React 重渲染）。
  // canvas 尺寸按「物理像素」设置，配合 CSS 的 100% 缩放正好铺满屏幕。
  // 注意不能用 `target.union` 再乘 `devicePixelRatio`：Tauri 覆盖层窗口按逻辑坐标
  // 建在 DIP 空间，`devicePixelRatio` 与系统缩放一致（125% 下是 1.25），但截图图的
  // 物理像素分辨率可能比窗口 DIP × dpr 略大或略小；drawImage 已经会按目标矩形缩放，
  // 这里再乘一次 dpr 只会让 canvas 变成「超采样」—— 绘制面积变成 2.6 倍，慢且容易
  // 走 GPU 降级路径导致闪动。统一用 union × dpr 与显示尺寸保持 1:1。
  const paintScreenFrom = useCallback((target: CaptureSession) => {
    const canvas = bgRef.current
    if (!canvas) return
    const dpr = window.devicePixelRatio || 1
    const w = Math.max(1, target.union.width)
    const h = Math.max(1, target.union.height)
    const bw = Math.max(1, Math.round(w * dpr))
    const bh = Math.max(1, Math.round(h * dpr))
    if (canvas.width !== bw || canvas.height !== bh) {
      canvas.width = bw
      canvas.height = bh
    }
    canvas.style.width = '100%'
    canvas.style.height = '100%'
    const ctx = canvas.getContext('2d')
    if (!ctx) return
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    ctx.fillStyle = '#101114'
    ctx.fillRect(0, 0, w, h)
    for (const display of target.displays) {
      const image = imagesRef.current.get(display.id)
      if (!image?.naturalWidth || !image?.naturalHeight) continue
      const box = display.dip
      const outside =
        box.x >= w || box.y >= h || box.x + box.width <= 0 || box.y + box.height <= 0
      if (outside) ctx.drawImage(image.source, 0, 0, w, h)
      else ctx.drawImage(image.source, box.x, box.y, box.width, box.height)
    }
    // 截图里的鼠标 = 抓屏那一刻的光标快照（系统实时光标是另外一层，不受这里控制）
    const cc = capturedCursorRef.current
    if (cc && !hideCursorRef.current) ctx.drawImage(cc.image, cc.x, cc.y, cc.width, cc.height)
  }, [])

  // 新一轮截图开始：重新取 session、加载底图、重画、通知后端显示。
  // 后端 `capture_start` 不再整页重载，而是发 `capture:begin` 事件 ——
  // 同一个 React 实例复用，省掉 300~500ms 的导航和「黑底闪一下」。
  //
  // 覆盖层可能同时收到两次 begin（首次挂载时的 useEffect 主动调用 + 后端
  // loading 完成发来的 capture:begin）。用 generation 计数器只让最后一次生效：
  // 旧的异步链跑到一半发现代号变了就直接退出，不再画半截的旧画面，也不会
  // 重复调用 capture_ready 导致窗口被反复显示。
  const generationRef = useRef(0)
  /** 本轮已经画过的那张 session 的 image 戳。同一个戳只画一次：
   *  后端 emit 的 capture:begin 和 150ms 轮询会各触发一次 beginSession，
   *  如果两次都画，画布就被重画两遍 —— 用户看到的就是「每次截屏都抖动」
   *  （同一张图先画一遍、再画一遍，第二遍会先清图再重画）。 */
  const renderedStampRef = useRef('')
  const beginSession = useCallback(async () => {
    if (!cap) return
    // 同一个 session 只画一次：后端 emit 的 capture:begin 和 150ms 轮询会各
    // 触发一次 beginSession，如果两次都画，画布会被重画两遍 → 用户看到「每次
    // 截屏都抖动」。先取 session、查戳，再决定要不要 ++generation 接管本轮。
    const next = await cap.session()
    if (!next) return
    const stamp = next.displays?.[0]?.image ?? ''
    if (stamp && stamp === renderedStampRef.current) return
    if (stamp) renderedStampRef.current = stamp
    const generation = ++generationRef.current
    const stale = () => generation !== generationRef.current
    // 只写 console，不往终端打日志：热键 → 显示之间原本要跨线程打 6 行
    // eprintln（stdout 被管道接管时是同步写，终端越慢越拖），用户看到的就是
    // 「侧边栏先刷一点东西，然后才出画面」。console 在 DevTools 里照旧可看。
    const t0 = performance.now()
    const trace = (name: string, detail = '') => {
      const ms = Math.round(performance.now() - t0)
      console.log('[capture] overlay', name, detail, `(${ms}ms)`)
    }
    // 新一轮：第一时间把上一轮的选择、标注、工具栏状态全部复位 —— **必须在
    // 任何 await 之前**。之前这些放在图片加载之后，窗口显示时 DOM 里还是上一轮
    // 的选区/工具栏（用户看到「上次的截图选取范围」）。
    setPhase('idle')
    setRect(null)
    longResultRef.current = false
    opsRef.current = []
    undoRef.current = []
    redoRef.current = []
    lastOpRef.current = null
    baseRef.current = null
    setOpenMenu(null)
    setShowColors(false)
    setShowHistory(false)
    historyBrowseRef.current = null
    historyLiveRef.current = null
    historyItemsRef.current = []
    historyRecordedRef.current = false
    longResultRef.current = false
    setHistoryBrowse(null)
    setScrollMode(false)
    setScrollMeta(null)
    setBarHidden(false)
    setHint('')
    // 上一轮的工具/选中状态也要清掉：否则右键取消后重新框选，工具图标还是
    // 蓝色激活态，但 showColors 已被置 false，子栏（下面的小框框）就不出现了
    toolRef.current = null
    setTool(null)
    setStyleMenu(false)
    pickRef.current = null
    setPick(null)
    setPickBox(null)
    shapePickRef.current = null
    setShapePick(null)
    setShapeBox(null)
    opDragRef.current = null
    endDragRef.current = null
    cornerDragRef.current = null
    pickScaleRef.current = null
    moveRef.current = null
    resizeRef.current = null
    setMoving(false)
    setResizing(false)
    // 提示卡回到默认角（左下），并把冷却时间记成现在 + 光标先置为不可见：
    // 否则复位触发的第一帧渲染会拿**上一轮**的鼠标坐标去判断「鼠标压到提示卡」，
    // 导致每次截图提示卡先在旧位置闪一下再跳到另一个角。
    keySideRef.current = { vertical: 'bottom', horizontal: 'left' }
    keyFlipAtRef.current = performance.now()
    setCursor((prev) => ({ ...prev, visible: false }))
    // 自动识别（悬停高亮元素）也清掉，等新的光标位置到了再重新识别
    detectRef.current = []
    detectSeq.current += 1
    detectPinRef.current = null
    paintDetect(null)
    try {
      trace('session-begin')
      trace('session', `${next.displays.length} 屏`)
      if (stale()) return
      // 关键：先把上一轮的图片从 imagesRef 里清掉，再加载新图。
      // 否则 loadDisplayImages 是异步的，这期间 setSession(next) 触发的
      // paintScreen / paintScreenFrom 会用「新 session 的 display.id + 旧的
      // imagesRef 图」画一次 —— 用户就会看到上一张图闪一下再被新图替换
      // （「文字退回去又出来」）。
      imagesRef.current.clear()
      capturedCursorRef.current = null
      // 图片加载与光标位置并行：两个 IPC + 一张大图不必串行等（省一个来回）
      const [pos, cursorImage] = await Promise.all([
        cap.cursorPos().catch(() => null),
        next.cursor?.image
          ? loadImage(next.cursor.image).catch(() => null)
          : Promise.resolve(null),
        loadDisplayImages(next.displays, imagesRef.current),
      ])
      if (cursorImage && next.cursor) {
        capturedCursorRef.current = {
          x: next.cursor.x,
          y: next.cursor.y,
          width: next.cursor.width,
          height: next.cursor.height,
          image: cursorImage,
        }
        setCursorTick((value) => value + 1)
      }
      trace('images', `加载 ${imagesRef.current.size} 张`)
      if (stale()) return
      if (pos) {
        const lx = pos.x - next.union.x
        const ly = pos.y - next.union.y
        const KEY_W = 288
        const KEY_H = 20 + 11 * 26
        const KEY_PAD = 16
        // 提示卡默认停在左下角；鼠标已经压在它附近（卡片外扩 24px）时，直接让它到右上角
        const cardX = KEY_PAD
        const cardY = Math.max(KEY_PAD, next.union.height - KEY_H - KEY_PAD)
        const underCard =
          lx >= cardX - 24 &&
          lx <= cardX + KEY_W + 24 &&
          ly >= cardY - 24 &&
          ly <= cardY + KEY_H + 24
        keySideRef.current = underCard
          ? { vertical: 'top', horizontal: 'right' }
          : { vertical: 'bottom', horizontal: 'left' }
        cursorRef.current = { ...cursorRef.current, x: lx, y: ly }
        pointerRef.current = { x: lx, y: ly }
        setCursor((prev) => ({ ...prev, x: lx, y: ly, visible: true }))
        keyFlipAtRef.current = performance.now()
        // 一打开就识别光标下的 UI 元素（PixPin 一样：不用动鼠标，直接高亮光标处元素）
        lookElement({ x: lx, y: ly }, next.union)
      }
      // 先把新图同步画进 canvas，再 setSession 触发 React 渲染 —— 这样
      // useLayoutEffect(paintScreen) 跑到时 imagesRef 里已经是新图，不会出现
      // 「先用旧图/空底画一帧」的闪动。
      paintScreenFrom(next)
      setSession(next)
      const edit = await cap.takeEdit()
      if (stale()) return
      if (edit) {
        const image = await loadImage(edit.dataUrl)
        if (image.naturalWidth) {
          const base = document.createElement('canvas')
          base.width = image.naturalWidth
          base.height = image.naturalHeight
          base.getContext('2d')?.drawImage(image, 0, 0)
          baseRef.current = base
          const bounds = edit.bounds || { x: next.union.x, y: next.union.y, width: image.naturalWidth, height: image.naturalHeight }
          scaleRef.current = image.naturalWidth / Math.max(1, bounds.width)
          setRect({
            x: Math.round(bounds.x - next.union.x),
            y: Math.round(bounds.y - next.union.y),
            w: bounds.width,
            h: bounds.height,
          })
          setPhase('done')
        }
      }
      // 等 canvas 内容真的被合成器提交（两帧 rAF）再 ready()，否则窗口变不透明时
      // 露出的还是上一帧 → 闪一下。
      await new Promise<void>((resolve) => {
        let done = false
        const finish = () => {
          if (done) return
          done = true
          resolve()
        }
        requestAnimationFrame(() => requestAnimationFrame(finish))
        window.setTimeout(finish, 40)
      })
      if (stale()) return
      trace('before-ready')
      // 窗口是在 cap.ready() 调用期间被显示的 —— 显示瞬间 WebView2 可能误发一套
      // 右键事件（pointerdown button=2 + contextmenu），那时 await 还没返回，
      // 所以**调用前**就得把「刚显示」时刻记上；返回后再刷一次。
      shownAtRef.current = performance.now()
      await cap.ready()
      shownAtRef.current = performance.now()
      trace('ready')
      if (stale()) return
      // 画布内容在 ready 之前已经提交（上面等了两帧），这里**不再重绘**：
      // ready 之后再 paint 一次就是「画面先出来，再跳一下」的来源之一。
    } catch (error) {
      console.error('[capture] overlay 初始化失败', error)
      void window.m?.app.log?.(`overlay 初始化失败 — ${error instanceof Error ? error.stack || error.message : String(error)}`)
    }
  }, [cap, paintScreenFrom])

  useEffect(() => {
    // 注意：listen 是异步 IPC，注册完成可能晚于后端 emit —— 事件丢了前端就不
    // 启动 beginSession，只能等后端 600ms 兜底强显（用户看到的就是「等 3 秒」）。
    // 这里加一个轮询兜底：会话换了（image 的 cache-buster 变了）就自动重跑一次。
    // 用一个 ref 记住「已经处理过的 session 戳」，避免重复触发。
    // 首次挂载时先订阅、再调用 beginSession：反过来的话，第一轮 beginSession
    // 同步读完 session 后（await 前）才注册监听，可能漏掉这一轮的事件；而且
    // 挂载时如果已经有旧 session（上一轮残留），会立刻把旧画面画出来。
    // 所以初次先清一次状态，等事件或轮询带来 session 再画。
    renderedStampRef.current = ''
    const off = window.m?.capture?.onBegin?.(() => void beginSession())
    // 截图结束：清掉 canvas 上的冻结画面（画回底色）。这样下一轮窗口变不透明时
    // 露出的也只有底色，不会残留上一张截图。
    const offClear = window.m?.capture?.onClear?.(() => {
      imagesRef.current.clear()
      capturedCursorRef.current = null
      const canvas = bgRef.current
      const ctx = canvas?.getContext('2d')
      if (canvas && ctx) {
        ctx.setTransform(1, 0, 0, 1, 0, 0)
        ctx.fillStyle = '#101114'
        ctx.fillRect(0, 0, canvas.width, canvas.height)
      }
      setSession(null)
      renderedStampRef.current = ''
    })
    void beginSession()
    let lastStamp = ''
    const timer = window.setInterval(() => {
      void cap
        ?.session()
        .then((next) => {
          const stamp = next?.displays?.[0]?.image ?? ''
          if (!stamp || stamp === lastStamp) return
          lastStamp = stamp
          void beginSession()
        })
        .catch(() => {})
    }, 150)
    return () => {
      window.clearInterval(timer)
      off?.()
      offClear?.()
    }
  }, [beginSession, cap])

  const paintScreen = useCallback(() => {
    const canvas = bgRef.current
    if (!canvas || !session) return
    const dpr = window.devicePixelRatio || 1
    const w = Math.max(1, session.union.width)
    const h = Math.max(1, session.union.height)
    const bw = Math.max(1, Math.round(w * dpr))
    const bh = Math.max(1, Math.round(h * dpr))
    if (canvas.width !== bw || canvas.height !== bh) {
      canvas.width = bw
      canvas.height = bh
    }
    canvas.style.width = '100%'
    canvas.style.height = '100%'
    const ctx = canvas.getContext('2d')
    if (!ctx) return
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    ctx.fillStyle = '#101114'
    ctx.fillRect(0, 0, w, h)
    for (const display of session.displays) {
      const image = imagesRef.current.get(display.id)
      if (!image?.naturalWidth || !image.naturalHeight) continue
      const box = display.dip
      const outside =
        box.x >= w || box.y >= h || box.x + box.width <= 0 || box.y + box.height <= 0
      if (outside) ctx.drawImage(image.source, 0, 0, w, h)
      else ctx.drawImage(image.source, box.x, box.y, box.width, box.height)
    }
    const cc = capturedCursorRef.current
    if (cc && !hideCursorRef.current && !historyBrowseRef.current) {
      ctx.drawImage(cc.image, cc.x, cc.y, cc.width, cc.height)
    }
  }, [session, cursorTick])

  paintScreenRef.current = paintScreen

  /** 退出历史截图浏览，恢复进入前的当前画面与选区/标注状态 */
  const restoreLiveCapture = () => {
    const live = historyLiveRef.current
    historyLiveRef.current = null
    historyBrowseRef.current = null
    historyItemsRef.current = []
    setHistoryBrowse(null)
    if (!live) return
    imagesRef.current = live.images
    opsRef.current = live.ops
    undoRef.current = live.undo
    redoRef.current = live.redo
    lastOpRef.current = live.lastOp
    baseRef.current = live.base
    scaleRef.current = live.scale
    rectRef.current = live.rect
    phaseRef.current = live.phase
    setSession(live.session)
    setRect(live.rect)
    setPhase(live.phase)
    setPick(null)
    setPickBox(null)
    setShapePick(null)
    setShapeBox(null)
    setMoving(false)
    setResizing(false)
    setShowColors(false)
    setOpenMenu(null)
    setHint('已回到当前截图')
    window.requestAnimationFrame(() => {
      paintScreenRef.current()
      redrawRef.current()
    })
  }

  const applyHistoryView = (params: {
    items: CaptureHistoryItem[]
    index: number
    session: CaptureSession
    images: Map<number, FrameImage>
    rect: Rect
    base: HTMLCanvasElement
    scale: number
    ops: Op[]
    radius: number | null
    gray: boolean | null
  }) => {
    const {
      items,
      index,
      session: nextSession,
      images,
      rect: newRect,
      base,
      scale,
      ops,
      radius,
      gray,
    } = params
    opsRef.current = ops
    undoRef.current = []
    redoRef.current = []
    lastOpRef.current = null
    draftRef.current = null
    textDraftRef.current = null
    setTextDraft(null)
    pickRef.current = null
    shapePickRef.current = null
    opDragRef.current = null
    endDragRef.current = null
    cornerDragRef.current = null
    pickScaleRef.current = null
    moveRef.current = null
    resizeRef.current = null
    dragRef.current = null
    setPick(null)
    setPickBox(null)
    setShapePick(null)
    setShapeBox(null)
    setMoving(false)
    setResizing(false)
    setShowColors(false)
    setOpenMenu(null)
    setShowHistory(false)
    setOcrLines([])
    setFrameCursor('default')
    if (radius != null) {
      radiusRef.current = radius
      setShotRadius(radius)
    }
    if (gray != null) {
      grayRef.current = gray
    }
    imagesRef.current = images
    baseRef.current = base
    scaleRef.current = scale
    rectRef.current = newRect
    phaseRef.current = 'done'
    const nextBrowse = { index, total: items.length }
    historyBrowseRef.current = nextBrowse
    setHistoryBrowse(nextBrowse)
    setSession(nextSession)
    setRect(newRect)
    setPhase('done')
    setHint('')
    window.requestAnimationFrame(() => {
      paintScreenRef.current()
      redrawRef.current()
    })
  }

  /** 旧记录 / 快照文件缺失时的兜底：把压缩后的结果图居中显示 */
  const showFlattenedHistory = async (items: CaptureHistoryItem[], index: number) => {
    if (!cap) return
    const item = items[index]
    if (!item) return
    const dataUrl = await cap.historyGet?.(item.id).catch(() => '')
    if (!dataUrl) {
      setHint('读取历史截图失败')
      return
    }
    const img = await loadDataUrlImage(dataUrl)
    if (!img.naturalWidth || !img.naturalHeight) {
      setHint('历史截图加载失败')
      return
    }
    const live = historyLiveRef.current
    if (!live) return
    const union = live.session.union
    const margin = 24
    const availW = Math.max(40, union.width - margin * 2)
    const availH = Math.max(40, union.height - margin * 2)
    let fit = Math.min(1, availW / img.naturalWidth, availH / img.naturalHeight)
    if (!Number.isFinite(fit) || fit <= 0) fit = 1
    const dw = Math.max(8, Math.round(img.naturalWidth * fit))
    const dh = Math.max(8, Math.round(img.naturalHeight * fit))
    const dx = Math.round((union.width - dw) / 2)
    const dy = Math.round((union.height - dh) / 2)
    const displayId = -9001
    const display: CaptureDisplay = {
      id: displayId,
      dip: { x: dx, y: dy, width: dw, height: dh },
      screen: { x: 0, y: 0 },
      scaleFactor: 1,
      image: '',
      imageSize: { width: img.naturalWidth, height: img.naturalHeight },
      sourceId: 'history',
    }
    const syntheticImages = new Map<number, FrameImage>()
    syntheticImages.set(displayId, {
      naturalWidth: img.naturalWidth,
      naturalHeight: img.naturalHeight,
      source: img,
    })
    const base = document.createElement('canvas')
    base.width = img.naturalWidth
    base.height = img.naturalHeight
    base.getContext('2d')?.drawImage(img, 0, 0)
    applyHistoryView({
      items,
      index,
      session: { displays: [display], union, cursor: null },
      images: syntheticImages,
      rect: { x: dx, y: dy, w: dw, h: dh },
      base,
      scale: img.naturalWidth / dw,
      ops: [],
      radius: null,
      gray: null,
    })
  }

  /** 把第 index 条历史截图恢复到覆盖层：整屏画面 + 原选区 + 可继续编辑的标注 */
  const showHistoryIndex = async (items: CaptureHistoryItem[], index: number) => {
    if (!cap) return
    const item = items[index]
    if (!item) return
    // 首次进入历史模式：先记住当前这一轮的真实截图状态
    if (!historyLiveRef.current) {
      const current = sessionRef.current
      if (!current) return
      historyLiveRef.current = {
        session: current,
        images: new Map(imagesRef.current),
        phase: phaseRef.current,
        rect: rectRef.current,
        ops: opsRef.current,
        undo: undoRef.current,
        redo: redoRef.current,
        lastOp: lastOpRef.current,
        base: baseRef.current,
        scale: scaleRef.current,
      }
    }
    const snap: CaptureHistorySnapshot | null = await cap.historySnapshot?.(item.id).catch(() => null)
    const snapDisplays = snap?.displays?.filter((d) => d && d.image && d.dip && d.dip.width > 0) || []
    const snapRect = snap?.rect
    if (snap && snapDisplays.length && snap.union && snapRect && snapRect.w > 0 && snapRect.h > 0) {
      const imgMap = await loadHistoryDisplayImages(snapDisplays)
      const rect: Rect = { x: snapRect.x, y: snapRect.y, w: snapRect.w, h: snapRect.h }
      const cropped = cropBaseFromDisplays(snapDisplays, imgMap, rect)
      if (cropped && imgMap.size) {
        applyHistoryView({
          items,
          index,
          session: { displays: snapDisplays, union: snap.union, cursor: null },
          images: imgMap,
          rect,
          base: cropped.base,
          scale: cropped.k,
          ops: Array.isArray(snap.ops) ? (snap.ops as Op[]) : [],
          radius: typeof snap.radius === 'number' ? snap.radius : null,
          gray: typeof snap.gray === 'boolean' ? snap.gray : null,
        })
        return
      }
    }
    await showFlattenedHistory(items, index)
  }

  const stepHistory = async (dir: 'older' | 'newer' | 'live') => {
    if (!cap || historyBusyRef.current) return
    const browsing = historyBrowseRef.current
    if (dir === 'live') {
      if (!browsing) return
      restoreLiveCapture()
      return
    }
    if (dir === 'newer' && !browsing) {
      setHint('已经是最新画面')
      return
    }
    historyBusyRef.current = true
    try {
      let items = historyItemsRef.current
      if (!browsing || !items.length) {
        items = (await cap.history?.().catch(() => null)) || []
        historyItemsRef.current = items
      }
      if (!items.length) {
        setHint('还没有历史截图')
        return
      }
      if (dir === 'older') {
        const nextIndex = browsing ? browsing.index + 1 : 0
        if (nextIndex >= items.length) {
          setHint('已经是最后一张历史截图')
          return
        }
        await showHistoryIndex(items, nextIndex)
      } else {
        if (!browsing) return
        if (browsing.index <= 0) {
          restoreLiveCapture()
          return
        }
        await showHistoryIndex(items, browsing.index - 1)
      }
    } finally {
      historyBusyRef.current = false
    }
  }
  stepHistoryRef.current = (dir) => {
    void stepHistory(dir)
  }

  useLayoutEffect(() => {
    paintScreen()
  }, [paintScreen])

  useLayoutEffect(() => {
    if (phase !== 'done') return
    paintScreen()
    redraw()
  }, [phase, rect, redraw, paintScreen, shotRadius, gray, tool, historyTick, cursorTick])

  const displayOf = useCallback(
    (point: { x: number; y: number }, target?: Rect) => {
      if (!session) return null
      if (!target) {
        return (
          session.displays.find(
            (d) =>
              point.x >= d.dip.x &&
              point.x <= d.dip.x + d.dip.width &&
              point.y >= d.dip.y &&
              point.y <= d.dip.y + d.dip.height
          ) ?? session.displays[0]
        )
      }
      let best = session.displays[0]
      let bestArea = -1
      for (const display of session.displays) {
        const area = intersect(target, display.dip)
        if (area > bestArea) {
          bestArea = area
          best = display
        }
      }
      return best
    },
    [session]
  )

  const buildBase = useCallback(
    (area: Rect) => {
      const display = displayOf({ x: area.x + area.w / 2, y: area.y + area.h / 2 }, area)
      if (!display) return
      const image = imagesRef.current.get(display.id)
      if (!image) return
      const k = image.naturalWidth / display.dip.width
      const sx = clamp((area.x - display.dip.x) * k, 0, image.naturalWidth)
      const sy = clamp((area.y - display.dip.y) * k, 0, image.naturalHeight)
      const sw = clamp(area.w * k, 1, image.naturalWidth - sx)
      const sh = clamp(area.h * k, 1, image.naturalHeight - sy)
      const base = document.createElement('canvas')
      base.width = Math.max(1, Math.round(sw))
      base.height = Math.max(1, Math.round(sh))
      const ctx = base.getContext('2d')
      if (!ctx) return
      ctx.fillStyle = '#101114'
      ctx.fillRect(0, 0, base.width, base.height)
      ctx.drawImage(image.source, sx, sy, sw, sh, 0, 0, base.width, base.height)
      baseRef.current = base
      scaleRef.current = k
    },
    [displayOf]
  )

  const drawMagnifier = useCallback(
    (x: number, y: number) => {
      const canvas = magRef.current
      if (!canvas || !session) return
      const display = displayOf({ x, y })
      const image = display ? imagesRef.current.get(display.id) : null
      if (!display || !image) return
      const k = image.naturalWidth / display.dip.width
      const ctx = canvas.getContext('2d')
      if (!ctx) return
      const zoom = 8
      const cells = 17
      const size = zoom * cells
      const sx = (x - display.dip.x) * k - (cells - 1) / 2
      const sy = (y - display.dip.y) * k - (cells - 1) / 2
      ctx.clearRect(0, 0, size, size)
      ctx.imageSmoothingEnabled = false
      ctx.drawImage(image.source, sx, sy, cells, cells, 0, 0, size, size)
      ctx.strokeStyle = 'rgba(255,255,255,0.22)'
      ctx.lineWidth = 1
      ctx.beginPath()
      for (let i = 1; i < cells; i += 1) {
        ctx.moveTo(i * zoom + 0.5, 0)
        ctx.lineTo(i * zoom + 0.5, size)
        ctx.moveTo(0, i * zoom + 0.5)
        ctx.lineTo(size, i * zoom + 0.5)
      }
      ctx.stroke()
      const cell = Math.floor(cells / 2) * zoom
      const mid = cell + zoom / 2
      ctx.strokeStyle = 'rgba(47, 123, 255, 0.95)'
      ctx.lineWidth = 1
      ctx.beginPath()
      ctx.moveTo(mid, 0)
      ctx.lineTo(mid, size)
      ctx.moveTo(0, mid)
      ctx.lineTo(size, mid)
      ctx.stroke()
      ctx.strokeStyle = '#fff'
      ctx.lineWidth = 1
      ctx.strokeRect(cell + 0.5, cell + 0.5, zoom - 1, zoom - 1)
      // getImageData 会强制把 canvas 从 GPU 同步回读到 CPU，单次几毫秒起。
      // 每帧都做就是选区卡顿的主因，所以取色限频，位置照常每帧更新。
      const now = performance.now()
      if (now - colorAtRef.current > 150) {
        colorAtRef.current = now
        const pixel = ctx.getImageData(cell + zoom / 2, cell + zoom / 2, 1, 1).data
        const hex = `#${[pixel[0], pixel[1], pixel[2]]
          .map((value) => value.toString(16).padStart(2, '0'))
          .join('')
          .toUpperCase()}`
        const rgb = `${pixel[0]}, ${pixel[1]}, ${pixel[2]}`
        setCursor({ x, y, color: hex, rgb, visible: true })
        cursorRef.current = { x, y, color: hex, rgb }
      } else {
        setCursor((prev) =>
          prev
            ? { ...prev, x, y, visible: true }
            : { x, y, color: '#000000', rgb: '0, 0, 0', visible: true }
        )
        cursorRef.current = { ...cursorRef.current, x, y }
      }
    },
    [displayOf, session]
  )

  /** 放大镜走 rAF 合并：高回报率鼠标一帧可能派发多次 move，全画一遍纯属浪费 */
  const scheduleMagnifier = useCallback(
    (x: number, y: number) => {
      // 真实鼠标一动，键盘微调光标就重新以当前位置为起点
      cursorOrigin.current = null
      magPendingRef.current = { x, y }
      if (magRafRef.current) return
      magRafRef.current = requestAnimationFrame(() => {
        magRafRef.current = 0
        const point = magPendingRef.current
        if (point) drawMagnifier(point.x, point.y)
      })
    },
    [drawMagnifier]
  )

  const localPoint = (event: { clientX: number; clientY: number }) => ({
    x: event.clientX,
    y: event.clientY,
  })

  const lookElement = (point: { x: number; y: number }, unionRect?: { x: number; y: number; width: number; height: number }) => {
    const area = unionRect ?? session?.union
    if (!cap || !area) return
    const screenX = area.x + point.x
    const screenY = area.y + point.y
    const seq = ++detectSeq.current
    void cap.element({ x: screenX, y: screenY }).then((chain) => {
      // UIA 是跨进程调用，返回可能乱序/偏慢：只认最后一次请求的结果
      if (seq !== detectSeq.current) return
      if (phaseRef.current === 'done') return
      // 后端返回 { x, y, w, h }（屏幕坐标），转成相对 union 的本地坐标
      const local = chain
        .map((item) => ({
          x: item.x - area.x,
          y: item.y - area.y,
          w: item.w,
          h: item.h,
        }))
        .filter((item) => item.w > 2 && item.h > 2)
        .filter((item) => item.w < area.width * 0.98 || item.h < area.height * 0.98)
      detectRef.current = local
      // 刚用滚轮/Tab 选过层级、鼠标还没怎么动：保留用户选的那个元素
      const pin = detectPinRef.current
      const pointer = pointerRef.current
      if (pin && Math.hypot(pointer.x - pin.x, pointer.y - pin.y) <= 4) return
      paintDetect(local[0] || null)
    })
  }

  const applyResize = (event: { clientX: number; clientY: number }) => {
    const drag = resizeRef.current
    if (!drag) return null
    const ratio = aspectRef.current && drag.origin.h > 0 ? drag.origin.w / drag.origin.h : null
    return resizeRect(drag.origin, drag.dir, event.clientX - drag.x, event.clientY - drag.y, drag.display.dip, ratio)
  }

  /** 选区移动/缩放时标注会按屏幕位置平移（相对坐标整体变），撤销/重做栈里的旧快照
   *  也要一起平移，否则撤销上一步会把里面的内容挪到错位的地方。 */
  const shiftHistory = (dx: number, dy: number) => {
    if (!dx && !dy) return
    undoRef.current = undoRef.current.map((snap) => shiftOps(snap, dx, dy))
    redoRef.current = redoRef.current.map((snap) => shiftOps(snap, dx, dy))
  }

  const endResize = (event: { clientX: number; clientY: number }) => {
    const drag = resizeRef.current
    const next = applyResize(event)
    resizeRef.current = null
    setResizing(false)
    setFrameCursor('default')
    if (!drag || !next) return
    const k = scaleRef.current
    const dx = -(next.x - drag.origin.x) * k
    const dy = -(next.y - drag.origin.y) * k
    const lastIdx = lastOpRef.current ? drag.ops.indexOf(lastOpRef.current) : -1
    opsRef.current = shiftOps(drag.ops, dx, dy)
    lastOpRef.current = lastIdx >= 0 ? opsRef.current[lastIdx] : null
    shiftHistory(dx, dy)
    buildBase(next)
    setRect(next)
  }

  const movedRect = (event: { clientX: number; clientY: number }) => {
    const drag = moveRef.current
    if (!drag) return null
    const { dip } = drag.display
    return {
      x: Math.round(clamp(drag.origin.x + event.clientX - drag.x, dip.x, dip.x + dip.width - drag.origin.w)),
      y: Math.round(clamp(drag.origin.y + event.clientY - drag.y, dip.y, dip.y + dip.height - drag.origin.h)),
      w: drag.origin.w,
      h: drag.origin.h,
    }
  }

  const endMove = (event: { clientX: number; clientY: number }) => {
    const drag = moveRef.current
    const next = movedRect(event)
    moveRef.current = null
    setMoving(false)
    setFrameCursor('default')
    if (!drag || !next) return
    if (next.x === drag.origin.x && next.y === drag.origin.y) return
    const k = scaleRef.current
    const dx = -(next.x - drag.origin.x) * k
    const dy = -(next.y - drag.origin.y) * k
    const lastIdx = lastOpRef.current ? drag.ops.indexOf(lastOpRef.current) : -1
    opsRef.current = shiftOps(drag.ops, dx, dy)
    lastOpRef.current = lastIdx >= 0 ? opsRef.current[lastIdx] : null
    shiftHistory(dx, dy)
    buildBase(next)
    setRect(next)
  }

  const onRootPointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    lastPointerDownAt.current = performance.now()
    lastPointerDownButton.current = event.button
    if (peekingRef.current) {
      event.preventDefault()
      return
    }
    if (styleMenu) setStyleMenu(false)
    if (openMenu) {
      setOpenMenu(null)
      // 菜单开着时点到工具条上的按钮（如关闭/复制），不要把这次点击吞掉：
      // 只关菜单、继续走下面的按钮逻辑。否则用户点「关闭」要点两次才生效。
      const hit = event.target as HTMLElement
      if (!hit.closest('.cap-bar')) return
    }
    if (phase === 'done') {
      if (event.button === 1) {
        event.preventDefault()
        void doPin()
        return
      }
      if (event.button !== 0) return
      const target = event.target as HTMLElement
      if (target.closest('.cap-bar, .cap-side, .cap-side-pop, .cap-menu, .cap-handle, .cap-ocr, .cap-history, .cap-draw-layer')) return
      setSidePanel(null)
      const point = localPoint(event)
      if (!rect || !session) return
      const display = displayOf({ x: rect.x + rect.w / 2, y: rect.y + rect.h / 2 }, rect)
      if (!display) return
      // 有标注时也允许继续拖选区边缘调范围（PixPin 一样）；标注会钉在屏幕原位置
      const dir = edgeDir(rect, point)
      if (dir) {
        selectOp(null)
        showShapeBox(null)
        resizeRef.current = {
          dir,
          origin: { ...rect },
          x: event.clientX,
          y: event.clientY,
          display,
          ops: opsRef.current.slice(),
        }
        setResizing(true)
        setFrameCursor(cursorForDir(dir))
        rootRef.current?.setPointerCapture(event.pointerId)
        return
      }
      const inside = point.x >= rect.x && point.x <= rect.x + rect.w && point.y >= rect.y && point.y <= rect.y + rect.h
      if (inside && !toolRef.current) {
        // 没工具时点选区内 = 拖动选区；顺手取消标注选中，选区手柄回来
        selectOp(null)
        showShapeBox(null)
        moveRef.current = { origin: { ...rect }, x: event.clientX, y: event.clientY, ops: opsRef.current.slice(), display }
        setMoving(true)
        setFrameCursor('move')
        rootRef.current?.setPointerCapture(event.pointerId)
        return
      }
      if (inside) return
      const hot = detectRectRef.current
      const extra = hot && hot.w > 8 ? hot : { x: point.x, y: point.y, w: 1, h: 1 }
      const x = Math.min(rect.x, extra.x)
      const y = Math.min(rect.y, extra.y)
      const next = {
        x,
        y,
        w: Math.max(rect.x + rect.w, extra.x + extra.w) - x,
        h: Math.max(rect.y + rect.h, extra.y + extra.h) - y,
      }
      buildBase(next)
      setRect(next)
      setHint('选区已向外扩大')
      return
    }
    if (event.button !== 0) return
    const point = localPoint(event)
    const display = displayOf(point)
    if (!display) return
    dragRef.current = { x: point.x, y: point.y, display }
    setRect({ x: point.x, y: point.y, w: 0, h: 0 })
    setPhase('drag')
    rootRef.current?.setPointerCapture(event.pointerId)
  }

  const onRootPointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    lastPointerMoveAt.current = performance.now()
    const point = localPoint(event)
    pointerRef.current = point
    const pin = detectPinRef.current
    if (pin && Math.hypot(point.x - pin.x, point.y - pin.y) > 4) detectPinRef.current = null
    if (resizeRef.current) {
      const drag = resizeRef.current
      const next = applyResize(event)
      if (next) {
        // 实时平移标注 + 重裁底图：标注钉在屏幕原位置，和松手后结果一致
        const k = scaleRef.current
        opsRef.current = shiftOps(drag.ops, -(next.x - drag.origin.x) * k, -(next.y - drag.origin.y) * k)
        draftRef.current = null
        buildBase(next)
        setRect(next)
      }
      return
    }
    if (moveRef.current) {
      const drag = moveRef.current
      const next = movedRect(event)
      if (next && (Math.abs(event.clientX - drag.x) > 2 || Math.abs(event.clientY - drag.y) > 2)) {
        // 拖动选区时实时平移标注 + 重裁底图：标注钉在屏幕原位置（和松手后的结果
        // 一致），拖动预览不会出现「标注跟着框跑、松手又跳回去」。
        const k = scaleRef.current
        opsRef.current = shiftOps(drag.ops, -(next.x - drag.origin.x) * k, -(next.y - drag.origin.y) * k)
        draftRef.current = null
        buildBase(next)
        setRect(next)
      }
      return
    }
    if (phase === 'done') {
      if (!rect) return
      const dir = edgeDir(rect, point)
      const inside = point.x >= rect.x && point.x <= rect.x + rect.w && point.y >= rect.y && point.y <= rect.y + rect.h
      setFrameCursor(dir ? cursorForDir(dir) : inside && !toolRef.current ? 'move' : 'default')
      return
    }
    scheduleMagnifier(point.x, point.y)
    if (!dragRef.current) {
      const now = performance.now()
      if (now - detectAt.current > 60) {
        detectAt.current = now
        lookElement(point)
      }
    }
    const start = dragRef.current
    if (!start) return
    const display = start.display
    const x2 = clamp(point.x, display.dip.x, display.dip.x + display.dip.width)
    const y2 = clamp(point.y, display.dip.y, display.dip.y + display.dip.height)
    const next = {
      x: Math.min(start.x, x2),
      y: Math.min(start.y, y2),
      w: Math.abs(x2 - start.x),
      h: Math.abs(y2 - start.y),
    }
    dragBoxRef.current = next
    setRect(next)
  }

  const resetSelection = () => {
    if (historyBrowseRef.current) {
      restoreLiveCapture()
      return
    }
    setPhase('idle')
    setRect(null)
    opsRef.current = []
    undoRef.current = []
    redoRef.current = []
    lastOpRef.current = null
    pickRef.current = null
    setPick(null)
    setPickBox(null)
    opDragRef.current = null
    baseRef.current = null
    setShowColors(false)
    setOpenMenu(null)
    moveRef.current = null
    resizeRef.current = null
    setMoving(false)
    setResizing(false)
    setFrameCursor('default')
    setHistoryTick((value) => value + 1)
  }

  const finishSelection = (event: React.PointerEvent<HTMLDivElement>) => {
    if (resizeRef.current) {
      endResize(event)
      return
    }
    if (moveRef.current) {
      endMove(event)
      return
    }
    const start = dragRef.current
    if (!start) return
    dragRef.current = null
    const point = localPoint(event)
    const display = start.display
    const x2 = clamp(point.x, display.dip.x, display.dip.x + display.dip.width)
    const y2 = clamp(point.y, display.dip.y, display.dip.y + display.dip.height)
    const shown = dragBoxRef.current
    dragBoxRef.current = null
    let area: Rect = {
      x: Math.min(start.x, x2),
      y: Math.min(start.y, y2),
      w: Math.abs(x2 - start.x),
      h: Math.abs(y2 - start.y),
    }
    if ((area.w < 6 || area.h < 6) && shown && shown.w >= 6 && shown.h >= 6) area = shown
    if (area.w < 6 || area.h < 6) {
      // 单击（没拖动）= 选中当前悬停高亮的那个 UI 元素（可能是滚轮切好的上层/下层元素）
      const highlighted = detectRectRef.current
      const found =
        highlighted && highlighted.w > 16 && highlighted.h > 16
          ? highlighted
          : detectRef.current[0] && detectRef.current[0].w > 16 && detectRef.current[0].h > 16
            ? detectRef.current[0]
            : null
      area = found ?? { x: display.dip.x, y: display.dip.y, w: display.dip.width, h: display.dip.height }
    }
    area = {
      x: Math.round(area.x),
      y: Math.round(area.y),
      w: Math.round(area.w),
      h: Math.round(area.h),
    }
    buildBase(area)
    opsRef.current = []
    undoRef.current = []
    redoRef.current = []
    lastOpRef.current = null
    draftRef.current = null
    stepRef.current = 0
    setRect(area)
    setPhase('done')
    setShowColors(false)
    setHistoryTick((value) => value + 1)
    void cap?.rememberRegion({
      x: Math.round(display.screen.x + (area.x - display.dip.x)),
      y: Math.round(display.screen.y + (area.y - display.dip.y)),
      w: area.w,
      h: area.h,
    })
  }

  const onHandleDown = (event: React.PointerEvent<HTMLButtonElement>, dir: string) => {
    if (!rect || !session) return
    event.stopPropagation()
    event.preventDefault()
    const display = displayOf({ x: rect.x + rect.w / 2, y: rect.y + rect.h / 2 }, rect)
    if (!display) return
    resizeRef.current = {
      dir,
      origin: { ...rect },
      x: event.clientX,
      y: event.clientY,
      display,
      ops: opsRef.current.slice(),
    }
    setResizing(true)
    setFrameCursor(cursorForDir(dir))
    event.currentTarget.setPointerCapture(event.pointerId)
  }

  const onHandleMove = (event: React.PointerEvent<HTMLButtonElement>) => {
    const next = applyResize(event)
    if (next) setRect(next)
  }

  const onHandleUp = (event: React.PointerEvent<HTMLButtonElement>) => {
    if (!resizeRef.current) return
    event.stopPropagation()
    endResize(event)
  }

  /** 指针位置 → 标注坐标（选区左上角为原点的物理像素）。
   *  画布现在覆盖整个 union（好让超出选区的标注也能显示），所以要先减掉选区偏移。 */
  const rootToOp = (clientX: number, clientY: number) => {
    const root = rootRef.current
    const area = rectRef.current
    const k = scaleRef.current || 1
    if (!root || !area) return { x: 0, y: 0 }
    const box = root.getBoundingClientRect()
    return {
      x: (clientX - box.left) * k - area.x * k,
      y: (clientY - box.top) * k - area.y * k,
    }
  }

  const toCanvas = (event: React.PointerEvent<HTMLElement>) => rootToOp(event.clientX, event.clientY)

  const pointOnCanvas = (event: { clientX: number; clientY: number }) => rootToOp(event.clientX, event.clientY)

  const isGeometry = (op: Op | null | undefined): op is Extract<Op, { kind: 'shape' }> =>
    !!op && op.kind === 'shape' && (op.shape === 'rect' || op.shape === 'ellipse')

  const showShapeBox = (index: number | null) => {
    const op = index == null ? undefined : opsRef.current[index]
    if (!isGeometry(op)) {
      setShapePick(null)
      setShapeBox(null)
      return
    }
    const k = Math.max(0.001, scaleRef.current)
    setShapePick(index)
    setShapeBox({
      x: Math.min(op.x1, op.x2) / k,
      y: Math.min(op.y1, op.y2) / k,
      w: Math.abs(op.x2 - op.x1) / k,
      h: Math.abs(op.y2 - op.y1) / k,
    })
    lastOpRef.current = op
  }

  /** 点选任意标注后，把它的颜色 / 线宽 / 圆角 / 填充 / 箭头端 / 字号同步回子栏 */
  const adoptOp = (op: Op) => {
    const k = Math.max(0.001, scaleRef.current)
    if ('color' in op && op.color) {
      setColor(op.color)
      colorRef.current = op.color
    }
    if ('width' in op) {
      const factor = 'marker' in op && op.marker ? 3 : 1
      const width = clamp(Math.round(op.width / (k * factor)), 1, 24)
      setLineWidth(width)
      widthRef.current = width
    }
    if (op.kind === 'shape') {
      if (op.shape === 'rect') {
        const radius = op.radius || 0
        setCorner(radius)
        cornerRef.current = radius
      }
      if (op.shape === 'rect' || op.shape === 'ellipse') {
        const on = Boolean(op.fill)
        setFilled(on)
        fillRef.current = on
      }
      if ((op.shape === 'arrow' || op.shape === 'line') && op.heads) {
        setArrowHeads(op.heads)
        arrowHeadsRef.current = op.heads
      }
    }
    if (op.kind === 'text') {
      setTextSize(clamp(Math.round(op.size / k), 12, 72))
      textSizeRef.current = clamp(Math.round(op.size / k), 12, 72)
      setTextBold(!!op.bold)
      textBoldRef.current = !!op.bold
      setTextItalic(!!op.italic)
      textItalicRef.current = !!op.italic
      const hasStroke = (op.strokeWidth ?? 0) > 0
      setTextStroke(hasStroke)
      textStrokeRef.current = hasStroke
      if (hasStroke) {
        const sw = clamp(Math.round((op.strokeWidth ?? 3) / k), 1, 10)
        setTextStrokeWidth(sw)
        textStrokeWidthRef.current = sw
        setTextStrokeColor(op.strokeColor || '#000000')
        textStrokeColorRef.current = op.strokeColor || '#000000'
      }
      const hasBg = !!op.bg
      setTextBg(hasBg)
      textBgRef.current = hasBg
      if (op.bg) {
        setTextBgAlpha(Math.round(op.bg.alpha * 100))
        textBgAlphaRef.current = Math.round(op.bg.alpha * 100)
        setTextBgRadius(clamp(Math.round(op.bg.radius / k), 0, 40))
        textBgRadiusRef.current = clamp(Math.round(op.bg.radius / k), 0, 40)
        setTextBgPadding(clamp(Math.round(op.bg.padding / k), 0, 40))
        textBgPaddingRef.current = clamp(Math.round(op.bg.padding / k), 0, 40)
        setTextBgColor(op.bg.color || '#000000')
        textBgColorRef.current = op.bg.color || '#000000'
      }
    }
    if (op.kind === 'step') setStepSize(clamp(Math.round(op.radius / k), 12, 72))
  }

  const geometryAt = (x: number, y: number) => {
    const k = scaleRef.current
    for (let i = opsRef.current.length - 1; i >= 0; i -= 1) {
      const op = opsRef.current[i]
      if (isGeometry(op) && hitOp(op, x, y, k)) return i
    }
    return -1
  }

  /** 顶层命中的标注（任意类型；水印 / 橡皮不参与点选） */
  const opAt = (x: number, y: number) => {
    const k = scaleRef.current
    for (let i = opsRef.current.length - 1; i >= 0; i -= 1) {
      const op = opsRef.current[i]
      if (op.kind === 'erase' || op.kind === 'watermark') continue
      if (hitOp(op, x, y, k)) return i
    }
    return -1
  }

  /** 标注外接框（DIP，相对选区左上角），给选中虚框用 */
  const opBounds = (op: Op): Rect | null => {
    const k = Math.max(0.001, scaleRef.current)
    const box = (x1: number, y1: number, x2: number, y2: number): Rect => ({
      x: Math.min(x1, x2) / k,
      y: Math.min(y1, y2) / k,
      w: Math.abs(x2 - x1) / k,
      h: Math.abs(y2 - y1) / k,
    })
    if (op.kind === 'shape') {
      const pad = op.shape === 'arrow' ? Math.max(8, op.width * 2) : op.width
      if ((op.shape === 'arrow' || op.shape === 'line') && Math.abs(op.bend || 0) > 0.01) {
        const pts = curvePoints(op)
        const xs = pts.map((p) => p[0])
        const ys = pts.map((p) => p[1])
        return box(
          Math.min(...xs) - pad,
          Math.min(...ys) - pad,
          Math.max(...xs) + pad,
          Math.max(...ys) + pad
        )
      }
      return box(
        Math.min(op.x1, op.x2) - pad,
        Math.min(op.y1, op.y2) - pad,
        Math.max(op.x1, op.x2) + pad,
        Math.max(op.y1, op.y2) + pad
      )
    }
    if (op.kind === 'pen' || op.kind === 'poly') {
      if (!op.points.length) return null
      const xs = op.points.map((p) => p[0])
      const ys = op.points.map((p) => p[1])
      const pad = 'width' in op ? op.width : 4
      return box(Math.min(...xs) - pad, Math.min(...ys) - pad, Math.max(...xs) + pad, Math.max(...ys) + pad)
    }
    if (op.kind === 'text') {
      const { width: w, height: h } = measureOpText(op)
      const pad = op.size * 0.2 + (op.strokeWidth ?? 0) * 0.5
      return box(op.x - pad, op.y - pad, op.x + w + pad, op.y + h + pad)
    }
    if (op.kind === 'step') return box(op.x - op.radius, op.y - op.radius, op.x + op.radius, op.y + op.radius)
    if (op.kind === 'sticker') return box(op.x - op.size / 2, op.y - op.size / 2, op.x + op.size / 2, op.y + op.size / 2)
    if (op.kind === 'ruler') return box(op.x1, op.y1, op.x2, op.y2)
    if (op.kind === 'pixel' || op.kind === 'spotlight' || op.kind === 'magnifier') {
      return box(op.x, op.y, op.x + op.w, op.y + op.h)
    }
    return null
  }

  /** 选中某条标注（index 为 null 取消选中）：同步子栏状态、显示选中框 */
  const selectOp = (index: number | null) => {
    pickRef.current = index
    setPick(index)
    if (index == null) {
      setPickBox(null)
      return
    }
    const op = opsRef.current[index]
    if (!op) {
      pickRef.current = null
      setPick(null)
      setPickBox(null)
      return
    }
    lastOpRef.current = op
    adoptOp(op)
    if (isGeometry(op)) {
      showShapeBox(index)
      setPickBox(null)
    } else {
      setShapeBox(null)
      setShapePick(null)
      setPickBox(opBounds(op))
    }
  }

  const patchOpColor = (next: string) => {
    const op = lastOpRef.current
    const at = op ? opsRef.current.indexOf(op) : -1
    if (!op || at < 0 || !('color' in op)) return
    const updated: Op =
      op.kind === 'shape' && (op.shape === 'rect' || op.shape === 'ellipse')
        ? { ...op, color: next, fill: op.fill ? next : null }
        : { ...op, color: next }
    opsRef.current = opsRef.current.map((item, index) => (index === at ? updated : item))
    lastOpRef.current = updated
    redraw()
    setHistoryTick((value) => value + 1)
  }

  /** 箭头 / 直线选中后：两个方形端点手柄（拖一端改方向长度）+ 中间圆形手柄（拖它弯成曲线，PixPin 同款） */
  const beginEndDrag = (
    event: React.PointerEvent<HTMLButtonElement>,
    index: number,
    which: 'start' | 'end' | 'bend'
  ) => {
    const op = opsRef.current[index]
    if (!op || op.kind !== 'shape' || (op.shape !== 'arrow' && op.shape !== 'line')) return
    event.stopPropagation()
    event.preventDefault()
    const point = pointOnCanvas(event)
    endDragRef.current = { index, which, start: point, op, saved: false }
    event.currentTarget.setPointerCapture(event.pointerId)
  }

  const moveEndDrag = (event: React.PointerEvent<HTMLButtonElement>) => {
    const drag = endDragRef.current
    if (!drag) return
    const point = pointOnCanvas(event)
    const dx = point.x - drag.start.x
    const dy = point.y - drag.start.y
    if (Math.abs(dx) < 0.01 && Math.abs(dy) < 0.01) return
    if (!drag.saved) {
      undoRef.current = [...undoRef.current, opsRef.current.slice()]
      redoRef.current = []
      drag.saved = true
    }
    const orig = drag.op
    if (orig.kind !== 'shape') return
    let updated: Op
    if (drag.which === 'bend') {
      // 把指针投影到弦的垂线上，得到曲线中点的弯曲量（正负表示两侧）
      const vx = orig.x2 - orig.x1
      const vy = orig.y2 - orig.y1
      const len = Math.hypot(vx, vy) || 1
      const nx = -vy / len
      const ny = vx / len
      const mx = (orig.x1 + orig.x2) / 2
      const my = (orig.y1 + orig.y2) / 2
      const bend = (point.x - mx) * nx + (point.y - my) * ny
      updated = { ...orig, bend }
    } else if (drag.which === 'start') {
      updated = { ...orig, x1: orig.x1 + dx, y1: orig.y1 + dy }
    } else {
      updated = { ...orig, x2: orig.x2 + dx, y2: orig.y2 + dy }
    }
    opsRef.current = opsRef.current.map((item, i) => (i === drag.index ? updated : item))
    lastOpRef.current = updated
    setPickBox(opBounds(updated))
    redraw()
  }

  const endEndDrag = (event: React.PointerEvent<HTMLButtonElement>) => {
    if (!endDragRef.current) return
    event.stopPropagation()
    if (endDragRef.current.saved) setHistoryTick((value) => value + 1)
    endDragRef.current = null
  }

  /** 拖动矩形角上的小圆点：往内拖把圆角调大，往外拖调小（0–80，跟子栏数值框同步） */
  const beginCornerDrag = (event: React.PointerEvent<HTMLButtonElement>, index: number) => {
    const op = opsRef.current[index]
    if (!isGeometry(op) || op.shape !== 'rect') return
    event.stopPropagation()
    event.preventDefault()
    cornerDragRef.current = {
      index,
      startRadius: op.radius || 0,
      start: pointOnCanvas(event),
      saved: false,
    }
    event.currentTarget.setPointerCapture(event.pointerId)
  }

  const moveCornerDrag = (event: React.PointerEvent<HTMLButtonElement>) => {
    const drag = cornerDragRef.current
    if (!drag) return
    const op = opsRef.current[drag.index]
    if (!op || op.kind !== 'shape' || op.shape !== 'rect') return
    const point = pointOnCanvas(event)
    const delta = ((point.x - drag.start.x) + (point.y - drag.start.y)) / 2
    const next = Math.round(clamp(drag.startRadius + delta, 0, 80))
    if (next === (op.radius || 0)) return
    if (!drag.saved) {
      undoRef.current = [...undoRef.current, opsRef.current.slice()]
      redoRef.current = []
      drag.saved = true
    }
    const updated: Op = { ...op, radius: next }
    opsRef.current = opsRef.current.map((item, i) => (i === drag.index ? updated : item))
    lastOpRef.current = updated
    setCorner(next)
    cornerRef.current = next
    redraw()
  }

  const endCornerDrag = (event: React.PointerEvent<HTMLButtonElement>) => {
    if (!cornerDragRef.current) return
    event.stopPropagation()
    if (cornerDragRef.current.saved) setHistoryTick((value) => value + 1)
    cornerDragRef.current = null
  }

  /** 通用标注选中框四角手柄：拖角等比缩放（文字=改字号，画笔=整体缩放，贴纸/序号同步放大） */
  const beginPickScale = (
    event: React.PointerEvent<HTMLButtonElement>,
    index: number,
    corner: 'nw' | 'ne' | 'sw' | 'se'
  ) => {
    const op = opsRef.current[index]
    const box = op ? opBounds(op) : null
    if (!op || !box || op.kind === 'watermark' || op.kind === 'erase') return
    event.stopPropagation()
    event.preventDefault()
    const k = Math.max(0.001, scaleRef.current)
    const left = box.x * k
    const top = box.y * k
    const right = (box.x + box.w) * k
    const bottom = (box.y + box.h) * k
    const anchor = {
      x: corner.includes('w') ? right : left,
      y: corner.includes('n') ? bottom : top,
    }
    const opposite = {
      x: corner.includes('w') ? left : right,
      y: corner.includes('n') ? top : bottom,
    }
    pickScaleRef.current = { index, anchor, opposite, orig: op, saved: false }
    event.currentTarget.setPointerCapture(event.pointerId)
  }

  const movePickScale = (event: React.PointerEvent<HTMLButtonElement>) => {
    const drag = pickScaleRef.current
    if (!drag) return
    const point = pointOnCanvas(event)
    const vx = drag.opposite.x - drag.anchor.x
    const vy = drag.opposite.y - drag.anchor.y
    if (Math.abs(vx) < 0.5 || Math.abs(vy) < 0.5) return
    const sx = (point.x - drag.anchor.x) / vx
    const sy = (point.y - drag.anchor.y) / vy
    const s = clamp(Math.max(sx, sy), 0.08, 16)
    if (!drag.saved) {
      if (Math.abs(s - 1) < 0.01) return
      undoRef.current = [...undoRef.current, opsRef.current.slice()]
      redoRef.current = []
      drag.saved = true
    }
    const k = Math.max(0.001, scaleRef.current)
    const area = rectRef.current
    const rectW = (area?.w ?? 1000) * k
    const rectH = (area?.h ?? 1000) * k
    const updated = scaleOpAbout(drag.orig, drag.anchor.x, drag.anchor.y, s, { rectW, rectH })
    opsRef.current = opsRef.current.map((item, i) => (i === drag.index ? updated : item))
    lastOpRef.current = updated
    setPickBox(opBounds(updated))
    redraw()
  }

  const endPickScale = (event: React.PointerEvent<HTMLButtonElement>) => {
    if (!pickScaleRef.current) return
    event.stopPropagation()
    if (pickScaleRef.current.saved) setHistoryTick((value) => value + 1)
    pickScaleRef.current = null
  }

  const deletePicked = (index: number) => {
    const op = opsRef.current[index]
    if (!op) return
    undoRef.current = [...undoRef.current, opsRef.current.slice()]
    redoRef.current = []
    opsRef.current = opsRef.current.filter((_, i) => i !== index)
    pickRef.current = null
    setPick(null)
    setPickBox(null)
    lastOpRef.current = null
    redraw()
    setHistoryTick((value) => value + 1)
    setHint('已删除选中标注')
  }

  const applyShapeEdit = (point: { x: number; y: number }) => {
    const edit = shapeEditRef.current
    if (!edit) return
    const op = opsRef.current[edit.index]
    if (!isGeometry(op)) return
    if (!edit.saved) {
      undoRef.current = [...undoRef.current, opsRef.current.slice()]
      redoRef.current = []
      edit.saved = true
    }
    const k = scaleRef.current
    const min = 8 * k
    let left = edit.left
    let top = edit.top
    let right = edit.right
    let bottom = edit.bottom
    if (edit.mode === 'move') {
      const dx = point.x - edit.px
      const dy = point.y - edit.py
      left += dx
      right += dx
      top += dy
      bottom += dy
    } else {
      if (edit.dir.includes('w')) left = Math.min(point.x, edit.right - min)
      if (edit.dir.includes('e')) right = Math.max(point.x, edit.left + min)
      if (edit.dir.includes('n')) top = Math.min(point.y, edit.bottom - min)
      if (edit.dir.includes('s')) bottom = Math.max(point.y, edit.top + min)
    }
    const updated: Op = { ...op, x1: left, y1: top, x2: right, y2: bottom }
    opsRef.current = opsRef.current.map((item, index) => (index === edit.index ? updated : item))
    lastOpRef.current = updated
    const scale = Math.max(0.001, k)
    setShapeBox({ x: left / scale, y: top / scale, w: (right - left) / scale, h: (bottom - top) / scale })
    redraw()
  }

  const beginShapeEdit = (index: number, point: { x: number; y: number }, dir: string | null) => {
    const op = opsRef.current[index]
    if (!isGeometry(op)) return
    shapeEditRef.current = {
      index,
      mode: dir ? 'resize' : 'move',
      dir: dir || '',
      left: Math.min(op.x1, op.x2),
      top: Math.min(op.y1, op.y2),
      right: Math.max(op.x1, op.x2),
      bottom: Math.max(op.y1, op.y2),
      px: point.x,
      py: point.y,
      saved: false,
    }
  }

  const commit = (op: Op) => {
    undoRef.current = [...undoRef.current, opsRef.current]
    opsRef.current = [...opsRef.current, op]
    lastOpRef.current = op
    redoRef.current = []
    draftRef.current = null
    redraw()
    setHistoryTick((value) => value + 1)
    pickRef.current = null
    setPick(null)
    setPickBox(null)
    if (op.kind === 'shape' && (op.shape === 'rect' || op.shape === 'ellipse')) showShapeBox(opsRef.current.length - 1)
  }

  // 调整"当前这条"标注的粗细：优先鼠标下的那条，其次刚画完的那条
  const adjustWidth = (delta: number, point?: { x: number; y: number } | null) => {
    const k = scaleRef.current
    let index = -1
    if (point) {
      for (let i = opsRef.current.length - 1; i >= 0; i -= 1) {
        const item = opsRef.current[i]
        if ('width' in item && hitOp(item, point.x, point.y, k)) {
          index = i
          break
        }
      }
    }
    if (index < 0 && lastOpRef.current) {
      const at = opsRef.current.indexOf(lastOpRef.current)
      if (at >= 0 && 'width' in opsRef.current[at]) index = at
    }
    if (index < 0) return false
    const op = opsRef.current[index]
    if (!('width' in op)) return false
    // 标注宽度存的是物理像素，滚轮一步等于 1 个 CSS 像素
    const factor = 'marker' in op && op.marker ? 3 : 1
    const step = delta * k * factor
    const next = clamp(op.width + step, k * factor, 24 * k * factor)
    if (Math.abs(next - op.width) < 0.01) return true
    const updated = { ...op, width: next } as Op
    opsRef.current = opsRef.current.map((item, i) => (i === index ? updated : item))
    lastOpRef.current = updated
    setLineWidth(clamp(Math.round(next / (k * factor)), 1, 24))
    redraw()
    setHistoryTick((value) => value + 1)
    setHint(`线宽 ${Math.round(next / (k * factor))}px`)
    return true
  }

  const applyStepSize = (value: number, point?: { x: number; y: number } | null) => {
    const css = clamp(Math.round(value), 12, 72)
    setStepSize(css)
    stepSizeRef.current = css
    const k = scaleRef.current
    let index = -1
    if (point) {
      for (let i = opsRef.current.length - 1; i >= 0; i -= 1) {
        const item = opsRef.current[i]
        if (item.kind === 'step' && hitOp(item, point.x, point.y, k)) {
          index = i
          break
        }
      }
    }
    if (index < 0 && lastOpRef.current?.kind === 'step') {
      index = opsRef.current.indexOf(lastOpRef.current)
    }
    if (index < 0) {
      setHint(`序号 ${css}px，下一次点上的圆用这个大小`)
      return
    }
    const op = opsRef.current[index]
    if (op.kind !== 'step') return
    const updated: Op = { ...op, radius: css * k }
    opsRef.current = opsRef.current.map((item, i) => (i === index ? updated : item))
    lastOpRef.current = updated
    redraw()
    setHistoryTick((tick) => tick + 1)
    setHint(`序号 ${css}px`)
  }

  // 滑杆直接落到刚画的那条标注上，不用再重画一遍
  const applyWidthValue = (value: number) => {
    const next = clamp(value, 1, 24)
    setLineWidth(next)
    const op = lastOpRef.current
    const index = op ? opsRef.current.indexOf(op) : -1
    if (!op || index < 0 || !('width' in op)) return
    const k = scaleRef.current
    const factor = 'marker' in op && op.marker ? 3 : 1
    const device = next * k * factor
    if (Math.abs(device - op.width) < 0.01) return
    const updated = { ...op, width: device } as Op
    opsRef.current = opsRef.current.map((item, i) => (i === index ? updated : item))
    lastOpRef.current = updated
    redraw()
    setHistoryTick((tick) => tick + 1)
  }

  const applyHighlightAlpha = (value: number) => {
    const next = clamp(Math.round(value), 10, 100)
    setHighlightAlpha(next)
    highlightAlphaRef.current = next
    const op = lastOpRef.current
    const index = op ? opsRef.current.indexOf(op) : -1
    if (!op || index < 0 || op.kind !== 'shape' || op.shape !== 'highlight') {
      setHint(`高亮 ${next}%`)
      return
    }
    const updated: Op = { ...op, alpha: next / 100 }
    opsRef.current = opsRef.current.map((item, i) => (i === index ? updated : item))
    lastOpRef.current = updated
    redraw()
    setHistoryTick((tick) => tick + 1)
    setHint(`高亮 ${next}%`)
  }

  // 填充开关：同时作用在刚画的那条矩形 / 椭圆上，和 PixPin 一致
  const toggleFill = () => {
    const next = !filled
    setFilled(next)
    fillRef.current = next
    const op = lastOpRef.current
    const at = op ? opsRef.current.indexOf(op) : -1
    if (op && at >= 0 && op.kind === 'shape' && (op.shape === 'rect' || op.shape === 'ellipse')) {
      const updated: Op = { ...op, fill: next ? op.color : null }
      opsRef.current = opsRef.current.map((item, i) => (i === at ? updated : item))
      lastOpRef.current = updated
      redraw()
      setHistoryTick((tick) => tick + 1)
    }
    setHint(next ? '形状填充已开启' : '形状填充已关闭')
  }

  const rubErase = (x: number, y: number) => {
    const stroke = eraseRef.current
    if (!stroke) return
    const k = scaleRef.current
    const r = Math.max(14, widthRef.current) * k
    if (!stroke.saved) {
      undoRef.current = [...undoRef.current, opsRef.current.slice()]
      redoRef.current = []
      stroke.saved = true
    }
    const dist = Math.hypot(x - stroke.x, y - stroke.y)
    const step = Math.max(1, r * 0.35)
    const count = Math.max(1, Math.ceil(dist / step))
    const stamps: Op[] = []
    for (let i = 1; i <= count; i += 1) {
      const t = i / count
      stamps.push({
        kind: 'erase',
        x: stroke.x + (x - stroke.x) * t,
        y: stroke.y + (y - stroke.y) * t,
        r,
      })
    }
    opsRef.current = [...opsRef.current, ...stamps]
    eraseRef.current = { x, y, saved: true }
    redraw()
  }

  const onCanvasDown = (event: React.PointerEvent<HTMLElement>) => {
    if (event.button !== 0) return
    if (openMenu) {
      setOpenMenu(null)
      event.stopPropagation()
      return
    }
    const point = toCanvas(event)
    const k = scaleRef.current
    const active = toolRef.current
    if (active === 'eraser') {
      event.preventDefault()
      event.currentTarget.setPointerCapture(event.pointerId)
      eraseRef.current = { x: point.x, y: point.y, saved: false }
      rubErase(point.x, point.y)
      setHint('只擦碰到的这一块')
      return
    }
    textClickEditRef.current = null
    // 其它工具下点到已有标注：先选中/拖动它，而不是叠着画新的（文字/序号/贴纸也适用）
    // 文字工具点已有文字例外：交给下面的文字分支（单击=编辑，拖动=移动）
    if (active && active !== 'rect' && active !== 'ellipse') {
      const hit = opAt(point.x, point.y)
      if (hit >= 0 && !(active === 'text' && opsRef.current[hit]?.kind === 'text')) {
        selectOp(hit)
        opDragRef.current = { index: hit, start: point, op: opsRef.current[hit], moved: false }
        event.currentTarget.setPointerCapture(event.pointerId)
        setHint('拖动可移动，Delete 删除')
        return
      }
    }
    if (active === 'text') {
      event.preventDefault()
      // 文字工具点已有文字：先按拖动处理，松手没移动就进入二次编辑
      const hitText = opAt(point.x, point.y)
      if (hitText >= 0 && opsRef.current[hitText]?.kind === 'text') {
        selectOp(hitText)
        opDragRef.current = { index: hitText, start: point, op: opsRef.current[hitText], moved: false }
        textClickEditRef.current = hitText
        event.currentTarget.setPointerCapture(event.pointerId)
        return
      }
      const previous = textDraftRef.current
      if (previous?.value.trim()) commitText(previous)
      else {
        textDraftRef.current = null
        textEditRef.current = null
        draftRef.current = null
        setTextDraft(null)
      }
      const next = { x: point.x, y: point.y, value: '' }
      textDraftRef.current = next
      textOpenedAt.current = performance.now()
      draftRef.current = buildDraftTextOp(next)
      setTextDraft(next)
      setTextPop(null)
      redraw()
      setHint('Enter 换行，Esc 完成')
      return
    }
    if (active === 'step') {
      event.preventDefault()
      stepRef.current += 1
      commit({
        kind: 'step',
        x: point.x,
        y: point.y,
        index: stepRef.current,
        color: colorRef.current,
        radius: Math.max(12, stepSizeRef.current) * k,
      })
      setHint(`已添加序号 ${stepRef.current}`)
      return
    }
    if (active === 'sticker') {
      commit({ kind: 'sticker', x: point.x, y: point.y, emoji, size: Math.max(28, 44 * k) })
      return
    }
    if (active === 'rect' || active === 'ellipse') {
      const selected = shapePickRef.current
      const selectedOp = selected == null ? undefined : opsRef.current[selected]
      if (isGeometry(selectedOp)) {
        const box = {
          x: Math.min(selectedOp.x1, selectedOp.x2),
          y: Math.min(selectedOp.y1, selectedOp.y2),
          w: Math.abs(selectedOp.x2 - selectedOp.x1),
          h: Math.abs(selectedOp.y2 - selectedOp.y1),
        }
        const dir = edgeDir(box, point, Math.max(8, 10 * k))
        if (dir && selected != null) {
          event.currentTarget.setPointerCapture(event.pointerId)
          beginShapeEdit(selected, point, dir)
          return
        }
      }
      const hit = geometryAt(point.x, point.y)
      if (hit >= 0) {
        const found = opsRef.current[hit]
        if (isGeometry(found)) adoptOp(found)
        showShapeBox(hit)
        pickRef.current = null
        setPick(null)
        setPickBox(null)
        event.currentTarget.setPointerCapture(event.pointerId)
        beginShapeEdit(hit, point, null)
        return
      }
      // 没点到矩形/椭圆，但点到其它标注（箭头/直线/画笔/文字…）：选中后可以拖
      const anyHit = opAt(point.x, point.y)
      if (anyHit >= 0) {
        selectOp(anyHit)
        opDragRef.current = { index: anyHit, start: point, op: opsRef.current[anyHit], moved: false }
        event.currentTarget.setPointerCapture(event.pointerId)
        setHint('拖动可移动，Delete 删除')
        return
      }
      showShapeBox(null)
      selectOp(null)
    }
    // 点空白开始画新的：取消之前的选中
    selectOp(null)
    event.currentTarget.setPointerCapture(event.pointerId)
    drawRef.current = { x: point.x, y: point.y, points: [[point.x, point.y]] }
  }

  const onCanvasMove = (event: React.PointerEvent<HTMLElement>) => {
    if (eraseRef.current) {
      const point = toCanvas(event)
      rubErase(point.x, point.y)
      return
    }
    if (opDragRef.current) {
      const drag = opDragRef.current
      const point = toCanvas(event)
      const dx = point.x - drag.start.x
      const dy = point.y - drag.start.y
      if (!drag.moved && Math.hypot(dx, dy) < 3) return
      if (!drag.moved) {
        undoRef.current = [...undoRef.current, opsRef.current.slice()]
        redoRef.current = []
        drag.moved = true
        textClickEditRef.current = null
      }
      const moved = shiftOps([drag.op], dx, dy)[0]
      opsRef.current = opsRef.current.map((item, index) => (index === drag.index ? moved : item))
      lastOpRef.current = moved
      if (isGeometry(moved)) {
        const k = Math.max(0.001, scaleRef.current)
        setShapeBox({
          x: Math.min(moved.x1, moved.x2) / k,
          y: Math.min(moved.y1, moved.y2) / k,
          w: Math.abs(moved.x2 - moved.x1) / k,
          h: Math.abs(moved.y2 - moved.y1) / k,
        })
      } else {
        setPickBox(opBounds(moved))
      }
      redraw()
      return
    }
    if (shapeEditRef.current) {
      applyShapeEdit(toCanvas(event))
      return
    }
    const state = drawRef.current
    if (!state) return
    const point = toCanvas(event)
    const k = scaleRef.current
    const active = toolRef.current
    const width = Math.max(1, widthRef.current * k)
    if (active === 'pen' || active === 'marker' || active === 'poly') {
      state.points.push([point.x, point.y])
      if (active === 'poly') {
        draftRef.current = {
          kind: 'poly',
          points: state.points,
          color: colorRef.current,
          width,
        }
      } else {
        draftRef.current = {
          kind: 'pen',
          points: state.points,
          color: colorRef.current,
          width: width * (active === 'marker' ? 3 : 1),
          marker: active === 'marker',
        }
      }
    } else if (active === 'mosaic' || active === 'blur') {
      draftRef.current = {
        kind: 'pixel',
        mode: active,
        x: Math.min(state.x, point.x),
        y: Math.min(state.y, point.y),
        w: Math.abs(point.x - state.x),
        h: Math.abs(point.y - state.y),
        strength: pixelStrengthRef.current,
      }
    } else if (active === 'spotlight') {
      draftRef.current = {
        kind: 'spotlight',
        x: Math.min(state.x, point.x),
        y: Math.min(state.y, point.y),
        w: Math.abs(point.x - state.x),
        h: Math.abs(point.y - state.y),
      }
    } else if (active === 'magnifier') {
      draftRef.current = {
        kind: 'magnifier',
        x: Math.min(state.x, point.x),
        y: Math.min(state.y, point.y),
        w: Math.abs(point.x - state.x),
        h: Math.abs(point.y - state.y),
        zoom: zoomRef.current,
        shape: 'circle',
      }
    } else if (active === 'ruler') {
      draftRef.current = {
        kind: 'ruler',
        x1: state.x,
        y1: state.y,
        x2: point.x,
        y2: point.y,
        color: colorRef.current,
        scale: k,
      }
    } else {
      draftRef.current = {
        kind: 'shape',
        shape: active === 'highlight' ? 'highlight' : (active as 'rect' | 'ellipse' | 'arrow' | 'line'),
        x1: state.x,
        y1: state.y,
        x2: point.x,
        y2: point.y,
        color: colorRef.current,
        width: active === 'highlight' ? Math.max(1, highlightStrokeWidthRef.current * k) : width,
        alpha: active === 'highlight' ? highlightAlphaRef.current / 100 : undefined,
        stroke: active === 'highlight' ? highlightStrokeRef.current : undefined,
        form: active === 'highlight' ? highlightFormRef.current : undefined,
        dash: dashFor(lineStyleRef.current, width),
        radius: active === 'rect' ? cornerRef.current : 0,
        fill:
          (active === 'rect' || active === 'ellipse') && fillRef.current
            ? colorRef.current
            : null,
        heads: active === 'arrow' || active === 'line' ? arrowHeadsRef.current : undefined,
      }
    }
    redraw()
  }

  const onCanvasUp = () => {
    if (opDragRef.current) {
      const drag = opDragRef.current
      const pendingEdit = textClickEditRef.current
      opDragRef.current = null
      textClickEditRef.current = null
      if (drag.moved) setHistoryTick((value) => value + 1)
      else if (pendingEdit != null) startTextEdit(pendingEdit)
      return
    }
    if (eraseRef.current) {
      eraseRef.current = null
      setHistoryTick((value) => value + 1)
      return
    }
    if (shapeEditRef.current) {
      shapeEditRef.current = null
      drawRef.current = null
      return
    }
    const draft = draftRef.current
    drawRef.current = null
    if (!draft) return
    draftRef.current = null
    if (draft.kind === 'shape') {
      const distance = Math.hypot(draft.x2 - draft.x1, draft.y2 - draft.y1)
      if (distance < 4 && draft.shape !== 'highlight') return
      if (draft.shape === 'highlight' && distance < 4) return
      commit(draft)
    } else if (draft.kind === 'poly') {
      if (draft.points.length < 2) return
      commit(draft)
    } else if (draft.kind === 'pixel' || draft.kind === 'spotlight') {
      if (draft.w < 4 || draft.h < 4) return
      commit(draft)
    } else if (draft.kind === 'magnifier') {
      if (draft.w < 24 || draft.h < 24) return
      commit(draft)
    } else if (draft.kind === 'ruler') {
      if (Math.hypot(draft.x2 - draft.x1, draft.y2 - draft.y1) < 6) return
      commit(draft)
    } else {
      commit(draft)
    }
  }

  const outputDataUrl = () => {
    const base = baseRef.current
    if (!base) {
      const canvas = canvasRef.current
      return canvas && canvas.width > 0 ? canvas.toDataURL('image/png') : ''
    }
    const inner = document.createElement('canvas')
    inner.width = base.width
    inner.height = base.height
    const ictx = inner.getContext('2d')
    if (!ictx) return ''
    const { radius, blur, border, pad, decor } = shotMetrics()
    ictx.save()
    if (radius > 0.5) {
      ictx.beginPath()
      ictx.roundRect(0, 0, inner.width, inner.height, radius)
      ictx.clip()
    }
    paintBase(ictx, base)
    // 导出（复制/保存/贴图/OCR）也要带上截图那一刻的鼠标（除非用户选了隐藏）
    const shotCursor = capturedCursorRef.current
    const shotArea = rectRef.current
    if (shotCursor && !hideCursorRef.current && shotArea && !historyBrowseRef.current) {
      const cursorScale = inner.width / Math.max(1, shotArea.w)
      ictx.drawImage(
        shotCursor.image,
        (shotCursor.x - shotArea.x) * cursorScale,
        (shotCursor.y - shotArea.y) * cursorScale,
        shotCursor.width * cursorScale,
        shotCursor.height * cursorScale
      )
    }
    renderOps(ictx, opsRef.current, null, base, scaleRef.current)
    ictx.restore()
    if (pad <= 0 && radius <= 0.5) return inner.toDataURL('image/png')
    const canvas = document.createElement('canvas')
    canvas.width = inner.width + pad * 2
    canvas.height = inner.height + pad * 2
    const ctx = canvas.getContext('2d')
    if (!ctx) return inner.toDataURL('image/png')
    const x = pad
    const y = pad
    const w = inner.width
    const h = inner.height
    if (decor.shadow && blur > 0) {
      ctx.save()
      ctx.shadowColor = decor.shadowColor
      ctx.shadowBlur = Math.max(1, blur)
      ctx.fillStyle = decor.shadowColor
      ctx.beginPath()
      ctx.roundRect(x, y, w, h, radius)
      ctx.fill()
      ctx.restore()
    }
    ctx.save()
    ctx.beginPath()
    ctx.roundRect(x, y, w, h, radius)
    ctx.clip()
    ctx.drawImage(inner, x, y)
    ctx.restore()
    if (decor.border && border > 0) {
      ctx.save()
      ctx.strokeStyle = decor.borderColor
      ctx.lineWidth = border
      const inset = border / 2
      ctx.beginPath()
      ctx.roundRect(x + inset, y + inset, Math.max(1, w - border), Math.max(1, h - border), Math.max(0, radius - inset))
      ctx.stroke()
      ctx.restore()
    }
    return canvas.toDataURL('image/png')
  }

  /** 导出的安全版本：canvas 被污染等异常时给出日志和提示，而不是打断调用方 */
  const safeOutputDataUrl = () => {
    try {
      return outputDataUrl()
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      console.error('[capture] outputDataUrl 失败', error)
      void window.m?.app.log?.(`outputDataUrl 失败 — ${message}`)
      return ''
    }
  }

  /** 截图完成（复制/贴图/保存）后记入历史：除结果图外把整屏帧/选区/标注一起交给后端保存 */
  const recordCaptureHistory = async (dataUrl: string) => {
    const current = sessionRef.current
    const area = rectRef.current
    if (
      !cap?.historyAdd ||
      !current ||
      !area ||
      historyBrowseRef.current ||
      historyRecordedRef.current
    ) {
      return
    }
    historyRecordedRef.current = true
    try {
      await cap.historyAdd({
        dataUrl,
        rect: { x: area.x, y: area.y, w: area.w, h: area.h },
        ops: opsRef.current,
        radius: radiusRef.current,
        gray: grayRef.current,
        skipSnapshot: longResultRef.current,
      })
    } catch {
      historyRecordedRef.current = false
    }
  }

  const updateDecor = (patch: Partial<CaptureDecor>) => {
    const next: CaptureDecor = {
      shadow: patch.shadow ?? shotShadow,
      shadowColor: patch.shadowColor ?? shotShadowColor,
      border: patch.border ?? shotBorder,
      borderColor: patch.borderColor ?? shotBorderColor,
      strength: patch.strength ?? shotStrength,
      remember: patch.remember ?? shotRemember,
    }
    decorRef.current = next
    setShotShadow(next.shadow)
    setShotShadowColor(next.shadowColor)
    setShotBorder(next.border)
    setShotBorderColor(next.borderColor)
    setShotStrength(next.strength)
    setShotRemember(next.remember)
    if (next.remember || patch.remember === false) void window.m?.settings.set({ captureDecor: next })
  }

  const enqueueCap = (fn: () => Promise<unknown>) => {
    const run = capChain.current.then(fn, fn)
    capChain.current = run.then(
      () => {},
      () => {}
    )
    return run
  }

  const beginPeek = () => {
    if (peekingRef.current || refreshLock.current || !cap) return
    peekingRef.current = true
    window.setTimeout(() => {
      if (!peekingRef.current || !cap) return
      void enqueueCap(() => cap.peek())
    }, 180)
  }

  const finishRefresh = async () => {
    if (!peekingRef.current || refreshLock.current || !cap) return
    peekingRef.current = false
    refreshLock.current = true
    try {
      await enqueueCap(async () => {
        const next = await cap.refresh()
        if (!next) {
          setHint('没有刷新到画面')
          return
        }
        await loadDisplayImages(next.displays, imagesRef.current)
        setSession(next)
        const area = rectRef.current
        if (area) buildBase(area)
        requestAnimationFrame(() => {
          paintScreenRef.current()
          redraw()
        })
        setHint(area ? '已按当前选区重新冻住' : '已刷新画面')
      })
    } catch {
      setHint('刷新失败，请重新打开应用后再试')
    } finally {
      refreshLock.current = false
    }
  }

  beginPeekRef.current = beginPeek
  finishRefreshRef.current = finishRefresh
  enqueueCapRef.current = enqueueCap

  const undo = () => {
    if (!undoRef.current.length) return
    redoRef.current = [...redoRef.current, opsRef.current]
    opsRef.current = undoRef.current[undoRef.current.length - 1]
    undoRef.current = undoRef.current.slice(0, -1)
    lastOpRef.current = opsRef.current[opsRef.current.length - 1] ?? null
    showShapeBox(null)
    pickRef.current = null
    setPick(null)
    setPickBox(null)
    redraw()
    setHistoryTick((value) => value + 1)
  }

  const redo = () => {
    if (!redoRef.current.length) return
    undoRef.current = [...undoRef.current, opsRef.current]
    opsRef.current = redoRef.current[redoRef.current.length - 1]
    redoRef.current = redoRef.current.slice(0, -1)
    lastOpRef.current = opsRef.current[opsRef.current.length - 1] ?? null
    showShapeBox(null)
    pickRef.current = null
    setPick(null)
    setPickBox(null)
    redraw()
    setHistoryTick((value) => value + 1)
  }

  /** 快速保存：不弹面板，直接按「上次保存目录 / 默认目录」写 PNG 并关闭 */
  const quickSave = async () => {
    if (busy) return
    const dataUrl = safeOutputDataUrl()
    if (!dataUrl || !cap) {
      setHint('没有截到画面，请重新框选')
      return
    }
    setBusy('正在保存…')
    try {
      let dir = lastSaveDirRef.current
      if (!dir) {
        try {
          dir = (await cap.defaultSaveDir?.()) || ''
        } catch {
          /* 取默认目录失败时退回保存面板 */
        }
      }
      dir = dir.replace(/[\\/]+$/, '')
      if (!dir) {
        setBusy('')
        await doSaveAs()
        return
      }
      const now = new Date()
      const pad = (value: number) => String(value).padStart(2, '0')
      const stamp = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}_${pad(now.getHours())}-${pad(now.getMinutes())}-${pad(now.getSeconds())}`
      const path = await cap.saveTo(dataUrl, `${dir}\\M_${stamp}.png`, undefined)
      setBusy('')
      if (path) {
        tone(660)
        setHint(`已保存：${path}`)
        await recordCaptureHistory(dataUrl)
        await cap.close()
      }
    } catch (error) {
      setBusy('')
      setHint(error instanceof Error ? error.message : '保存失败')
    }
  }

  const doSaveAs = async () => {
    const log = (msg: string) => {
      console.log('[capture] save', msg)
      void window.m?.app.log?.(`save ${msg}`)
    }
    log(`doSaveAs busy=${busy}`)
    if (busy) return
    const dataUrl = safeOutputDataUrl()
    log(`dataUrl=${dataUrl ? `${dataUrl.length}B` : 'empty'} cap=${Boolean(cap)}`)
    if (!dataUrl || !cap) {
      setHint('没有截到画面，请重新框选')
      return
    }
    // 打开 M 自己的保存面板：预览 + 文件名 + 格式 + 尺寸 + 预估大小
    await openSavePanel(dataUrl)
    log('panel opened')
  }

  /** 打开保存面板：算出默认文件名、保存目录、预览和大小 */
  const openSavePanel = async (dataUrl: string) => {
    let dir = ''
    try {
      dir = (await cap?.defaultSaveDir?.()) || ''
    } catch (error) {
      console.log('[capture] save defaultSaveDir failed', error)
    }
    const now = new Date()
    const pad = (value: number) => String(value).padStart(2, '0')
    const stamp = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}_${pad(now.getHours())}-${pad(now.getMinutes())}-${pad(now.getSeconds())}`
    if (dir) lastSaveDirRef.current = dir
    setSaveDir(dir)
    setSaveName(`M_${stamp}`)
    setSaveFormat('png')
    setSaveQuality(92)
    setSaveScale(100)
    setSavePreview(dataUrl)
    setSaveOpen(true)
    try {
      const image = await loadImage(dataUrl)
      const w = image.naturalWidth
      const h = image.naturalHeight
      setSaveInfo({ width: w, height: h, bytes: dataUrl.length })
      setSaveWidth(w)
      setSaveHeight(h)
    } catch {
      setSaveInfo(null)
    }
  }

  const closeSavePanel = () => setSaveOpen(false)

  /** 面板里点「使用系统对话框」：走原来的另存 */
  const useSystemSave = async () => {
    const dataUrl = safeOutputDataUrl()
    if (!dataUrl || !cap) return
    setBusy('正在保存…')
    try {
      const path = await cap.saveAs(dataUrl)
      setBusy('')
      setSaveOpen(false)
      if (path) {
        tone(660)
        setHint('已保存到磁盘')
        await recordCaptureHistory(dataUrl)
        void window.m?.app.log?.('close: doCopy/doSave')
        await cap.close()
      }
    } catch (error) {
      setBusy('')
      setHint(error instanceof Error ? error.message : '保存失败')
    }
  }

  /** 面板提交：按设置缩放、编码后写入路径 */
  const commitSave = async () => {
    if (!cap || saveBusy) return
    const dataUrl = safeOutputDataUrl()
    if (!dataUrl) return
    const name = saveName.trim() || 'M_截图'
    const file = name.toLowerCase().endsWith(`.${saveFormat}`) ? name : `${name}.${saveFormat}`
    const dir = saveDir.trim()
    if (!dir) {
      setHint('请先选择保存位置')
      return
    }
    const target = `${dir.replace(/\\+$/, '')}\\${file}`
    setSaveBusy(true)
    try {
      // 缩放：把原图按比例重画到目标尺寸
      let payload = dataUrl
      if (saveInfo && saveScale !== 100) {
        const image = await loadImage(dataUrl)
        const ratio = saveScale / 100
        const canvas = document.createElement('canvas')
        canvas.width = Math.max(1, Math.round(saveInfo.width * ratio))
        canvas.height = Math.max(1, Math.round(saveInfo.height * ratio))
        canvas.getContext('2d')?.drawImage(image, 0, 0, canvas.width, canvas.height)
        payload = canvas.toDataURL('image/png')
      }
      const path = await cap.saveTo(payload, target, saveFormat === 'png' ? undefined : saveQuality)
      setSaveBusy(false)
      if (path) {
        lastSaveDirRef.current = dir
        tone(660)
        setSaveOpen(false)
        setHint('已保存到磁盘')
        await recordCaptureHistory(dataUrl)
        void window.m?.app.log?.('close: doCopy/doSave')
        await cap.close()
      }
    } catch (error) {
      setSaveBusy(false)
      setHint(error instanceof Error ? error.message : '保存失败')
    }
  }

  const doCopy = async () => {
    if (!cap) return
    const dataUrl = safeOutputDataUrl()
    const log = (msg: string) => {
      console.log('[capture] copy', msg)
      void window.m?.app.log?.(`copy ${msg}`)
    }
    log(`doCopy dataUrl=${dataUrl ? `${dataUrl.length}B` : 'empty'}`)
    if (!dataUrl) {
      setHint('没有截到画面，请重新框选')
      return
    }
    const prepared = await cap.prepareCopy(dataUrl)
    log(`prepareCopy -> ${prepared ? JSON.stringify({ sound: prepared.sound, paste: prepared.paste }) : 'null'}`)
    const payload = prepared.dataUrl || dataUrl
    // 优先走后端剪贴板（arboard）：覆盖层窗口常常拿不到焦点，
    // Web 的 navigator.clipboard.write 会因权限/焦点失败，导致「复制没反应」。
    let ok = await cap.copy(payload).catch((error) => {
      log(`cap.copy threw: ${error instanceof Error ? error.message : String(error)}`)
      return false
    })
    log(`cap.copy -> ${ok}`)
    if (!ok) ok = await copyImageToClipboard(payload)
    if (!ok) {
      setHint('复制失败，请再试一次')
      return
    }
    if (prepared.sound) tone(880)
    if (prepared.paste) void cap.paste()
    await recordCaptureHistory(payload)
    void window.m?.app.log?.('close: doCopy2')
    await cap.close()
  }

  const doPin = async () => {
    if (!cap || !rect || !session) return
    const absRect = {
      x: rect.x + session.union.x,
      y: rect.y + session.union.y,
      w: rect.w,
      h: rect.h,
    }
    const display = displayOf({ x: absRect.x + absRect.w / 2, y: absRect.y + absRect.h / 2 }, absRect)
    if (!display) return
    const dataUrl = safeOutputDataUrl()
    if (!dataUrl) return
    const { padCss } = shotMetrics()
    let pinError = ''
    const pinId = await cap
      .pin(dataUrl, {
        // rect 是相对整个 union 的局部坐标；贴图窗口要的是屏幕逻辑坐标（DIP）
        x: Math.round(session.union.x + rect.x - padCss),
        y: Math.round(session.union.y + rect.y - padCss),
        width: Math.round(rect.w + padCss * 2),
        height: Math.round(rect.h + padCss * 2),
        scaleFactor: display.scaleFactor,
      })
      .catch((error) => {
        pinError = error instanceof Error ? error.message : String(error)
        console.error('[capture] pin failed', error)
        return null
      })
    if (!pinId) {
      // 具体原因已经由桥接层写进 capture.log，界面只给一句短提示
      if (pinError) void window.m?.app.log?.(`贴图失败 — ${pinError}`)
      setHint('贴图失败，请再试一次')
      return
    }
    // 贴图窗口建好后必须把截图覆盖层收起来。
    // 注意：收起前**不能**先 resetSelection()——那会让覆盖层先重绘一帧「无选区、
    // 无蒙层」的画面，屏幕亮一下/闪一下再消失（看起来就是点贴图时抖了一下）。
    // 直接 close 把窗口停到屏幕外，下一轮 beginSession 会统一复位状态。
    await recordCaptureHistory(dataUrl)
    void window.m?.app.log?.('close: doPin')
    await cap.close()
  }

  /** 进入长截图：隐藏覆盖层（露出真实桌面），由独立工具条窗口接管交互 */
  const enterScroll = async () => {
    const log = (msg: string) => {
      console.log('[capture] scroll', msg)
      void window.m?.app.log?.(`scroll ${msg}`)
    }
    log(`enter cap=${Boolean(cap)} rect=${rect ? JSON.stringify({ x: rect.x, y: rect.y, w: rect.w, h: rect.h }) : 'null'} session=${Boolean(session)}`)
    if (!cap || !rect || !session) return
    const display = displayOf({ x: rect.x + rect.w / 2, y: rect.y + rect.h / 2 }, rect)
    if (!display) return
    // 注意坐标系：display.screen / rect / dip 都是逻辑像素(DIP)，而 BitBlt 屏幕
    // 抓屏要物理像素 —— 起点也要乘 scaleFactor。之前只给宽高乘了，起点没乘，
    // 在 125%/150% 缩放下会抓错位置（表现为长截图区域错位/花屏/失败）。
    const sx = Math.round((display.screen.x + (rect.x - display.dip.x)) * display.scaleFactor)
    const sy = Math.round((display.screen.y + (rect.y - display.dip.y)) * display.scaleFactor)
    const sw = Math.round(rect.w * display.scaleFactor)
    const sh = Math.round(rect.h * display.scaleFactor)
    log(`bounds ${sx},${sy} ${sw}x${sh}`)
    // 必须先隐藏覆盖层再抓第一帧：否则 BitBlt 抓到的是覆盖层自己（深色蒙层 + 选区框），
    // 长图第一帧就是废的。
    await cap.peek()
    // capture_peek 里把覆盖层停到屏外是后台线程；等它真正让开再抓第一帧，
    // 否则第一帧可能把覆盖层（蒙层/选区框）本身截进去
    await new Promise((resolve) => setTimeout(resolve, 80))
    const ok = await cap.scrollStart({
      x: sx,
      y: sy,
      width: sw,
      height: sh,
    })
    log(`scrollStart -> ${ok}`)
    if (!ok) {
      // 启动失败要把覆盖层放回来，别让用户对着空桌面发呆
      void cap.unpeek()
      setHint('长截图启动失败')
      return
    }
    setScrollMode(true)
    // 工具条窗口的 position 是逻辑坐标，而上面 sx/sy/sw/sh 是物理像素 —— 这里换算回 DIP
    const scale = display.scaleFactor || 1
    const BAR_W = 500
    const BAR_H = 58
    const selLeft = sx / scale
    const selTop = sy / scale
    const selRight = (sx + sw) / scale
    const selBottom = (sy + sh) / scale
    const monLeft = display.screen.x
    const monTop = display.screen.y
    const monRight = display.screen.x + display.dip.width
    const monBottom = display.screen.y + display.dip.height
    const maxBarX = Math.max(monLeft + 8, monRight - BAR_W - 8)
    const barX = Math.round(clamp((selLeft + selRight) / 2 - BAR_W / 2, monLeft + 8, maxBarX))
    let barY = Math.round(selBottom + 8)
    if (barY + BAR_H > monBottom - 8) barY = Math.round(selTop - BAR_H - 8)
    const maxBarY = Math.max(monTop + 8, monBottom - BAR_H - 8)
    barY = Math.round(clamp(barY, monTop + 8, maxBarY))

    // 选区遮罩（只铺选区外，Rust 用 SetWindowRgn 把选区挖成洞）+ 侧边拼接预览
    // 拼接预览紧贴选区外侧（PixPin 同款）：宽度取选区宽的 ~70%（PixPin 实测 282→200），
    // 顶部与选区顶对齐、往下占满剩余屏幕高度；右侧放不下放左侧，都放不下退回屏幕边缘。
    // 页面里把整张长图等比缩放后贴窗口左上角（长图变长后自动缩小、不溢出窗口）。
    const PREV_W = Math.round(clamp(rect.w * 0.7, 160, 460))
    const availH = Math.max(120, Math.round(monBottom - monTop - 16))
    const fit0 = Math.min(PREV_W / Math.max(1, rect.w), availH / Math.max(1, rect.h), 1)
    const frameH0 = Math.max(60, Math.round(rect.h * fit0))
    const GAP = 12
    let prevX: number
    if (selRight + GAP + PREV_W <= monRight - 8) {
      prevX = Math.round(selRight + GAP)
    } else if (selLeft - GAP - PREV_W >= monLeft + 8) {
      prevX = Math.round(selLeft - GAP - PREV_W)
    } else {
      prevX = Math.round(clamp(monRight - PREV_W - 8, monLeft + 8, Math.max(monLeft + 8, monRight - PREV_W - 8)))
    }
    // 预览框与选区垂直居中对齐（PixPin 同款：预览比选区高时向上冒，比选区矮时也不贴顶）
    const prevY = Math.round(
      clamp(
        selTop + (rect.h - frameH0) / 2,
        monTop + 8,
        Math.max(monTop + 8, monBottom - frameH0 - 8)
      )
    )
    const PREV_H = Math.max(80, Math.round(monBottom - 8 - prevY))
    log(
      `preview pos ${prevX},${prevY} ${PREV_W}x${PREV_H} sel=${selLeft},${selTop},${selRight},${selBottom} mon=${monLeft},${monTop},${monRight},${monBottom}`
    )
    // 顺序创建：遮罩先建、预览后建（同为置顶窗，后建的在上层，预览才不会被压暗）
    await cap.scrollMaskOpen?.(
      session.union.x,
      session.union.y,
      session.union.width,
      session.union.height,
      rect.x,
      rect.y,
      rect.w,
      rect.h
    ).catch(() => false)
    await cap.scrollPreviewOpen?.(prevX, prevY, PREV_W, PREV_H).catch(() => false)

    const opened = await cap.scrollWindow(true, barX, barY)
    log(`scrollWindow opened=${opened}`)
    if (opened) {
      // 浮窗都建好后把焦点还给被截的应用（工具条是 NOACTIVATE，不会抢回来）
      void cap.scrollRefocus?.().catch(() => false)
    }
    if (!opened) {
      // 工具条窗口没起来：别把覆盖层留在「隐藏 + scrollMode=true」的死状态里
      log('scrollWindow 失败，回退离开长截图')
      leaveScroll()
      setHint('长截图工具条打开失败')
    }
  }

  const leaveScroll = () => {
    void window.m?.app.log?.('scroll leave')
    setScrollMode(false)

    setScrollMeta(null)
    void cap?.unpeek()
    void cap?.scrollCancel()
    void cap?.scrollWindow(false)
  }

  /**
   * 关闭长截图（工具条 ✕ / Esc）：跟普通截图按 Esc 一样，整次截图直接结束，
   * 不能 unpeek 把普通截图选区页（选框 + 工具栏）再露出来 —— 用户看到的是
   * 「点了关闭却跳回了截图画框页」，像没关掉。cap.close() 里会一并销毁
   * scroll / scrollmask / scrollpreview 三个浮窗并复位滚动会话。
   */
  const cancelScrollExit = () => {
    void window.m?.app.log?.('scroll cancel exit')
    setScrollMode(false)
    setScrollMeta(null)
    setHint('')
    void cap?.scrollCancel()
    void cap?.close()
  }

  /** 结束长截图：拿回拼接图，进入标注编辑 */
  const finishScroll = async (dataUrl?: string) => {
    if (!cap || !scrollMode || scrollBusy || scrollBusyRef.current) return
    scrollBusyRef.current = true
    setScrollBusy(true)
    try {
      const source = dataUrl || (await cap.scrollDone())
      if (!source) {
        setHint('没有拼接出内容')
        return
      }
      const image = await loadImage(source)
      if (image.naturalWidth) {
        const base = document.createElement('canvas')
        base.width = image.naturalWidth
        base.height = image.naturalHeight
        base.getContext('2d')?.drawImage(image, 0, 0)
        baseRef.current = base
        // 长图是拼接出来的，和抓屏那一刻的鼠标快照对不上坐标了，不再叠加
        capturedCursorRef.current = null
        // 长图进入编辑：整张图缩放到屏幕里，选区铺满内容区。
        const fit = Math.min(union.width / base.width, union.height / base.height)
        const area = {
          x: Math.round((union.width - base.width * fit) / 2),
          y: Math.round((union.height - base.height * fit) / 2),
          w: Math.max(1, Math.round(base.width * fit)),
          h: Math.max(1, Math.round(base.height * fit)),
        }
        scaleRef.current = base.width / area.w
        opsRef.current = []
        undoRef.current = []
        redoRef.current = []
        lastOpRef.current = null
        longResultRef.current = true
        setShowColors(false)
        setRect(area)
        setPhase('done')
      }
      setScrollMode(false)
      setScrollMeta(null)
      void cap?.scrollWindow(false)
      // 等新画面提交后再显示覆盖层（只等一帧，避免长截图结束还要拖一拍）
      await nextFrame()
      void cap.unpeek()
    } catch (error) {
      setHint(error instanceof Error ? error.message : '长截图失败')
    } finally {
      scrollBusyRef.current = false
      setScrollBusy(false)
    }
  }

  /** 长截图工具条右侧动作：编辑 E / 文字识别 / 贴图 / 保存 / 快速保存 / 复制并关闭 */
  async function handleScrollAction(action: string) {
    if (!cap) return
    const dataUrl = await cap.scrollDone().catch(() => '')
    if (!dataUrl) {
      setHint('没有拼接出内容')
      return
    }
    longResultRef.current = true
    if (action === 'edit') {
      await finishScroll(dataUrl)
      return
    }
    if (action === 'save') {
      // 进编辑态后打开 M 的保存面板（可预览格式/尺寸），取消仍可继续编辑
      await finishScroll(dataUrl)
      await openSavePanel(dataUrl)
      return
    }
    if (action === 'copy') {
      await longResultCopy(dataUrl)
      return
    }
    if (action === 'pin') {
      await longResultPin(dataUrl)
      return
    }
    if (action === 'quickSave') {
      await longResultQuickSave(dataUrl)
      return
    }
  }

  const endLongResult = async (dataUrl: string) => {
    await recordCaptureHistory(dataUrl)
    setScrollMode(false)
    setScrollMeta(null)
    void cap?.scrollWindow(false)
    await cap?.close()
  }

  async function longResultCopy(dataUrl: string) {
    if (!cap) return
    const prepared = await cap.prepareCopy(dataUrl).catch(() => null)
    const payload = prepared?.dataUrl || dataUrl
    let ok = await cap.copy(payload).catch(() => false)
    if (!ok) ok = await copyImageToClipboard(payload)
    if (!ok) {
      await finishScroll(dataUrl)
      setHint('复制失败，请再试一次')
      return
    }
    if (prepared?.sound) tone(880)
    if (prepared?.paste) void cap.paste()
    await endLongResult(dataUrl)
  }

  async function longResultPin(dataUrl: string) {
    if (!cap) return
    const cur = sessionRef.current
    const area = rectRef.current
    if (!cur || !area) return
    const img = await loadImage(dataUrl)
    const display = displayOf(
      { x: area.x + area.w / 2, y: area.y + area.h / 2 },
      area
    )
    const scaleFactor = display?.scaleFactor || 1
    const monLeft = display?.screen.x ?? cur.union.x
    const monTop = display?.screen.y ?? cur.union.y
    const monW = display?.dip.width ?? cur.union.width
    const monH = display?.dip.height ?? cur.union.height
    const selLeft = cur.union.x + area.x
    const selTop = cur.union.y + area.y
    // 超长图按屏幕 75% 等比缩放，贴图窗口大小跟图片比例一致
    const maxW = Math.max(120, monW * 0.75)
    const maxH = Math.max(120, monH * 0.75)
    const nw = img.naturalWidth || area.w
    const nh = img.naturalHeight || area.h
    const fit = Math.min(1, maxW / Math.max(1, nw), maxH / Math.max(1, nh))
    const pw = Math.max(80, Math.round(nw * fit))
    const ph = Math.max(60, Math.round(nh * fit))
    const px = clamp(
      Math.round(selLeft + (area.w - pw) / 2),
      monLeft + 8,
      Math.max(monLeft + 8, monLeft + monW - pw - 8)
    )
    const py = clamp(
      Math.round(selTop),
      monTop + 8,
      Math.max(monTop + 8, monTop + monH - ph - 8)
    )
    const pinId = await cap
      .pin(dataUrl, { x: px, y: py, width: pw, height: ph, scaleFactor })
      .catch(() => null)
    if (!pinId) {
      await finishScroll(dataUrl)
      setHint('贴图失败，请再试一次')
      return
    }
    await endLongResult(dataUrl)
  }

  async function longResultQuickSave(dataUrl: string) {
    if (!cap) return
    let dir = lastSaveDirRef.current
    if (!dir) {
      try {
        dir = (await cap.defaultSaveDir?.()) || ''
      } catch {
        dir = ''
      }
    }
    dir = dir.replace(/[\/]+$/, '')
    if (!dir) {
      await finishScroll(dataUrl)
      await openSavePanel(dataUrl)
      return
    }
    const now = new Date()
    const pad = (value: number) => String(value).padStart(2, '0')
    const stamp = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}_${pad(now.getHours())}-${pad(now.getMinutes())}-${pad(now.getSeconds())}`
    const path = await cap
      .saveTo(dataUrl, `${dir}\\M_${stamp}.png`, undefined)
      .catch(() => '')
    if (!path) {
      await finishScroll(dataUrl)
      setHint('保存失败，请再试一次')
      return
    }
    tone(660)
    await endLongResult(dataUrl)
  }

  const doRecord = async () => {
    if (!cap || !rect || !session) return
    const display = displayOf({ x: rect.x + rect.w / 2, y: rect.y + rect.h / 2 }, rect)
    if (!display?.sourceId) {
      setHint('这一屏没有捕获源，无法录屏')
      return
    }
    tone(520)
    await cap.recordStart({
      sourceId: display.sourceId,
      x: Math.round(display.screen.x + (rect.x - display.dip.x)),
      y: Math.round(display.screen.y + (rect.y - display.dip.y)),
      width: Math.round(rect.w),
      height: Math.round(rect.h),
      scale: display.scaleFactor,
      originX: display.screen.x,
      originY: display.screen.y,
      originW: display.dip.width,
      originH: display.dip.height,
    })
  }

  const doOcr = async () => {
    if (!cap || busy) return
    const dataUrl = safeOutputDataUrl()
    if (!dataUrl) return
    setBusy('正在识别文字…')
    try {
      const detail = await cap.ocrDetail(dataUrl)
      setOcrLines(detail.lines || [])
      setOcrText(detail.text || '（没有识别到文字）')
    } catch (error) {
      setHint(error instanceof Error ? error.message : '识别失败')
    } finally {
      setBusy('')
    }
  }

  const doInsert = async () => {
    if (!cap) return
    const dataUrl = safeOutputDataUrl()
    if (!dataUrl) return
    setOpenMenu(null)
    await cap.save({ dataUrl, insert: true })
  }

  /** 由当前编辑草稿 + 样式状态拼出一条文字标注（自动换行到选区右边界） */
  const buildDraftTextOp = (draft: { x: number; y: number; value: string }): Extract<Op, { kind: 'text' }> => {
    const k = Math.max(0.001, scaleRef.current)
    // 草稿阶段不 trim：行首/行尾空格、正在输入的空行都要跟光标一致，提交时才去掉收尾空白
    const value = draft.value.replace(/\r\n/g, '\n')
    const areaW = (rectRef.current?.w ?? 1000) * k
    const maxWidth = Math.max(60 * k, areaW - draft.x)
    return buildTextOp({
      x: draft.x,
      y: draft.y,
      raw: value || ' ',
      color: colorRef.current,
      size: Math.max(16, textSizeRef.current * k),
      bold: textBoldRef.current,
      italic: textItalicRef.current,
      strokeWidth: textStrokeRef.current ? Math.max(1, textStrokeWidthRef.current * k) : 0,
      strokeColor: textStrokeColorRef.current,
      bg: textBgRef.current
        ? {
            color: textBgColorRef.current,
            alpha: textBgAlphaRef.current / 100,
            radius: textBgRadiusRef.current * k,
            padding: textBgPaddingRef.current * k,
          }
        : null,
      maxWidth,
    })
  }

  /** 样式改动同步到「最近一条」文字标注（PixPin：选中/刚写好的文字改样式即时生效） */
  const patchLastText = (
    over: Partial<{
      color: string
      size: number
      bold: boolean
      italic: boolean
      strokeWidth: number
      strokeColor: string
      bg: { color: string; alpha: number; radius: number; padding: number } | null
    }>
  ) => {
    const op = lastOpRef.current
    const at = op ? opsRef.current.indexOf(op) : -1
    if (!op || at < 0 || op.kind !== 'text') return
    const k = Math.max(0.001, scaleRef.current)
    const areaW = (rectRef.current?.w ?? 1000) * k
    const updated = buildTextOp({
      x: op.x,
      y: op.y,
      raw: op.raw ?? op.lines.join('\n'),
      color: over.color ?? op.color,
      size: over.size ?? op.size,
      bold: over.bold ?? op.bold,
      italic: over.italic ?? op.italic,
      strokeWidth: over.strokeWidth ?? op.strokeWidth ?? 0,
      strokeColor: over.strokeColor ?? op.strokeColor ?? '#000000',
      bg: over.bg !== undefined ? over.bg : (op.bg ?? null),
      maxWidth: Math.max(60 * k, areaW - op.x),
    })
    opsRef.current = opsRef.current.map((item, i) => (i === at ? updated : item))
    lastOpRef.current = updated
    redraw()
    setHistoryTick((value) => value + 1)
  }

  const scheduleTextPopClose = () => {
    if (textPopTimer.current) window.clearTimeout(textPopTimer.current)
    textPopTimer.current = window.setTimeout(() => setTextPop(null), 160)
  }

  /** 文字工具点已有文字（没拖动）→ 进入二次编辑：把该文字从 ops 里摘出来，用输入框接着改 */
  const startTextEdit = (index: number) => {
    const found = opsRef.current[index]
    if (!found || found.kind !== 'text') return
    const k = Math.max(0.001, scaleRef.current)
    setColor(found.color)
    colorRef.current = found.color
    const sizeCss = clamp(Math.round(found.size / k), 12, 72)
    setTextSize(sizeCss)
    textSizeRef.current = sizeCss
    setTextBold(!!found.bold)
    textBoldRef.current = !!found.bold
    setTextItalic(!!found.italic)
    textItalicRef.current = !!found.italic
    const hasStroke = (found.strokeWidth ?? 0) > 0
    setTextStroke(hasStroke)
    textStrokeRef.current = hasStroke
    if (hasStroke) {
      const sw = clamp(Math.round((found.strokeWidth ?? 3) / k), 1, 10)
      setTextStrokeWidth(sw)
      textStrokeWidthRef.current = sw
      setTextStrokeColor(found.strokeColor || '#000000')
      textStrokeColorRef.current = found.strokeColor || '#000000'
    }
    const hasBg = !!found.bg
    setTextBg(hasBg)
    textBgRef.current = hasBg
    if (found.bg) {
      setTextBgAlpha(Math.round(found.bg.alpha * 100))
      textBgAlphaRef.current = Math.round(found.bg.alpha * 100)
      setTextBgRadius(clamp(Math.round(found.bg.radius / k), 0, 40))
      textBgRadiusRef.current = clamp(Math.round(found.bg.radius / k), 0, 40)
      setTextBgPadding(clamp(Math.round(found.bg.padding / k), 0, 40))
      textBgPaddingRef.current = clamp(Math.round(found.bg.padding / k), 0, 40)
      setTextBgColor(found.bg.color || '#000000')
      textBgColorRef.current = found.bg.color || '#000000'
    }
    const snapshot = opsRef.current.slice()
    opsRef.current = opsRef.current.filter((_, i) => i !== index)
    textEditRef.current = { index, snapshot, original: found }
    pickRef.current = null
    setPick(null)
    setPickBox(null)
    showShapeBox(null)
    const draft = { x: found.x, y: found.y, value: found.raw ?? found.lines.join('\n') }
    textDraftRef.current = draft
    textOpenedAt.current = performance.now()
    draftRef.current = buildDraftTextOp(draft)
    setTextDraft(draft)
    setTextPop(null)
    redraw()
    setHint('Enter 换行，Esc 完成')
  }

  const commitText = (draft = textDraftRef.current) => {
    if (!draft) {
      textDraftRef.current = null
      textEditRef.current = null
      draftRef.current = null
      setTextDraft(null)
      return
    }
    const edit = textEditRef.current
    textEditRef.current = null
    textDraftRef.current = null
    draftRef.current = null
    setTextDraft(null)
    setTextPop(null)
    const value = draft.value.replace(/\r\n/g, '\n').trim()
    const op = buildDraftTextOp({ ...draft, value })
    if (edit) {
      if (!value) {
        // 清空已有文字 = 删除它（可撤销）
        undoRef.current = [...undoRef.current, edit.snapshot]
        redoRef.current = []
        opsRef.current = edit.snapshot.filter((_, i) => i !== edit.index)
        lastOpRef.current = null
        redraw()
        setHistoryTick((v) => v + 1)
        return
      }
      const updated: Op = { ...op, x: edit.original.x, y: edit.original.y }
      const strip = (item: Op) => {
        if (item.kind !== 'text') return item
        const { raw: _raw, ...rest } = item
        return rest
      }
      if (JSON.stringify(strip(updated)) === JSON.stringify(strip(edit.original))) {
        // 内容/样式没变：原样恢复，不产生撤销记录
        opsRef.current = edit.snapshot.slice()
        redraw()
        return
      }
      undoRef.current = [...undoRef.current, edit.snapshot]
      redoRef.current = []
      opsRef.current = edit.snapshot.map((item, i) => (i === edit.index ? updated : item))
      lastOpRef.current = updated
      redraw()
      setHistoryTick((v) => v + 1)
      setHint('文字已更新')
      return
    }
    if (!value) {
      redraw()
      return
    }
    commit(op)
    setHint('文字已写上')
  }

  const selectWholeScreen = () => {
    const display =
      session?.displays.find(
        (item) =>
          cursorRef.current.x >= item.dip.x &&
          cursorRef.current.x <= item.dip.x + item.dip.width &&
          cursorRef.current.y >= item.dip.y &&
          cursorRef.current.y <= item.dip.y + item.dip.height
      ) || session?.displays[0]
    if (!display) return
    const area: Rect = {
      x: Math.round(display.dip.x),
      y: Math.round(display.dip.y),
      w: Math.round(display.dip.width),
      h: Math.round(display.dip.height),
    }
    buildBase(area)
    opsRef.current = []
    undoRef.current = []
    redoRef.current = []
    lastOpRef.current = null
    draftRef.current = null
    stepRef.current = 0
    setRect(area)
    setPhase('done')
    setShowColors(false)
    setHistoryTick((value) => value + 1)
  }

  const clearAll = () => {
    if (!opsRef.current.length) return
    undoRef.current = [...undoRef.current, opsRef.current]
    opsRef.current = []
    redoRef.current = []
    draftRef.current = null
    drawRef.current = null
    lastOpRef.current = null
    pickRef.current = null
    setPick(null)
    setPickBox(null)
    redraw()
    setHistoryTick((value) => value + 1)
    setHint('已清除全部标注')
  }

  const copyText = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text)
      return true
    } catch {
      const area = document.createElement('textarea')
      area.value = text
      area.style.position = 'fixed'
      area.style.opacity = '0'
      document.body.appendChild(area)
      area.select()
      const ok = document.execCommand('copy')
      area.remove()
      return ok
    }
  }

  /** 复制放大镜下的像素色值（按当前格式：rgb(...) 或 #RRGGBB） */
  const copyCursorColor = async () => {
    const value = colorFormatRef.current === 'hex' ? cursorRef.current.color.toUpperCase() : `rgb(${cursorRef.current.rgb})`
    const ok = await copyText(value)
    setHint(ok ? `已复制颜色 ${value}` : '复制颜色失败')
  }

  const doOcrCopy = async () => {
    if (!cap || busy) return
    const dataUrl = safeOutputDataUrl()
    if (!dataUrl) return
    setBusy('正在识别文字…')
    try {
      const text = (await cap.ocr(dataUrl)).trim()
      if (!text) {
        setHint('没有识别到文字')
        return
      }
      await copyText(text)
      setOcrText(text)
      setHint('已识别并复制文字')
    } catch (error) {
      setHint(error instanceof Error ? error.message : '识别失败')
    } finally {
      setBusy('')
    }
  }

  /** 自动打码：OCR 识别整张截图的文字行，把含手机号 / 邮箱 / IP / 证件号 / 银行卡号 /
   *  密钥的行用马赛克盖掉（一次提交，可一步撤销）。 */
  const runAutoMosaic = async () => {
    if (!cap || busy) return
    const base = baseRef.current
    if (!base) {
      setHint('先框选截图区域')
      return
    }
    const dataUrl = safeOutputDataUrl()
    if (!dataUrl) return
    setBusy('正在识别敏感信息…')
    try {
      const detail = await cap.ocrDetail(dataUrl)
      const lines = detail.lines || []
      const sensitive =
        /(1[3-9]\d{9})|([\w.+-]+@[\w-]+\.[A-Za-z]{2,})|(\b\d{1,3}(?:\.\d{1,3}){3}\b)|(\b\d{17}[\dXx]\b)|(\b\d{16,19}\b)|((?:password|passwd|secret|token|api[_-]?key)\s*[:=：])/i
      const hits = lines.filter((line) => sensitive.test(line.text))
      if (!hits.length) {
        setHint('没有识别到手机号 / 邮箱 / IP / 证件号等敏感信息')
        return
      }
      const { pad } = shotMetrics()
      const grow = Math.max(4, 6 * scaleRef.current)
      const ops: Op[] = []
      for (const line of hits) {
        const x1 = Math.max(0, line.x - pad - grow)
        const y1 = Math.max(0, line.y - pad - grow)
        const x2 = Math.min(base.width, line.x - pad + line.w + grow)
        const y2 = Math.min(base.height, line.y - pad + line.h + grow)
        if (x2 - x1 < 4 || y2 - y1 < 4) continue
        ops.push({
          kind: 'pixel',
          mode: 'mosaic',
          x: x1,
          y: y1,
          w: x2 - x1,
          h: y2 - y1,
          strength: pixelStrengthRef.current,
        })
      }
      if (!ops.length) {
        setHint('没有识别到可打码的区域')
        return
      }
      undoRef.current = [...undoRef.current, opsRef.current]
      opsRef.current = [...opsRef.current, ...ops]
      lastOpRef.current = ops[ops.length - 1]
      redoRef.current = []
      draftRef.current = null
      redraw()
      setHistoryTick((value) => value + 1)
      setHint(`已自动打码 ${ops.length} 处敏感信息`)
    } catch (error) {
      setHint(error instanceof Error ? error.message : '识别失败')
    } finally {
      setBusy('')
    }
  }

  const pickTool = (next: Tool, group?: GroupId) => {
    if (toolRef.current === next) {
      toolRef.current = null
      setTool(null)
      setShowColors(false)
      setOpenMenu(null)
      setShowHistory(false)
      // 关掉工具 = 取消形状选中：选区手柄重新出现，有标注时也能拖边缘改截图范围
      showShapeBox(null)
      return
    }
    toolRef.current = next
    setTool(next)
    if (next !== 'rect' && next !== 'ellipse') showShapeBox(null)
    // 直线默认不带箭头；切回箭头时若两端都关着就恢复成单箭头
    if (next === 'line') {
      setArrowHeads('none')
      arrowHeadsRef.current = 'none'
    } else if (next === 'arrow' && arrowHeadsRef.current === 'none') {
      setArrowHeads('end')
      arrowHeadsRef.current = 'end'
    }
    if (next === 'rect' || next === 'ellipse') setGeometryShape(next)
    if (group) setLastVariant((prev) => ({ ...prev, [group]: next }))
    setShowColors(next !== 'eraser' && next !== 'automosaic')
    setOpenMenu(null)
    setShowHistory(false)
    if (next === 'text') setHint('点画面输入文字，Enter 换行，Esc 完成')
    if (next === 'step') setHint('点画面添加序号，滚轮或滑杆改大小')
    if (next === 'automosaic') {
      // 自动打码是一次性动作：跑完识别后不保留工具状态（再点一次可重新识别）
      toolRef.current = null
      setTool(null)
      setShowColors(false)
      void runAutoMosaic()
    }
    if (next === 'watermark') {
      commit({
        kind: 'watermark',
        text: watermarkTextRef.current.trim() || '水印',
        color: colorRef.current,
        size: Math.max(18, watermarkSizeRef.current * scaleRef.current),
        alpha: watermarkAlphaRef.current / 100,
      })
      setHint('已铺上水印，可在下面改文字 / 透明度 / 字号')
    }
    if (next === 'poly') setHint('按住拖出折线，松开结束')
    if (next === 'highlight') setHint('拖出区域：周围变暗，里面保持原图。方和圆在下面切换')
  }

  /** 直线 / 箭头子栏：左右箭头独立开关（左端箭头、线型、右端箭头），改完同步到刚画的那条 */
  const arrowStarts = arrowHeads === 'both' || arrowHeads === 'start'
  const arrowEnds = arrowHeads === 'both' || arrowHeads === 'end'
  const toggleArrowEnd = (which: 'start' | 'end') => {
    const nextStart = which === 'start' ? !arrowStarts : arrowStarts
    const nextEnd = which === 'end' ? !arrowEnds : arrowEnds
    const next: 'end' | 'both' | 'start' | 'none' =
      nextStart && nextEnd ? 'both' : nextStart ? 'start' : nextEnd ? 'end' : 'none'
    setArrowHeads(next)
    arrowHeadsRef.current = next
    const op = lastOpRef.current
    const at = op ? opsRef.current.indexOf(op) : -1
    if (op && at >= 0 && op.kind === 'shape' && (op.shape === 'arrow' || op.shape === 'line')) {
      const updated: Op = { ...op, heads: next }
      opsRef.current = opsRef.current.map((item, index) => (index === at ? updated : item))
      lastOpRef.current = updated
      redraw()
      setHistoryTick((value) => value + 1)
    }
  }

  const pickLineStyle = (next: LineStyleId) => {
    setLineStyle(next)
    lineStyleRef.current = next
    setStyleMenu(false)
    const op = lastOpRef.current
    const at = op ? opsRef.current.indexOf(op) : -1
    if (op && at >= 0 && op.kind === 'shape' && op.shape !== 'highlight') {
      const updated: Op = { ...op, dash: dashFor(next, op.width) }
      opsRef.current = opsRef.current.map((item, index) => (index === at ? updated : item))
      lastOpRef.current = updated
      redraw()
      setHistoryTick((value) => value + 1)
    }
  }

  /** 调整刚铺上的水印：改文字 / 透明度 / 字号 / 颜色 */
  const patchLastWatermark = (patch: { text?: string; alpha?: number; size?: number; color?: string }) => {
    const op = lastOpRef.current
    const at = op ? opsRef.current.indexOf(op) : -1
    if (!op || at < 0 || op.kind !== 'watermark') return
    const updated: Op = { ...op, ...patch }
    opsRef.current = opsRef.current.map((item, index) => (index === at ? updated : item))
    lastOpRef.current = updated
    redraw()
    setHistoryTick((value) => value + 1)
  }

  const patchLastHighlight = (patch: { alpha?: number; stroke?: boolean; width?: number; form?: 'rect' | 'ellipse'; color?: string }) => {
    const op = lastOpRef.current
    const at = op ? opsRef.current.indexOf(op) : -1
    if (!op || at < 0 || op.kind !== 'shape' || op.shape !== 'highlight') return
    const updated: Op = { ...op, ...patch }
    opsRef.current = opsRef.current.map((item, index) => (index === at ? updated : item))
    lastOpRef.current = updated
    redraw()
    setHistoryTick((value) => value + 1)
  }

  const applyCorner = (value: number) => {
    const next = Math.max(0, Math.min(80, value || 0))
    setCorner(next)
    cornerRef.current = next
    const op = lastOpRef.current
    const at = op ? opsRef.current.indexOf(op) : -1
    if (op && at >= 0 && op.kind === 'shape' && op.shape === 'rect') {
      const updated: Op = { ...op, radius: next }
      opsRef.current = opsRef.current.map((item, index) => (index === at ? updated : item))
      lastOpRef.current = updated
      redraw()
      setHistoryTick((value) => value + 1)
    }
  }

  /** 马赛克 / 模糊强度：调整后同步到刚画的那一块（和线宽/圆角一样的「改最近一条」） */
  const applyPixelStrength = (value: number) => {
    const next = clamp(Math.round(value) || 11, 4, 30)
    setPixelStrength(next)
    pixelStrengthRef.current = next
    const op = lastOpRef.current
    const at = op ? opsRef.current.indexOf(op) : -1
    if (op && at >= 0 && op.kind === 'pixel') {
      const updated: Op = { ...op, strength: next }
      opsRef.current = opsRef.current.map((item, index) => (index === at ? updated : item))
      lastOpRef.current = updated
      redraw()
      setHistoryTick((value2) => value2 + 1)
    }
  }

  useEffect(() => {
    const element = barRef.current
    if (!element) return
    const sync = () =>
      setBarSize({ width: element.offsetWidth || 640, height: element.offsetHeight || 46 })
    sync()
    const observer = new ResizeObserver(sync)
    observer.observe(element)
    return () => observer.disconnect()
  }, [phase, rect, showKeys, showHistory, openMenu, showColors, tool])

  useEffect(() => {
    const onKey = async (event: KeyboardEvent) => {
      if (event.key === 'F5') {
        event.preventDefault()
        if (historyBrowseRef.current) {
          setHint('历史截图中不能刷新画面，按 . 回到当前画面')
          return
        }
        if (!event.repeat) beginPeekRef.current()
        return
      }
      // 保存面板打开时，键盘属于输入框：只留 Esc 关闭，其余不做全局快捷键处理
      if (saveOpen) {
        if (event.key === 'Escape') {
          event.preventDefault()
          setSaveOpen(false)
        }
        return
      }
      if (event.key === 'Escape' && peekingRef.current) {
        peekingRef.current = false
        void enqueueCapRef.current(() => cap?.unpeek() ?? Promise.resolve(false))
      }
      if (textDraft) {
        if (event.key === 'Escape') {
          textDraftRef.current = null
          setTextDraft(null)
        }
        return
      }
      // PixPin 同款：截图时按 , / . 翻看上一张 / 下一张历史截图（标注一起带出来，可继续改）
      if (
        !event.ctrlKey &&
        !event.metaKey &&
        !event.altKey &&
        (event.key === ',' || event.key === '.' || event.key === '，' || event.key === '。')
      ) {
        event.preventDefault()
        if (busy) return
        const older = event.key === ',' || event.key === '，'
        void stepHistoryRef.current(older ? 'older' : 'newer')
        return
      }
      // 点选了某条标注后：Delete / Backspace 删除它
      if (
        (event.key === 'Delete' || event.key === 'Backspace') &&
        phase === 'done' &&
        pickRef.current != null &&
        !event.ctrlKey &&
        !event.metaKey
      ) {
        const index = pickRef.current
        if (opsRef.current[index]) {
          event.preventDefault()
          undoRef.current = [...undoRef.current, opsRef.current.slice()]
          redoRef.current = []
          opsRef.current = opsRef.current.filter((_, i) => i !== index)
          lastOpRef.current = null
          selectOp(null)
          showShapeBox(null)
          redraw()
          setHistoryTick((value) => value + 1)
          setHint('已删除选中的标注')
          return
        }
      }
      if (event.key === 'F1') {
        event.preventDefault()
        setShowKeys((value) => !value)
        return
      }
      // 空格隐藏/显示工具条（PixPin 同款）：看被工具条挡住的画面，再按一次恢复
      if (
        event.code === 'Space' &&
        !event.ctrlKey &&
        !event.metaKey &&
        !event.altKey &&
        phase === 'done' &&
        !scrollMode
      ) {
        event.preventDefault()
        const next = !barHidden
        setBarHidden(next)
        setHint(next ? '工具条已隐藏，按空格再显示' : '')
        return
      }
      if (event.key === 'Tab' && !event.ctrlKey && !event.metaKey && !event.altKey && phase !== 'done') {
        // Tab：在自动识别的候选元素里切换（同滚轮向上：由内向外 / 上层）
        const chain = detectRef.current
        if (chain.length > 1) {
          event.preventDefault()
          const current = detectRectRef.current
          const next = ((chain.indexOf(current || chain[0]) + 1) % chain.length + chain.length) % chain.length
          detectPinRef.current = { x: pointerRef.current.x, y: pointerRef.current.y }
          paintDetect(chain[next])
          detectAt.current = performance.now()
          return
        }
      }
      if (event.key === 'Escape') {
        // 实测：热键（Ctrl+Q）松开时 WebView2 可能误发一个 Escape keydown
        // （key=Escape code=Escape ctrl=false），直接把窗口关掉 —— 用户看到
        // 「闪一下 / 来回抖」。刚显示 250ms 内的 Escape 一律忽略（用户来不及按）。
        if (performance.now() - shownAtRef.current < 250) return
        event.preventDefault()
        if (saveOpen) {
          setSaveOpen(false)
          return
        }
        if (scrollMode) {
          cancelScrollExit()
          return
        }
        if (openMenu) {
          setOpenMenu(null)
          return
        }
        if (historyBrowseRef.current) {
          void stepHistoryRef.current('live')
          return
        }
        if (phase === 'done') resetSelection()
        else {
          void window.m?.app.log?.('close: Escape keydown')
          void cap?.close()
        }
        return
      }
      if (
        event.code === 'KeyL' &&
        !event.ctrlKey &&
        !event.metaKey &&
        !event.altKey &&
        phase === 'done' &&
        rect &&
        !historyBrowseRef.current
      ) {
        event.preventDefault()
        void enterScroll()
        return
      }
      if ((event.ctrlKey || event.metaKey) && event.code === 'KeyA' && (phase === 'idle' || phase === 'done')) {
        event.preventDefault()
        selectWholeScreen()
        return
      }
      if (event.shiftKey && event.code === 'KeyC' && phase !== 'drag') {
        event.preventDefault()
        void doOcrCopy()
        return
      }
      if (event.key === '`' && !event.ctrlKey && !event.metaKey && !event.altKey) {
        event.preventDefault()
        const next = !hideCursorRef.current
        toggleHideCursor()
        setHint(next ? '已隐藏截图中的鼠标' : '已显示截图中的鼠标')
        return
      }
      if (event.key === 'Shift' && !event.repeat && !event.ctrlKey && !event.metaKey) {
        const next = colorFormatRef.current === 'rgb' ? 'hex' : 'rgb'
        colorFormatRef.current = next
        setColorFormat(next)
        setHint(next === 'hex' ? '颜色格式：HEX' : '颜色格式：RGB')
        return
      }
      if (event.code === 'KeyC' && !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey && (phase === 'idle' || phase === 'drag')) {
        event.preventDefault()
        void copyCursorColor()
        return
      }
      // 还没框出选区（刚开始 / 拖选中）：WASD 逐像素移动鼠标光标本身，
      // 和 PixPin 的「移动鼠标光标」一致，方便对准后再拖
      if ((phase === 'idle' || phase === 'drag') && !event.ctrlKey && !event.metaKey && !event.altKey) {
        const step = event.shiftKey ? 10 : 1
        const nudgeX = event.code === 'KeyA' ? -step : event.code === 'KeyD' ? step : 0
        const nudgeY = event.code === 'KeyW' ? -step : event.code === 'KeyS' ? step : 0
        if (nudgeX || nudgeY) {
          event.preventDefault()
          const base = cursorOrigin.current || cursorRef.current
          const nx = clamp(base.x + nudgeX, 0, union.width - 1)
          const ny = clamp(base.y + nudgeY, 0, union.height - 1)
          cursorOrigin.current = { x: nx, y: ny }
          cursorRef.current = { ...cursorRef.current, x: nx, y: ny }
          drawMagnifier(nx, ny)
          setCursor((prev) => ({ ...prev, x: nx, y: ny, visible: true }))
          pointerRef.current = { x: nx, y: ny }
          const now = performance.now()
          if (now - detectAt.current > 60) {
            detectAt.current = now
            lookElement({ x: nx, y: ny })
          }
          return
        }
      }
      if (phase !== 'done') return
      const mod = event.ctrlKey || event.metaKey
      if (mod && event.shiftKey && event.code === 'KeyC') {
        event.preventDefault()
        void doOcrCopy()
        return
      }
      if (mod && event.shiftKey && event.code === 'KeyS') {
        event.preventDefault()
        void quickSave()
        return
      }
      if (mod && event.code === 'KeyS') {
        event.preventDefault()
        void doSaveAs()
        return
      }
      if (mod && event.code === 'KeyC') {
        event.preventDefault()
        void doCopy()
        return
      }
      if (mod && event.shiftKey && event.code === 'KeyZ') {
        event.preventDefault()
        clearAll()
        return
      }
      if (mod && event.code === 'KeyZ') {
        event.preventDefault()
        undo()
        return
      }
      if (mod && event.code === 'KeyY') {
        event.preventDefault()
        redo()
        return
      }
      if (mod && event.code === 'KeyT') {
        event.preventDefault()
        void doPin()
        return
      }
      if (event.key === 'F3') {
        event.preventDefault()
        void doPin()
        return
      }
      if (event.key === 'Enter') {
        event.preventDefault()
        void doCopy()
        return
      }
      if (!mod && !event.altKey) {
        if (event.code === 'KeyG' && !event.shiftKey) {
          event.preventDefault()
          void doRecord()
          return
        }
        if (event.code === 'KeyL' && !event.shiftKey) {
          event.preventDefault()
          if (phase === 'done') void enterScroll()
          return
        }
        const step = event.shiftKey ? 10 : 1
        const nudgeX = event.code === 'KeyA' ? -step : event.code === 'KeyD' ? step : 0
        const nudgeY = event.code === 'KeyW' ? -step : event.code === 'KeyS' ? step : 0
        if (nudgeX || nudgeY) {
          event.preventDefault()
          if (!rect || !session) return
          const display = displayOf({ x: rect.x + rect.w / 2, y: rect.y + rect.h / 2 }, rect)
          if (!display) return
          const next = {
            x: clamp(rect.x + nudgeX, display.dip.x, display.dip.x + display.dip.width - rect.w),
            y: clamp(rect.y + nudgeY, display.dip.y, display.dip.y + display.dip.height - rect.h),
            w: rect.w,
            h: rect.h,
          }
          const k = scaleRef.current
          const sdx = -(next.x - rect.x) * k
          const sdy = -(next.y - rect.y) * k
          opsRef.current = shiftOps(opsRef.current, sdx, sdy)
          buildBase(next)
          setRect(next)
          return
        }
        if (event.key === ',' || event.key === '.') {
          event.preventDefault()
          const list = (await cap?.regions()) || []
          if (!list.length || !session) return
          regionCursor.current =
            event.key === '.'
              ? (regionCursor.current + 1) % list.length
              : (regionCursor.current - 1 + list.length) % list.length
          const item = list[regionCursor.current]
          if (!item) return
          const area = {
            x: Math.round(item.x - session.union.x),
            y: Math.round(item.y - session.union.y),
            w: item.w,
            h: item.h,
          }
          buildBase(area)
          setRect(area)
          setPhase('done')
          setShowColors(!!toolRef.current)
          setHint(`已用历史选区 ${regionCursor.current + 1}/${list.length}`)
          return
        }
        if (event.shiftKey && event.code === 'KeyC') {
          event.preventDefault()
          void doOcrCopy()
          return
        }
      }
      if (mod || event.altKey || event.shiftKey) return
      const mapped = KEY_TOOL.get(event.key.toLowerCase())
      if (mapped) {
        const group = GROUPS.find((item) => item.variants.some((variant) => variant.id === mapped))
        pickTool(mapped, group?.id)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phase, textDraft, busy, rect, openMenu, barHidden])

  useEffect(() => {
    if (!hint) return
    const timer = window.setTimeout(() => setHint(''), 2400)
    return () => window.clearTimeout(timer)
  }, [hint])

  useEffect(() => {
    if (!textDraft) return
    const el = textElRef.current
    if (!el) return
    el.focus()
  }, [textDraft?.x, textDraft?.y])

  // 编辑文字时改样式（颜色/字号/粗斜/描边/背景）：草稿实时按新样式重画
  useEffect(() => {
    const draft = textDraftRef.current
    if (!draft) return
    draftRef.current = buildDraftTextOp(draft)
    redraw()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [color, textSize, textBold, textItalic, textStroke, textStrokeWidth, textStrokeColor, textBg, textBgAlpha, textBgRadius, textBgPadding, textBgColor])

  // 截图编辑时滚轮调粗细：画完的那条也能继续改，鼠标停在旧标注上就改那一条
  useEffect(() => {
    const root = rootRef.current
    if (!root) return
    const onWheel = (event: WheelEvent) => {
      if (scrollMode) {
        // 长截图中：把滚轮转给前台窗口，再抓一帧拼接
        event.preventDefault()
        const dir = event.deltaY > 0 ? 1 : -1
        void (async () => {
          await cap?.scrollWheel?.('y', dir)
          await new Promise((resolve) => setTimeout(resolve, 80))
          await cap?.scrollReady()
        })()
        return
      }
      if (phase !== 'done') {
        // 自动识别：滚轮向上 = 选择上层（父容器，更大），向下 = 下层（子元素，更小）
        const chain = detectRef.current
        if (chain.length > 1) {
          event.preventDefault()
          const dir = event.deltaY < 0 ? 1 : -1
          const current = detectRectRef.current
          const next = ((chain.indexOf(current || chain[0]) + dir) % chain.length + chain.length) % chain.length
          detectPinRef.current = { x: pointerRef.current.x, y: pointerRef.current.y }
          paintDetect(chain[next])
          detectAt.current = performance.now()
        }
        return
      }
      const target = event.target as HTMLElement | null
      if (target?.closest('.cap-bar, .cap-side, .cap-side-pop, .cap-menu, .cap-history, .cap-text, .cap-ocr, .cap-qr')) return
      const canvas = canvasRef.current
      let point: { x: number; y: number } | null = null
      if (canvas) {
        const box = canvas.getBoundingClientRect()
        if (
          event.clientX >= box.left &&
          event.clientX <= box.right &&
          event.clientY >= box.top &&
          event.clientY <= box.bottom
        ) {
          point = {
            x: (event.clientX - box.left) * (canvas.width / Math.max(1, box.width)),
            y: (event.clientY - box.top) * (canvas.height / Math.max(1, box.height)),
          }
        }
      }
      const step = event.deltaY < 0 ? 1 : -1
      if (adjustWidth(step, point)) {
        event.preventDefault()
        return
      }
      if (tool === 'magnifier') {
        // 放大镜：滚轮调倍数
        event.preventDefault()
        const next = clamp(magnifierZoom + (step > 0 ? 1 : -1), 2, 6)
        if (next === magnifierZoom) return
        setMagnifierZoom(next)
        setHint(`放大 ${next}×`)
        return
      }
      if (tool === 'text') {
        // 文字工具下滚轮调字号
        event.preventDefault()
        const next = clamp(textSize + step * 2, 12, 72)
        if (next === textSize) return
        setTextSize(next)
        textSizeRef.current = next
        if (!textDraftRef.current) patchLastText({ size: Math.max(16, next * scaleRef.current) })
        setHint(`字号 ${next}px`)
        return
      }
      if (tool === 'mosaic' || tool === 'blur') {
        // 马赛克 / 模糊：滚轮调强度（颗粒大小 / 模糊半径）
        event.preventDefault()
        const next = clamp(pixelStrength + step, 4, 30)
        if (next === pixelStrength) return
        applyPixelStrength(next)
        setHint(`${tool === 'blur' ? '模糊' : '马赛克'}强度 ${next}`)
        return
      }
      if (tool === 'step') {
        event.preventDefault()
        applyStepSize(stepSize + step * 2, point)
        return
      }
      if (tool === 'highlight') {
        event.preventDefault()
        applyHighlightAlpha(highlightAlpha + step * 4)
        return
      }
      if (!tool || !WHEEL_WIDTH_TOOLS.has(tool)) return
      event.preventDefault()
      const next = clamp(lineWidth + step, 1, 24)
      if (next === lineWidth) return
      setLineWidth(next)
      setHint(`线宽 ${next}px`)
    }
    root.addEventListener('wheel', onWheel, { passive: false })
    return () => root.removeEventListener('wheel', onWheel)
  }, [phase, tool, lineWidth, textSize, stepSize, magnifierZoom, highlightAlpha, pixelStrength, scrollMode])

  const onBarGripDown = (event: React.PointerEvent<HTMLButtonElement>) => {
    event.preventDefault()
    event.stopPropagation()
    const startX = event.clientX
    const startY = event.clientY
    const start = { ...barOffRef.current }
    const move = (ev: PointerEvent) => {
      const next = { x: start.x + (ev.clientX - startX), y: start.y + (ev.clientY - startY) }
      barOffRef.current = next
      setBarOff(next)
    }
    const up = () => {
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', up)
    }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up)
  }

  if (!session) {
    return <div className="cap-root" />
  }

  const { union } = session
  const pxScale = rect ? scaleRef.current : 1
  // 子栏（颜色/线宽/圆角等）是否显示：以工具是否激活为准（橡皮/自动打码没有子栏），
  // 这样右键取消后重新框选里，工具图标还亮着时子栏也会跟着在（不会再出现图标亮、子栏没了）
  const subOpen = !!tool && tool !== 'eraser' && tool !== 'automosaic' && !openMenu
  // 子栏是绝对定位，挂在工具条上方，高度不进 offsetHeight，要单独留出来
  const subH = subOpen ? 42 : 0
  const subGap = subH ? 8 : 0
  const barH = Math.max(40, barSize.height)
  const barW = Math.max(240, barSize.width)
  const gap = 10
  let styleUp = false
  let barTopRaw = 8
  if (rect) {
    const belowTop = rect.y + rect.h + gap
    const aboveTop = rect.y - gap - barH
    if (belowTop + barH + subGap + subH <= union.height - 8) {
      barTopRaw = belowTop
    } else if (aboveTop - subGap - subH >= 8) {
      barTopRaw = aboveTop
      styleUp = true
    } else {
      styleUp = rect.y > union.height - (rect.y + rect.h)
      barTopRaw = styleUp
        ? Math.max(8 + subGap + subH, rect.y - gap - barH)
        : Math.min(rect.y + rect.h + gap, Math.max(8, union.height - barH - subGap - subH - 8))
    }
  }
  let barLeft = rect
    ? clamp(rect.x + (rect.w - barW) / 2 + barOff.x, 8, Math.max(8, union.width - barW - 8))
    : 0
  let barTopFinal = barTopRaw + (rect ? barOff.y : 0)
  if (rect) {
    const y0 = styleUp ? barTopFinal - subGap - subH : barTopFinal
    const y1 = barTopFinal + barH + (styleUp ? 0 : subGap + subH)
    const covers =
      barLeft < rect.x + rect.w &&
      barLeft + barW > rect.x &&
      y0 < rect.y + rect.h &&
      y1 > rect.y
    if (covers) {
      barLeft = clamp(rect.x, 8, Math.max(8, union.width - barW - 8))
      barTopFinal = barTopRaw
    }
    barTopFinal = styleUp
      ? clamp(barTopFinal, 8 + subGap + subH, Math.max(8 + subGap + subH, union.height - barH - 8))
      : clamp(barTopFinal, 8, Math.max(8, union.height - barH - subGap - subH - 8))
  }
  const sideW = 40
  const sideH = 172
  const sideGap = 19
  const popW = 248
  const popGap = 8
  const popH = sidePanel === 'decor' ? 132 : sidePanel === 'radius' ? 52 : 0
  let sideLeft = 8
  let sideTop = 8
  let sideVisible = true
  let popLeft = sideLeft + sideW + popGap
  let popTop = sideTop
  if (rect) {
    // PixPin 的侧边按钮组贴着选区上沿（外框顶部）往下排，不是垂直居中
    const besideTop = clamp(rect.y - 4, 8, Math.max(8, union.height - sideH - 8))
    const cluster = sideW + (sidePanel ? popGap + popW : 0)
    const rightFree = union.width - (rect.x + rect.w) - 8
    const leftFree = rect.x - 8
    const hits = (x: number, y: number, w: number, h: number) =>
      x < rect.x + rect.w && x + w > rect.x && y < rect.y + rect.h && y + h > rect.y
    // 按钮和面板优先放在选区左边（PixPin 习惯），放不下再放右边，整组都不压到选区
    if (leftFree >= cluster + sideGap) {
      popLeft = rect.x - sideGap - (sidePanel ? popW : 0)
      sideLeft = sidePanel ? popLeft - popGap - sideW : rect.x - sideGap - sideW
      sideTop = besideTop
      popTop = besideTop
    } else if (rightFree >= cluster + sideGap) {
      sideLeft = rect.x + rect.w + sideGap
      popLeft = sideLeft + sideW + popGap
      sideTop = besideTop
      popTop = besideTop
    } else if (rect.y >= sideH + sideGap + 8) {
      sideLeft = clamp(rect.x + rect.w - sideW, 8, Math.max(8, union.width - sideW - 8))
      sideTop = rect.y - sideGap - sideH
      popLeft = clamp(sideLeft + sideW - popW, 8, Math.max(8, union.width - popW - 8))
      popTop = sideTop - popGap - popH
    } else {
      sideLeft = clamp(rect.x + rect.w - sideW, 8, Math.max(8, union.width - sideW - 8))
      sideTop = rect.y + rect.h + sideGap
      popLeft = clamp(sideLeft + sideW - popW, 8, Math.max(8, union.width - popW - 8))
      popTop = sideTop + sideH + popGap
    }
    popTop = clamp(popTop, 8, Math.max(8, union.height - Math.max(popH, 8) - 8))
    sideVisible = !hits(sideLeft, sideTop, sideW, sideH)
    if (sidePanel && hits(popLeft, popTop, popW, popH)) {
      popLeft = clamp(rect.x + rect.w + sideGap, 8, Math.max(8, union.width - popW - 8))
      popTop = clamp(rect.y, 8, Math.max(8, union.height - popH - 8))
      if (hits(popLeft, popTop, popW, popH)) {
        popLeft = clamp(rect.x - sideGap - popW, 8, Math.max(8, union.width - popW - 8))
      }
    }
  }
  // 文字描边/背景面板往哪边弹：下方空间不够就翻到子栏上方
  const textPopUp = rect ? barTopFinal + barH + subGap + subH + 210 > union.height + 8 : false
  const keySide = keySideRef.current
  let keyLeft = 16
  let keyTop = 16
  // 快捷键提示卡：文案按阶段（刚开始 / 拖选中 / 截图后）切换，
  // 位置跟上 PixPin 的避让逻辑 —— 贴近鼠标所在区的对面（上/下 或 左/右），
  // 让开选区、工具条和光标，不挡当前操作。
  const keyTipPhase: 'idle' | 'drag' | 'done' = phase === 'idle' ? 'idle' : phase === 'drag' ? 'drag' : 'done'
  const keyTips = KEY_TIPS[keyTipPhase]
  const keyW = 288
  const keyRowH = 26
  const keyH = 20 + keyTips.length * keyRowH
  const keyPad = 16
  const keyHits = (
    spot: { x: number; y: number },
    block: { x: number; y: number; w: number; h: number }
  ) => spot.x < block.x + block.w && spot.x + keyW > block.x && spot.y < block.y + block.h && spot.y + keyH > block.y
  let showKeyCard = showKeys && !resizing && !textDraft && !scrollMode && !barHidden
  {
    const blocks: { x: number; y: number; w: number; h: number }[] = []
    if (rect && (phase === 'drag' || phase === 'done')) blocks.push({ x: rect.x, y: rect.y, w: rect.w, h: rect.h })
    if (phase === 'done') {
      blocks.push(
        {
          x: barLeft,
          y: styleUp ? barTopFinal - subGap - subH : barTopFinal,
          w: barW,
          h: barH + subGap + subH,
        },
        { x: sideLeft, y: sideTop, w: sideW, h: sideH },
        ...(sidePanel ? [{ x: popLeft, y: popTop, w: popW, h: popH }] : [])
      )
    }
    // 提示卡的位置策略：
    //   - 默认在左上角，**不会跟着鼠标跑**；
    //   - 只有当鼠标快压到卡片（卡片外扩 24px 的范围内）时，卡片才让到对角；
    //   - 换角后进入 900ms 冷却，避免在边界上反复横跳。
    //
    // keySide 的 vertical/horizontal 记录的就是**卡片所在的边**（不是鼠标所在边）：
    //   vertical === 'top'    → 卡片在顶部 (yTop)
    //   vertical === 'bottom' → 卡片在底部 (yBottom)
    //   horizontal === 'left' → 卡片在左侧 (xLeft)
    //   horizontal === 'right'→ 卡片在右侧 (xRight)
    let cardTop = keySide.vertical === 'top'
    let cardLeft = keySide.horizontal === 'left'
    // 「快压到」的容差：鼠标离卡片边缘 24px 以内就算
    const keyNear = 24
    const cardX = cardLeft ? keyPad : Math.max(keyPad, union.width - keyW - keyPad)
    const cardY = cardTop ? keyPad : Math.max(keyPad, union.height - keyH - keyPad)
    const nowMs = performance.now()
    if (
      cursor.visible &&
      nowMs - keyFlipAtRef.current > 900 &&
      cursor.x >= cardX - keyNear &&
      cursor.x <= cardX + keyW + keyNear &&
      cursor.y >= cardY - keyNear &&
      cursor.y <= cardY + keyH + keyNear
    ) {
      // 鼠标快压到卡片了 → 卡片让到对角
      cardTop = !cardTop
      cardLeft = !cardLeft
      keyFlipAtRef.current = nowMs
    }
    keySideRef.current = {
      vertical: cardTop ? 'top' : 'bottom',
      horizontal: cardLeft ? 'left' : 'right',
    }
    const xLeft = keyPad
    const xRight = Math.max(keyPad, union.width - keyW - keyPad)
    const yTop = keyPad
    const yBottom = Math.max(keyPad, union.height - keyH - keyPad)
    // 候选顺序：卡片当前角（首选）→ 换一边 → 换另一边 → 对角
    const px = cardLeft ? xLeft : xRight
    const py = cardTop ? yTop : yBottom
    const candidates = [
      { x: px, y: py },
      { x: cardLeft ? xRight : xLeft, y: py },
      { x: px, y: cardTop ? yBottom : yTop },
      { x: cardLeft ? xRight : xLeft, y: cardTop ? yBottom : yTop },
    ]
    const spot = candidates.find((item) => !blocks.some((block) => keyHits(item, block)))
    if (!spot) showKeyCard = false
    else {
      keyLeft = spot.x
      keyTop = spot.y
    }
  }
  // 放大镜三段：刚开始较大（贴光标），拖选中缩小（不挡选区），
  // 截图完成后收起（由工具条接管）—— 和 PixPin 一致。
  const magCompact = phase === 'drag'
  const magW = magCompact ? 96 : 148
  const magH = magCompact ? 144 : 196
  const magGap = magCompact ? 14 : 28
  let magLeft = clamp(cursor.x + magGap, 8, Math.max(8, union.width - magW - 8))
  let magTop = clamp(cursor.y + magGap, 8, Math.max(8, union.height - magH - 8))
  if (phase !== 'done' && cursor.visible) {
    const overlapsKeys = (x: number, y: number) =>
      showKeyCard &&
      x < keyLeft + keyW &&
      x + magW > keyLeft &&
      y < keyTop + keyH &&
      y + magH > keyTop
    const candidates = [
      { x: cursor.x + magGap, y: cursor.y + magGap },
      { x: cursor.x - magW - magGap, y: cursor.y + magGap },
      { x: cursor.x + magGap, y: cursor.y - magH - magGap },
      { x: cursor.x - magW - magGap, y: cursor.y - magH - magGap },
    ]
    const place = candidates.find(
      (item) =>
        item.x >= 8 &&
        item.y >= 8 &&
        item.x + magW <= union.width - 8 &&
        item.y + magH <= union.height - 8 &&
        !overlapsKeys(item.x, item.y)
    )
    if (place) {
      magLeft = place.x
      magTop = place.y
    }
  }
  const cancelLikeEscape = () => {
    if (textDraftRef.current) {
      textDraftRef.current = null
      setTextDraft(null)
      return
    }
    if (openMenu) {
      setOpenMenu(null)
      return
    }
    if (phase === 'done') resetSelection()
    else {
      void window.m?.app.log?.('close: cancelLikeEscape')
      void cap?.close()
    }
  }

  const canUndo = undoRef.current.length > 0
  const canRedo = redoRef.current.length > 0
  void historyTick

  return (
    <div
      className="cap-root"
      ref={rootRef}
      onPointerDown={onRootPointerDown}
      onPointerMove={onRootPointerMove}
      onPointerUp={finishSelection}
      onPointerCancel={finishSelection}
      onDoubleClick={(event) => {
        const target = event.target as HTMLElement
        if (target.closest('.cap-bar, .cap-menu, .cap-side, .cap-side-pop, .cap-handle, .cap-ocr, .cap-history')) return
        if (phase === 'done') void doCopy()
      }}
      onContextMenu={(event) => {
        event.preventDefault()
        // 长截图进行中右键不应该退回普通截图页面（PixPin 长截图里右键不会退出）
        if (scrollMode) return
        // 右键 = 取消（跟 Esc 一个效果）。刚显示那 ~200ms 内 WebView2 可能误发
        // 一整套右键事件，所以在 shownAt 之后极短窗口内忽略；正常使用不受影响。
        if (shownAtRef.current && performance.now() - shownAtRef.current < 200) return
        void window.m?.app.log?.('capture contextmenu -> cancelLikeEscape')
        cancelLikeEscape()
      }}
      style={{ width: union.width, height: union.height, cursor: phase === 'done' ? frameCursor : 'crosshair' }}
    >
      <canvas ref={bgRef} className="cap-bg" style={{ backgroundColor: '#101114' }} />

      {phase === 'idle' ? (
        <div ref={detectElRef} className="cap-detect" style={{ display: 'none' }}>
          <span ref={detectSizeElRef} className="cap-detect__size" style={{ display: 'none' }} />
        </div>
      ) : null}
      {guides && phase !== 'done' ? (
        <>
          <div className="cap-guide is-v" style={{ left: cursor.x }} />
          <div className="cap-guide is-h" style={{ top: cursor.y }} />
        </>
      ) : null}
      {phase !== 'done' && !scrollMode ? (
        <div
          className={`cap-mag ${magCompact ? 'is-compact' : ''}`}
          style={{
            left: magLeft,
            top: magTop,
            opacity: cursor.visible ? 1 : 0,
          }}
        >
          <canvas ref={magRef} width={136} height={136} />
          <div className="cap-mag__meta">
            ({Math.round(cursor.x)}, {Math.round(cursor.y)})
          </div>
          <div className="cap-mag__meta is-dim">
            <span className="cap-mag__dot" style={{ background: cursor.color }} />
            <span>{colorFormat === 'hex' ? cursor.color.toUpperCase() : `rgb(${cursor.rgb})`}</span>
          </div>
          <div className="cap-mag__tips">
            <span>Shift: 切换颜色格式</span>
            <span>C: 复制颜色值</span>
          </div>
        </div>
      ) : null}

      {rect && rect.w > 0 ? (
        <>
          <svg className="cap-dim-svg" width={union.width} height={union.height}>
            <path fill="rgba(0,0,0,0.48)" fillRule="evenodd" d={selectionHole(union.width, union.height, rect, frameRadius)} />
          </svg>
          {shotShadow ? (
            <div
              className="cap-glow"
              style={{
                left: rect.x,
                top: rect.y,
                width: rect.w,
                height: rect.h,
                borderRadius: frameRadius,
                boxShadow: `0 0 ${shotStrength}px ${Math.round(shotStrength * 0.55)}px ${shotShadowColor}`,
              }}
            />
          ) : null}
          <div
            className="cap-frame"
            style={{
              left: rect.x - 4,
              top: rect.y - 4,
              width: rect.w + 8,
              height: rect.h + 8,
              borderRadius: frameRadius ? frameRadius + 4 : 0,
            }}
          />
          {shotBorder ? (
            <div
              className="cap-shot-border"
              style={{
                left: rect.x,
                top: rect.y,
                width: rect.w,
                height: rect.h,
                borderRadius: frameRadius,
                borderWidth: Math.max(1, Math.round(shotStrength / 5)),
                borderColor: shotBorderColor,
              }}
            />
          ) : null}
          {guides && rect ? (
            <>
              <div className="cap-guide is-v" style={{ left: rect.x + rect.w / 2, top: rect.y, height: rect.h, bottom: 'auto' }} />
              <div className="cap-guide is-h" style={{ top: rect.y + rect.h / 2, left: rect.x, width: rect.w, right: 'auto' }} />
              <div className="cap-guide is-v is-soft" style={{ left: rect.x + rect.w / 3, top: rect.y, height: rect.h, bottom: 'auto' }} />
              <div className="cap-guide is-v is-soft" style={{ left: rect.x + (rect.w * 2) / 3, top: rect.y, height: rect.h, bottom: 'auto' }} />
              <div className="cap-guide is-h is-soft" style={{ top: rect.y + rect.h / 3, left: rect.x, width: rect.w, right: 'auto' }} />
              <div className="cap-guide is-h is-soft" style={{ top: rect.y + (rect.h * 2) / 3, left: rect.x, width: rect.w, right: 'auto' }} />
            </>
          ) : null}
          {phase === 'done' && shapePick == null && pick == null
            ? HANDLES.map((dir) => {
                const x =
                  dir.includes('w') ? rect.x : dir.includes('e') ? rect.x + rect.w : rect.x + rect.w / 2
                const y =
                  dir.includes('n') ? rect.y : dir.includes('s') ? rect.y + rect.h : rect.y + rect.h / 2
                const cursorName =
                  dir === 'n' || dir === 's'
                    ? 'ns-resize'
                    : dir === 'e' || dir === 'w'
                      ? 'ew-resize'
                      : dir === 'nw' || dir === 'se'
                        ? 'nwse-resize'
                        : 'nesw-resize'
                return (
                  <button
                    key={dir}
                    className={`cap-handle cap-handle--region is-${dir}`}
                    style={{ left: x - 8, top: y - 8, cursor: cursorName }}
                    onPointerDown={(event) => onHandleDown(event, dir)}
                    onPointerMove={onHandleMove}
                    onPointerUp={onHandleUp}
                  />
                )
              })
            : null}
          <div
            className="cap-size"
            style={
              rect.y >= 40
                ? { left: rect.x + rect.w / 2, top: rect.y - 11, transform: 'translate(-50%, -100%)' }
                : { left: rect.x + rect.w / 2, top: rect.y + rect.h + 11, transform: 'translate(-50%, 0)' }
            }
          >
            <span className="cap-size__xy">
              {Math.round(rect.x * pxScale)}, {Math.round(rect.y * pxScale)}
            </span>
            <span className="cap-size__wh">
              {Math.round(rect.w * pxScale)} × {Math.round(rect.h * pxScale)}
            </span>
            <span className="cap-size__xy">px</span>
          </div>
          {phase === 'done' && sideVisible ? (
            <div
              className="cap-side"
              style={{ left: sideLeft, top: sideTop }}
              onPointerDown={(event) => event.stopPropagation()}
            >
              <button
                className={shotRadius > 0 || sidePanel === 'radius' ? 'is-on' : ''}
                title="圆角"
                onClick={() => setSidePanel((current) => (current === 'radius' ? null : 'radius'))}
              >
                <ActIcon name="rounded" />
              </button>
              <button
                className={aspectLock ? 'is-on' : ''}
                title="保持纵横比"
                onClick={() => {
                  setAspectLock((value) => !value)
                  setSidePanel(null)
                  setHint(!aspectLock ? '缩放时保持纵横比' : '已取消纵横比')
                }}
              >
                <ActIcon name="ratio" />
              </button>
              <button
                className={shotShadow || shotBorder || sidePanel === 'decor' ? 'is-on' : ''}
                title="阴影或边框"
                onClick={() => setSidePanel((current) => (current === 'decor' ? null : 'decor'))}
              >
                <ActIcon name="shadow" />
              </button>
              <button
                title="刷新画面，按住查看实时桌面 (F5)"
                onPointerDown={(event) => {
                  event.stopPropagation()
                  event.preventDefault()
                  event.currentTarget.setPointerCapture(event.pointerId)
                  setSidePanel(null)
                  beginPeek()
                }}
                onPointerUp={(event) => {
                  event.stopPropagation()
                  void finishRefresh()
                }}
                onPointerCancel={() => {
                  void finishRefresh()
                }}
              >
                <ActIcon name="refresh" />
              </button>
            </div>
          ) : null}
          {phase === 'done' && sideVisible && sidePanel && rect ? (
            <div
              className="cap-side-pop"
              style={{ left: popLeft, top: popTop }}
              onPointerDown={(event) => event.stopPropagation()}
            >
              {sidePanel === 'radius' ? (
                <div className="cap-side-pop__row">
                  <span className="cap-side-pop__label">圆角半径</span>
                  <input
                    className="cap-range"
                    type="range"
                    min={0}
                    max={Math.max(1, Math.floor(Math.min(rect.w, rect.h) / 2))}
                    value={Math.min(shotRadius, Math.floor(Math.min(rect.w, rect.h) / 2))}
                    onChange={(event) => setShotRadius(Number(event.target.value))}
                  />
                  <span className="cap-side-pop__value">{Math.round(Math.min(shotRadius, rect.w / 2, rect.h / 2))}</span>
                </div>
              ) : (
                <>
                  <div className="cap-side-pop__row">
                    <button
                      type="button"
                      className={`cap-decor-shadow${shotShadow ? ' is-on' : ''}`}
                      onClick={() => updateDecor({ shadow: !shotShadow })}
                    >
                      <span
                        className="cap-chip"
                        style={{ background: shotShadowColor }}
                        onPointerDown={(event) => event.stopPropagation()}
                        onClick={(event) => {
                          event.stopPropagation()
                          shadowColorRef.current?.click()
                        }}
                      />
                      阴影
                    </button>
                    <label className="cap-check">
                      <input
                        type="checkbox"
                        checked={shotBorder}
                        onChange={(event) => updateDecor({ border: event.target.checked })}
                      />
                      边框
                    </label>
                    {shotBorder ? (
                      <button
                        type="button"
                        className="cap-chip"
                        style={{ background: shotBorderColor }}
                        title="边框颜色"
                        onClick={() => borderColorRef.current?.click()}
                      />
                    ) : null}
                  </div>
                  <div className="cap-side-pop__row">
                    <span className="cap-side-pop__label">强度</span>
                    <input
                      className="cap-range"
                      type="range"
                      min={0}
                      max={40}
                      value={shotStrength}
                      onChange={(event) => updateDecor({ strength: Number(event.target.value) })}
                    />
                    <span className="cap-side-pop__value">{shotStrength}</span>
                  </div>
                  <label className="cap-check">
                    <input
                      type="checkbox"
                      checked={shotRemember}
                      onChange={(event) => updateDecor({ remember: event.target.checked })}
                    />
                    每次截图都设置
                  </label>
                  <input
                    ref={shadowColorRef}
                    className="cap-color__input"
                    type="color"
                    value={shotShadowColor}
                    onChange={(event) => updateDecor({ shadowColor: event.target.value, shadow: true })}
                  />
                  <input
                    ref={borderColorRef}
                    className="cap-color__input"
                    type="color"
                    value={shotBorderColor}
                    onChange={(event) => updateDecor({ borderColor: event.target.value, border: true })}
                  />
                </>
              )}
            </div>
          ) : null}
        </>
      ) : null}

      {/* 标注画布铺满整个 union：超出选区的标注也能显示（和 PixPin 一样）。
          输入事件交给单独的 .cap-draw-layer（只盖住选区），这样点选区外仍然能
          拖大范围 / 拖选区移动；拖动/缩放选区期间也不卸载，内容不会消失。 */}
      {phase === 'done' && rect && (tool || opsRef.current.length > 0) ? (
        <div
          className="cap-stage"
          style={{ left: 0, top: 0, width: union.width, height: union.height, overflow: 'visible', pointerEvents: 'none' }}
        >
          <canvas ref={canvasRef} className="cap-canvas" style={{ pointerEvents: 'none' }} />
        </div>
      ) : null}
      {phase === 'done' && rect && (tool || opsRef.current.length > 0) ? (
        <div
          className={`cap-draw-layer${tool ? ` tool-${tool}` : ''}`}
          style={{
            left: rect.x,
            top: rect.y,
            width: rect.w,
            height: rect.h,
            pointerEvents: tool ? 'auto' : 'none',
          }}
          onPointerDown={onCanvasDown}
          onPointerMove={onCanvasMove}
          onPointerUp={onCanvasUp}
          onPointerCancel={onCanvasUp}
        />
      ) : null}

      {phase === 'done' && rect && shapeBox ? (
        <>
          {HANDLES.map((dir) => {
            const x = dir.includes('w') ? shapeBox.x : dir.includes('e') ? shapeBox.x + shapeBox.w : shapeBox.x + shapeBox.w / 2
            const y = dir.includes('n') ? shapeBox.y : dir.includes('s') ? shapeBox.y + shapeBox.h : shapeBox.y + shapeBox.h / 2
            const cursorName =
              dir === 'n' || dir === 's' ? 'ns-resize' : dir === 'e' || dir === 'w' ? 'ew-resize' : dir === 'nw' || dir === 'se' ? 'nwse-resize' : 'nesw-resize'
            return (
              <button
                key={dir}
                type="button"
                className={`cap-handle is-${dir}`}
                style={{ left: rect.x + x - 4.5, top: rect.y + y - 4.5, cursor: cursorName }}
                onPointerDown={(event) => {
                  if (shapePick == null) return
                  event.stopPropagation()
                  event.preventDefault()
                  beginShapeEdit(shapePick, pointOnCanvas(event), dir)
                  event.currentTarget.setPointerCapture(event.pointerId)
                }}
                onPointerMove={(event) => {
                  if (!shapeEditRef.current) return
                  applyShapeEdit(pointOnCanvas(event))
                }}
                onPointerUp={() => {
                  shapeEditRef.current = null
                }}
              />
            )
          })}
          {/* 矩形选中时四角各一个白底蓝环小圆点：直接拖动改圆角（PixPin 同款） */}
          {shapePick != null &&
          opsRef.current[shapePick]?.kind === 'shape' &&
          (opsRef.current[shapePick] as Extract<Op, { kind: 'shape' }>).shape === 'rect'
            ? (() => {
                const inset = Math.max(8, Math.min(18, shapeBox.w * 0.35, shapeBox.h * 0.35))
                const corners: { key: string; cx: number; cy: number }[] = [
                  { key: 'nw', cx: shapeBox.x + inset, cy: shapeBox.y + inset },
                  { key: 'ne', cx: shapeBox.x + shapeBox.w - inset, cy: shapeBox.y + inset },
                  { key: 'sw', cx: shapeBox.x + inset, cy: shapeBox.y + shapeBox.h - inset },
                  { key: 'se', cx: shapeBox.x + shapeBox.w - inset, cy: shapeBox.y + shapeBox.h - inset },
                ]
                return corners.map((corner) => (
                  <button
                    key={corner.key}
                    type="button"
                    className="cap-radius-dot"
                    title="拖动调节圆角"
                    style={{ left: rect.x + corner.cx - 5, top: rect.y + corner.cy - 5 }}
                    onPointerDown={(event) => beginCornerDrag(event, shapePick)}
                    onPointerMove={moveCornerDrag}
                    onPointerUp={endCornerDrag}
                    onPointerCancel={endCornerDrag}
                  />
                ))
              })()
            : null}
        </>
      ) : null}

      {phase === 'done' && rect && pick != null
        ? (() => {
            const picked = opsRef.current[pick]
            if (!picked || !pickBox || isGeometry(picked)) return null
            const shape = (picked as { shape?: string }).shape ?? ''
            // 箭头 / 直线用端点手柄；其它标注（画笔/文字/序号…）用实线选中框 + 四角缩放 + 删除按钮
            if (shape === 'arrow' || shape === 'line') return null
            const corners: { key: 'nw' | 'ne' | 'sw' | 'se'; x: number; y: number }[] = [
              { key: 'nw', x: 0, y: 0 },
              { key: 'ne', x: 1, y: 0 },
              { key: 'sw', x: 0, y: 1 },
              { key: 'se', x: 1, y: 1 },
            ]
            const bx = rect.x + pickBox.x
            const by = rect.y + pickBox.y
            const canScale = picked.kind !== 'watermark' && picked.kind !== 'erase'
            const delLeft = bx + pickBox.w - 24
            const delTop = by >= 34 ? by - 30 : by + 5
            return (
              <>
                <div
                  className="cap-shape-frame"
                  style={{
                    left: bx,
                    top: by,
                    width: pickBox.w,
                    height: pickBox.h,
                    pointerEvents: 'none',
                  }}
                />
                {canScale
                  ? corners.map((corner) => {
                      const cx = corner.x === 0 ? bx : bx + pickBox.w
                      const cy = corner.y === 0 ? by : by + pickBox.h
                      const cursorName =
                        corner.key === 'nw' || corner.key === 'se' ? 'nwse-resize' : 'nesw-resize'
                      return (
                        <button
                          key={corner.key}
                          type="button"
                          className="cap-handle cap-pick-scale"
                          title="拖动缩放"
                          style={{ left: cx - 4.5, top: cy - 4.5, cursor: cursorName }}
                          onPointerDown={(event) => beginPickScale(event, pick, corner.key)}
                          onPointerMove={movePickScale}
                          onPointerUp={endPickScale}
                          onPointerCancel={endPickScale}
                        />
                      )
                    })
                  : null}
                <button
                  type="button"
                  className="cap-pick-delete"
                  title="删除 (Delete)"
                  style={{ left: delLeft, top: delTop }}
                  onPointerDown={(event) => event.stopPropagation()}
                  onClick={(event) => {
                    event.stopPropagation()
                    deletePicked(pick)
                  }}
                >
                  <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round">
                    <path d="M6.5 6.5 17.5 17.5M17.5 6.5 6.5 17.5" />
                  </svg>
                </button>
              </>
            )
          })()
        : null}

      {/* 箭头 / 直线选中态（PixPin 同款）：两端白框方形端点手柄 + 中间圆形弯曲手柄（标注色 50% 混白），不加虚线框 */}
      {phase === 'done' && rect && pick != null
        ? (() => {
            const picked = opsRef.current[pick]
            if (!picked || picked.kind !== 'shape' || (picked.shape !== 'arrow' && picked.shape !== 'line')) return null
            const k = Math.max(0.001, scaleRef.current)
            const sx = rect.x + picked.x1 / k
            const sy = rect.y + picked.y1 / k
            const ex = rect.x + picked.x2 / k
            const ey = rect.y + picked.y2 / k
            const mid = arrowMid(picked.x1, picked.y1, picked.x2, picked.y2, picked.bend || 0)
            const mx = rect.x + mid.x / k
            const my = rect.y + mid.y / k
            return (
              <>
                <button
                  type="button"
                  className="cap-end-handle"
                  title="拖动改变起点"
                  style={{ left: sx - 5, top: sy - 5 }}
                  onPointerDown={(event) => beginEndDrag(event, pick, 'start')}
                  onPointerMove={moveEndDrag}
                  onPointerUp={endEndDrag}
                  onPointerCancel={endEndDrag}
                />
                <button
                  type="button"
                  className="cap-end-handle"
                  title="拖动改变终点"
                  style={{ left: ex - 5, top: ey - 5 }}
                  onPointerDown={(event) => beginEndDrag(event, pick, 'end')}
                  onPointerMove={moveEndDrag}
                  onPointerUp={endEndDrag}
                  onPointerCancel={endEndDrag}
                />
                <button
                  type="button"
                  className="cap-move-handle"
                  title="拖动弯曲"
                  style={{
                    left: mx - 7,
                    top: my - 7,
                    background: mixWithWhite(picked.color || '#ffffff', 0.5),
                  }}
                  onPointerDown={(event) => beginEndDrag(event, pick, 'bend')}
                  onPointerMove={moveEndDrag}
                  onPointerUp={endEndDrag}
                  onPointerCancel={endEndDrag}
                />
              </>
            )
          })()
        : null}

      {textDraft && rect
        ? (() => {
            const k = Math.max(0.001, scaleRef.current)
            const maxWidthCss = Math.max(40, rect.w - textDraft.x / k)
            const measured = measureTextWidth(textDraft.value, textSize, textBold, textItalic, maxWidthCss)
            const boxW = Math.min(maxWidthCss, Math.max(12, measured.width + 3))
            const boxH = Math.max(1, measured.lines.length) * textSize * 1.32 + 2
            return (
              <textarea
                ref={textElRef}
                className={`cap-text${textBg ? ' has-bg' : ''}`}
                autoFocus
                spellCheck={false}
                value={textDraft.value}
                style={{
                  left: rect.x + textDraft.x / k,
                  top: rect.y + textDraft.y / k,
                  width: boxW,
                  height: boxH,
                  caretColor: color,
                  fontSize: textSize,
                  fontWeight: textBold ? 700 : 400,
                  fontStyle: textItalic ? 'italic' : 'normal',
                  lineHeight: `${textSize * 1.32}px`,
                }}
                onChange={(event) => {
                  const next = { ...textDraft, value: event.target.value }
                  textDraftRef.current = next
                  draftRef.current = buildDraftTextOp(next)
                  setTextDraft(next)
                  redraw()
                }}
                onPointerDown={(event) => event.stopPropagation()}
                onBlur={() => {
                  if (performance.now() - textOpenedAt.current < 400) {
                    window.requestAnimationFrame(() => textElRef.current?.focus())
                    return
                  }
                  commitText()
                }}
                onKeyDown={(event) => {
                  event.stopPropagation()
                  // PixPin 习惯：Enter 换行，Esc / Ctrl+Enter 完成输入（文字保留）
                  if (event.key === 'Escape' || (event.key === 'Enter' && (event.ctrlKey || event.metaKey))) {
                    event.preventDefault()
                    commitText()
                  }
                }}
              />
            )
          })()
        : null}

      {phase === 'done' && rect && !scrollMode && !barHidden ? (
        <div
          className={`cap-bar ${subOpen ? 'is-colors' : ''} ${styleUp ? 'is-up' : ''}`}
          ref={barRef}
          style={{ left: barLeft, top: barTopFinal }}
          onPointerDown={(event) => event.stopPropagation()}
          onDoubleClick={(event) => event.stopPropagation()}
        >
          <div className="cap-sub">
            {tool === 'rect' || tool === 'ellipse' ? (
              <>
                <div className="cap-sub__shapes">
                  <button
                    className={`cap-sub__shape ${tool === 'rect' ? 'is-active' : ''}`}
                    title="矩形 (R)"
                    onClick={() => pickTool('rect', 'shape')}
                  >
                    <ToolIcon id="rect" />
                  </button>
                  <button
                    className={`cap-sub__shape ${tool === 'ellipse' ? 'is-active' : ''}`}
                    title="椭圆 (O)"
                    onClick={() => pickTool('ellipse', 'shape')}
                  >
                    <ToolIcon id="ellipse" />
                  </button>
                </div>
                <label className={`cap-check ${filled ? 'is-on' : ''}`}>
                  <input type="checkbox" checked={filled} onChange={toggleFill} />
                  填充
                </label>
              </>
            ) : null}
            {tool === 'arrow' || tool === 'line' ? (
              <button
                type="button"
                className={`cap-sub__shape cap-arrow-end ${arrowStarts ? 'is-active' : ''}`}
                title={arrowStarts ? '左端箭头：开（点击关闭）' : '左端箭头：关（点击打开）'}
                onClick={() => toggleArrowEnd('start')}
              >
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M5 12h14" />
                  <path d="M10 7.2 5 12l5 4.8" />
                </svg>
              </button>
            ) : null}
            {(tool === 'rect' || tool === 'ellipse' || tool === 'arrow' || tool === 'line') ? (
              <div className="cap-style-pop">
                <button
                  type="button"
                  className="cap-line-style"
                  title="线型"
                  onClick={() => setStyleMenu((open) => !open)}
                >
                  <LineSample dash={LINE_STYLES.find((item) => item.id === lineStyle)?.preview} />
                  <Caret />
                </button>
                {styleMenu ? (
                  <div className="cap-style-menu" onPointerDown={(event) => event.stopPropagation()}>
                    {LINE_STYLES.map((item) => (
                      <button
                        key={item.id}
                        type="button"
                        className={lineStyle === item.id ? 'is-on' : ''}
                        title={item.label}
                        onClick={() => pickLineStyle(item.id)}
                      >
                        <LineSample dash={item.preview} />
                      </button>
                    ))}
                  </div>
                ) : null}
              </div>
            ) : null}
            {tool === 'arrow' || tool === 'line' ? (
              <button
                type="button"
                className={`cap-sub__shape cap-arrow-end ${arrowEnds ? 'is-active' : ''}`}
                title={arrowEnds ? '右端箭头：开（点击关闭）' : '右端箭头：关（点击打开）'}
                onClick={() => toggleArrowEnd('end')}
              >
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M5 12h14" />
                  <path d="M14 7.2 19 12l-5 4.8" />
                </svg>
              </button>
            ) : null}
            {tool === 'highlight' ? (
              <>
                <div className="cap-sub__shapes" title="高亮形状">
                  <button
                    type="button"
                    className={`cap-sub__shape ${highlightForm === 'rect' ? 'is-active' : ''}`}
                    title="矩形高亮"
                    onClick={() => {
                      setHighlightForm('rect')
                      highlightFormRef.current = 'rect'
                      patchLastHighlight({ form: 'rect' })
                    }}
                  >
                    <ToolIcon id="rect" />
                  </button>
                  <button
                    type="button"
                    className={`cap-sub__shape ${highlightForm === 'ellipse' ? 'is-active' : ''}`}
                    title="椭圆高亮"
                    onClick={() => {
                      setHighlightForm('ellipse')
                      highlightFormRef.current = 'ellipse'
                      patchLastHighlight({ form: 'ellipse' })
                    }}
                  >
                    <ToolIcon id="ellipse" />
                  </button>
                </div>
                <span className="cap-sub__label">不透明度</span>
                <label className="cap-range-wrap" title="周围压暗的程度，滚轮也能调">
                  <input
                    className="cap-range"
                    type="range"
                    min={10}
                    max={100}
                    value={highlightAlpha}
                    style={{ ['--p' as string]: rangePct(highlightAlpha, 10, 100) }}
                    onPointerDown={(event) => event.stopPropagation()}
                    onChange={(event) => applyHighlightAlpha(Number(event.target.value))}
                  />
                </label>
                <span className="cap-num__read">{highlightAlpha}%</span>
                <label className={`cap-check ${highlightStroke ? 'is-on' : ''}`}>
                  <input
                    type="checkbox"
                    checked={highlightStroke}
                    onChange={() => {
                      const next = !highlightStroke
                      setHighlightStroke(next)
                      highlightStrokeRef.current = next
                      patchLastHighlight({
                        stroke: next,
                        width: Math.max(1, highlightStrokeWidthRef.current * scaleRef.current),
                        color: colorRef.current,
                      })
                    }}
                  />
                  描边
                </label>
                <label className={`cap-num ${highlightStroke ? '' : 'is-off'}`} title="描边宽度">
                  <input
                    type="number"
                    min={1}
                    max={12}
                    disabled={!highlightStroke}
                    value={highlightStrokeWidth}
                    onPointerDown={(event) => event.stopPropagation()}
                    onKeyDown={(event) => event.stopPropagation()}
                    onChange={(event) => {
                      const value = clamp(Math.round(Number(event.target.value) || 1), 1, 12)
                      setHighlightStrokeWidth(value)
                      highlightStrokeWidthRef.current = value
                      patchLastHighlight({ width: Math.max(1, value * scaleRef.current) })
                    }}
                  />
                </label>
              </>
            ) : tool === 'watermark' ? (
              <>
                <input
                  className="cap-input"
                  value={watermarkText}
                  placeholder="水印文字"
                  title="水印文字"
                  onChange={(event) => {
                    const next = event.target.value
                    setWatermarkText(next)
                    watermarkTextRef.current = next
                    patchLastWatermark({ text: next.trim() || '水印' })
                  }}
                  onPointerDown={(event) => event.stopPropagation()}
                  onKeyDown={(event) => event.stopPropagation()}
                />
                <span className="cap-sub__label">透明度</span>
                <label className="cap-range-wrap" title="水印透明度">
                  <input
                    className="cap-range"
                    type="range"
                    min={8}
                    max={60}
                    value={watermarkAlpha}
                    style={{ ['--p' as string]: rangePct(watermarkAlpha, 8, 60) }}
                    onPointerDown={(event) => event.stopPropagation()}
                    onChange={(event) => {
                      const next = Number(event.target.value)
                      setWatermarkAlpha(next)
                      watermarkAlphaRef.current = next
                      patchLastWatermark({ alpha: next / 100 })
                    }}
                  />
                </label>
                <span className="cap-num__read">{watermarkAlpha}%</span>
                <span className="cap-sub__label">字号</span>
                <label className="cap-range-wrap" title="水印字号">
                  <input
                    className="cap-range"
                    type="range"
                    min={18}
                    max={72}
                    value={watermarkSize}
                    style={{ ['--p' as string]: rangePct(watermarkSize, 18, 72) }}
                    onPointerDown={(event) => event.stopPropagation()}
                    onChange={(event) => {
                      const next = Number(event.target.value)
                      setWatermarkSize(next)
                      watermarkSizeRef.current = next
                      patchLastWatermark({ size: Math.max(16, next * scaleRef.current) })
                    }}
                  />
                </label>
                <span className="cap-num__read">{watermarkSize}</span>
              </>
            ) : tool === 'mosaic' || tool === 'blur' ? (
              <>
                <span className="cap-sub__label">强度</span>
                <label
                  className="cap-range-wrap"
                  title={tool === 'blur' ? '模糊半径' : '马赛克颗粒大小'}
                >
                  <input
                    className="cap-range"
                    type="range"
                    min={4}
                    max={30}
                    value={pixelStrength}
                    style={{ ['--p' as string]: rangePct(pixelStrength, 4, 30) }}
                    onPointerDown={(event) => event.stopPropagation()}
                    onChange={(event) => applyPixelStrength(Number(event.target.value))}
                  />
                </label>
                <span className="cap-num__read">{pixelStrength}</span>
              </>
            ) : null}
            {tool === 'highlight' || tool === 'mosaic' || tool === 'blur' || tool === 'watermark' ? null : (
              <label
                className={`cap-num ${tool === 'text' || tool === 'step' ? '' : 'cap-num--icon'}`}
                title={tool === 'text' ? '字号' : tool === 'step' ? '序号大小' : '线宽，滚轮也能调'}
                onPointerEnter={(event) => queueRangeTip('width', event.currentTarget)}
                onPointerLeave={cancelRangeTip}
              >
                {tool === 'text' || tool === 'step' ? null : (
                  <span className="cap-width-icon" aria-hidden="true">
                    <i />
                    <i />
                    <i />
                  </span>
                )}
                <input
                  type="number"
                  min={tool === 'text' || tool === 'step' ? 12 : 1}
                  max={tool === 'text' || tool === 'step' ? 72 : 24}
                  value={tool === 'text' ? textSize : tool === 'step' ? stepSize : lineWidth}
                  onPointerDown={(event) => event.stopPropagation()}
                  onKeyDown={(event) => event.stopPropagation()}
                  onChange={(event) => {
                    const value = Number(event.target.value)
                    if (!Number.isFinite(value)) return
                    if (tool === 'text') {
                      const next = clamp(Math.round(value), 12, 72)
                      setTextSize(next)
                      textSizeRef.current = next
                      if (!textDraftRef.current) patchLastText({ size: Math.max(16, next * scaleRef.current) })
                    } else if (tool === 'step') applyStepSize(value)
                    else applyWidthValue(value)
                  }}
                />
              </label>
            )}
            {tool === 'text' ? (
              <div className="cap-sub__shapes cap-text-styles" title="文字样式">
                <button
                  type="button"
                  className={`cap-sub__shape cap-text-style ${textBold ? 'is-active' : ''}`}
                  title="加粗"
                  onClick={() => {
                    const next = !textBold
                    setTextBold(next)
                    textBoldRef.current = next
                    if (!textDraftRef.current) patchLastText({ bold: next })
                  }}
                >
                  B
                </button>
                <button
                  type="button"
                  className={`cap-sub__shape cap-text-style is-italic ${textItalic ? 'is-active' : ''}`}
                  title="斜体"
                  onClick={() => {
                    const next = !textItalic
                    setTextItalic(next)
                    textItalicRef.current = next
                    if (!textDraftRef.current) patchLastText({ italic: next })
                  }}
                >
                  I
                </button>
                <button
                  type="button"
                  className={`cap-sub__shape cap-text-effect ${textStroke ? 'is-active' : ''}`}
                  title="文字描边（悬停调宽度和颜色）"
                  onClick={() => {
                    const next = !textStroke
                    setTextStroke(next)
                    textStrokeRef.current = next
                    setTextPop('stroke')
                    if (!textDraftRef.current) {
                      patchLastText({
                        strokeWidth: next ? Math.max(1, textStrokeWidth * scaleRef.current) : 0,
                        strokeColor: textStrokeColor,
                      })
                    }
                  }}
                  onPointerEnter={() => {
                    if (textPopTimer.current) window.clearTimeout(textPopTimer.current)
                    setTextPop('stroke')
                  }}
                  onPointerLeave={scheduleTextPopClose}
                >
                  <span className="cap-stroke-icon" aria-hidden="true">A</span>
                </button>
                <button
                  type="button"
                  className={`cap-sub__shape cap-text-effect ${textBg ? 'is-active' : ''}`}
                  title="文字背景（悬停调透明度/圆角/内边距/颜色）"
                  onClick={() => {
                    const next = !textBg
                    setTextBg(next)
                    textBgRef.current = next
                    setTextPop('bg')
                    if (!textDraftRef.current) {
                      patchLastText({
                        bg: next
                          ? {
                              color: textBgColor,
                              alpha: textBgAlpha / 100,
                              radius: textBgRadius * scaleRef.current,
                              padding: textBgPadding * scaleRef.current,
                            }
                          : null,
                      })
                    }
                  }}
                  onPointerEnter={() => {
                    if (textPopTimer.current) window.clearTimeout(textPopTimer.current)
                    setTextPop('bg')
                  }}
                  onPointerLeave={scheduleTextPopClose}
                >
                  <span className="cap-bg-icon" aria-hidden="true" />
                </button>
                {textPop === 'stroke' ? (
                  <div
                    className={`cap-text-pop${textPopUp ? ' is-up' : ''}`}
                    onPointerDown={(event) => event.stopPropagation()}
                    onPointerEnter={() => {
                      if (textPopTimer.current) window.clearTimeout(textPopTimer.current)
                    }}
                    onPointerLeave={scheduleTextPopClose}
                  >
                    <div className="cap-text-pop__row">
                      <span>描边大小</span>
                      <input
                        className="cap-range"
                        type="range"
                        min={1}
                        max={10}
                        value={textStrokeWidth}
                        style={{ ['--p' as string]: rangePct(textStrokeWidth, 1, 10) }}
                        onChange={(event) => {
                          const next = clamp(Number(event.target.value) || 1, 1, 10)
                          setTextStrokeWidth(next)
                          textStrokeWidthRef.current = next
                          if (!textDraftRef.current && textStroke) {
                            patchLastText({ strokeWidth: Math.max(1, next * scaleRef.current), strokeColor: textStrokeColor })
                          }
                        }}
                      />
                      <span className="cap-text-pop__val">{textStrokeWidth}</span>
                    </div>
                    <div className="cap-text-pop__row">
                      <span>描边颜色</span>
                      <div className="cap-text-pop__colors">
                        {['#000000', '#FFFFFF', '#3388FF', '#D84A2F', '#E3C363', '#6AAC61'].map((item) => (
                          <button
                            key={item}
                            type="button"
                            className={`cap-text-pop__swatch ${textStrokeColor.toLowerCase() === item.toLowerCase() ? 'is-active' : ''}`}
                            style={{ backgroundColor: item }}
                            title={item}
                            onClick={() => {
                              setTextStrokeColor(item)
                              textStrokeColorRef.current = item
                              if (!textStroke) {
                                setTextStroke(true)
                                textStrokeRef.current = true
                              }
                              if (!textDraftRef.current) {
                                patchLastText({
                                  strokeWidth: Math.max(1, textStrokeWidth * scaleRef.current),
                                  strokeColor: item,
                                })
                              }
                            }}
                          />
                        ))}
                      </div>
                    </div>
                  </div>
                ) : null}
                {textPop === 'bg' ? (
                  <div
                    className={`cap-text-pop${textPopUp ? ' is-up' : ''}`}
                    onPointerDown={(event) => event.stopPropagation()}
                    onPointerEnter={() => {
                      if (textPopTimer.current) window.clearTimeout(textPopTimer.current)
                    }}
                    onPointerLeave={scheduleTextPopClose}
                  >
                    <div className="cap-text-pop__row">
                      <span>不透明度</span>
                      <input
                        className="cap-range"
                        type="range"
                        min={5}
                        max={100}
                        value={textBgAlpha}
                        style={{ ['--p' as string]: rangePct(textBgAlpha, 5, 100) }}
                        onChange={(event) => {
                          const next = clamp(Number(event.target.value) || 5, 5, 100)
                          setTextBgAlpha(next)
                          textBgAlphaRef.current = next
                          if (!textDraftRef.current && textBg) {
                            patchLastText({
                              bg: {
                                color: textBgColor,
                                alpha: next / 100,
                                radius: textBgRadius * scaleRef.current,
                                padding: textBgPadding * scaleRef.current,
                              },
                            })
                          }
                        }}
                      />
                      <span className="cap-text-pop__val">{textBgAlpha}%</span>
                    </div>
                    <div className="cap-text-pop__row">
                      <span>圆角</span>
                      <input
                        className="cap-range"
                        type="range"
                        min={0}
                        max={30}
                        value={textBgRadius}
                        style={{ ['--p' as string]: rangePct(textBgRadius, 0, 30) }}
                        onChange={(event) => {
                          const next = clamp(Number(event.target.value) || 0, 0, 30)
                          setTextBgRadius(next)
                          textBgRadiusRef.current = next
                          if (!textDraftRef.current && textBg) {
                            patchLastText({
                              bg: {
                                color: textBgColor,
                                alpha: textBgAlpha / 100,
                                radius: next * scaleRef.current,
                                padding: textBgPadding * scaleRef.current,
                              },
                            })
                          }
                        }}
                      />
                      <span className="cap-text-pop__val">{textBgRadius}</span>
                    </div>
                    <div className="cap-text-pop__row">
                      <span>内边距</span>
                      <input
                        className="cap-range"
                        type="range"
                        min={0}
                        max={30}
                        value={textBgPadding}
                        style={{ ['--p' as string]: rangePct(textBgPadding, 0, 30) }}
                        onChange={(event) => {
                          const next = clamp(Number(event.target.value) || 0, 0, 30)
                          setTextBgPadding(next)
                          textBgPaddingRef.current = next
                          if (!textDraftRef.current && textBg) {
                            patchLastText({
                              bg: {
                                color: textBgColor,
                                alpha: textBgAlpha / 100,
                                radius: textBgRadius * scaleRef.current,
                                padding: next * scaleRef.current,
                              },
                            })
                          }
                        }}
                      />
                      <span className="cap-text-pop__val">{textBgPadding}</span>
                    </div>
                    <div className="cap-text-pop__row">
                      <span>背景颜色</span>
                      <div className="cap-text-pop__colors">
                        {['#000000', '#191919', '#FFFFFF', '#3388FF', '#D84A2F', '#E3C363'].map((item) => (
                          <button
                            key={item}
                            type="button"
                            className={`cap-text-pop__swatch ${textBgColor.toLowerCase() === item.toLowerCase() ? 'is-active' : ''}`}
                            style={{ backgroundColor: item }}
                            title={item}
                            onClick={() => {
                              setTextBgColor(item)
                              textBgColorRef.current = item
                              if (!textBg) {
                                setTextBg(true)
                                textBgRef.current = true
                              }
                              if (!textDraftRef.current) {
                                patchLastText({
                                  bg: {
                                    color: item,
                                    alpha: textBgAlpha / 100,
                                    radius: textBgRadius * scaleRef.current,
                                    padding: textBgPadding * scaleRef.current,
                                  },
                                })
                              }
                            }}
                          />
                        ))}
                      </div>
                    </div>
                  </div>
                ) : null}
              </div>
            ) : null}
            {tool === 'rect' ? (
              <label
                className="cap-num cap-num--icon"
                title="圆角，滚轮也能调"
                onPointerEnter={(event) => queueRangeTip('corner', event.currentTarget)}
                onPointerLeave={cancelRangeTip}
              >
                <span className="cap-corner-icon" aria-hidden="true" />
                <input
                  type="number"
                  min={0}
                  max={80}
                  value={corner}
                  onPointerDown={(event) => event.stopPropagation()}
                  onKeyDown={(event) => event.stopPropagation()}
                  onChange={(event) => applyCorner(Number(event.target.value))}
                />
              </label>
            ) : null}
            {tool === 'magnifier' ? (
              <button
                className="cap-sub__fill"
                title="放大倍数，滚轮也能调"
                onClick={() => setMagnifierZoom((value) => (value >= 6 ? 2 : value + 1))}
              >
                {magnifierZoom}×
              </button>
            ) : null}
            {tool === 'highlight' && !highlightStroke ? null : <div className="cap-sub__div" />}
            {tool === 'highlight' && !highlightStroke ? null : (
            <div className="cap-bar__colors">
              {/* PixPin 布局：彩虹渐变（当前/自选色）在最前，后面才是固定色板 */}
              <button
                type="button"
                className={`cap-color cap-color--pick ${COLORS.some((item) => item.toLowerCase() === color.toLowerCase()) ? '' : 'is-active'}`}
                style={{ ['--cur' as string]: color }}
                title="自选颜色"
                onClick={() => colorInputRef.current?.click()}
              />
              {COLORS.map((item) => (
                <button
                  key={item}
                  className={`cap-color ${color.toLowerCase() === item.toLowerCase() ? 'is-active' : ''}`}
                  style={{ backgroundColor: item, ['--swatch' as string]: item }}
                  title={item}
                  onClick={() => {
                    setColor(item)
                    colorRef.current = item
                    if (tool === 'highlight' && highlightStrokeRef.current) patchLastHighlight({ color: item, stroke: true })
                    else if (tool === 'watermark') patchLastWatermark({ color: item })
                    else patchOpColor(item)
                  }}
                />
              ))}
              <input
                ref={colorInputRef}
                className="cap-color__input"
                type="color"
                value={/^#[0-9a-fA-F]{6}$/.test(color) ? color : '#D84A2F'}
                onPointerDown={(event) => event.stopPropagation()}
                onChange={(event) => {
                  setColor(event.target.value)
                  colorRef.current = event.target.value
                  if (tool === 'highlight' && highlightStrokeRef.current) patchLastHighlight({ color: event.target.value, stroke: true })
                  else if (tool === 'watermark') patchLastWatermark({ color: event.target.value })
                  else patchOpColor(event.target.value)
                }}
              />
            </div>
            )}
            {tool === 'sticker' ? (
              <div className="cap-sub__stickers">
                {STICKERS.map((item) => (
                  <button
                    key={item}
                    className={emoji === item ? 'is-active' : ''}
                    onClick={() => setEmoji(item)}
                  >
                    {item}
                  </button>
                ))}
              </div>
            ) : null}
            {rangeTip &&
            (rangeTip.kind === 'corner' ||
              (tool !== null &&
                tool !== 'highlight' &&
                tool !== 'mosaic' &&
                tool !== 'blur' &&
                tool !== 'watermark')) ? (
              <div
                className="cap-range-pop"
                style={{ left: Math.max(-4, rangeTip.left - 10) }}
                onPointerDown={(event) => event.stopPropagation()}
                onPointerEnter={keepRangeTip}
                onPointerLeave={cancelRangeTip}
              >
                <div className="cap-range-pop__row">
                  <span className="cap-range-pop__label">
                    {rangeTip.kind === 'corner'
                      ? '圆角'
                      : tool === 'text'
                        ? '字号'
                        : tool === 'step'
                          ? '序号大小'
                          : '线宽'}
                  </span>
                  <input
                    className="cap-range"
                    type="range"
                    min={rangeTip.kind === 'corner' ? 0 : tool === 'text' || tool === 'step' ? 12 : 1}
                    max={rangeTip.kind === 'corner' ? 80 : tool === 'text' || tool === 'step' ? 72 : 24}
                    value={
                      rangeTip.kind === 'corner'
                        ? corner
                        : tool === 'text'
                          ? textSize
                          : tool === 'step'
                            ? stepSize
                            : lineWidth
                    }
                    style={{
                      ['--p' as string]: rangePct(
                        rangeTip.kind === 'corner'
                          ? corner
                          : tool === 'text'
                            ? textSize
                            : tool === 'step'
                              ? stepSize
                              : lineWidth,
                        rangeTip.kind === 'corner' ? 0 : tool === 'text' || tool === 'step' ? 12 : 1,
                        rangeTip.kind === 'corner' ? 80 : tool === 'text' || tool === 'step' ? 72 : 24
                      ),
                    }}
                    onPointerDown={(event) => event.stopPropagation()}
                    onChange={(event) => {
                      const value = Number(event.target.value)
                      if (rangeTip.kind === 'corner') applyCorner(value)
                      else if (tool === 'text') setTextSize(value)
                      else if (tool === 'step') applyStepSize(value)
                      else applyWidthValue(value)
                    }}
                  />
                  <span className="cap-range-pop__value">
                    {rangeTip.kind === 'corner'
                      ? corner
                      : tool === 'text'
                        ? textSize
                        : tool === 'step'
                          ? stepSize
                          : lineWidth}
                  </span>
                </div>
                <div className="cap-range-pop__hint">也可以用滚轮调整。</div>
              </div>
            ) : null}
          </div>
          <div className="cap-bar__row">
            <button className="cap-grip" title="拖动工具条" onPointerDown={onBarGripDown}>
              <i />
              <i />
              <i />
              <i />
              <i />
              <i />
            </button>
            {GROUPS.slice(0, 4).map((group) => {
              const variants = group.variants.filter((variant) => !moreTools.includes(variant.id))
              if (!variants.length) return null
              const current = variants.find((variant) => variant.id === lastVariant[group.id]) || variants[0]
              const active = group.variants.some((variant) => variant.id === tool)
              const shapeLabel = current.id === 'highlight' ? '高亮' : '几何'
              const buttonLabel = group.id === 'shape' ? shapeLabel : current.label
              return (
                <div className="cap-group" key={group.id}>
                  <button
                    className={`cap-tool ${active ? 'is-active' : ''}`}
                    title={`${buttonLabel}${group.id === 'shape' ? '' : current.key ? ` (${current.key})` : ''}`}
                    onClick={() => pickTool(lastVariant[group.id], group.id)}
                  >
                    <ToolIcon id={group.id === 'shape' && current.id !== 'highlight' ? geometryShape : current.id} />
                  </button>
                  <button
                    className={`cap-caret ${openMenu === group.id ? 'is-open' : ''}`}
                    title={`${buttonLabel}选项`}
                    onClick={() => {
                      setShowHistory(false)
                      setOpenMenu((value) => (value === group.id ? null : group.id))
                    }}
                  >
                    <Caret />
                  </button>
                  {openMenu === group.id ? (
                    <div className="cap-menu">
                      {group.id === 'shape' ? (
                        <>
                          <button
                            type="button"
                            className={tool === 'rect' || tool === 'ellipse' ? 'is-on' : ''}
                            onClick={() => pickTool(geometryShape, 'shape')}
                          >
                            <span className="cap-menu__label">
                              <ToolIcon id={geometryShape} />
                              几何
                            </span>
                            <span className="cap-menu__right">
                              {tool === 'rect' || tool === 'ellipse' ? <ActIcon name="check" /> : null}
                            </span>
                          </button>
                          <button
                            type="button"
                            className={tool === 'highlight' ? 'is-on' : ''}
                            onClick={() => pickTool('highlight', 'shape')}
                          >
                            <span className="cap-menu__label">
                              <ToolIcon id="highlight" />
                              高亮
                            </span>
                            <span className="cap-menu__right">
                              {tool === 'highlight' ? <ActIcon name="check" /> : null}
                            </span>
                          </button>
                        </>
                      ) : (
                        group.variants.map((variant) => (
                          <button
                            key={variant.id}
                            className={tool === variant.id ? 'is-on' : ''}
                            onClick={() => pickTool(variant.id, group.id)}
                          >
                            <span className="cap-menu__label">
                              <ToolIcon id={variant.id} />
                              {variant.label}
                            </span>
                            <span className="cap-menu__right">
                              {variant.key ? <kbd>{variant.key}</kbd> : null}
                              {tool === variant.id ? <ActIcon name="check" /> : null}
                            </span>
                          </button>
                        ))
                      )}
                    </div>
                  ) : null}
                </div>
              )
            })}
            <button
              className={`cap-tool ${tool === 'step' ? 'is-active' : ''}`}
              title="序号 (N)"
              onClick={() => pickTool('step')}
            >
              <ToolIcon id="step" />
            </button>
            {(() => {
              const group = GROUPS[4]
              const variants = group.variants.filter((variant) => !moreTools.includes(variant.id))
              if (!variants.length) return null
              const current = variants.find((variant) => variant.id === lastVariant[group.id]) || variants[0]
              const active = group.variants.some((variant) => variant.id === tool)
              return (
                <div className="cap-group">
                  <button
                    className={`cap-tool ${active ? 'is-active' : ''}`}
                    title={`${current.label}${current.key ? ` (${current.key})` : ''}`}
                    onClick={() => pickTool(lastVariant[group.id], group.id)}
                  >
                    <ToolIcon id={current.id} />
                  </button>
                  <button
                    className={`cap-caret ${openMenu === group.id ? 'is-open' : ''}`}
                    title={`${current.label}选项`}
                    onClick={() => {
                      setShowHistory(false)
                      setOpenMenu((value) => (value === group.id ? null : group.id))
                    }}
                  >
                    <Caret />
                  </button>
                  {openMenu === group.id ? (
                    <div className="cap-menu">
                      {group.variants.map((variant) => (
                        <button
                          key={variant.id}
                          className={tool === variant.id ? 'is-on' : ''}
                          onClick={() => pickTool(variant.id, group.id)}
                        >
                          <span className="cap-menu__label">
                            <ToolIcon id={variant.id} />
                            {variant.label}
                          </span>
                          <span className="cap-menu__right">
                            {variant.key ? <kbd>{variant.key}</kbd> : null}
                            {tool === variant.id ? <ActIcon name="check" /> : null}
                          </span>
                        </button>
                      ))}
                    </div>
                  ) : null}
                </div>
              )
            })()}
            <div className="cap-bar__sep" />
            <button className="cap-tool" title="撤销 (Ctrl+Z)" disabled={!canUndo} onClick={undo}>
              <ActIcon name="undo" />
            </button>
            <button className="cap-tool" title="重做 (Ctrl+Y)" disabled={!canRedo} onClick={redo}>
              <ActIcon name="redo" />
            </button>
            <div className="cap-bar__sep" />
            <button
              className="cap-tool"
              title="长截图：滚动并自动拼接 (L)"
              onClick={() => void enterScroll()}
            >
              <ActIcon name="longshot" />
            </button>
            <button
              className="cap-tool"
              title="录屏：区域、麦克风、系统声音，可存视频或动图"
              onClick={() => void doRecord()}
            >
              <ActIcon name="record" />
            </button>
            <button className="cap-tool" title="识别文字 (Shift+C 识别并复制)" onClick={() => void doOcr()}>
              <ActIcon name="ocr" />
            </button>
            <button className="cap-tool" title="贴图 (Ctrl+T)" onClick={() => void doPin()}>
              <ActIcon name="pin" />
            </button>
            <button className="cap-tool" title="保存 (Ctrl+S)" onClick={() => void doSaveAs()}>
              <ActIcon name="save" />
            </button>
            <button className="cap-tool is-close" title="取消 (Esc)" onClick={() => { void window.m?.app.log?.('close: button'); void cap?.close() }}>
              <ActIcon name="close" />
            </button>
            <button className="cap-tool cap-tool--primary" title="复制 (Ctrl+C / Enter)" onClick={() => void doCopy()}>
              <ActIcon name="copy" />
            </button>
            <div className="cap-group cap-group--more">
              <button
                type="button"
                className={`cap-tool cap-tool--more ${openMenu === 'more' ? 'is-active is-open' : ''}`}
                title="更多"
                aria-expanded={openMenu === 'more'}
                onClick={() => {
                  setShowHistory(false)
                  setOpenMenu((value) => (value === 'more' ? null : 'more'))
                }}
              >
                <ActIcon name="more" />
              </button>
              {openMenu === 'more' ? (
                <div className="cap-menu cap-menu--more cap-menu--drop is-right">
                  <button onClick={() => { setOpenMenu(null); setGuides((value) => !value) }}>
                    <span className="cap-menu__label">辅助线</span>
                    <kbd>Alt</kbd>
                  </button>
                  <button onClick={() => { setOpenMenu(null); toggleHideCursor() }}>
                    <span className="cap-menu__label">{hideCursor ? '显示截图中的鼠标' : '隐藏截图中的鼠标'}</span>
                  </button>
                  {GROUPS.flatMap((group) => group.variants)
                    .filter((variant) => moreTools.includes(variant.id))
                    .map((variant) => (
                      <button key={variant.id} onClick={() => { setOpenMenu(null); pickTool(variant.id, GROUPS.find((group) => group.variants.some((item) => item.id === variant.id))?.id) }}>
                        <span className="cap-menu__label">
                          <ToolIcon id={variant.id} />
                          {variant.label}
                        </span>
                      </button>
                    ))}
                  <button
                    onClick={() => {
                      const all = GROUPS.flatMap((group) => group.variants.map((variant) => variant.id))
                      const next = moreTools.length ? [] : all.filter((id) => !['rect', 'pen', 'arrow', 'text', 'mosaic'].includes(id))
                      setMoreTools(next)
                      void window.m?.settings.set({ captureToolMore: next })
                      setOpenMenu(null)
                      setHint(next.length ? '次要工具已收进更多' : '工具已全部放回工具条')
                    }}
                  >
                    <span className="cap-menu__label">{moreTools.length ? '工具放回工具条' : '次要工具收进更多'}</span>
                  </button>
                  <button disabled={!canRedo} onClick={() => { setOpenMenu(null); redo() }}>
                    <span className="cap-menu__label">重做</span>
                    <kbd>Ctrl+Y</kbd>
                  </button>
                  <button disabled={!opsRef.current.length} onClick={() => { setOpenMenu(null); clearAll() }}>
                    <span className="cap-menu__label">清除全部标注</span>
                    <kbd>Ctrl+Shift+Z</kbd>
                  </button>
                  <button
                    onClick={async () => {
                      setOpenMenu(null)
                      setHistory((await cap?.history()) || [])
                      setShowHistory(true)
                    }}
                  >
                    <span className="cap-menu__label">截图历史</span>
                  </button>
                  <button onClick={() => void doInsert()}>
                    <span className="cap-menu__label">插入当前文档</span>
                  </button>
                  <button onClick={() => { setOpenMenu(null); setShowKeys((value) => !value) }}>
                    <span className="cap-menu__label">快捷键提示</span>
                    <kbd>F1</kbd>
                  </button>
                  <button onClick={() => { setOpenMenu(null); void quickSave() }}>
                    <span className="cap-menu__label">快速保存到上次目录</span>
                    <kbd>Ctrl+Shift+S</kbd>
                  </button>
                </div>
              ) : null}
            </div>
          </div>

          {showHistory ? (
            <div className="cap-history" onPointerDown={(event) => event.stopPropagation()}>
              {history.length ? (
                history.map((item) => (
                  <div className="cap-history__item" key={item.id}>
                    <img src={item.thumb} alt="" />
                    <div className="cap-history__meta">
                      <span>
                        {item.width} × {item.height}
                      </span>
                      <span>{new Date(item.at).toLocaleString('zh-CN', { hour12: false })}</span>
                    </div>
                    <div className="cap-history__acts">
                      <button
                        onClick={() => {
                          void (async () => {
                            const dataUrl = await cap?.historyCopy(item.id)
                            const ok = dataUrl ? await copyImageToClipboard(dataUrl) : false
                            setHint(ok ? '已复制到剪贴板' : '复制失败，请再试一次')
                          })()
                        }}
                      >
                        复制
                      </button>
                      <button
                        onClick={() => {
                          setShowHistory(false)
                          void (async () => {
                            const pinId = await cap?.historyPin(item.id).catch(() => null)
                            if (!pinId) {
                              setHint('贴图失败，请再试一次')
                              return
                            }
                            resetSelection()
                            void window.m?.app.log?.('close: historyPin')
                            await cap?.close()
                          })()
                        }}
                      >
                        贴图
                      </button>
                      <button
                        onClick={async () => {
                          const path = await cap?.historySave(item.id)
                          if (path) setHint('已保存')
                        }}
                      >
                        保存
                      </button>
                      <button
                        onClick={async () => {
                          await cap?.historyRemove(item.id)
                          setHistory((await cap?.history()) || [])
                        }}
                      >
                        删除
                      </button>
                    </div>
                  </div>
                ))
              ) : (
                <div className="cap-history__empty">还没有截图记录</div>
              )}
            </div>
          ) : null}
        </div>
      ) : null}

      {showKeyCard ? (
        <div className="cap-keys" style={{ left: keyLeft, top: keyTop }}>
          {keyTips.map((tip) => (
            <div className="cap-keys__row" key={tip.label}>
              <span className="cap-keys__caps">
                <kbd>{tip.caps.join(' / ')}</kbd>
              </span>
              <span>{tip.label}</span>
            </div>
          ))}
        </div>
      ) : null}

      {historyBrowse ? (
        <div className="cap-history-badge">
          历史截图 {historyBrowse.index + 1}/{historyBrowse.total}
          <span>, 更早 · . 更新 · Esc 返回</span>
        </div>
      ) : null}
      {busy ? <div className="cap-busy">{busy}</div> : null}
      {hint && !subOpen ? <div className="cap-toast">{hint}</div> : null}

      {saveOpen ? (
        <div className="cap-save" onPointerDown={(event) => event.stopPropagation()}>
          <div className="cap-save__head">
            <span className="cap-save__title">保存截图</span>
            <button className="cap-save__x" onClick={closeSavePanel} title="关闭 (Esc)">
              ✕
            </button>
          </div>
          <div className="cap-save__body">
            <div className="cap-save__preview">
              <img src={savePreview} alt="" />
              <div className="cap-save__size">
                {saveInfo ? `${Math.round(saveInfo.width * saveScale / 100)} × ${Math.round(saveInfo.height * saveScale / 100)} px` : ''}
              </div>
            </div>
            <div className="cap-save__form">
              <label className="cap-save__field">
                <span>保存位置</span>
                <input value={saveDir} onChange={(event) => setSaveDir(event.target.value)} placeholder="文件夹路径" />
              </label>
              <label className="cap-save__field">
                <span>文件名</span>
                <div className="cap-save__name">
                  <input value={saveName} onChange={(event) => setSaveName(event.target.value)} />
                  <select value={saveFormat} onChange={(event) => setSaveFormat(event.target.value as 'png' | 'jpg' | 'webp')}>
                    <option value="png">.png</option>
                    <option value="jpg">.jpg</option>
                    <option value="webp">.webp</option>
                  </select>
                </div>
              </label>
              <div className="cap-save__field">
                <span>缩放</span>
                <div className="cap-save__row">
                  <input
                    type="range"
                    min={10}
                    max={200}
                    step={5}
                    value={saveScale}
                    onChange={(event) => setSaveScale(Number(event.target.value))}
                  />
                  <span className="cap-save__val">{saveScale}%</span>
                  <button
                    className={`cap-save__btn ${saveLockRatio ? 'is-on' : ''}`}
                    onClick={() => setSaveLockRatio((value) => !value)}
                    title="锁定比例"
                  >
                    锁定比例
                  </button>
                </div>
              </div>
              <div className="cap-save__field">
                <span>质量</span>
                <div className="cap-save__row">
                  <input
                    type="range"
                    min={40}
                    max={100}
                    value={saveQuality}
                    disabled={saveFormat === 'png'}
                    onChange={(event) => setSaveQuality(Number(event.target.value))}
                  />
                  <span className="cap-save__val">{saveFormat === 'png' ? '无损' : saveQuality}</span>
                </div>
              </div>
              <div className="cap-save__note">
                {saveFormat === 'png'
                  ? 'PNG 无损，适合截图和文字'
                  : saveFormat === 'jpg'
                    ? 'JPG 有损，体积小，不支持透明'
                    : 'WebP 体积更小，支持透明'}
              </div>
            </div>
          </div>
          <div className="cap-save__foot">
            <button className="cap-save__link" onClick={() => void useSystemSave()}>
              使用系统保存对话框
            </button>
            <div className="cap-save__actions">
              <button className="cap-save__cancel" onClick={closeSavePanel}>取消</button>
              <button className="cap-save__ok" onClick={() => void commitSave()} disabled={saveBusy}>
                {saveBusy ? '保存中…' : '保存'}
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {ocrText !== null ? (
        <div className="cap-ocr" onPointerDown={(event) => event.stopPropagation()}>
          <div className="cap-ocr__head">
            <span>识别结果</span>
            <button onClick={() => setOcrText(null)}>关闭</button>
          </div>
          <div className="cap-ocr__page">
            {ocrLines.length ? (
              <div
                className="cap-ocr__sheet"
                style={{
                  width: Math.max(320, Math.max(...ocrLines.map((line) => line.x + line.w)) - Math.min(...ocrLines.map((line) => line.x)) + 56),
                  height: Math.max(180, Math.max(...ocrLines.map((line) => line.y + line.h)) - Math.min(...ocrLines.map((line) => line.y)) + 56),
                }}
              >
                {ocrLines.map((line, index) => (
                  <div
                    key={index}
                    className="cap-ocr__line"
                    style={{
                      left: line.x - Math.min(...ocrLines.map((item) => item.x)) + 28,
                      top: line.y - Math.min(...ocrLines.map((item) => item.y)) + 28,
                      fontSize: Math.max(13, Math.round(line.h * 0.78)),
                      lineHeight: `${Math.max(16, Math.round(line.h))}px`,
                    }}
                  >
                    {line.text}
                  </div>
                ))}
              </div>
            ) : (
              <pre className="cap-ocr__plain">{ocrText}</pre>
            )}
          </div>
          <div className="cap-ocr__actions">
            <button
              onClick={() => {
                void cap?.copy(safeOutputDataUrl())
              }}
            >
              复制图片
            </button>
            <button
              onClick={() => {
                if (!ocrText) return
                void cap?.copyText(ocrText)
              }}
            >
              复制文字
            </button>
            <button
              className="is-primary"
              onClick={() => {
                if (ocrText) void cap?.insertText(ocrText)
              }}
            >
              插入文档
            </button>
          </div>
        </div>
      ) : null}

    </div>
  )
}

function loadImage(src: string) {
  return new Promise<HTMLImageElement>((resolve, reject) => {
    const image = new Image()
    image.onload = () => resolve(image)
    image.onerror = () => reject(new Error('图片载入失败'))
    image.src = src
  })
}