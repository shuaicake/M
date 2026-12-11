import type { EditorView } from '@milkdown/kit/prose/view'
import { isHistoryTransaction } from '@milkdown/kit/prose/history'
import { Plugin, PluginKey } from '@milkdown/kit/prose/state'

export const weftHistorySyncKey = new PluginKey('weft-history-sync')

/**
 * 撤销/重做后把正文 Markdown 写回 store，避免 store 仍是粘贴后内容、把撤销「顶回去」。
 */
export function createWeftHistorySyncPlugin(
  resolve: () => {
    getMarkdown: () => string
    shouldEmit: () => boolean
    onMarkdown: (markdown: string) => void
  } | null
) {
  return new Plugin({
    key: weftHistorySyncKey,
    appendTransaction(transactions, oldState, newState) {
      if (!transactions.some((tr) => isHistoryTransaction(tr))) return null
      if (newState.doc.eq(oldState.doc)) return null
      queueMicrotask(() => {
        const cfg = resolve()
        if (!cfg?.shouldEmit()) return
        const md = cfg.getMarkdown()
        cfg.onMarkdown(md)
      })
      return null
    },
  })
}