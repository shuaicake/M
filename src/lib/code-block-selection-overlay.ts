import { EditorView as CMView } from '@codemirror/view'

export function clearCodeBlockOverlay(block: HTMLElement) {
  block.querySelector('.weft-cm-sel-layer')?.remove()
}

export function clearAllCodeBlockOverlays(host: HTMLElement) {
  host.querySelectorAll('.milkdown-code-block .weft-cm-sel-layer').forEach((el) => el.remove())
}

function ensureOverlayLayer(block: HTMLElement): HTMLElement {
  const existing = block.querySelector<HTMLElement>('.weft-cm-sel-layer')
  if (existing) return existing
  const layer = document.createElement('div')
  layer.className = 'weft-cm-sel-layer'
  layer.setAttribute('aria-hidden', 'true')
  if (getComputedStyle(block).position === 'static') block.style.position = 'relative'
  block.appendChild(layer)
  return layer
}

export function paintCodeBlockOverlay(
  cm: CMView,
  block: HTMLElement,
  from: number,
  to: number
) {
  const a = Math.min(from, to)
  const b = Math.max(from, to)
  if (a >= b) {
    clearCodeBlockOverlay(block)
    return
  }
  const layer = ensureOverlayLayer(block)
  layer.innerHTML = ''
  const blockRect = block.getBoundingClientRect()
  const lineStart = cm.state.doc.lineAt(a)
  const lineEnd = cm.state.doc.lineAt(b)
  for (let n = lineStart.number; n <= lineEnd.number; n += 1) {
    const line = cm.state.doc.line(n)
    const lf = Math.max(a, line.from)
    const lt = Math.min(b, line.to)
    const c0 = cm.coordsAtPos(lf, 1)
    const c1 = cm.coordsAtPos(lt, -1)
    if (!c0 || !c1) continue
    const piece = document.createElement('span')
    piece.className = 'weft-cm-sel-overlay'
    const top = Math.min(c0.top, c1.top) - blockRect.top
    const left = c0.left - blockRect.left
    const width = Math.max(2, c1.right - c0.left)
    const height = Math.max(c0.bottom - c0.top, c1.bottom - c1.top, 4)
    piece.style.top = `${top}px`
    piece.style.left = `${left}px`
    piece.style.width = `${width}px`
    piece.style.height = `${height}px`
    layer.appendChild(piece)
  }
}