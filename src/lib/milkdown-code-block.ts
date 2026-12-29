/**
 * 正文编辑器里「代码块」用到的 CodeMirror 配置与 DOM 小工具：
 * 语言列表（含 shell 补丁）、代码块主题、Ctrl+/ 注释切换、语言占位与折叠按钮同步。
 * 从 WysiwygEditor.tsx 拆出，降低主组件体积。
 */
import { Crepe } from '@milkdown/crepe'
import { setCodeMirrorTheme } from '@milkdown/crepe/feature/code-mirror'
import { toggleComment } from '@codemirror/commands'
import { EditorView, keymap } from '@codemirror/view'
import { Compartment, EditorState, Prec, type Extension } from '@codemirror/state'
import {
  LanguageDescription,
  LanguageSupport,
  StreamLanguage,
  language as languageFacet,
  syntaxHighlighting,
} from '@codemirror/language'
import { tags as highlightTags } from '@lezer/highlight'
import type { EditorView as ProseEditorView } from '@milkdown/kit/prose/view'
import { codeBlockConfig } from '@milkdown/kit/component/code-block'
import { mCodeBlockSetup } from './cm/code-block-setup'
import { mermaidLanguage } from './cm/mermaid-lang'
import { codeHighlight } from './code-highlight'
import { blockPosByIdentity } from './milkdown-block-handle'
import { codeFoldKey } from './prose-code-fold'

/** 语言名（小写）→ 别名。选择器只看按钮上的名字，别名要靠这张表补上 */
const languageAliasIndex = new Map<string, string[]>()

function rememberLanguageAliases(languages: LanguageDescription[]) {
  languageAliasIndex.clear()
  for (const lang of languages) {
    languageAliasIndex.set(
      lang.name.toLowerCase(),
      lang.alias.map((alias) => alias.toLowerCase())
    )
  }
}

/** 按名称、单词或别名的开头匹配，避免 bas 命中 WebAssembly 这种夹在单词中间的片段 */
export function languageNameMatches(name: string, query: string) {
  const q = query.trim().toLowerCase()
  if (!q) return true
  const raw = name.trim()
  const n = raw.toLowerCase()
  if (n.startsWith(q)) return true
  const tokens = raw
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean)
  if (tokens.some((part) => part.startsWith(q))) return true
  const aliases = languageAliasIndex.get(n) ?? []
  return aliases.some((alias) => alias.startsWith(q))
}

/** shell 模式自己不带 token 表，不补上的话 keyword/string 都落不成颜色，整段看起来像没高亮 */
const shellTokenTable = {
  atom: highlightTags.bool,
  keyword: highlightTags.keyword,
  builtin: highlightTags.standard(highlightTags.variableName),
  number: highlightTags.number,
  string: highlightTags.string,
  comment: highlightTags.comment,
  operator: highlightTags.operator,
  attribute: highlightTags.attributeName,
  def: highlightTags.definition(highlightTags.variableName),
  quote: highlightTags.string,
  meta: highlightTags.meta,
}

let shellSupportPromise: Promise<LanguageSupport> | null = null

function loadShellSupport() {
  if (shellSupportPromise) return shellSupportPromise
  shellSupportPromise = import('@codemirror/legacy-modes/mode/shell')
    .then((mode) => {
      const base = mode.shell
      return new LanguageSupport(
        StreamLanguage.define({
          name: base.name,
          startState: base.startState,
          token: base.token,
          blankLine: base.blankLine,
          copyState: base.copyState,
          indent: base.indent,
          languageData: base.languageData,
          tokenTable: shellTokenTable,
        })
      )
    })
    .catch((err: unknown) => {
      shellSupportPromise = null
      throw err
    })
  return shellSupportPromise
}

let editorLanguagesPromise: Promise<LanguageDescription[]> | null = null

/** 语言包列表（只加载一次）：结果缓存，多个编辑器实例 / 多次调用共享同一个 promise。 */
export function loadEditorLanguages(): Promise<LanguageDescription[]> {
  if (editorLanguagesPromise) return editorLanguagesPromise
  editorLanguagesPromise = import('@codemirror/language-data')
    .then((mod) => {
      const bash = LanguageDescription.of({
        name: 'Bash',
        alias: ['bash', 'sh', 'shell', 'zsh'],
        extensions: ['sh', 'bash', 'zsh'],
        load: loadShellSupport,
      })
      const rest = mod.languages.filter((lang) => lang.name !== 'Shell')
      const languages = [mermaidLanguage, bash, ...rest]
      rememberLanguageAliases(languages)
      // 并行预热 shell 解析器（bash 是文档里最常用的代码块语言，提前把 chunk 拉好，
      // 第一次滚动到 bash 代码块时语言已经就绪，不会先白字一瞬）。
      void loadShellSupport()
      return languages
    })
    .catch((err: unknown) => {
      editorLanguagesPromise = null
      throw err
    })
  return editorLanguagesPromise
}

