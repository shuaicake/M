/**
 * Ctrl+A 逐级选择（参照飞书）：当前块 → 容器（单元格 → 表格 / 列表项 → 列表 / 引用块）→ 全文。
 * 已被当前选区覆盖的层级直接跳过；会话内只提示一次「再按一次选全文」。
 *
 * 表格层级用 CellSelection（整格选区）表达，而不是跨整表的 TextSelection：
 * 后者在 DOM 里只是从首格文字拉到末格文字的原生选区，高亮只跟着文字走、长短不齐，
 * 复制出来也是逐格空行分隔的纯文本；CellSelection 则由整格染色 + 表格复制处理统一绘制。
 */
import type { EditorState as ProseEditorState } from '@milkdown/kit/prose/state'
import { TableMap } from '@milkdown/kit/prose/tables'
import { useWeft } from '../store'

export interface SelectStep {
  from: number
  to: number
  /** 表格层级：整表选区对应的首、尾单元格节点位置（CellSelection.create 用） */
  cells?: { first: number; last: number }
}

/** 块边界不是合法的文本端点：向前 / 向后挪进最近的文本块 */
export function snapTextPos(doc: ProseEditorState['doc'], pos: number, dir: 1 | -1): number | null {
  let next = pos
  for (let i = 0; i < 8; i += 1) {
    if (next < 0 || next > doc.content.size) return null
    if (doc.resolve(next).parent.inlineContent) return next
    next += dir
  }
  return null
}

export function selectAllSteps(state: ProseEditorState): SelectStep[] {
  const doc = state.doc
  const $head = state.selection.$head
  const steps: SelectStep[] = []

  let blockDepth = $head.depth
  while (blockDepth > 0 && !$head.node(blockDepth).isTextblock) blockDepth -= 1
  if (blockDepth > 0) {
    steps.push({ from: $head.before(blockDepth) + 1, to: $head.after(blockDepth) - 1 })
  }

  // 容器层级由内向外：单元格 → 表格、列表项 → 列表、引用块
  for (let depth = blockDepth - 1; depth > 0; depth -= 1) {
    const name = $head.node(depth).type.name
    if (name === 'table_cell' || name === 'table_header') {
      steps.push({ from: $head.before(depth) + 1, to: $head.after(depth) - 1 })
    } else if (name === 'table') {
      const before = $head.before(depth)
      const table = $head.node(depth)
      const map = TableMap.get(table)
      const tableStart = before + 1
      const first = tableStart + map.map[0]
      const last = tableStart + map.map[map.map.length - 1]
      steps.push({ from: before, to: $head.after(depth), cells: { first, last } })
    } else if (name === 'bullet_list' || name === 'ordered_list') {
      steps.push({ from: $head.before(depth), to: $head.after(depth) })
    } else if (name === 'list_item' || name === 'blockquote') {
      steps.push({ from: $head.before(depth) + 1, to: $head.after(depth) - 1 })
    }
  }

  steps.push({ from: 0, to: doc.content.size })
  return steps
}

let selectAllHintShown = false
export function hintSelectAllNext() {
  if (selectAllHintShown) return
  selectAllHintShown = true
  const mod = /mac/i.test(navigator.platform) ? '⌘' : 'Ctrl'
  useWeft.getState().showToast(`连续按下 ${mod} + A 以选中全文`)
}
