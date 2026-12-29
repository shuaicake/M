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
      /** 箭头两端：终点 / 双向 / 起点 / 都不带（纯直线） */
      heads?: 'end' | 'both' | 'start' | 'none'
      /** 弯曲量：曲线中点相对弦中点的垂直偏移（物理像素，正负表示两侧） */
      bend?: number
      /** 高亮不透明度，0–1 */
      alpha?: number
      /** 高亮外形 */
      form?: 'rect' | 'ellipse'
      /** 高亮是否描边 */
      stroke?: boolean
    }
  | { kind: 'poly'; points: number[][]; color: string; width: number }
  | { kind: 'watermark'; text: string; color: string; size: number; alpha?: number }
  | { kind: 'pen'; points: number[][]; color: string; width: number; marker: boolean }
  | {
      kind: 'text'
      x: number
      y: number
      /** 已按 maxWidth 自动换行后的行 */
      lines: string[]
      /** 用户输入的原始文本（含换行），再次编辑 / 改字号重新换行用 */
      raw?: string
      color: string
      size: number
      bold?: boolean
      italic?: boolean
      /** 描边宽度（物理像素），0/undefined = 不描边 */
      strokeWidth?: number
      strokeColor?: string
      /** 文字背景：圆角矩形色块 */
      bg?: { color: string; alpha: number; radius: number; padding: number } | null
    }
  | { kind: 'step'; x: number; y: number; index: number; color: string; radius: number }
  | { kind: 'pixel'; mode: 'mosaic' | 'blur'; x: number; y: number; w: number; h: number; /** 强度：马赛克颗粒 / 模糊半径（基准像素，默认 11 / 9） */ strength?: number }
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

/** 常用色板（抄 PixPin）：红/黄/绿/蓝/黑/白，默认主色是红 */
export const COLORS = [
  '#D84A2F',
  '#E3C363',
  '#6AAC61',
  '#5E91E6',
  '#191919',
  '#FFFFFF',
]

/** 文字标注统一字体（PixPin 默认微软雅黑；画布与输入框共用，保证编辑/成稿一致） */
export const TEXT_FONT = '"Microsoft YaHei", "Segoe UI", system-ui, sans-serif'

export function textFont(size: number, bold?: boolean, italic?: boolean) {
  // 默认常规字重（400），只有点了 B 才用 700 —— 之前默认 600 会让没加粗的文字也发胖
  return `${italic ? 'italic ' : ''}${bold ? 700 : 400} ${size}px ${TEXT_FONT}`
}

let measureCanvas: HTMLCanvasElement | null = null
function measureCtx() {
  if (!measureCanvas) measureCanvas = document.createElement('canvas')
  const ctx = measureCanvas.getContext('2d')
  if (ctx) ctx.textBaseline = 'top'
  return ctx
}

/** 按最大宽度自动换行（英文优先在空格处断，中文逐字断） */
export function wrapTextLines(
  ctx: CanvasRenderingContext2D,
  text: string,
  maxWidth: number
): string[] {
  const out: string[] = []
  for (const raw of text.split(/\r?\n/)) {
    if (!raw || ctx.measureText(raw).width <= maxWidth) {
      out.push(raw)
      continue
    }
    let line = ''
    for (let i = 0; i < raw.length; i += 1) {
      const ch = raw[i]
      if (line && ctx.measureText(line + ch).width > maxWidth) {
        const sp = line.lastIndexOf(' ')
        if (sp > 0 && /[A-Za-z0-9]/.test(ch)) {
          out.push(line.slice(0, sp))
          line = line.slice(sp + 1) + ch
        } else {
          out.push(line)
          line = ch
        }
      } else {
        line += ch
      }
    }
    out.push(line)
  }
  return out.length ? out : ['']
}

/** 量文字宽高并拼出文字标注 Op（自动换行） */
export function buildTextOp(input: {
  x: number
  y: number
  raw: string
  color: string
  size: number
  bold?: boolean
  italic?: boolean
  strokeWidth?: number
  strokeColor?: string
  bg?: { color: string; alpha: number; radius: number; padding: number } | null
  maxWidth: number
}): Extract<Op, { kind: 'text' }> {
  const ctx = measureCtx()
  let lines = input.raw.split(/\r?\n/)
  if (ctx) {
    ctx.font = textFont(input.size, input.bold, input.italic)
    lines = wrapTextLines(ctx, input.raw, Math.max(16, input.maxWidth))
  }
  return {
    kind: 'text',
    x: input.x,
    y: input.y,
    raw: input.raw,
    lines,
    color: input.color,
    size: input.size,
    bold: input.bold || undefined,
    italic: input.italic || undefined,
    strokeWidth: input.strokeWidth && input.strokeWidth > 0 ? input.strokeWidth : undefined,
    strokeColor: input.strokeWidth && input.strokeWidth > 0 ? input.strokeColor : undefined,
    bg: input.bg || null,
  }
}

