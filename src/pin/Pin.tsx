import { useEffect, useRef, useState } from 'react'

type ResizeDir = 'n' | 's' | 'e' | 'w' | 'ne' | 'nw' | 'se' | 'sw'

const RESIZE_DIRS: ResizeDir[] = ['n', 's', 'e', 'w', 'ne', 'nw', 'se', 'sw']

function clamp(value: number, min: number, max: number) {
  return Math.min(max, Math.max(min, value))
}

function loadImage(src: string) {
  return new Promise<HTMLImageElement>((resolve) => {
    const image = new Image()
    image.onload = () => resolve(image)
    image.onerror = () => resolve(image)
    image.src = src
  })
}


type OcrBoxWord = { text: string; x: number; y: number; w: number; h: number }
type OcrBoxLine = {
  text: string
  x: number
  y: number
  w: number
  h: number
  words?: OcrBoxWord[]
}
type TextPos = { line: number; offset: number }
type TextSel = { anchor: TextPos; focus: TextPos }
type TextStyle = 'highlight' | 'wavy' | 'line' | 'strike'
type TextMark = { id: number; style: TextStyle; rects: { x: number; y: number; w: number; h: number }[] }
type LineSeg = { from: number; to: number; x: number; w: number }

function normalizeSel(sel: TextSel): { start: TextPos; end: TextPos } {
  const { anchor, focus } = sel
  if (anchor.line < focus.line || (anchor.line === focus.line && anchor.offset <= focus.offset)) {
    return { start: anchor, end: focus }
  }
  return { start: focus, end: anchor }
}

/** 把 OCR 逐词框对齐到整行文字下标；对不上返回 null，退回整行等比估算 */
function lineSegs(line: OcrBoxLine): LineSeg[] | null {
  const words = line.words
  if (!words || !words.length) return null
  const segs: LineSeg[] = []
  let cursor = 0
  for (const word of words) {
    const wt = word.text
    if (!wt) continue
    let idx = line.text.indexOf(wt, cursor)
    if (idx < 0) {
      const stripped = wt.replace(/\s+/g, '')
      if (stripped) {
        idx = line.text.indexOf(stripped, cursor)
        if (idx >= 0) {
          segs.push({ from: idx, to: idx + stripped.length, x: word.x, w: Math.max(1, word.w) })
          cursor = idx + stripped.length
          continue
        }
      }
      return null
    }
    segs.push({ from: idx, to: idx + wt.length, x: word.x, w: Math.max(1, word.w) })
    cursor = idx + wt.length
  }
  return segs.length ? segs : null
}

function offsetToX(line: OcrBoxLine, offset: number): number {
  const len = line.text.length
  const off = clamp(offset, 0, len)
  if (off <= 0) return line.x
  if (off >= len) return line.x + line.w
  const segs = lineSegs(line)
  if (!segs) return line.x + (line.w * off) / Math.max(1, len)
  let prevEnd = 0
  let prevX = line.x
  for (const seg of segs) {
    if (off <= seg.from) {
      const span = Math.max(1, seg.from - prevEnd)
      return prevX + ((seg.x - prevX) * (off - prevEnd)) / span
    }
    if (off <= seg.to) {
      const wlen = Math.max(1, seg.to - seg.from)
      return seg.x + (seg.w * (off - seg.from)) / wlen
    }
    prevEnd = seg.to
    prevX = seg.x + seg.w
  }
  const span = Math.max(1, len - prevEnd)
  return prevX + ((line.x + line.w - prevX) * (off - prevEnd)) / span
}

function xToOffset(line: OcrBoxLine, ix: number): number {
  const len = line.text.length
  if (ix <= line.x) return 0
  if (ix >= line.x + line.w) return len
  const segs = lineSegs(line)
  if (!segs) return clamp(Math.round(((ix - line.x) / Math.max(1, line.w)) * len), 0, len)
  let prev: LineSeg | null = null
  for (const seg of segs) {
    if (ix > seg.x + seg.w) {
      prev = seg
      continue
    }
    if (ix < seg.x) {
      if (!prev) return seg.from
      const mid = (prev.x + prev.w + seg.x) / 2
      return ix < mid ? prev.to : seg.from
    }
    const wlen = Math.max(1, seg.to - seg.from)
    return clamp(
      Math.round(seg.from + ((ix - seg.x) / Math.max(1, seg.w)) * wlen),
      seg.from,
      seg.to
    )
  }
  return len
}

function selectionRects(lines: OcrBoxLine[], start: TextPos, end: TextPos) {
  const rects: { x: number; y: number; w: number; h: number }[] = []
  for (let i = start.line; i <= end.line; i += 1) {
    const line = lines[i]
    if (!line) continue
    const len = Math.max(1, line.text.length)
    const from = i === start.line ? clamp(start.offset, 0, len) : 0
    const to = i === end.line ? clamp(end.offset, 0, len) : len
    if (to <= from) continue
    if (from === 0 && to === len) {
      rects.push({ x: line.x, y: line.y, w: line.w, h: line.h })
    } else {
      const x1 = offsetToX(line, from)
      const x2 = offsetToX(line, to)
      if (x2 > x1) rects.push({ x: x1, y: line.y, w: x2 - x1, h: line.h })
    }
  }
  return rects
}

function selectionText(lines: OcrBoxLine[], start: TextPos, end: TextPos) {
  const out: string[] = []
  for (let i = start.line; i <= end.line; i += 1) {
    const line = lines[i]
    if (!line) continue
    const len = Math.max(1, line.text.length)
    const from = i === start.line ? clamp(start.offset, 0, len) : 0
    const to = i === end.line ? clamp(end.offset, 0, len) : len
    out.push(line.text.slice(from, to))
  }
  return out.join('\n')
}

function wavyPath(r: { x: number; y: number; w: number; h: number }) {
  const amp = Math.max(1.5, r.h * 0.11)
  const period = Math.max(5.5, r.h * 0.42)
  const baseY = r.y + r.h * 0.93
  const steps = Math.max(4, Math.ceil((r.w / period) * 8))
  const dx = r.w / steps
  const parts: string[] = [`M ${r.x.toFixed(1)} ${baseY.toFixed(1)}`]
  for (let i = 1; i <= steps; i += 1) {
    const x = r.x + dx * i
    const y = baseY + Math.sin(((x - r.x) / period) * Math.PI * 2) * amp
    parts.push(`L ${x.toFixed(1)} ${y.toFixed(1)}`)
  }
  return parts.join(' ')
}

