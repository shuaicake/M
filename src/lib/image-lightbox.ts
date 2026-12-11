/** 图片大图预览：滚轮缩放（锚点跟随指针）、拖拽平移、双击 / Ctrl+0 复位、Esc 关闭 */
const MIN_SCALE = 0.1
const MAX_SCALE = 10
const WHEEL_STEP = 0.1
const WHEEL_GAIN = 0.00035
const ZOOM_SMOOTH = 0.14
const PAN_SMOOTH = 0.22
const BTN_FACTOR = 1.1

export interface ImageLightboxOptions {
  /** 大图底部展示的图片路径 / 说明文字 */
  path?: string
  /** 该路径能否在资源管理器中定位 */
  revealable?: boolean
  /** Ctrl+单击大图或路径条时执行（定位到资源管理器） */
  onReveal?: () => void
}

/** 同一时间只保留一个图片灯箱；重开前先释放旧实例的监听 */
let activeDispose: (() => void) | null = null

export function openImageLightbox(src: string, options?: ImageLightboxOptions) {
  if (!src) return
  activeDispose?.()
  document.getElementById('weft-image-lightbox')?.remove()

  const overlay = document.createElement('div')
  overlay.id = 'weft-image-lightbox'
  overlay.className = 'weft-lightbox'
  overlay.innerHTML = `
    <div class="weft-lightbox__viewport">
      <div class="weft-lightbox__stage"><img alt="" draggable="false" /></div>
    </div>
    <div class="weft-lightbox__dock">
      <div class="weft-lightbox__path" hidden></div>
      <div class="weft-lightbox__bar">
        <div class="weft-lightbox__zoom-group" role="group" aria-label="缩放">
          <button type="button" data-act="out" title="缩小" aria-label="缩小">−</button>
          <span class="weft-lightbox__zoom">100%</span>
          <button type="button" data-act="in" title="放大" aria-label="放大">+</button>
        </div>
        <button type="button" data-act="reset" class="weft-lightbox__chip">适应窗口</button>
        <p class="weft-lightbox__hint">
          <span data-hint="zoom"><kbd>滚轮</kbd>缩放</span>
          <span data-hint="ctrl"><kbd>Ctrl</kbd>+滚轮上下</span>
          <span data-hint="shift"><kbd>Shift</kbd>+滚轮左右</span>
          <span data-hint="drag">拖拽平移</span>
          <span class="weft-lightbox__hint-esc" data-hint="esc"><kbd>Esc</kbd>关闭</span>
        </p>
        <button type="button" data-act="close" class="weft-lightbox__close" title="关闭" aria-label="关闭">×</button>
      </div>
    </div>`

  const viewport = overlay.querySelector<HTMLDivElement>('.weft-lightbox__viewport')!
  const stage = overlay.querySelector<HTMLDivElement>('.weft-lightbox__stage')!
  const img = stage.querySelector('img')!
  const label = overlay.querySelector<HTMLSpanElement>('.weft-lightbox__zoom')!
  const pathRow = overlay.querySelector<HTMLDivElement>('.weft-lightbox__path')!
  const openedAt = performance.now()

  if (options?.path) {
    pathRow.textContent = options.path
    pathRow.title = options.revealable
      ? `${options.path}\nCtrl+单击在资源管理器中显示`
      : options.path
    pathRow.classList.toggle('is-local', !!options.revealable)
    pathRow.hidden = false
  }

  let scale = 1
  let scaleTarget = 1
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
  let failTimer = 0
  stage.style.visibility = 'hidden'
  img.src = src
  document.body.appendChild(overlay)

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
    label.textContent = `${pct}%`
  }
  const applySize = () => {
    img.style.width = `${Math.max(1, Math.round(baseW * scale))}px`
    img.style.height = `${Math.max(1, Math.round(baseH * scale))}px`
    syncLabel()
  }
  const applyTransform = () => {
    stage.style.transform = `translate3d(${tx}px, ${ty}px, 0)`
  }

  const clampPanValues = (x: number, y: number) => {
    const { w: vw, h: vh } = viewportSize()
    const w = baseW * scale
    const h = baseH * scale
    const nx = w <= vw ? Math.min(Math.max(x, 0), vw - w) : Math.min(Math.max(x, vw - w), 0)
    const ny = h <= vh ? Math.min(Math.max(y, 0), vh - h) : Math.min(Math.max(y, vh - h), 0)
    return { x: nx, y: ny }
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
    const fit = Math.min(1, Math.max(160, vw - 64) / baseW, Math.max(160, vh - 64) / baseH)
    scale = fit
    scaleTarget = fit
    tx = (vw - baseW * fit) / 2
    ty = (vh - baseH * fit) / 2
    txTarget = tx
    tyTarget = ty
    stage.style.visibility = 'visible'
    applySize()
    applyTransform()
  }

  const resetView = () => layoutFit()

  const begin = () => {
    if (started) return
    started = true
    layoutFit()
    requestAnimationFrame(() => {
      if (overlay.isConnected) layoutFit()
    })
  }

  const onWheel = (event: WheelEvent) => {
    event.preventDefault()
    const dy = wheelDelta(event, 'y')
    // Shift / Alt：左右平移
    if (event.shiftKey || event.altKey) {
      panBy(wheelDelta(event, 'x') || dy, 0)
      return
    }
    // Ctrl / Cmd：上下平移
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
    if (event.button !== 0) return
    if ((event.target as HTMLElement).closest('.weft-lightbox__dock')) return
    if (event.ctrlKey || event.metaKey) {
      event.preventDefault()
      options?.onReveal?.()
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
      !moved && target === viewport && performance.now() - openedAt > 320
    drag = null
    viewport.classList.remove('is-dragging')
    if (clickedBlank) dispose()
  }

  const onKey = (event: KeyboardEvent) => {
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      dispose()
      return
    }
    if ((event.ctrlKey || event.metaKey) && event.key === '0') {
      event.preventDefault()
      resetView()
    }
  }

  const onResize = () => {
    if (!started) return
    const kept = scale
    layoutFit()
    if (kept !== scale) {
      const { w: vw, h: vh } = viewportSize()
      zoomTo(kept, vw / 2, vh / 2)
      scaleTarget = scale
    }
  }

  const dispose = () => {
    stopZoomAnim()
    stopPanAnim()
    window.clearTimeout(failTimer)
    viewport.removeEventListener('wheel', onWheel)
    viewport.removeEventListener('mousedown', onMouseDown)
    window.removeEventListener('mousemove', onMouseMove)
    window.removeEventListener('mouseup', onMouseUp)
    window.removeEventListener('keydown', onKey, true)
    window.removeEventListener('resize', onResize)
    overlay.remove()
    if (activeDispose === dispose) activeDispose = null
  }

  activeDispose = dispose

  viewport.addEventListener('wheel', onWheel, { passive: false })
  viewport.addEventListener('mousedown', onMouseDown)
  window.addEventListener('mousemove', onMouseMove)
  window.addEventListener('mouseup', onMouseUp)
  window.addEventListener('keydown', onKey, true)
  window.addEventListener('resize', onResize)

  overlay.addEventListener('click', (event) => {
    const act = (event.target as HTMLElement).closest<HTMLElement>('[data-act]')?.dataset.act
    if (!act) return
    const cx = viewport.clientWidth / 2
    const cy = viewport.clientHeight / 2
    if (act === 'in') bumpZoomTarget(BTN_FACTOR, cx, cy)
    if (act === 'out') bumpZoomTarget(1 / BTN_FACTOR, cx, cy)
    if (act === 'reset') resetView()
    if (act === 'close') dispose()
  })

  pathRow.addEventListener('click', (event) => {
    if (!options?.revealable || !(event.ctrlKey || event.metaKey)) return
    event.preventDefault()
    event.stopPropagation()
    options.onReveal?.()
  })

  stage.addEventListener('dblclick', () => resetView())

  if (img.complete) {
    begin()
  } else {
    img.addEventListener('load', begin, { once: true })
    img.addEventListener('error', begin, { once: true })
    // 极端情况下 load 不触发（解码挂起），1.5s 后按回退尺寸展示
    failTimer = window.setTimeout(begin, 1500)
  }
}
