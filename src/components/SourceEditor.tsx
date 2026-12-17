import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react'
import { EditorState, Transaction } from '@codemirror/state'
import { EditorView, keymap } from '@codemirror/view'
import { bridge } from '../lib/bridge'
import { createMarkdownEditorBundle } from '../lib/cm/extensions'
import { detectCmMenuActive, runCmMenuAction } from '../lib/cm/menu-actions'
import { DIAGRAM_PRESETS } from '../lib/diagrams'
import { markdownLinkAt, openMarkdownLink } from '../lib/link-open'
import { EditorMenu, type EditorAction } from './EditorMenu'
import { NameDialog } from './NameDialog'
import { redoMarkdownDoc, undoMarkdownDoc } from '../lib/doc-history-actions'
import { diffLineHunks } from '../lib/markdown-patch'
import { onEditorSelectionEnd, shouldPauseEditorSync } from '../lib/selection-guard'
import type { JumpHit } from '../lib/jump'
import type { GotoHeadingDetail } from '../types'
import {
  buildProseScrollMap,
  cmLinePercentFromScroll,
  type ScrollMapEntry,
} from '../lib/split-line-scroll'
import { bindSplitScrollSync, holdSplitScrollSync, muteSplitScrollSync } from '../lib/split-scroll-sync'
import { SPLIT_SCROLL_MAP_DIRTY } from '../lib/split-scroll-map-events'

const WysiwygEditor = lazy(() =>
  import('./WysiwygEditor').then((mod) => ({ default: mod.WysiwygEditor }))
)

const scrollMemory = new Map<string, number>()
const cmLinePercentMemory = new Map<string, number>()

interface Props {
  path: string
  markdown: string
  onChange: (markdown: string) => void
}