/** 量一条已排版文字标注的真实宽高（物理像素），点选/选中框用，避免中文按 0.62 估算偏小 */
export function measureOpText(op: Extract<Op, { kind: 'text' }>) {
  const ctx = measureCtx()
  const fallbackW = Math.max(0, ...op.lines.map((line) => line.length)) * op.size * 0.62
  const height = op.lines.length * op.size * 1.32
  if (!ctx) return { width: fallbackW, height }
  ctx.font = textFont(op.size, op.bold, op.italic)
  let width = 0
  for (const line of op.lines) width = Math.max(width, ctx.measureText(line).width)
  return { width: width || fallbackW, height }
}

/** 量一段文字在给定字号下的宽（CSS px），给输入框定尺寸用 */
export function measureTextWidth(
  text: string,
  size: number,
  bold?: boolean,
  italic?: boolean,
  maxWidth = 99999
) {
  const ctx = measureCtx()
  if (!ctx) return { width: Math.min(maxWidth, text.length * size * 0.6), lines: text.split(/\r?\n/) }
  ctx.font = textFont(size, bold, italic)
  const lines = wrapTextLines(ctx, text, Math.max(12, maxWidth))
  let width = 0
  for (const line of lines) width = Math.max(width, ctx.measureText(line).width)
  return { width, lines }
}

/** 箭头/直线带弯曲时的二次贝塞尔控制点：曲线中点落在弦中点垂直偏移 bend 处 */
export function arrowCtrl(x1: number, y1: number, x2: number, y2: number, bend = 0) {
  const dx = x2 - x1
  const dy = y2 - y1
  const len = Math.hypot(dx, dy) || 1
  const nx = -dy / len
  const ny = dx / len
  return { cx: (x1 + x2) / 2 + nx * bend * 2, cy: (y1 + y2) / 2 + ny * bend * 2 }
}

/** 曲线中点（t = 0.5） */
export function arrowMid(x1: number, y1: number, x2: number, y2: number, bend = 0) {
  const { cx, cy } = arrowCtrl(x1, y1, x2, y2, bend)
  return { x: (x1 + 2 * cx + x2) / 4, y: (y1 + 2 * cy + y2) / 4 }
}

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
  heads: 'end' | 'both' | 'start' | 'none',
  bend = 0
) {
  const curved = Math.abs(bend) > 0.01
  const ctrl = arrowCtrl(x1, y1, x2, y2, bend)
  const angle = Math.atan2(y2 - ctrl.cy, x2 - ctrl.cx)
  const startAngle = Math.atan2(ctrl.cy - y1, ctrl.cx - x1)
  const head = Math.max(16, width * 5.2)
  const wing = Math.PI / 8
  const neck = head * 0.72
  if (!curved && heads === 'none') {
    ctx.beginPath()
    ctx.moveTo(x1, y1)
    ctx.lineTo(x2, y2)
    ctx.stroke()
    ctx.setLineDash([])
    return
  }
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
    const dir = curved ? startAngle : angle
    sx += Math.cos(dir) * neck
    sy += Math.sin(dir) * neck
  }
  ctx.beginPath()
  ctx.moveTo(sx, sy)
  if (curved) ctx.quadraticCurveTo(ctrl.cx, ctrl.cy, ex, ey)
  else ctx.lineTo(ex, ey)
  ctx.stroke()
  ctx.setLineDash([])
  if (heads === 'end' || heads === 'both') paintHead(x2, y2, curved ? angle : angle)
  if (heads === 'start' || heads === 'both') paintHead(x1, y1, curved ? startAngle + Math.PI : angle + Math.PI)
}

