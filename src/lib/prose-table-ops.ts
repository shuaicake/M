/**
 * 表格相关的 ProseMirror 命令与查询：定位当前表格、行列移动 / 对齐、按行列选格。
 * 从 WysiwygEditor.tsx 拆出。
 */
import {
  NodeSelection,
  TextSelection,
  type Command,
  type EditorState as ProseEditorState,
} from '@milkdown/kit/prose/state'
import { TableMap, findTable, moveTableColumn, moveTableRow } from '@milkdown/kit/prose/tables'
import type { Node as ProseNode } from '@milkdown/kit/prose/model'
import type { EditorView as ProseEditorView } from '@milkdown/kit/prose/view'
import { closeHistory } from '@milkdown/kit/prose/history'

/** 行列以文档里的表格节点为准，不数页面上的格子，避免把手和空行被算进去。 */
export function locateTable(state: ProseEditorState) {
  const selection = state.selection
  if (selection instanceof NodeSelection && selection.node.type.spec.tableRole === 'table') {
    return { node: selection.node, start: selection.from + 1 }
  }
  const found = findTable(selection.$from)
  if (!found) return null
  return { node: found.node, start: found.start }
}

export function tableMapSize(state: ProseEditorState) {
  const located = locateTable(state)
  if (!located) return null
  const map = TableMap.get(located.node)
  return { rows: map.height, cols: map.width }
}

export function currentCellIndex(state: ProseEditorState) {
  const located = locateTable(state)
  if (!located) return null
  const map = TableMap.get(located.node)
  const $from = state.selection.$from
  for (let depth = $from.depth; depth > 0; depth -= 1) {
    const role = $from.node(depth).type.spec.tableRole
    if (role !== 'cell' && role !== 'header_cell') continue
    const rect = map.findCell($from.before(depth) - located.start)
    return { row: rect.top, col: rect.left, rows: map.height, cols: map.width }
  }
  return null
}

/**
 * GFM 表格的对齐是按列存储的（以表头单元格为准，keepTableAlignPlugin 会把表头同步到整列），
 * 直接改光标所在单元格会被插件立刻还原，所以对齐命令统一写到当前列的表头。
 */
export function setColumnAlignment(alignment: 'left' | 'center' | 'right'): Command {
  return (state, dispatch) => {
    const cell = currentCellIndex(state)
    const located = locateTable(state)
    if (!cell || !located) return false
    const headerPos =
      located.start + TableMap.get(located.node).positionAt(0, cell.col, located.node)
    const header = state.doc.nodeAt(headerPos)
    if (!header || header.attrs.alignment === alignment) return false
    dispatch?.(state.tr.setNodeMarkup(headerPos, undefined, { ...header.attrs, alignment }))
    return true
  }
}

export function shiftRow(delta: number): Command {
  return (state, dispatch) => {
    const cell = currentCellIndex(state)
    if (!cell) return false
    const to = cell.row + delta
    if (to < 0 || to >= cell.rows) return false
    return moveTableRow({ from: cell.row, to, select: false, pos: state.selection.from })(state, dispatch)
  }
}

export function shiftColumn(delta: number): Command {
  return (state, dispatch) => {
    const cell = currentCellIndex(state)
    if (!cell) return false
    const to = cell.col + delta
    if (to < 0 || to >= cell.cols) return false
    return moveTableColumn({ from: cell.col, to, select: false, pos: state.selection.from })(state, dispatch)
  }
}

function tableFromElement(view: ProseEditorView, tableEl: HTMLTableElement) {
  let inside = -1
  try {
    inside = view.posAtDOM(tableEl, 0)
  } catch {
    return null
  }
  if (inside < 0) return null
  const $pos = view.state.doc.resolve(inside)
  for (let depth = $pos.depth; depth > 0; depth -= 1) {
    const node = $pos.node(depth)
    if (node.type.spec.tableRole === 'table') {
      return { node, pos: $pos.before(depth), start: $pos.start(depth) }
    }
  }
  return null
}

/** 先把光标放进这张表，再移动。命令靠当前选区认表，光标在外面时会直接失败。 */
export function reorderTable(
  view: ProseEditorView,
  tableEl: HTMLTableElement,
  kind: 'row' | 'col',
  from: number,
  to: number
) {
  if (from === to) return false
  const found = tableFromElement(view, tableEl)
  if (!found) return false
  const map = TableMap.get(found.node)
  if (from < 0 || to < 0) return false
  if (kind === 'row' && (from >= map.height || to >= map.height)) return false
  if (kind === 'col' && (from >= map.width || to >= map.width)) return false
  const cell = found.start + map.positionAt(kind === 'row' ? from : 0, kind === 'col' ? from : 0, found.node) + 1
  try {
    view.dispatch(view.state.tr.setSelection(TextSelection.near(view.state.doc.resolve(cell))))
  } catch {
    return false
  }
  // 拖拽过程中只改 DOM 影子，落点只派发这一笔移动事务：用 closeHistory 单独成组，
  // 免得拖拽前刚打完字时并进上一条历史，一次撤销撤不干净。
  const dispatch = (tr: Parameters<ProseEditorView['dispatch']>[0]) => view.dispatch(closeHistory(tr))
  const command =
    kind === 'row'
      ? moveTableRow({ from, to, select: false, pos: cell })
      : moveTableColumn({ from, to, select: false, pos: cell })
  if (command(view.state, dispatch, view)) return true
  const located = findTable(view.state.selection.$from)
  if (!located) return false
  const node = located.node
  const pos = located.pos
  if (kind === 'row') {
    if (from >= node.childCount || to >= node.childCount) return false
    const rows: ProseNode[] = []
    for (let index = 0; index < node.childCount; index += 1) rows.push(node.child(index))
    const [moved] = rows.splice(from, 1)
    rows.splice(to, 0, moved)
    dispatch(view.state.tr.replaceWith(pos, pos + node.nodeSize, node.type.create(node.attrs, rows, node.marks)))
    return true
  }
  const width = TableMap.get(node).width
  if (from >= width || to >= width) return false
  if (!Array.from({ length: node.childCount }, (_, index) => node.child(index).childCount === width).every(Boolean)) {
    return false
  }
  const rows: ProseNode[] = []
  for (let rowIndex = 0; rowIndex < node.childCount; rowIndex += 1) {
    const row = node.child(rowIndex)
    const cells: ProseNode[] = []
    for (let cellIndex = 0; cellIndex < row.childCount; cellIndex += 1) cells.push(row.child(cellIndex))
    const [moved] = cells.splice(from, 1)
    cells.splice(to, 0, moved)
    rows.push(row.type.create(row.attrs, cells, row.marks))
  }
  dispatch(view.state.tr.replaceWith(pos, pos + node.nodeSize, node.type.create(node.attrs, rows, node.marks)))
  return true
}

export function selectTableCell(view: ProseEditorView, row: number, col: number) {
  const located = locateTable(view.state)
  if (!located) return false
  const map = TableMap.get(located.node)
  const r = Math.max(0, Math.min(map.height - 1, row))
  const c = Math.max(0, Math.min(map.width - 1, col))
  const pos = located.start + map.positionAt(r, c, located.node) + 1
  try {
    const selection = TextSelection.near(view.state.doc.resolve(pos))
    view.dispatch(view.state.tr.setSelection(selection))
    return true
  } catch {
    return false
  }
}
