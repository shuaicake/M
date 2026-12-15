interface OverlayEntry {
  thumb: HTMLDivElement
  cleanup: () => void
}

const entries = new Map<HTMLElement, OverlayEntry>()
let installed = false

function attachScroller(el: HTMLElement) {
  if (entries.has(el)) return
  if (el.closest('.milkdown-code-block')) return
  el.classList.add('weft-overlay-scroll')

  const thumb = document.createElement('div')
  thumb.className = 'weft-scroll-thumb'
  document.body.appendChild(thumb)

  let hideTimer = 0
  let dragging = false
  let dragStartY = 0
  let dragStartTop = 0

  const update = () => {
    if (!el.isConnected) {
      cleanup()
      return
    }
    // React 切模式时会整串改写 className，把手动加上的悬浮滚动条类冲掉，这里补回
    if (!el.classList.contains('weft-overlay-scroll')) el.classList.add('weft-overlay-scroll')
    const rect = el.getBoundingClientRect()
    const max = el.scrollHeight - el.clientHeight
    const trackHeight = el.clientHeight - 8
    if (max <= 1 || rect.height < 80 || rect.width <= 0 || trackHeight <= 0) {
      thumb.style.display = 'none'
      return
    }
    const height = Math.max(26, Math.round((trackHeight * el.clientHeight) / el.scrollHeight))
    const top = rect.top + 4 + (trackHeight - height) * (el.scrollTop / max)
    thumb.style.display = 'block'
    thumb.style.height = `${height}px`
    thumb.style.top = `${Math.round(top)}px`
    thumb.style.left = `${Math.round(rect.right - 8)}px`
  }

  const show = () => {
    if (thumb.style.display === 'none') update()
    thumb.classList.add('is-visible')
    window.clearTimeout(hideTimer)
    hideTimer = window.setTimeout(() => {
      if (!dragging) thumb.classList.remove('is-visible')
    }, 1000)
    update()
  }

  const onScroll = () => {
    show()
  }
  const onEnter = () => show()
  const onLeave = () => {
    if (dragging) return
    hideTimer = window.setTimeout(() => thumb.classList.remove('is-visible'), 500)
  }
  const onDown = (event: PointerEvent) => {
    dragging = true
    dragStartY = event.clientY
    dragStartTop = el.scrollTop
    thumb.setPointerCapture(event.pointerId)
    event.preventDefault()
    show()
  }
  const onMove = (event: PointerEvent) => {
    if (!dragging) return
    const max = el.scrollHeight - el.clientHeight
    const trackHeight = el.clientHeight - 8
    const height = thumb.getBoundingClientRect().height
    const span = Math.max(1, trackHeight - height)
    el.scrollTop = dragStartTop + ((event.clientY - dragStartY) / span) * max
  }
  const onUp = () => {
    dragging = false
    hideTimer = window.setTimeout(() => thumb.classList.remove('is-visible'), 700)
  }

  el.addEventListener('scroll', onScroll, { passive: true })
  el.addEventListener('pointerenter', onEnter)
  el.addEventListener('pointerleave', onLeave)
  thumb.addEventListener('pointerdown', onDown)
  thumb.addEventListener('pointermove', onMove)
  thumb.addEventListener('pointerup', onUp)
  thumb.addEventListener('pointercancel', onUp)

  const resizeObserver = new ResizeObserver(() => update())
  resizeObserver.observe(el)
  const mutationObserver = new MutationObserver(() => update())
  mutationObserver.observe(el, { attributes: true, subtree: true, attributeFilter: ['style', 'class'] })
  window.addEventListener('resize', update)

  const cleanup = () => {
    window.clearTimeout(hideTimer)
    el.removeEventListener('scroll', onScroll)
    el.removeEventListener('pointerenter', onEnter)
    el.removeEventListener('pointerleave', onLeave)
    thumb.removeEventListener('pointerdown', onDown)
    thumb.removeEventListener('pointermove', onMove)
    thumb.removeEventListener('pointerup', onUp)
    thumb.removeEventListener('pointercancel', onUp)
    resizeObserver.disconnect()
    mutationObserver.disconnect()
    window.removeEventListener('resize', update)
    thumb.remove()
    entries.delete(el)
  }

  entries.set(el, { thumb, cleanup })
  update()
}

function scan() {
  document
    .querySelectorAll<HTMLElement>('.editor-scroll, .cm-scroller')
    .forEach((el) => attachScroller(el))
}

/** 编辑器使用悬浮滚动条：不占宽度，出现/消失时不会让正文左右抖动 */
export function installOverlayScrollbars() {
  if (installed) return () => {}
  installed = true
  scan()
  let raf = 0
  const observer = new MutationObserver(() => {
    window.cancelAnimationFrame(raf)
    raf = window.requestAnimationFrame(scan)
  })
  observer.observe(document.body, { childList: true, subtree: true })
  return () => {
    window.cancelAnimationFrame(raf)
    observer.disconnect()
    for (const entry of [...entries.values()]) entry.cleanup()
    installed = false
  }
}