/** 居中描边（和 PixPin 一样）：线宽以路径为中心往两边对称变粗/变细，不是只往外长 */
function strokeCentered(
  ctx: CanvasRenderingContext2D,
  trace: () => void,
  width: number
) {
  ctx.save()
  ctx.beginPath()
  trace()
  ctx.lineWidth = Math.max(1, width)
  ctx.lineJoin = 'round'
  ctx.lineCap = 'round'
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
      // 居中描边：加粗/变细以边线为中心向内外对称变化
      strokeCentered(ctx, trace, op.width)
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
      strokeCentered(ctx, trace, op.width)
    } else if (op.shape === 'line') {
      // 直线也带两端箭头状态：heads 为空或 none 就是纯直线（bend 非 0 时画成曲线）
      if (op.heads && op.heads !== 'none') {
        drawArrow(ctx, op.x1, op.y1, op.x2, op.y2, op.width, op.heads, op.bend || 0)
      } else if (Math.abs(op.bend || 0) > 0.01) {
        const ctrl = arrowCtrl(op.x1, op.y1, op.x2, op.y2, op.bend)
        ctx.beginPath()
        ctx.moveTo(op.x1, op.y1)
        ctx.quadraticCurveTo(ctrl.cx, ctrl.cy, op.x2, op.y2)
        ctx.stroke()
        ctx.setLineDash([])
      } else {
        ctx.beginPath()
        ctx.moveTo(op.x1, op.y1)
        ctx.lineTo(op.x2, op.y2)
        ctx.stroke()
      }
    } else {
      drawArrow(ctx, op.x1, op.y1, op.x2, op.y2, op.width, op.heads || 'end', op.bend || 0)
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
    ctx.globalAlpha = Math.max(0.05, Math.min(0.9, op.alpha ?? 0.28))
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
    ctx.font = textFont(op.size, op.bold, op.italic)
    ctx.textBaseline = 'top'
    ctx.lineJoin = 'round'
    const lineHeight = op.size * 1.32
    // 背景：圆角矩形色块托在整段文字后面（PixPin 的背景功能）
    if (op.bg && op.bg.alpha > 0) {
      let maxW = 0
      for (const line of op.lines) maxW = Math.max(maxW, ctx.measureText(line).width)
      const pad = Math.max(0, op.bg.padding)
      const boxW = maxW + pad * 2
      const boxH = op.lines.length * lineHeight + pad * 0.9
      ctx.save()
      ctx.globalAlpha = Math.max(0, Math.min(1, op.bg.alpha))
      ctx.fillStyle = op.bg.color
      ctx.beginPath()
      ctx.roundRect(op.x - pad, op.y - pad * 0.4, boxW, boxH, Math.min(op.bg.radius, boxW / 2, boxH / 2))
      ctx.fill()
      ctx.restore()
    }
    const sw = op.strokeWidth ?? 0
    op.lines.forEach((line, index) => {
      const y = op.y + index * lineHeight
      if (sw > 0) {
        ctx.lineWidth = sw
        ctx.strokeStyle = op.strokeColor || 'rgba(0, 0, 0, 0.72)'
        ctx.strokeText(line, op.x, y)
      }
      ctx.fillStyle = op.color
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
    // 强度（基准像素）：马赛克=颗粒块大小，模糊=半径；没传时用原来的默认值
    const strength = Math.max(2, op.strength ?? (op.mode === 'blur' ? 9 : 11))
    ctx.beginPath()
    ctx.rect(x, y, width, height)
    ctx.clip()
    if (op.mode === 'blur') {
      ctx.filter = `blur(${Math.max(2, Math.round(strength * scale))}px)`
      ctx.drawImage(base, 0, 0)
      ctx.filter = 'none'
    } else {
      const block = Math.max(2, Math.round(strength * scale))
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

function traceHighlight(ctx: CanvasRenderingContext2D, op: Extract<Op, { kind: 'shape' }>, ox = 0, oy = 0) {
  const x = Math.min(op.x1, op.x2) + ox
  const y = Math.min(op.y1, op.y2) + oy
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
  highlights: Extract<Op, { kind: 'shape' }>[],
  ox = 0,
  oy = 0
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
    traceHighlight(ctx, op, ox, oy)
    ctx.clip()
    ctx.drawImage(highlightShot, 0, 0)
    ctx.restore()
  }
  ctx.restore()
}

function paintHighlightStrokes(
  ctx: CanvasRenderingContext2D,
  highlights: Extract<Op, { kind: 'shape' }>[],
  ox = 0,
  oy = 0
) {
  for (const op of highlights) {
    if (!op.stroke) continue
    ctx.save()
    ctx.beginPath()
    traceHighlight(ctx, op, ox, oy)
    ctx.strokeStyle = op.color
    ctx.lineWidth = Math.max(1, op.width)
    ctx.setLineDash([])
    ctx.stroke()
    ctx.restore()
  }
}

let inkLayer: HTMLCanvasElement | null = null

/**
 * 把标注画到 ctx 上。
 * ox / oy：标注坐标系原点在 ctx 画布里的偏移（Overlay 里画布铺满整屏，
 * 标注坐标是相对选区左上角的 —— 选区移动后有些标注相对坐标为负，必须平移
 * 到整屏坐标再进临时层，否则「选区上/左外侧」的标注会被临时层边界裁掉）。
 */
export function renderOps(
  ctx: CanvasRenderingContext2D,
  ops: Op[],
  draft: Op | null,
  base: HTMLCanvasElement,
  scale: number,
  ox = 0,
  oy = 0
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
  ink.save()
  ink.translate(ox, oy)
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
  ink.restore()
  ctx.drawImage(inkLayer, 0, 0)
  if (highlights.length) paintHighlightMask(ctx, highlights, ox, oy)
  paintHighlightStrokes(ctx, highlights, ox, oy)
}
