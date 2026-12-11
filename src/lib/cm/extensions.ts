import type { MutableRefObject } from 'react'
import type { Extension } from '@codemirror/state'
import { EditorState } from '@codemirror/state'
import {
  EditorView,
  drawSelection,
  highlightActiveLine,
  highlightActiveLineGutter,
  lineNumbers,
  keymap,
} from '@codemirror/view'
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands'
import { markdown, markdownLanguage } from '@codemirror/lang-markdown'
import {
  bracketMatching,
  defaultHighlightStyle,
  indentOnInput,
  syntaxHighlighting,
} from '@codemirror/language'
import { languages } from '@codemirror/language-data'

export interface MarkdownEditorBundleOptions {
  mode: 'source'
  readOnly: boolean
  applyingExternalRef: MutableRefObject<boolean>
  onDocChange: (next: string) => void
  extraExtensions?: Extension[]
}

/** 源码模式 CodeMirror：Markdown + 行号，变更回写文档字符串 */
export function createMarkdownEditorBundle(options: MarkdownEditorBundleOptions) {
  const extensions: Extension[] = [
    history(),
    drawSelection(),
    lineNumbers(),
    highlightActiveLineGutter(),
    highlightActiveLine(),
    bracketMatching(),
    indentOnInput(),
    syntaxHighlighting(defaultHighlightStyle, { fallback: true }),
    markdown({ base: markdownLanguage, codeLanguages: languages }),
    EditorView.lineWrapping,
    EditorState.readOnly.of(options.readOnly),
    EditorView.updateListener.of((update) => {
      if (!update.docChanged) return
      if (options.applyingExternalRef.current) return
      options.onDocChange(update.state.doc.toString())
    }),
    keymap.of([...defaultKeymap, ...historyKeymap, indentWithTab]),
    ...(options.extraExtensions ?? []),
  ]
  return { extensions }
}