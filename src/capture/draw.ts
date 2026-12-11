export type Tool =
  | 'rect'
  | 'ellipse'
  | 'arrow'
  | 'line'
  | 'poly'
  | 'highlight'
  | 'watermark'
  | 'automosaic'
  | 'pen'
  | 'marker'
  | 'text'
  | 'step'
  | 'mosaic'
  | 'blur'
  | 'spotlight'
  | 'magnifier'
  | 'ruler'
  | 'sticker'
  | 'eraser'

export type Op =
  | {
      kind: 'shape'
      shape: 'rect' | 'ellipse' | 'arrow' | 'line' | 'highlight'
      x1: number
      y1: number
      x2: number
      y2: number
      color: string
      width: number
      /** 虚线节奏；空数组表示实线 */
      dash?: number[]
      /** 矩形圆角，像素 */
      radius?: number
      /** 矩形 / 椭圆的填充色，null 表示只描边 */
      fill?: string | null
      /** 箭头：终点、双向、起点 */
      heads?: 'end' | 'both' | 'start'
      /** 高亮不透明度，0–1 */
      alpha?: number
      /** 高亮外形 */
      form?: 'rect' | 'ellipse'
      /** 高亮是否描边 */
      stroke?: boolean
    }
  | { kind: 'poly'; points: number[][]; color: string; width: number }
  | { kind: 'watermark'; text: string; color: string; size: number }
  | { kind: 'pen'; points: number[][]; color: string; width: number; marker: boolean }
  | { kind: 'text'; x: number; y: number; lines: string[]; color: string; size: number }
  | { kind: 'step'; x: number; y: number; index: number; color: string; radius: number }
  | { kind: 'pixel'; mode: 'mosaic' | 'blur'; x: number; y: number; w: number; h: number }
  | { kind: 'spotlight'; x: number; y: number; w: number; h: number }
  | {
      kind: 'magnifier'
      x: number
      y: number
      w: number
      h: number
      /** 放大倍数 */
      zoom: number
      shape: 'circle' | 'rect'
    }
  | { kind: 'ruler'; x1: number; y1: number; x2: number; y2: number; color: string; scale: number }
  | { kind: 'sticker'; x: number; y: number; emoji: string; size: number }
  /** 橡皮只挖掉这一块，不删整条标注 */
  | { kind: 'erase'; x: number; y: number; r: number }

export const COLORS = ['#FF3B30', '#FF9500', '#FFD60A', '#34C759', '#0A84FF', '#BF5AF2', '#FFFFFF', '#111318']

function stepInk(color: string) {
  const hex = color.replace('#', '')
  if (hex.length < 6) return '#fff'
  const r = Number.parseInt(hex.slice(0, 2), 16)
  const g = Number.parseInt(hex.slice(2, 4), 16)
  const b = Number.parseInt(hex.slice(4, 6), 16)
  return (r * 299 + g * 587 + b * 114) / 1000 > 170 ? '#1a1c22' : '#fff'
}

function drawArrow(
  ctx: CanvasRenderingContext2D,
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  width: number,
  heads: 'end' | 'both' | 'start'
) {
  const angle = Math.atan2(y2 - y1, x2 - x1)
  const head = Math.max(16, width * 5.2)
  const wing = Math.PI / 8
  const neck = head * 0.72
  const paintHead = (x: number, y: number, dir: number) => {
    ctx.beginPath()
    ctx.moveTo(x, y)
    ctx.lineTo(x - head * Math.cos(dir - wing), y - head * Math.sin(dir - wing))
    ctx.lineTo(x - head * 0.72 * Math.cos(dir), y - head * 0.72 * Math.sin(dir))
    ctx.lineTo(x - head * Math.cos(dir + wing), y - head * Math.sin(dir + wing))
    ctx.closePath()
    ctx.fill()
  }
  let sx = x1
  let sy = y1
  let ex = x2
  let ey = y2
  if (heads === 'end' || heads === 'both') {
    ex -= Math.cos(angle) * neck
    ey -= Math.sin(angle) * neck
  }
  if (heads === 'start' || heads === 'both') {
    sx += Math.cos(angle) * neck
    sy += Math.sin(angle) * neck
  }
  ctx.beginPath()
  ctx.moveTo(sx, sy)
  ctx.lineTo(ex, ey)
  ctx.stroke()
  ctx.setLineDash([])
  if (heads === 'end' || heads === 'both') paintHead(x2, y2, angle)
  if (heads === 'start' || heads === 'both') paintHead(x1, y1, angle + Math.PI)
}

