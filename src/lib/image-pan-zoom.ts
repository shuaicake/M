/** 图片缩放/平移控制器：挂在任意视口容器上（灯箱遮罩或图片标签页皆可） */
const MIN_SCALE = 0.1
const MAX_SCALE = 10
const WHEEL_STEP = 0.1
const WHEEL_GAIN = 0.00035
const ZOOM_SMOOTH = 0.14
const PAN_SMOOTH = 0.22
const BTN_FACTOR = 1.1

export interface ImagePanZoomOptions {
  /** 视口容器（overflow: hidden）；图片的父元素会被当作可平移的舞台 */
  viewport: HTMLElement
  /** 待查看的图片 */
  img: HTMLImageElement
  /** 适应窗口时四周共预留的像素，默认 64 */
  fitPadding?: number
  /** 缩放百分比变化（动画期间每帧触发，适合直接写 DOM 文本） */
  onZoom?: (percent: number) => void
  /** Ctrl/⌘ + 左键单击图片时触发 */
  onReveal?: () => void
  /** 点击空白处（未拖动）时触发；灯箱用它关闭 */
  onBlankClick?: () => void
  /** 双击图片时触发；不传则复位到适应窗口 */
  onDoubleClick?: () => void
  /** 刚挂载后多少毫秒内的空白点击不算数，默认 320 */
  blankClickDelay?: number
  /** 旋转 / 镜像状态变化时回调（用于让镜像按钮高亮当前生效状态） */
  onTransform?: (state: ImageViewTransform) => void
}

/** 视图变换状态：旋转只影响查看视角（不写文件、不改文档），镜像同理 */
export interface ImageViewTransform {
  /** 累计旋转角度（0 / 90 / 180 / 270，顺时针） */
  rotation: number
  /** 水平镜像 */
  flipH: boolean
  /** 垂直镜像 */
  flipV: boolean
}

export interface ImagePanZoomHandle {
  reset: () => void
  zoomIn: () => void
  zoomOut: () => void
  /** 在「适应窗口」与「100%」之间切换（小图本来就按 100% 显示时等同于复位） */
  toggleActual: () => void
  /** 在当前基础上再转 90°（dir: 1 右旋 / -1 左旋） */
  rotate: (dir: 1 | -1) => void
  /** 水平镜像翻转 */
  flipHorizontal: () => void
  /** 垂直镜像翻转 */
  flipVertical: () => void
  getScale: () => number
  getTransform: () => ImageViewTransform
  destroy: () => void
}

