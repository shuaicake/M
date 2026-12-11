import { useEffect, useRef, useState } from 'react'
import { EditorState, Transaction } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import { foldEffect, foldable, foldedRanges } from '@codemirror/language'
import {
  applyReplacement,
  collectSearchMatches,
  codeFileExtensions,
  loadCodeLanguage,
  setWeftSearch,
  weftSearchField,
} from '../lib/cm/code-file-setup'
import { setCodeEditorStatus } from '../lib/code-editor-status'
import { registerCodeEditor, unregisterCodeEditor } from '../lib/code-editor-registry'
import { matchesAction } from '../lib/keymap'
import { useWeft } from '../store'
import { Icon } from './Icons'

const scrollMemory = new Map<string, number>()

/** 折叠状态按文件持久化（行号），重开文件时自动还原 */
const FOLD_STORE_KEY = 'weft:folded-lines'

function loadFoldStore(): Record<string, number[]> {
  try {
    const raw = localStorage.getItem(FOLD_STORE_KEY)
    const parsed = raw ? JSON.parse(raw) : null
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, number[]>) : {}
  } catch {
    return {}
  }
}

function persistFoldStore(store: Record<string, number[]>) {
  try {
    localStorage.setItem(FOLD_STORE_KEY, JSON.stringify(store))
  } catch {
    /* 超配额时放弃持久化 */
  }
}

function restoreFolds(view: EditorView, path: string) {
  const lines = loadFoldStore()[path]
  if (!lines || !lines.length) return
  const effects = []
  for (const lineNo of lines) {
    if (lineNo < 1 || lineNo > view.state.doc.lines) continue
    const line = view.state.doc.line(lineNo)
    const range = foldable(view.state, line.from, line.to)
    if (range) effects.push(foldEffect.of(range))
  }
  if (effects.length) view.dispatch({ effects })
}

function storeFolds(view: EditorView, path: string) {
  const store = loadFoldStore()
  const lines: number[] = []
  foldedRanges(view.state).between(0, view.state.doc.length, (from) => {
    lines.push(view.state.doc.lineAt(from).number)
  })
  if (lines.length) store[path] = lines
  else delete store[path]
  persistFoldStore(store)
}

interface Props {
  path: string
  content: string
  active?: boolean
  onChange: (next: string) => void
}

