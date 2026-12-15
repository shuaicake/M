import { TooltipProvider } from '@milkdown/kit/plugin/tooltip'
import { NodeSelection, type EditorState } from '@milkdown/kit/prose/state'
import type { EditorView } from '@milkdown/kit/prose/view'
import { captureHistorySnapshot, type HistorySnapshot } from './prose-history-snapshot'

const MATH_INLINE = 'math_inline'

const CONFIRM_ICON = `<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none"><path d="M9 16.2 5.5 12.7a1 1 0 0 0-1.4 1.4l4.2 4.2a1 1 0 0 0 1.4 0l10.6-10.6a1 1 0 0 0-1.4-1.4L9 16.2Z" fill="currentColor"/></svg>`

function selectedMath(view: EditorView) {
  const sel = view.state.selection
  if (!(sel instanceof NodeSelection) || sel.node.type.name !== MATH_INLINE) return null
  return { pos: sel.from, node: sel.node }
}

/**
 * 行内公式源码浮层：输入直接写回外层 ProseMirror 的 math_inline 节点，
 * 撤销 / 重做统一走正文历史，避免内层临时 EditorView 另起一套历史。
 */
export class WeftInlineMathTooltip {
  private readonly view: EditorView
  private readonly content: HTMLElement
  private readonly input: HTMLInputElement
  private readonly provider: TooltipProvider
  private readonly onSessionChange?: (active: boolean) => void
  private activePos: number | null = null
  private composing = false
  private destroyed = false
  /** 进入某次公式源码编辑前的撤销栈快照：Esc 取消时整体回滚，历史里不留痕迹 */
  private historySnapshot: HistorySnapshot | null = null

  constructor(view: EditorView, options?: { onSessionChange?: (active: boolean) => void }) {
    this.view = view
    this.onSessionChange = options?.onSessionChange
    const content = document.createElement('div')
    content.className = 'milkdown-latex-inline-edit'
    const container = document.createElement('div')
    container.className = 'container'
    const input = document.createElement('input')
    input.className = 'weft-math-input'
    input.type = 'text'
    input.spellcheck = false
    input.autocomplete = 'off'
    input.setAttribute('autocapitalize', 'off')
    input.setAttribute('aria-label', '行内公式源码')
    const button = document.createElement('button')
    button.type = 'button'
    button.title = '完成'
    button.setAttribute('aria-label', '完成')
    button.innerHTML = CONFIRM_ICON
    container.append(input, button)
    content.appendChild(container)

    this.content = content
    this.input = input

    input.addEventListener('input', () => {
      if (this.composing) return
      this.pushInputValue()
    })
    input.addEventListener('compositionstart', () => {
      this.composing = true
    })
    input.addEventListener('compositionend', () => {
      this.composing = false
      this.pushInputValue()
    })

    this.provider = new TooltipProvider({
      debounce: 0,
      content,
      shouldShow: (v) => !!selectedMath(v) && v.editable,
      offset: 10,
      floatingUIOptions: { placement: 'bottom' },
    })
    this.provider.onHide = () => {
      // 浮层隐藏时若焦点还在输入框，交还给正文，避免焦点掉到 body 后快捷键失效
      if (document.activeElement === this.input) {
        this.view.dom.focus({ preventScroll: true })
      }
    }
    this.update(view)
  }

  private updateSize(value: string) {
    this.input.size = Math.min(40, Math.max(22, value.length + 1))
  }

  private pushInputValue() {
    if (this.destroyed || this.composing) return
    const hit = selectedMath(this.view)
    if (!hit || this.activePos == null || hit.pos !== this.activePos) return
    const value = this.input.value
    this.updateSize(value)
    if (hit.node.attrs.value === value) return
    const tr = this.view.state.tr.setNodeAttribute(hit.pos, 'value', value)
    this.view.dispatch(tr)
  }

  private syncFromView(view: EditorView) {
    const hit = selectedMath(view)
    if (!hit || !view.editable) {
      const wasActive = this.activePos != null
      this.activePos = null
      this.historySnapshot = null
      delete this.content.dataset.weftOriginal
      if (wasActive) this.onSessionChange?.(false)
      return
    }
    if (this.activePos !== hit.pos) {
      const wasActive = this.activePos != null
      this.activePos = hit.pos
      const value = hit.node.attrs.value
      this.content.dataset.weftOriginal = value
      // 还没开始写回，先把此刻的撤销栈记下来
      this.historySnapshot = captureHistorySnapshot(view.state)
      this.input.value = value
      this.updateSize(value)
      if (!wasActive) this.onSessionChange?.(true)
      return
    }
    const current = hit.node.attrs.value
    if (this.composing || this.input.value === current) return
    const caret = this.input.selectionStart ?? current.length
    this.input.value = current
    this.updateSize(current)
    if (document.activeElement === this.input) {
      const at = Math.min(caret, current.length)
      try {
        this.input.setSelectionRange(at, at)
      } catch {
        /* ignore */
      }
    }
  }

  update(view: EditorView, prevState?: EditorState) {
    this.syncFromView(view)
    this.provider.update(view, prevState)
  }

  /** 当前这次编辑会话开始前的撤销栈快照（供 Esc 取消时回滚） */
  getHistorySnapshot(): HistorySnapshot | null {
    return this.historySnapshot
  }

  destroy() {
    if (this.destroyed) return
    this.destroyed = true
    this.activePos = null
    this.provider.destroy()
    this.content.remove()
  }
}
