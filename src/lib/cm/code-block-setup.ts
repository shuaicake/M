/** 正文代码块 CM：高亮 + 补全 + 常用编辑；补全外观由 editor.css 跟纸墨主题对齐 */
import { autocompletion, closeBrackets, closeBracketsKeymap, completionKeymap } from '@codemirror/autocomplete'
import { defaultKeymap, indentWithTab } from '@codemirror/commands'
import { bracketMatching, defaultHighlightStyle, indentOnInput, syntaxHighlighting } from '@codemirror/language'
import { searchKeymap } from '@codemirror/search'
import type { Extension } from '@codemirror/state'
import { EditorState, Prec } from '@codemirror/state'
import { drawSelection, dropCursor, EditorView, highlightSpecialChars, keymap, ViewPlugin } from '@codemirror/view'
import type { EditorView as ProseEditorView } from '@milkdown/kit/prose/view'
import { AllSelection } from '@milkdown/kit/prose/state'

let proseViewGetter: (() => ProseEditorView | null) | null = null

/** 块内 Mod+A 的第二级要选全文，得拿到外层 ProseMirror 视图 */
export function setWeftProseViewGetter(getter: (() => ProseEditorView | null) | null) {
  proseViewGetter = getter
}

function getWeftProseView(): ProseEditorView | null {
  try {
    return proseViewGetter?.() ?? null
  } catch {
    return null
  }
}

/** 压过 @codemirror/autocomplete 默认 ul{ min-width:250px } */
const weftCompletionShellTheme = EditorView.theme({
  '.cm-tooltip.cm-tooltip-autocomplete.weft-cm-completion': {
    minWidth: '0',
    width: 'fit-content',
    maxWidth: 'min(16rem, 92vw)',
    padding: '2px 3px',
  },
  '.cm-tooltip-autocomplete.weft-cm-completion > ul': {
    minWidth: '0',
    width: 'fit-content',
    maxWidth: 'min(16rem, 92vw)',
    margin: '0',
    padding: '0',
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'flex-start',
  },
  '.cm-tooltip-autocomplete.weft-cm-completion > ul > li': {
    width: 'fit-content',
    maxWidth: '100%',
    padding: '3px 7px',
    margin: '0',
  },
})

/**
 * 块内不再保留 CodeMirror 自己的撤销栈：CM 的改动会同步进 ProseMirror 历史，
 * 两套历史并存时撤销会在「上一步 / 最后一步」之间来回跳。
 * 撤销 / 重做统一由正文历史负责（WysiwygEditor 的 keydown 捕获 + 菜单动作）。
 */

/** 块内 Mod+A 只选当前 CM 文档，不交给外层 PM（否则会选中全部代码块）；块内已全选时再按一次升为全文 */
const weftCodeBlockSelectAll = Prec.highest(
  keymap.of([
    {
      key: 'Mod-a',
      run: (view) => {
        const length = view.state.doc.length
        const main = view.state.selection.main
        const prose = length > 0 && main.from === 0 && main.to === length ? getWeftProseView() : null
        if (prose) {
          prose.dispatch(prose.state.tr.setSelection(new AllSelection(prose.state.doc)))
          // PM 只在自己持有焦点时才把选区写到 DOM。不把焦点交回正文的话，
          // 全选只停在模型里：画面仍只高亮代码块，Ctrl+C 也还是只复制代码块。
          prose.focus()
          return true
        }
        view.dispatch({
          selection: { anchor: 0, head: length },
        })
        return true
      },
    },
  ])
)

/**
 * 内嵌浏览器面板里 document 常拿不到焦点，CM 的 hasFocus 就一直是 false：
 * 不加 .cm-focused → 自绘光标不显示，换行 / 移动光标后光标层也不再重绘，
 * 于是新的一行上完全没有光标。只要 contentDOM 确实是 activeElement，就按已聚焦处理。
 */
const weftFocusState = ViewPlugin.fromClass(
  class {
    constructor(view: EditorView) {
      const base = Object.getOwnPropertyDescriptor(EditorView.prototype, 'hasFocus')
      Object.defineProperty(view, 'hasFocus', {
        configurable: true,
        get(this: EditorView) {
          if (this.contentDOM.ownerDocument.activeElement === this.contentDOM) return true
          return base?.get ? base.get.call(this) : false
        },
      })
    }
  }
)

/**
 * CM 给光标写的是小数像素（行尾常见 left: 116.812px），浏览器会抗锯齿摊开，
 * 同一根 2px 光标在空行（left: 0）和行尾看起来粗细不一致。对齐到设备像素网格。
 */
const weftSnapCursor = ViewPlugin.fromClass(
  class {
    private readonly observer: MutationObserver

    constructor(private readonly view: EditorView) {
      this.observer = new MutationObserver(() => this.snap())
      this.observer.observe(view.dom, {
        subtree: true,
        childList: true,
        attributes: true,
        attributeFilter: ['style'],
      })
      this.snap()
    }

    destroy() {
      this.observer.disconnect()
    }

    private snap() {
      const dpr = window.devicePixelRatio || 1
      const snap = (value: number) => `${Math.round(value * dpr) / dpr}px`
      for (const el of this.view.dom.querySelectorAll<HTMLElement>('.cm-cursor, .cm-dropCursor')) {
        for (const prop of ['left', 'top'] as const) {
          const value = Number.parseFloat(el.style[prop])
          if (!Number.isFinite(value)) continue
          const next = snap(value)
          if (el.style[prop] !== next) el.style[prop] = next
        }
      }
    }
  }
)

export function weftCodeBlockSetup(theme: Extension): Extension[] {
  return [
    weftFocusState,
    weftSnapCursor,
    weftCodeBlockSelectAll,
    highlightSpecialChars(),
    drawSelection(),
    dropCursor(),
    EditorState.allowMultipleSelections.of(true),
    indentOnInput(),
    syntaxHighlighting(defaultHighlightStyle, { fallback: true }),
    bracketMatching(),
    closeBrackets(),
    autocompletion({
      icons: false,
      tooltipClass: () => 'weft-cm-completion',
    }),
    keymap.of([
      ...closeBracketsKeymap,
      ...completionKeymap,
      ...defaultKeymap,
      // searchKeymap 里的 Mod-f（打开 CM 自带搜索面板）要去掉：光标在代码块里按 Ctrl+F 时，
      // 应该统一走外层文档查找条（FindBar），不然会和 CM 自己的搜索面板同时弹出来。
      ...searchKeymap.filter((binding) => binding.key !== 'Mod-f'),
      indentWithTab,
    ]),
    theme,
    weftCompletionShellTheme,
  ]
}