const MARK_COLOR: Record<TextStyle, string> = {
  highlight: 'rgba(255, 214, 64, 0.42)',
  wavy: '#3388ff',
  line: '#3388ff',
  strike: '#e5484d',
}

function drawTextMarks(ctx: CanvasRenderingContext2D, marks: TextMark[]) {
  for (const mark of marks) {
    for (const r of mark.rects) {
      if (mark.style === 'highlight') {
        ctx.fillStyle = MARK_COLOR.highlight
        ctx.fillRect(r.x, r.y, r.w, r.h)
        continue
      }
      ctx.strokeStyle = MARK_COLOR[mark.style]
      ctx.lineWidth = Math.max(1.2, r.h * 0.08)
      ctx.lineCap = 'round'
      ctx.lineJoin = 'round'
      ctx.beginPath()
      if (mark.style === 'wavy') {
        const amp = Math.max(1.5, r.h * 0.11)
        const period = Math.max(5.5, r.h * 0.42)
        const baseY = r.y + r.h * 0.93
        const steps = Math.max(4, Math.ceil((r.w / period) * 8))
        const dx = r.w / steps
        ctx.moveTo(r.x, baseY)
        for (let i = 1; i <= steps; i += 1) {
          const x = r.x + dx * i
          ctx.lineTo(x, baseY + Math.sin(((x - r.x) / period) * Math.PI * 2) * amp)
        }
      } else {
        const y = mark.style === 'strike' ? r.y + r.h * 0.52 : r.y + r.h * 0.92
        ctx.moveTo(r.x, y)
        ctx.lineTo(r.x + r.w, y)
      }
      ctx.stroke()
    }
  }
}