/** 描边画在形状外侧，加粗只让边变宽，框内画面保持原样。 */
function strokeOutside(
  ctx: CanvasRenderingContext2D,
  trace: () => void,
  box: { x: number; y: number; w: number; h: number },
  width: number
) {
  const stroke = Math.max(1, width)
  ctx.save()
  ctx.beginPath()
  ctx.rect(box.x - stroke - 2, box.y - stroke - 2, box.w + stroke * 2 + 4, box.h + stroke * 2 + 4)
  trace()
  ctx.clip('evenodd')
  ctx.beginPath()
  trace()
  ctx.lineWidth = stroke * 2
  ctx.lineJoin = 'miter'
  ctx.miterLimit = 1.5
  ctx.stroke()
  ctx.restore()
}

function drawOp(ctx: CanvasRenderingContext2D, op: Op, base: HTMLCanvasElement, scale: number) {
  if (op.kind === 'erase') return
  if (op.kind === 'shape' && op.shape === 'highlight') return
  ctx.save()
  ctx.strokeStyle = op.kind === 'pixel' ? '#000' : 'color' in op ? op.color : '#000'
  ctx.fillStyle = ctx.strokeStyle

  if (op.kind === 'shape') {
    ctx.lineWidth = op.width
    ctx.lineCap = 'round'
    ctx.lineJoin = 'round'
    ctx.setLineDash(op.dash || [])
    const x = Math.min(op.x1, op.x2)
    const y = Math.min(op.y1, op.y2)
    const w = Math.abs(op.x2 - op.x1)
    const h = Math.abs(op.y2 - op.y1)
    if (op.shape === 'rect') {
      const radius = Math.max(0, Math.min(op.radius || 0, Math.min(w, h) / 2))
      const trace = () => {
        ctx.roundRect(x, y, Math.max(1, w), Math.max(1, h), radius)
      }
      if (op.fill) {
        ctx.save()
        ctx.globalAlpha = 0.32
        ctx.fillStyle = op.fill
        ctx.beginPath()
        trace()
        ctx.fill()
        ctx.restore()
      }
      // 描边只往外长，框里的内容不会被越画越厚的线吃掉，拐角也保持整齐
      strokeOutside(ctx, trace, { x, y, w, h }, op.width)
    } else if (op.shape === 'ellipse') {
      const rx = Math.max(0.5, w / 2)
      const ry = Math.max(0.5, h / 2)
      const trace = () => {
        ctx.ellipse(x + w / 2, y + h / 2, rx, ry, 0, 0, Math.PI * 2)
      }
      if (op.fill) {
        ctx.save()
        ctx.globalAlpha = 0.32
        ctx.fillStyle = op.fill
        ctx.beginPath()
        trace()
        ctx.fill()
        ctx.restore()
      }
      strokeOutside(ctx, trace, { x, y, w, h }, op.width)
    } else if (op.shape === 'line') {
      ctx.beginPath()
      ctx.moveTo(op.x1, op.y1)
      ctx.lineTo(op.x2, op.y2)
      ctx.stroke()
    } else {
      drawArrow(ctx, op.x1, op.y1, op.x2, op.y2, op.width, op.heads || 'end')
    }
  } else if (op.kind === 'poly') {
    if (op.points.length >= 2) {
      ctx.lineWidth = op.width
      ctx.lineCap = 'round'
      ctx.lineJoin = 'round'
      ctx.beginPath()
      op.points.forEach(([px, py], index) => {
        if (index === 0) ctx.moveTo(px, py)
        else ctx.lineTo(px, py)
      })
      ctx.stroke()
    }
  } else if (op.kind === 'watermark') {
    ctx.save()
    ctx.globalAlpha = 0.28
    ctx.fillStyle = op.color
    ctx.font = `700 ${op.size}px "Segoe UI", "Microsoft YaHei", system-ui, sans-serif`
    ctx.translate(base.width / 2, base.height / 2)
    ctx.rotate(-Math.PI / 6)
    const step = Math.max(op.size * 4, 120)
    for (let y = -base.height; y < base.height; y += step) {
      for (let x = -base.width; x < base.width; x += step) {
        ctx.fillText(op.text || '水印', x, y)
      }
    }
    ctx.restore()
  } else if (op.kind === 'pen') {
    ctx.lineWidth = op.width
    ctx.lineCap = 'round'
    ctx.lineJoin = 'round'
    if (op.marker) ctx.globalAlpha = 0.34
    ctx.beginPath()
    op.points.forEach(([px, py], index) => {
      if (index === 0) ctx.moveTo(px, py)
      else ctx.lineTo(px, py)
    })
    ctx.stroke()
  } else if (op.kind === 'text') {
    ctx.font = `600 ${op.size}px "Segoe UI", "Microsoft YaHei", system-ui, sans-serif`
    ctx.textBaseline = 'top'
    ctx.lineJoin = 'round'
    ctx.lineWidth = Math.max(3, op.size * 0.16)
    ctx.strokeStyle = 'rgba(0, 0, 0, 0.72)'
    ctx.fillStyle = op.color
    op.lines.forEach((line, index) => {
      const y = op.y + index * op.size * 1.32
      ctx.strokeText(line, op.x, y)
      ctx.fillText(line, op.x, y)
    })
  } else if (op.kind === 'step') {
    const r = op.radius
    ctx.beginPath()
    ctx.arc(op.x, op.y, r, 0, Math.PI * 2)
    ctx.fillStyle = op.color
    ctx.fill()
    ctx.lineWidth = Math.max(2, r * 0.16)
    ctx.strokeStyle = '#fff'
    ctx.stroke()
    ctx.fillStyle = stepInk(op.color)
    ctx.font = `700 ${Math.round(r * 1.05)}px "Segoe UI", system-ui, sans-serif`
    ctx.textAlign = 'center'
    ctx.textBaseline = 'middle'
    ctx.fillText(String(op.index), op.x, op.y + r * 0.06)
  } else if (op.kind === 'pixel') {
    const width = Math.max(2, op.w)
    const height = Math.max(2, op.h)
    const x = Math.max(0, op.x)
    const y = Math.max(0, op.y)
    ctx.beginPath()
    ctx.rect(x, y, width, height)
    ctx.clip()
    if (op.mode === 'blur') {
      ctx.filter = `blur(${Math.max(3, Math.round(9 * scale))}px)`
      ctx.drawImage(base, 0, 0)
      ctx.filter = 'none'
    } else {
      const block = Math.max(4, Math.round(11 * scale))
      const small = document.createElement('canvas')
      small.width = Math.max(1, Math.round(width / block))
      small.height = Math.max(1, Math.round(height / block))
      const sctx = small.getContext('2d')
      if (sctx) {
        sctx.imageSmoothingEnabled = true
        sctx.drawImage(base, x, y, width, height, 0, 0, small.width, small.height)
        ctx.imageSmoothingEnabled = false
        ctx.drawImage(small, 0, 0, small.width, small.height, x, y, width, height)
        ctx.imageSmoothingEnabled = true
      }
    }
  } else if (op.kind === 'spotlight') {
    const x = Math.max(0, op.x)
    const y = Math.max(0, op.y)
    const w = Math.max(1, op.w)
    const h = Math.max(1, op.h)
    ctx.beginPath()
    ctx.rect(0, 0, base.width, base.height)
    ctx.rect(x, y, w, h)
    ctx.fillStyle = 'rgba(0, 0, 0, 0.62)'
    ctx.fill('evenodd')
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.72)'
    ctx.lineWidth = Math.max(1, 1.5 * scale)
    ctx.strokeRect(x, y, w, h)
  } else if (op.kind === 'magnifier') {
    const r = Math.min(op.w, op.h) / 2
    const cx = op.x + op.w / 2
    const cy = op.y + op.h / 2
    const srcW = Math.max(8, Math.min(op.w / Math.max(1.2, op.zoom), base.width))
    const srcH = Math.max(8, Math.min(op.h / Math.max(1.2, op.zoom), base.height))
    const sx = Math.min(Math.max(0, cx - srcW / 2), Math.max(0, base.width - srcW))
    const sy = Math.min(Math.max(0, cy - srcH / 2), Math.max(0, base.height - srcH))
    const outline = () => {
      ctx.beginPath()
      if (op.shape === 'circle') ctx.arc(cx, cy, r, 0, Math.PI * 2)
      else ctx.roundRect(op.x, op.y, op.w, op.h, Math.min(12, Math.min(op.w, op.h) / 6))
    }
    ctx.save()
    outline()
    ctx.clip()
    ctx.drawImage(base, sx, sy, srcW, srcH, op.x, op.y, op.w, op.h)
    ctx.restore()
    ctx.save()
    outline()
    ctx.strokeStyle = 'rgba(0, 0, 0, 0.42)'
    ctx.lineWidth = Math.max(4, 4 * scale)
    ctx.stroke()
    outline()
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.96)'
    ctx.lineWidth = Math.max(2, 2 * scale)
    ctx.stroke()
    ctx.restore()
  } else if (op.kind === 'ruler') {
    const dx = op.x2 - op.x1
    const dy = op.y2 - op.y1
    const length = Math.hypot(dx, dy)
    const angle = Math.atan2(dy, dx)
    ctx.save()
    ctx.translate(op.x1, op.y1)
    ctx.rotate(angle)
    ctx.strokeStyle = 'rgba(0, 0, 0, 0.55)'
    ctx.lineWidth = Math.max(3, 3.6 * scale)
    ctx.beginPath()
    ctx.moveTo(0, 0)
    ctx.lineTo(length, 0)
    ctx.stroke()
    ctx.strokeStyle = op.color
    ctx.lineWidth = Math.max(1.2, 1.4 * scale)
    ctx.beginPath()
    ctx.moveTo(0, 0)
    ctx.lineTo(length, 0)
    ctx.stroke()
    // 两端刻度
    const cap = Math.max(6, 9 * scale)
    ctx.beginPath()
    ctx.moveTo(0, -cap)
    ctx.lineTo(0, cap)
    ctx.moveTo(length, -cap)
    ctx.lineTo(length, cap)
    ctx.stroke()
    const label = `${Math.round(length / op.scale)} px`
    ctx.rotate(-angle)
    ctx.font = `600 ${Math.max(12, 13 * scale)}px "Segoe UI", "Microsoft YaHei", system-ui, sans-serif`
    ctx.textAlign = 'center'
    ctx.textBaseline = 'bottom'
    const cx = dx / 2
    const cy = dy / 2 - Math.max(8, 10 * scale)
    const metrics = ctx.measureText(label)
    ctx.fillStyle = 'rgba(15, 16, 20, 0.82)'
    ctx.fillRect(cx - metrics.width / 2 - 6, cy - 18 * Math.max(1, scale), metrics.width + 12, 20 * Math.max(1, scale))
    ctx.fillStyle = '#fff'
    ctx.fillText(label, cx, cy)
    ctx.restore()
  } else if (op.kind === 'sticker') {
    ctx.font = `${op.size}px "Segoe UI Emoji", "Apple Color Emoji", "Noto Color Emoji", sans-serif`
    ctx.textAlign = 'center'
    ctx.textBaseline = 'middle'
    ctx.fillText(op.emoji, op.x, op.y)
  }
  ctx.restore()
}

