import type { EditorView } from '@milkdown/kit/prose/view'
import { findRegExp, isWordChar, type FindOptions } from './find'

const views = new Map<string, EditorView>()

export function registerProseView(path: string, view: EditorView) {
  views.set(path, view)
}

export function unregisterProseView(path: string, view: EditorView) {
  if (views.get(path) === view) views.delete(path)
}

export function getProseView(path: string | null | undefined): EditorView | null {
  if (!path) return null
  return views.get(path) ?? null
}

export interface ProseReplaceOptions extends FindOptions {
  /** 选区内替换（PM 位置） */
  scope?: { from: number; to: number } | null
}

/** 在 ProseMirror 文档里按纯文本/正则替换；默认不区分大小写，与查找一致 */
export function replaceInProse(
  view: EditorView,
  needle: string,
  replacement: string,
  all: boolean,
  anchorPos?: number | null,
  options: ProseReplaceOptions = {},
): number {
  const plain = !options.regexp
  const pattern = plain ? (options.caseSensitive ? needle.trim() : needle.trim().toLowerCase()) : needle
  if (!pattern) return 0
  const regex = plain ? null : findRegExp(needle, options)
  if (!plain && !regex) return 0
  const matches: Array<{ from: number; to: number; insert: string }> = []
  view.state.doc.descendants((node, pos) => {
    if (!node.isText || !node.text) return
    const nodeStart = pos
    const text = node.text
    const source = options.caseSensitive ? text : text.toLowerCase()
    const scope = options.scope
    const minIndex = scope ? Math.max(0, scope.from - nodeStart) : 0
    const maxIndex = scope ? Math.min(text.length, scope.to - nodeStart) : text.length
    if (maxIndex <= minIndex) return
    const add = (start: number, end: number, insert: string) => {
      if (start < minIndex || end > maxIndex) return
      if (options.wholeWord && (isWordChar(text[start - 1]) || isWordChar(text[end]))) return
      matches.push({ from: nodeStart + start, to: nodeStart + end, insert })
    }
    if (plain) {
      let at = source.indexOf(pattern, minIndex)
      while (at >= 0 && at + pattern.length <= maxIndex) {
        add(at, at + pattern.length, replacement)
        at = source.indexOf(pattern, at + pattern.length)
      }
      return
    }
    const re = regex!
    re.lastIndex = 0
    let match: RegExpExecArray | null
    while ((match = re.exec(text))) {
      if (!match[0]) {
        re.lastIndex += 1
        continue
      }
      const insert = replacement.replace(/\$(\d+)/g, (_, index) => match![Number(index)] ?? '')
      add(match.index, match.index + match[0].length, insert)
    }
  })
  if (!matches.length) return 0
  const targets = all
    ? matches
    : [matches.find((item) => item.from >= (anchorPos ?? view.state.selection.from)) ?? matches[0]]
  let tr = view.state.tr
  for (const target of [...targets].sort((a, b) => b.from - a.from)) {
    if (target.insert) {
      tr = tr.replaceWith(target.from, target.to, view.state.schema.text(target.insert))
    } else {
      tr = tr.delete(target.from, target.to)
    }
  }
  view.dispatch(tr)
  return targets.length
}
