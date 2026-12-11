/**
 * 代码编辑器实例登记：命令面板 / Goto Anything 需要「打开文件后跳到某一行」，
 * 但拿不到 CodeMirror 的 view，这里做一层按 path 的登记。
 * 分屏时同一个应用里可能同时挂着两个代码编辑器，所以用 Map 按 path 存。
 */
import { EditorView } from '@codemirror/view'

const views = new Map<string, EditorView>()

export function registerCodeEditor(path: string, view: EditorView) {
  views.set(path, view)
}

export function unregisterCodeEditor(path: string, view: EditorView) {
  if (views.get(path) === view) views.delete(path)
}

/** 跳到指定行（1 开始）；编辑器还没挂载时返回 false，由调用方重试 */
export function jumpCodeEditorToLine(path: string, line: number): boolean {
  const view = views.get(path)
  if (!view || !view.dom.isConnected) return false
  const doc = view.state.doc
  const target = doc.line(Math.max(1, Math.min(line, doc.lines)))
  view.dispatch({
    selection: { anchor: target.from },
    effects: EditorView.scrollIntoView(target.from, { y: 'center' }),
  })
  view.focus()
  return true
}

/** 带重试的跳行：打开文件后编辑器是异步挂载的 */
export function jumpCodeEditorWhenReady(path: string, line: number, tries = 0) {
  if (jumpCodeEditorToLine(path, line)) return
  if (tries < 25) window.setTimeout(() => jumpCodeEditorWhenReady(path, line, tries + 1), 80)
}
