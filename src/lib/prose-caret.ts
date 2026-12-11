/**
 * 正文光标加粗：原生 caret 的宽度由浏览器定死（1px），CSS 改不了。
 * 这里用 PM 的 coordsAtPos 在 .milkdown 上自己画一根 2px 光标；
 * 画得出来才把原生 caret 透明掉，画不出来就退回原生，避免出现「完全没有光标」。
 */
import { Plugin, PluginKey } from '@milkdown/kit/prose/state'

const key = new PluginKey('weft-prose-caret')

export function weftProseCaretPlugin() {
  return new Plugin({
    key,
    view(view) {
      const doc = view.dom.ownerDocument
      const win = doc.defaultView
      const host = (view.dom.parentElement ?? view.dom) as HTMLElement
      if (getComputedStyle(host).position === 'static') host.style.position = 'relative'

      const caret = doc.createElement('div')
      caret.className = 'weft-prose-caret'
      caret.setAttribute('aria-hidden', 'true')
      host.appendChild(caret)

      const hide = () => {
        caret.style.display = 'none'
        view.dom.classList.remove('weft-caret-overlay')
      }

      const place = () => {
        if (view.isDestroyed) return
        const { selection } = view.state
        const native = doc.getSelection()
        if (
          !view.editable ||
          !selection.empty ||
          (native && !native.isCollapsed) ||
          doc.activeElement !== view.dom
        ) {
          hide()
          return
        }
        // 代码块里的光标由 CodeMirror 自己画
        if (selection.$head.parent.type.spec.code) {
          hide()
          return
        }
        let coords: { left: number; top: number; bottom: number }
        try {
          coords = view.coordsAtPos(selection.head)
        } catch {
          hide()
          return
        }
        const height = coords.bottom - coords.top
        if (!(height > 0)) {
          hide()
          return
        }
        const hostRect = host.getBoundingClientRect()
        const dpr = win?.devicePixelRatio || 1
        const snap = (value: number) => `${Math.round(value * dpr) / dpr}px`
        caret.style.display = 'block'
        caret.style.left = snap(coords.left - hostRect.left)
        caret.style.top = snap(coords.top - hostRect.top)
        caret.style.height = snap(height)
        view.dom.classList.add('weft-caret-overlay')
        // 每次移动后重置闪烁，保证刚敲完字时是实心的
        caret.classList.remove('weft-prose-caret-blink')
        void caret.offsetWidth
        caret.classList.add('weft-prose-caret-blink')
      }

      // focusout 触发时 activeElement 可能还没落到新元素上，补一帧再判一次
      const onFocusChange = () => {
        place()
        win?.setTimeout(place, 0)
      }

      doc.addEventListener('selectionchange', place)
      doc.addEventListener('focusin', onFocusChange)
      doc.addEventListener('focusout', onFocusChange)
      win?.addEventListener('resize', place)
      place()

      return {
        update: place,
        destroy: () => {
          doc.removeEventListener('selectionchange', place)
          doc.removeEventListener('focusin', onFocusChange)
          doc.removeEventListener('focusout', onFocusChange)
          win?.removeEventListener('resize', place)
          caret.remove()
          view.dom.classList.remove('weft-caret-overlay')
        },
      }
    },
  })
}
