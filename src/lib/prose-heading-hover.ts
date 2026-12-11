import type { EditorView } from '@milkdown/kit/prose/view'

/**
 * 折叠箭头跟随“整行”悬停：包括标题文字、左侧空白和六点手柄区域。
 * 用内联 opacity 控制，避免 Milkdown 重建标题 DOM 时丢失 class。
 */
export function installHeadingRowHover(view: EditorView) {
  let last: { x: number; y: number } | null = null
  let lastMoveAt = 0
  let activeBtn: HTMLElement | null = null
  let timer = 0

  const clearActive = () => {
    if (activeBtn) activeBtn.style.removeProperty('opacity')
    activeBtn = null
  }

  const update = () => {
    if (!last) return
    let match: HTMLElement | null = null
    const headings = view.dom.querySelectorAll<HTMLElement>('h1, h2, h3, h4, h5, h6')
    for (const heading of headings) {
      const rect = heading.getBoundingClientRect()
      if (
        last.y >= rect.top - 4 &&
        last.y <= rect.bottom + 4 &&
        last.x >= rect.left - 72 &&
        last.x <= rect.right
      ) {
        match = heading
        break
      }
    }
    const btn = match?.querySelector<HTMLElement>('.weft-fold-toggle') ?? null
    if (btn !== activeBtn) {
      clearActive()
      activeBtn = btn
    }
    if (btn) btn.style.opacity = '1'
  }

  const tick = () => {
    update()
    // 指针停住后再补几帧（Milkdown 可能刚重建过标题节点），随后停止轮询
    if (performance.now() - lastMoveAt > 260 && timer) {
      window.clearInterval(timer)
      timer = 0
    }
  }

  const onMove = (event: MouseEvent) => {
    last = { x: event.clientX, y: event.clientY }
    lastMoveAt = performance.now()
    update()
    if (!timer) timer = window.setInterval(tick, 80)
  }

  const clear = () => {
    last = null
    if (timer) window.clearInterval(timer)
    timer = 0
    clearActive()
  }

  document.addEventListener('mousemove', onMove, true)
  document.addEventListener('pointermove', onMove, true)
  document.addEventListener('pointerleave', clear)
  window.addEventListener('blur', clear)

  return () => {
    if (timer) window.clearInterval(timer)
    document.removeEventListener('mousemove', onMove, true)
    document.removeEventListener('pointermove', onMove, true)
    document.removeEventListener('pointerleave', clear)
    window.removeEventListener('blur', clear)
    clearActive()
  }
}
