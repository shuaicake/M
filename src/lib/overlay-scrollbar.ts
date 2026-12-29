interface OverlayEntry {
  thumb: HTMLDivElement
  cleanup: () => void
}

const entries = new Map<HTMLElement, OverlayEntry>()
let installed = false

const THUMB_INSET = 8 // 距右边缘的偏移：thumb 宽 6px，整体正好贴在容器内侧

/**
 * 悬浮滚动条（WorkBuddy 同款行为）：
 * - 平时完全隐藏，不占正文宽度（原生纵向条宽度压成 0，见 app.css .m-overlay-scroll）；
 * - 鼠标在编辑区里时一直显示；鼠标移开编辑区/滚动条后淡出；
 * - 用键盘/滚轮滚动而鼠标不在编辑区时，短暂露出约 0.9s 再淡出；
 * - 可以直接拖动 thumb 滚动。
 */
function attachScroller(el: HTMLElement) {
  if (entries.has(el)) return
  // 代码块、表格里的横向滚动条保持原生
  if (el.closest('.milkdown-code-block, .milkdown-table-block')) return
  el.classList.add('m-overlay-scroll')

  const thumb = document.createElement('div')
  thumb.className = 'm-scroll-thumb'
  document.body.appendChild(thumb)

  let hideTimer = 0
  let hovered = false // 鼠标在编辑区或 thumb 上
  let dragging = false
  let dragStartY = 0
  let dragStartTop = 0

  const update = () => {
    if (!el.isConnected) {
      cleanup()
      return
    }
    // React 切模式时会整串改写 className，把手动加上的悬浮滚动条类冲掉，这里补回
    if (!el.classList.contains('m-overlay-scroll')) el.classList.add('m-overlay-scroll')
    const rect = el.getBoundingClientRect()
    const max = el.scrollHeight - el.clientHeight
    const track = rect.height - THUMB_INSET
    const hiddenPane = el.offsetParent === null || window.getComputedStyle(el).visibility === 'hidden'
    if (max <= 1 || hiddenPane || rect.height < 80 || rect.width <= 0 || track <= 0) {
      thumb.style.display = 'none'
      return
    }
    const height = Math.max(28, Math.round((track * el.clientHeight) / el.scrollHeight))
    const top = rect.top + THUMB_INSET / 2 + (track - height) * (el.scrollTop / max)
    thumb.style.display = 'block'
    thumb.style.height = `${height}px`
    thumb.style.top = `${Math.round(top)}px`
    thumb.style.left = `${Math.round(rect.right - THUMB_INSET)}px`
  }

  const show = () => {
    window.clearTimeout(hideTimer)
    update()
    if (thumb.style.display !== 'none') thumb.classList.add('is-visible')
  }

  const scheduleHide = (delay: number) => {
    window.clearTimeout(hideTimer)
    hideTimer = window.setTimeout(() => {
      if (!dragging && !hovered) thumb.classList.remove('is-visible')
    }, delay)
  }

  const onEnter = () => {
    hovered = true
    show()
  }
  const onLeave = () => {
    hovered = false
    if (!dragging) scheduleHide(60)
  }
  const onScroll = () => {
    show()
    if (!hovered && !dragging) scheduleHide(900)
  }

  // thumb 本身能挡住编辑区右侧一小条，进出它也算在编辑区里
  const onThumbEnter = () => {
    hovered = true
    show()
  }
  const onThumbLeave = () => {
    hovered = false
    if (!dragging) scheduleHide(120)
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
    const track = el.clientHeight - THUMB_INSET
    const height = thumb.getBoundingClientRect().height
    const span = Math.max(1, track - height)
    el.scrollTop = dragStartTop + ((event.clientY - dragStartY) / span) * max
  }
  const onUp = () => {
    if (!dragging) return
    dragging = false
    if (!hovered) scheduleHide(500)
  }

  el.addEventListener('scroll', onScroll, { passive: true })
  el.addEventListener('pointerenter', onEnter)
  el.addEventListener('pointerleave', onLeave)
  thumb.addEventListener('pointerenter', onThumbEnter)
  thumb.addEventListener('pointerleave', onThumbLeave)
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
    thumb.removeEventListener('pointerenter', onThumbEnter)
    thumb.removeEventListener('pointerleave', onThumbLeave)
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

/** 编辑器使用悬浮滚动条：不占宽度，出现/消失不会让正文左右抖动，鼠标移入才显示 */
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
