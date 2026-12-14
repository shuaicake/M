import { Plugin, PluginKey } from '@milkdown/kit/prose/state'
import type { EditorView } from '@milkdown/kit/prose/view'
import { syncCodeBlocksInSelection } from './editor-copy'
import { isEditorPointerSelecting } from './selection-guard'

const weftSelectionSpanKey = new PluginKey('weft-selection-span')

/** 文本选区若擦过 code_block 边界，整段代码块一并纳入（跨段落拖选更顺滑） */

export function createWeftSelectionSpanPlugin(resolveHost?: () => HTMLElement | null) {
  return new Plugin({
    key: weftSelectionSpanKey,
    /** 不再强行把选区扩到整段代码块，便于块内只高亮真实擦过的那一段（复制仍由 expandRange 处理） */
    view() {
      return {
        update(view: EditorView, prev) {
          if (view.state.selection.eq(prev.selection) && view.state.doc.eq(prev.doc)) return
          if (isEditorPointerSelecting()) return
          const host = resolveHost?.()
          if (host) syncCodeBlocksInSelection(view, host)
        },
      }
    },
  })
}