import type { EditorView } from '@codemirror/view'
import { EditorView as EV } from '@codemirror/view'
import { plainText, scrollToTextBlock } from './jump'

export type GotoHeadingDetail = {
  text: string
  line?: number
  keyword?: string
}

export function gotoHeadingInCm(view: EditorView, detail: GotoHeadingDetail): boolean {
  if (!detail.line || detail.line < 1) return false
  const index = Math.min(detail.line, view.state.doc.lines)
  const line = view.state.doc.line(index)
  view.dispatch({
    selection: { anchor: line.from },
    effects: EV.scrollIntoView(line.from, { y: 'start', yMargin: 12 }),
  })
  view.focus()
  return true
}

export function gotoHeadingInPreview(
  scrollRoot: HTMLElement | null,
  body: HTMLElement | null,
  detail: GotoHeadingDetail,
  lineCount: number,
  align: 'center' | 'start' = 'center'
): boolean {
  const root = body ?? scrollRoot
  if (!root) return false
  const ratio = detail.line ? (detail.line - 1) / Math.max(1, lineCount - 1) : undefined
  return scrollToTextBlock(root, plainText(detail.text), {
    keyword: detail.keyword,
    ratio,
    align,
  })
}