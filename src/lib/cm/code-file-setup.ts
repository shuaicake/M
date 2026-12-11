/**
 * 代码文件模式的 CodeMirror 扩展包（与正文代码块共用配色 codeHighlight）。
 * 只服务 .sql/.java/.py 这类整文件编辑，不要把 Markdown 的块级插件挂进来。
 */
import {
  autocompletion,
  closeBrackets,
  closeBracketsKeymap,
  completionKeymap,
} from '@codemirror/autocomplete'
import {
  defaultKeymap,
  deleteLine,
  history,
  historyKeymap,
  indentWithTab,
  moveLineDown,
  moveLineUp,
  selectParentSyntax,
  simplifySelection,
  toggleComment,
} from '@codemirror/commands'
import {
  LanguageDescription,
  bracketMatching,
  foldGutter,
  foldKeymap,
  indentOnInput,
  indentUnit,
  syntaxHighlighting,
} from '@codemirror/language'
import { languages } from '@codemirror/language-data'
import {
  gotoLine,
  highlightSelectionMatches,
  selectNextOccurrence,
  selectSelectionMatches,
} from '@codemirror/search'
import {
  Compartment,
  EditorSelection,
  EditorState,
  RangeSetBuilder,
  StateEffect,
  StateField,
  type Extension,
} from '@codemirror/state'
import {
  Decoration,
  EditorView,
  ViewPlugin,
  crosshairCursor,
  drawSelection,
  dropCursor,
  highlightActiveLine,
  highlightActiveLineGutter,
  keymap,
  lineNumbers,
  rectangularSelection,
  type Command,
  type DecorationSet,
  type ViewUpdate,
} from '@codemirror/view'
import { codeHighlight } from '../code-highlight'

/** Sublime 的 Ctrl+Shift+L：把跨行选区拆成每行一个光标 */
const splitSelectionByLine: Command = ({ state, dispatch }) => {
  const { ranges } = state.selection
  if (ranges.length > 1) return false
  const { from, to } = ranges[0]
  if (from === to) return false
  const cursors = []
  let pos = from
  for (let guard = 0; guard < 5000; guard += 1) {
    const line = state.doc.lineAt(pos)
    cursors.push(EditorSelection.cursor(Math.min(line.from, to)))
    if (line.to >= to) break
    pos = line.to + 1
  }
  if (cursors.length < 2) return false
  dispatch(state.update({ selection: EditorSelection.create(cursors), userEvent: 'select' }))
  return true
}

/** Ctrl+Shift+D：复制选中行（多光标逐个处理） */
const duplicateLine: Command = ({ state, dispatch }) => {
  const ranges = state.selection.ranges
  const changes = []
  for (const range of ranges) {
    const startLine = state.doc.lineAt(range.from)
    const endLine = state.doc.lineAt(range.to)
    changes.push({ from: endLine.to, insert: '\n' + state.sliceDoc(startLine.from, endLine.to) })
  }
  const tr = state.update({ changes, userEvent: 'input' })
  // 光标留在复制出来的那一行对应位置
  const next = tr.state.selection.ranges.map((range, index) => {
    const source = ranges[index] ?? ranges[ranges.length - 1]
    const offset = source.head - state.doc.lineAt(source.head).from
    const line = tr.state.doc.lineAt(range.head)
    return EditorSelection.cursor(Math.min(line.from + offset, line.to))
  })
  dispatch(tr.state.update({ selection: EditorSelection.create(next) }))
  return true
}

/** Ctrl+Enter / Ctrl+Shift+Enter：下方 / 上方插入空行 */
const insertLine = (where: 'above' | 'below'): Command => ({ state, dispatch }) => {
  const range = state.selection.main
  const line = state.doc.lineAt(range.head)
  if (where === 'below') {
    dispatch(
      state.update({
        changes: { from: line.to, insert: '\n' },
        selection: { anchor: line.to + 1 },
        scrollIntoView: true,
        userEvent: 'input',
      })
    )
  } else {
    dispatch(
      state.update({
        changes: { from: line.from, insert: '\n' },
        selection: { anchor: line.from },
        scrollIntoView: true,
        userEvent: 'input',
      })
    )
  }
  return true
}

