import { useWeft } from '../store'
import { redoChange, undoChange } from './doc-history'

/**
 * 统一撤销 / 重做的下发端（依赖 store，单独成文件避免与 doc-history 循环引用）。
 * 两个编辑器（正文 ProseMirror / 源码 CodeMirror）都只认这里的命令。
 */
let lastApply: { path: string; markdown: string; at: number } | null = null

function contentOf(path: string): string | null {
  const doc = useWeft.getState().docs.find((item) => item.path === path && item.kind === 'markdown')
  return doc ? doc.content : null
}

function dispatch(path: string, next: string) {
  lastApply = { path, markdown: next, at: Date.now() }
  // skipHistory：这次改动本身不能再记一步，否则撤销会「原地踏步」
  useWeft.getState().updateDoc(path, next, { skipHistory: true })
}

export function undoMarkdownDoc(path: string): boolean {
  const current = contentOf(path)
  if (current == null) return false
  const next = undoChange(path, current)
  if (next == null) return false
  dispatch(path, next)
  return true
}

export function redoMarkdownDoc(path: string): boolean {
  const current = contentOf(path)
  if (current == null) return false
  const next = redoChange(path, current)
  if (next == null) return false
  dispatch(path, next)
  return true
}

/**
 * 这次 markdown 变化是不是刚由统一撤销 / 重做下发的。
 * 正文编辑器平时「焦点在正文时以本地为准」的守卫会拦掉外部同步，
 * 撤销 / 重做必须绕开它，否则按了 Ctrl+Z 画面不动、store 却被改了。
 */
export function isHistoryAppliedMarkdown(path: string, markdown: string): boolean {
  return (
    !!lastApply &&
    lastApply.path === path &&
    lastApply.markdown === markdown &&
    Date.now() - lastApply.at < 3000
  )
}