/** 没有语言数据的纯文本块，Ctrl+/ 退回按 // 切换 */
function togglePlainComment(view: EditorView) {
  const { state } = view
  const { from, to } = state.selection.main
  const start = state.doc.lineAt(from).number
  const end = state.doc.lineAt(to).number
  const changes: { from: number; to?: number; insert?: string }[] = []
  for (let number = start; number <= end; number += 1) {
    const line = state.doc.line(number)
    const text = line.text
    if (!text.trim()) continue
    const indent = text.length - text.trimStart().length
    if (text.trimStart().startsWith('//')) {
      const at = line.from + indent
      const after = text[indent + 2] === ' ' ? 3 : 2
      changes.push({ from: at, to: at + after })
    } else {
      changes.push({ from: line.from + indent, insert: '// ' })
    }
  }
  if (!changes.length) return false
  view.dispatch({ changes })
  return true
}

/** 代码块 Ctrl+/：有语言数据按语言注释，没有就按 // */
export function toggleCodeComment(view: EditorView) {
  return toggleComment(view) || togglePlainComment(view)
}

/** 代码块里的 CodeMirror 主题：跟正文共用纸墨配色，替换掉 Crepe 默认的 oneDark */
export const codeBlockTheme = EditorView.theme({
  '&': { backgroundColor: 'transparent', color: 'var(--code-fg)' },
  '.cm-scroller': { fontFamily: 'var(--font-mono)', lineHeight: '1.72' },
  '.cm-content': {
    caretColor: 'var(--accent)',
    padding: '0',
    minHeight: '1.72em',
    textAlign: 'left',
  },
  '.cm-line': { padding: '0', textAlign: 'left', textDecoration: 'none' },
  '.cm-cursor, .cm-dropCursor': { borderLeftColor: 'var(--accent)' },
  '&.cm-focused .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection': {
    backgroundColor: 'var(--code-selection)',
  },
  '.cm-activeLine': { backgroundColor: 'transparent' },
  '.cm-gutters': { backgroundColor: 'transparent', color: 'var(--text-3)', border: 'none' },
  '.cm-panels': { backgroundColor: 'var(--panel-2)', color: 'var(--text)' },
  '.cm-tooltip.cm-tooltip-autocomplete': {
    minWidth: '0',
    width: 'max-content',
    maxWidth: 'min(16rem, 92vw)',
    padding: '4px 5px',
  },
  '.cm-tooltip-autocomplete > ul': {
    minWidth: '0',
    width: 'max-content',
    maxWidth: 'min(16rem, 92vw)',
  },
  '.cm-completionIcon': { display: 'none', width: '0', margin: '0', padding: '0' },
})

/**
 * 代码块「非聚焦时是静态块」：CM 默认 contenteditable=false，浏览器原生选区可以直接跨过，
 * 不会再形成外层 contenteditable 里嵌一层 contenteditable 的「可编辑岛」。
 * 只有点进块内、获得焦点时才切回可编辑，失焦再切回静态。
 */
export const mCodeBlockEditable = new Compartment()

export function setCodeBlockEditable(cm: EditorView, editable: boolean) {
  if (cm.state.facet(EditorView.editable) === editable) return
  cm.dispatch({ effects: mCodeBlockEditable.reconfigure(EditorView.editable.of(editable)) })
}

/** 取代码块里的 CodeMirror 实例；占位态（还没初始化）时顺手触发初始化再取一次 */
export function codeMirrorOfBlock(block: HTMLElement): EditorView | null {
  const find = (): EditorView | null => {
    const root = block.querySelector<HTMLElement>('.cm-editor')
    return root ? EditorView.findFromDOM(root) : null
  }
  const existing = find()
  if (existing) return existing
  const spec = (
    block as unknown as { pmViewDesc?: { spec?: { initializeCodeMirror?: () => void } } }
  ).pmViewDesc?.spec
  try {
    spec?.initializeCodeMirror?.()
  } catch {
    /* 节点视图刚建好时忽略 */
  }
  return find()
}

export function mCodeBlockExtensionPack(): Extension[] {
  return [
    mCodeBlockEditable.of(EditorView.editable.of(false)),
    ...mCodeBlockSetup(codeBlockTheme),
    syntaxHighlighting(codeHighlight, { fallback: false }),
    EditorState.tabSize.of(2),
    Prec.highest(keymap.of([{ key: 'Mod-/', run: toggleCodeComment }])),
  ]
}