/** Ctrl+Alt+↑/↓：向上 / 向下加一个光标 */
const addCursor = (dir: -1 | 1): Command => ({ state, dispatch }) => {
  const doc = state.doc
  const added = []
  for (const range of state.selection.ranges) {
    const line = doc.lineAt(range.head)
    const targetNo = line.number + dir
    if (targetNo < 1 || targetNo > doc.lines) continue
    const target = doc.line(targetNo)
    const column = Math.min(range.head - line.from, target.length)
    added.push(EditorSelection.cursor(target.from + column))
  }
  if (!added.length) return false
  dispatch(
    state.update({
      selection: EditorSelection.create(
        [...state.selection.ranges, ...added],
        state.selection.mainIndex
      ),
      userEvent: 'select',
    })
  )
  return true
}

export const codeFileTheme = EditorView.theme({
  '&': {
    height: '100%',
    backgroundColor: 'var(--code-bg)',
    color: 'var(--text)',
    fontSize: '13.5px',
  },
  '.cm-scroller': { fontFamily: 'var(--font-mono)', lineHeight: '1.75' },
  '.cm-content': { caretColor: 'var(--accent)', padding: '10px 0' },
  '.cm-line': { padding: '0 14px 0 6px' },
  '.cm-cursor, .cm-dropCursor': { borderLeftColor: 'var(--accent)', borderLeftWidth: '2px' },
  '&.cm-focused > .cm-scroller > .cm-cursorLayer .cm-cursor': { display: 'block' },
  '&.cm-focused .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection': {
    backgroundColor: 'var(--code-selection)',
  },
  '&.cm-focused .cm-activeLine': {
    backgroundColor: 'color-mix(in srgb, var(--accent) 5%, transparent)',
  },
  '.cm-gutters': {
    backgroundColor: 'var(--bg)',
    color: 'var(--text-3)',
    border: 'none',
    borderRight: '1px solid var(--border-soft)',
    paddingLeft: '6px',
  },
  '.cm-activeLineGutter': { backgroundColor: 'transparent', color: 'var(--text-2)' },
  '.cm-foldPlaceholder': {
    backgroundColor: 'var(--panel-2)',
    border: '1px solid var(--border)',
    borderRadius: '4px',
    color: 'var(--text-2)',
    padding: '0 4px',
  },
  '.cm-panels': {
    backgroundColor: 'var(--panel-2)',
    color: 'var(--text)',
    borderColor: 'var(--border)',
  },
  '.cm-panels input, .cm-panels button': { color: 'var(--text)' },
  '.cm-searchMatch': {
    backgroundColor: 'color-mix(in srgb, var(--accent) 22%, transparent)',
    outline: '1px solid color-mix(in srgb, var(--accent) 45%, transparent)',
  },
  '.cm-searchMatch-selected': { backgroundColor: 'color-mix(in srgb, var(--accent) 40%, transparent)' },
  '.cm-tooltip': {
    backgroundColor: 'var(--panel-2)',
    border: '1px solid var(--border)',
    color: 'var(--text)',
  },
  '.cm-tooltip.cm-tooltip-autocomplete': {
    minWidth: '0',
    width: 'max-content',
    maxWidth: 'min(18rem, 92vw)',
    padding: '4px 5px',
  },
  '.cm-tooltip-autocomplete > ul': {
    minWidth: '0',
    width: 'max-content',
    maxWidth: 'min(18rem, 92vw)',
  },
  '.cm-completionIcon': { display: 'none', width: '0', margin: '0', padding: '0' },
})

const languageSlot = new Compartment()

const searchMatchMark = Decoration.mark({ class: 'cm-searchMatch' })