export function SourceEditor({ path, markdown, onChange }: Props) {
  const hostRef = useRef<HTMLDivElement>(null)
  const viewRef = useRef<EditorView | null>(null)
  const pathRef = useRef(path)
  const onChangeRef = useRef(onChange)
  const lastEmitted = useRef(markdown)
  const applyingExternal = useRef(false)
  const markdownRef = useRef(markdown)
  const splitAuthorityRef = useRef<'cm' | 'prose'>('cm')
  const partnerScrollRef = useRef<HTMLDivElement | null>(null)
  const proseMirrorRootRef = useRef<HTMLElement | null>(null)
  const scrollMapRef = useRef<ScrollMapEntry[]>([])
  const mapDirtyRef = useRef(true)
  const scrollLinkCleanup = useRef<(() => void) | null>(null)
  const mapTimerRef = useRef(0)

  pathRef.current = path
  markdownRef.current = markdown
  onChangeRef.current = onChange

  useEffect(() => {
    scrollMapRef.current = []
    mapDirtyRef.current = true
    proseMirrorRootRef.current = null
    scrollLinkCleanup.current?.()
    scrollLinkCleanup.current = null
  }, [path])

  const captureLinePercent = useCallback(() => {
    const view = viewRef.current
    if (!view) return
    cmLinePercentMemory.set(pathRef.current, cmLinePercentFromScroll(view))
  }, [])

  const ensureScrollMap = useCallback(() => {
    const scroller = partnerScrollRef.current
    const root = proseMirrorRootRef.current
    if (!scroller || !root) return
    scrollMapRef.current = buildProseScrollMap(markdownRef.current, scroller, root)
    mapDirtyRef.current = false
  }, [])

  const attachSplitScroll = useCallback(() => {
    scrollLinkCleanup.current?.()
    scrollLinkCleanup.current = null
    const view = viewRef.current
    const preview = partnerScrollRef.current
    if (!view || !preview) return
    ensureScrollMap()
    scrollLinkCleanup.current = bindSplitScrollSync(
      view.scrollDOM,
      preview,
      {
        getView: () => viewRef.current,
        getMap: () => scrollMapRef.current,
        getLineCount: () => viewRef.current?.state.doc.lines ?? 1,
        getMarkdown: () => markdownRef.current,
        proseRoot: () => proseMirrorRootRef.current,
        ensureMap: () => ensureScrollMap(),
        isMapStale: () => mapDirtyRef.current,
      },
      (linePercent) => {
        cmLinePercentMemory.set(pathRef.current, linePercent)
      }
    )
  }, [ensureScrollMap])

  const onPartnerScrollerReady = useCallback(() => {
    window.requestAnimationFrame(() => {
      ensureScrollMap()
      attachSplitScroll()
    })
  }, [attachSplitScroll, ensureScrollMap])

  const onProseMirrorRoot = useCallback(
    (root: HTMLElement | null) => {
      proseMirrorRootRef.current = root
      if (root) onPartnerScrollerReady()
    },
    [onPartnerScrollerReady]
  )

  useEffect(() => {
    let tries = 0
    const id = window.setInterval(() => {
      tries += 1
      if (viewRef.current && partnerScrollRef.current) {
        attachSplitScroll()
        window.clearInterval(id)
      }
      if (tries > 40) window.clearInterval(id)
    }, 120)
    return () => window.clearInterval(id)
  }, [path, attachSplitScroll])

  useEffect(() => {
    let timer = 0
    const rebuild = () => {
      window.clearTimeout(timer)
      timer = window.setTimeout(() => ensureScrollMap(), 400)
    }
    window.addEventListener(SPLIT_SCROLL_MAP_DIRTY, rebuild)
    return () => {
      window.removeEventListener(SPLIT_SCROLL_MAP_DIRTY, rebuild)
      window.clearTimeout(timer)
    }
  }, [ensureScrollMap])

  useEffect(() => {
    return () => {
      scrollLinkCleanup.current?.()
      scrollLinkCleanup.current = null
    }
  }, [path])

  const scheduleEnsureScrollMap = useCallback(() => {
    window.clearTimeout(mapTimerRef.current)
    mapTimerRef.current = window.setTimeout(() => ensureScrollMap(), 150)
  }, [ensureScrollMap])

  const syncCmFromMarkdown = useCallback(() => {
    const view = viewRef.current
    if (!view) return
    const md = markdownRef.current
    const current = view.state.doc.toString()
    if (md === current) return
    if (view.hasFocus && shouldPauseEditorSync()) return

    lastEmitted.current = md
    applyingExternal.current = true
    /** 多段改动拆成多个行级 hunk 一次派发；整篇替换会让 CodeMirror 重新锚定视口而跳动 */
    const hunks = diffLineHunks(current, md)
    muteSplitScrollSync(() => {
      if (hunks) {
        if (!hunks.length) return
        view.dispatch({
          changes: hunks,
          annotations: Transaction.addToHistory.of(false),
        })
      } else {
        view.dispatch({
          changes: { from: 0, to: current.length, insert: md },
          annotations: Transaction.addToHistory.of(false),
        })
      }
    })
    applyingExternal.current = false
    /** 改稿引起的重锚定滚动不要反过来拖右侧；用户自己滚动时会立即解除 */
    holdSplitScrollSync()
    mapDirtyRef.current = true
    scheduleEnsureScrollMap()
  }, [scheduleEnsureScrollMap])

  const [menu, setMenu] = useState<{ x: number; y: number; active: EditorAction[] } | null>(null)
  const [linkDialog, setLinkDialog] = useState<{ label: string; apply: (href: string) => void } | null>(null)

  // 源码模式的撤销 / 重做走应用层统一 Markdown 历史（与正文模式共用一套），
  // 不再使用 CodeMirror 自己的历史栈；始终吞掉按键，避免落回旧历史。
  useEffect(() => {
    const host = hostRef.current
    if (!host) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (!(event.ctrlKey || event.metaKey) || event.altKey) return
      const key = event.key.toLowerCase()
      const isUndo = key === 'z' && !event.shiftKey
      const isRedo = (key === 'z' && event.shiftKey) || (key === 'y' && !event.shiftKey)
      if (!isUndo && !isRedo) return
      const target = event.target
      if (target instanceof HTMLElement && target.closest('input, textarea')) return
      event.preventDefault()
      event.stopPropagation()
      if (isUndo) undoMarkdownDoc(pathRef.current)
      else redoMarkdownDoc(pathRef.current)
    }
    host.addEventListener('keydown', onKeyDown, true)
    return () => host.removeEventListener('keydown', onKeyDown, true)
  }, [])

  useEffect(() => {
    const host = hostRef.current
    if (!host) return
    const onContextMenu = (event: MouseEvent) => {
      event.preventDefault()
      event.stopPropagation()
      bridge.editor.claimContextMenu()
      const view = viewRef.current
      if (view) {
        const pos = view.posAtCoords({ x: event.clientX, y: event.clientY })
        const sel = view.state.selection.main
        if (pos != null && (pos < sel.from || pos > sel.to)) {
          view.dispatch({ selection: { anchor: pos } })
        }
      }
      setMenu({
        x: event.clientX,
        y: event.clientY,
        active: view ? detectCmMenuActive(view) : [],
      })
    }
    host.addEventListener('contextmenu', onContextMenu)
    const onRightDown = (event: MouseEvent) => {
      if (event.button === 2) bridge.editor.claimContextMenu()
    }
    host.addEventListener('pointerdown', onRightDown)
    return () => {
      host.removeEventListener('contextmenu', onContextMenu)
      host.removeEventListener('pointerdown', onRightDown)
    }
  }, [])

  const runMenuAction = (action: EditorAction) => {
    const view = viewRef.current
    if (!view) return
    // 源码模式的右键菜单是一次性菜单：动作点完就收起，链接动作交给站内输入框
    setMenu(null)
    runCmMenuAction(view, action, pathRef.current, {
      requestLink: (request) => setLinkDialog(request),
    })
  }

  useEffect(() => {
    const host = hostRef.current
    if (!host) return

    const bundle = createMarkdownEditorBundle({
      mode: 'source',
      readOnly: false,
      applyingExternalRef: applyingExternal,
      onDocChange: (next) => {
        if (next === lastEmitted.current) return
        splitAuthorityRef.current = 'cm'
        lastEmitted.current = next
        markdownRef.current = next
        onChangeRef.current(next)
      },
      extraExtensions: [
        keymap.of([
          {
            key: 'Shift-Mod-k',
            run: () => {
              window.dispatchEvent(new CustomEvent('weft:insert-code'))
              return true
            },
          },
          {
            key: 'Shift-Mod-`',
            run: () => {
              window.dispatchEvent(new CustomEvent('weft:toggle-code'))
              return true
            },
          },
        ]),
      ],
    })

    const view = new EditorView({
      parent: host,
      state: EditorState.create({
        doc: markdown,
        extensions: bundle.extensions,
      }),
    })
    viewRef.current = view
    const scroller = view.scrollDOM
    const saved = scrollMemory.get(path)
    if (saved != null) {
      requestAnimationFrame(() => {
        scroller.scrollTop = saved
      })
    }

    // 源码里链接只是高亮文本，没有 <a>：Ctrl/Cmd+点击按坐标反查 Markdown 链接再打开
    const onLinkClick = (event: MouseEvent) => {
      if (!(event.ctrlKey || event.metaKey)) return
      const pos = view.posAtCoords({ x: event.clientX, y: event.clientY })
      if (pos == null) return
      const line = view.state.doc.lineAt(pos)
      const href = markdownLinkAt(line.text, pos - line.from)
      if (!href) return
      event.preventDefault()
      event.stopPropagation()
      openMarkdownLink(href, pathRef.current)
    }
    view.dom.addEventListener('click', onLinkClick, true)

    return () => {
      view.dom.removeEventListener('click', onLinkClick, true)
      scrollMemory.set(path, scroller.scrollTop)
      viewRef.current = null
      view.destroy()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [path])

  useEffect(() => {
    mapDirtyRef.current = true
    syncCmFromMarkdown()
    scheduleEnsureScrollMap()
    const endSel = onEditorSelectionEnd(() => syncCmFromMarkdown())
    return () => endSel()
  }, [markdown, syncCmFromMarkdown, scheduleEnsureScrollMap])

  useEffect(() => {
    const offImage = bridge.capture.onInsertImage(({ url, alt }) => {
      const view = viewRef.current
      if (!view) return
      const { from, to } = view.state.selection.main
      const snippet = `![${alt || '截图'}](${url})\n`
      view.dispatch({
        changes: { from, to, insert: snippet },
        selection: { anchor: from + snippet.length },
      })
      view.focus()
    })
    const offText = bridge.capture.onInsertText((text) => {
      const view = viewRef.current
      if (!view || !text) return
      const { from, to } = view.state.selection.main
      view.dispatch({
        changes: { from, to, insert: text },
        selection: { anchor: from + text.length },
      })
      view.focus()
    })
    return () => {
      offImage()
      offText()
    }
  }, [])

  useEffect(() => {
    const jumpLine = (line: number, y: 'center' | 'start' = 'center') => {
      const view = viewRef.current
      if (!view) return false
      const index = Math.min(view.state.doc.lines, Math.max(1, line))
      const hit = view.state.doc.line(index)
      view.dispatch({
        selection: { anchor: hit.from },
        effects: EditorView.scrollIntoView(hit.from, { y, yMargin: y === 'start' ? 12 : 0 }),
      })
      view.focus()
      return true
    }

    const onHeading = (event: Event) => {
      const detail = (event as CustomEvent<GotoHeadingDetail>).detail
      if (detail.line && jumpLine(detail.line, 'start')) event.preventDefault()
    }

    const onLine = (event: Event) => {
      const detail = (event as CustomEvent<JumpHit>).detail
      if (detail.line && jumpLine(detail.line)) event.preventDefault()
    }

    const cmFocused = () => splitAuthorityRef.current === 'cm' && !!viewRef.current?.hasFocus

    const onInsert = (event: Event) => {
      if (!cmFocused()) return
      const detail = (event as CustomEvent<{ presetId?: string }>).detail ?? {}
      const preset = DIAGRAM_PRESETS.find((item) => item.id === detail.presetId) ?? DIAGRAM_PRESETS[0]
      const view = viewRef.current
      if (!view) return
      const { from, to } = view.state.selection.main
      const snippet = `\`\`\`${preset.language ?? 'mermaid'}\n${preset.code}\n\`\`\`\n`
      view.dispatch({
        changes: { from, to, insert: snippet },
        selection: { anchor: from + snippet.length },
      })
      view.focus()
    }

    const onInsertCode = () => {
      if (!cmFocused()) return
      const view = viewRef.current
      if (!view) return
      const { from, to } = view.state.selection.main
      const snippet = '\n```\n\n```\n'
      view.dispatch({
        changes: { from, to, insert: snippet },
        selection: { anchor: from + 5 },
      })
      view.focus()
    }

    const onToggleInline = () => {
      if (!cmFocused()) return
      const view = viewRef.current
      if (!view) return
      const { from, to } = view.state.selection.main
      const selected = view.state.sliceDoc(from, to)
      const wrapped = selected ? `\`${selected}\`` : '``'
      view.dispatch({
        changes: { from, to, insert: wrapped },
        selection: { anchor: from + (selected ? wrapped.length : 1) },
      })
      view.focus()
    }

    const onMermaidFocus = (event: Event) => {
      const detail = (event as CustomEvent<{ from?: number }>).detail
      const view = viewRef.current
      if (!view || detail.from == null) return
      const pos = Math.min(view.state.doc.length, Math.max(0, detail.from + 1))
      view.dispatch({
        selection: { anchor: pos },
        effects: EditorView.scrollIntoView(pos, { y: 'center' }),
      })
      view.focus()
    }

    window.addEventListener('weft:goto-line', onLine)
    window.addEventListener('weft:goto-heading', onHeading)
    window.addEventListener('weft:insert-diagram', onInsert)
    window.addEventListener('weft:insert-code', onInsertCode)
    window.addEventListener('weft:toggle-code', onToggleInline)
    window.addEventListener('weft:mermaid-focus', onMermaidFocus)
    return () => {
      window.removeEventListener('weft:goto-line', onLine)
      window.removeEventListener('weft:goto-heading', onHeading)
      window.removeEventListener('weft:insert-diagram', onInsert)
      window.removeEventListener('weft:insert-code', onInsertCode)
      window.removeEventListener('weft:toggle-code', onToggleInline)
      window.removeEventListener('weft:mermaid-focus', onMermaidFocus)
    }
  }, [])

  const onProseChange = useCallback(
    (next: string) => {
      splitAuthorityRef.current = 'prose'
      lastEmitted.current = next
      markdownRef.current = next
      onChange(next)
      queueMicrotask(() => syncCmFromMarkdown())
    },
    [onChange, syncCmFromMarkdown]
  )

  return (
    <div className="source-editor-shell">
      <div className="source-split">
        <div
          className="source-pane"
          onFocusCapture={() => {
            splitAuthorityRef.current = 'cm'
            captureLinePercent()
          }}
        >
          <div className="source-pane__head">
            <span>Markdown</span>
            <span>{markdown.split(/\r?\n/).length} 行</span>
          </div>
          <div className="source-editor" ref={hostRef} />
        </div>
        <div
          className="source-pane source-pane--prose"
          onFocusCapture={() => {
            captureLinePercent()
            splitAuthorityRef.current = 'prose'
          }}
        >
          <div className="source-pane__head">
            <span>编辑</span>
            <span>同步滚动 · 与左侧实时对应</span>
          </div>
          <Suspense fallback={<div className="editor-loading">正在铺开稿纸…</div>}>
            <WysiwygEditor
              key={`${path}:split`}
              path={path}
              markdown={markdown}
              editable
              splitPane
              splitAuthorityRef={splitAuthorityRef}
              partnerScrollRef={partnerScrollRef}
              onProseMirrorRoot={onProseMirrorRoot}
              onSplitScrollerReady={onPartnerScrollerReady}
              onChange={onProseChange}
            />
          </Suspense>
        </div>
      </div>
      {menu ? (
        <EditorMenu
          x={menu.x}
          y={menu.y}
          active={menu.active}
          onClose={() => setMenu(null)}
          onAction={runMenuAction}
        />
      ) : null}
      {linkDialog ? (
        <NameDialog
          title={`链接地址（${linkDialog.label}）`}
          placeholder="https://"
          defaultValue="https://"
          confirmText="添加链接"
          onCancel={() => setLinkDialog(null)}
          onConfirm={(href) => {
            linkDialog.apply(href)
            setLinkDialog(null)
          }}
        />
      ) : null}
    </div>
  )
}