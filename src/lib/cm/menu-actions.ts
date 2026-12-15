import type { EditorView } from '@codemirror/view'
import type { EditorAction } from '../../components/EditorMenu'
import {
  performEditorCopy,
  performEditorCopyMarkdown,
  performEditorCopyPlain,
  performEditorCut,
  performEditorPaste,
  performEditorPasteMarkdown,
} from '../editor-clipboard'
import { DIAGRAM_PRESETS } from '../diagrams'
import { useWeft } from '../../store'

function stripLeadingMarker(line: string): string {
  return line
    .replace(/^(\s{0,3}#{1,6}\s+)/, '')
    .replace(/^(\s*>\s+)/, '')
    .replace(/^(\s*[-*+]\s+)/, '')
    .replace(/^(\s*\d+[.)]\s+)/, '')
    .replace(/^(\s*-\s+\[[xX ]\]\s+)/, '')
    .trimStart()
}

function replaceCurrentLine(view: EditorView, nextLine: string) {
  const { from } = view.state.selection.main
  const line = view.state.doc.lineAt(from)
  view.dispatch({
    changes: { from: line.from, to: line.to, insert: nextLine },
    selection: { anchor: Math.min(line.from + nextLine.length, line.from + nextLine.length) },
  })
  view.focus()
}

function replaceSelection(view: EditorView, insert: string, anchorOffset?: number) {
  const { from, to } = view.state.selection.main
  view.dispatch({
    changes: { from, to, insert },
    selection: { anchor: from + (anchorOffset ?? insert.length) },
  })
  view.focus()
}

function wrapInline(view: EditorView, left: string, right = left, placeholder = '') {
  const { from, to } = view.state.selection.main
  const selected = view.state.sliceDoc(from, to)
  const body = selected || placeholder
  const wrapped = `${left}${body}${right}`
  replaceSelection(view, wrapped, selected ? wrapped.length : left.length)
}

function toggleLinePrefix(view: EditorView, prefix: string | null) {
  const { from } = view.state.selection.main
  const line = view.state.doc.lineAt(from)
  const stripped = stripLeadingMarker(line.text)
  const next = prefix ? `${prefix}${stripped}` : stripped
  replaceCurrentLine(view, next)
}

export function detectCmMenuActive(view: EditorView): EditorAction[] {
  const out: EditorAction[] = []
  const { from, to } = view.state.selection.main
  const line = view.state.doc.lineAt(from)
  const text = line.text

  const hm = text.match(/^(\s{0,3})(#{1,6})\s/)
  if (hm) out.push(`h${hm[2].length}` as EditorAction)
  else if (!text.trim()) out.push('paragraph')
  else if (!/^(\s{0,3}#{1,6}\s|>\s|[-*+]\s|\d+[.)]\s|```)/.test(text)) out.push('paragraph')

  if (/^\s*>\s/.test(text)) out.push('quote')
  if (/^\s*[-*+]\s/.test(text) && !/^-\s+\[[xX ]\]/i.test(text)) out.push('bullet')
  if (/^\s*\d+[.)]\s/.test(text)) out.push('ordered')
  if (/^-\s+\[[xX ]\]/i.test(text)) out.push('task')
  if (/^\s*```/.test(text.trim())) out.push('codeblock')

  const sel = from === to ? '' : view.state.sliceDoc(from, to)
  if (sel) {
    if (/\*\*[^*]+\*\*/.test(sel) || (text.includes('**') && sel)) out.push('bold')
    if (/(\*|_)[^*_]+(\*|_)/.test(sel)) out.push('italic')
    if (/~~[^~]+~~/.test(sel)) out.push('strike')
    if (/`[^`]+`/.test(sel)) out.push('code')
    if (/\[.+\]\(.+\)/.test(sel)) out.push('link')
  }

  return [...new Set(out)]
}

export interface CmLinkRequest {
  /** 已选中的链接文字（作为链接标签，弹窗不可再改） */
  label: string
  /** 用户确认后拿到地址，写入 [label](href) */
  apply: (href: string) => void
}

export interface CmMenuOptions {
  /**
   * 站内链接输入框。window.prompt 在 Electron 里不可用（返回 null 且不弹窗），
   * 由调用方提供 NameDialog 之类的浮层；不传则只提示，绝不调用 window.prompt。
   */
  requestLink?: (request: CmLinkRequest) => void
}

export function runCmMenuAction(
  view: EditorView,
  action: EditorAction,
  docPath: string,
  options?: CmMenuOptions
) {
  const toast = useWeft.getState().showToast
  void docPath

  if (action === 'cut') {
    void performEditorCut({ cmView: view }).then((ok) => (ok ? toast('已剪切') : view.focus()))
    return
  }
  if (action === 'copy') {
    void performEditorCopy({ cmView: view }).then((ok) => {
      if (ok) toast('已复制')
      else {
        view.focus()
        toast('没有可复制的内容', 'error')
      }
    })
    return
  }
  if (action === 'paste') {
    void performEditorPaste({ cmView: view }).then((ok) => {
      if (ok) toast('已粘贴')
      else toast('无法读取剪贴板', 'error')
    })
    return
  }
  if (action === 'delete') {
    const { from, to } = view.state.selection.main
    if (from !== to) view.dispatch({ changes: { from, to, insert: '' } })
    view.focus()
    return
  }
  if (action === 'copy-md' || action === 'copy-plain') {
    const run = action === 'copy-md' ? performEditorCopyMarkdown : performEditorCopyPlain
    void run({ cmView: view }).then((ok) =>
      ok ? toast(action === 'copy-md' ? '已复制 Markdown' : '已复制纯文本') : toast('没有可复制的内容', 'error')
    )
    return
  }
  if (action === 'paste-md') {
    void performEditorPasteMarkdown({ cmView: view }).then((ok) =>
      ok ? toast('已粘贴') : toast('无法读取剪贴板', 'error')
    )
    return
  }
  if (action === 'paste-plain') {
    void performEditorPaste({ cmView: view, plain: true }).then((ok) => {
      if (ok) toast('已粘贴')
      else toast('无法读取剪贴板', 'error')
    })
    return
  }

  if (action === 'bold') {
    wrapInline(view, '**', '**', '文字')
    return
  }
  if (action === 'italic') {
    wrapInline(view, '*', '*', '文字')
    return
  }
  if (action === 'strike') {
    wrapInline(view, '~~', '~~', '文字')
    return
  }
  if (action === 'code') {
    wrapInline(view, '`', '`', 'code')
    return
  }
  if (action === 'link') {
    const { from, to } = view.state.selection.main
    const label = view.state.sliceDoc(from, to)
    if (!label) {
      toast('请先选中要添加链接的文字', 'info')
      view.focus()
      return
    }
    if (!options?.requestLink) {
      toast('无法打开链接输入框', 'error')
      view.focus()
      return
    }
    const range = { from, to }
    options.requestLink({
      label,
      apply: (raw) => {
        const href = raw.trim()
        if (!href) return
        const at = Math.min(range.from, view.state.doc.length)
        const end = Math.min(range.to, view.state.doc.length)
        const text = view.state.sliceDoc(at, end) || label
        const insert = `[${text}](${href})`
        view.dispatch({
          changes: { from: at, to: end, insert },
          selection: { anchor: at + insert.length },
        })
        view.focus()
      },
    })
    return
  }
  if (action === 'quote') {
    const { from } = view.state.selection.main
    const line = view.state.doc.lineAt(from)
  const body = stripLeadingMarker(line.text)
    replaceCurrentLine(view, `> ${body}`)
    return
  }
  if (action === 'bullet') {
    const { from } = view.state.selection.main
    const line = view.state.doc.lineAt(from)
    replaceCurrentLine(view, `- ${stripLeadingMarker(line.text)}`)
    return
  }
  if (action === 'ordered') {
    const { from } = view.state.selection.main
    const line = view.state.doc.lineAt(from)
    replaceCurrentLine(view, `1. ${stripLeadingMarker(line.text)}`)
    return
  }
  if (action === 'task') {
    const { from } = view.state.selection.main
    const line = view.state.doc.lineAt(from)
    replaceCurrentLine(view, `- [ ] ${stripLeadingMarker(line.text)}`)
    return
  }
  if (action === 'paragraph') {
    toggleLinePrefix(view, null)
    return
  }
  if (/^h[1-6]$/.test(action)) {
    const level = Number(action.slice(1))
    const { from } = view.state.selection.main
    const line = view.state.doc.lineAt(from)
    replaceCurrentLine(view, `${'#'.repeat(level)} ${stripLeadingMarker(line.text)}`)
    return
  }
  if (action === 'codeblock') {
    const { from, to } = view.state.selection.main
    const body = view.state.sliceDoc(from, to)
    replaceSelection(view, `\n\`\`\`\n${body}\n\`\`\`\n`)
    return
  }
  if (action === 'hr') {
    const { from, to } = view.state.selection.main
    view.dispatch({
      changes: { from, to, insert: '\n\n---\n\n' },
      selection: { anchor: from + 5 },
    })
    view.focus()
    return
  }
  if (action === 'table') {
    const snippet =
      '\n| 列 1 | 列 2 | 列 3 |\n| --- | --- | --- |\n|  |  |  |\n'
    replaceSelection(view, snippet)
    return
  }
  if (action === 'mermaid') {
    const preset = DIAGRAM_PRESETS[0]
    const snippet = `\n\`\`\`mermaid\n${preset.code}\n\`\`\`\n`
    replaceSelection(view, snippet)
    return
  }
  if (action === 'math-block') {
    replaceSelection(view, '\n```latex\nE = mc^2\n```\n')
    return
  }
  if (action === 'math-inline') {
    wrapInline(view, '$', '$', 'x')
    return
  }
  if (action === 'image') {
    toast('请用拖放或截图插入图片')
    return
  }

  view.focus()
}