export interface WeftSearchSpec {
  query: string
  replace: string
  caseSensitive: boolean
  regexp: boolean
  wholeWord: boolean
  /** 查找 / 替换范围：打开查找时若有选区就取它（IDEA 的 In Selection） */
  scope: { from: number; to: number } | null
  inSelection: boolean
}

const emptySearch: WeftSearchSpec = {
  query: '',
  replace: '',
  caseSensitive: false,
  regexp: false,
  wholeWord: false,
  scope: null,
  inSelection: false,
}

export const setWeftSearch = StateEffect.define<Partial<WeftSearchSpec>>()

export const weftSearchField = StateField.define<WeftSearchSpec>({
  create: () => emptySearch,
  update(value, tr) {
    let next = value
    for (const effect of tr.effects) {
      if (effect.is(setWeftSearch)) next = { ...next, ...effect.value }
    }
    if (next.scope) {
      // 替换会改文档：范围必须跟着映射，否则「在选区内」会越用越偏
      next = {
        ...next,
        scope: {
          from: Math.max(0, tr.changes.mapPos(next.scope.from, -1)),
          to: Math.max(0, tr.changes.mapPos(next.scope.to, 1)),
        },
      }
    }
    return next
  },
})

export function buildSearchRegex(spec: WeftSearchSpec): RegExp | null {
  if (!spec.query) return null
  try {
    const source = spec.regexp ? spec.query : spec.query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    return new RegExp(source, spec.caseSensitive ? 'gu' : 'giu')
  } catch {
    return null
  }
}

export interface WeftSearchMatch {
  from: number
  to: number
  captures: string[]
}

/** 范围内的匹配；inSelection 且有 scope 时只找选区内 */
export function collectSearchMatches(
  state: EditorState,
  spec: WeftSearchSpec,
  limit = 9999
): WeftSearchMatch[] {
  const re = buildSearchRegex(spec)
  if (!re) return []
  const start = spec.inSelection && spec.scope ? Math.max(0, spec.scope.from) : 0
  const end = spec.inSelection && spec.scope ? Math.min(spec.scope.to, state.doc.length) : state.doc.length
  if (end <= start) return []
  const text = state.sliceDoc(start, end)
  const out: WeftSearchMatch[] = []
  re.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = re.exec(text)) && out.length < limit) {
    if (match[0].length === 0) {
      re.lastIndex += 1
      continue
    }
    if (spec.wholeWord) {
      const before = text[match.index - 1] ?? ''
      const after = text[match.index + match[0].length] ?? ''
      if (/[\w$]/.test(before) || /[\w$]/.test(after)) continue
    }
    out.push({
      from: start + match.index,
      to: start + match.index + match[0].length,
      captures: match.slice(1),
    })
  }
  return out
}

/** 替换串里的 $1 / $2 展开成捕获组 */
export function applyReplacement(template: string, captures: string[]): string {
  if (!template.includes('$')) return template
  return template.replace(/\$(\d+)/g, (_all, index: string) => captures[Number(index) - 1] ?? '')
}

function buildSearchDecorations(view: EditorView): DecorationSet {
  const spec = view.state.field(weftSearchField, false)
  if (!spec || !spec.query) return Decoration.none
  const re = buildSearchRegex(spec)
  if (!re) return Decoration.none
  const scope = spec.inSelection && spec.scope ? spec.scope : null
  const builder = new RangeSetBuilder<Decoration>()
  for (const visible of view.visibleRanges) {
    const from = scope ? Math.max(visible.from, scope.from) : visible.from
    const to = scope ? Math.min(visible.to, scope.to) : visible.to
    if (to <= from) continue
    const text = view.state.sliceDoc(from, to)
    re.lastIndex = 0
    let match: RegExpExecArray | null
    let guard = 0
    while ((match = re.exec(text)) && guard < 400) {
      guard += 1
      if (match[0].length === 0) {
        re.lastIndex += 1
        continue
      }
      if (spec.wholeWord) {
        const before = text[match.index - 1] ?? ''
        const after = text[match.index + match[0].length] ?? ''
        if (/[\w$]/.test(before) || /[\w$]/.test(after)) continue
      }
      builder.add(from + match.index, from + match.index + match[0].length, searchMatchMark)
    }
  }
  return builder.finish()
}

