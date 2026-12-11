import type { EditorView } from '@milkdown/kit/prose/view'
import { TextSelection } from '@milkdown/kit/prose/state'
import type { Selection } from '@milkdown/kit/prose/state'

/**
 * 空白点击规则（对齐飞书）：
 * - 点击首段上方/页面顶部空白：不改变选区
 * - 点击某行右侧空白：光标落到该行末尾
 * - 块与块之间的空白：光标落到最近的文本块末尾
 * 点中文字、媒体、表格、代码块等交给编辑器默认处理。
 *
 * 只在「原地点击」（按下到抬起没有位移）时才接管：按下阶段一律放行，
 * 否则从行右侧空白 / 块间空白起手的拖选会被 preventDefault 吞掉。
 */
export function installWeftBlankClick(view: EditorView) {
  let pending: {
    x: number
    y: number
    kind: 'above' | 'end'
    el: HTMLElement | null
    selection: Selection
  } | null = null

  const onMouseDown = (event: MouseEvent) => {
    pending = null
    if (event.button !== 0) return
    const target = event.target as HTMLElement | null
    if (
      target?.closest(
        'button, a, input, textarea, .cm-editor, .tools, img, .weft-mermaid, .milkdown-code-block, .table-wrapper, .table-grip',
      )
    ) {
      return
    }
    const x = event.clientX
    const y = event.clientY
    const blocks = Array.from(view.dom.children).filter(
      (el): el is HTMLElement => el instanceof HTMLElement && el.getBoundingClientRect().height > 0,
    )
    if (!blocks.length) return
    const first = blocks[0].getBoundingClientRect()
    if (y < first.top - 2) {
      pending = { x, y, kind: 'above', el: null, selection: view.state.selection }
      return
    }
    const hit = blocks.find((el) => {
      const rect = el.getBoundingClientRect()
      return y >= rect.top && y <= rect.bottom
    })

    if (hit) {
      // 表格、代码块、图片、Mermaid 等由各自的交互处理
      if (hit.matches('hr, table, .table-wrapper, .milkdown-code-block, .weft-mermaid')) return
      if (hit.querySelector('table, .table-wrapper, .milkdown-code-block, .weft-mermaid, img')) return
      const range = document.createRange()
      range.selectNodeContents(hit)
      const contentRect = range.getBoundingClientRect()
      if (!contentRect.width || x <= contentRect.right + 2) return
      // 行右侧空白：光标放到该行文字末尾
      pending = { x, y, kind: 'end', el: hit, selection: view.state.selection }
      return
    }

    // 块与块之间的空白：光标落到垂直距离最近的文本块末尾（飞书式）
    const textBlocks = blocks.filter(
      (el) =>
        el.matches('p, h1, h2, h3, h4, h5, h6, li, blockquote') &&
        !el.querySelector('table, .table-wrapper, .milkdown-code-block, .weft-mermaid, img'),
    )
    let best: HTMLElement | null = null
    let bestDistance = Number.POSITIVE_INFINITY
    for (const el of textBlocks) {
      const rect = el.getBoundingClientRect()
      const distance = y < rect.top ? rect.top - y : y > rect.bottom ? y - rect.bottom : 0
      if (distance < bestDistance) {
        bestDistance = distance
        best = el
      }
    }
    if (!best) return
    pending = { x, y, kind: 'end', el: best, selection: view.state.selection }
  }

  const onMouseUp = (event: MouseEvent) => {
    const hit = pending
    pending = null
    if (!hit || event.button !== 0) return
    if (Math.hypot(event.clientX - hit.x, event.clientY - hit.y) > 3) return
    if (hit.kind === 'above') {
      if (!view.state.selection.eq(hit.selection)) {
        view.dispatch(view.state.tr.setSelection(hit.selection))
      }
      view.focus()
      return
    }
    if (!hit.el?.isConnected) return
    let pos = -1
    try {
      pos = view.posAtDOM(hit.el, hit.el.childNodes.length)
    } catch {}
    if (pos < 0) return
    const selection = TextSelection.near(view.state.doc.resolve(pos), -1)
    if (!view.state.selection.eq(selection)) {
      view.dispatch(view.state.tr.setSelection(selection))
    }
    view.focus()
  }

  view.dom.addEventListener('mousedown', onMouseDown, true)
  document.addEventListener('mouseup', onMouseUp, true)
  return () => {
    view.dom.removeEventListener('mousedown', onMouseDown, true)
    document.removeEventListener('mouseup', onMouseUp, true)
  }
}
