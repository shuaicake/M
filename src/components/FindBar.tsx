import { useCallback, useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react'
import { useWeft } from '../store'
import {
  clearMatches,
  collectMatches,
  findRegExp,
  nearestToViewport,
  paintMatches,
  scrollRangeIntoView,
} from '../lib/find'
import { matchesAction } from '../lib/keymap'
import { getProseView, replaceInProse } from '../lib/prose-registry'
import { Icon } from './Icons'

function pickRoot() {
  const pane = document.querySelector('.editor-pane.is-active')
  const layer = pane ?? document.querySelector('.editor-layer.is-active')
  return (
    layer?.querySelector<HTMLElement>('.editor-scroll, .cm-scroller') ??
    document.querySelector<HTMLElement>('.editor-scroll') ??
    document.querySelector<HTMLElement>('.source-editor .cm-scroller')
  )
}

function wordPattern(source: string) {
  return `(?<![\\w$])(?:${source})(?![\\w$])`
}

export function FindBar() {
  const query = useWeft((state) => state.findQuery)
  const setFindQuery = useWeft((state) => state.setFindQuery)
  const closeFind = useWeft((state) => state.closeFind)
  const findReplace = useWeft((state) => state.findReplace)
  const setFindReplace = useWeft((state) => state.setFindReplace)
  const replaceText = useWeft((state) => state.findReplaceText)
  const setReplaceText = useWeft((state) => state.setFindReplaceText)
  const findOptions = useWeft((state) => state.findOptions)
  const setFindOptions = useWeft((state) => state.setFindOptions)
  const activePath = useWeft((state) => state.activePath)
  const findFocusToken = useWeft((state) => state.findFocusToken)
  const mode = useWeft((state) => state.settings.editorMode)

  const inputRef = useRef<HTMLInputElement>(null)
  const barRef = useRef<HTMLDivElement>(null)
  const rangesRef = useRef<Range[]>([])
  const activeRef = useRef(0)
  const scopeRef = useRef<Range | null>(null)
  const pmScopeRef = useRef<{ from: number; to: number } | null>(null)
  const [active, setActive] = useState(0)
  const [total, setTotal] = useState(0)
  const [inSelection, setInSelection] = useState(false)
  const [hasScope, setHasScope] = useState(false)

  const { caseSensitive, wholeWord, regexp } = findOptions

  const apply = useCallback(() => {
    let ranges = collectMatches(pickRoot(), query, { caseSensitive, wholeWord, regexp })
    const scope = scopeRef.current
    if (inSelection && scope) {
      ranges = ranges.filter((range) => {
        try {
          return (
            scope.isPointInRange(range.startContainer, range.startOffset) &&
            scope.isPointInRange(range.endContainer, range.endOffset)
          )
        } catch {
          return false
        }
      })
    }
    rangesRef.current = ranges
    setTotal(ranges.length)
    const index = ranges.length ? nearestToViewport(ranges) : 0
    activeRef.current = index
    setActive(index)
    paintMatches(ranges, index)
    return ranges
  }, [query, caseSensitive, wholeWord, regexp, inSelection])

  const close = useCallback(() => {
    clearMatches()
    closeFind()
    setHasScope(false)
    setInSelection(false)
    scopeRef.current = null
    pmScopeRef.current = null
    activeRef.current = 0
  }, [closeFind])

  const move = (delta: number) => {
    const ranges = rangesRef.current
    if (!ranges.length) return
    const next = (activeRef.current + delta + ranges.length) % ranges.length
    activeRef.current = next
    setActive(next)
    paintMatches(ranges, next)
    scrollRangeIntoView(ranges[next])
  }
  const moveRef = useRef(move)
  moveRef.current = move

  const runReplace = (all: boolean) => {
    const needle = query
    if (!needle) return
    const view = getProseView(activePath)
    if (view) {
      const range = rangesRef.current[activeRef.current]
      let anchor: number | null = null
      if (!all && range) {
        try {
          anchor = view.posAtDOM(range.startContainer, range.startOffset)
        } catch {}
      }
      const replaced = replaceInProse(view, needle, replaceText, all, anchor, {
        caseSensitive,
        wholeWord,
        regexp,
        scope: inSelection ? pmScopeRef.current : null,
      })
      if (!replaced) return
    } else {
      // 源码模式下没有 ProseMirror 视图，直接改 markdown 文本
      const state = useWeft.getState()
      const doc = state.docs.find((item) => item.path === state.activePath)
      if (!doc) return
      let source = regexp ? needle : needle.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      if (wholeWord) source = wordPattern(source)
      let re: RegExp
      try {
        re = new RegExp(source, `g${caseSensitive ? '' : 'i'}`)
      } catch {
        return
      }
      let replaced = 0
      const next = doc.content.replace(re, (match) => {
        if (!all && replaced > 0) return match
        replaced += 1
        return replaceText
      })
      if (!replaced || next === doc.content) return
      state.updateDoc(doc.path, next)
    }
    window.setTimeout(() => {
      const ranges = apply()
      if (ranges.length) {
        activeRef.current = Math.min(activeRef.current, ranges.length - 1)
        setActive(activeRef.current)
        scrollRangeIntoView(ranges[activeRef.current])
      }
    }, 90)
  }

  // 与代码窗格的查找条对齐：贴着当前激活窗格正文的右上角
  const place = useCallback(() => {
    const bar = barRef.current
    if (!bar) return
    const body = document.querySelector('.editor-pane.is-active .editor-pane__body')
    const rect = body?.getBoundingClientRect()
    if (!rect) return
    bar.style.top = `${Math.round(rect.top + 10)}px`
    bar.style.right = `${Math.max(12, Math.round(window.innerWidth - rect.right + 12))}px`
  }, [])

  useEffect(() => {
    place()
    const timer = window.setTimeout(place, 260)
    window.addEventListener('resize', place)
    return () => {
      window.clearTimeout(timer)
      window.removeEventListener('resize', place)
    }
  }, [place, apply, activePath, mode, findReplace])

  // 打开时：捕获选区作为「选区内」范围，并沿用选中文字作为关键词（与代码模式一致）
  useEffect(() => {
    let picked = ''
    const root = pickRoot()
    const selection = window.getSelection()
    if (root && selection && selection.rangeCount) {
      const range = selection.getRangeAt(0)
      if (!range.collapsed && root.contains(range.commonAncestorContainer)) {
        picked = range.toString()
        scopeRef.current = range.cloneRange()
      }
    }
    const view = getProseView(activePath)
    const pmSelection = view?.state.selection
    if (pmSelection && pmSelection.from !== pmSelection.to) {
      pmScopeRef.current = { from: pmSelection.from, to: pmSelection.to }
    }
    setHasScope(Boolean(scopeRef.current || pmScopeRef.current))
    // Ctrl+R 带选区：替换默认只作用选区；Ctrl+F 只带入关键词、范围仍是全文
    setInSelection(Boolean(scopeRef.current || pmScopeRef.current) && findReplace)
    if (picked && !picked.includes('\n')) setFindQuery(picked.trim())
    place()
    window.setTimeout(() => {
      inputRef.current?.focus()
      inputRef.current?.select()
    }, 0)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [findFocusToken])

  // 切换文档后旧的选区范围不再有效（首次挂载除外，避免清掉刚捕获的选区）
  const prevPathRef = useRef<string | null>(activePath)
  useEffect(() => {
    if (prevPathRef.current === activePath) return
    prevPathRef.current = activePath
    scopeRef.current = null
    pmScopeRef.current = null
    setHasScope(false)
    setInSelection(false)
  }, [activePath])

  useEffect(() => {
    const timer = window.setTimeout(() => {
      const ranges = apply()
      if (ranges.length) scrollRangeIntoView(ranges[activeRef.current])
    }, 90)
    return () => window.clearTimeout(timer)
  }, [apply, activePath, mode])

  // 编辑器重新渲染会丢掉 CSS Highlight，DOM 变化后补回
  useEffect(() => {
    if (!query) return
    const root = pickRoot()
    if (!root) return
    let timer = 0
    const repaint = () => {
      const ranges = collectMatches(pickRoot(), query, { caseSensitive, wholeWord, regexp })
      if (!ranges.length) return
      const unchanged =
        ranges.length === rangesRef.current.length &&
        ranges.every((range, index) => range.toString() === rangesRef.current[index]?.toString())
      if (unchanged) return
      const index = Math.min(activeRef.current, ranges.length - 1)
      rangesRef.current = ranges
      activeRef.current = index
      setTotal(ranges.length)
      setActive(index)
      paintMatches(ranges, index)
    }
    const observer = new MutationObserver(() => {
      window.clearTimeout(timer)
      timer = window.setTimeout(repaint, 40)
    })
    observer.observe(root, { childList: true, subtree: true, characterData: true })
    return () => {
      observer.disconnect()
      window.clearTimeout(timer)
    }
  }, [query, total, caseSensitive, wholeWord, regexp])

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        close()
        return
      }
      if (
        matchesAction(useWeft.getState().settings, event, 'findNext') ||
        matchesAction(useWeft.getState().settings, event, 'findPrev')
      ) {
        event.preventDefault()
        event.stopPropagation()
        moveRef.current(matchesAction(useWeft.getState().settings, event, 'findPrev') ? -1 : 1)
      }
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [close])

  useEffect(() => () => clearMatches(), [])

  const onKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Enter') {
      event.preventDefault()
      move(event.shiftKey ? -1 : 1)
    } else if (event.key === 'Escape') {
      event.preventDefault()
      close()
    }
  }

  return (
    <div
      ref={barRef}
      className="code-find findpanel-global"
      onMouseDown={(event) => event.stopPropagation()}
    >
      <div className="code-find__row">
        <div className="code-find__field">
          <span className="code-find__lead">
            <Icon name="search" size={13} />
          </span>
          <input
            ref={inputRef}
            value={query}
            placeholder="查找"
            spellCheck={false}
            onChange={(event) => setFindQuery(event.target.value)}
            onKeyDown={onKeyDown}
          />
          <span className="code-find__count">
            {query ? (total ? `${active + 1} / ${total}` : '0 / 0') : ''}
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
          <button type="button" title="上一个（Shift+Enter）" onClick={() => move(-1)}>
            <span className="code-find__chev is-up">
              <Icon name="chevron" size={12} />
            </span>
          </button>
          <button type="button" title="下一个（Enter）" onClick={() => move(1)}>
            <span className="code-find__chev is-down">
              <Icon name="chevron" size={12} />
            </span>
          </button>
          <button
            type="button"
            className={findReplace ? 'is-on' : ''}
            title="替换"
            onClick={() => setFindReplace(!findReplace)}
          >
            <Icon name="edit" size={12} />
          </button>
          <button type="button" title="关闭（Esc）" onClick={close}>
            <Icon name="close" size={12} />
          </button>
        </div>
      </div>
      {findReplace ? (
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
                  close()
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
          <button type="button" className="code-find__action" title="替换全部（Alt+Enter）" onClick={() => runReplace(true)}>
            全部
          </button>
        </div>
      ) : null}
    </div>
  )
}
