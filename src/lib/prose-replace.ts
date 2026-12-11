import type { Ctx } from '@milkdown/ctx'
import { editorViewCtx, parserCtx } from '@milkdown/kit/core'
import { Slice } from '@milkdown/kit/prose/model'
import type { Node as ProseNode } from '@milkdown/kit/prose/model'
import { closeHistory } from '@milkdown/kit/prose/history'

/**
 * 用 store / 左侧源码同步右侧正文：整篇替换但 **不 flush 状态、不写撤销栈**。
 * `replaceAll(md, true)` 会 `updateState` 重建 EditorState，第一次粘贴后若又触发同步，Ctrl+Z 会像没反应。
 */
export function replaceAllPreservingUndo(markdown: string) {
  return (ctx: Ctx): void => {
    const view = ctx.get(editorViewCtx)
    const parser = ctx.get(parserCtx)
    const doc = parser(markdown)
    if (!doc) return
    const { state } = view
    const slice = new Slice(doc.content, 0, 0)
    if (state.doc.eq(doc)) return
    view.dispatch(
      closeHistory(
        state.tr.replace(0, state.doc.content.size, slice).setMeta('addToHistory', false)
      )
    )
  }
}

function topLevelNodes(doc: { forEach: (fn: (node: ProseNode) => void) => void }): ProseNode[] {
  const nodes: ProseNode[] = []
  doc.forEach((node) => nodes.push(node))
  return nodes
}

/** 标题 id 由 Milkdown 运行时补齐，解析出的新文档没有 id；比较时必须忽略，否则每次都整篇重建 */
function blockEq(a: ProseNode, b: ProseNode): boolean {
  if (a.type.name === 'heading' && b.type.name === 'heading') {
    return a.attrs.level === b.attrs.level && a.textContent === b.textContent
  }
  return a.eq(b)
}

/**
 * 正文编辑器序列化会给表格补对齐空格；直接整篇写回会把用户源码重排。
 * 按行对齐前后两版：仅空白差异的行保留旧文本，真正的改动才替换。
 */
export function reconcileSerializedMarkdown(prev: string, next: string): string {
  if (prev === next) return prev
  /** 归一化 Markdown 等价写法：序列化会把 --- 写成 ***、- 写成 *、自动链接加尖括号 */
  const canonical = (line: string) => {
    const trimmed = line.replace(/\s+$/, '')
    /** 图片块序列化会把 alt 写成比例、caption 写成 title，src 未变就视为同一行 */
    const img = trimmed.match(/^!\[[^\]]*\]\(([^)\s]+)[^)]*\)$/)
    if (img) return '![](' + img[1] + ')'
    if (/^\s*[-*_](?:\s*[-*_]){2,}\s*$/.test(trimmed)) return '---'
    if (trimmed.startsWith('|')) return trimmed.replace(/\s+/g, '').replace(/-{2,}/g, '-')
    let out = trimmed.replace(/^(\s*)[-*+]\s+/, '$1- ')
    out = out.replace(/<((?:https?:\/\/|mailto:)[^>\s]+)>/g, '$1')
    return out
  }
  const sameLine = (a: string, b: string) => a === b || canonical(a) === canonical(b)
  const a = prev.split('\n')
  const b = next.split('\n')
  const out: string[] = []
  const LOOKAHEAD = 24
  let i = 0
  let j = 0
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && sameLine(a[i], b[j])) {
      out.push(a[i])
      i += 1
      j += 1
      continue
    }
    let ai = -1
    let bj = -1
    outer: for (let d = 1; d <= LOOKAHEAD; d += 1) {
      for (let x = 0; x <= d; x += 1) {
        const y = d - x
        if (i + x < a.length && j + y < b.length && sameLine(a[i + x], b[j + y])) {
          ai = i + x
          bj = j + y
          break outer
        }
      }
    }
    if (ai < 0) {
      for (; j < b.length; j += 1) out.push(b[j])
      break
    }
    for (let t = j; t < bj; t += 1) out.push(b[t])
    i = ai
    j = bj
  }
  return out.join('\n')
}

/**
 * 分屏实时同步：只替换真正变化的顶层块，避免逐键重建整篇 DOM（Mermaid / 图片会闪）。
 * 前后缀相同块按 blockEq 逐个比对，中间变化段一次性替换。
 */
export function patchProseFromMarkdown(markdown: string) {
  return (ctx: Ctx): void => {
    const view = ctx.get(editorViewCtx)
    const parser = ctx.get(parserCtx)
    const doc = parser(markdown)
    if (!doc) return
    const { state } = view
    if (state.doc.eq(doc)) return

    const oldNodes = topLevelNodes(state.doc)
    const newNodes = topLevelNodes(doc)

    let prefix = 0
    const maxPrefix = Math.min(oldNodes.length, newNodes.length)
    while (prefix < maxPrefix && blockEq(oldNodes[prefix], newNodes[prefix])) prefix += 1

    let suffix = 0
    const maxSuffix = Math.min(oldNodes.length, newNodes.length) - prefix
    while (
      suffix < maxSuffix &&
      blockEq(oldNodes[oldNodes.length - 1 - suffix], newNodes[newNodes.length - 1 - suffix])
    ) {
      suffix += 1
    }

    const oldEnd = oldNodes.length - suffix
    const newEnd = newNodes.length - suffix
    if (prefix === oldEnd && prefix === newEnd) return

    /** 顶层块边界从 0 开始；写成 1 会把第一个块从内部拆开，留下空标题幽灵块 */
    let from = 0
    for (let i = 0; i < prefix; i += 1) from += oldNodes[i].nodeSize
    let to = from
    for (let i = prefix; i < oldEnd; i += 1) to += oldNodes[i].nodeSize

    const replacement = newNodes.slice(prefix, newEnd)
    const tr = replacement.length
      ? state.tr.replaceWith(from, to, replacement)
      : state.tr.delete(from, to)
    view.dispatch(closeHistory(tr.setMeta('addToHistory', false)))
  }
}