/** Crepe 构造里 lodash defaultsDeep 会把 theme 数组合并进默认 oneDark；须在 create 之后调用 */
export function applyMCodeBlockMirrorTheme(crepe: Crepe) {
  const pack = () => mCodeBlockExtensionPack()
  crepe.editor.action(setCodeMirrorTheme(codeBlockTheme))
  crepe.editor.action((ctx) => {
    ctx.update(codeBlockConfig.key, (prev) => ({
      ...prev,
      extensions: pack(),
    }))
  })
}

/**
 * 语言为空时给代码块挂 data-m-lang=""：Milkdown 固定把空语言渲染成 "Text"，
 * 看起来像已经选了一种语言，这里交给 CSS 换成灰色占位。
 */
/**
 * 兜底：Milkdown 的代码块视图在「离屏回收（teardown）后重新初始化」时有个竞态 ——
 * 旧的语言加载 promise 若在重建之后才 resolve，会把 languageName 提前写回，
 * 之后重新 initializeCodeMirror 的 updateLanguage 就会因「同名早退」跳过语言加载，
 * 新 CodeMirror 实例永远没有语法高亮（表现为滚动出来的代码块白字）。
 * 这里检查已挂好 CM 但没有语言解析器的块，强制让视图重试一次语言加载。
 */
const lastReapplyAt = new WeakMap<object, number>()
const REAPPLY_COOLDOWN_MS = 1500

export function reapplyMissingCodeBlockLanguage(host: HTMLElement) {
  host.querySelectorAll<HTMLElement>('.milkdown-code-block').forEach((block) => {
    const root = block.querySelector<HTMLElement>('.cm-editor')
    if (!root) return
    const view = EditorView.findFromDOM(root)
    if (!view) return
    if (view.state.facet(languageFacet)) return
    const spec = (
      block as unknown as {
        pmViewDesc?: { spec?: { languageName?: string; updateLanguage?: () => void; node?: { attrs?: { language?: string } } } }
      }
    ).pmViewDesc?.spec
    if (!spec || typeof spec.updateLanguage !== 'function') return
    const name = spec.node?.attrs?.language
    if (!name) return
    const now = Date.now()
    const prevAt = lastReapplyAt.get(spec) ?? 0
    if (now - prevAt < REAPPLY_COOLDOWN_MS) return
    lastReapplyAt.set(spec, now)
    spec.languageName = ''
    spec.updateLanguage()
  })
}

export function syncCodeBlockLanguageLabels(host: HTMLElement) {
  reapplyMissingCodeBlockLanguage(host)
  host.querySelectorAll<HTMLElement>('.milkdown-code-block').forEach((block) => {
    const desc = (block as unknown as { pmViewDesc?: { node?: { attrs?: { language?: unknown } } } })
      .pmViewDesc
    const language = typeof desc?.node?.attrs?.language === 'string' ? desc.node.attrs.language : ''
    // 节点视图还没建好时 attr 是 undefined，也要落成 ''，否则占位样式永远不生效
    if (block.dataset.mLang !== language) block.dataset.mLang = language
  })
}

/** 代码块左上角的折叠按钮（保留语言与复制工具条，隐藏代码区域） */
export function syncCodeFoldButtons(host: HTMLElement, getView: () => ProseEditorView | null) {
  host.querySelectorAll<HTMLElement>('.milkdown-code-block').forEach((block) => {
    let button = block.querySelector<HTMLButtonElement>('.m-code-fold')
    if (!button) {
      button = document.createElement('button')
      button.type = 'button'
      button.className = 'm-code-fold'
      button.innerHTML =
        '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"/></svg>'
      button.addEventListener('mousedown', (event) => event.preventDefault())
      button.addEventListener('click', (event) => {
        event.preventDefault()
        event.stopPropagation()
        const view = getView()
        if (!view || view.isDestroyed) return
        const pos = blockPosByIdentity(view, block)
        if (pos == null) return
        const nextCollapsed = !block.classList.contains('m-code-collapsed')
        button!.classList.toggle('is-collapsed', nextCollapsed)
        button!.title = nextCollapsed ? '展开代码' : '收起代码'
        view.dispatch(view.state.tr.setMeta(codeFoldKey, pos))
      })
    }
    const collapsed = block.classList.contains('m-code-collapsed')
    block.dataset.mFoldLabel = block.dataset.mLang || '代码'
    // 箭头固定浮在代码块左上角，不进右侧工具条
    if (button.parentElement !== block) block.appendChild(button)
    button.classList.add('is-floating')
    if (button.classList.contains('is-collapsed') !== collapsed) {
      button.classList.toggle('is-collapsed', collapsed)
    }
    const title = collapsed ? '展开代码' : '收起代码'
    if (button.title !== title) button.title = title
  })
}