export function createImagePanZoom(options: ImagePanZoomOptions): ImagePanZoomHandle {
  const { viewport, img } = options
  const stage = img.parentElement as HTMLElement
  const fitPadding = options.fitPadding ?? 64
  const blankClickDelay = options.blankClickDelay ?? 320
  const mountedAt = performance.now()

  let scale = 1
  let scaleTarget = 1
  let fitScale = 1
  let tx = 0
  let ty = 0
  let txTarget = 0
  let tyTarget = 0
  let panRaf = 0
  let zoomRaf = 0
  let started = false
  let pointer = { x: 0, y: 0 }
  let baseW = 800
  let baseH = 600
  /** 累计旋转角度（0/90/180/270）与镜像；只影响查看视角，不改原图 */
  let rotation = 0
  let flipH = false
  let flipV = false

  /** 旋转后的有效尺寸：90°/270° 时宽高互换，所有适配/边界/缩放都按它算 */
  const effectiveSize = () => {
    const quarter = ((rotation % 360) + 360) % 360
    return quarter === 90 || quarter === 270
      ? { w: baseH, h: baseW }
      : { w: baseW, h: baseH }
  }

  stage.style.visibility = 'hidden'

  const clampScale = (s: number) => Math.min(MAX_SCALE, Math.max(MIN_SCALE, s))
  const viewportSize = () => ({ w: viewport.clientWidth, h: viewport.clientHeight })
  const localPoint = (clientX: number, clientY: number) => {
    const rect = viewport.getBoundingClientRect()
    return { x: clientX - rect.left, y: clientY - rect.top }
  }
  const wheelDelta = (event: WheelEvent, axis: 'x' | 'y') => {
    const raw = axis === 'y' ? event.deltaY : event.deltaX
    const size = axis === 'y' ? viewport.clientHeight : viewport.clientWidth
    if (event.deltaMode === 1) return raw * 18
    if (event.deltaMode === 2) return raw * size
    return raw
  }

  const syncLabel = () => {
    const pct = Math.min(1000, Math.max(10, Math.round(scale * 100)))
    options.onZoom?.(pct)
  }
  const applySize = () => {
    img.style.width = `${Math.max(1, Math.round(baseW * scale))}px`
    img.style.height = `${Math.max(1, Math.round(baseH * scale))}px`
    syncLabel()
  }
  /**
   * 平移/尺寸：stage 的视觉块始终是「当前旋转后的外接矩形」——左上角在 (tx,ty)、
   * 宽高 = eff*scale；img 在 stage 内绝对定位、transform-origin 居中，
   * 这样旋转 90° 后图片天然以中心为轴，不会绕原点（左上角）跑偏。
   * 镜像同理：img 居中 + scale(-1,1) 只翻自身，不位移。
   */
  const applyTransform = () => {
    applyStageLayout()
    const deg = ((rotation % 360) + 360) % 360
    const sx = flipH ? -1 : 1
    const sy = flipV ? -1 : 1
    img.style.transform =
      deg === 0 && sx === 1 && sy === 1
        ? ''
        : `rotate(${deg}deg) scale(${sx}, ${sy})`
  }

  /**
   * 平移边界：tx/ty 就是「旋转后外接矩形」的左上角，宽高 = eff*scale；
   * 比视口小就居中（可自由挪到任何位置），比视口大就限制在视口内。
   */
  const clampPanValues = (x: number, y: number) => {
    const { w: vw, h: vh } = viewportSize()
    const eff = effectiveSize()
    const w = eff.w * scale
    const h = eff.h * scale
    const nx = w <= vw ? Math.min(Math.max(x, 0), vw - w) : Math.min(Math.max(x, vw - w), 0)
    const ny = h <= vh ? Math.min(Math.max(y, 0), vh - h) : Math.min(Math.max(y, vh - h), 0)
    return { x: nx, y: ny }
  }

  /**
   * 让 stage 保持「原始尺寸 × scale」的方块，img 用 flex 居中其间。
   * 这样 img 旋转后的视觉中心仍然落在 stage 中心，旋转/镜像都绕中心发生；
   * 平移的边界（clampPan）仍按旋转后的有效尺寸计算，与 stage 的视觉外接矩形一致。
   */
  const applyStageLayout = () => {
    const eff = effectiveSize()
    stage.style.width = `${Math.max(1, Math.round(eff.w * scale))}px`
    stage.style.height = `${Math.max(1, Math.round(eff.h * scale))}px`
    stage.style.display = 'flex'
    stage.style.alignItems = 'center'
    stage.style.justifyContent = 'center'
    stage.style.transform = `translate3d(${Math.round(tx)}px, ${Math.round(ty)}px, 0)`
  }

  const clampPan = () => {
    const p = clampPanValues(tx, ty)
    tx = p.x
    ty = p.y
  }

  const stopZoomAnim = () => {
    if (!zoomRaf) return
    cancelAnimationFrame(zoomRaf)
    zoomRaf = 0
  }

  const stopPanAnim = () => {
    if (!panRaf) return
    cancelAnimationFrame(panRaf)
    panRaf = 0
  }

  /** 滚轮平移按缓动追目标值，避免每格一次性跳 120px */
  const runPanAnim = () => {
    if (panRaf) return
    const tick = () => {
      const dx = txTarget - tx
      const dy = tyTarget - ty
      if (Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5) {
        tx = txTarget
        ty = tyTarget
        applyTransform()
        panRaf = 0
        return
      }
      tx += dx * PAN_SMOOTH
      ty += dy * PAN_SMOOTH
      applyTransform()
      panRaf = requestAnimationFrame(tick)
    }
    panRaf = requestAnimationFrame(tick)
  }

  const panBy = (dx: number, dy: number) => {
    stopZoomAnim()
    scaleTarget = scale
    const p = clampPanValues(txTarget - dx, tyTarget - dy)
    txTarget = p.x
    tyTarget = p.y
    runPanAnim()
  }

  /** 以视口内某点为锚缩放：t' = p - (p - t) * k */
  const zoomTo = (nextScale: number, px: number, py: number) => {
    const next = clampScale(nextScale)
    if (Math.abs(next - scale) < 1e-6) return
    stopPanAnim()
    const k = next / scale
    tx = px - (px - tx) * k
    ty = py - (py - ty) * k
    scale = next
    clampPan()
    txTarget = tx
    tyTarget = ty
    // 缩放后如果正好回到「适配」比例，标记也回到适配态，双击复位 / 窗口 resize 才不会误判
    if (Math.abs(next - fitScale) < 0.01) fitScale = next
    applySize()
    applyTransform()
  }

  const runZoomAnim = () => {
    if (zoomRaf) return
    const tick = () => {
      const diff = scaleTarget - scale
      if (Math.abs(diff) < 0.002) {
        if (Math.abs(scaleTarget - scale) > 1e-4) zoomTo(scaleTarget, pointer.x, pointer.y)
        zoomRaf = 0
        return
      }
      zoomTo(scale + diff * ZOOM_SMOOTH, pointer.x, pointer.y)
      zoomRaf = requestAnimationFrame(tick)
    }
    zoomRaf = requestAnimationFrame(tick)
  }

  const wheelZoomFactor = (dy: number) => {
    const cap = Math.log(1 + WHEEL_STEP)
    if (Math.abs(dy) >= 48) return Math.exp(dy > 0 ? -cap : cap)
    const logF = Math.max(-cap, Math.min(cap, -dy * WHEEL_GAIN))
    return Math.exp(logF)
  }

  const bumpZoomTarget = (factor: number, px: number, py: number) => {
    stopPanAnim()
    txTarget = tx
    tyTarget = ty
    pointer = { x: px, y: py }
    scaleTarget = clampScale(scaleTarget * factor)
    runZoomAnim()
  }

  /** 初始按窗口适配（不放大超过 100%），并居中 */
  const layoutFit = () => {
    stopZoomAnim()
    stopPanAnim()
    const { w: vw, h: vh } = viewportSize()
    baseW = Math.max(1, img.naturalWidth || 800)
    baseH = Math.max(1, img.naturalHeight || 600)
    const eff = effectiveSize()
    const fit = Math.min(1, Math.max(160, vw - fitPadding) / eff.w, Math.max(160, vh - fitPadding) / eff.h)
    fitScale = fit
    scale = fit
    scaleTarget = fit
    tx = (vw - eff.w * fit) / 2
    ty = (vh - eff.h * fit) / 2
    txTarget = tx
    tyTarget = ty
    stage.style.visibility = 'visible'
    applySize()
    applyTransform()
  }

  const resetView = () => {
    if (!started) return
    // 复位 = 复位视角：旋转 / 镜像也一起还原（否则「适应窗口」后图还歪着，按钮却还亮着）
    rotation = 0
    flipH = false
    flipV = false
    layoutFit()
    emitTransform()
  }

  const zoomAround = (target: number) => {
    if (!started) return
    stopPanAnim()
    txTarget = tx
    tyTarget = ty
    const { w: vw, h: vh } = viewportSize()
    pointer = { x: vw / 2, y: vh / 2 }
    scaleTarget = clampScale(target)
    runZoomAnim()
  }

  const zoomIn = () => {
    if (!started) return
    const { w: vw, h: vh } = viewportSize()
    bumpZoomTarget(BTN_FACTOR, vw / 2, vh / 2)
  }

  const zoomOut = () => {
    if (!started) return
    const { w: vw, h: vh } = viewportSize()
    bumpZoomTarget(1 / BTN_FACTOR, vw / 2, vh / 2)
  }

  const toggleActual = () => {
    if (!started) return
    // 适配后本来就是 100%（小图），没有可切换的状态
    if (Math.abs(fitScale - 1) <= 0.01) {
      layoutFit()
      return
    }
    if (Math.abs(scale - 1) < 0.02) layoutFit()
    else zoomAround(1)
  }

  const begin = () => {
    if (started) return
    started = true
    layoutFit()
    requestAnimationFrame(() => {
      if (viewport.isConnected) layoutFit()
    })
  }

  const onWheel = (event: WheelEvent) => {
    if (!started) return
    event.preventDefault()
    const dy = wheelDelta(event, 'y')
    // Shift / Alt：左右平移
    if (event.shiftKey || event.altKey) {
      panBy(wheelDelta(event, 'x') || dy, 0)
      return
    }
    // Ctrl / Cmd：上下平移（保留灯箱原有约定）
    if (event.ctrlKey || event.metaKey) {
      panBy(0, dy)
      return
    }
    // 纯横向滚轮（触控板横扫）：左右平移
    const horizontal = wheelDelta(event, 'x')
    if (dy === 0 && horizontal !== 0) {
      panBy(horizontal, 0)
      return
    }
    const pt = localPoint(event.clientX, event.clientY)
    bumpZoomTarget(wheelZoomFactor(dy), pt.x, pt.y)
  }

  let drag: { x: number; y: number; tx: number; ty: number; target: EventTarget | null } | null = null
  let moved = false

  const onMouseDown = (event: MouseEvent) => {
    if (!started || event.button !== 0) return
    if (event.ctrlKey || event.metaKey) {
      event.preventDefault()
      options.onReveal?.()
      return
    }
    stopPanAnim()
    txTarget = tx
    tyTarget = ty
    drag = { x: event.clientX, y: event.clientY, tx, ty, target: event.target }
    moved = false
    viewport.classList.add('is-dragging')
    event.preventDefault()
  }

  const onMouseMove = (event: MouseEvent) => {
    if (!drag) return
    const dx = event.clientX - drag.x
    const dy = event.clientY - drag.y
    if (!moved && Math.abs(dx) + Math.abs(dy) > 3) moved = true
    tx = drag.tx + dx
    ty = drag.ty + dy
    clampPan()
    txTarget = tx
    tyTarget = ty
    applyTransform()
  }

  const onMouseUp = () => {
    if (!drag) return
    const { target } = drag
    // 刚打开的一瞬间里不认「点空白关闭」，避免双击图片时第二下落空把灯箱关掉
    const clickedBlank =
      !moved && target === viewport && performance.now() - mountedAt > blankClickDelay
    drag = null
    viewport.classList.remove('is-dragging')
    if (clickedBlank) options.onBlankClick?.()
  }

  const onDblClick = (event: MouseEvent) => {
    if (!started) return
    event.preventDefault()
    if (options.onDoubleClick) options.onDoubleClick()
    else layoutFit()
  }

  const onResize = () => {
    if (!started) return
    const wasAtFit = Math.abs(scale - fitScale) < 1e-6
    const kept = scale
    layoutFit()
    // 处于适配状态时随视口重新适配；已手动缩放则保留当前绝对比例
    if (!wasAtFit && Math.abs(kept - scale) > 1e-6) {
      const { w: vw, h: vh } = viewportSize()
      zoomTo(kept, vw / 2, vh / 2)
      scaleTarget = scale
    }
  }

  const emitTransform = () => {
    options.onTransform?.({ rotation, flipH, flipV })
  }

  /** 旋转后不重置缩放：保持当前比例，只按旋转后的有效尺寸重新居中 */
  const recenterKeepScale = () => {
    if (!started) return
    stopZoomAnim()
    stopPanAnim()
    const { w: vw, h: vh } = viewportSize()
    const eff = effectiveSize()
    tx = (vw - eff.w * scale) / 2
    ty = (vh - eff.h * scale) / 2
    // 旋转后可能从「宽图」变「高图」，比例没变但适配比例已过期：要一并重算，
    // 否则双击复位 / 窗口 resize 会按旧 fitScale 误判「已在 100%」
    fitScale = Math.min(1, Math.max(160, vw - fitPadding) / eff.w, Math.max(160, vh - fitPadding) / eff.h)
    txTarget = tx
    tyTarget = ty
    scaleTarget = scale
    applySize()
    applyTransform()
  }

  const rotate = (dir: 1 | -1) => {
    rotation = (((rotation + dir * 90) % 360) + 360) % 360
    // 旋转后有效尺寸可能宽高互换，任何比例都要按新尺寸重算边界，
    // 否则 tx/ty 会落在 clampPan 的合法区间之外（后续一拖就瞬移）
    clampPan()
    recenterKeepScale()
    emitTransform()
  }

  const flipHorizontal = () => {
    flipH = !flipH
    applyTransform()
    emitTransform()
  }

  const flipVertical = () => {
    flipV = !flipV
    applyTransform()
    emitTransform()
  }

  const onImgReady = () => {
    window.clearTimeout(readyTimer)
    readyTimer = 0
    begin()
  }

  let readyTimer = 0
  if (img.complete) {
    begin()
  } else {
    img.addEventListener('load', onImgReady, { once: true })
    img.addEventListener('error', onImgReady, { once: true })
    // 极端情况下 load 不触发（解码挂起），1.5s 后按回退尺寸展示
    readyTimer = window.setTimeout(begin, 1500)
  }

  const resizeObserver = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(onResize)

  viewport.addEventListener('wheel', onWheel, { passive: false })
  viewport.addEventListener('mousedown', onMouseDown)
  viewport.addEventListener('dblclick', onDblClick)
  window.addEventListener('mousemove', onMouseMove)
  window.addEventListener('mouseup', onMouseUp)
  resizeObserver?.observe(viewport)

  const destroy = () => {
    stopZoomAnim()
    stopPanAnim()
    window.clearTimeout(readyTimer)
    img.removeEventListener('load', onImgReady)
    img.removeEventListener('error', onImgReady)
    resizeObserver?.disconnect()
    viewport.removeEventListener('wheel', onWheel)
    viewport.removeEventListener('mousedown', onMouseDown)
    viewport.removeEventListener('dblclick', onDblClick)
    window.removeEventListener('mousemove', onMouseMove)
    window.removeEventListener('mouseup', onMouseUp)
    viewport.classList.remove('is-dragging')
  }

  return {
    reset: resetView,
    zoomIn,
    zoomOut,
    toggleActual,
    rotate,
    flipHorizontal,
    flipVertical,
    getScale: () => scale,
    getTransform: () => ({ rotation, flipH, flipV }),
    destroy,
  }
}