export function CodeFileEditor({ path, content, active = true, onChange }: Props) {
  const hostRef = useRef<HTMLDivElement>(null)
  const viewRef = useRef<EditorView | null>(null)
  const onChangeRef = useRef(onChange)
  onChangeRef.current = onChange
  const lastEmitted = useRef(content)
  const languageRef = useRef('')
  const activeRef = useRef(active)
  activeRef.current = active

  const reportStatus = (view: EditorView) => {
    if (!activeRef.current) return
    const head = view.state.selection.main.head
    const line = view.state.doc.lineAt(head)
    setCodeEditorStatus({
      path,
      language: languageRef.current,
      line: line.number,
      col: head - line.from + 1,
    })
  }

  // 自绘查找条：Ctrl+F 查找、Ctrl+R 替换；开关与关键词状态和 Markdown 共享（store）
  const [findOpen, setFindOpen] = useState(false)
  const query = useWeft((state) => state.findQuery)
  const setQuery = useWeft((state) => state.setFindQuery)
  const replaceText = useWeft((state) => state.findReplaceText)
  const setReplaceText = useWeft((state) => state.setFindReplaceText)
  const showReplace = useWeft((state) => state.findReplace)
  const setShowReplace = useWeft((state) => state.setFindReplace)
  const findOptions = useWeft((state) => state.findOptions)
  const setFindOptions = useWeft((state) => state.setFindOptions)
  const { caseSensitive, regexp, wholeWord } = findOptions
  const [hasScope, setHasScope] = useState(false)
  const [inSelection, setInSelection] = useState(false)
  const [matchCount, setMatchCount] = useState(0)
  const [matchIndex, setMatchIndex] = useState(0)
  const queryInputRef = useRef<HTMLInputElement>(null)
  const findStateRef = useRef({ open: false })
  findStateRef.current = { open: findOpen }

  const syncMatchStats = (view: EditorView) => {
    const spec = view.state.field(weftSearchField, false)
    const matches = spec ? collectSearchMatches(view.state, spec) : []
    setMatchCount(matches.length)
    const sel = view.state.selection.main
    const index = matches.findIndex((match) => match.from === sel.from && match.to === sel.to)
    setMatchIndex(index >= 0 ? index : 0)
  }

  const closeFind = () => {
    setFindOpen(false)
    const view = viewRef.current
    if (view) {
      view.dispatch({
        effects: setWeftSearch.of({ query: '', inSelection: false, scope: null }),
      })
      view.focus()
    }
    setHasScope(false)
    setInSelection(false)
  }

  const stepMatch = (dir: 1 | -1) => {
    const view = viewRef.current
    if (!view) return
    const spec = view.state.field(weftSearchField, false)
    const matches = spec ? collectSearchMatches(view.state, spec) : []
    if (!matches.length) return
    const sel = view.state.selection.main
    const exact = matches.findIndex((m) => m.from === sel.from && m.to === sel.to)
    let target: (typeof matches)[number]
    if (dir > 0) {
      const startFrom = exact >= 0 ? matches[exact].to : sel.head
      target = matches.find((m) => m.from >= startFrom) ?? matches[0]
    } else {
      const startTo = exact >= 0 ? matches[exact].from : sel.head
      const before = matches.filter((m) => m.to <= startTo)
      target = before.length ? before[before.length - 1] : matches[matches.length - 1]
    }
    view.dispatch({
      selection: { anchor: target.from, head: target.to },
      effects: EditorView.scrollIntoView(target.from, { y: 'center' }),
    })
    queryInputRef.current?.focus()
  }

  const runReplace = (all: boolean) => {
    const view = viewRef.current
    if (!view) return
    const spec = view.state.field(weftSearchField, false)
    if (!spec) return
    const matches = collectSearchMatches(view.state, spec)
    if (!matches.length) return
    if (all) {
      view.dispatch({
        changes: matches.map((m) => ({
          from: m.from,
          to: m.to,
          insert: applyReplacement(spec.replace, m.captures),
        })),
        userEvent: 'input',
      })
    } else {
      const sel = view.state.selection.main
      const target =
        matches.find((m) => m.from === sel.from && m.to === sel.to) ??
        matches.find((m) => m.from >= sel.head)
      if (!target) return
      const text = applyReplacement(spec.replace, target.captures)
      view.dispatch({
        changes: { from: target.from, to: target.to, insert: text },
        selection: { anchor: target.from + text.length },
        userEvent: 'input',
      })
    }
    syncMatchStats(view)
    queryInputRef.current?.focus()
  }

  const openFind = (withReplace: boolean) => {
    const view = viewRef.current
    if (!view) return
    const state = useWeft.getState()
    // 新开一轮时清空关键词/替换文本（选中文本会随后带入）；已开着时只切换形态
    if (!findStateRef.current.open) {
      state.setFindQuery('')
      state.setFindReplaceText('')
    }
    setShowReplace(withReplace)
    const sel = view.state.selection.main
    const selected = sel.to > sel.from
    const picked = selected ? view.state.sliceDoc(sel.from, sel.to) : ''
    if (picked && !picked.includes('\n')) setQuery(picked)
    // Ctrl+R 带选区：替换默认只作用选区；Ctrl+F 只带入关键词
    setHasScope(selected)
    setInSelection(selected && withReplace)
    setFindOpen(true)
    view.dispatch({
      effects: setWeftSearch.of({
        scope: selected ? { from: sel.from, to: sel.to } : null,
        inSelection: selected && withReplace,
      }),
    })
    window.setTimeout(() => {
      queryInputRef.current?.focus()
      queryInputRef.current?.select()
    }, 0)
  }

  useEffect(() => {
    const host = hostRef.current
    if (!host) return
    let disposed = false
    if (viewRef.current) {
      viewRef.current.destroy()
      viewRef.current = null
    }

    const view = new EditorView({
      parent: host,
      state: EditorState.create({
        doc: content,
        extensions: [
          ...codeFileExtensions(),
          EditorView.updateListener.of((update) => {
            if (update.docChanged) {
              const text = update.state.doc.toString()
              lastEmitted.current = text
              onChangeRef.current(text)
            }
            if (findStateRef.current.open && (update.docChanged || update.selectionSet)) {
              syncMatchStats(update.view)
            }
            if (update.docChanged || update.selectionSet) reportStatus(update.view)
          }),
        ],
      }),
    })
    viewRef.current = view
    registerCodeEditor(path, view)
    reportStatus(view)

    void loadCodeLanguage(view, path).then((name) => {
      if (disposed || !view.dom.isConnected) return
      languageRef.current = name
      reportStatus(view)
      // 折叠需要语言解析出的可折叠范围，等语言加载完再还原
      restoreFolds(view, path)
    })

    const saved = scrollMemory.get(path)
    if (saved) window.requestAnimationFrame(() => { view.scrollDOM.scrollTop = saved })
    view.focus()

    // 捕获阶段接管查找快捷键：快捷键可在设置里改；F3 上下一个
    const onKeyDown = (event: KeyboardEvent) => {
      if (!activeRef.current) return
      const settings = useWeft.getState().settings
      const wantFind = matchesAction(settings, event, 'find')
      const wantReplace = matchesAction(settings, event, 'replace')
      if (wantFind || wantReplace) {
        const target = event.target as HTMLElement | null
        if (target?.closest('input, textarea')) return
        event.preventDefault()
        event.stopPropagation()
        openFind(wantReplace)
        return
      }
      if (matchesAction(settings, event, 'findNext') || matchesAction(settings, event, 'findPrev')) {
        event.preventDefault()
        event.stopPropagation()
        const dir = matchesAction(settings, event, 'findPrev') ? -1 : 1
        if (findStateRef.current.open) {
          stepMatch(dir)
        } else {
          openFind(false)
          window.setTimeout(() => stepMatch(dir), 120)
        }
      }
    }
    document.addEventListener('keydown', onKeyDown, true)

    return () => {
      disposed = true
      document.removeEventListener('keydown', onKeyDown, true)
      scrollMemory.set(path, view.scrollDOM.scrollTop)
      storeFolds(view, path)
      unregisterCodeEditor(path, view)
      viewRef.current = null
      if (activeRef.current) setCodeEditorStatus(null)
      view.destroy()
    }
    // key={path} 保证换文件即重建
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [path])

  // 外部改动（磁盘重载 / 分屏同步）：整篇替换，不进撤销栈
  useEffect(() => {
    const view = viewRef.current
    if (!view) return
    const currentText = view.state.doc.toString()
    if (currentText === content || content === lastEmitted.current) return
    const head = view.state.selection.main.head
    view.dispatch({
      changes: { from: 0, to: currentText.length, insert: content },
      selection: { anchor: Math.min(head, content.length) },
      annotations: Transaction.addToHistory.of(false),
    })
    lastEmitted.current = content
  }, [content])

  // 窗格获得焦点时补报一次状态（切换窗格不产生选区变化）
  useEffect(() => {
    const view = viewRef.current
    if (view) reportStatus(view)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active])

  // 查找词 / 选项变化 → 同步进 CM 的查找状态并刷新数量
  useEffect(() => {
    const view = viewRef.current
    if (!view) return
    if (!findOpen) return
    view.dispatch({
      effects: setWeftSearch.of({
        query,
        replace: replaceText,
        caseSensitive,
        regexp,
        wholeWord,
        inSelection,
      }),
    })
    syncMatchStats(view)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [findOpen, query, replaceText, caseSensitive, regexp, wholeWord, inSelection])

  return (
    <div className={`code-file${findOpen ? ' is-find-open' : ''}`}>
      {findOpen ? (
        <div className="code-find" onMouseDown={(event) => event.stopPropagation()}>
          <div className="code-find__row">
            <div className="code-find__field">
              <span className="code-find__lead">
                <Icon name="search" size={13} />
              </span>
              <input
                ref={queryInputRef}
                value={query}
                placeholder="查找"
                spellCheck={false}
                onChange={(event) => setQuery(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') {
                    event.preventDefault()
                    stepMatch(event.shiftKey ? -1 : 1)
                  } else if (event.key === 'Escape') {
                    event.preventDefault()
                    closeFind()
                  }
                }}
              />
              <span className="code-find__count">
                {query ? (matchCount ? `${matchIndex + 1} / ${matchCount}` : '0 / 0') : ''}
              </span>
            </div>
            <div className="code-find__toggles">
              <button
                type="button"
                className={caseSensitive ? 'is-on' : ''}
                title="区分大小写"
                onClick={() => setFindOptions({ caseSensitive: !caseSensitive })}
              >
                Aa
              </button>
              <button
                type="button"
                className={regexp ? 'is-on' : ''}
                title="正则表达式（替换串支持 $1）"
                onClick={() => setFindOptions({ regexp: !regexp })}
              >
                .*
              </button>
              <button
                type="button"
                className={wholeWord ? 'is-on' : ''}
                title="全词匹配"
                onClick={() => setFindOptions({ wholeWord: !wholeWord })}
              >
                词
              </button>
              {hasScope ? (
                <button
                  type="button"
                  className={`code-find__scope${inSelection ? ' is-on' : ''}`}
                  title="只在选区内查找 / 替换"
                  onClick={() => setInSelection((value) => !value)}
                >
                  选区内
                </button>
              ) : null}
            </div>
            <div className="code-find__nav">
              <button type="button" title="上一个（Shift+Enter）" onClick={() => stepMatch(-1)}>
                <span className="code-find__chev is-up">
                  <Icon name="chevron" size={12} />
                </span>
              </button>
              <button type="button" title="下一个（Enter）" onClick={() => stepMatch(1)}>
                <span className="code-find__chev is-down">
                  <Icon name="chevron" size={12} />
                </span>
              </button>
              <button
                type="button"
                className={showReplace ? 'is-on' : ''}
                title="替换"
                onClick={() => setShowReplace(!showReplace)}
              >
                <Icon name="edit" size={12} />
              </button>
              <button type="button" title="关闭（Esc）" onClick={closeFind}>
                <Icon name="close" size={12} />
              </button>
            </div>
          </div>
          {showReplace ? (
            <div className="code-find__row code-find__row--replace">
              <div className="code-find__field">
                <input
                  value={replaceText}
                  placeholder="替换为"
                  spellCheck={false}
                  onChange={(event) => setReplaceText(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter') {
                      event.preventDefault()
                      runReplace(event.altKey)
                    } else if (event.key === 'Escape') {
                      event.preventDefault()
                      closeFind()
                    }
                  }}
                />
              </div>
              <button
                type="button"
                className="code-find__action is-primary"
                title="替换当前匹配"
                onClick={() => runReplace(false)}
              >
                替换
              </button>
              <button
                type="button"
                className="code-find__action"
                title="替换全部（Alt+Enter）"
                onClick={() => runReplace(true)}
              >
                全部
              </button>
            </div>
          ) : null}
        </div>
      ) : null}
      <div className="code-file__host" ref={hostRef} />
    </div>
  )
}
