/**
 * 顶层块（段落 / 标题 / 图片 / 分割线…）的位置落在块之前，resolve 后 depth 为 0；
 * 叶子块的 inside 落在块之后，同样是 depth 0。原来只从 depth ≥ 1 往下找，
 * 这类块永远选不中，图片因此没有六点手柄。depth 0 时用 nodeAfter 取块本身。
 *
 * @param {import('@milkdown/prose/view').EditorView} view
 */
function activeFromResolved(view, start, filterNodes) {
  const $start = view.state.doc.resolve(start)
  if ($start.depth === 0) {
    const node = $start.nodeAfter
    if (!node || !filterNodes($start, node)) return null
    const element = view.nodeDOM(start)
    return element ? { node, $pos: $start, el: element } : null
  }
  for (let depth = $start.depth; depth > 0; depth -= 1) {
    const node = $start.node(depth)
    const at = $start.before(depth)
    const $pos = view.state.doc.resolve(at)
    if (!filterNodes($pos, node)) continue
    const element = view.nodeDOM(at)
    if (!element) continue
    return { node, $pos, el: element }
  }
  return null
}

function tableBlockAt(view, x, y, filterNodes) {
  const probe = document.elementFromPoint(x, y)
  const block = probe?.closest?.('.milkdown-table-block')
  if (!block || !view.dom.contains(block)) return null
  try {
    const pos = view.posAtDOM(block, 0)
    // posAtDOM 对节点视图返回的是「节点之前」的位置（depth 0），进一格才落在表格内容里
    return activeFromResolved(view, pos + 1, filterNodes)
  } catch {
    return null
  }
}

function selectRootNodeByDom(view, coords, filterNodes) {
  if (!view.dom.parentElement) return null
  try {
    const tableHit = tableBlockAt(view, coords.x, coords.y, filterNodes)
    if (tableHit) return tableHit
    const hit = view.posAtCoords({ left: coords.x, top: coords.y })
    let pos = hit?.inside
    if (pos == null || pos < 0) pos = hit?.pos
    if (pos == null || pos < 0) return null
    return activeFromResolved(view, pos, filterNodes)
  } catch {
    return null
  }
}