function traceHighlight(ctx: CanvasRenderingContext2D, op: Extract<Op, { kind: 'shape' }>) {
  const x = Math.min(op.x1, op.x2)
  const y = Math.min(op.y1, op.y2)
  const w = Math.abs(op.x2 - op.x1)
  const h = Math.abs(op.y2 - op.y1)
  if (op.form === 'ellipse') {
    ctx.ellipse(x + w / 2, y + h / 2, Math.max(0.5, w / 2), Math.max(0.5, h / 2), 0, 0, Math.PI * 2)
  } else {
    ctx.rect(x, y, w, h)
  }
}

let highlightShot: HTMLCanvasElement | null = null

/** 先记下底图和全部标注，再把圈外一起压暗，圈内保持原亮度。 */
function paintHighlightMask(
  ctx: CanvasRenderingContext2D,
  highlights: Extract<Op, { kind: 'shape' }>[]
) {
  if (!highlights.length) return
  const width = ctx.canvas.width
  const height = ctx.canvas.height
  if (!highlightShot) highlightShot = document.createElement('canvas')
  if (highlightShot.width !== width || highlightShot.height !== height) {
    highlightShot.width = width
    highlightShot.height = height
  }
  const shot = highlightShot.getContext('2d')
  if (!shot) return
  shot.clearRect(0, 0, width, height)
  shot.drawImage(ctx.canvas, 0, 0)
  const alpha = Math.min(1, Math.max(0.08, highlights[highlights.length - 1].alpha ?? 0.7))
  ctx.save()
  ctx.fillStyle = `rgba(0, 0, 0, ${alpha})`
  ctx.fillRect(0, 0, width, height)
  for (const op of highlights) {
    ctx.save()
    ctx.beginPath()
    traceHighlight(ctx, op)
    ctx.clip()
    ctx.drawImage(highlightShot, 0, 0)
    ctx.restore()
  }
  ctx.restore()
}