const weftSearchHighlight = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet
    constructor(view: EditorView) {
      this.decorations = buildSearchDecorations(view)
    }
    update(update: ViewUpdate) {
      const a = update.startState.field(weftSearchField, false)
      const b = update.state.field(weftSearchField, false)
      const changed =
        a?.query !== b?.query ||
        a?.caseSensitive !== b?.caseSensitive ||
        a?.regexp !== b?.regexp ||
        a?.wholeWord !== b?.wholeWord ||
        a?.inSelection !== b?.inSelection ||
        a?.scope?.from !== b?.scope?.from ||
        a?.scope?.to !== b?.scope?.to
      if (update.docChanged || update.viewportChanged || changed) {
        this.decorations = buildSearchDecorations(update.view)
      }
    }
  },
  { decorations: (value) => value.decorations }
)

/** 按文件名匹配语言包并异步装载；返回语言显示名（纯文本返回空） */
export async function loadCodeLanguage(view: EditorView, filename: string): Promise<string> {
  const desc = LanguageDescription.matchFilename(languages, filename)
  if (!desc) {
    view.dispatch({ effects: languageSlot.reconfigure([]) })
    return ''
  }
  try {
    const support = await desc.load()
    if (!view.dom.isConnected) return desc.name
    view.dispatch({ effects: languageSlot.reconfigure(support) })
    return desc.name
  } catch {
    return ''
  }
}

export function codeFileExtensions(): Extension[] {
  return [
    lineNumbers(),
    foldGutter({ openText: '▾', closedText: '▸' }),
    drawSelection(),
    dropCursor(),
    highlightActiveLine(),
    highlightActiveLineGutter(),
    highlightSelectionMatches(),
    rectangularSelection(),
    crosshairCursor(),
    indentOnInput(),
    bracketMatching(),
    closeBrackets(),
    history(),
    autocompletion({ activateOnTyping: true, icons: false }),
    // 查找 / 替换状态（含「在选区内」范围）由 weftSearchField 管理，高亮由自绘插件画
    weftSearchField,
    weftSearchHighlight,
    syntaxHighlighting(codeHighlight, { fallback: false }),
    EditorState.tabSize.of(2),
    indentUnit.of('  '),
    keymap.of([
      { key: 'Mod-d', run: selectNextOccurrence },
      { key: 'Mod-Shift-d', run: duplicateLine },
      { key: 'Mod-Shift-l', run: splitSelectionByLine },
      { key: 'Alt-F3', run: selectSelectionMatches },
      { key: 'Mod-g', run: gotoLine },
      { key: 'Mod-/', run: toggleComment },
      { key: 'Alt-ArrowUp', run: moveLineUp },
      { key: 'Alt-ArrowDown', run: moveLineDown },
      { key: 'Ctrl-Shift-ArrowUp', run: moveLineUp },
      { key: 'Ctrl-Shift-ArrowDown', run: moveLineDown },
      { key: 'Mod-y', run: deleteLine },
      { key: 'Ctrl-Shift-k', run: deleteLine },
      { key: 'Ctrl-Enter', run: insertLine('below') },
      { key: 'Ctrl-Shift-Enter', run: insertLine('above') },
      { key: 'Ctrl-Alt-ArrowUp', run: addCursor(-1) },
      { key: 'Ctrl-Alt-ArrowDown', run: addCursor(1) },
      { key: 'Shift-Alt-ArrowRight', run: selectParentSyntax },
      { key: 'Shift-Alt-ArrowLeft', run: simplifySelection },
      ...closeBracketsKeymap,
      ...completionKeymap,
      ...historyKeymap,
      ...foldKeymap,
      ...defaultKeymap,
      indentWithTab,
    ]),
    languageSlot.of([]),
    codeFileTheme,
  ]
}
