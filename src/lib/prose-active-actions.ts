/** 由 ProseMirror 当前选区状态推导右键菜单里应显示为「激活」的格式动作 */
import type { EditorState as ProseEditorState } from '@milkdown/kit/prose/state'
import type { EditorAction } from '../components/EditorMenu'

export function activeEditorActions(state: ProseEditorState): EditorAction[] {
  const out: EditorAction[] = []
  const { schema, selection } = state
  const { $from, empty } = selection
  const markAt = (...names: string[]) => {
    const type = names.map((name) => schema.marks[name]).find(Boolean)
    if (!type) return false
    const { from, to } = selection
    return empty ? !!type.isInSet($from.marks()) : state.doc.rangeHasMark(from, to, type)
  }
  if (markAt('strong')) out.push('bold')
  if (markAt('emphasis', 'em', 'italic')) out.push('italic')
  if (markAt('strike_through', 'strike')) out.push('strike')
  if (markAt('inlineCode', 'code_inline', 'code')) out.push('code')
  if (markAt('link')) out.push('link')
  if (!empty) {
    state.doc.nodesBetween(selection.from, selection.to, (node) => {
      if (node.type === schema.nodes.math_inline) out.push('math-inline')
    })
  } else if ($from.parent.type === schema.nodes.math_inline) {
    out.push('math-inline')
  }
  for (let depth = $from.depth; depth > 0; depth -= 1) {
    const node = $from.node(depth)
    const name = node.type.name
    if (name === 'heading') {
      const level = Number(node.attrs.level) || 1
      if (level >= 1 && level <= 6) out.push(`h${level}` as EditorAction)
      break
    }
    if (name === 'paragraph') {
      out.push('paragraph')
      break
    }
    if (name === 'blockquote') {
      out.push('quote')
      break
    }
    if (name === 'code_block') {
      out.push('codeblock')
      break
    }
  }
  for (let depth = $from.depth; depth > 0; depth -= 1) {
    const node = $from.node(depth)
    if (node.type.name === 'bullet_list') out.push('bullet')
    if (node.type.name === 'ordered_list') out.push('ordered')
    if (node.type === schema.nodes.list_item && node.attrs.checked != null) out.push('task')
  }
  return [...new Set(out)]
}