export function Pin() {
  const cap = window.m?.capture
  const [id, setId] = useState<string | null>(null)
  const [src, setSrc] = useState('')
  const [tip, setTip] = useState('')
  // 当前贴图窗口的位置与逻辑宽高（前端自己记着，缩放/拖边/方向键都基于它算）
  const [win, setWin] = useState({ x: 0, y: 0, w: 0, h: 0 })
  const [base, setBase] = useState({ w: 0, h: 0 }) // 100% 基准显示尺寸
  const [opacity, setOpacity] = useState(1)
  const [topmost, setTopmost] = useState(true)
  const [locked, setLocked] = useState(false)
  const [through, setThrough] = useState(false)
  const [shadow, setShadow] = useState(true)
  /** 鼠标穿透时：光标移到贴图上临时恢复交互，显示「退出穿透」小条 */
  const [throughHover, setThroughHover] = useState(false)
  const [focused, setFocused] = useState(true)
  /** 图片首帧画好、窗口首次显示完成前不加阴影渐变，避免出现时闪一下 */
  const [shown, setShown] = useState(false)
  const [ocr, setOcr] = useState<{ text: string; lines: OcrBoxLine[] }>({ text: '', lines: [] })
  const [nat, setNat] = useState({ w: 0, h: 0 })
  const [sel, setSel] = useState<TextSel | null>(null)
  const [textMenu, setTextMenu] = useState<{ left: number; top: number } | null>(null)
  const [marks, setMarks] = useState<TextMark[]>([])
  const [textSelectable, setTextSelectable] = useState(true)
  const [overText, setOverText] = useState(false)

  const idRef = useRef<string | null>(null)
  const srcRef = useRef('')
  const originRef = useRef('')
  const originBaseRef = useRef({ w: 0, h: 0 })
  const winRef = useRef(win)
  const baseRef = useRef(base)
  const opacityRef = useRef(opacity)
  const topRef = useRef(topmost)
  const lockRef = useRef(locked)
  const throughRef = useRef(through)
  const shadowRef = useRef(shadow)
  const throughHoverRef = useRef(false)
  /** 开启穿透前的透明度，退出时还原 */
  const opacityBeforeRef = useRef<number | null>(null)
  const cardRef = useRef<HTMLDivElement | null>(null)
  const imgRef = useRef<HTMLImageElement | null>(null)
  const ocrRef = useRef(ocr)
  const natRef = useRef(nat)
  const selRef = useRef<TextSel | null>(null)
  const textMenuRef = useRef<{ left: number; top: number } | null>(null)
  const marksRef = useRef<TextMark[]>([])
  /** 文字标注的撤销/重做栈（存整份 marks 快照） */
  const undoMarksRef = useRef<TextMark[][]>([])
  const redoMarksRef = useRef<TextMark[][]>([])
  const textSelectableRef = useRef(true)
  const overTextRef = useRef(false)
  const textDragRef = useRef<{ anchor: TextPos } | null>(null)
  const markSeq = useRef(0)
  const shownSentRef = useRef(false)
  const dragRef = useRef<{ cx: number; cy: number } | null>(null)
  const resizeRef = useRef<{
    dir: ResizeDir
    sx: number
    sy: number
    w: number
    h: number
    x: number
    y: number
  } | null>(null)
  /** 中键：记录重置前的缩放/透明度，再按一次恢复 */
  const lastViewRef = useRef<{ w: number; h: number; opacity: number } | null>(null)
  const runActionRef = useRef<(action: string) => void>(() => {})

  idRef.current = id
  srcRef.current = src
  winRef.current = win
  baseRef.current = base
  opacityRef.current = opacity
  topRef.current = topmost
  lockRef.current = locked
  throughRef.current = through
  shadowRef.current = shadow
  ocrRef.current = ocr
  natRef.current = nat
  textSelectableRef.current = textSelectable
  overTextRef.current = overText

  // 挂载后主动问后端「当前窗口是哪张贴图」（pin:init 事件可能早于监听丢失）
  useEffect(() => {
    let alive = true
    void (async () => {
      if (!cap) return
      const current = await cap.pinCurrent().catch(() => null)
      if (!alive) return
      if (current?.id) setId(current.id)
      if (current?.dataUrl && !srcRef.current) setSrc(current.dataUrl)
    })()
    return () => {
      alive = false
    }
  }, [cap])

  useEffect(() => {
    const off = cap?.onPinInit((payload) => setId(payload.id))
    return () => off?.()
  }, [cap])

  useEffect(() => {
    if (!id || !cap) return
    void cap
      .pinGet(id)
      .then((data) => {
        if (!data) return
        if (data.dataUrl) {
          setSrc(data.dataUrl)
          if (!originRef.current) originRef.current = data.dataUrl
        }
        const w = Math.round(data.width)
        const h = Math.round(data.height)
        if (w > 0 && h > 0) {
          if (!baseRef.current.w) {
            setBase({ w, h })
            originBaseRef.current = { w, h }
          }
          setWin({
            x: data.x ?? winRef.current.x,
            y: data.y ?? winRef.current.y,
            w,
            h,
          })
        }
        if (data.through && !throughRef.current) {
          // 页面重载后恢复穿透状态（Rust 侧窗口仍处于忽略鼠标状态）
          throughRef.current = true
          setThrough(true)
          opacityBeforeRef.current = 1
          setOpacity(0.5)
          opacityRef.current = 0.5
        }
      })
      .catch(() => {})
  }, [id, cap])

  // 窗口建好后一直是隐藏的：等图片解码完成并真正完成一帧绘制，再让 Rust 以最终
  // 尺寸/位置直接 show 出来（不再走系统打开动画，也不会先露出空窗）
  useEffect(() => {
    if (!id || !src || nat.w <= 0 || shownSentRef.current) return
    let raf1 = 0
    let raf2 = 0
    const timer = window.setTimeout(() => {
      raf1 = window.requestAnimationFrame(() => {
        raf2 = window.requestAnimationFrame(() => {
          if (shownSentRef.current) return
          shownSentRef.current = true
          setShown(true)
          if (idRef.current) void cap?.pinReady?.(idRef.current)
        })
      })
    }, 16)
    return () => {
      window.clearTimeout(timer)
      window.cancelAnimationFrame(raf1)
      window.cancelAnimationFrame(raf2)
    }
  }, [id, src, nat.w, cap])

  useEffect(() => {
    if (!tip || tip === '正在识别…') return
    const timer = window.setTimeout(() => setTip(''), 1600)
    return () => window.clearTimeout(timer)
  }, [tip])

  // 贴图打开 / 图像变换后后台 OCR 出文字行坐标，用作可划选的文本层
  useEffect(() => {
    selRef.current = null
    setSel(null)
    textMenuRef.current = null
    setTextMenu(null)
    overTextRef.current = false
    setOverText(false)
    marksRef.current = []
    setMarks([])
    undoMarksRef.current = []
    redoMarksRef.current = []
    if (!src || !cap?.ocrDetail) {
      setOcr({ text: '', lines: [] })
      return
    }
    let alive = true
    const timer = window.setTimeout(() => {
      void cap
        .ocrDetail(src)
        .then((detail) => {
          if (!alive) return
          const lines = (detail?.lines || []).filter((line) => line.text && line.w > 0 && line.h > 0)
          setOcr({ text: detail?.text || '', lines })
        })
        .catch(() => {
          if (alive) setOcr({ text: '', lines: [] })
        })
    }, 120)
    return () => {
      alive = false
      window.clearTimeout(timer)
    }
  }, [src, cap])

  const tipShow = (text: string) => setTip(text)
  const tipLocked = () => tipShow('已锁定，右键解锁')

  const applySel = (next: TextSel | null) => {
    selRef.current = next
    setSel(next)
  }

  const applyTextMenu = (next: { left: number; top: number } | null) => {
    textMenuRef.current = next
    setTextMenu(next)
  }

  const clearSelection = () => {
    applySel(null)
    applyTextMenu(null)
  }

  /** 把当前 src 连同文字标注（荧光笔/波浪线等）合成一张图，复制/保存时带上标注 */
  const composeImage = async () => {
    const base = srcRef.current
    const list = marksRef.current
    if (!base || !list.length) return base
    const img = await loadImage(base)
    if (!img.naturalWidth) return base
    const canvas = document.createElement('canvas')
    canvas.width = img.naturalWidth
    canvas.height = img.naturalHeight
    const ctx = canvas.getContext('2d')
    if (!ctx) return base
    ctx.drawImage(img, 0, 0)
    drawTextMarks(ctx, list)
    return canvas.toDataURL('image/png')
  }

  const copyImage = async () => {
    const src = await composeImage()
    if (!src) return
    const ok = await cap?.copy(src)
    tipShow(ok === false ? '复制失败' : '已复制图像')
  }

  const saveImage = async () => {
    const src = await composeImage()
    if (!src) return
    const path = await cap?.saveAs(src)
    if (path) tipShow('已保存')
  }

  const textPoint = (clientX: number, clientY: number): { ix: number; iy: number } | null => {
    const card = cardRef.current
    const n = natRef.current
    if (!card || !n.w || !n.h) return null
    const box = card.getBoundingClientRect()
    if (box.width <= 0 || box.height <= 0) return null
    return {
      ix: ((clientX - box.left) / box.width) * n.w,
      iy: ((clientY - box.top) / box.height) * n.h,
    }
  }

  /** 指针落到哪一行文字的哪个字符位置；fallback=true 时拖出文字区域也吸附到最近行 */
  const hitTextPos = (clientX: number, clientY: number, fallback = false): TextPos | null => {
    const lines = ocrRef.current.lines
    if (!lines.length) return null
    const pt = textPoint(clientX, clientY)
    if (!pt) return null
    let best = -1
    let bestDist = Infinity
    for (let i = 0; i < lines.length; i += 1) {
      const l = lines[i]
      const padY = l.h * 0.28
      const padX = l.h * 0.5
      if (pt.ix >= l.x - padX && pt.ix <= l.x + l.w + padX && pt.iy >= l.y - padY && pt.iy <= l.y + l.h + padY) {
        const d = Math.abs(pt.iy - (l.y + l.h / 2))
        if (d < bestDist) {
          bestDist = d
          best = i
        }
      }
    }
    if (best < 0) {
      if (!fallback) return null
      let nearest = 0
      let nd = Infinity
      for (let i = 0; i < lines.length; i += 1) {
        const d = Math.abs(pt.iy - (lines[i].y + lines[i].h / 2))
        if (d < nd) {
          nd = d
          nearest = i
        }
      }
      const line = lines[nearest]
      const len = Math.max(1, line.text.length)
      if (nearest === 0 && pt.iy < line.y) return { line: 0, offset: 0 }
      if (nearest === lines.length - 1 && pt.iy > line.y + line.h) return { line: nearest, offset: len }
      return { line: nearest, offset: xToOffset(line, pt.ix) }
    }
    const line = lines[best]
    return { line: best, offset: xToOffset(line, pt.ix) }
  }

  const copyTextSafe = async (text: string) => {
    if (!text) return false
    const ok = await cap?.copyText(text).catch(() => false)
    if (ok === false || ok == null) {
      try {
        await navigator.clipboard.writeText(text)
        return true
      } catch {
        return false
      }
    }
    return true
  }

  const copySelection = async () => {
    const current = selRef.current
    const lines = ocrRef.current.lines
    if (!current || !lines.length) return
    const { start, end } = normalizeSel(current)
    const text = selectionText(lines, start, end)
    if (!text) return
    const ok = await copyTextSafe(text)
    clearSelection()
    tipShow(ok ? '已复制所选文字' : '复制失败')
  }

  const copyAllText = async () => {
    const source = ocrRef.current
    const text = (source.text || source.lines.map((line) => line.text).join('\n')).trim()
    if (!text) {
      tipShow('没有检测到文字')
      return
    }
    const ok = await copyTextSafe(text)
    tipShow(ok ? '已复制全部文字' : '复制失败')
  }

  const applyMarks = (next: TextMark[]) => {
    marksRef.current = next
    setMarks(next)
  }

  const applyTextMark = (style: TextStyle) => {
    const current = selRef.current
    const lines = ocrRef.current.lines
    if (!current || !lines.length) return
    const { start, end } = normalizeSel(current)
    const rects = selectionRects(lines, start, end)
    if (!rects.length) return
    markSeq.current += 1
    const mark: TextMark = { id: markSeq.current, style, rects }
    undoMarksRef.current = [...undoMarksRef.current, marksRef.current]
    redoMarksRef.current = []
    applyMarks([...marksRef.current, mark])
    clearSelection()
    tipShow(
      style === 'highlight'
        ? '已用荧光笔高亮 · Ctrl+Z 可撤销'
        : style === 'wavy'
          ? '已加波浪线 · Ctrl+Z 可撤销'
          : style === 'line'
            ? '已加直线 · Ctrl+Z 可撤销'
            : '已加删除线 · Ctrl+Z 可撤销'
    )
  }

  const undoMark = () => {
    if (lockRef.current) return tipLocked()
    const stack = undoMarksRef.current
    if (!stack.length) {
      tipShow('没有可撤销的标注')
      return
    }
    const prev = stack[stack.length - 1]
    undoMarksRef.current = stack.slice(0, -1)
    redoMarksRef.current = [...redoMarksRef.current, marksRef.current]
    applyMarks(prev)
    clearSelection()
    tipShow('已撤销标注 · Ctrl+Y 重做')
  }

  const redoMark = () => {
    if (lockRef.current) return tipLocked()
    const stack = redoMarksRef.current
    if (!stack.length) {
      tipShow('没有可重做的标注')
      return
    }
    const next = stack[stack.length - 1]
    redoMarksRef.current = stack.slice(0, -1)
    undoMarksRef.current = [...undoMarksRef.current, marksRef.current]
    applyMarks(next)
    clearSelection()
    tipShow('已重做标注')
  }

  const clearMarks = () => {
    if (lockRef.current) return tipLocked()
    if (!marksRef.current.length) {
      tipShow('没有文字标注')
      return
    }
    undoMarksRef.current = [...undoMarksRef.current, marksRef.current]
    redoMarksRef.current = []
    applyMarks([])
    clearSelection()
    tipShow('已清除全部标注 · Ctrl+Z 可撤销')
  }

  const toggleTextSelect = () => {
    const next = !textSelectableRef.current
    textSelectableRef.current = next
    setTextSelectable(next)
    if (!next) clearSelection()
    overTextRef.current = false
    setOverText(false)
    tipShow(next ? '文本可选择：开' : '文本可选择：关')
  }

  const selectAllText = () => {
    const lines = ocrRef.current.lines
    if (!lines.length) {
      tipShow('没有检测到文字')
      return
    }
    const last = lines.length - 1
    applyTextMenu(null)
    applySel({
      anchor: { line: 0, offset: 0 },
      focus: { line: last, offset: lines[last].text.length },
    })
  }

  const showTextMenu = (current: TextSel) => {
    const lines = ocrRef.current.lines
    const { start, end } = normalizeSel(current)
    const rects = selectionRects(lines, start, end)
    if (!rects.length) {
      applyTextMenu(null)
      return
    }
    const card = cardRef.current
    const cw = card?.clientWidth || winRef.current.w
    const ch = card?.clientHeight || winRef.current.h
    const n = natRef.current
    const sx = n.w ? cw / n.w : 1
    const sy = n.h ? ch / n.h : 1
    const minX = Math.min(...rects.map((r) => r.x)) * sx
    const maxX = Math.max(...rects.map((r) => r.x + r.w)) * sx
    const minY = Math.min(...rects.map((r) => r.y)) * sy
    const maxY = Math.max(...rects.map((r) => r.y + r.h)) * sy
    const menuW = Math.min(282, Math.max(120, cw - 12))
    const menuH = 58
    const left = clamp((minX + maxX) / 2 - menuW / 2, 6, Math.max(6, cw - menuW - 6))
    const top = minY - menuH - 10 >= 6 ? minY - menuH - 10 : Math.min(Math.max(6, ch - menuH - 6), maxY + 10)
    applyTextMenu({ left, top })
  }

  const ocrCopy = async () => {
    if (!srcRef.current || !cap) return
    tipShow('正在识别…')
    try {
      const text = (await cap.ocr(srcRef.current)).trim()
      if (!text) {
        tipShow('没有识别到文字')
        return
      }
      await cap.copyText(text)
      tipShow('文字已复制')
    } catch {
      tipShow('识别失败')
    }
  }

  const closePin = async () => {
    if (lockRef.current) {
      tipLocked()
      return
    }
    if (idRef.current) await cap?.pinClose(idRef.current)
  }

  const commitImage = async (nextSrc: string, nextWinW: number, nextWinH: number) => {
    const pinId = idRef.current
    if (!pinId) return
    setSrc(nextSrc)
    setWin((value) => ({ ...value, w: nextWinW, h: nextWinH }))
    await cap?.pinSetImage(pinId, nextSrc, nextWinW, nextWinH)
  }

  const rotate = async (dir: 'right' | 'left') => {
    if (lockRef.current) return tipLocked()
    const img = await loadImage(srcRef.current)
    if (!img.naturalWidth) return
    const canvas = document.createElement('canvas')
    canvas.width = img.naturalHeight
    canvas.height = img.naturalWidth
    const ctx = canvas.getContext('2d')
    if (!ctx) return
    ctx.translate(canvas.width / 2, canvas.height / 2)
    ctx.rotate(dir === 'right' ? Math.PI / 2 : -Math.PI / 2)
    ctx.drawImage(img, -img.naturalWidth / 2, -img.naturalHeight / 2)
    const next = canvas.toDataURL('image/png')
    const v = winRef.current
    const pinId = idRef.current
    const w = v.w
    const h = v.h
    // 绕贴图中心旋转：宽高互换后把窗口左上角往回挪一半，中心点保持不动
    const nx = Math.round(v.x + (w - h) / 2)
    const ny = Math.round(v.y + (h - w) / 2)
    setBase((value) => ({ w: value.h, h: value.w }))
    await commitImage(next, h, w)
    setWin((value) => ({ ...value, x: nx, y: ny }))
    if (pinId) await cap?.pinResize(pinId, nx, ny, h, w)
    tipShow(dir === 'right' ? '向右旋转 90°' : '向左旋转 90°')
  }

  const flip = async (horizontal: boolean) => {
    if (lockRef.current) return tipLocked()
    const img = await loadImage(srcRef.current)
    if (!img.naturalWidth) return
    const canvas = document.createElement('canvas')
    canvas.width = img.naturalWidth
    canvas.height = img.naturalHeight
    const ctx = canvas.getContext('2d')
    if (!ctx) return
    if (horizontal) {
      ctx.translate(canvas.width, 0)
      ctx.scale(-1, 1)
    } else {
      ctx.translate(0, canvas.height)
      ctx.scale(1, -1)
    }
    ctx.drawImage(img, 0, 0)
    const next = canvas.toDataURL('image/png')
    await commitImage(next, winRef.current.w, winRef.current.h)
    tipShow(horizontal ? '水平翻转' : '垂直翻转')
  }

  const applyFilter = async (filter: string, tip: string) => {
    if (lockRef.current) return tipLocked()
    const img = await loadImage(srcRef.current)
    if (!img.naturalWidth) return
    const canvas = document.createElement('canvas')
    canvas.width = img.naturalWidth
    canvas.height = img.naturalHeight
    const ctx = canvas.getContext('2d')
    if (!ctx) return
    ctx.filter = filter
    ctx.drawImage(img, 0, 0)
    const next = canvas.toDataURL('image/png')
    await commitImage(next, winRef.current.w, winRef.current.h)
    tipShow(tip)
  }

  const resetImage = async () => {
    if (lockRef.current) return tipLocked()
    if (!originRef.current) return
    const ob = originBaseRef.current
    setBase({ w: ob.w, h: ob.h })
    await commitImage(originRef.current, ob.w, ob.h)
    tipShow('已重置图像处理')
  }

  const setPinOpacity = (value: number, showTip = true) => {
    const next = clamp(Math.round(value * 100) / 100, 0.1, 1)
    if (next === opacityRef.current) return
    setOpacity(next)
    opacityRef.current = next
    if (showTip) tipShow(`不透明度 ${Math.round(next * 100)}%`)
  }

  const zoomBy = async (factor: number) => {
    const b = baseRef.current
    const v = winRef.current
    const pinId = idRef.current
    if (!b.w || !v.w || !pinId) return
    const ratio = v.h / v.w
    let newW = v.w * factor
    const minW = b.w * 0.1
    const maxW = b.w * 8
    newW = clamp(newW, minW, maxW)
    const newH = Math.max(24, newW * ratio)
    newW = Math.max(24, newW)
    if (Math.abs(newW - v.w) < 0.3 && Math.abs(newH - v.h) < 0.3) return
    setWin((value) => ({ ...value, w: newW, h: newH }))
    await cap?.pinResize(pinId, null, null, newW, newH)
    tipShow(`${Math.round((newW / b.w) * 100)}%`)
  }

  const resetView = async () => {
    const b = baseRef.current
    const v = winRef.current
    const pinId = idRef.current
    if (!b.w || !pinId) return
    const atReset = Math.abs(v.w - b.w) < 1 && opacityRef.current >= 0.999
    if (atReset && lastViewRef.current) {
      const last = lastViewRef.current
      lastViewRef.current = null
      setWin((value) => ({ ...value, w: last.w, h: last.h }))
      setOpacity(last.opacity)
      opacityRef.current = last.opacity
      await cap?.pinResize(pinId, null, null, last.w, last.h)
      tipShow('已恢复上次缩放')
      return
    }
    lastViewRef.current = { w: v.w, h: v.h, opacity: opacityRef.current }
    setWin((value) => ({ ...value, w: b.w, h: b.h }))
    setOpacity(1)
    opacityRef.current = 1
    await cap?.pinResize(pinId, null, null, b.w, b.h)
    tipShow('已重置为 100%')
  }

  const moveBy = async (dx: number, dy: number) => {
    const v = winRef.current
    const pinId = idRef.current
    if (!pinId) return
    const x = Math.round(v.x + dx)
    const y = Math.round(v.y + dy)
    setWin((value) => ({ ...value, x, y }))
    await cap?.pinMove(pinId, x, y)
  }

  const toggleTop = async () => {
    const next = !topRef.current
    setTopmost(next)
    topRef.current = next
    if (idRef.current) await cap?.pinSetTop(idRef.current, next)
    tipShow(next ? '窗口已置顶' : '已取消置顶')
  }

  const toggleLock = () => {
    const next = !lockRef.current
    setLocked(next)
    lockRef.current = next
    if (next) clearSelection()
    tipShow(next ? '已锁定，右键解锁' : '已解锁')
  }

  const toggleThrough = async (next = !throughRef.current) => {
    if (next && lockRef.current) {
      tipLocked()
      return
    }
    throughRef.current = next
    setThrough(next)
    if (next) {
      clearSelection()
      throughHoverRef.current = false
      setThroughHover(false)
      if (opacityBeforeRef.current == null) opacityBeforeRef.current = opacityRef.current
      setPinOpacity(0.5, false)
      if (idRef.current) await cap?.pinSetThrough(idRef.current, true)
      tipShow('鼠标穿透已开启，光标移到贴图上可退出')
    } else {
      throughHoverRef.current = false
      setThroughHover(false)
      if (idRef.current) await cap?.pinSetThrough(idRef.current, false)
      const before = opacityBeforeRef.current
      opacityBeforeRef.current = null
      if (before != null) setPinOpacity(before, false)
      tipShow('已退出鼠标穿透')
    }
  }

  const toggleShadow = () => {
    const next = !shadowRef.current
    setShadow(next)
    shadowRef.current = next
    tipShow(next ? '窗口阴影已开启' : '窗口阴影已关闭')
  }

  const runAction = (action: string) => {
    switch (action) {
      case 'copy':
        void copyImage()
        break
      case 'save':
        void saveImage()
        break
      case 'ocr':
        void ocrCopy()
        break
      case 'rotate_right':
        void rotate('right')
        break
      case 'rotate_left':
        void rotate('left')
        break
      case 'flip_h':
        void flip(true)
        break
      case 'flip_v':
        void flip(false)
        break
      case 'gray':
        void applyFilter('grayscale(1)', '已灰度化')
        break
      case 'invert':
        void applyFilter('invert(1)', '已反色')
        break
      case 'bright_up':
        void applyFilter('brightness(1.1)', '亮度 +10%')
        break
      case 'bright_down':
        void applyFilter('brightness(0.9)', '亮度 -10%')
        break
      case 'reset_image':
        void resetImage()
        break
      case 'opacity_100':
        setPinOpacity(1)
        break
      case 'opacity_75':
        setPinOpacity(0.75)
        break
      case 'opacity_50':
        setPinOpacity(0.5)
        break
      case 'opacity_25':
        setPinOpacity(0.25)
        break
      case 'opacity_10':
        setPinOpacity(0.1)
        break
      case 'toggle_top':
        void toggleTop()
        break
      case 'toggle_lock':
        toggleLock()
        break
      case 'toggle_through':
        void toggleThrough()
        break
      case 'toggle_shadow':
        toggleShadow()
        break
      case 'undo_mark':
        undoMark()
        break
      case 'redo_mark':
        redoMark()
        break
      case 'clear_marks':
        clearMarks()
        break
      case 'copy_text':
        void copySelection()
        break
      case 'copy_all_text':
        void copyAllText()
        break
      case 'toggle_text_select':
        toggleTextSelect()
        break
      case 'select_all_text':
        selectAllText()
        break
      case 'reset_view':
        void resetView()
        break
      case 'close':
        void closePin()
        break
      default:
        break
    }
  }
  runActionRef.current = runAction

  // 后端原生右键菜单点选 → pin:action
  useEffect(() => {
    if (!cap) return
    const off = cap.onPinAction((payload) => {
      if (payload?.action) runActionRef.current(payload.action)
    })
    return () => off()
  }, [cap])

  // 窗口激活状态：PixPin 激活蓝边、非激活灰边
  useEffect(() => {
    const onFocus = () => setFocused(true)
    const onBlur = () => setFocused(false)
    window.addEventListener('focus', onFocus)
    window.addEventListener('blur', onBlur)
    setFocused(document.hasFocus())
    return () => {
      window.removeEventListener('focus', onFocus)
      window.removeEventListener('blur', onBlur)
    }
  }, [])

  // 鼠标穿透：窗口本身忽略鼠标，这里轮询全局光标；光标移到贴图上时临时恢复
  // 交互并露出「退出穿透」小条，移走后自动恢复穿透
  useEffect(() => {
    if (!through || !cap?.cursorPos) {
      throughHoverRef.current = false
      setThroughHover(false)
      return
    }
    let alive = true
    const timer = window.setInterval(() => {
      if (!alive) return
      void cap
        .cursorPos()
        .then((pos) => {
          if (!alive || !pos || !throughRef.current) return
          const v = winRef.current
          const ratio = window.devicePixelRatio || 1
          const inside =
            pos.x >= v.x * ratio - 4 &&
            pos.x <= (v.x + v.w) * ratio + 4 &&
            pos.y >= v.y * ratio - 4 &&
            pos.y <= (v.y + v.h) * ratio + 4
          if (inside === throughHoverRef.current) return
          throughHoverRef.current = inside
          setThroughHover(inside)
          if (idRef.current) void cap?.pinSetThrough(idRef.current, !inside)
        })
        .catch(() => {})
    }, 90)
    return () => {
      alive = false
      window.clearInterval(timer)
    }
  }, [through, cap])

  // 全局键盘快捷键（PixPin 同款）
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const key = event.key
      const lower = key.length === 1 ? key.toLowerCase() : key
      const mod = event.ctrlKey || event.metaKey
      if (mod && lower === 'c') {
        event.preventDefault()
        // 有划选文字时 Ctrl+C 复制所选文字（同 PixPin），否则复制整张图
        runActionRef.current(selRef.current ? 'copy_text' : 'copy')
        return
      }
      if (mod && lower === 's') {
        event.preventDefault()
        runActionRef.current('save')
        return
      }
      if (mod && lower === 'w') {
        event.preventDefault()
        runActionRef.current('close')
        return
      }
      if (mod && lower === 'a') {
        if (lockRef.current) return
        if (textSelectableRef.current && ocrRef.current.lines.length) {
          event.preventDefault()
          runActionRef.current('select_all_text')
        }
        return
      }
      if (!mod && event.shiftKey && lower === 'c') {
        event.preventDefault()
        runActionRef.current('copy_all_text')
        return
      }
      if (mod && (lower === 'z' || lower === 'y')) {
        if (lockRef.current) return
        event.preventDefault()
        if (lower === 'y' || event.shiftKey) runActionRef.current('redo_mark')
        else runActionRef.current('undo_mark')
        return
      }
      if (key === 'Escape') {
        event.preventDefault()
        if (textMenuRef.current || selRef.current) {
          selRef.current = null
          setSel(null)
          textMenuRef.current = null
          setTextMenu(null)
          return
        }
        if (throughRef.current) runActionRef.current('toggle_through')
        else if (lockRef.current) tipShow('已锁定，右键解锁')
        else runActionRef.current('close')
        return
      }
      if (lockRef.current) {
        if (!mod && lower === 'l') {
          event.preventDefault()
          runActionRef.current('toggle_lock')
        } else if (
          key.startsWith('Arrow') ||
          ['0', '1', '2', '3', '4', '5', '6', '7', '8', 't', 'u', 'y', 'e'].includes(lower)
        ) {
          tipShow('已锁定，右键解锁')
        }
        return
      }
      if (!mod && !event.shiftKey && lower === 'e') {
        event.preventDefault()
        runActionRef.current('toggle_text_select')
        return
      }
      if (key === 'ArrowLeft' || key === 'ArrowRight' || key === 'ArrowUp' || key === 'ArrowDown') {
        event.preventDefault()
        const step = event.shiftKey ? 10 : 1
        if (key === 'ArrowLeft') void moveBy(-step, 0)
        else if (key === 'ArrowRight') void moveBy(step, 0)
        else if (key === 'ArrowUp') void moveBy(0, -step)
        else void moveBy(0, step)
        return
      }
      if (mod || event.altKey) return
      const map: Record<string, string> = {
        '1': 'rotate_right',
        '2': 'rotate_left',
        '3': 'flip_h',
        '4': 'flip_v',
        '5': 'gray',
        '6': 'invert',
        '7': 'bright_up',
        '8': 'bright_down',
        '0': 'reset_image',
        t: 'toggle_top',
        l: 'toggle_lock',
        u: 'toggle_through',
        y: 'toggle_shadow',
      }
      const action = map[lower]
      if (action) {
        event.preventDefault()
        runActionRef.current(action)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  const beginResize = (event: React.PointerEvent<HTMLButtonElement>, dir: ResizeDir) => {
    if (event.button !== 0) return
    event.stopPropagation()
    event.preventDefault()
    if (lockRef.current) {
      tipLocked()
      return
    }
    const v = winRef.current
    resizeRef.current = {
      dir,
      sx: event.screenX,
      sy: event.screenY,
      w: v.w,
      h: v.h,
      x: v.x,
      y: v.y,
    }
    event.currentTarget.setPointerCapture(event.pointerId)
  }

  const moveResize = (event: React.PointerEvent<HTMLButtonElement>) => {
    const drag = resizeRef.current
    const pinId = idRef.current
    if (!drag || !pinId) return
    const dx = event.screenX - drag.sx
    const dy = event.screenY - drag.sy
    if (Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5) return
    const dir = drag.dir
    const b = baseRef.current
    let s: number
    if (dir.length === 2) {
      if (Math.abs(dx) >= Math.abs(dy)) {
        s = (drag.w + (dir.includes('e') ? dx : -dx)) / drag.w
      } else {
        s = (drag.h + (dir.includes('s') ? dy : -dy)) / drag.h
      }
    } else if (dir === 'e' || dir === 'w') {
      s = (drag.w + (dir === 'e' ? dx : -dx)) / drag.w
    } else {
      s = (drag.h + (dir === 's' ? dy : -dy)) / drag.h
    }
    const minScale = Math.max(48 / drag.w, 48 / drag.h, 0.08)
    const maxScale = b.w ? Math.max(0.2, (b.w * 8) / drag.w) : 8
    s = clamp(s, minScale, Math.max(minScale, maxScale))
    const newW = Math.max(24, drag.w * s)
    const newH = Math.max(24, drag.h * s)
    let x = drag.x
    let y = drag.y
    if (dir.includes('w')) x = drag.x + drag.w - newW
    if (dir.includes('n')) y = drag.y + drag.h - newH
    setWin((value) => ({ ...value, x, y, w: newW, h: newH }))
    void cap?.pinResize(pinId, x, y, newW, newH)
    if (b.w) tipShow(`${Math.round((newW / b.w) * 100)}%`)
  }

  const endResize = (event: React.PointerEvent<HTMLButtonElement>) => {
    if (!resizeRef.current) return
    event.stopPropagation()
    resizeRef.current = null
  }

  const active = focused && !locked && !through
  const selNormalized = sel ? normalizeSel(sel) : null
  const selRects = selNormalized ? selectionRects(ocr.lines, selNormalized.start, selNormalized.end) : []
  return (
    <div
      className={`pin-wrap${locked ? ' is-locked' : ''}${through ? ' is-through' : ''}${active ? ' is-active' : ''}${shown ? ' is-shown' : ''}${shadow ? '' : ' no-shadow'}${overText ? ' over-text' : ''}`}
      data-text-select={textSelectable ? 'on' : 'off'}
      onContextMenu={(event) => {
        event.preventDefault()
        event.stopPropagation()
        if (throughRef.current) return
        if (idRef.current)
          void cap?.pinMenu(
            idRef.current,
            topRef.current,
            lockRef.current,
            throughRef.current,
            shadowRef.current,
            textSelectableRef.current
          )
      }}
      onDoubleClick={(event) => {
        if (throughRef.current) return
        const target = event.target as HTMLElement | null
        if (target?.closest('.pin-text-menu')) return
        if (textSelectableRef.current && overTextRef.current) return
        if (lockRef.current) return tipLocked()
        if (idRef.current) void cap?.pinClose(idRef.current)
      }}
      onPointerDown={(event) => {
        if (throughRef.current) return
        const target = event.target as HTMLElement | null
        if (target?.closest('.pin-text-menu')) return
        if (event.button === 1) {
          event.preventDefault()
          if (!lockRef.current) void resetView()
          return
        }
        if (event.button !== 0) return
        if (lockRef.current) return
        setFocused(true)
        if (textSelectableRef.current && !event.altKey && ocrRef.current.lines.length) {
          const pos = hitTextPos(event.clientX, event.clientY)
          if (pos) {
            event.preventDefault()
            const anchor = { line: pos.line, offset: pos.offset }
            textDragRef.current = { anchor }
            applyTextMenu(null)
            applySel({ anchor, focus: anchor })
            event.currentTarget.setPointerCapture(event.pointerId)
            return
          }
        }
        if (selRef.current || textMenuRef.current) clearSelection()
        dragRef.current = { cx: event.clientX, cy: event.clientY }
        event.currentTarget.setPointerCapture(event.pointerId)
      }}
      onPointerMove={(event) => {
        if (throughRef.current) return
        const selecting = textDragRef.current
        if (selecting) {
          const pos = hitTextPos(event.clientX, event.clientY, true)
          if (pos) applySel({ anchor: selecting.anchor, focus: pos })
          return
        }
        if (!dragRef.current && textSelectableRef.current && !lockRef.current) {
          const over = !!hitTextPos(event.clientX, event.clientY)
          if (over !== overTextRef.current) {
            overTextRef.current = over
            setOverText(over)
          }
        }
        const start = dragRef.current
        if (!start || !idRef.current || lockRef.current) return
        const x = Math.round(event.screenX - start.cx)
        const y = Math.round(event.screenY - start.cy)
        const v = winRef.current
        if (x === v.x && y === v.y) return
        setWin((value) => ({ ...value, x, y }))
        void cap?.pinMove(idRef.current, x, y)
      }}
      onPointerUp={() => {
        if (textDragRef.current) {
          textDragRef.current = null
          const current = selRef.current
          if (current) {
            const { start, end } = normalizeSel(current)
            const text = selectionText(ocrRef.current.lines, start, end)
            if (text && text.trim() && !(start.line === end.line && start.offset === end.offset)) {
              showTextMenu(current)
            } else {
              applySel(null)
              applyTextMenu(null)
            }
          }
          return
        }
        dragRef.current = null
      }}
      onPointerCancel={() => {
        textDragRef.current = null
        dragRef.current = null
      }}
      onPointerLeave={() => {
        if (overTextRef.current) {
          overTextRef.current = false
          setOverText(false)
        }
      }}
      onWheel={(event) => {
        if (throughRef.current) return
        if (lockRef.current) return
        event.preventDefault()
        if (selRef.current || textMenuRef.current) clearSelection()
        if (event.ctrlKey) {
          setPinOpacity(opacityRef.current + (event.deltaY < 0 ? 0.05 : -0.05))
          return
        }
        const factor = event.altKey
          ? event.deltaY < 0
            ? 1.01
            : 0.99
          : event.deltaY < 0
            ? 1.1
            : 0.9
        void zoomBy(factor)
      }}
    >
      <div className="pin-card" ref={cardRef}>
        {src ? (
          <img
            ref={imgRef}
            className="pin-img"
            src={src}
            alt=""
            draggable={false}
            style={{ opacity }}
            onLoad={(event) => {
              const el = event.currentTarget
              setNat({ w: el.naturalWidth, h: el.naturalHeight })
            }}
          />
        ) : null}
        {nat.w > 0 && nat.h > 0 ? (
          <svg
            className="pin-text-layer"
            viewBox={`0 0 ${nat.w} ${nat.h}`}
            preserveAspectRatio="none"
            aria-hidden="true"
          >
            {marks.map((mark) =>
              mark.rects.map((r, index) => {
                if (mark.style === 'highlight') {
                  return (
                    <rect
                      key={`${mark.id}-${index}`}
                      x={r.x}
                      y={r.y}
                      width={r.w}
                      height={r.h}
                      fill={MARK_COLOR.highlight}
                    />
                  )
                }
                if (mark.style === 'wavy') {
                  return (
                    <path
                      key={`${mark.id}-${index}`}
                      d={wavyPath(r)}
                      fill="none"
                      stroke={MARK_COLOR.wavy}
                      strokeWidth={Math.max(1, r.h * 0.08)}
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    />
                  )
                }
                const y = mark.style === 'strike' ? r.y + r.h * 0.52 : r.y + r.h * 0.92
                return (
                  <line
                    key={`${mark.id}-${index}`}
                    x1={r.x}
                    x2={r.x + r.w}
                    y1={y}
                    y2={y}
                    stroke={MARK_COLOR[mark.style]}
                    strokeWidth={Math.max(1, r.h * 0.08)}
                    strokeLinecap="round"
                  />
                )
              })
            )}
            {selRects.map((r, index) => (
              <rect key={`sel-${index}`} x={r.x} y={r.y} width={r.w} height={r.h} fill="rgba(51,136,255,0.38)" />
            ))}
          </svg>
        ) : null}
        {textMenu ? (
          <div
            className="pin-text-menu"
            style={{ left: textMenu.left, top: textMenu.top }}
            onPointerDown={(event) => {
              event.stopPropagation()
              event.preventDefault()
            }}
            onDoubleClick={(event) => event.stopPropagation()}
            onContextMenu={(event) => {
              event.preventDefault()
              event.stopPropagation()
            }}
            onWheel={(event) => event.stopPropagation()}
          >
            <button type="button" title="复制选中文字 (Ctrl+C)" onClick={() => void copySelection()}>
              <svg viewBox="0 0 24 24" aria-hidden="true">
                <rect x="8.4" y="8.4" width="10.6" height="10.6" rx="2.4" />
                <path d="M15.4 8.4V6.6a2.2 2.2 0 0 0-2.2-2.2H6.6a2.2 2.2 0 0 0-2.2 2.2v6.6a2.2 2.2 0 0 0 2.2 2.2h1.8" />
              </svg>
              <span>复制</span>
            </button>
            <button type="button" title="荧光笔高亮" onClick={() => applyTextMark('highlight')}>
              <span className="pin-tm__icon is-highlight">A</span>
              <span>荧光笔</span>
            </button>
            <button type="button" title="波浪线" onClick={() => applyTextMark('wavy')}>
              <span className="pin-tm__icon is-wavy">A</span>
              <span>波浪线</span>
            </button>
            <button type="button" title="直线" onClick={() => applyTextMark('line')}>
              <span className="pin-tm__icon is-line">A</span>
              <span>直线</span>
            </button>
            <button type="button" title="删除线" onClick={() => applyTextMark('strike')}>
              <span className="pin-tm__icon is-strike">A</span>
              <span>删除线</span>
            </button>
          </div>
        ) : null}
      </div>
      {!through
        ? RESIZE_DIRS.map((dir) => (
            <button
              key={dir}
              type="button"
              className={`pin-rz pin-rz-${dir}`}
              tabIndex={-1}
              onPointerDown={(event) => beginResize(event, dir)}
              onPointerMove={moveResize}
              onPointerUp={endResize}
              onPointerCancel={endResize}
            />
          ))
        : null}
      {through && throughHover ? (
        <div
          className="pin-through"
          onPointerDown={(event) => {
            if ((event.target as HTMLElement).closest('button')) return
            event.stopPropagation()
            event.preventDefault()
            if (lockRef.current) return
            dragRef.current = { cx: event.clientX, cy: event.clientY }
            event.currentTarget.setPointerCapture(event.pointerId)
          }}
          onPointerMove={(event) => {
            event.stopPropagation()
            const start = dragRef.current
            if (!start || !idRef.current || lockRef.current) return
            const x = Math.round(event.screenX - start.cx)
            const y = Math.round(event.screenY - start.cy)
            const v = winRef.current
            if (x === v.x && y === v.y) return
            setWin((value) => ({ ...value, x, y }))
            void cap?.pinMove(idRef.current, x, y)
          }}
          onPointerUp={(event) => {
            event.stopPropagation()
            dragRef.current = null
          }}
          onPointerCancel={() => {
            dragRef.current = null
          }}
          onDoubleClick={(event) => event.stopPropagation()}
        >
          <span className="pin-through__dot" aria-hidden="true" />
          <span className="pin-through__label">鼠标穿透中</span>
          <button
            type="button"
            title="退出鼠标穿透 (U / Esc)"
            onClick={(event) => {
              event.stopPropagation()
              void toggleThrough(false)
            }}
          >
            退出穿透
          </button>
        </div>
      ) : null}
      {tip ? <div className="pin-tip">{tip}</div> : null}
    </div>
  )
}
