import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { CaptureDecor, CaptureDisplay, CaptureHistoryItem, CaptureSession } from '../types'
import { COLORS, renderOps, type Op, type Tool } from './draw'
import { copyImageToClipboard } from './clipboard'

type Phase = 'idle' | 'drag' | 'done'

interface Rect {
  x: number
  y: number
  w: number
  h: number
}

type GroupId = 'shape' | 'pen' | 'arrow' | 'text' | 'mosaic'

const GROUPS: { id: GroupId; variants: { id: Tool; label: string; key: string }[] }[] = [
  {
    id: 'shape',
    variants: [
      { id: 'rect', label: '矩形', key: 'R' },
      { id: 'ellipse', label: '椭圆', key: 'O' },
      { id: 'highlight', label: '高亮', key: '' },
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
      { id: 'line', label: '直线', key: '' },
      { id: 'poly', label: '折线', key: '' },
      { id: 'magnifier', label: '放大镜', key: 'G' },
      { id: 'spotlight', label: '聚光', key: '' },
      { id: 'ruler', label: '标尺', key: '' },
    ],
  },
  {
    id: 'text',
    variants: [
      { id: 'text', label: '文字', key: 'T' },
      { id: 'watermark', label: '水印', key: '' },
      { id: 'sticker', label: '贴纸', key: 'E' },
    ],
  },
  {
    id: 'mosaic',
    variants: [
      { id: 'mosaic', label: '马赛克', key: 'M' },
      { id: 'blur', label: '模糊', key: 'B' },
      { id: 'automosaic', label: '自动马赛克', key: '' },
      { id: 'eraser', label: '橡皮擦', key: '' },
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

/** 这些工具支持滚轮调粗细 */
const WHEEL_WIDTH_TOOLS = new Set<Tool>(['rect', 'ellipse', 'arrow', 'line', 'pen', 'marker', 'text', 'step'])

function clamp(value: number, min: number, max: number) {
  return Math.min(max, Math.max(min, value))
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

function loadDisplayImages(displays: CaptureDisplay[], images: Map<number, HTMLImageElement>) {
  return Promise.all(
    displays.map(
      (display) =>
        new Promise<void>((resolve) => {
          if (!display.image) {
            resolve()
            return
          }
          const image = new Image()
          image.onload = () => {
            images.set(display.id, image)
            resolve()
          }
          image.onerror = () => resolve()
          image.src = display.image
        })
    )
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
    return distToSegment(x, y, op.x1, op.y1, op.x2, op.y2) <= tol + op.width
  }
  if (op.kind === 'pen' || op.kind === 'poly') {
    return op.points.some(([px, py]) => Math.hypot(px - x, py - y) <= tol + ('width' in op ? op.width : 4))
  }
  if (op.kind === 'watermark') return true
  if (op.kind === 'text') {
    const w = Math.max(...op.lines.map((line) => line.length)) * op.size * 0.62
    const h = op.lines.length * op.size * 1.32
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

function ToolIcon({ id }: { id: Tool | 'eraser' }) {
  const common = {
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 1.7,
    strokeLinecap: 'round' as const,
    strokeLinejoin: 'round' as const,
  }
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" {...common}>
      {id === 'rect' ? <rect x="4" y="5" width="16" height="14" rx="2" /> : null}
      {id === 'ellipse' ? <ellipse cx="12" cy="12" rx="8" ry="6.4" /> : null}
      {id === 'arrow' ? (
        <>
          <path d="M5 19 19 5" />
          <path d="M10.5 5H19v8.5" />
        </>
      ) : null}
      {id === 'line' ? <path d="M5 19 19 5" /> : null}
      {id === 'poly' ? <path d="M4 16 9 8l4 5 7-9" /> : null}
      {id === 'highlight' ? (
        <>
          <path d="M9.1 16.4h5.8" />
          <path d="M10 18.8h4" />
          <path d="M12 2.8a5.1 5.1 0 0 0-2.8 9.4c.5.55.8 1.15.8 1.85V15.6h4v-1.55c0-.7.3-1.3.8-1.85A5.1 5.1 0 0 0 12 2.8z" />
        </>
      ) : null}
      {id === 'watermark' ? <path d="M4 18 18 6M7 20h12" /> : null}
      {id === 'automosaic' ? <path d="M4 4h6v6H4zm10 0h6v6h-6zM4 14h6v6H4zm10 0h6v6h-6z" /> : null}
      {id === 'pen' ? (
        <>
          <path d="m14.5 4.5 5 5L8 21H3v-5z" />
          <path d="m12.5 6.5 5 5" />
        </>
      ) : null}
      {id === 'marker' ? (
        <>
          <path d="M9 15 4.5 19.5V21H9l1.5-1.5" />
          <path d="m9 15 8.5-8.5a2.1 2.1 0 0 1 3 3L12 18z" />
          <path d="M14 21h7" />
        </>
      ) : null}
      {id === 'text' ? (
        <>
          <path d="M5 6h14" />
          <path d="M12 6v13" />
        </>
      ) : null}
      {id === 'step' ? (
        <>
          <circle cx="12" cy="12" r="8" />
          <path d="M12 7.4v9.2M9.4 9.2 12 7.4" />
        </>
      ) : null}
      {id === 'mosaic' ? (
        <path
          fill="currentColor"
          stroke="none"
          d="M4 4h4v4H4zM12 4h4v4h-4zM8 8h4v4H8zM16 8h4v4h-4zM4 12h4v4H4zM12 12h4v4h-4zM8 16h4v4H8zM16 16h4v4h-4z"
        />
      ) : null}
      {id === 'blur' ? (
        <path d="M12 3.5c3.6 4.4 6 7.6 6 10.6a6 6 0 0 1-12 0c0-3 2.4-6.2 6-10.6z" />
      ) : null}
      {id === 'spotlight' ? (
        <>
          <path d="M4 4h16v16H4z" opacity="0.4" />
          <circle cx="12" cy="12" r="3.4" />
        </>
      ) : null}
      {id === 'magnifier' ? (
        <>
          <circle cx="10.4" cy="10.4" r="6.4" />
          <path d="m15.2 15.2 4.4 4.4" />
          <path d="M10.4 7.8v5.2M7.8 10.4h5.2" />
        </>
      ) : null}
      {id === 'ruler' ? (
        <>
          <path d="M3.6 14.4 14.4 3.6l6 6-10.8 10.8z" />
          <path d="M7.4 12.6l1.8 1.8M10.2 9.8l1.8 1.8M13 7l1.8 1.8" />
        </>
      ) : null}
      {id === 'sticker' ? (
        <>
          <circle cx="12" cy="12" r="8" />
          <path d="M9 10.2h.01M15 10.2h.01" />
          <path d="M8.8 14.2c.9 1.3 2 1.9 3.2 1.9s2.3-.6 3.2-1.9" />
        </>
      ) : null}
      {id === 'eraser' ? (
        <>
          <path d="m7 21-4.3-4.3c-1-1-1-2.5 0-3.4l9.6-9.6c1-1 2.5-1 3.4 0l5.6 5.6c1 1 1 2.5 0 3.4L13 21" />
          <path d="M22 21H7" />
          <path d="m5 11 9 9" />
        </>
      ) : null}
    </svg>
  )
}

function ActIcon({ name }: { name: string }) {
  const common = {
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 2,
    strokeLinecap: 'round' as const,
    strokeLinejoin: 'round' as const,
  }
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" {...common}>
      {name === 'undo' ? (
        <>
          <path d="M9 14 4 9l5-5" />
          <path d="M4 9h10.5a5.5 5.5 0 0 1 0 11H11" />
        </>
      ) : null}
      {name === 'qr' ? (
        <>
          <rect x="4" y="4" width="6" height="6" rx="1" />
          <rect x="14" y="4" width="6" height="6" rx="1" />
          <rect x="4" y="14" width="6" height="6" rx="1" />
          <path d="M14 14h3v3h-3zM17 17h3v3h-3z" fill="currentColor" stroke="none" />
        </>
      ) : null}
      {name === 'long' ? (
        <>
          <circle cx="6" cy="6" r="3" />
          <circle cx="6" cy="18" r="3" />
          <path d="M8.12 8.12 12 12" />
          <path d="M20 4 8.12 15.88" />
          <path d="M14.8 14.8 20 20" />
        </>
      ) : null}
      {name === 'record' ? (
        <>
          <circle cx="12" cy="12" r="7" />
          <circle cx="12" cy="12" r="3" fill="currentColor" stroke="none" />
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
      {name === 'close' ? <path d="M6 6l12 12M18 6 6 18" /> : null}
      {name === 'copy' ? (
        <>
          <rect x="8.6" y="8.6" width="10.4" height="10.4" rx="2" />
          <path d="M15.4 8.6V6.4a2 2 0 0 0-2-2H6.4a2 2 0 0 0-2 2v7a2 2 0 0 0 2 2h2.2" />
        </>
      ) : null}
      {name === 'rounded' ? <rect x="5" y="5" width="14" height="14" rx="4" strokeWidth="1.7" strokeDasharray="2.3 1.7" /> : null}
      {name === 'ratio' ? (
        <>
          <path d="M9 4.8H4.8V9" strokeWidth="1.7" />
          <path d="M15 4.8h4.2V9" strokeWidth="1.7" />
          <path d="M4.8 15v4.2H9" strokeWidth="1.7" />
          <path d="M19.2 15v4.2H15" strokeWidth="1.7" />
        </>
      ) : null}
      {name === 'shadow' ? (
        <>
          <circle cx="12" cy="8" r="3.3" strokeWidth="1.7" />
          <path d="M6.2 14.4h11.6" strokeWidth="1.7" />
          <path d="M8.2 17.2h7.6" strokeWidth="1.7" />
          <path d="M10.2 20h3.6" strokeWidth="1.7" />
        </>
      ) : null}
      {name === 'expand' ? (
        <>
          <path d="M15 3h6v6" />
          <path d="M9 21H3v-6" />
          <path d="M21 3l-7 7" />
          <path d="M3 21l7-7" />
        </>
      ) : null}
      {name === 'gray' ? (
        <>
          <circle cx="12" cy="12" r="8" />
          <path d="M12 4a8 8 0 0 1 0 16z" fill="currentColor" stroke="none" />
        </>
      ) : null}
      {name === 'refresh' ? (
        <>
          <path d="M18.6 12a6.6 6.6 0 1 1-1.6-4.4" strokeWidth="1.7" />
          <path d="M18.6 4.6V9h-4.4" strokeWidth="1.7" />
        </>
      ) : null}
      {name === 'check' ? <path d="M5 12.5 10 17.5 19 7" /> : null}
      {name === 'more' ? (
        <>
          <circle cx="12" cy="5.5" r="1.7" fill="currentColor" stroke="none" />
          <circle cx="12" cy="12" r="1.7" fill="currentColor" stroke="none" />
          <circle cx="12" cy="18.5" r="1.7" fill="currentColor" stroke="none" />
        </>
      ) : null}
    </svg>
  )
}

function Caret() {
  return (
    <svg viewBox="0 0 10 8" width="8" height="6" aria-hidden="true">
      <path d="M0.8 1.2h8.4L5 7.2z" fill="currentColor" />
    </svg>
  )
}

function FillIcon({ on }: { on: boolean }) {
  return (
    <svg width="17" height="17" viewBox="0 0 24 24" aria-hidden="true">
      <rect
        x="4"
        y="4"
        width="16"
        height="16"
        rx="2.4"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.6"
      />
      <path
        d="M5.4 12h13.2v5.8a1.6 1.6 0 0 1-1.6 1.6H7a1.6 1.6 0 0 1-1.6-1.6z"
        fill="currentColor"
        stroke="none"
        opacity={on ? 1 : 0.38}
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
  const cap = window.weft?.capture
  const [session, setSession] = useState<CaptureSession | null>(null)
  const [phase, setPhase] = useState<Phase>('idle')
  const [rect, setRect] = useState<Rect | null>(null)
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
  const [styleMenu, setStyleMenu] = useState(false)
  // 文字字号（文字工具下由子工具条滑杆控制）
  const [textSize, setTextSize] = useState(22)
  const [stepSize, setStepSize] = useState(18)
  // 放大镜倍数
  const [magnifierZoom, setMagnifierZoom] = useState(2)
  // 矩形 / 椭圆是否填充（PixPin 的填充开关）
  const [filled, setFilled] = useState(false)
  const [corner, setCorner] = useState(0)
  const [lineStyle, setLineStyle] = useState<LineStyleId>('solid')
  const [arrowHeads, setArrowHeads] = useState<'end' | 'both' | 'start'>('end')
  const [historyTick, setHistoryTick] = useState(0)
  const [busy, setBusy] = useState('')
  const [hint, setHint] = useState('')
  const [cursor, setCursor] = useState({ x: 0, y: 0, color: '#000000', rgb: '0, 0, 0', visible: false })
  const [resizing, setResizing] = useState(false)
  const [moving, setMoving] = useState(false)
  const [frameCursor, setFrameCursor] = useState('default')
  const [textDraft, setTextDraft] = useState<{ x: number; y: number; value: string } | null>(null)
  const textDraftRef = useRef<{ x: number; y: number; value: string } | null>(null)
  const textElRef = useRef<HTMLTextAreaElement | null>(null)
  const textOpenedAt = useRef(0)
  const [ocrText, setOcrText] = useState<string | null>(null)
  const [emoji, setEmoji] = useState(STICKERS[0])
  const [showHistory, setShowHistory] = useState(false)
  const [history, setHistory] = useState<CaptureHistoryItem[]>([])
  const [showKeys, setShowKeys] = useState(true)
  const [guides, setGuides] = useState(false)
  const [hideCursor, setHideCursor] = useState(false)
  const [moreTools, setMoreTools] = useState<Tool[]>([])
  const [detectRect, setDetectRect] = useState<Rect | null>(null)
  const [ocrLines, setOcrLines] = useState<{ text: string; x: number; y: number; w: number; h: number }[]>([])
  const detectRef = useRef<Rect[]>([])
  const regionCursor = useRef(-1)
  const detectAt = useRef(0)
  const detectRectRef = useRef<Rect | null>(null)
  detectRectRef.current = detectRect
  const [shotRadius, setShotRadius] = useState(0)
  const [aspectLock, setAspectLock] = useState(false)
  const [shotShadow, setShotShadow] = useState(false)
  const [shotShadowColor, setShotShadowColor] = useState('#f3f0e8')
  const [shotBorder, setShotBorder] = useState(false)
  const [shotBorderColor, setShotBorderColor] = useState('#ffffff')
  const [shotStrength, setShotStrength] = useState(13)
  const [shotRemember, setShotRemember] = useState(false)
  const [sidePanel, setSidePanel] = useState<'radius' | 'decor' | null>(null)
  const [gray, setGray] = useState(false)
  const [barOff, setBarOff] = useState({ x: 0, y: 0 })
  const [barSize, setBarSize] = useState({ width: 640, height: 46 })

  const barRef = useRef<HTMLDivElement>(null)
  const barOffRef = useRef({ x: 0, y: 0 })
  const cursorRef = useRef({ x: 0, y: 0 })

  const rootRef = useRef<HTMLDivElement>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const baseRef = useRef<HTMLCanvasElement | null>(null)
  const scaleRef = useRef(1)
  const imagesRef = useRef(new Map<number, HTMLImageElement>())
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
  const resizeRef = useRef<{
    dir: string
    origin: Rect
    x: number
    y: number
    display: CaptureDisplay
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
  const stepSizeRef = useRef(18)
  const zoomRef = useRef(2)
  const fillRef = useRef(false)
  const cornerRef = useRef(0)
  const lineStyleRef = useRef<LineStyleId>('solid')
  const arrowHeadsRef = useRef<'end' | 'both' | 'start'>('end')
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
  colorRef.current = color
  widthRef.current = lineWidth
  highlightAlphaRef.current = highlightAlpha
  highlightStrokeRef.current = highlightStroke
  highlightStrokeWidthRef.current = highlightStrokeWidth
  highlightFormRef.current = highlightForm
  textSizeRef.current = textSize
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
    if (!canvas || !base) return
    canvas.style.width = '100%'
    canvas.style.height = '100%'
    if (canvas.width !== base.width || canvas.height !== base.height) {
      canvas.width = base.width
      canvas.height = base.height
    }
    const ctx = canvas.getContext('2d')
    if (!ctx) return
    ctx.clearRect(0, 0, canvas.width, canvas.height)
    ctx.save()
    const area = rectRef.current
    const cssRadius = area ? Math.min(radiusRef.current, area.w / 2, area.h / 2) : 0
    const clipRadius = cssRadius * (canvas.width / Math.max(1, area?.w || canvas.width))
    if (clipRadius > 0.5) {
      ctx.beginPath()
      ctx.roundRect(0, 0, canvas.width, canvas.height, clipRadius)
      ctx.clip()
    }
    paintBase(ctx, base)
    renderOps(ctx, opsRef.current, draftRef.current, base, scaleRef.current)
    ctx.restore()
  }, [paintBase])

  useEffect(() => {
    void window.weft?.settings.get().then((settings) => {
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

  useEffect(() => {
    let cancelled = false
    void (async () => {
      if (!cap) return
      const next = await cap.session()
      if (!next || cancelled) return
      await loadDisplayImages(next.displays, imagesRef.current)
      if (cancelled) return
      setSession(next)
      // 长截图「标注」回传：直接把拼接结果当作底图进入编辑
      const edit = await cap.takeEdit()
      if (edit && !cancelled) {
        const image = await loadImage(edit.dataUrl)
        if (!cancelled && image.naturalWidth) {
          const base = document.createElement('canvas')
          base.width = image.naturalWidth
          base.height = image.naturalHeight
          base.getContext('2d')?.drawImage(image, 0, 0)
          baseRef.current = base
          const bounds = edit.bounds || { x: next.union.x, y: next.union.y, width: image.naturalWidth, height: image.naturalHeight }
          scaleRef.current = image.naturalWidth / Math.max(1, bounds.width)
          opsRef.current = []
          undoRef.current = []
          redoRef.current = []
          setRect({
            x: Math.round(bounds.x - next.union.x),
            y: Math.round(bounds.y - next.union.y),
            w: bounds.width,
            h: bounds.height,
          })
          setPhase('done')
        }
      }
      // 等两帧，确保冻结画面已经解码并绘制到页面上，再显示窗口
      await new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
      )
      if (cancelled) return
      await cap.ready()
      requestAnimationFrame(() => paintScreenRef.current())
    })()
    return () => {
      cancelled = true
    }
  }, [cap])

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
      if (outside) ctx.drawImage(image, 0, 0, w, h)
      else ctx.drawImage(image, box.x, box.y, box.width, box.height)
    }
  }, [session])

  paintScreenRef.current = paintScreen

  useLayoutEffect(() => {
    paintScreen()
  }, [paintScreen])

  useLayoutEffect(() => {
    if (phase !== 'done') return
    paintScreen()
    redraw()
  }, [phase, rect, redraw, paintScreen, shotRadius, gray, tool, historyTick])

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
      ctx.drawImage(image, sx, sy, sw, sh, 0, 0, base.width, base.height)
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
      ctx.drawImage(image, sx, sy, cells, cells, 0, 0, size, size)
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
      const pixel = ctx.getImageData(cell + zoom / 2, cell + zoom / 2, 1, 1).data
      const hex = `#${[pixel[0], pixel[1], pixel[2]]
        .map((value) => value.toString(16).padStart(2, '0'))
        .join('')
        .toUpperCase()}`
      setCursor({ x, y, color: hex, rgb: `${pixel[0]}, ${pixel[1]}, ${pixel[2]}`, visible: true })
      cursorRef.current = { x, y }
    },
    [displayOf, session]
  )

  const localPoint = (event: { clientX: number; clientY: number }) => ({
    x: event.clientX,
    y: event.clientY,
  })

  const lookElement = (point: { x: number; y: number }) => {
    if (!cap || !session) return
    const screenX = session.union.x + point.x
    const screenY = session.union.y + point.y
    void cap.element({ x: screenX, y: screenY }).then((chain) => {
      const local = chain
        .map((item) => ({
          x: item.x - session.union.x,
          y: item.y - session.union.y,
          w: item.w,
          h: item.h,
        }))
        .filter((item) => item.w < session.union.width * 0.98 || item.h < session.union.height * 0.98)
      detectRef.current = local
      setDetectRect(local[0] || null)
    })
  }

  const applyResize = (event: { clientX: number; clientY: number }) => {
    const drag = resizeRef.current
    if (!drag) return null
    const ratio = aspectRef.current && drag.origin.h > 0 ? drag.origin.w / drag.origin.h : null
    return resizeRect(drag.origin, drag.dir, event.clientX - drag.x, event.clientY - drag.y, drag.display.dip, ratio)
  }

  const endResize = (event: { clientX: number; clientY: number }) => {
    const next = applyResize(event)
    resizeRef.current = null
    setResizing(false)
    setFrameCursor('default')
    if (!next) return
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
    opsRef.current = shiftOps(drag.ops, -(next.x - drag.origin.x) * k, -(next.y - drag.origin.y) * k)
    buildBase(next)
    setRect(next)
  }

  const onRootPointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    if (peekingRef.current) {
      event.preventDefault()
      return
    }
    if (styleMenu) setStyleMenu(false)
    if (openMenu) {
      setOpenMenu(null)
      return
    }
    if (phase === 'done') {
      if (event.button === 1) {
        event.preventDefault()
        void doPin()
        return
      }
      if (event.button !== 0) return
      const target = event.target as HTMLElement
      if (target.closest('.cap-bar, .cap-side, .cap-side-pop, .cap-menu, .cap-handle, .cap-ocr, .cap-history, .cap-canvas')) return
      setSidePanel(null)
      const point = localPoint(event)
      if (!rect || !session) return
      const display = displayOf({ x: rect.x + rect.w / 2, y: rect.y + rect.h / 2 }, rect)
      if (!display) return
      const dir = opsRef.current.length === 0 ? edgeDir(rect, point) : null
      if (dir) {
        resizeRef.current = { dir, origin: { ...rect }, x: event.clientX, y: event.clientY, display }
        setResizing(true)
        setFrameCursor(cursorForDir(dir))
        rootRef.current?.setPointerCapture(event.pointerId)
        return
      }
      const inside = point.x >= rect.x && point.x <= rect.x + rect.w && point.y >= rect.y && point.y <= rect.y + rect.h
      if (inside && !toolRef.current) {
        moveRef.current = { origin: { ...rect }, x: event.clientX, y: event.clientY, ops: opsRef.current.slice(), display }
        setMoving(true)
        setFrameCursor('move')
        rootRef.current?.setPointerCapture(event.pointerId)
        return
      }
      if (inside) return
      const extra = detectRect && detectRect.w > 8 ? detectRect : { x: point.x, y: point.y, w: 1, h: 1 }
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
    const point = localPoint(event)
    if (resizeRef.current) {
      const next = applyResize(event)
      if (next) setRect(next)
      return
    }
    if (moveRef.current) {
      const next = movedRect(event)
      if (next && (Math.abs(event.clientX - moveRef.current.x) > 2 || Math.abs(event.clientY - moveRef.current.y) > 2)) {
        setRect(next)
      }
      return
    }
    if (phase === 'done') {
      if (!rect) return
      const dir = opsRef.current.length === 0 ? edgeDir(rect, point) : null
      const inside = point.x >= rect.x && point.x <= rect.x + rect.w && point.y >= rect.y && point.y <= rect.y + rect.h
      setFrameCursor(dir ? cursorForDir(dir) : inside && !toolRef.current ? 'move' : 'default')
      return
    }
    drawMagnifier(point.x, point.y)
    if (!dragRef.current) {
      const now = performance.now()
      if (now - detectAt.current > 120) {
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
    setPhase('idle')
    setRect(null)
    opsRef.current = []
    undoRef.current = []
    redoRef.current = []
    lastOpRef.current = null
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
      const found = detectRef.current[detectRef.current.length - 1] ? detectRef.current[0] : null
      area = found && found.w > 16 && found.h > 16
        ? found
        : { x: display.dip.x, y: display.dip.y, w: display.dip.width, h: display.dip.height }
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
    if (!rect || !session || opsRef.current.length) return
    event.stopPropagation()
    event.preventDefault()
    const display = displayOf({ x: rect.x + rect.w / 2, y: rect.y + rect.h / 2 }, rect)
    if (!display) return
    resizeRef.current = { dir, origin: { ...rect }, x: event.clientX, y: event.clientY, display }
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

  const toCanvas = (event: React.PointerEvent<HTMLCanvasElement>) => {
    const rectBox = event.currentTarget.getBoundingClientRect()
    return {
      x: (event.clientX - rectBox.left) * ((canvasRef.current?.width ?? 1) / Math.max(1, rectBox.width)),
      y: (event.clientY - rectBox.top) * ((canvasRef.current?.height ?? 1) / Math.max(1, rectBox.height)),
    }
  }

  const pointOnCanvas = (event: { clientX: number; clientY: number }) => {
    const canvas = canvasRef.current
    if (!canvas) return { x: 0, y: 0 }
    const box = canvas.getBoundingClientRect()
    return {
      x: (event.clientX - box.left) * (canvas.width / Math.max(1, box.width)),
      y: (event.clientY - box.top) * (canvas.height / Math.max(1, box.height)),
    }
  }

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

  const adoptGeometry = (op: Extract<Op, { kind: 'shape' }>) => {
    const k = Math.max(0.001, scaleRef.current)
    const width = clamp(Math.round(op.width / k), 1, 24)
    setLineWidth(width)
    widthRef.current = width
    setColor(op.color)
    colorRef.current = op.color
    const on = Boolean(op.fill)
    setFilled(on)
    fillRef.current = on
    if (op.shape === 'rect') {
      const radius = op.radius || 0
      setCorner(radius)
      cornerRef.current = radius
    }
  }

  const geometryAt = (x: number, y: number) => {
    const k = scaleRef.current
    for (let i = opsRef.current.length - 1; i >= 0; i -= 1) {
      const op = opsRef.current[i]
      if (isGeometry(op) && hitOp(op, x, y, k)) return i
    }
    return -1
  }

  const patchGeometryColor = (next: string) => {
    const op = lastOpRef.current
    const at = op ? opsRef.current.indexOf(op) : -1
    if (!isGeometry(op) || at < 0) return
    const updated: Op = { ...op, color: next, fill: op.fill ? next : null }
    opsRef.current = opsRef.current.map((item, index) => (index === at ? updated : item))
    lastOpRef.current = updated
    redraw()
    setHistoryTick((value) => value + 1)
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

  const onCanvasDown = (event: React.PointerEvent<HTMLCanvasElement>) => {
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
    if (active === 'text') {
      event.preventDefault()
      const previous = textDraftRef.current
      if (previous?.value.trim()) commitText(previous)
      else {
        textDraftRef.current = null
        setTextDraft(null)
      }
      const next = { x: point.x, y: point.y, value: '' }
      textDraftRef.current = next
      textOpenedAt.current = performance.now()
      setTextDraft(next)
      setHint('输入文字，Enter 写到画面上')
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
        if (isGeometry(found)) adoptGeometry(found)
        showShapeBox(hit)
        event.currentTarget.setPointerCapture(event.pointerId)
        beginShapeEdit(hit, point, null)
        return
      }
      showShapeBox(null)
    }
    event.currentTarget.setPointerCapture(event.pointerId)
    drawRef.current = { x: point.x, y: point.y, points: [[point.x, point.y]] }
  }

  const onCanvasMove = (event: React.PointerEvent<HTMLCanvasElement>) => {
    if (eraseRef.current) {
      const point = toCanvas(event)
      rubErase(point.x, point.y)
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
        heads: active === 'arrow' ? arrowHeadsRef.current : undefined,
      }
    }
    redraw()
  }

  const onCanvasUp = () => {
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
    if (next.remember || patch.remember === false) void window.weft?.settings.set({ captureDecor: next })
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
    redraw()
    setHistoryTick((value) => value + 1)
  }

  const doSaveAs = async () => {
    if (busy) return
    const dataUrl = outputDataUrl()
    if (!dataUrl || !cap) {
      setHint('没有截到画面，请重新框选')
      return
    }
    setBusy('正在保存…')
    try {
      const path = await cap.saveAs(dataUrl)
      setBusy('')
      if (path) {
        tone(660)
        setHint('已保存到磁盘')
        await cap.close()
      }
    } catch (error) {
      setBusy('')
      setHint(error instanceof Error ? error.message : '保存失败')
    }
  }

  const doCopy = async () => {
    if (!cap) return
    const dataUrl = outputDataUrl()
    if (!dataUrl) {
      setHint('没有截到画面，请重新框选')
      return
    }
    const prepared = await cap.prepareCopy(dataUrl)
    const ok = await copyImageToClipboard(prepared.dataUrl || dataUrl)
    if (!ok) {
      setHint('复制失败，请再试一次')
      return
    }
    void cap.copy(prepared.dataUrl || dataUrl).catch(() => {})
    if (prepared.sound) tone(880)
    if (prepared.paste) void cap.paste()
    await cap.close()
  }

  const doPin = async () => {
    if (!cap || !rect || !session) return
    const display = displayOf({ x: rect.x + rect.w / 2, y: rect.y + rect.h / 2 }, rect)
    if (!display) return
    const dataUrl = outputDataUrl()
    if (!dataUrl) return
    const { padCss } = shotMetrics()
    await cap.pin(dataUrl, {
      x: Math.round(display.screen.x + (rect.x - display.dip.x) - padCss),
      y: Math.round(display.screen.y + (rect.y - display.dip.y) - padCss),
      width: Math.round(rect.w + padCss * 2),
      height: Math.round(rect.h + padCss * 2),
      scaleFactor: display.scaleFactor,
    })
    setPhase('idle')
    setRect(null)
  }

  const doScroll = async () => {
    if (!cap || !rect) return
    const display = displayOf({ x: rect.x + rect.w / 2, y: rect.y + rect.h / 2 }, rect)
    if (!display) return
    const ok = await cap.scrollStart({
      x: Math.round(display.screen.x + (rect.x - display.dip.x)),
      y: Math.round(display.screen.y + (rect.y - display.dip.y)),
      width: rect.w,
      height: rect.h,
      sourceId: display.sourceId,
    })
    if (!ok) setHint('无法进入长截图，请重试')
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
    const dataUrl = outputDataUrl()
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
    const dataUrl = outputDataUrl()
    if (!dataUrl) return
    setOpenMenu(null)
    await cap.save({ dataUrl, insert: true })
  }

  const commitText = (draft = textDraftRef.current) => {
    textDraftRef.current = null
    setTextDraft(null)
    if (!draft) return
    const value = draft.value.trim()
    if (!value) return
    const k = scaleRef.current
    commit({
      kind: 'text',
      x: draft.x,
      y: draft.y,
      lines: value.split(/\r?\n/),
      color: colorRef.current,
      size: Math.max(16, textSizeRef.current * k),
    })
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

  const doOcrCopy = async () => {
    if (!cap || busy) return
    const dataUrl = outputDataUrl()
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

  const pickTool = (next: Tool, group?: GroupId) => {
    if (toolRef.current === next) {
      toolRef.current = null
      setTool(null)
      setShowColors(false)
      setOpenMenu(null)
      setShowHistory(false)
      return
    }
    toolRef.current = next
    setTool(next)
    if (next === 'rect' || next === 'ellipse') setGeometryShape(next)
    if (group) setLastVariant((prev) => ({ ...prev, [group]: next }))
    setShowColors(next !== 'eraser' && next !== 'automosaic')
    setOpenMenu(null)
    setShowHistory(false)
    if (next === 'text') setHint('点画面输入文字，Enter 写上')
    if (next === 'step') setHint('点画面添加序号，滚轮或滑杆改大小')
    if (next === 'automosaic') {
      const base = baseRef.current
      if (!base) return
      commit({ kind: 'pixel', mode: 'mosaic', x: 0, y: 0, w: base.width, h: base.height })
      setHint('已给整张截图打上马赛克')
    }
    if (next === 'watermark') {
      commit({
        kind: 'watermark',
        text: '水印',
        color: colorRef.current,
        size: Math.max(28, 34 * scaleRef.current),
      })
      setHint('已铺上水印')
    }
    if (next === 'poly') setHint('按住拖出折线，松开结束')
    if (next === 'highlight') setHint('拖出区域：周围变暗，里面保持原图。方和圆在下面切换')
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

  useEffect(() => {
    const element = barRef.current
    if (!element) return
    const sync = () =>
      setBarSize({ width: element.offsetWidth || 640, height: element.offsetHeight || 46 })
    sync()
    const observer = new ResizeObserver(sync)
    observer.observe(element)
    return () => observer.disconnect()
  }, [phase, rect, showKeys, showHistory, openMenu, showColors])

  useEffect(() => {
    const onKey = async (event: KeyboardEvent) => {
      if (event.key === 'F5') {
        event.preventDefault()
        if (!event.repeat) beginPeekRef.current()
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
      if (event.key === 'F1') {
        event.preventDefault()
        setShowKeys((value) => !value)
        return
      }
      if (event.key === 'Escape') {
        event.preventDefault()
        if (openMenu) {
          setOpenMenu(null)
          return
        }
        if (phase === 'done') resetSelection()
        else void cap?.close()
        return
      }
      if ((event.ctrlKey || event.metaKey) && event.code === 'KeyA' && (phase === 'idle' || phase === 'done')) {
        event.preventDefault()
        selectWholeScreen()
        return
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
        void doSaveAs()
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
        if (!event.shiftKey && event.code === 'KeyL') {
          event.preventDefault()
          void doScroll()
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
  }, [phase, textDraft, busy, rect, openMenu])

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

  // 截图编辑时滚轮调粗细：画完的那条也能继续改，鼠标停在旧标注上就改那一条
  useEffect(() => {
    const root = rootRef.current
    if (!root) return
    const onWheel = (event: WheelEvent) => {
      if (phase !== 'done') {
        const chain = detectRef.current
        if (chain.length > 1) {
          event.preventDefault()
          const dir = event.deltaY > 0 ? 1 : -1
          const current = detectRectRef.current
          const next = ((chain.indexOf(current || chain[0]) + dir) % chain.length + chain.length) % chain.length
          setDetectRect(chain[next])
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
        setHint(`字号 ${next}px`)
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
  }, [phase, tool, lineWidth, textSize, stepSize, magnifierZoom, highlightAlpha])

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
  // 颜色条是绝对定位，挂在工具条上方，高度不进 offsetHeight，要单独留出来
  const subH = showColors && !openMenu ? 42 : 0
  const subGap = subH ? 6 : 0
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
  const sideW = 28
  const sideH = 136
  const sideGap = 12
  const popW = 248
  const popGap = 8
  const popH = sidePanel === 'decor' ? 132 : sidePanel === 'radius' ? 52 : 0
  let sideLeft = 8
  let sideTop = 8
  let sideVisible = true
  let popLeft = sideLeft + sideW + popGap
  let popTop = sideTop
  if (rect) {
    const besideTop = clamp(rect.y + (rect.h - sideH) / 2, 8, Math.max(8, union.height - sideH - 8))
    const cluster = sideW + (sidePanel ? popGap + popW : 0)
    const rightFree = union.width - (rect.x + rect.w) - 8
    const leftFree = rect.x - 8
    const hits = (x: number, y: number, w: number, h: number) =>
      x < rect.x + rect.w && x + w > rect.x && y < rect.y + rect.h && y + h > rect.y
    // 按钮和面板优先放在选区右边，面板在按钮右侧，整组都不压到选区
    if (rightFree >= cluster + sideGap) {
      sideLeft = rect.x + rect.w + sideGap
      popLeft = sideLeft + sideW + popGap
      sideTop = besideTop
      popTop = besideTop
    } else if (leftFree >= cluster + sideGap) {
      popLeft = rect.x - sideGap - (sidePanel ? popW : 0)
      sideLeft = sidePanel ? popLeft - popGap - sideW : rect.x - sideGap - sideW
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
  const keyW = 268
  const keyH = 176
  const keyPad = 16
  // PixPin：快捷键卡锚在截图窗口的四个角，优先左下角。
  // 不贴选区边，也不跟鼠标走。选区或工具条挡住当前角，才换到下一个角。
  const keyCorners = [
    { x: keyPad, y: Math.max(keyPad, union.height - keyH - keyPad) },
    { x: Math.max(keyPad, union.width - keyW - keyPad), y: Math.max(keyPad, union.height - keyH - keyPad) },
    { x: keyPad, y: keyPad },
    { x: Math.max(keyPad, union.width - keyW - keyPad), y: keyPad },
  ]
  const keyHits = (
    spot: { x: number; y: number },
    block: { x: number; y: number; w: number; h: number }
  ) => spot.x < block.x + block.w && spot.x + keyW > block.x && spot.y < block.y + block.h && spot.y + keyH > block.y
  let keyLeft = keyCorners[0].x
  let keyTop = keyCorners[0].y
  let showKeyCard = showKeys && (phase === 'idle' || phase === 'done') && !resizing
  if (showKeyCard && phase === 'done' && rect) {
    const blocks = [
      { x: rect.x, y: rect.y, w: rect.w, h: rect.h },
      {
        x: barLeft,
        y: styleUp ? barTopFinal - subGap - subH : barTopFinal,
        w: barW,
        h: barH + subGap + subH,
      },
      { x: sideLeft, y: sideTop, w: sideW, h: sideH },
      ...(sidePanel ? [{ x: popLeft, y: popTop, w: popW, h: popH }] : []),
    ]
    const spot = keyCorners.find((item) => !blocks.some((block) => keyHits(item, block)))
    if (!spot) showKeyCard = false
    else {
      keyLeft = spot.x
      keyTop = spot.y
    }
  }
  const magW = 148
  const magH = 196
  let magLeft = clamp(cursor.x + 28, 8, Math.max(8, union.width - magW - 8))
  let magTop = clamp(cursor.y + 28, 8, Math.max(8, union.height - magH - 8))
  if (phase !== 'done' && cursor.visible) {
    const overlapsKeys = (x: number, y: number) =>
      showKeyCard &&
      phase === 'idle' &&
      x < keyLeft + keyW &&
      x + magW > keyLeft &&
      y < keyTop + keyH &&
      y + magH > keyTop
    const candidates = [
      { x: cursor.x + 28, y: cursor.y + 28 },
      { x: cursor.x - magW - 28, y: cursor.y + 28 },
      { x: cursor.x + 28, y: cursor.y - magH - 28 },
      { x: cursor.x - magW - 28, y: cursor.y - magH - 28 },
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
    else void cap?.close()
  }

  const canUndo = undoRef.current.length > 0
  const canRedo = redoRef.current.length > 0
  void historyTick

  const groupOf = (id: Tool) => GROUPS.find((group) => group.variants.some((variant) => variant.id === id))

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
        cancelLikeEscape()
      }}
      style={{ width: union.width, height: union.height, cursor: hideCursor ? 'none' : phase === 'done' ? frameCursor : 'crosshair' }}
    >
      <canvas ref={bgRef} className="cap-bg" />

      {phase !== 'done' && detectRect ? (
        <div
          className="cap-detect"
          style={{ left: detectRect.x, top: detectRect.y, width: detectRect.w, height: detectRect.h }}
        />
      ) : null}
      {guides && phase !== 'done' ? (
        <>
          <div className="cap-guide is-v" style={{ left: cursor.x }} />
          <div className="cap-guide is-h" style={{ top: cursor.y }} />
        </>
      ) : null}
      {phase !== 'done' ? (
        <div
          className="cap-mag"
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
            <span>rgb({cursor.rgb})</span>
          </div>
        </div>
      ) : null}

      {rect && rect.w > 0 ? (
        <>
          <svg className="cap-dim-svg" width={union.width} height={union.height}>
            <path fill="rgba(0,0,0,0.34)" fillRule="evenodd" d={selectionHole(union.width, union.height, rect, frameRadius)} />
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
              left: rect.x - 1,
              top: rect.y - 1,
              width: rect.w + 2,
              height: rect.h + 2,
              borderRadius: frameRadius,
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
          {phase === 'done' && opsRef.current.length === 0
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
                    className={`cap-handle is-${dir}`}
                    style={{ left: x - 6, top: y - 6, cursor: cursorName }}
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
              rect.y >= 28
                ? { left: rect.x + rect.w / 2, top: rect.y - 6, transform: 'translate(-50%, -100%)' }
                : { left: rect.x + rect.w / 2, top: rect.y + rect.h + 6, transform: 'translate(-50%, 0)' }
            }
          >
            <span className="cap-size__xy">
              {Math.round(rect.x * pxScale)}, {Math.round(rect.y * pxScale)}
            </span>
            <span>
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

      {phase === 'done' && rect && !resizing && !moving && (tool || opsRef.current.length > 0) ? (
        <div
          className="cap-stage"
          style={{
            left: rect.x,
            top: rect.y,
            width: rect.w,
            height: rect.h,
            borderRadius: frameRadius,
            pointerEvents: tool ? 'auto' : 'none',
          }}
        >
          <canvas
            ref={canvasRef}
            className={`cap-canvas${tool ? ` tool-${tool}` : ''}`}
            onPointerDown={onCanvasDown}
            onPointerMove={onCanvasMove}
            onPointerUp={onCanvasUp}
          />
        </div>
      ) : null}

      {phase === 'done' && rect && shapeBox && (tool === 'rect' || tool === 'ellipse') ? (
        <>
          <div
            className="cap-shape-frame"
            style={{ left: rect.x + shapeBox.x, top: rect.y + shapeBox.y, width: shapeBox.w, height: shapeBox.h }}
          />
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
                style={{ left: rect.x + x - 6, top: rect.y + y - 6, cursor: cursorName }}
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
        </>
      ) : null}

      {textDraft && rect ? (
        <textarea
          ref={textElRef}
          className="cap-text"
          autoFocus
          value={textDraft.value}
          style={{
            left: rect.x + textDraft.x / scaleRef.current,
            top: rect.y + textDraft.y / scaleRef.current,
            color,
            fontSize: textSize,
          }}
          onChange={(event) => {
            const next = { ...textDraft, value: event.target.value }
            textDraftRef.current = next
            setTextDraft(next)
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
            if (event.key === 'Enter' && !event.shiftKey) {
              event.preventDefault()
              commitText()
            }
            if (event.key === 'Escape') {
              event.preventDefault()
              textDraftRef.current = null
              setTextDraft(null)
            }
          }}
        />
      ) : null}

      {phase === 'done' && rect ? (
        <div
          className={`cap-bar ${showColors && !openMenu ? 'is-colors' : ''} ${styleUp ? 'is-up' : ''}`}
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
            {tool === 'arrow' ? (
              <div className="cap-sub__shapes" title="箭头样式">
                <button
                  type="button"
                  className={`cap-sub__shape ${arrowHeads === 'end' ? 'is-active' : ''}`}
                  title="单箭头"
                  onClick={() => setArrowHeads('end')}
                >
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <path d="M4 12h12" />
                    <path d="M12 7.5 19 12l-7 4.5z" fill="currentColor" stroke="none" />
                  </svg>
                </button>
                <button
                  type="button"
                  className={`cap-sub__shape ${arrowHeads === 'both' ? 'is-active' : ''}`}
                  title="双箭头"
                  onClick={() => setArrowHeads('both')}
                >
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <path d="M8 12h8" />
                    <path d="M9 7.5 4 12l5 4.5zM15 7.5 20 12l-5 4.5z" fill="currentColor" stroke="none" />
                  </svg>
                </button>
                <button
                  type="button"
                  className={`cap-sub__shape ${arrowHeads === 'start' ? 'is-active' : ''}`}
                  title="反向箭头"
                  onClick={() => setArrowHeads('start')}
                >
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <path d="M8 12h12" />
                    <path d="M12 7.5 5 12l7 4.5z" fill="currentColor" stroke="none" />
                  </svg>
                </button>
              </div>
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
            ) : tool !== 'text' && tool !== 'step' && tool !== 'sticker' ? (
              <label className="cap-range-wrap" title="线宽，滚轮也能调">
                <input
                  className="cap-range"
                  type="range"
                  min={1}
                  max={24}
                  value={lineWidth}
                  onPointerDown={(event) => event.stopPropagation()}
                  onChange={(event) => applyWidthValue(Number(event.target.value))}
                />
              </label>
            ) : null}
            {tool === 'highlight' ? null : (
              <label className="cap-num" title={tool === 'text' ? '字号' : tool === 'step' ? '序号大小' : '线宽'}>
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
                    if (tool === 'text') setTextSize(value)
                    else if (tool === 'step') applyStepSize(value)
                    else applyWidthValue(value)
                  }}
                />
              </label>
            )}
            {tool === 'rect' ? (
              <>
                <span className="cap-corner-icon" aria-hidden="true" />
                <label className="cap-num" title="圆角">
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
              </>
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
                    else patchGeometryColor(item)
                  }}
                />
              ))}
              <button
                type="button"
                className={`cap-color cap-color--pick ${COLORS.some((item) => item.toLowerCase() === color.toLowerCase()) ? '' : 'is-active'}`}
                title="自选颜色"
                onClick={() => colorInputRef.current?.click()}
              />
              <input
                ref={colorInputRef}
                className="cap-color__input"
                type="color"
                value={/^#[0-9a-fA-F]{6}$/.test(color) ? color : '#ff3b30'}
                onPointerDown={(event) => event.stopPropagation()}
                onChange={(event) => {
                  setColor(event.target.value)
                  colorRef.current = event.target.value
                  if (tool === 'highlight' && highlightStrokeRef.current) patchLastHighlight({ color: event.target.value, stroke: true })
                  else patchGeometryColor(event.target.value)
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
            <button className="cap-tool" title="撤销 (Ctrl+Z)" disabled={!canUndo} onClick={undo}>
              <ActIcon name="undo" />
            </button>
            <div className="cap-bar__sep" />
            <button
              className="cap-tool"
              title="长截图 (L)：在框里滚动拼接"
              onClick={() => void doScroll()}
            >
              <ActIcon name="long" />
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
            <button className="cap-tool is-close" title="取消 (Esc)" onClick={() => void cap?.close()}>
              <ActIcon name="close" />
            </button>
            <button className="cap-tool" title="复制 (Ctrl+C / Enter)" onClick={() => void doCopy()}>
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
                  <button onClick={() => { setOpenMenu(null); setHideCursor((value) => !value) }}>
                    <span className="cap-menu__label">{hideCursor ? '显示鼠标光标' : '隐藏鼠标光标'}</span>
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
                      void window.weft?.settings.set({ captureToolMore: next })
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
                          void cap?.historyPin(item.id)
                          setShowHistory(false)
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
          <div className="cap-keys__row">
            <span className="cap-keys__caps">
              <kbd>W</kbd>
              <kbd>A</kbd>
              <kbd>S</kbd>
              <kbd>D</kbd>
            </span>
            <span>微调选区</span>
          </div>
          <div className="cap-keys__row">
            <span className="cap-keys__caps">
              <kbd>Alt</kbd>
            </span>
            <span>放大镜取色</span>
          </div>
          <div className="cap-keys__row">
            <span className="cap-keys__caps">
              <kbd>Shift+C</kbd>
            </span>
            <span>识别文字并复制</span>
          </div>
          <div className="cap-keys__row">
            <span className="cap-keys__caps">
              <kbd>L</kbd>
            </span>
            <span>长截图</span>
          </div>
          <div className="cap-keys__row">
            <span className="cap-keys__caps">
              <kbd>Ctrl+T</kbd>
            </span>
            <span>贴图</span>
          </div>
          <div className="cap-keys__row">
            <span className="cap-keys__caps">
              <kbd>F1</kbd>
            </span>
            <span>显示或隐藏</span>
          </div>
        </div>
      ) : null}

      {busy ? <div className="cap-busy">{busy}</div> : null}
      {hint ? <div className="cap-toast">{hint}</div> : null}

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
                void cap?.copy(outputDataUrl())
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