function paintHighlightStrokes(ctx: CanvasRenderingContext2D, highlights: Extract<Op, { kind: 'shape' }>[]) {
  for (const op of highlights) {
    if (!op.stroke) continue
    ctx.save()
    ctx.beginPath()
    traceHighlight(ctx, op)
    ctx.strokeStyle = op.color
    ctx.lineWidth = Math.max(1, op.width)
    ctx.setLineDash([])
    ctx.stroke()
    ctx.restore()
  }
}

let inkLayer: HTMLCanvasElement | null = null

export function renderOps(
  ctx: CanvasRenderingContext2D,
  ops: Op[],
  draft: Op | null,
  base: HTMLCanvasElement,
  scale: number
) {
  const marks = draft ? [...ops, draft] : ops
  const highlights = marks.filter(
    (op): op is Extract<Op, { kind: 'shape' }> => op.kind === 'shape' && op.shape === 'highlight'
  )
  const width = ctx.canvas.width
  const height = ctx.canvas.height
  if (!inkLayer) inkLayer = document.createElement('canvas')
  if (inkLayer.width !== width || inkLayer.height !== height) {
    inkLayer.width = width
    inkLayer.height = height
  }
  const ink = inkLayer.getContext('2d')
  if (!ink) return
  ink.clearRect(0, 0, width, height)
  for (const op of marks) {
    if (op.kind === 'erase') {
      ink.save()
      ink.globalCompositeOperation = 'destination-out'
      ink.beginPath()
      ink.arc(op.x, op.y, op.r, 0, Math.PI * 2)
      ink.fill()
      ink.restore()
      continue
    }
    if (op.kind === 'shape' && op.shape === 'highlight') continue
    drawOp(ink, op, base, scale)
  }
  ctx.drawImage(inkLayer, 0, 0)
  if (highlights.length) paintHighlightMask(ctx, highlights)
  paintHighlightStrokes(ctx, highlights)
}
