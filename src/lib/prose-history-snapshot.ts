import type { EditorState, Plugin, Transaction } from '@milkdown/kit/prose/state'

/**
 * 行内公式这类「输入过程中不断写回、按 Esc 整体取消」的场景需要把撤销栈也整体回滚：
 * 取消后历史里不应留下任何编辑/取消步骤，否则再按撤销会把「取消」又撤回来。
 *
 * prosemirror-history 没有公开 historyKey，但它的 applyTransaction 有一个口子：
 * 事务上带 `historyKey -> { historyState }` 的 meta 时会直接采用传入的 historyState。
 * 这里按 HistoryState 的形状（done / undone / prevRanges / prevTime）识别插件并整体存取，
 * 找不到时返回 null，由调用方退回普通（不写历史）的事务。
 */
export interface HistorySnapshot {
  pluginKey: string
  state: unknown
}

function findHistoryPlugin(state: EditorState): (Plugin & { key: string }) | null {
  for (const plugin of state.plugins) {
    let value: unknown
    try {
      value = plugin.getState(state)
    } catch {
      continue
    }
    if (!value || typeof value !== 'object') continue
    const shape = value as Record<string, unknown>
    if ('done' in shape && 'undone' in shape && 'prevRanges' in shape && 'prevTime' in shape) {
      return plugin as Plugin & { key: string }
    }
  }
  return null
}

export function captureHistorySnapshot(state: EditorState): HistorySnapshot | null {
  const plugin = findHistoryPlugin(state)
  if (!plugin) return null
  return { pluginKey: plugin.key, state: plugin.getState(state) }
}

/** 让这笔记事务生效后，撤销 / 重做栈直接回到快照状态（doc 改动照常应用） */
export function restoreHistorySnapshot(tr: Transaction, snapshot: HistorySnapshot | null): Transaction {
  if (!snapshot) return tr
  return tr.setMeta(snapshot.pluginKey, { historyState: snapshot.state })
}
