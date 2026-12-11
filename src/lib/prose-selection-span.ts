import type { Node as ProseNode } from '@milkdown/kit/prose/model'
import { Plugin, PluginKey } from '@milkdown/kit/prose/state'
import type { EditorView } from '@milkdown/kit/prose/view'
import { syncCodeBlocksInSelection } from './editor-copy'
import { isEditorPointerSelecting } from './selection-guard'

export const weftSelectionSpanKey = new PluginKey('weft-selection-span')

/** 文本选区若擦过 code_block 边界，整段代码块一并纳入（跨段落拖选更顺滑） */
export function expandSelectionAcrossCodeBlocks(doc: ProseNode, from: number, to: number) {
  let a = Math.min(from, to)
  let b = Math.max(from, to)
  let changed = false
  doc.nodesBetween(a, b, (node, pos) => {
    if (node.type.name !== 'code_block') return
    const start = pos
    const end = pos + node.nodeSize
    if (start < a || end > b) {
      a = Math.min(a, start)
      b = Math.max(b, end)
      changed = true
    }
  })
  if (!changed) return null
  return { from: a, to: b }
}

export function createWeftSelectionSpanPlugin(resolveHost?: () => HTMLElement | null) {
  return new Plugin({
    key: weftSelectionSpanKey,
    /** 不再强行把选区扩到整段代码块，便于块内只高亮真实擦过的那一段（复制仍由 expandRange 处理） */
    view(view: EditorView) {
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