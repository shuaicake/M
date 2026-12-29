import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type MutableRefObject,
  type PointerEvent as ReactPointerEvent,
} from 'react'
import '@milkdown/crepe/theme/common/style.css'
import 'katex/dist/katex.min.css'
import { Crepe } from '@milkdown/crepe'
import { editorViewCtx, prosePluginsCtx, remarkPluginsCtx } from '@milkdown/kit/core'
import {
  AllSelection,
  NodeSelection,
  Plugin,
  PluginKey,
  TextSelection,
  type Command,
  type EditorState as ProseEditorState,
  type Transaction,
} from '@milkdown/kit/prose/state'
import { deleteSelection, joinBackward, lift, setBlockType, toggleMark, wrapIn } from '@milkdown/kit/prose/commands'
import { keymap as proseKeymap } from '@milkdown/kit/prose/keymap'
import { wrapInList } from '@milkdown/kit/prose/schema-list'
import type { Node as ProseNode } from '@milkdown/kit/prose/model'
import type { EditorView as ProseEditorView } from '@milkdown/kit/prose/view'
import { Decoration, DecorationSet } from '@milkdown/kit/prose/view'
import { patchProseFromMarkdown, reconcileSerializedMarkdown, replaceAllPreservingUndo } from '../lib/prose-replace'
import { EditorView, keymap } from '@codemirror/view'
import { redo, undo } from '@milkdown/kit/prose/history'
import { TableMap } from '@milkdown/kit/prose/tables'
import { restoreHistorySnapshot } from '../lib/prose-history-snapshot'
import { isHistoryAppliedMarkdown, redoMarkdownDoc, undoMarkdownDoc } from '../lib/doc-history-actions'
import { EditorState } from '@codemirror/state'
import {
  addColumnAfter,
  addColumnBefore,
  addRowAfter,
  addRowBefore,
  CellSelection,
  deleteColumn,
  deleteRow,
  deleteTable,
  goToNextCell,
  isInTable,
} from '@milkdown/kit/prose/tables'
import { setMProseViewGetter } from '../lib/cm/code-block-setup'
import { openMarkdownLink } from '../lib/link-open'
import { mProseCaretPlugin } from '../lib/prose-caret'
import { runCmMenuAction } from '../lib/cm/menu-actions'
import { bridge } from '../lib/bridge'
import { openImageLightbox } from '../lib/image-lightbox'
import { imagePathInfo, revealImagePath } from '../lib/image-path'
import { flashElement, flashHeading, scrollToTextBlock } from '../lib/jump'
import {
  performEditorCopy,
  performEditorCopyMarkdown,
  performEditorCopyPlain,
  performEditorCut,
  performEditorPaste,
  performEditorPasteMarkdown,
  writeClipboardText,
} from '../lib/editor-clipboard'
import {
  activeHeldSelectionMarks,
  activeInlineRanges,
  applyLinkMarkToRanges,
  armSelectAllCell,
  attachUnifiedCopy,
  beginDragSelectionAnchor,
  clearCrossBlockDragSelection,
  clearInactiveCodeBlockSelections,
  crossBlockCopyFor,
  crossBlockDeleteSelection,
  crossCellDeleteSelection,
  domProseBlockRange,
  domSelectionRanges,
  finalizeProseCrossBlockSelection,
  freezeProseSelectionSync,
  hasCellDragSelection,
  hasCrossBlockDragSelection,
  hasHeldDragSelection,
  heldProseBlockRange,
  heldSelectionText,
  isPosInHeldSelection,
  placeCaretFromBlankClick,
  placeCaretInCodeBlock,
  placeCaretInTableBlank,
  placeCaretOnNearestLine,
  refreshCrossBlockSelectionHead,
  shouldHoldSelectionAfterDrag,
  syncCodeBlocksInSelection,
  syncProseSelectionFromDom,
  toggleDomSelectionMark,
  toggleHeldInlineMark,
  unfreezeProseSelectionSync,
} from '../lib/editor-copy'
import {
  getEditorSelectPointer,
  isAnyCrossBlockDrag,
  isEditorPointerSelecting,
  isProseCrossBlockDrag,
  onEditorSelectionDrag,
  onEditorSelectionEnd,
  onEditorSelectionStart,
  shouldPauseEditorSync,
} from '../lib/selection-guard'
import { applyScrollRatio, scrollRatioOf } from '../lib/split-scroll'
import { holdSplitScrollSync, muteSplitScrollSync } from '../lib/split-scroll-sync'
import {
  blockPositionOf,
  blockPosByIdentity,
  listItemAtY as listItemAtPointerY,
  nudgeBlockHandle,
  pruneOrphanBlockHandles,
  TABLE_CORNER_LIFT,
  mBlockHandleFloating,
  mBlockHandlePlacement,
  mBlockHandlePosition,
  mBlockNodesFilter,
} from '../lib/milkdown-block-handle'
import { createMHistorySyncPlugin } from '../lib/prose-history-sync'
import { MInlineMathTooltip } from '../lib/inline-math-tooltip'
import { createMSelectionSpanPlugin } from '../lib/prose-selection-span'
import { DIAGRAM_PRESETS } from '../lib/diagrams'
import {
  refreshMermaid,
  requestMermaidScan,
  initialVisualPreviewShell,
  holdMermaidScanDuring,
  touchSplitPaneVisualShells,
  isMVisualCodeBlock,
  toggleVisualBlockSourceEdit,
} from '../lib/mermaid'
import { immutableMarkdownFingerprint } from '../lib/markdown-patch'
import { registerProseView, unregisterProseView } from '../lib/prose-registry'
import { installMBlankClick } from '../lib/prose-blank-click'
import { installHeadingRowHover } from '../lib/prose-heading-hover'
import { collapsedHeadingRange, createHeadingFoldPlugin, headingFoldKey } from '../lib/prose-heading-fold'
import { codeFoldKey, createCodeFoldPlugin } from '../lib/prose-code-fold'
import { collectEmbeddedVideos, createVideoBlockPlugin, sameEmbeddedVideos } from '../lib/prose-video-block'
import { isVideoPathLike } from '../lib/prose-video-block'
import { patchVideoImageBlockSchema, mVideoRemarkPlugin } from '../lib/milkdown-video-schema'
import { EmbeddedVideo } from './EmbeddedVideo'
import { markSplitScrollMapDirtyDebounced } from '../lib/split-scroll-map-events'
import { codeBlockConfig } from '@milkdown/kit/component/code-block'
import { blockConfig } from '@milkdown/kit/plugin/block'
import { installMilkdownSplitCodeBlockFix } from '../lib/milkdown-code-block-split'
import { useM } from '../store'
import { EditorMenu, SelectionToolbar, type EditorAction, type SelectionAnchor } from './EditorMenu'
import { ContextMenu } from './ContextMenu'
import { NameDialog } from './NameDialog'
import { getMarkdown } from '@milkdown/kit/utils'

// 放在编辑器的懒加载模块里：入口不再为这个补丁提前拉取 crepe / codemirror
installMilkdownSplitCodeBlockFix()

// 语言包（@codemirror/language-data）是动态 import：在模块求值时就并行发起，
// 编辑器初始化里 await loadEditorLanguages() 直接拿缓存的 promise，少等一次串行加载。
void loadEditorLanguages()

const scrollMemory = new Map<string, number>()

/** Mermaid / 块级公式：与 mermaid.ts 观察器共用同一预览壳（Crepe LaTeX 插件会盖掉 featureConfigs 里的 renderPreview） */
const buildVisualBlockPreview = (language: string, content: string) => {
  return initialVisualPreviewShell(language, content)
}

function wrapCodeBlockRenderPreview(
  prev: (
    language: string,
    content: string,
    applyPreview: (value: null | string | HTMLElement) => void
  ) => void | null | string | HTMLElement
) {
  return (language: string, content: string, applyPreview: (value: null | string | HTMLElement) => void) => {
    const custom = buildVisualBlockPreview(language, content)
    if (custom) return custom
    return prev(language, content, applyPreview)
  }
}

import {
  applyMCodeBlockMirrorTheme,
  codeBlockTheme,
  codeMirrorOfBlock,
  languageNameMatches,
  loadEditorLanguages,
  setCodeBlockEditable,
  syncCodeBlockLanguageLabels,
  syncCodeFoldButtons,
  toggleCodeComment,
  mCodeBlockExtensionPack,
} from '../lib/milkdown-code-block'
import {
  currentCellIndex,
  locateTable,
  reorderTable,
  selectTableCell,
  setColumnAlignment,
  shiftColumn,
  shiftRow,
  tableMapSize,
} from '../lib/prose-table-ops'
import { hintSelectAllNext, selectAllSteps, snapTextPos, type SelectStep } from '../lib/prose-select-all'
import { mimeOf, readAsDataURL } from '../lib/image-data'
import { activeEditorActions } from '../lib/prose-active-actions'
import { TableIcon } from './TableIcon'

/**
 * Ctrl+A 选到「整张表格」层级（CellSelection 覆盖全表）后按 Backspace / Delete：
 * 删掉整个表格节点，而不是只清空单元格内容（ProseMirror 默认对 CellSelection 的行为是
 * 清内容、留一个空表格框）。只选了部分单元格时返回 false，仍按默认方式清空内容。
 */
function deleteWholeSelectedTable(
  state: ProseEditorState,
  dispatch: ((tr: Transaction) => void) | undefined
): boolean {
  const sel = state.selection
  if (!(sel instanceof CellSelection)) return false
  const $anchor = sel.$anchorCell
  let tableDepth = -1
  for (let depth = $anchor.depth; depth > 0; depth -= 1) {
    if ($anchor.node(depth).type.name === 'table') {
      tableDepth = depth
      break
    }
  }
  if (tableDepth < 0) return false
  const table = $anchor.node(tableDepth)
  const tableStart = $anchor.start(tableDepth)
  const map = TableMap.get(table)
  const rect = map.rectBetween($anchor.pos - tableStart, sel.$headCell.pos - tableStart)
  const whole = rect.left === 0 && rect.top === 0 && rect.right === map.width && rect.bottom === map.height
  if (!whole) return false
  if (!dispatch) return true
  const from = $anchor.before(tableDepth)
  const to = $anchor.after(tableDepth)
  const tr = state.tr.delete(from, to)
  if (tr.doc.childCount === 0 || tr.doc.content.size === 0) {
    // 整篇只有这一张表：删完补一个空段落，否则文档无块可落光标
    tr.insert(0, state.schema.nodes.paragraph.create())
  }
  tr.setSelection(TextSelection.near(tr.doc.resolve(Math.min(from, tr.doc.content.size))))
  dispatch(tr.scrollIntoView())
  return true
}

/** 指针离开图片后，滚动静默再多保持这么久（PM 的 flush 是异步的，可能晚一拍） */
const IMAGE_HOVER_LINGER_MS = 400

interface Props {
  path: string
  markdown: string
  onChange: (markdown: string) => void
  editable?: boolean
  /** 源码分栏右侧：把滚动容器交给父级做同步滚动 */
  partnerScrollRef?: MutableRefObject<HTMLDivElement | null>
  splitPane?: boolean
  onSplitScrollerReady?: () => void
  splitAuthorityRef?: MutableRefObject<'cm' | 'prose'>
  onProseMirrorRoot?: (root: HTMLElement | null) => void
  /** 分屏左侧改稿时暂停 replaceAll，避免右侧闪动 / 滚到顶 */
  pauseRemoteSync?: boolean
}

function joinPath(dir: string, relative: string) {
  const parts = `${dir}/${relative}`.split(/[\\/]/)
  const stack: string[] = []
  parts.forEach((part, index) => {
    if (!part && index === 0) {
      stack.push('')
      return
    }
    if (part === '.' || part === '') return
    if (part === '..') {
      stack.pop()
      return
    }
    stack.push(part)
  })
  return stack.join('/')
}

export function WysiwygEditor({
  path,
  markdown,
  onChange,
  editable = true,
  partnerScrollRef,
  onSplitScrollerReady,
  splitAuthorityRef,
  onProseMirrorRoot,
  splitPane = false,
  pauseRemoteSync = false,
}: Props) {
  const hostRef = useRef<HTMLDivElement>(null)
  const scrollRef = useRef<HTMLDivElement>(null)
  /**
   * 指针是否正停在图片块上；`imageHoverUntilRef` 是「离开图片后」的 linger 截止时间。
   * 鼠标移到图片上时 Crepe 会改 DOM，ProseMirror 的 DOMObserver 随后在异步 flush 里
   * 把陈旧的 DOM 选区补成新选区并调用 scrollToSelection——正文里原本没有光标时
   * （刚打开文件、焦点在侧栏）画面会突然滚到别处。这一步发生在 mousedown 之前，
   * 所以只要指针在图片上（不管停多久）或刚离开 linger 未到，handleScrollToSelection
   * 一律拦截。
   */
  const imageHoveringRef = useRef(false)
  const imageHoverUntilRef = useRef(0)
  const editableRef = useRef(editable)
  editableRef.current = editable
  const pathRef = useRef(path)
  /** 内嵌视频列表：从 ProseMirror 文档收集到的视频节点（按出现顺序渲染，key 用 index） */
  const [embeddedVideos, setEmbeddedVideos] = useState<Array<{ pos: number; src: string; caption: string }>>([])
  const onChangeRef = useRef(onChange)
  const onSplitScrollerReadyRef = useRef(onSplitScrollerReady)
  const onProseMirrorRootRef = useRef(onProseMirrorRoot)
  const trackRef = useRef(false)
  const splitPaneRef = useRef(splitPane)
  splitPaneRef.current = splitPane
  const pauseRemoteSyncRef = useRef(pauseRemoteSync)
  pauseRemoteSyncRef.current = pauseRemoteSync
  const lastEmitted = useRef(markdown)
  /** 刚在正文里编辑（含 Ctrl+V）时，禁止用 store 整篇盖回编辑器 */
  const localEditUntilRef = useRef(0)
  const splitApplyRafRef = useRef(0)
  const splitApplyTimerRef = useRef(0)
  const lastSplitApplyRef = useRef(0)
  const crepeRef = useRef<Crepe | null>(null)
  const [ready, setReady] = useState(false)
  const uiTheme = useM((s) => s.theme)
  const [tableBar, setTableBar] = useState<{
    left: number
    top: number
    width: number
  } | null>(null)
  const [tableMenu, setTableMenu] = useState(false)
  const [gridMenu, setGridMenu] = useState(false)
  const [gridHover, setGridHover] = useState<{ rows: number; cols: number } | null>(null)
  const [tableSize, setTableSize] = useState<{ rows: number; cols: number } | null>(null)
  const [, setInTable] = useState(false)
  const [editorMenu, setEditorMenu] = useState<{
    x: number
    y: number
    active: EditorAction[]
    mode?: 'doc' | 'code'
  } | null>(null)
  const [selectionBar, setSelectionBar] = useState<{
    anchor: SelectionAnchor
    active: EditorAction[]
  } | null>(null)
  const selBarTimerRef = useRef(0)
  const [linkDialog, setLinkDialog] = useState<
    | { kind: 'prose'; ranges: { from: number; to: number }[] }
    | { kind: 'cm'; label: string; apply: (href: string) => void }
    | null
  >(null)
  /** 右键菜单若来自代码块，记下那一个 CodeMirror，动作要作用在它上面 */
  const menuCmRef = useRef<EditorView | null>(null)
  /** 行内公式源码浮层实例：Esc 取消时用它记下的撤销栈快照整体回滚 */
  const inlineMathRef = useRef<MInlineMathTooltip | null>(null)
  /**
   * 行内公式源码编辑会话：期间 PM 的实时写回不往 store 发（避免把草稿记进统一历史），
   * 提交（Enter / 失焦）时由 mathFlushRef 一次性发出最终 markdown；取消（Esc）什么都不发。
   */
  const mathEditingRef = useRef(false)
  const mathFlushRef = useRef<((raw: string) => void) | null>(null)
  /** 六点抓手点击后打开的块操作菜单；pos 为块起始位置 */
  const [blockMenu, setBlockMenu] = useState<{ x: number; y: number; pos: number } | null>(null)
  const [rowGrips, setRowGrips] = useState<{ index: number; x: number; y: number }[]>([])
  const [colGrips, setColGrips] = useState<{ index: number; x: number; y: number }[]>([])
  const [dropIndex, setDropIndex] = useState<number | null>(null)
  const [nearRow, setNearRow] = useState<number | null>(null)
  const [nearCol, setNearCol] = useState<number | null>(null)
  const [dragPoint, setDragPoint] = useState<{ x: number; y: number } | null>(null)
  const [dropLine, setDropLine] = useState<{ x: number; y: number; w: number; h: number } | null>(null)
  const dragRef = useRef<{
    kind: 'row' | 'col'
    from: number
    to: number
    grab: number
    slots: { start: number; size: number }[]
  } | null>(null)
  const tableRef = useRef<HTMLTableElement | null>(null)
  const pinTableRef = useRef<HTMLTableElement | null>(null)
  const syncTableBarRafRef = useRef<number | null>(null)

  pathRef.current = path
  onChangeRef.current = onChange
  onSplitScrollerReadyRef.current = onSplitScrollerReady
  onProseMirrorRootRef.current = onProseMirrorRoot

  /** 选区浮动格式条：只对真实正文文本选区显示，位置和动作都以 DOM 选区为准 */
  const computeSelectionBarNow = () => {
    const hide = () => setSelectionBar(null)
    const view = crepeRef.current?.editor.ctx.get(editorViewCtx)
    if (!view?.state || !editableRef.current || !view.editable) {
      hide()
      return
    }
    if (isEditorPointerSelecting() || hasHeldDragSelection(view)) {
      hide()
      return
    }
    if (document.querySelector('.emd')) {
      hide()
      return
    }
    if (document.activeElement !== view.dom) {
      hide()
      return
    }
    const state = view.state
    const sel = state.selection
    if (!(sel instanceof TextSelection) || sel.empty) {
      hide()
      return
    }
    if (sel.$from.depth !== sel.$to.depth || !sel.$from.sameParent(sel.$to)) {
      hide()
      return
    }
    const parent = sel.$from.parent
    if (!parent.isTextblock || parent.type.name === 'code_block') {
      hide()
      return
    }
    if (!state.doc.textBetween(sel.from, sel.to).length) {
      hide()
      return
    }
    const domSel = document.getSelection()
    if (!domSel || domSel.isCollapsed || !domSel.rangeCount) {
      hide()
      return
    }
    const range = domSel.getRangeAt(0)
    if (!view.dom.contains(range.startContainer) || !view.dom.contains(range.endContainer)) {
      hide()
      return
    }
    const elOf = (node: Node) => (node.nodeType === 1 ? (node as Element) : node.parentElement)
    const excluded = '.milkdown-code-block, .milkdown-latex-inline-edit, .cm-editor'
    if (elOf(range.startContainer)?.closest(excluded) || elOf(range.endContainer)?.closest(excluded)) {
      hide()
      return
    }
    try {
      const from = view.posAtDOM(range.startContainer, range.startOffset)
      const to = view.posAtDOM(range.endContainer, range.endOffset)
      if (from === to) {
        hide()
        return
      }
    } catch {
      hide()
      return
    }
    const rects = Array.from(range.getClientRects()).filter((r) => r.width > 0 || r.height > 0)
    let left: number
    let top: number
    let right: number
    let bottom: number
    if (rects.length) {
      left = Math.min(...rects.map((r) => r.left))
      top = Math.min(...rects.map((r) => r.top))
      right = Math.max(...rects.map((r) => r.right))
      bottom = Math.max(...rects.map((r) => r.bottom))
    } else {
      const rect = range.getBoundingClientRect()
      if (rect.width === 0 && rect.height === 0) {
        hide()
        return
      }
      left = rect.left
      top = rect.top
      right = rect.right
      bottom = rect.bottom
    }
    const scRect = scrollRef.current?.getBoundingClientRect()
    if (scRect && (bottom <= scRect.top + 2 || top >= scRect.bottom - 2)) {
      hide()
      return
    }
    const anchor: SelectionAnchor = {
      left: Math.round(left),
      top: Math.round(top),
      right: Math.round(right),
      bottom: Math.round(bottom),
    }
    const active = [
      ...new Set([...activeEditorActions(state), ...activeHeldSelectionMarks(view)]),
    ] as EditorAction[]
    setSelectionBar((prev) => {
      if (
        prev &&
        prev.anchor.left === anchor.left &&
        prev.anchor.top === anchor.top &&
        prev.anchor.right === anchor.right &&
        prev.anchor.bottom === anchor.bottom &&
        prev.active.length === active.length &&
        prev.active.every((item, index) => item === active[index])
      ) {
        return prev
      }
      return { anchor, active }
    })
  }

  const scheduleSelectionBar = () => {
    if (selBarTimerRef.current) return
    // 用 timer 而不是 rAF：窗口隐藏 / 后台节流时 rAF 不跑，松手后格式条会漏显示
    selBarTimerRef.current = window.setTimeout(() => {
      selBarTimerRef.current = 0
      computeSelectionBarNow()
    }, 0)
  }

  useEffect(() => {
    if (!ready) return
    const refresh = () => scheduleSelectionBar()
    document.addEventListener('selectionchange', refresh)
    document.addEventListener('focusin', refresh, true)
    document.addEventListener('focusout', refresh, true)
    window.addEventListener('resize', refresh)
    const scroller = scrollRef.current
    scroller?.addEventListener('scroll', refresh, { passive: true })
    return () => {
      document.removeEventListener('selectionchange', refresh)
      document.removeEventListener('focusin', refresh, true)
      document.removeEventListener('focusout', refresh, true)
      window.removeEventListener('resize', refresh)
      scroller?.removeEventListener('scroll', refresh)
      if (selBarTimerRef.current) {
        window.clearTimeout(selBarTimerRef.current)
        selBarTimerRef.current = 0
      }
    }
  }, [ready])

  /** 六点抓手的块操作：以块起始位置为准，改动后落回合理的光标 */
  const runBlockMenuAction = useCallback(
    (action: 'insert-before' | 'insert-after' | 'duplicate' | 'cut' | 'delete', pos: number) => {
      const view = crepeRef.current?.editor.ctx.get(editorViewCtx)
      if (!view) return
      const node = view.state.doc.nodeAt(pos)
      if (!node) return

      if (action === 'insert-before' || action === 'insert-after') {
        const paragraph = view.state.schema.nodes.paragraph
        if (!paragraph) return
        const at = action === 'insert-before' ? pos : pos + node.nodeSize
        const tr = view.state.tr.insert(at, paragraph.create())
        tr.setSelection(TextSelection.near(tr.doc.resolve(at + 1), 1))
        view.dispatch(tr.scrollIntoView())
        view.focus()
        return
      }

      if (action === 'duplicate') {
        view.dispatch(view.state.tr.insert(pos + node.nodeSize, node).scrollIntoView())
        view.focus()
        return
      }

      if (action === 'delete') {
        const tr = view.state.tr.delete(pos, pos + node.nodeSize)
        tr.setSelection(TextSelection.near(tr.doc.resolve(Math.min(pos, tr.doc.content.size)), -1))
        view.dispatch(tr.scrollIntoView())
        view.focus()
        return
      }

      // 剪切：先把这一块写成 Markdown 放进剪贴板，成功后再删
      const markdown = crepeRef.current?.editor.action(getMarkdown({ from: pos, to: pos + node.nodeSize })) ?? ''
      void writeClipboardText(markdown).then((ok) => {
        if (!ok) return
        const live = view.state.doc.nodeAt(pos)
        if (!live) return
        const tr = view.state.tr.delete(pos, pos + live.nodeSize)
        tr.setSelection(TextSelection.near(tr.doc.resolve(Math.min(pos, tr.doc.content.size)), -1))
        view.dispatch(tr.scrollIntoView())
        view.focus()
      })
    },
    []
  )

  // 代码块语言选择器：输入过滤，回车确认后收起，列表贴在按钮下沿、不伸出编辑区
  useEffect(() => {
    /** 程序化关菜单时抑制 onPickerOpen，否则 click 会把下拉又打开 */
    const closeLanguageButton = (button: HTMLButtonElement) => {
      if (button.dataset.expanded !== 'true') return
      button.dataset.mPickerSuppressOpen = '1'
      button.click()
      window.requestAnimationFrame(() => {
        delete button.dataset.mPickerSuppressOpen
      })
    }
    const closePicker = (picker: HTMLElement) => {
      const button = picker.parentElement?.querySelector<HTMLButtonElement>('.language-button')
      if (button) closeLanguageButton(button)
    }
  /** 同时只保留一个语言菜单；keep 为当前要打开的那颗按钮 */
    const closeOtherLanguagePickers = (keep?: HTMLButtonElement | null) => {
      document
        .querySelectorAll<HTMLButtonElement>('.milkdown .language-button[data-expanded="true"]')
        .forEach((button) => {
          if (keep && button === keep) return
          const picker = button.parentElement?.querySelector<HTMLElement>('.language-picker')
          if (picker) clearPickerPosition(picker)
          detachInlineLanguage(button)
          closeLanguageButton(button)
        })
    }
    const clearPanelPosition = (panel: HTMLElement) => {
      panel.style.position = ''
      panel.style.left = ''
      panel.style.top = ''
      panel.style.right = ''
      panel.style.bottom = ''
      panel.style.zIndex = ''
    }
    const clearPickerPosition = (picker: HTMLElement) => {
      pinPickerShell(picker)
      const panel = picker.querySelector<HTMLElement>('.list-wrapper')
      if (panel) clearPanelPosition(panel)
    }
    const hiddenPickerSearch = (picker: HTMLElement) =>
      picker.querySelector<HTMLInputElement>('.search-input')

    const languageMatchesQuery = (name: string, query: string) => languageNameMatches(name, query)

    /** Crepe 会把「当前语言」强行排在最前，即使不匹配搜索词；这里按输入再筛一遍 */
    const pickerFromTarget = (target: HTMLElement) => {
      const inPicker = target.closest<HTMLElement>('.milkdown .language-picker')
      if (inPicker) return inPicker
      if (target.classList.contains('m-lang-inline')) {
        return target.parentElement?.querySelector<HTMLElement>('.language-picker') ?? null
      }
      return null
    }

    const visibleLanguageItems = (picker: HTMLElement) =>
      Array.from(
        picker.querySelectorAll<HTMLElement>('.language-list-item:not(.no-result)')
      ).filter((item) => !item.hidden && item.style.display !== 'none')

    const applyLanguageFilterUI = (picker: HTMLElement, query: string) => {
      const q = query.trim()
      const items = picker.querySelectorAll<HTMLElement>('.language-list-item:not(.no-result)')
      let visible = 0
      items.forEach((item) => {
        const name = (item.dataset.language ?? item.textContent ?? '').trim()
        const match = languageMatchesQuery(name, q)
        item.style.display = match ? '' : 'none'
        item.hidden = !match
        item.tabIndex = match ? 0 : -1
        if (match) visible++
      })
      const list = picker.querySelector<HTMLElement>('.language-list')
      let empty = picker.querySelector<HTMLElement>('.language-list-item.no-result')
      if (!empty && list && q.length > 0 && visible === 0) {
        empty = document.createElement('li')
        empty.className = 'language-list-item no-result'
        empty.textContent = '没有匹配的语言'
        list.appendChild(empty)
      }
      if (empty) {
        const show = q.length > 0 && visible === 0
        empty.style.display = show ? '' : 'none'
        empty.hidden = !show
      }
    }

    /** 别把搜索词写进 Crepe 的隐藏框。它会把「当前语言」从结果里拿掉，powershell 这种只命中自己的词就会变成没有匹配 */
    const syncPickerFilter = (picker: HTMLElement, query: string) => {
      const hidden = hiddenPickerSearch(picker)
      if (hidden && hidden.value) {
        hidden.value = ''
        hidden.dispatchEvent(new Event('input', { bubbles: true }))
      }
      if (picker.dataset.mFilterWatch !== '1') {
        picker.dataset.mFilterWatch = '1'
        const observer = new MutationObserver(() => {
          if (picker.dataset.mFiltering === '1') return
          const button = picker.parentElement?.querySelector<HTMLButtonElement>('.language-button')
          const inline = button ? inlineLangInput(button) : null
          picker.dataset.mFiltering = '1'
          applyLanguageFilterUI(picker, inline?.value ?? '')
          picker.dataset.mFiltering = '0'
        })
        observer.observe(picker, { childList: true, subtree: true })
      }
      picker.dataset.mFiltering = '1'
      applyLanguageFilterUI(picker, query)
      picker.dataset.mFiltering = '0'
      window.requestAnimationFrame(() => {
        if (!picker.isConnected) return
        picker.dataset.mFiltering = '1'
        applyLanguageFilterUI(picker, query)
        picker.dataset.mFiltering = '0'
      })
    }

    const langDrafts = new WeakMap<HTMLButtonElement, { value: string; sel: number }>()
    const langInlineMap = new WeakMap<HTMLButtonElement, HTMLInputElement>()
    const inlineLangInput = (button: HTMLButtonElement) => {
      const mapped = langInlineMap.get(button)
      if (mapped?.isConnected) return mapped
      return null
    }

    const lockLanguageButtonWidth = (button: HTMLButtonElement) => {
      const width = Math.round(button.getBoundingClientRect().width)
      if (width <= 0) return
      button.dataset.mLangWidth = String(width)
      button.style.width = `${width}px`
      button.style.minWidth = `${width}px`
      button.style.maxWidth = `${width}px`
    }

    const unlockLanguageButtonWidth = (button: HTMLButtonElement) => {
      button.style.removeProperty('width')
      button.style.removeProperty('min-width')
      button.style.removeProperty('max-width')
      delete button.dataset.mLangWidth
    }

    const placeInlineOverButton = (button: HTMLButtonElement, input: HTMLInputElement) => {
      const tools = button.parentElement
      if (!tools) return
      const gap = button.getBoundingClientRect()
      const host = tools.getBoundingClientRect()
      const icon = button.querySelector('.expand-icon')
      const iconW = icon?.getBoundingClientRect().width ?? 14
      const textW = Math.max(28, Math.round(gap.width - iconW - 2))
      input.style.top = `${Math.round(gap.top - host.top)}px`
      input.style.left = `${Math.round(gap.left - host.left)}px`
      input.style.height = '24px'
      input.style.width = `${textW}px`
      input.style.fontSize = '11px'
    }

    const detachInlineLanguage = (button: HTMLButtonElement) => {
      const input = langInlineMap.get(button)
      input?.remove()
      langInlineMap.delete(button)
      langDrafts.delete(button)
      delete button.dataset.mEditing
      unlockLanguageButtonWidth(button)
    }

    const readLanguageButtonLabel = (button: HTMLButtonElement) => {
      for (const node of button.childNodes) {
        if (node.nodeType === Node.TEXT_NODE) {
          const text = node.textContent?.trim() ?? ''
          if (text) return text
        }
      }
      return 'text'
    }

    /** 选中语言后必须拆掉行内输入框，否则会一直留着筛选时打的字（如 java） */
    const finalizeLanguagePicker = (button: HTMLButtonElement, picker: HTMLElement) => {
      const hidden = hiddenPickerSearch(picker)
      if (hidden) hidden.value = ''
      clearPickerPosition(picker)
      detachInlineLanguage(button)
      closeLanguageButton(button)
    }

    const commitInlineLanguage = (button: HTMLButtonElement, picker: HTMLElement) => {
      const input = inlineLangInput(button)
      const query = input?.value.trim() ?? ''
      if (!query) {
        closePicker(picker)
        finalizeLanguagePicker(button, picker)
        return
      }
      const chosen = bestItem(picker, query)
      if (chosen) {
        chosen.click()
        finalizeLanguagePicker(button, picker)
        return
      }
      const items = picker.querySelectorAll<HTMLElement>('.language-list-item:not(.no-result)')
      const exact = Array.from(items).find(
        (item) =>
          (item.dataset.language ?? item.textContent ?? '').trim().toLowerCase() === query.toLowerCase()
      )
      if (exact) {
        exact.click()
        finalizeLanguagePicker(button, picker)
      } else {
        closePicker(picker)
        finalizeLanguagePicker(button, picker)
      }
    }

    const ensureInlineLanguageInput = (button: HTMLButtonElement) => {
      const picker = button.parentElement?.querySelector<HTMLElement>('.language-picker')
      const tools = button.parentElement
      if (!picker || !tools) return
      if (button.dataset.expanded !== 'true') {
        detachInlineLanguage(button)
        return
      }
      let input = inlineLangInput(button)
      const draft = langDrafts.get(button)
      // 语言为空时输入框从空开始（"Text" 只是展示占位，不是真的语言）
      const blockLang = button.closest<HTMLElement>('.milkdown-code-block')?.dataset.mLang
      const current = draft?.value ?? (blockLang === '' ? '' : readLanguageButtonLabel(button))
      const isNew = !input
      if (!input) {
        input = document.createElement('input')
        input.type = 'text'
        input.className = 'm-lang-inline'
        input.spellcheck = false
        input.autocomplete = 'off'
        input.setAttribute('aria-label', '代码块语言')
        tools.appendChild(input)
        langInlineMap.set(button, input)
        input.addEventListener('input', () => {
          const value = input!.value
          langDrafts.set(button, {
            value,
            sel: input!.selectionStart ?? value.length,
          })
          syncPickerFilter(picker, value)
        })
        input.addEventListener('keydown', (event) => {
          if (event.key === 'Enter') {
            event.preventDefault()
            event.stopPropagation()
            commitInlineLanguage(button, picker)
          } else if (event.key === 'Escape') {
            event.preventDefault()
            event.stopPropagation()
            closePicker(picker)
          }
        })
        input.addEventListener('click', (event) => event.stopPropagation())
        input.addEventListener('mousedown', (event) => event.stopPropagation())
      }
      lockLanguageButtonWidth(button)
      button.dataset.mEditing = '1'
      input.value = current
      placeInlineOverButton(button, input)
      if (isNew) syncPickerFilter(picker, current)
      else syncPickerFilter(picker, input.value)
      const sel = draft?.sel ?? current.length
      window.requestAnimationFrame(() => {
        input!.focus({ preventScroll: true })
        // 刚打开时全选已有语言，直接输入即替换；有草稿则回到上次光标位置
        if (draft) input!.setSelectionRange(sel, sel)
        else input!.setSelectionRange(0, current.length)
      })
    }
    const onPickerTypeIn = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing) return
      if (event.metaKey || event.ctrlKey || event.altKey) return
      if (event.key.length !== 1) return
      const button = document.querySelector<HTMLButtonElement>('.milkdown .language-button[data-expanded="true"]')
      if (!button) return
      const input = inlineLangInput(button)
      if (!input) return
      const target = event.target as HTMLElement | null
      if (target === input) return
      const block = button.closest('.milkdown-code-block')
      if (!block?.contains(target ?? null)) return
      if (target?.closest('.cm-editor')) return
      event.preventDefault()
      event.stopPropagation()
      input.focus({ preventScroll: true })
      const start = input.selectionStart ?? input.value.length
      const end = input.selectionEnd ?? input.value.length
      input.value = input.value.slice(0, start) + event.key + input.value.slice(end)
      const cursor = start + 1
      input.setSelectionRange(cursor, cursor)
      input.dispatchEvent(new Event('input', { bubbles: true }))
    }
    /** Crepe 会把 left/top 写在 .language-picker 上；编辑器滚动区有 container-type，fixed 会错位 */
    const pinPickerShell = (picker: HTMLElement) => {
      picker.style.removeProperty('left')
      picker.style.removeProperty('top')
      picker.style.removeProperty('bottom')
      picker.style.removeProperty('position')
      picker.style.setProperty('top', 'calc(100% + 4px)', 'important')
      picker.style.setProperty('right', '0', 'important')
      picker.style.setProperty('left', 'auto', 'important')
    }
    const placePicker = (picker: HTMLElement) => {
      const button = picker.parentElement?.querySelector<HTMLElement>('.language-button')
      const panel = picker.querySelector<HTMLElement>('.list-wrapper')
      if (!button || button.dataset.expanded !== 'true' || !panel) return
      pinPickerShell(picker)
      clearPanelPosition(panel)
      panel.style.removeProperty('width')
      panel.style.removeProperty('min-width')
      panel.style.removeProperty('max-width')
    }
    const repositionOpenPickers = () => {
      document.querySelectorAll<HTMLButtonElement>('.milkdown .language-button[data-expanded="true"]').forEach((button) => {
        const picker = button.parentElement?.querySelector<HTMLElement>('.language-picker')
        if (picker) placePicker(picker)
        const input = inlineLangInput(button)
        if (input) placeInlineOverButton(button, input)
      })
    }
    const bestItem = (picker: HTMLElement, query: string) => {
      const items = visibleLanguageItems(picker)
      const q = query.trim().toLowerCase()
      const rank = (item: HTMLElement) => {
        const name = (item.dataset.language ?? item.textContent ?? '').trim().toLowerCase()
        if (!q) return item.getAttribute('aria-selected') === 'true' ? 0 : 3
        if (name === q) return 0
        if (name.startsWith(q)) return 1
        if (languageMatchesQuery(name, q)) return 2
        return 9
      }
      return items
        .map((item) => ({ item, rank: rank(item) }))
        .filter((entry) => entry.rank < 9)
        .sort((a, b) => a.rank - b.rank)[0]?.item
    }
    const onPickerKey = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null
      if (!target) return
      const picker = pickerFromTarget(target)
      if (!picker) return
      placePicker(picker)
      const items = visibleLanguageItems(picker)
      const button = picker.parentElement?.querySelector<HTMLButtonElement>('.language-button')
      const inline = button ? inlineLangInput(button) : null

      if (target.classList.contains('m-lang-inline')) {
        if (event.key === 'ArrowDown' && items.length) {
          event.preventDefault()
          event.stopPropagation()
          items[0].focus()
        } else if (event.key === 'ArrowUp' && items.length) {
          event.preventDefault()
          event.stopPropagation()
          items[items.length - 1].focus()
        }
        return
      }

      if (target.classList.contains('language-list-item')) {
        const index = items.indexOf(target)
        if (event.key === 'ArrowDown') {
          event.preventDefault()
          if (index >= items.length - 1) {
            inline?.focus()
          } else {
            items[index + 1]?.focus()
          }
        } else if (event.key === 'ArrowUp') {
          event.preventDefault()
          if (index <= 0) {
            inline?.focus()
          } else {
            items[index - 1]?.focus()
          }
        } else if (event.key === 'Enter') {
          event.preventDefault()
          event.stopPropagation()
          target.click()
          if (button) finalizeLanguagePicker(button, picker)
        } else if (event.key === 'Escape') {
          event.preventDefault()
          event.stopPropagation()
          closePicker(picker)
        }
      }
    }
    const onPickerInput = (event: Event) => {
      const target = event.target as HTMLElement | null
      const picker = target?.closest<HTMLElement>('.milkdown .language-picker')
      if (!picker) return
      window.requestAnimationFrame(() => {
        const button = picker.parentElement?.querySelector<HTMLButtonElement>('.language-button')
        const inline = button ? inlineLangInput(button) : null
        const query = inline?.value ?? ''
        applyLanguageFilterUI(picker, query)
        placePicker(picker)
      })
    }
    const onPickerOutside = (event: Event) => {
      const target = event.target as HTMLElement | null
      document.querySelectorAll<HTMLButtonElement>('.milkdown .language-button[data-expanded="true"]').forEach((button) => {
        const picker = button.parentElement?.querySelector<HTMLElement>('.language-picker')
        const inline = inlineLangInput(button)
        if (!picker || !target) return
        if (button.contains(target) || picker.contains(target) || target === inline) return
        const block = button.closest('.milkdown-code-block')
        const inSameBlockEditor = Boolean(block && target.closest('.cm-editor') && block.contains(target))
        if (!inSameBlockEditor) commitInlineLanguage(button, picker)
        else finalizeLanguagePicker(button, picker)
      })
    }
    const syncPickerOpen = (button: HTMLButtonElement) => {
      const picker = button.parentElement?.querySelector<HTMLElement>('.language-picker')
      if (!picker) return
      if (button.dataset.expanded !== 'true') {
        clearPickerPosition(picker)
        detachInlineLanguage(button)
        return
      }
      closeOtherLanguagePickers(button)
      placePicker(picker)
      ensureInlineLanguageInput(button)
    }
    const onLanguageButtonDown = (event: Event) => {
      const target = event.target as HTMLElement | null
      const button = target?.closest<HTMLButtonElement>('.milkdown .language-button')
      if (!button || target?.classList.contains('m-lang-inline')) return
      if (button.dataset.expanded !== 'true') {
        closeOtherLanguagePickers(button)
        lockLanguageButtonWidth(button)
      }
    }
    const onLanguageListPick = (event: Event) => {
      const target = event.target as HTMLElement | null
      const item = target?.closest<HTMLElement>('.language-list-item:not(.no-result)')
      if (!item) return
      const picker = item.closest<HTMLElement>('.language-picker')
      const button = picker?.parentElement?.querySelector<HTMLButtonElement>('.language-button')
      if (!button || !picker) return
      window.requestAnimationFrame(() => finalizeLanguagePicker(button, picker))
    }
    const onPickerOpen = (event: Event) => {
      const target = event.target as HTMLElement | null
      const button = target?.closest<HTMLButtonElement>('.milkdown .language-button')
      if (!button || target?.classList.contains('m-lang-inline')) return
      if (button.dataset.mPickerSuppressOpen === '1') return
      if (button.dataset.expanded === 'true') closeOtherLanguagePickers(button)
      if (!button.dataset.mLangWidth) lockLanguageButtonWidth(button)
      window.requestAnimationFrame(() => syncPickerOpen(button))
    }
    document.addEventListener('mousedown', onLanguageButtonDown, true)
    document.addEventListener('keydown', onPickerTypeIn, true)
    document.addEventListener('keydown', onPickerKey, true)
    document.addEventListener('input', onPickerInput, true)
    document.addEventListener('click', onPickerOutside, true)
    document.addEventListener('click', onLanguageListPick, true)
    document.addEventListener('click', onPickerOpen, true)
    window.addEventListener('resize', repositionOpenPickers)
    window.addEventListener('scroll', repositionOpenPickers, true)
    return () => {
      document.removeEventListener('mousedown', onLanguageButtonDown, true)
      document.removeEventListener('keydown', onPickerTypeIn, true)
      document.removeEventListener('keydown', onPickerKey, true)
      document.removeEventListener('input', onPickerInput, true)
      document.removeEventListener('click', onPickerOutside, true)
      document.removeEventListener('click', onLanguageListPick, true)
      document.removeEventListener('click', onPickerOpen, true)
      window.removeEventListener('resize', repositionOpenPickers)
      window.removeEventListener('scroll', repositionOpenPickers, true)
      document.querySelectorAll<HTMLButtonElement>('.milkdown .language-button').forEach(detachInlineLanguage)
    }
  }, [])

  // Typora 式：工具条是表格顶边的一条，宽度和表格一致，左右端与表格对齐
  const syncTableBar = useCallback(() => {
    const table = tableRef.current
    if (!table || !table.isConnected) {
      setTableBar(null)
      setTableSize(null)
      setRowGrips([])
      setColGrips([])
      return
    }
    const view = crepeRef.current?.editor.ctx.get(editorViewCtx)
    const fromDoc = view ? tableMapSize(view.state) : null
    setTableSize(
      fromDoc ?? { rows: table.rows.length, cols: table.rows[0]?.cells.length ?? 0 }
    )
    const box = table.getBoundingClientRect()
    const scroller = scrollRef.current
    const scRect = scroller?.getBoundingClientRect() ?? null
    const visibleTop = scRect ? scRect.top : 0
    const visibleBottom = scRect ? scRect.bottom : window.innerHeight
    const visibleLeft = scRect ? scRect.left : 0
    const visibleRight = scRect ? scRect.right : window.innerWidth
    if (box.width < 40 || box.bottom <= visibleTop + 1 || box.top >= visibleBottom - 1) {
      setTableBar(null)
      setRowGrips([])
      setColGrips([])
      return
    }
    const width = Math.round(box.width)
    // 工具条视觉位置在 style.top 上方 (高度 + 6px 间距)；表格顶部滚出可视区时直接隐藏，不跟着吸顶下移
    const barVisualOffset = 28 + 6
    if (box.top - barVisualOffset < visibleTop + 4) {
      setTableBar(null)
      setRowGrips([])
      setColGrips([])
      return
    }
    const bar = {
      left: Math.round(Math.max(visibleLeft + 8, Math.min(box.left, Math.max(visibleLeft + 8, visibleRight - width - 8)))),
      top: Math.round(box.top),
      width,
    }
    setTableBar((prev) =>
      prev && prev.left === bar.left && prev.top === bar.top && prev.width === bar.width ? prev : bar
    )
    setRowGrips(
      Array.from(table.rows)
        .map((row, index) => {
          const rect = row.getBoundingClientRect()
          return { index, x: Math.round(rect.left - 18), y: Math.round(rect.top + rect.height / 2) }
        })
        .filter((grip) => grip.y >= visibleTop + 8 && grip.y <= visibleBottom - 8)
    )
    const head = table.rows[0]
    setColGrips(
      head
        ? Array.from(head.cells)
            .map((cell, index) => {
              const rect = cell.getBoundingClientRect()
              // 贴在表格上沿的边线上，不要缩进到表头单元格里
              return { index, x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top) }
            })
            .filter((grip) => grip.x >= visibleLeft && grip.x <= visibleRight && grip.y >= visibleTop + 2 && grip.y <= visibleBottom - 4)
        : []
    )
  }, [])

  const scheduleSyncTableBar = useCallback(() => {
    if (syncTableBarRafRef.current != null) return
    syncTableBarRafRef.current = window.requestAnimationFrame(() => {
      syncTableBarRafRef.current = null
      syncTableBar()
    })
  }, [syncTableBar])

  useEffect(() => {
    const host = hostRef.current
    const scroller = scrollRef.current
    if (!host) return
    let disposed = false
    let created = false
    let initializing = true
    let editor: Crepe | null = null
    let registeredView: ProseEditorView | null = null
    let disposeBlankClick: (() => void) | null = null
    let disposeHeadingHover: (() => void) | null = null
    const getFoldView = () => {
      const crepe = crepeRef.current
      if (!crepe) return null
      try {
        return crepe.editor.ctx.get(editorViewCtx)
      } catch {
        return null
      }
    }
    trackRef.current = false

    const onCodeCopyClick = (event: MouseEvent) => {
      const btn = (event.target as HTMLElement).closest('.copy-button')
      if (!(btn instanceof HTMLButtonElement) || !host.contains(btn)) return
      event.preventDefault()
      event.stopPropagation()
      const block = btn.closest('.milkdown-code-block')
      const cmRoot = block?.querySelector('.cm-editor')
      const cm = cmRoot ? EditorView.findFromDOM(cmRoot as HTMLElement) : null
      // 选区跨进了本块：块头「复制」跟 Ctrl+C 取同一份文本（正文 + 整块），
      // 否则视觉上是「整块被选中」、点复制却只给块内文本，两边对不上。
      const foldView = getFoldView()
      const fromSelection =
        foldView && block instanceof HTMLElement ? crossBlockCopyFor(foldView, host, block) : null
      const text =
        fromSelection ??
        cm?.state.doc.toString() ??
        block?.querySelector('.cm-content')?.textContent ??
        ''
      if (!text) {
        useM.getState().showToast('没有可复制的内容', 'error')
        return
      }
      void writeClipboardText(text).then((ok) => {
        if (!ok) {
          useM.getState().showToast('复制失败', 'error')
          return
        }
        useM.getState().showToast('已复制')
        const block = btn.closest('.milkdown-code-block')
        if (!(block instanceof HTMLElement)) return
        block.classList.add('is-copied')
        const pending = Number(block.dataset.copyTimer || 0)
        if (pending) window.clearTimeout(pending)
        const timer = window.setTimeout(() => {
          block.classList.remove('is-copied')
          delete block.dataset.copyTimer
        }, 1400)
        block.dataset.copyTimer = String(timer)
      })
    }
    const markLinkCopied = (preview: HTMLElement) => {
      preview.classList.add('is-copied')
      const pending = Number(preview.dataset.copyTimer || 0)
      if (pending) window.clearTimeout(pending)
      const timer = window.setTimeout(() => {
        preview.classList.remove('is-copied')
        delete preview.dataset.copyTimer
      }, 1400)
      preview.dataset.copyTimer = String(timer)
    }

    const onLinkCopy = (event: PointerEvent) => {
      const icon = (event.target as HTMLElement | null)?.closest(
        '.milkdown-link-preview .link-icon, .milkdown-link-edit .link-icon'
      )
      if (!(icon instanceof HTMLElement)) return
      const preview = icon.closest('.milkdown-link-preview, .milkdown-link-edit')
      if (!(preview instanceof HTMLElement)) return
      const field = preview.querySelector('.input-area')
      const href =
        (field instanceof HTMLInputElement ? field.value.trim() : '') ||
        preview.querySelector('.link-display')?.textContent?.trim() ||
        ''
      if (!href) return
      void writeClipboardText(href).then((ok) => {
        if (!ok) {
          useM.getState().showToast('复制失败', 'error')
          return
        }
        markLinkCopied(preview)
        useM.getState().showToast('已复制')
      })
    }

    const fitLinkInput = (input: HTMLInputElement) => {
      if (typeof CSS !== 'undefined' && CSS.supports('field-sizing', 'content')) {
        input.style.width = ''
        return
      }
      const text = input.value || input.placeholder || ''
      const probe = document.createElement('span')
      const style = getComputedStyle(input)
      probe.textContent = text || ' '
      probe.style.cssText = `position:fixed;left:-9999px;top:0;visibility:hidden;white-space:pre;font:${style.fontSize} ${style.fontFamily};letter-spacing:${style.letterSpacing}`
      document.body.appendChild(probe)
      const width = Math.ceil(probe.getBoundingClientRect().width) + 4
      probe.remove()
      input.style.width = `${Math.min(280, Math.max(36, width))}px`
    }

    const onLinkInput = (event: Event) => {
      const input = event.target
      if (!(input instanceof HTMLInputElement)) return
      if (!input.classList.contains('input-area') || !input.closest('.milkdown-link-edit')) return
      fitLinkInput(input)
    }

    const onLinkTipHint = (event: Event) => {
      const target = event.target as HTMLElement | null
      const captionBtn = target?.closest('.milkdown-image-block .operation .operation-item')
      if (captionBtn instanceof HTMLElement && !captionBtn.dataset.hint) {
        captionBtn.title = '编辑图注'
        captionBtn.dataset.hint = '1'
      }
      const el = target?.closest(
        '.milkdown-link-preview .link-icon, .milkdown-link-preview .link-edit-button, .milkdown-link-preview .link-remove-button'
      )
      if (!(el instanceof HTMLElement) || el.dataset.hint) return
      el.title = el.classList.contains('link-icon')
        ? '复制链接'
        : el.classList.contains('link-edit-button')
          ? '编辑链接'
          : '取消链接'
      el.dataset.hint = '1'
    }

    host.addEventListener('click', onCodeCopyClick, true)
    document.addEventListener('pointerdown', onLinkCopy)
    document.addEventListener('pointerover', onLinkTipHint)
    document.addEventListener('focusin', onLinkInput)
    document.addEventListener('input', onLinkInput)

    void (async () => {
      const languages = await loadEditorLanguages()
      if (disposed) return
      const crepe = new Crepe({
      root: host,
      defaultValue: markdown,
      features: {
        [Crepe.Feature.TopBar]: false,
        [Crepe.Feature.AI]: false,
        [Crepe.Feature.Toolbar]: false,
      },
      featureConfigs: {
        [Crepe.Feature.BlockEdit]: {
          blockHandle: {
            getOffset: () => 4,
            getPosition: mBlockHandlePosition,
            getPlacement: mBlockHandlePlacement,
            floatingUIOptions: mBlockHandleFloating,
          },
        },
        [Crepe.Feature.Placeholder]: { text: '开始书写，或按 / 唤起命令…', mode: 'block' },
        // 拖拽落点指示线：Crepe 默认 color=false，等于不显示，这里用主题色
        // virtual=false：虚拟光标插件会把原生 caret 透明掉，再按 DOM 选区 rect 自己画，
        // 行内代码 / 行内公式里 rect 取不到或被盖住，光标就整个看不见；改回原生 caret
        [Crepe.Feature.Cursor]: { color: 'var(--accent)', width: 3, virtual: false },
        [Crepe.Feature.LinkTooltip]: {
          inputPlaceholder: '粘贴链接',
        },
        [Crepe.Feature.CodeMirror]: {
          theme: codeBlockTheme,
          // 首屏就要带 drawSelection / Mod-a，勿等 create().then 再 patch（刷新后块内选区会缺样式）
          extensions: mCodeBlockExtensionPack(),
          // 普通代码块：编辑态默认源码、阅读态默认预览；Mermaid / 块级公式由 mermaid 观察器强制首屏预览
          previewOnlyByDefault: !editableRef.current,
          previewLabel: '预览',
          searchPlaceholder: '输入语言名…',
          noResultText: '没有匹配的语言',
          copyText: '复制',
          onCopy: () => {},
          previewToggleText: (only: boolean) => (only ? '编辑' : '预览'),
          previewToggleButton: (only: boolean) => (only ? '编辑源码' : '预览'),
          previewLoading: '正在绘制图表…',
          renderPreview: (language: string, content: string) => {
            return buildVisualBlockPreview(language, content)
          },
        },
        [Crepe.Feature.ImageBlock]: {
          blockCaptionPlaceholderText: '添加图注…',
          onUpload: async (file: File) => {
            // 视频不走图片的 saveImage（那会把数据塞进 dataURL）：不复制文件，直接写路径
            const filePath = window.m?.file?.pathForFile(file) || ''
            if (filePath && isVideoPathLike(filePath)) {
              const docPath = pathRef.current
              try {
                if (docPath && !docPath.startsWith('m://')) return await bridge.file.pathForDoc(docPath, filePath)
              } catch {
                /* 退回绝对路径 */
              }
              return filePath.replace(/\\/g, '/')
            }
            const dataUrl = await readAsDataURL(file)
            const docPath = pathRef.current
            if (!docPath || docPath.startsWith('m://')) return dataUrl
            return bridge.fs.saveImage(docPath, dataUrl, file.name)
          },
          proxyDomURL: async (url: string) => {
            if (/^(https?:|data:|blob:|m:)/i.test(url)) return url
            // 视频块由插件渲染 <video>，不需要走图片的 base64 代理（大视频会把内存撑爆）
            if (isVideoPathLike(url)) return url
            const docPath = pathRef.current
            if (!docPath || docPath.startsWith('m://')) return url
            const base = docPath.replace(/[\\/][^\\/]*$/, '').replace(/\\/g, '/')
            const absolute = url.startsWith('file://')
              ? decodeURI(url.replace(/^file:\/\/\//, ''))
              : joinPath(base, url)
            try {
              const base64 = await bridge.fs.readBase64(absolute)
              return base64 ? `data:${mimeOf(absolute)};base64,${base64}` : url
            } catch {
              return url
            }
          },
        },
      },
    })
      editor = crepe
      crepeRef.current = crepe

      /** 必须在 LaTeX 等 feature 之后覆盖，否则 latex 会走内置 KaTeX HTML 而不是 m-formula */
      crepe.editor.config((ctx) => {
        // 覆盖 Crepe 行内公式浮层：源码编辑直接走正文事务，撤销/重做与正文共用一套历史
        ctx.set(
          'INLINE_LATEX_TOOLTIP_SPEC' as unknown as Parameters<typeof ctx.set>[0],
          {
            view: (view: ProseEditorView) => {
              const tip = new MInlineMathTooltip(view, {
                onSessionChange: (active) => {
                  if (active) {
                    mathEditingRef.current = true
                    return
                  }
                  // 会话没走 commitMathEditor 就结束了（如选区被外部改走）：把已写进 PM 的值收口发出
                  if (mathEditingRef.current) {
                    mathEditingRef.current = false
                    const crepeNow = crepeRef.current
                    if (crepeNow) mathFlushRef.current?.(crepeNow.getMarkdown())
                  }
                },
              })
              inlineMathRef.current = tip
              return tip
            },
          } as unknown as Parameters<typeof ctx.set>[1]
        )
        // 内嵌视频保真：mdast 阶段把 `![说明](x.mp4)` 的 alt 挪到 title（→ caption），
        // 让 Crepe 原生 image-block 解析拿到正确 caption，首次解析不丢说明文字
        ctx.update(remarkPluginsCtx, (prev) => [
          ...prev,
          { plugin: mVideoRemarkPlugin as unknown as (typeof prev)[number]['plugin'], options: {} },
        ])
        ctx.update(prosePluginsCtx, (prev) => [
          ...prev,
          mProseCaretPlugin(),
          createHeadingFoldPlugin(path),
          createCodeFoldPlugin(path),
          // 文档内嵌视频：隐藏图片节点、在原位放锚点，播放器由外层 EmbeddedVideo 统一 portal 渲染
          // （编辑态与阅读态共用同一套控件，只动视图层，不改文档结构）
          createVideoBlockPlugin(),
        ])
        ctx.update(codeBlockConfig.key, (prev) => ({
          ...prev,
          languages,
          renderPreview: wrapCodeBlockRenderPreview(prev.renderPreview),
        }))
        ctx.update(blockConfig.key, (prev) => ({
          ...prev,
          filterNodes: mBlockNodesFilter,
        }))
      })

    /** 把 PM 当前的 markdown 发给上层（分屏时先按行对账，避免重排表格空格） */
    const emitMarkdownToStore = (raw: string) => {
      if (initializing || trackRef.current) return
      const out = splitPaneRef.current ? reconcileSerializedMarkdown(lastEmitted.current, raw) : raw
      if (out === lastEmitted.current) return
      localEditUntilRef.current = Date.now() + 4000
      lastEmitted.current = out
      onChangeRef.current(out)
    }
    /** 阅读态需要单独渲染的内嵌视频列表：直接读 PM 文档（比解析 markdown 更准，不怕写法差异） */
    function syncEmbeddedVideos(crepeInstance: Crepe) {
      try {
        const view = crepeInstance.editor.ctx.get(editorViewCtx)
        if (!view?.state) return
        const next = collectEmbeddedVideos(view.state.doc)
        setEmbeddedVideos((prev) => (sameEmbeddedVideos(prev, next) ? prev : next))
      } catch {
        /* 编辑器尚未就绪 */
      }
    }
    mathFlushRef.current = emitMarkdownToStore

    crepe.on((listener) => {
      listener.markdownUpdated((ctx, next) => {
        // 行内公式源码编辑中：草稿式实时写回先不发；提交时由 commitMathEditor 一次性 flush，
        // 取消时什么都不发——store 与统一撤销栈里都不会出现被取消的编辑。
        if (mathEditingRef.current) return
        // 统一撤销 / 重做刚把正文整篇换回旧内容时，Milkdown 200ms 防抖里还挂着替换前的旧事务，
        // 它序列化出来的是「被撤销掉的内容」，与当前视图不一致：直接丢弃，
        // 否则按完 Ctrl+Z 过 200ms 旧内容又被写回 store，看起来像撤销没生效
        try {
          if (next !== crepe.getMarkdown()) return
        } catch {
          /* 读取失败时照常发出 */
        }
        emitMarkdownToStore(next)
        try {
          const view = ctx.get(editorViewCtx)
          if (view?.state) {
            const list = collectEmbeddedVideos(view.state.doc)
            setEmbeddedVideos((prev) => (sameEmbeddedVideos(prev, list) ? prev : list))
          }
        } catch {
          /* 忽略 */
        }
      })
      listener.selectionUpdated((ctx, selection) => {
        if (disposed || !selection) return
        const view = ctx.get(editorViewCtx)
        if (!view?.state) return
        scheduleSelectionBar()
        if (isEditorPointerSelecting()) {
          return
        }
        const anchor = view.domAtPos(selection.from).node
        const element =
          anchor.nodeType === 1 ? (anchor as HTMLElement) : (anchor.parentElement as HTMLElement | null)
        const block = element?.closest('.ProseMirror > *') as HTMLElement | null
        host.querySelectorAll('.is-current-block').forEach((node) => node.classList.remove('is-current-block'))
        block?.classList.add('is-current-block')
        syncCodeBlocksInSelection(view, host)
        syncCodeBlockLanguageLabels(host)
        // 选区一改（点击 / Shift+扩展 / 输入），松手时存下的块内精确区间就作废了
        bridge.editor.copyState(hasCrossBlockDragSelection(view))

        if (!editableRef.current) {
          tableRef.current = null
          setInTable(false)
          setTableBar(null)
          return
        }

        // 工具条贴在整张表的上沿，左右端与表格对齐
        try {
          const selection = view.state.selection
          const tableNode =
            selection instanceof NodeSelection && selection.node.type.name === 'table'
          let table =
            (element?.closest('table') as HTMLTableElement | null) ??
            (tableNode
              ? (((view.nodeDOM(selection.from) as HTMLElement | null)?.closest('table') as
                  | HTMLTableElement
                  | null) ?? null)
              : null)
          // 点表格边线时是 CellSelection，domAtPos 可能落在表格外，沿选区祖先把表节点找回来
          if (!table) {
            const $from = selection.$from
            for (let depth = $from.depth; depth > 0; depth -= 1) {
              if ($from.node(depth).type.name !== 'table') continue
              const dom = view.nodeDOM($from.before(depth)) as HTMLElement | null
              table = (dom?.matches?.('table') ? dom : dom?.querySelector?.('table')) as
                | HTMLTableElement
                | null
              break
            }
          }
          // 选中文字时让位给 Milkdown 的格式条，否则两条会叠在一起，也没法给单元格内容加格式
          const pickingText = selection instanceof TextSelection && !selection.empty
          const inside = !!table && !pickingText
          if (pickingText) {
            tableRef.current = null
            setInTable(false)
            setTableBar(null)
          } else if (inside && table) {
            pinTableRef.current = table
            tableRef.current = table
            setInTable(true)
            scheduleSyncTableBar()
          } else if (pinTableRef.current?.isConnected) {
            tableRef.current = pinTableRef.current
            setInTable(true)
            scheduleSyncTableBar()
          } else {
            tableRef.current = null
            setInTable(false)
            setTableBar(null)
          }
        } catch {
          tableRef.current = null
          setInTable(false)
          setTableBar(null)
        }
      })
    })

    void crepe
      .create()
      .then(() => {
      created = true
      if (disposed) {
        void crepe.destroy()
        return
      }
      lastEmitted.current = crepe.getMarkdown()
      initializing = false
      try {
        crepe.editor.ctx.update(blockConfig.key, (prev) => ({
          ...prev,
          filterNodes: mBlockNodesFilter,
        }))
        const view = crepe.editor.ctx.get(editorViewCtx)
        registeredView = view
        registerProseView(path, view)
        disposeBlankClick = installMBlankClick(view)
        disposeHeadingHover = installHeadingRowHover(view)
        setMProseViewGetter(() => {
          const current = crepeRef.current
          if (!current) return null
          try {
            return current.editor.ctx.get(editorViewCtx)
          } catch {
            return null
          }
        })
        view.dom.setAttribute('spellcheck', 'false')
        onProseMirrorRootRef.current?.(view.dom)
        // 标题开头退格应并进上一行。Milkdown 默认会在这里降一级，表现为删掉一个 #
        const keepHeading = proseKeymap({
          Backspace: (state, dispatch, editorView) => {
            const { $from, empty } = state.selection
            if (!empty || $from.parentOffset !== 0 || $from.parent.type.name !== 'heading') return false
            joinBackward(state, dispatch, editorView)
            return true
          },
        })
        // 整表层级（Ctrl+A 选到表格）按删除：整张表删掉，而不是只清空单元格内容
        const mTableDelete = proseKeymap({
          Backspace: (state, dispatch) => deleteWholeSelectedTable(state, dispatch),
          Delete: (state, dispatch) => deleteWholeSelectedTable(state, dispatch),
        })
        // Ctrl+A 逐级选择：必须排在 Milkdown 的基础 keymap 前面，否则会被「直接全选」抢走
        const mSelectAll = proseKeymap({
          'Mod-a': (state, dispatch, editorView) => {
            const active = document.activeElement
            if (active?.closest('.milkdown-code-block .cm-editor')) return false
            const sel = state.selection
            const doc = state.doc
            // 层级边界先收拢到文本端点：单元格与其唯一段落、列表项与首段可能重合，
            // 不先去重会出现「按了没反应」的一级
            const snapStep = (step: SelectStep): SelectStep =>
              step.from <= 0 && step.to >= doc.content.size
                ? step
                : {
                    ...step,
                    from: snapTextPos(doc, step.from, 1) ?? step.from,
                    to: snapTextPos(doc, step.to, -1) ?? step.to,
                  }
            const next = selectAllSteps(state)
              .map(snapStep)
              .find((step) => sel.from > step.from || sel.to < step.to)
            if (!next) return false
            if (!dispatch) return true
            // 拖选留下的冻结整格 / 跨块选区还挂着时先收掉，否则染色和原生选区会盖住新选区
            if (editorView && hasHeldDragSelection(editorView)) {
              clearCrossBlockDragSelection(editorView)
              unfreezeProseSelectionSync()
            }
            const atEnd = next.from <= 0 && next.to >= doc.content.size
            if (atEnd) {
              dispatch(state.tr.setSelection(new AllSelection(doc)))
            } else if (next.cells) {
              // 整表层级用 CellSelection：模型上是真正的表格选区，视觉由整格染色统一绘制
              dispatch(state.tr.setSelection(CellSelection.create(doc, next.cells.first, next.cells.last)))
            } else {
              // Ctrl+A 第一级（选中整格文字）：标记一下，让 syncCellsNow 按整格染色；
              // 不带这个标记的普通 TextSelection（如双击选词）即使恰好覆盖整格文字也不会整格染色。
              armSelectAllCell(next.from, next.to)
              dispatch(state.tr.setSelection(TextSelection.create(doc, next.from, next.to)))
            }
            if (!atEnd) hintSelectAllNext()
            return true
          },
        })
        view.updateState(
          view.state.reconfigure({
            plugins: [
              mSelectAll,
              mTableDelete,
              ...view.state.plugins,
              keepHeading,
              createMSelectionSpanPlugin(() => hostRef.current),
              createMHistorySyncPlugin(() =>
                crepeRef.current
                  ? {
                      getMarkdown: () => crepeRef.current?.getMarkdown() ?? '',
                      shouldEmit: () => !trackRef.current && !initializing && !mathEditingRef.current,
                      onMarkdown: (md) => emitMarkdownToStore(md),
                    }
                  : null
              ),
            ],
          })
        )
        const prev = view.props
        view.setProps({
          ...prev,
          handleScrollToSelection: (editorView) => {
            if (isEditorPointerSelecting()) return true
            if (splitPaneRef.current) return true
            // 指针停在图片上（或刚离开 linger 未到）：PM 的异步 flush 会补选区并滚过去，
            // 直接拦掉。与「选区是图片节点」互为兜底，覆盖 hover 期间和点完之后两段。
            if (imageHoveringRef.current || performance.now() < imageHoverUntilRef.current) return true
            // 选区本身就是图片节点（单击图片产生的 NodeSelection）：图片是用户刚点中的，
            // 必然已在视野里，不需要 PM 再补滚一次。
            if (editorView.state.selection instanceof NodeSelection) {
              const node = editorView.state.doc.nodeAt(editorView.state.selection.from)
              if (node?.type.name === 'image-block') return true
            }
            return prev.handleScrollToSelection?.(editorView) ?? false
          },
          handleDOMEvents: {
            ...prev.handleDOMEvents,
            mousedown(view, event) {
              if (prev.handleDOMEvents?.mousedown?.(view, event)) return true
              if (!editableRef.current || event.button !== 0 || !event.shiftKey) return false
              const target = event.target as HTMLElement
              const block = target.closest('.milkdown-code-block')
              if (!block || !host.contains(block)) return false
              try {
                const raw = view.posAtDOM(block, 0)
                const $pos = view.state.doc.resolve(raw)
                for (let depth = $pos.depth; depth > 0; depth -= 1) {
                  if ($pos.node(depth).type.name !== 'code_block') continue
                  const start = $pos.before(depth)
                  const end = $pos.after(depth)
                  const { anchor } = view.state.selection
                  const newFrom = Math.min(anchor, start)
                  const newTo = Math.max(anchor, end)
                  if (newFrom === view.state.selection.from && newTo === view.state.selection.to) {
                    return false
                  }
                  view.dispatch(
                    view.state.tr.setSelection(TextSelection.create(view.state.doc, newFrom, newTo))
                  )
                  event.preventDefault()
                  return true
                }
              } catch {
                /* 忽略 */
              }
              return false
            },
          },
        })
      } catch (err) {
        console.warn('[WysiwygEditor] selection plugin setup failed', err)
      }
      applyMCodeBlockMirrorTheme(crepe)
      setReady(true)
      crepe.setReadonly(!editableRef.current)
      // schema 建好后给 image-block 打视频保真补丁：视频节点序列化保留 ![说明](x.mp4)。
      // 解析侧的 alt→caption 由 remark 插件（mVideoRemarkPlugin）在首次解析前完成，这里只管序列化。
      try {
        const schema = crepe.editor.ctx.get(editorViewCtx).state.schema
        patchVideoImageBlockSchema(schema)
      } catch {
        /* 打不上补丁只会退化成 Crepe 默认的 ![1.00](x.mp4) */
      }
      // 初始化完成后收集一遍文档内嵌视频（阅读态直接渲染它们）
      syncEmbeddedVideos(crepe)
      window.requestAnimationFrame(() => {
        if (splitPaneRef.current) requestMermaidScan()
        else refreshMermaid()
        syncCodeBlockLanguageLabels(host)
        syncCodeFoldButtons(host, getFoldView)
      })
      if (scroller) {
        if (splitPaneRef.current) onSplitScrollerReadyRef.current?.()
        else scroller.scrollTop = scrollMemory.get(path) ?? 0
      }
    })
      .catch((error) => {
        console.error('[WysiwygEditor] crepe.create failed', error)
        initializing = false
        if (!disposed) {
          setReady(true)
          useM.getState().showToast('编辑器准备失败，请刷新页面', 'error')
        }
      })
    })().catch((error) => {
      console.error('[WysiwygEditor] init failed', error)
      if (!disposed) {
        setReady(true)
        useM.getState().showToast('编辑器准备失败，请刷新页面', 'error')
      }
    })

    // 代码块由 Vue 异步渲染出来，结构变化时补一次语言占位标记（只扫新增节点，不跟整棵树）
    const langObserver = new MutationObserver((records) => {
      syncCodeFoldButtons(host, getFoldView)
      for (const record of records) {
        for (const node of Array.from(record.addedNodes)) {
          if (!(node instanceof HTMLElement)) continue
          if (node.matches?.('.milkdown-code-block') || node.querySelector?.('.milkdown-code-block')) {
            syncCodeBlockLanguageLabels(host)
            return
          }
        }
      }
    })
    langObserver.observe(host, { childList: true, subtree: true })

    return () => {
      disposed = true
      langObserver.disconnect()
      host.removeEventListener('click', onCodeCopyClick, true)
      document.removeEventListener('pointerdown', onLinkCopy)
      document.removeEventListener('pointerover', onLinkTipHint)
      document.removeEventListener('focusin', onLinkInput)
      document.removeEventListener('input', onLinkInput)
      if (scroller && !splitPaneRef.current) scrollMemory.set(path, scroller.scrollTop)
      crepeRef.current = null
      onProseMirrorRootRef.current?.(null)
      if (created) {
        disposeBlankClick?.()
        disposeHeadingHover?.()
        setMProseViewGetter(null)
        if (registeredView) unregisterProseView(path, registeredView)
        if (editor) void editor.destroy()
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [path])

  useEffect(() => {
    if (!splitPane || !ready) return
    const el = scrollRef.current
    if (partnerScrollRef && el) partnerScrollRef.current = el
  }, [splitPane, ready, partnerScrollRef])

  useEffect(() => {
    const crepe = crepeRef.current
    if (!crepe || !ready) return

    const applyRemote = (force = false) => {
      const host = hostRef.current
      const proseFocused =
        !!host &&
        !!document.activeElement &&
        host.contains(document.activeElement) &&
        splitAuthorityRef?.current !== 'cm'
      const liveMd = crepe.getMarkdown()
      // 统一撤销 / 重做下发的 markdown：必须绕过下面「焦点在正文时以本地为准」的守卫
      const fromHistory = isHistoryAppliedMarkdown(path, markdown)
      if (!force && !fromHistory && proseFocused && shouldPauseEditorSync()) return
      if (!force && !fromHistory && pauseRemoteSyncRef.current) return
      if (markdown === lastEmitted.current) return
      if (markdown === liveMd) {
        lastEmitted.current = markdown
        return
      }
      // 单栏 + 焦点在正文：store 与 PM 不一致时以编辑器为准（典型于粘贴后 React 慢一拍）
      if (!force && !fromHistory && !splitPaneRef.current && proseFocused) {
        if (Date.now() < localEditUntilRef.current || liveMd === lastEmitted.current) return
      }
      const view = crepe.editor.ctx.get(editorViewCtx)
      const scroller = scrollRef.current
      const scrollTop = scroller?.scrollTop ?? 0
      /** 分屏时按视口顶部锚点校正滚动：正文上方高度变化才补偿，下方打字完全不动 */
      let anchor: { pos: number; top: number } | null = null
      if (scroller && splitPaneRef.current) {
        try {
          const rect = scroller.getBoundingClientRect()
          const hit = view.posAtCoords({ left: rect.left + 12, top: rect.top + 2 })
          const coords = hit ? view.coordsAtPos(hit.pos) : null
          if (hit && coords) anchor = { pos: hit.pos, top: coords.top }
        } catch {
          /* 忽略 */
        }
      }
      const holdRatio = scroller && splitPaneRef.current ? scrollRatioOf(scroller) : null
      const priorMarkdown = crepe.getMarkdown()
      const immutableBefore = splitPaneRef.current
        ? immutableMarkdownFingerprint(priorMarkdown)
        : ''
      trackRef.current = true
      let didReplace = false
      const runReplace = () => {
        if (splitPaneRef.current) {
          crepe.editor.action(patchProseFromMarkdown(markdown))
        } else {
          crepe.editor.action(replaceAllPreservingUndo(markdown))
        }
        didReplace = true
      }
      const wrappedReplace = () => {
        if (splitPaneRef.current) {
          holdMermaidScanDuring(() => muteSplitScrollSync(runReplace))
        } else {
          runReplace()
        }
      }
      wrappedReplace()
      // 统一撤销 / 重做下发的整篇替换带 addToHistory:false，Milkdown 的 markdownUpdated 不会触发，
      // 内嵌视频列表（React 状态）不会跟着刷新：这里主动同步，否则撤销图注 / 链接后画面仍显示旧值
      try {
        const nextVideos = collectEmbeddedVideos(view.state.doc)
        setEmbeddedVideos((prev) => (sameEmbeddedVideos(prev, nextVideos) ? prev : nextVideos))
      } catch {
        /* 忽略 */
      }
      // 撤销把视频节点整块换掉时旧播放器被卸载，焦点会掉到 body，后续 Ctrl+Z 就没人接了；
      // 只在焦点真的落空时补回正文（用户在别处操作时不抢焦点）
      if (fromHistory) {
        requestAnimationFrame(() => {
          if (!document.activeElement || document.activeElement === document.body) {
            try {
              view.focus()
            } catch {
              /* 忽略 */
            }
          }
        })
      }
      /** 左侧改稿引起的正文重排/重锚定，不要回传给左侧滚动 */
      if (splitPaneRef.current) holdSplitScrollSync()
      const finish = () => {
        const release = () => {
          if (scroller) {
            muteSplitScrollSync(() => {
              if (anchor) {
                try {
                  scroller.scrollTop = scrollTop + (view.coordsAtPos(anchor.pos).top - anchor.top)
                  return
                } catch {
                  /* 锚点已随被替换的块消失，退回比例 */
                }
              }
              if (holdRatio != null) applyScrollRatio(scroller, holdRatio)
              else scroller.scrollTop = scrollTop
            })
          }
          trackRef.current = false
          if (didReplace) lastEmitted.current = markdown
          if (splitPaneRef.current && didReplace) {
            markSplitScrollMapDirtyDebounced()
            const immutableAfter = immutableMarkdownFingerprint(markdown)
            const shellHost = hostRef.current
            if (immutableBefore !== immutableAfter) {
              requestAnimationFrame(() => requestMermaidScan())
            } else {
              touchSplitPaneVisualShells(shellHost ?? document)
            }
          }
        }
        if (splitPaneRef.current) requestAnimationFrame(() => requestAnimationFrame(release))
        else window.setTimeout(release, 40)
      }
      finish()
    }

    /** 分屏左侧连续输入时按 ~90ms 节流应用，既实时又不让整篇解析拖慢按键 */
    const SPLIT_APPLY_MIN_MS = 90
    const queueRemote = () => {
      if (splitPaneRef.current) {
        if (splitApplyRafRef.current) window.cancelAnimationFrame(splitApplyRafRef.current)
        splitApplyRafRef.current = 0
        if (splitApplyTimerRef.current) window.clearTimeout(splitApplyTimerRef.current)
        const delay = Math.max(
          0,
          SPLIT_APPLY_MIN_MS - (performance.now() - lastSplitApplyRef.current)
        )
        const fire = () => {
          splitApplyRafRef.current = window.requestAnimationFrame(() => {
            splitApplyRafRef.current = 0
            lastSplitApplyRef.current = performance.now()
            applyRemote()
          })
        }
        if (delay <= 0) fire()
        else splitApplyTimerRef.current = window.setTimeout(fire, delay)
        return
      }
      applyRemote()
    }

    const crepeMd = markdown === lastEmitted.current ? markdown : crepe.getMarkdown()
    if (markdown !== lastEmitted.current && markdown !== crepeMd) {
      queueRemote()
    } else if (markdown === crepeMd) {
      lastEmitted.current = markdown
    }
    const endSel = onEditorSelectionEnd(() => {
      if (!splitPaneRef.current) return
      requestAnimationFrame(() => applyRemote(true))
    })
    return () => {
      endSel()
      if (splitApplyRafRef.current) window.cancelAnimationFrame(splitApplyRafRef.current)
      if (splitApplyTimerRef.current) window.clearTimeout(splitApplyTimerRef.current)
    }
  }, [markdown, ready, splitPane, pauseRemoteSync])

  useEffect(() => {
    const crepe = crepeRef.current
    if (!crepe || !ready) return
    crepe.setReadonly(!editable)
    if (!editable) {
      // 切到阅读模式：把代码块收回静态块，别让之前聚焦的块留着 contenteditable=true
      hostRef.current?.querySelectorAll<HTMLElement>('.milkdown-code-block').forEach((block) => {
        const root = block.querySelector<HTMLElement>('.cm-editor')
        const cm = root ? EditorView.findFromDOM(root) : null
        if (cm) setCodeBlockEditable(cm, false)
      })
      const active = document.activeElement
      if (active instanceof HTMLElement && hostRef.current?.contains(active)) active.blur()
      setEditorMenu(null)
      setSelectionBar(null)
      menuCmRef.current = null
      setInTable(false)
      setTableBar(null)
    }
  }, [editable, ready])

  useEffect(() => {
    const crepe = crepeRef.current
    if (!crepe || !ready) return
    applyMCodeBlockMirrorTheme(crepe)
  }, [uiTheme, ready])

  useEffect(() => {
    const scroller = scrollRef.current
    const onScroll = () => {
      const crepe = crepeRef.current
      if (scroller && crepe?.editor && !splitPaneRef.current)
        scrollMemory.set(pathRef.current, scroller.scrollTop)
      if (tableRef.current) syncTableBar()
    }
    scroller?.addEventListener('scroll', onScroll, { passive: true })
    window.addEventListener('resize', onScroll)
    return () => {
      scroller?.removeEventListener('scroll', onScroll)
      window.removeEventListener('resize', onScroll)
    }
  }, [syncTableBar])

  // 语言列表滚到头之后，把滚轮交给外层文档。代码块不再拦截，避免页面顿一下又弹回去
  useEffect(() => {
    const scroller = scrollRef.current
    if (!scroller) return
    const onWheel = (event: WheelEvent) => {
      if (!event.deltaY || event.ctrlKey) return
      const inner = (event.target as HTMLElement | null)?.closest('.language-list')
      if (!(inner instanceof HTMLElement) || !scroller.contains(inner)) return
      const max = inner.scrollHeight - inner.clientHeight
      if (max <= 1) return
      const goingUp = event.deltaY < 0
      const atEdge = goingUp ? inner.scrollTop <= 0 : inner.scrollTop + inner.clientHeight >= inner.scrollHeight - 1
      if (!atEdge) return
      event.preventDefault()
      scroller.scrollTop += event.deltaY
    }
    scroller.addEventListener('wheel', onWheel, { capture: true, passive: false })
    return () => scroller.removeEventListener('wheel', onWheel, { capture: true })
  }, [ready, path])

  useEffect(() => {
    const host = hostRef.current
    if (!host || !ready) return
    // DEV 探针需要拿到 EditorView（选区调试用），生产构建里这段会被摇掉
    if (import.meta.env.DEV) {
      ;(globalThis as unknown as { __mView?: unknown }).__mView =
        crepeRef.current?.editor.ctx.get(editorViewCtx) ?? null
    }
    return attachUnifiedCopy(host, () => crepeRef.current?.editor.ctx.get(editorViewCtx) ?? null, {
      editable: () => editableRef.current,
    })
  }, [ready, path])

  /** 跨块拖选：与 ready 绑定，避免刷新后 PM 插件未挂上时 pointermove 不同步 CM */
  useEffect(() => {
    if (!ready) return
    let dragRaf = 0
    // 同一位置 / 同一滚动位置不重复做整套计算：滚动时事件密集，重复帧是卡顿来源之一
    let lastDragKey = ''
    let lastDragDoc: unknown = null
    const runDrag = () => {
      /**
       * 同步冻结，不等 rAF：rAF 要等下一帧，这一帧里 PM 的 selectionchange
       * 已经把跨格选区折成 CellSelection 并重绘单元格，整格染色会被当场冲掉。
       */
      const host = hostRef.current
      const view = crepeRef.current?.editor.ctx.get(editorViewCtx)
      if (host && view?.state && isEditorPointerSelecting()) freezeProseSelectionSync(view)
      if (dragRaf) return
      dragRaf = window.requestAnimationFrame(() => {
        dragRaf = 0
        const h = hostRef.current
        const v = crepeRef.current?.editor.ctx.get(editorViewCtx)
        if (!h || !v?.state) return
        const ptr = getEditorSelectPointer()
        const key = ptr ? `${ptr.x}|${ptr.y}|${scrollRef.current?.scrollTop ?? 0}` : ''
        if (key && key === lastDragKey && lastDragDoc === v.state.doc) return
        lastDragKey = key
        lastDragDoc = v.state.doc
        // 指针按下时排队的 DOMObserver.flushSoon 可能在这期间把观察器重新接上，绘制前再关一次
        if (isEditorPointerSelecting()) freezeProseSelectionSync(v)
        // 代码块起手：拖到正文时把 PM head 跟上（正文起手交给原生绘制，松手时再定模型）
        refreshCrossBlockSelectionHead(v, h)
        syncCodeBlocksInSelection(v, h)
      })
    }
    const runEnd = () => {
      if (dragRaf) {
        window.cancelAnimationFrame(dragRaf)
        dragRaf = 0
      }
      lastDragKey = ''
      lastDragDoc = null
      const host = hostRef.current
      const view = crepeRef.current?.editor.ctx.get(editorViewCtx)
      if (!host || !view?.state) return
      finalizeProseCrossBlockSelection(view, host)
      syncCodeBlocksInSelection(view, host)
      /**
       * 跨过代码块 / 表格的选区必须继续冻结：一解冻，PM 会立刻把选区改写
       * （表格折回首格、代码块端点被夹掉），屏幕上的高亮当场消失。
       * 普通段落内的选区没有这个问题，解冻并把 DOM 选区读回模型，键盘操作才正常。
       */
      if (!shouldHoldSelectionAfterDrag()) {
        unfreezeProseSelectionSync()
        syncProseSelectionFromDom(view)
      }
      // 原生选区拿不到块内端点，右键菜单要靠这个标记才知道「有东西可复制」
      bridge.editor.copyState(hasCrossBlockDragSelection(view))
      scheduleSelectionBar()
    }
    const runStart = () => {
      lastDragKey = ''
      lastDragDoc = null
      setSelectionBar(null)
      const host = hostRef.current
      const view = crepeRef.current?.editor.ctx.get(editorViewCtx)
      if (!host || !view?.state) return
      // 新的点击：先解冻，让 PM 能正常处理这次按下（否则光标落不下去）
      unfreezeProseSelectionSync()
      beginDragSelectionAnchor(view, host)
      bridge.editor.copyState(false)
    }
    const offDrag = onEditorSelectionDrag(runDrag)
    const offEnd = onEditorSelectionEnd(runEnd)
    const offStart = onEditorSelectionStart(runStart)
    // 拖选时滚轮 / 触控板滚动：指针不动、内容在动，选区头也要跟着重新定位
    const scroller = scrollRef.current
    const onDragScroll = () => {
      if (isEditorPointerSelecting()) runDrag()
    }
    scroller?.addEventListener('scroll', onDragScroll, { passive: true })
    return () => {
      scroller?.removeEventListener('scroll', onDragScroll)
      offDrag()
      offEnd()
      offStart()
    }
  }, [ready, path])

  /**
   * 代码块「静态块」模式：非聚焦时内层 CodeMirror 的 contenteditable=false，
   * 浏览器原生选区不会再被这层嵌套的可编辑岛夹断；点进块内 / 获得焦点时才切回可编辑。
   * 只看标准代码块与已切到源码态的图表块；图表预览本身不进入编辑。
   */
  useEffect(() => {
    const host = hostRef.current
    if (!host || !ready) return
    const blockAt = (target: EventTarget | null): HTMLElement | null => {
      if (!(target instanceof Element)) return null
      const block = target.closest('.milkdown-code-block')
      return block instanceof HTMLElement && host.contains(block) ? block : null
    }
    const shouldActivate = (block: HTMLElement) =>
      block.dataset.mVisualUserEdit === '1' || !isMVisualCodeBlock(block)
    /** 按下后还没移动：松开成 click 才进编辑态；一拖选就保持静态，让原生选区跨过这块 */
    let press: { block: HTMLElement; x: number; y: number } | null = null
    const onPointerDown = (event: PointerEvent) => {
      press = null
      if (event.button !== 0 || !editableRef.current) return
      const target = event.target
      if (!(target instanceof Element)) return
      const block = blockAt(target)
      if (!block || !shouldActivate(block)) return
      if (
        target.closest(
          'button, .tools, .m-mermaid__bar, .m-code-fold, .milkdown-block-handle'
        )
      )
        return
      const content = target.closest('.cm-content')
      if (content && content.getAttribute('contenteditable') === 'true') return
      press = { block, x: event.clientX, y: event.clientY }
    }
    const onPointerMove = (event: PointerEvent) => {
      if (!press) return
      if (Math.abs(event.clientX - press.x) > 4 || Math.abs(event.clientY - press.y) > 4) {
        press = null
      }
    }
    const onClick = (event: MouseEvent) => {
      if (!press || event.button !== 0) return
      const { block: pressedBlock, x, y } = press
      press = null
      const target = event.target
      if (!(target instanceof Element)) return
      if (blockAt(target) !== pressedBlock || !shouldActivate(pressedBlock)) return
      const cm = codeMirrorOfBlock(pressedBlock)
      if (!cm) return
      setCodeBlockEditable(cm, true)
      cm.focus()
      const pos = cm.posAtCoords({ x, y })
      if (pos != null) cm.dispatch({ selection: { anchor: pos } })
      else placeCaretInCodeBlock(cm, x, y)
    }
    const onFocusIn = (event: FocusEvent) => {
      const block = blockAt(event.target)
      if (!block || !shouldActivate(block)) return
      const cm = codeMirrorOfBlock(block)
      if (cm) setCodeBlockEditable(cm, true)
    }
    const onFocusOut = (event: FocusEvent) => {
      const block = blockAt(event.target)
      if (!block) return
      window.setTimeout(() => {
        if (!block.isConnected || block.contains(document.activeElement)) return
        const cm = codeMirrorOfBlock(block)
        if (cm) setCodeBlockEditable(cm, false)
      }, 0)
    }
    const onEnableEdit = (event: Event) => {
      const block = blockAt(event.target)
      if (!block) return
      const cm = codeMirrorOfBlock(block)
      if (cm) setCodeBlockEditable(cm, true)
    }
    host.addEventListener('m-enable-code-edit', onEnableEdit)
    host.addEventListener('pointerdown', onPointerDown, true)
    host.addEventListener('pointermove', onPointerMove, true)
    host.addEventListener('click', onClick, true)
    host.addEventListener('focusin', onFocusIn, true)
    host.addEventListener('focusout', onFocusOut, true)
    return () => {
      host.removeEventListener('m-enable-code-edit', onEnableEdit)
      host.removeEventListener('pointerdown', onPointerDown, true)
      host.removeEventListener('pointermove', onPointerMove, true)
      host.removeEventListener('click', onClick, true)
      host.removeEventListener('focusin', onFocusIn, true)
      host.removeEventListener('focusout', onFocusOut, true)
    }
  }, [ready, path])

  /**
   * 点正文外的空白：现在点了完全没反应（事件落在 .ProseMirror 外面，PM 收不到）。
   * 按 Word / 飞书的直觉把光标放到最近的位置：最后一块下方 → 文档末尾，
   * 第一块上方 → 文档开头，左右留白 → 那一块的行首 / 行尾。
   */
  useEffect(() => {
    const scroller = scrollRef.current
    const host = hostRef.current
    if (!scroller || !host || !ready) return
    const onDown = (event: MouseEvent) => {
      if (event.button !== 0) return
      const target = event.target
      if (!(target instanceof Node) || !scroller.contains(target)) return
      if (target instanceof Element && target.closest('button, input, textarea, select, .m-table-bar, .milkdown-toolbar, .milkdown-latex-inline-edit, span[data-type="math_inline"], .m-embed-video__caption-line, .m-embed-video__caption-btn')) return
      const pm = host.querySelector<HTMLElement>('.ProseMirror')
      /**
       * 表格块的 padding：命中的是 wrapper 而不是单元格，PM 会把光标丢回表格外的上一块。
       * 这段空白归 M 自己管（判在 `pm.contains` 之前，否则轮不到）。
       */
      const tableBlock =
        target instanceof Element ? target.closest<HTMLElement>('.milkdown-table-block') : null
      if (tableBlock && !(target instanceof Element && target.closest('th, td'))) {
        const view = crepeRef.current?.editor.ctx.get(editorViewCtx)
        if (view?.state) {
          unfreezeProseSelectionSync()
          if (placeCaretInTableBlank(view, tableBlock, event.clientX, event.clientY)) {
            event.preventDefault()
          }
        }
        return
      }
      if (pm && pm.contains(target)) {
        /**
         * 行距 / 块间距这类「不在任何一行里」的点：Chrome 会把 y 归到最近行但丢掉 x，
         * 光标因此跑到行末。这里只修正坐标，行内点击原样交给 PM。
         */
        const view = crepeRef.current?.editor.ctx.get(editorViewCtx)
        if (view?.state) {
          /**
           * 焦点还在代码块里、点的却是代码块外面时，PM 的 mousedown 不会生效。
           *
           * 实测焦点轨迹：`focusout .cm-content → focusin .ProseMirror → focusout .ProseMirror
           * → focusin .cm-content`。浏览器先把焦点交给正文，紧接着代码块 node view 的
           * `selectNode()` 调 `cm.focus()` 又抢了回去 —— 它的 `stopEvent()` 恒为 true，
           * PM 拿不到这次点击，选区就停在代码块里，表现成「点外面没反应 / 光标留在代码块底部」。
           *
           * 提前把焦点交给 PM，mousedown 就能正常落点。点在代码块内部时不能碰，否则 CM 失焦。
           */
          const insideCodeBlock = target instanceof Element && !!target.closest('.milkdown-code-block')
          /** preventScroll 必须带上：默认 focus 会把代码块滚进视口，页面一移动，PM 随后按原坐标落点就会偏到别的块 */
          if (!insideCodeBlock && document.activeElement !== view.dom) {
            view.dom.focus({ preventScroll: true })
          }
          unfreezeProseSelectionSync()
          if (placeCaretOnNearestLine(view, pm, event.clientX, event.clientY)) {
            event.preventDefault()
            /** PM 在 view.dom 的冒泡阶段还会拿原坐标再算一次，会把刚设好的光标覆盖回行末 */
            event.stopPropagation()
          }
        }
        return
      }
      const view = crepeRef.current?.editor.ctx.get(editorViewCtx)
      if (!view?.state) return
      unfreezeProseSelectionSync()
      if (placeCaretFromBlankClick(view, host, event.clientX, event.clientY)) {
        event.preventDefault()
      }
    }
    scroller.addEventListener('mousedown', onDown, true)
    return () => scroller.removeEventListener('mousedown', onDown, true)
  }, [ready, path])

  // 行内公式编辑浮层出现后自动聚焦内层源码编辑框并把光标放到末尾（不轮询、不反复全选，避免焦点抖动）
  useEffect(() => {
    if (!ready) return
    let focusedInner: HTMLElement | null = null
    let observedTip: HTMLElement | null = null
    let timer = 0
    const placeCaretAtEnd = (inner: HTMLElement) => {
      if (!(inner instanceof HTMLInputElement)) return
      try {
        inner.setSelectionRange(inner.value.length, inner.value.length)
      } catch {
        /* ignore */
      }
    }
    const mathSelected = (): boolean => {
      const view = crepeRef.current?.editor.ctx.get(editorViewCtx)
      const sel = view?.state?.selection
      return !!sel && sel instanceof NodeSelection && sel.node.type.name === 'math_inline'
    }
    const tryFocus = () => {
      const host = hostRef.current
      const tip = host?.querySelector<HTMLElement>('.milkdown-latex-inline-edit') ?? null
      const inner = tip?.querySelector<HTMLElement>('.m-math-input') ?? null
      if (!host || !mathSelected()) {
        focusedInner = null
        return
      }
      if (!tip || !inner || tip.getAttribute('data-show') === 'false') {
        focusedInner = null
        return
      }
      if (tip.getBoundingClientRect().height === 0) return
      if (focusedInner === inner) return
      focusedInner = inner
      window.clearTimeout(timer)
      // 等鼠标 click 事件结束（浏览器可能把焦点还给外层）后再聚焦，避免焦点来回切换造成抖动
      timer = window.setTimeout(() => {
        if (!mathSelected()) {
          focusedInner = null
          return
        }
        const liveTip = hostRef.current?.querySelector<HTMLElement>('.milkdown-latex-inline-edit')
        const liveInner = liveTip?.querySelector<HTMLElement>('.m-math-input')
        if (!liveTip || !liveInner || liveTip.getAttribute('data-show') === 'false' || liveTip.getBoundingClientRect().height === 0) {
          focusedInner = null
          return
        }
        focusedInner = liveInner
        if (document.activeElement === liveInner) return
        liveInner.focus({ preventScroll: true })
        placeCaretAtEnd(liveInner)
      }, 50)
    }
    let tipObserver: MutationObserver | null = null
    const bindTip = () => {
      const host = hostRef.current
      const tip = host?.querySelector<HTMLElement>('.milkdown-latex-inline-edit')
      if (!tip) return
      if (tip === observedTip) return
      observedTip = tip
      tipObserver?.disconnect()
      tipObserver = new MutationObserver(tryFocus)
      tipObserver.observe(tip, {
        attributes: true,
        attributeFilter: ['data-show', 'style'],
        childList: true,
        subtree: true,
      })
      tryFocus()
    }
    bindTip()
    // 浮层节点可能稍晚才挂载，短时间重试绑定
    let tries = 0
    const bindTimer = window.setInterval(() => {
      bindTip()
      tries += 1
      if (observedTip || tries > 20) window.clearInterval(bindTimer)
    }, 100)
    return () => {
      window.clearInterval(bindTimer)
      window.clearTimeout(timer)
      tipObserver?.disconnect()
    }
  }, [ready])

  useEffect(() => {
    if (!ready) return
    const onMathPointerDown = (event: PointerEvent) => {
      if (event.button !== 0) return
      const target = event.target
      if (!(target instanceof Node)) return
      const tip = hostRef.current?.querySelector<HTMLElement>('.milkdown-latex-inline-edit')
      if (!tip || tip.getAttribute('data-show') === 'false' || tip.getBoundingClientRect().height === 0) return
      if (tip.contains(target)) {
        if (target instanceof Element && target.closest('.container > button')) {
          event.preventDefault()
          event.stopPropagation()
          commitMathEditor(true)
        }
        return
      }
      // 再次点到当前正在编辑的公式本身（例如双击第二下）：保持编辑，不要把浮层关掉
      if (target instanceof Element) {
        const mathSpan = target.closest('span[data-type="math_inline"]')
        if (mathSpan && hostRef.current?.contains(mathSpan)) {
          const view = crepeRef.current?.editor.ctx.get(editorViewCtx)
          if (view) {
            try {
              const pos = view.posAtDOM(mathSpan, 0)
              const sel = view.state.selection
              if (sel instanceof NodeSelection && sel.from === pos) return
            } catch {
              /* 忽略坐标解析失败 */
            }
          }
        }
      }
      // 点到弹层外：收起公式编辑（源码已实时写回正文）
      commitMathEditor(true)
    }
    document.addEventListener('pointerdown', onMathPointerDown, true)
    return () => document.removeEventListener('pointerdown', onMathPointerDown, true)
  }, [ready])

  const commitMathEditor = (commit: boolean) => {
    const host = hostRef.current
    const view = crepeRef.current?.editor.ctx.get(editorViewCtx)
    if (!host || !view?.state) return
    const sel = view.state.selection
    if (!(sel instanceof NodeSelection) || sel.node.type.name !== 'math_inline') return
    const tip = host.querySelector<HTMLElement>('.milkdown-latex-inline-edit')
    const input = tip?.querySelector<HTMLInputElement>('.m-math-input')
    try {
      const wasEditing = mathEditingRef.current
      // 先落下会话标记：后面 dispatch 引起的 tooltip 隐藏 / markdownUpdated 不再当作「取消」处理
      mathEditingRef.current = false
      const tr = view.state.tr
      if (commit) {
        // 输入通常已实时写回；这里兜底输入法合成未结束时的最后一次值
        if (input && input.value !== sel.node.attrs.value) {
          tr.setNodeAttribute(sel.from, 'value', input.value)
        }
      } else {
        const original = tip?.dataset.mOriginal
        if (original != null && original !== sel.node.attrs.value) {
          tr.setNodeAttribute(sel.from, 'value', original)
        }
        // Esc 取消要把这次编辑会话写入的历史步骤整体抹掉：撤销栈回到进入编辑前的快照，
        // 之后按撤销撤销的是上一步真实操作，而不是把「取消」再撤回来。
        // 记不到快照时至少不把还原动作记进历史。
        const snapshot = inlineMathRef.current?.getHistorySnapshot() ?? null
        if (snapshot) restoreHistorySnapshot(tr, snapshot)
        else tr.setMeta('addToHistory', false)
      }
      try {
        tr.setSelection(TextSelection.create(tr.doc, sel.to))
      } catch {
        /* 位置兜底失败时保持原选区 */
      }
      view.dispatch(tr.scrollIntoView())
      view.focus()
      // 提交时把整段编辑作为「一次改动」交给 store / 统一撤销栈；取消时不发任何东西
      if (commit && wasEditing) {
        const crepeNow = crepeRef.current
        if (crepeNow) mathFlushRef.current?.(crepeNow.getMarkdown())
      }
    } catch {
      /* 公式节点已变化时忽略 */
    }
  }

  useEffect(() => {
    const host = hostRef.current
    if (!host || !ready) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (!host.contains(event.target as Node)) return
      const targetEl = event.target instanceof Element ? event.target : null
      if (targetEl?.closest('.milkdown-latex-inline-edit .m-math-input')) {
        if (event.isComposing) return
        // 行内公式源码编辑框：回车 / Esc 结束编辑，撤销重做统一交给正文历史
        if (event.key === 'Enter' || event.key === 'Escape') {
          event.preventDefault()
          event.stopPropagation()
          commitMathEditor(event.key === 'Enter')
          return
        }
        if ((event.ctrlKey || event.metaKey) && !event.altKey) {
          const key = event.key.toLowerCase()
          let run: typeof undo | null = null
          if (key === 'z' && !event.shiftKey) run = undo
          else if (key === 'z' && event.shiftKey) run = redo
          else if (key === 'y' && !event.shiftKey) run = redo
          if (run) {
            event.preventDefault()
            event.stopPropagation()
            const view = crepeRef.current?.editor.ctx.get(editorViewCtx)
            if (view) {
              run(view.state, (tr) => view.dispatch(tr))
              const sel = view.state.selection
              if (!(sel instanceof NodeSelection && sel.node.type.name === 'math_inline')) {
                view.dom.focus({ preventScroll: true })
              }
            }
            return
          }
        }
        return
      }
      // 任何按键都会让「松手时的跨块选区」过期（方向键扩选 / Ctrl+A / 输入）。
      // 复制、剪切要留着它才能取到跨块内容，所以那两个键不清；Ctrl/Shift/Alt 等修饰键单独按下也不清。
      const isClipboardKey =
        (event.ctrlKey || event.metaKey) &&
        !event.altKey &&
        ['c', 'x'].includes(event.key.toLowerCase())
      const isModifierOnly = ['Control', 'Shift', 'Alt', 'Meta', 'OS', 'AltGraph', 'CapsLock'].includes(
        event.key
      )
      /**
       * 跨块选区松手后处于「冻结」状态（PM 不回读选区）。键盘一来就得解冻，
       * 否则模型里还是旧的选区，删除 / 输入会作用在错的地方。
       */
      if (!isClipboardKey && !isModifierOnly) {
        const view = crepeRef.current?.editor.ctx.get(editorViewCtx)
        if (view && (event.key === 'Delete' || event.key === 'Backspace') && hasCellDragSelection(view)) {
          // 整格选区：只清空格子内容、保留表格结构；不能先解冻，否则会被折回首格
          if (crossCellDeleteSelection(view)) {
            event.preventDefault()
            unfreezeProseSelectionSync()
            syncCodeBlocksInSelection(view, host)
            bridge.editor.copyState(false)
            return
          }
        }
        const held = view ? hasCrossBlockDragSelection(view) : false
        unfreezeProseSelectionSync()
        if (view && held && (event.key === 'Delete' || event.key === 'Backspace')) {
          // 跨块选区的删除自己来：模型里表达不了「跨代码块 + 表格」的选区
          if (crossBlockDeleteSelection(view)) {
            event.preventDefault()
            syncCodeBlocksInSelection(view, host)
            bridge.editor.copyState(false)
            return
          }
        }
        if (view) syncProseSelectionFromDom(view)
      }
      if (!isClipboardKey && !isModifierOnly && clearCrossBlockDragSelection()) {
        bridge.editor.copyState(false)
        // 快照一作废，块的整块染色也要跟着撤，否则会留在屏幕上没有对应选区
        const view = crepeRef.current?.editor.ctx.get(editorViewCtx)
        if (view) syncCodeBlocksInSelection(view, host)
      }
      const t = event.target
      if (!(event.ctrlKey || event.metaKey) || event.altKey) return
      const key = event.key.toLowerCase()
      const isUndo = key === 'z' && !event.shiftKey
      const isRedo = (key === 'z' && event.shiftKey) || (key === 'y' && !event.shiftKey)
      if (!isUndo && !isRedo) return
      // 其他输入框（语言选择等）不接管；行内公式输入框已在上面单独处理
      if (t instanceof HTMLElement && t.closest('input, textarea, .m-lang-inline')) return
      // 正文 / 块内 CM / 源码模式共用同一套 Markdown 撤销栈：这里始终吞掉按键，
      // 不再落到 ProseMirror 或块内 CodeMirror 自己的旧历史，避免两条历史互相顶。
      event.preventDefault()
      event.stopPropagation()
      if (!editableRef.current) return
      // 最后一下改动可能还在 markdownUpdated 的 200ms 防抖里：先落进 store / 历史，再撤销
      const crepeNow = crepeRef.current
      if (crepeNow) {
        const live = crepeNow.getMarkdown()
        if (live !== lastEmitted.current) mathFlushRef.current?.(live)
      }
      if (isUndo) applyUnifiedHistory(true)
      else applyUnifiedHistory(false)
    }
    host.addEventListener('keydown', onKeyDown, true)
    const onFocusIn = (event: FocusEvent) => {
      const t = event.target
      if (!(t instanceof Element)) return
      const block = t.closest('.milkdown-code-block')
      const inCmText = !!t.closest(
        '.milkdown-code-block .cm-editor, .milkdown-code-block .cm-content'
      )
      // 正在拖选 / 正文→块：保留 m-range-sel，否则失焦 CM 镜像高亮会突然没掉
      if (
        block instanceof HTMLElement &&
        inCmText &&
        !isEditorPointerSelecting() &&
        !isProseCrossBlockDrag()
      ) {
        block.classList.remove('m-range-sel')
      }
      if (!isProseCrossBlockDrag()) return
      if (!t.closest('.milkdown-code-block .cm-editor')) return
      const active = event.target
      if (active instanceof HTMLElement) active.blur()
      const view = crepeRef.current?.editor.ctx.get(editorViewCtx)
      view?.focus()
    }
    host.addEventListener('focusin', onFocusIn, true)
    return () => {
      host.removeEventListener('keydown', onKeyDown, true)
      host.removeEventListener('focusin', onFocusIn, true)
    }
  }, [ready, path])

  useEffect(() => {
    const host = hostRef.current
    if (!host) return

    const currentView = () => crepeRef.current?.editor.ctx.get(editorViewCtx) ?? null

    const selectText = (node: Node, from: number, to: number) => {
      const editor = currentView()
      if (!editor || to <= from) return false
      try {
        const start = editor.posAtDOM(node, from)
        const end = editor.posAtDOM(node, to)
        if (end <= start) return false
        editor.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, start, end)))
        editor.focus()
        return true
      } catch {
        return false
      }
    }

    // 找出鼠标下的一段路径文本，例如 Top\smsboosting\.env.production
    const pathTokenAt = (x: number, y: number) => {
      const doc = document as Document & {
        caretRangeFromPoint?: (x: number, y: number) => Range | null
      }
      const range = doc.caretRangeFromPoint?.(x, y)
      const node = range?.startContainer
      if (!range || !node || node.nodeType !== Node.TEXT_NODE) return null
      const text = node.nodeValue || ''
      const pattern = /(?:[A-Za-z]:[\\/]|(?:[\w.@$~-]+[\\/]))[\w.@$~\\/.-]*[\w@$~-]/g
      let match: RegExpExecArray | null
      while ((match = pattern.exec(text))) {
        const start = match.index
        const end = start + match[0].length
        if (range.startOffset >= start && range.startOffset <= end) return match[0]
      }
      return null
    }

    const modClick = (event: MouseEvent) => event.ctrlKey || event.metaKey
    let lastPointer = { x: 0, y: 0 }

    // 命中图片块内部任意空白（缩放热区、操作层以外的区域）都视为点在图片上
    // 视频块（m-video-block）由插件接管，不算图片点击，不打开灯箱/缩放
    const imageOfBlock = (target: HTMLElement | null) => {
      const block = target?.closest<HTMLElement>('.milkdown-image-block')
      if (!block || block.classList.contains('m-video-block')) return null
      if (target?.closest('.operation, .caption-input, button, input, textarea')) return null
      return block.querySelector<HTMLImageElement>('img[data-type="image-block"], img[data-type]')
    }

    const imageBlockSrcOf = (img: HTMLImageElement) => {
      const view = currentView()
      if (!view) return ''
      let raw = ''
      view.state.doc.descendants((node, pos) => {
        if (raw) return false
        if (node.type.name !== 'image-block' && node.type.name !== 'image') return true
        const dom = view.nodeDOM(pos)
        if (dom instanceof HTMLElement && dom.contains(img)) {
          raw = String(node.attrs.src || '')
          return false
        }
        return false
      })
      return raw
    }

    const syncModCursor = (mod: boolean, x: number, y: number) => {
      host.classList.toggle('is-mod-click', mod)
      if (!mod) {
        host.classList.remove('is-over-link', 'is-over-path')
        return
      }
      const hit = document.elementFromPoint(x, y)
      const overLink = !!hit?.closest('a[href]')
      const overPath =
        !!hit?.closest('td, th, code, p, li') && !!pathTokenAt(x, y)
      host.classList.toggle('is-over-link', overLink)
      host.classList.toggle('is-over-path', overPath)
    }

    const onMouseMove = (event: MouseEvent) => {
      lastPointer = { x: event.clientX, y: event.clientY }
      syncModCursor(modClick(event), event.clientX, event.clientY)
    }

    const onModKey = (event: KeyboardEvent) => {
      if (event.key !== 'Control' && event.key !== 'Meta') return
      if (event.repeat) return
      syncModCursor(event.type === 'keydown', lastPointer.x, lastPointer.y)
    }

    const clearModCursor = () => syncModCursor(false, lastPointer.x, lastPointer.y)

    const onClick = (event: MouseEvent) => {
      const target = event.target as HTMLElement | null
      // 快速单击行内公式时 ProseMirror 可能只给出 TextSelection，导致要双击才弹编辑框。
      // 这里显式把公式节点切成 NodeSelection，任何点击时长都稳定进入编辑。
      const mathSpan = target?.closest('span[data-type="math_inline"]') as HTMLElement | null
      if (mathSpan && host.contains(mathSpan)) {
        const view = crepeRef.current?.editor.ctx.get(editorViewCtx)
        if (view) {
          try {
            const pos = view.posAtDOM(mathSpan, 0)
            if (view.state.doc.nodeAt(pos)?.type.name === 'math_inline') {
              const sel = view.state.selection
              if (!(sel instanceof NodeSelection) || sel.from !== pos) {
                view.dispatch(
                  view.state.tr.setSelection(NodeSelection.create(view.state.doc, pos))
                )
              }
              event.preventDefault()
              event.stopPropagation()
              return
            }
          } catch {
            /* 忽略坐标解析失败 */
          }
        }
      }
      const anchor = target?.closest('a[href]') as HTMLAnchorElement | null
      if (anchor) {
        const href = anchor.getAttribute('href') || ''
        if (anchor.closest('.milkdown-link-preview, .milkdown-link-edit')) {
          if (!modClick(event) && anchor.classList.contains('link-display')) {
            event.preventDefault()
            event.stopPropagation()
            anchor
              .closest('.link-preview')
              ?.querySelector<HTMLElement>('.link-edit-button')
              ?.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true }))
          }
          return
        }
        if (!modClick(event)) {
          event.preventDefault()
          return
        }
        event.preventDefault()
        event.stopPropagation()
        openMarkdownLink(href, pathRef.current)
        return
      }
      const image = imageOfBlock(target)
      if (image) {
        if (event.altKey) return
        if (modClick(event)) {
          event.preventDefault()
          revealImagePath(pathRef.current, imageBlockSrcOf(image) || image.getAttribute('src') || '')
        }
        return
      }
      if (event.altKey) return
      const token = pathTokenAt(event.clientX, event.clientY)
      if (!token) return
      if (!modClick(event)) return
      const docPath = pathRef.current
      if (!docPath || docPath.startsWith('m://')) return
      const base = docPath.replace(/[\\/][^\\/]*$/, '')
      const absolute = /^[A-Za-z]:[\\/]/.test(token) ? token : joinPath(base, token)
      event.preventDefault()
      void bridge.fs
        .exists(absolute)
        .then((found) => {
          if (!found) {
            useM.getState().showToast(`没有找到 ${token}`, 'error')
            return
          }
          void bridge.fs.showInFolder(absolute)
        })
        .catch(() => useM.getState().showToast('无法定位这个路径', 'error'))
    }

    // 双击按词选中：中文用分词器，避免只能选中单个字符
    const onDblClick = (event: MouseEvent) => {
      const target = event.target as HTMLElement | null
      const image = imageOfBlock(target)
      if (image) {
        if (event.ctrlKey || event.metaKey || event.altKey) return
        event.preventDefault()
        const raw = imageBlockSrcOf(image) || image.getAttribute('src') || ''
        const info = imagePathInfo(pathRef.current, raw)
        openImageLightbox(image.currentSrc || image.src, {
          path: info.text,
          revealable: info.local,
          onReveal: () => revealImagePath(pathRef.current, raw),
        })
        return
      }
      if (!target || target.closest('a, button, input, textarea, .milkdown-code-block, img')) return
      const selection = window.getSelection()
      const node = selection?.anchorNode
      if (!selection || !node || node.nodeType !== Node.TEXT_NODE) return
      const text = node.nodeValue || ''
      const offset = Math.min(selection.anchorOffset, text.length)
      const Segmenter = (Intl as unknown as {
        Segmenter?: new (locale: string, options: { granularity: 'word' }) => {
          segment: (input: string) => Iterable<{ segment: string; index: number }>
        }
      }).Segmenter
      if (!Segmenter) return
      let start = 0
      let end = 0
      for (const part of new Segmenter('zh', { granularity: 'word' }).segment(text)) {
        if (offset >= part.index && offset < part.index + part.segment.length) {
          start = part.index
          end = part.index + part.segment.length
          break
        }
      }
      if (end <= start) return
      if (selectText(node, start, end)) event.preventDefault()
    }

    const dismissOpenLanguagePickers = () => {
      document
        .querySelectorAll<HTMLButtonElement>('.milkdown .language-button[data-expanded="true"]')
        .forEach((button) => {
          button.dataset.mPickerSuppressOpen = '1'
          button.click()
          window.requestAnimationFrame(() => delete button.dataset.mPickerSuppressOpen)
        })
    }

    const codeBlockInsertPosBefore = (view: ProseEditorView, blockEl: HTMLElement) => {
      try {
        const raw = view.posAtDOM(blockEl, 0)
        const $r = view.state.doc.resolve(raw)
        for (let depth = $r.depth; depth >= 0; depth -= 1) {
          if ($r.node(depth).type.name === 'code_block') return $r.before(depth)
        }
        if ($r.parent.type.name === 'doc' && $r.nodeAfter?.type.name === 'code_block') return raw
        return raw
      } catch {
        return null
      }
    }

    const stripEmptyCodeSiblingsTr = (tr: ProseEditorState['tr'], paraPos: number) => {
      const code = tr.doc.type.schema.nodes.code_block
      if (!code) return tr
      const $p = tr.doc.resolve(paraPos)
      if ($p.parent.type.name !== 'doc') return tr
      const idx = $p.index()
      const offsets: number[] = []
      for (const i of [idx - 1, idx + 1]) {
        if (i < 0 || i >= tr.doc.childCount) continue
        const node = tr.doc.child(i)
        if (node.type === code && node.textContent.length === 0) {
          let off = 0
          for (let j = 0; j < i; j += 1) off += tr.doc.child(j).nodeSize
          offsets.push(off)
        }
      }
      offsets.sort((a, b) => b - a)
      offsets.forEach((off) => {
        const node = tr.doc.nodeAt(off)
        if (node?.type === code && node.textContent.length === 0) {
          tr = tr.delete(off, off + node.nodeSize)
        }
      })
      return tr
    }

    const isStitchParagraph = (el: HTMLElement) =>
      el.tagName === 'P' || el.classList.contains('crepe-placeholder')

    const focusParagraphElement = (view: ProseEditorView, el: HTMLElement) => {
      try {
        const raw = view.posAtDOM(el, 0)
        const $r = view.state.doc.resolve(raw)
        const pos =
          $r.parent.type.name === 'paragraph'
            ? Math.min(raw + 1, raw + $r.parent.nodeSize - 1)
            : raw + 1
        view.dispatch(
          view.state.tr.setSelection(TextSelection.near(view.state.doc.resolve(pos), 1))
        )
        view.focus()
        return true
      } catch {
        return false
      }
    }

    /** 两代码块/大块之间的空隙：用几何命中，插入空段或把光标落到正确位置（避免误聚焦到文首） */
    const focusGapBetweenBlocks = (event: MouseEvent) => {
      if (event.button !== 0 || !editableRef.current) return false
      const target = event.target as HTMLElement | null
      if (
        !target ||
        target.closest(
          '.cm-editor, .tools, button, input, textarea, select, [contenteditable="true"], .milkdown-block-handle, .m-mermaid__bar, .m-embed-video-host'
        )
      ) {
        return false
      }
      const pm = host.querySelector('.ProseMirror')
      const view = currentView()
      if (!view || !pm) return false

      const x = event.clientX
      const y = event.clientY
      const children = Array.from(pm.children).filter(
        (el): el is HTMLElement => el instanceof HTMLElement
      )

      for (let i = 0; i < children.length - 1; i += 1) {
        const a = children[i].getBoundingClientRect()
        const b = children[i + 1].getBoundingClientRect()
        const gapTop = a.bottom
        const gapBottom = b.top
        if (gapBottom - gapTop < 4) continue
        if (y < gapTop || y > gapBottom) continue
        const left = Math.min(a.left, b.left) - 12
        const right = Math.max(a.right, b.right) + 12
        if (x < left || x > right) continue
        try {
          const first = children[i]
          const second = children[i + 1]
          let insertAt =
            (second.classList.contains('milkdown-code-block')
              ? codeBlockInsertPosBefore(view, second)
              : null) ?? view.posAtDOM(second, 0)
          if (
            first.classList.contains('milkdown-code-block') &&
            isStitchParagraph(second) &&
            children[i + 2]?.classList.contains('milkdown-code-block')
          ) {
            if (focusParagraphElement(view, second)) {
              event.preventDefault()
              event.stopPropagation()
              return true
            }
          }
          if (
            first.classList.contains('milkdown-code-block') &&
            second.classList.contains('milkdown-code-block')
          ) {
            dismissOpenLanguagePickers()
            const $at = view.state.doc.resolve(insertAt)
            if (!$at.nodeBefore || $at.nodeBefore.type.name === 'code_block') {
              const para = view.state.schema.nodes.paragraph
              if (para) {
                let tr = view.state.tr.insert(insertAt, para.create())
                const caret = insertAt + 1
                tr = stripEmptyCodeSiblingsTr(tr, caret)
                view.dispatch(
                  tr.setSelection(TextSelection.near(tr.doc.resolve(caret), 1))
                )
                view.focus()
                event.preventDefault()
                event.stopPropagation()
                return true
              }
            }
          }
          const hit = view.posAtCoords({ left: x, top: y })
          const pos = hit?.pos ?? insertAt
          view.dispatch(
            view.state.tr.setSelection(TextSelection.near(view.state.doc.resolve(pos), 1))
          )
          view.focus()
          event.preventDefault()
          return true
        } catch {
          /* 忽略 */
        }
      }

      if (target === pm) {
        const hit = view.posAtCoords({ left: x, top: y })
        if (hit) {
          view.dispatch(
            view.state.tr.setSelection(TextSelection.near(view.state.doc.resolve(hit.pos), 1))
          )
          view.focus()
          event.preventDefault()
          return true
        }
      }
      return false
    }

    const onBlockGapPointerDown = (event: MouseEvent) => {
      focusGapBetweenBlocks(event)
    }

    // 三击选中当前段落（表格里就是单元格中的那段文字）
    const onMouseDown = (event: MouseEvent) => {
      if (event.detail !== 3) return
      const target = event.target as HTMLElement | null
      if (!target || target.closest('a, button, input, textarea, .milkdown-code-block')) return
      const block = target.closest('p, h1, h2, h3, h4, h5, h6, li, blockquote, td, th, pre')
      if (!block) return
      window.setTimeout(() => {
        const editor = currentView()
        if (!editor) return
        try {
          const from = editor.posAtDOM(block, 0)
          const to = editor.posAtDOM(block, block.childNodes.length)
          if (to <= from) return
          editor.dispatch(
            editor.state.tr.setSelection(TextSelection.create(editor.state.doc, from, to))
          )
          editor.focus()
        } catch {
          /* 忽略 */
        }
      }, 0)
    }

    // 表格里 Tab / Shift+Tab 跳到下一个单元格（Typora 习惯）
    const onTableTab = (event: KeyboardEvent) => {
      if (event.key !== 'Tab') return
      const editor = currentView()
      if (!editor || !isInTable(editor.state)) return
      event.preventDefault()
      event.stopPropagation()
      goToNextCell(event.shiftKey ? -1 : 1)(editor.state, editor.dispatch, editor)
      editor.focus()
    }

    // 点到编辑器外面时收起表格工具条
    const tableFromTarget = (target: HTMLElement | null) => {
      if (!target) return null
      const block = target.closest('.milkdown-table-block')
      return (
        (target.closest('table') as HTMLTableElement | null) ??
        (block?.querySelector('table') as HTMLTableElement | null)
      )
    }

    const showTableFromHit = (target: HTMLElement | null) => {
      const hit = tableFromTarget(target)
      if (!hit || !host.contains(hit)) return false
      const view = crepeRef.current?.editor.ctx.get(editorViewCtx)
      const samePinned = pinTableRef.current === hit
      pinTableRef.current = hit
      tableRef.current = hit
      setInTable(true)
      if (view && !isInTable(view.state)) {
        const cell =
          (target?.closest('td, th') as HTMLTableCellElement | null) ?? hit.rows[0]?.cells[0]
        if (cell) {
          try {
            const pos = view.posAtDOM(cell, 0)
            view.dispatch(
              view.state.tr.setSelection(TextSelection.near(view.state.doc.resolve(pos)))
            )
          } catch {
            /* 选区还没落到格子里时忽略 */
          }
        }
      } else if (samePinned) {
        return true
      }
      scheduleSyncTableBar()
      return true
    }

    const onClearCodeSel = (event: MouseEvent) => {
      if (event.shiftKey || isEditorPointerSelecting()) return
      const target = event.target as HTMLElement | null
      if (target?.closest('.cm-editor')) return
      clearInactiveCodeBlockSelections(host)
    }

    // 代码块四周的留白（块内边距、工具行下方的空隙）不在 .cm-content 里，
    // 点上去焦点会落到正文，块内光标就消失；这里把光标交给块内 CM
    const onCodeBlockPadDown = (event: MouseEvent) => {
      if (event.button !== 0 || !editableRef.current) return
      const target = event.target as HTMLElement | null
      const block = target?.closest('.milkdown-code-block') as HTMLElement | null
      if (!block || !target || !host.contains(block)) return
      if (target.closest('.cm-editor')) return
      if (
        target.closest(
          '.tools, .m-mermaid__bar, button, input, textarea, .list-wrapper, .language-picker, .preview-toggle-button, .milkdown-block-handle'
        )
      )
        return
      const cmRoot = block.querySelector('.cm-editor') as HTMLElement | null
      const cm = cmRoot ? EditorView.findFromDOM(cmRoot) : null
      if (!cm) return
      setCodeBlockEditable(cm, true)
      /** 留白不在 .cm-content 里，CM 的 posAtCoords 给 null；换算交给 placeCaretInCodeBlock */
      if (!placeCaretInCodeBlock(cm, event.clientX, event.clientY)) return
      event.preventDefault()
      event.stopPropagation()
    }

    const onCodeBlockDblClick = (event: MouseEvent) => {
      const target = event.target as HTMLElement | null
      const block = target?.closest('.milkdown-code-block') as HTMLElement | null
      if (!block || !host.contains(block)) return
      if (target?.closest('.tools, .m-mermaid__bar, button, .list-wrapper')) return
      if (target?.closest('.cm-editor .cm-content')) return
      if (isMVisualCodeBlock(block)) {
        toggleVisualBlockSourceEdit(block)
        // 切到源码编辑时 CM 要能聚焦、能输入；源码态不再当静态块
        if (block.dataset.mVisualUserEdit === '1') {
          const cm = codeMirrorOfBlock(block)
          if (cm) setCodeBlockEditable(cm, true)
        }
        event.preventDefault()
        return
      }
      const toggle = block.querySelector('.preview-toggle-button') as HTMLButtonElement | null
      if (!toggle) return
      toggle.click()
      event.preventDefault()
    }

    const onDocDown = (event: MouseEvent) => {
      const target = event.target as HTMLElement | null
      if (!target) return
      // 右键菜单在 host 外，但它的复制 / 剪切要作用在块内现有选区上，不能当“点走了”清掉
      if (!event.shiftKey && !target.closest('.emd')) {
        if (!target.closest('.cm-editor') && host.contains(target)) {
          clearInactiveCodeBlockSelections(host)
        } else if (!host.contains(target)) {
          clearInactiveCodeBlockSelections(host)
        }
      }
      if (!target.closest('.m-table-bar')) {
        setTableMenu(false)
        setGridMenu(false)
      }
      if (event.button === 2) return
      if (!target.closest('.emd')) {
        setEditorMenu(null)
        menuCmRef.current = null
      }
      if (target.closest('.m-table-bar, .m-grip')) return
      if (host.contains(target)) {
        if (showTableFromHit(target)) return
        pinTableRef.current = null
        tableRef.current = null
        setInTable(false)
        setTableBar(null)
        return
      }
      pinTableRef.current = null
      tableRef.current = null
      setInTable(false)
      setTableBar(null)
    }

    const onContextMenu = (event: MouseEvent) => {
      if (!editableRef.current) return
      const node = event.target
      const target = node instanceof Element ? node : node instanceof Node ? node.parentElement : null
      if (!target?.closest('.ProseMirror')) return
      event.preventDefault()
      event.stopPropagation()
      setSelectionBar(null)
      // 代码块里的右键：只针对块内 CodeMirror，插入 / 段落结构在这里没有意义
      const cmRoot = target.closest('.milkdown-code-block .cm-editor') as HTMLElement | null
      if (cmRoot && host.contains(cmRoot)) {
        const cm = EditorView.findFromDOM(cmRoot)
        if (cm) {
          const pos = cm.posAtCoords({ x: event.clientX, y: event.clientY })
          const { from, to } = cm.state.selection.main
          if (pos != null && (pos < from || pos > to)) {
            cm.dispatch({ selection: { anchor: pos } })
          }
          menuCmRef.current = cm
          bridge.editor.claimContextMenu?.()
          setEditorMenu({ x: event.clientX, y: event.clientY, active: [], mode: 'code' })
          return
        }
      }
      menuCmRef.current = null
      // 右键点在哪里，光标先落到哪里，后面的加粗 / 插入才有正确的作用点。
      // 但右键落在冻结的跨块 / 整格选区里时必须保留选区，不能拿过期的模型选区把高亮冲掉。
      const view = crepeRef.current?.editor.ctx.get(editorViewCtx)
      if (view) {
        const hit = view.posAtCoords({ left: event.clientX, top: event.clientY })
        const domSel = document.getSelection()
        const insideSelection = !!(
          (hit && isPosInHeldSelection(view, hit.pos)) ||
          (domSel && !domSel.isCollapsed && target && domSel.containsNode(target, true))
        )
        if (!insideSelection) {
          unfreezeProseSelectionSync()
          if (clearCrossBlockDragSelection(view)) bridge.editor.copyState(false)
          const { from, to } = view.state.selection
          if (hit && (hit.pos < from || hit.pos > to)) {
            try {
              view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, hit.pos)))
            } catch {
              /* 点在非文本节点上时保持原选区 */
            }
          }
          syncCodeBlocksInSelection(view, host)
        }
      }
      bridge.editor.claimContextMenu?.()
      setEditorMenu({
        x: event.clientX,
        y: event.clientY,
        active: view
          ? ([...new Set([...activeEditorActions(view.state), ...activeHeldSelectionMarks(view)])] as EditorAction[])
          : [],
      })
    }

    const onRightDown = (event: PointerEvent) => {
      if (!editableRef.current) return
      if (event.button !== 2) return
      const node = event.target
      const target = node instanceof Element ? node : node instanceof Node ? node.parentElement : null
      if (!target?.closest('.ProseMirror')) return
      bridge.editor.claimContextMenu?.()
    }

    document.addEventListener('mousedown', onDocDown)
    host.addEventListener('contextmenu', onContextMenu, true)
    const labelHandle = (event: Event) => {
      const target = event.target as HTMLElement | null
      const rowGrip = target?.closest?.('[data-role="row-drag-handle"]') as HTMLElement | null
      const colGrip = target?.closest?.('[data-role="col-drag-handle"]') as HTMLElement | null
      if (rowGrip && !rowGrip.title) rowGrip.title = '拖动这一行上下移动'
      if (colGrip && !colGrip.title) colGrip.title = '拖动这一列左右移动'
      const item = target?.closest?.(
        '.milkdown-block-handle .operation-item'
      ) as HTMLElement | null
      if (!item || item.dataset.hint) return
      const items = Array.from(item.parentElement?.querySelectorAll(':scope > .operation-item') ?? [])
      const isGrip = item === items[items.length - 1]
      item.title = isGrip ? '拖动移动，点击打开块菜单' : '插入一块'
      item.dataset.hint = '1'
    }

    /**
     * Milkdown 的表格节点视图会把「进入表格的第一下点击」变成整格 NodeSelection（第二次才给光标），
     * 表现为点一下整格文字被选中。这里在捕获阶段先把光标落到点击位置：
     * 它检测到选区已经是同一格里的 TextSelection 就会放行，双击选词 / 拖选仍走 PM 默认逻辑。
     */
    const cellAt = (state: ProseEditorState, pos: number) => {
      const $pos = state.doc.resolve(pos)
      for (let depth = $pos.depth; depth > 0; depth -= 1) {
        const node = $pos.node(depth)
        if (node.type.name === 'table_cell' || node.type.name === 'table_header') {
          return { node, from: $pos.before(depth) + 1, to: $pos.after(depth) - 1 }
        }
      }
      return null
    }
    const onTableCellDown = (event: PointerEvent) => {
      if (!editableRef.current || event.button !== 0) return
      const target = event.target as HTMLElement | null
      if (!target?.closest('td, th')) return
      const view = crepeRef.current?.editor.ctx.get(editorViewCtx)
      if (!view) return
      const coords = view.posAtCoords({ left: event.clientX, top: event.clientY })
      if (!coords) return
      const { state } = view
      const cell = cellAt(state, coords.pos)
      if (!cell) return
      const sel = state.selection
      if (sel instanceof TextSelection && cellAt(state, sel.from)?.node === cell.node) return
      view.dispatch(state.tr.setSelection(TextSelection.near(state.doc.resolve(coords.pos))))
    }
    host.addEventListener('pointerdown', onTableCellDown, true)

    /**
     * 右键落在冻结的跨块 / 整格选区里：PM 与表格 NodeView 的 mousedown 处理仍会把选区
     * 改成单个单元格 NodeSelection，浏览器默认动作也会缩掉原生选区。捕获阶段拦掉，
     * 只放行后面的 contextmenu，让选区和高亮原样保留。
     */
    const onHeldContextDown = (event: MouseEvent | PointerEvent) => {
      if (event.button !== 2) return
      const view = crepeRef.current?.editor.ctx.get(editorViewCtx)
      if (!view || !hasHeldDragSelection(view)) return
      const target = event.target
      if (!(target instanceof Node) || !host.contains(target)) return
      const hit = view.posAtCoords({ left: event.clientX, top: event.clientY })
      const domSel = document.getSelection()
      const insideSelection = !!(
        (hit && isPosInHeldSelection(view, hit.pos)) ||
        (domSel && !domSel.isCollapsed && domSel.containsNode(target, true))
      )
      if (!insideSelection) return
      event.preventDefault()
      event.stopPropagation()
      event.stopImmediatePropagation()
    }
    host.addEventListener('pointerdown', onHeldContextDown, true)
    host.addEventListener('mousedown', onHeldContextDown, true)

    /** 三击：表格里选中整格内容，正文里选中整段（浏览器默认在 contenteditable 里不可靠） */
    const onTripleClick = (event: MouseEvent) => {
      if (!editableRef.current || event.detail < 3) return
      const target = event.target as HTMLElement | null
      if (!target || !host.contains(target) || target.closest('.milkdown-code-block')) return
      const view = crepeRef.current?.editor.ctx.get(editorViewCtx)
      if (!view) return
      const coords = view.posAtCoords({ left: event.clientX, top: event.clientY })
      if (!coords) return
      const { state } = view
      const cell = cellAt(state, coords.pos)
      let range: { from: number; to: number } | null = cell ? { from: cell.from, to: cell.to } : null
      if (!range) {
        const $pos = state.doc.resolve(coords.pos)
        for (let depth = $pos.depth; depth > 0; depth -= 1) {
          if (!$pos.node(depth).isTextblock) continue
          range = { from: $pos.before(depth) + 1, to: $pos.after(depth) - 1 }
          break
        }
      }
      if (!range || range.to <= range.from) return
      event.preventDefault()
      view.dispatch(state.tr.setSelection(TextSelection.create(state.doc, range.from, range.to)))
    }
    host.addEventListener('click', onTripleClick, true)

    host.addEventListener('pointerdown', onRightDown)
    host.addEventListener('pointerover', labelHandle)

    host.addEventListener('mousemove', onMouseMove)

    // 块手柄吸附：指针移向左侧手柄时会离开 ProseMirror，Crepe 立刻 hide，导致点不到。
    // 这里按“行”保持：指针在同一块的行带内、或正朝手柄靠近时，把 data-show 强行维持为 true。
    const surface = host.closest('.editor-scroll') as HTMLElement | null
    let stickyBlock: HTMLElement | null = null
    let pointerX = 0
    let pointerY = 0
    let nudgeAt = 0

    const blockAtY = (y: number): HTMLElement | null => {
      const view = crepeRef.current?.editor.ctx.get(editorViewCtx)
      if (!view) return null
      for (const child of Array.from(view.dom.children)) {
        const r = (child as HTMLElement).getBoundingClientRect()
        if (r.height > 0 && y >= r.top && y < r.bottom) return child as HTMLElement
      }
      return null
    }

    /**
     * 列表里指针所在的那一行。整个列表在 view.dom 里只是一个子节点，按 Y 反查会得到
     * 整个 <ul>/<ol>，于是「手柄是否还挂在当前块」永远为真：指针走到列表尾部或条目之间，
     * 早该收起的六点会被强行点亮，停在列表顶部。改成返回指针所在的那一行（见 listItemAtY）。
     */
    const listItemAtY = (y: number): HTMLElement | null => {
      const view = crepeRef.current?.editor.ctx.get(editorViewCtx)
      if (!view) return null
      return listItemAtPointerY(view.dom as HTMLElement, y)
    }

    /**
     * 按 Y 反查手柄锚定的块。表格六点抬到表格上沿之上 TABLE_CORNER_LIFT，
     * 指针压在六点上时 Y 落在表格上方的缝隙里，blockAtY 会命中上一块或 null，
     * 于是 Crepe 把六点挪到上一块再弹回，看着就是“消失一下又在上面冒出来”。
     * 这里先把这条上沿带归给下面的表格块，没有表格再退回普通按 Y 命中。
     * 传入 x 时只在表格左缘附近（六点所在的一侧）才认表格，避免表格上方的段落末行被误判。
     */
    const blockAtHandleY = (y: number, x = Number.NaN): HTMLElement | null => {
      const view = crepeRef.current?.editor.ctx.get(editorViewCtx)
      if (view) {
        let best: HTMLElement | null = null
        let bestTop = Number.POSITIVE_INFINITY
        for (const child of Array.from(view.dom.children)) {
          const el = child as HTMLElement
          if (!el.classList.contains('milkdown-table-block')) continue
          const r = el.getBoundingClientRect()
          if (r.height <= 0) continue
          if (Number.isFinite(x) && x > r.left + 12) continue
          if (y >= r.top - TABLE_CORNER_LIFT && y < r.top && r.top < bestTop) {
            best = el
            bestTop = r.top
          }
        }
        if (best) return best
        const item = listItemAtY(y)
        if (item) return item
      }
      return blockAtY(y)
    }

    const handleRects = () =>
      Array.from(host.querySelectorAll<HTMLElement>('.milkdown-block-handle'))
        .map((el) => el.getBoundingClientRect())
        .filter((r) => r.width > 0)

    /**
     * 手柄当前锚在哪个块上。整表六点抬在表格上沿之上，只看中线会落在上一段，
     * 所以用 blockAtHandleY：上沿带优先归给下面的表格，再退回普通按 Y 命中。
     */
    const handleAnchors = (hr: DOMRect) => {
      const anchors = [blockAtHandleY(hr.top + hr.height / 2, hr.left)]
      const below = blockAtHandleY(hr.bottom + 4, hr.left)
      if (below && below !== anchors[0]) anchors.push(below)
      return anchors
    }

    const keepHandleAlive = () => {
      if (!stickyBlock) return false
      if (surface) {
        const sr = surface.getBoundingClientRect()
        if (pointerX < sr.left || pointerX > sr.right || pointerY < sr.top || pointerY > sr.bottom) return false
      }
      const r = stickyBlock.getBoundingClientRect()
      if (pointerY >= r.top - 4 && pointerY <= r.bottom + 4) return true
      // 从正文走向手柄的通道：手柄竖直范围内也保持显示
      return handleRects().some(
        (hr) => pointerY >= hr.top - 6 && pointerY <= hr.bottom + 6 && pointerX <= hr.right + 12
      )
    }

    const forceShowHandle = () => {
      pruneOrphanBlockHandles(host)
      if (!keepHandleAlive()) return
      // 只恢复真正带按钮的抓手；Crepe 被销毁后残留的空壳不再显示
      host
        .querySelectorAll<HTMLElement>('.milkdown-block-handle[data-show="false"]')
        .forEach((el) => {
          if (!el.querySelector('.operation-item')) return
          const hr = el.getBoundingClientRect()
          // 手柄还锚在别的块上时不要强行点亮，等 Crepe 移到当前块
          if (hr.height > 0 && !handleAnchors(hr).includes(stickyBlock)) return
          el.dataset.show = 'true'
        })
    }

    const handleObserver = new MutationObserver(forceShowHandle)
    handleObserver.observe(host, { attributes: true, attributeFilter: ['data-show'], subtree: true })

    const hideShownHandles = () => {
      host.querySelectorAll<HTMLElement>('.milkdown-block-handle[data-show="true"]').forEach((el) => {
        el.dataset.show = 'false'
      })
    }

    // 吸附逻辑会让 Crepe 的自动 hide 失效，指针走远后手动收：停留 200ms 仍指向别的块才收，
    // 避免在行与行之间移动时被误判成“走远”而闪烁
    let staleTimer = 0
    const scheduleStaleCheck = () => {
      window.clearTimeout(staleTimer)
      staleTimer = window.setTimeout(() => {
        const current = blockAtHandleY(pointerY, pointerX)
        // 指针压在块间空白、又正好在手柄附近（整表六点就抬在表格上沿之上）时，
        // 不能判成“走远”，否则表格手柄永远点不到
        const nearShown = Array.from(
          host.querySelectorAll<HTMLElement>('.milkdown-block-handle[data-show="true"]')
        ).some((el) => {
          const hr = el.getBoundingClientRect()
          return hr.height > 0 && pointerY >= hr.top - 8 && pointerY <= hr.bottom + 8 && pointerX <= hr.right + 16
        })
        if (!current) {
          if (nearShown) return
          stickyBlock = null
          hideShownHandles()
          return
        }
        stickyBlock = current
        host.querySelectorAll<HTMLElement>('.milkdown-block-handle[data-show="true"]').forEach((el) => {
          const hr = el.getBoundingClientRect()
          if (!hr.height) return
          const nearHandle =
            pointerY >= hr.top - 8 && pointerY <= hr.bottom + 8 && pointerX <= hr.right + 16
          if (!handleAnchors(hr).includes(current) && !nearHandle) el.dataset.show = 'false'
        })
      }, 200)
    }

    const onGlobalMove = (event: MouseEvent) => {
      pointerX = event.clientX
      pointerY = event.clientY
      if (!surface) return
      const sr = surface.getBoundingClientRect()
      if (event.clientX < sr.left || event.clientX > sr.right || event.clientY < sr.top || event.clientY > sr.bottom) {
        stickyBlock = null
        window.clearTimeout(staleTimer)
        hideShownHandles()
        return
      }
      scheduleStaleCheck()
    }
    window.addEventListener('mousemove', onGlobalMove, { passive: true })

    const onSurfaceMove = (event: MouseEvent) => {
      const view = crepeRef.current?.editor.ctx.get(editorViewCtx)
      if (!view) return
      const vr = view.dom.getBoundingClientRect()
      if (event.clientY < vr.top || event.clientY > vr.bottom) return
      const block = blockAtHandleY(event.clientY, event.clientX)
      if (block) stickyBlock = block
      if (event.clientX >= vr.left) {
        // 正文区域交给 Crepe 自己触发；只有指针压在手柄上时才补发
        const over = handleRects().some(
          (r) =>
            event.clientX >= r.left - 2 &&
            event.clientX <= r.right + 2 &&
            event.clientY >= r.top - 2 &&
            event.clientY <= r.bottom + 2
        )
        if (!over) return
      } else if (surface) {
        const sr = surface.getBoundingClientRect()
        if (event.clientX < sr.left) return
      }
      const now = Date.now()
      if (now - nudgeAt < 90) return
      nudgeAt = now
      // 指针压在表格六点上时原始 Y 落在表格上方的缝隙里，补发出去会被 Crepe
      // 判成上一块，六点就被挪上去再弹回。补发坐标改落到目标块内部。
      let nudgeY = event.clientY
      const target = block
      if (target && target.classList.contains('milkdown-table-block')) {
        const tr = target.getBoundingClientRect()
        if (event.clientY < tr.top) nudgeY = tr.top + 8
        else if (event.clientY > tr.bottom) nudgeY = tr.bottom - 8
      }
      nudgeBlockHandle(view, event.clientX, nudgeY)
    }
    surface?.addEventListener('mousemove', onSurfaceMove)

    // 拖拽：六点抓手改为 Pointer Events 自绘拖影与落点线，绕开 Crepe / ProseMirror
    // 的 HTML5 拖放（其内部缓存的 NodeSelection 会在源块之外搬错块）。
    let draggingSource: HTMLElement | null = null
    let dragSource: { pos: number; size: number } | null = null
    let handleDragStarted = false
    let ghostEl: HTMLElement | null = null
    /**
     * 拖影缩放按块尺寸自适应（不做固定比例）：放得下就 1:1，放不下才等比缩小。
     * 下限 0.5 防止超长块缩成一条线；超过可视高度的那部分仍然裁掉。
     */
    const ghostFit = (width: number, height: number) => {
      const maxW = Math.max(320, window.innerWidth - 96)
      const maxH = Math.max(200, Math.round(window.innerHeight * 0.55))
      const fit = Math.min(1, maxW / Math.max(width, 1), maxH / Math.max(height, 1))
      return { scale: Math.max(0.5, fit), maxH }
    }
    let dropLineEl: HTMLElement | null = null
    let pointerDrag: {
      sourcePos: number
      sourceSize: number
      sourceType: string
      grabX: number
      grabY: number
      /** 拖影缩放（按块尺寸自适应，见 ghostFit） */
      scale: number
      insertAt: number | null
      folded: boolean
    } | null = null
    let gripPress: {
      x: number
      y: number
      handle: HTMLElement
      block: HTMLElement | null
      pos: number | null
    } | null = null

    // 源块淡化交给 ProseMirror 装饰：直接往块 DOM 上写 class 会被 DOMObserver 判成外部改动，
    // 每帧重渲染一次该块（代码块里的 CodeMirror 也会被重建）
    const dragHighlightKey = new PluginKey<{ from: number; to: number } | null>('m-block-drag-highlight')
    const dragHighlightPlugin = new Plugin<{ from: number; to: number } | null>({
      key: dragHighlightKey,
      state: {
        init: () => null,
        apply(tr, value) {
          const meta = tr.getMeta(dragHighlightKey)
          return meta === undefined ? value : (meta as { from: number; to: number } | null)
        },
      },
      props: {
        decorations(state) {
          const range = dragHighlightKey.getState(state)
          if (!range) return null
          return DecorationSet.create(state.doc, [
            Decoration.node(range.from, range.to, { class: 'm-block-dragging' }),
          ])
        },
      },
    })
    const ensureDragHighlightPlugin = (view: ProseEditorView) => {
      if (view.state.plugins.includes(dragHighlightPlugin)) return
      view.updateState(view.state.reconfigure({ plugins: [...view.state.plugins, dragHighlightPlugin] }))
    }

    const cleanupPointerDrag = () => {
      const view = currentView()
      if (view && !view.isDestroyed && dragHighlightKey.getState(view.state)) {
        view.dispatch(view.state.tr.setMeta(dragHighlightKey, null))
      }
      ghostEl?.remove()
      ghostEl = null
      dropLineEl?.remove()
      dropLineEl = null
      draggingSource = null
      dragSource = null
      pointerDrag = null
      document.body.classList.remove('m-block-dragging-active')
    }

    /** 拖完表格后收起表格工具与吸附状态 */
    const clearTableActivation = () => {
      pinTableRef.current = null
      tableRef.current = null
      setInTable(false)
      setTableBar(null)
    }

    /** 指针落点：顶层块中点以上插到块前，越过分界插到块后，拖过末块贴到文档尾 */
    const updatePointerDropTarget = (view: ProseEditorView, clientY: number) => {
      const drag = pointerDrag
      if (!dropLineEl || !drag) return
      const doc = view.state.doc
      const domChildren = Array.from(view.dom.children) as HTMLElement[]
      let pos = 0
      let insertAt = doc.content.size
      let lineTop = 0
      let found = false
      for (let i = 0; i < doc.childCount; i += 1) {
        const el = (view.nodeDOM(pos) as HTMLElement | null) ?? domChildren[i]
        const rect = el?.getBoundingClientRect()
        if (rect && rect.height > 0) {
          if (clientY < rect.top + rect.height / 2) {
            insertAt = pos
            lineTop = rect.top - 2
            found = true
            break
          }
          lineTop = rect.bottom + 2
        }
        pos += doc.child(i).nodeSize
      }
      if (!found) insertAt = doc.content.size
      drag.insertAt = insertAt
      const vr = view.dom.getBoundingClientRect()
      dropLineEl.style.left = `${Math.round(vr.left)}px`
      dropLineEl.style.width = `${Math.round(vr.width)}px`
      dropLineEl.style.top = `${Math.round(lineTop)}px`
    }

    const beginPointerDrag = (press: NonNullable<typeof gripPress>, event: PointerEvent) => {
      const view = currentView()
      if (!view) return false
      // 源块只认手柄锚定的块（按下时它就在指针旁边）；位置只认 DOM 身份比对，
      // 不退回坐标反查——那条兜底路径可能落回文档开头，把首个标题当成源块
      const block = press.block ?? blockNearHandle(press.handle)
      if (!block || block.closest('table')) return false
      const pos = blockPosByIdentity(view, block)
      if (pos == null) return false
      const node = view.state.doc.nodeAt(pos)
      if (!node) return false
      const foldedRange = node.type.name === 'heading' ? collapsedHeadingRange(view.state, pos) : null
      const sourceSize = foldedRange ? foldedRange.to - pos : node.nodeSize
      const sourceEl = view.nodeDOM(pos) as HTMLElement | null
      if (!sourceEl) return false
      const r = sourceEl.getBoundingClientRect()
      const grabX = Math.min(Math.max(event.clientX - r.left, 12), Math.max(r.width - 12, 12))
      const grabY = Math.min(Math.max(event.clientY - r.top, 10), Math.max(r.height - 10, 10))
      const ghost = document.createElement('div')
      ghost.className = 'm-block-drag-ghost milkdown'
      const inner = document.createElement('div')
      inner.className = 'ProseMirror'
      const clone = sourceEl.cloneNode(true) as HTMLElement
      clone.removeAttribute('id')
      clone.querySelectorAll('[id]').forEach((el) => el.removeAttribute('id'))
      // 拖影挂在 body 下，拿不到 .editor-page 作用域里的排版样式，手动补上关键几项，
      // 否则会出现“只有落点线、看不到拖影”的情况
      const computed = window.getComputedStyle(sourceEl)
      clone.style.margin = '0'
      clone.style.color = computed.color
      clone.style.fontSize = computed.fontSize
      clone.style.fontWeight = computed.fontWeight
      clone.style.lineHeight = computed.lineHeight
      clone.style.fontFamily = computed.fontFamily
      ghost.style.background = 'var(--surface, rgba(28, 28, 28, 0.94))'
      ghost.style.color = computed.color
      inner.appendChild(clone)
      if (foldedRange) {
        const badge = document.createElement('span')
        badge.className = 'm-ghost-fold'
        badge.textContent = '已收起'
        ghost.appendChild(badge)
      }
      ghost.appendChild(inner)
      const fit = ghostFit(r.width, r.height)
      ghost.style.width = `${Math.round(r.width)}px`
      ghost.style.maxHeight = `${Math.round(fit.maxH / fit.scale)}px`
      ghost.style.transformOrigin = '0 0'
      ghost.style.transform = `scale(${fit.scale})`
      ghost.style.left = `${Math.round(event.clientX - grabX * fit.scale)}px`
      ghost.style.top = `${Math.round(event.clientY - grabY * fit.scale)}px`
      document.body.appendChild(ghost)
      ghostEl = ghost
      dropLineEl = document.createElement('div')
      dropLineEl.className = 'm-block-drop-line'
      dropLineEl.style.display = 'none'
      document.body.appendChild(dropLineEl)
      draggingSource = sourceEl
      dragSource = { pos, size: sourceSize }
      ensureDragHighlightPlugin(view)
      view.dispatch(view.state.tr.setMeta(dragHighlightKey, { from: pos, to: pos + sourceSize }))
      pointerDrag = {
        sourcePos: pos,
        sourceSize,
        sourceType: node.type.name,
        grabX,
        grabY,
        scale: fit.scale,
        insertAt: null,
        folded: Boolean(foldedRange)
      }
      document.body.classList.add('m-block-dragging-active')
      handleDragStarted = true
      updatePointerDropTarget(view, event.clientY)
      if (dropLineEl) dropLineEl.style.display = ''
      return true
    }

    const cancelPointerDrag = () => {
      const drag = pointerDrag
      if (!drag) return
      cleanupPointerDrag()
      gripPress = null
      handleDragStarted = false
      if (drag.sourceType === 'table') clearTableActivation()
    }

    // 原生拖拽全部掐掉：Crepe 的 dragstart / ProseMirror 的拖放都不该再收到手柄的拖拽
    const blockNativeHandleDrag = (event: DragEvent) => {
      const target = event.target
      if (!(target instanceof Element) || !target.closest('.milkdown-block-handle')) return
      event.preventDefault()
      event.stopPropagation()
    }
    // 手柄自带 draggable，浏览器即使取消了拖拽仍可能补发 dragend，旧处理器会误清拖拽状态
    const blockNativeHandleDragEnd = (event: DragEvent) => {
      if (!pointerDrag) return
      event.preventDefault()
      event.stopPropagation()
    }
    window.addEventListener('dragstart', blockNativeHandleDrag, true)
    window.addEventListener('dragend', blockNativeHandleDragEnd, true)

    const onGripMove = (event: PointerEvent) => {
      const press = gripPress
      if (!press) return
      if (!pointerDrag) {
        if (Math.hypot(event.clientX - press.x, event.clientY - press.y) <= 5) return
        if (!beginPointerDrag(press, event)) return
      }
      const drag = pointerDrag
      if (!drag) return
      event.preventDefault()
      if (ghostEl) {
        ghostEl.style.left = `${Math.round(event.clientX - drag.grabX * drag.scale)}px`
        ghostEl.style.top = `${Math.round(event.clientY - drag.grabY * drag.scale)}px`
      }
      const view = currentView()
      if (!view) return
      if (surface) {
        const sr = surface.getBoundingClientRect()
        if (event.clientY < sr.top + 60) surface.scrollBy(0, -18)
        else if (event.clientY > sr.bottom - 60) surface.scrollBy(0, 18)
      }
      updatePointerDropTarget(view, event.clientY)
    }

    const onGripPointerUp = (event: PointerEvent) => {
      const drag = pointerDrag
      if (!drag) return
      const view = currentView()
      if (view) updatePointerDropTarget(view, event.clientY)
      const insertAt = drag.insertAt
      // 提交前按“当前 DOM 的块元素”再确认一次源块位置：
      // 拖拽期间可能发生重排/重渲染，直接沿用开始时记录的位置有搬错块的风险
      const sourceEl = draggingSource
      const freshPos =
        view && sourceEl && sourceEl.isConnected ? blockPosByIdentity(view, sourceEl) : null
      cleanupPointerDrag()
      gripPress = null
      handleDragStarted = false
      // 表格拖拽结束先收起激活态：文档事务会触发手柄重算位置，
      // 若此时还带着让位标记，手柄会停在被推出去的老坐标上
      if (drag.sourceType === 'table') clearTableActivation()
      try {
        if (!view || insertAt == null) return
        // 表格的 NodeView 在装饰更新时会重建 DOM（update() 对未变内容返回 false），
        // 身份比对必然失效；拖拽期间文档未变，退回开始记录的位置并校验类型/尺寸
        const startNode = view.state.doc.nodeAt(drag.sourcePos)
        const pos =
          freshPos ??
          (startNode && startNode.type.name === drag.sourceType && startNode.nodeSize === drag.sourceSize
            ? drag.sourcePos
            : null)
        if (pos == null) return
        const node = view.state.doc.nodeAt(pos)
        if (!node) return
        const size = Math.max(node.nodeSize, drag.sourceSize)
        if (insertAt >= pos && insertAt <= pos + size) return
        const slice = view.state.doc.slice(pos, pos + size)
        const collapsedBefore = headingFoldKey.getState(view.state) ?? []
        const tr = view.state.tr.delete(pos, pos + size)
        const mapped = tr.mapping.map(insertAt)
        tr.insert(mapped, slice.content)
        const remapFolded = (foldPos: number) =>
          foldPos >= pos && foldPos < pos + size
            ? mapped + (foldPos - pos)
            : tr.mapping.map(foldPos, 1)
        const nextCollapsed = collapsedBefore.map(remapFolded)
        if (node.type.name === 'table') {
          // 单元格内的选区会让表格工具保持激活、块手柄一直处于“让位”状态，
          // 看起来就像没点表格六个点也往外偏；光标改放到表格前后最近的文本块里
          const index = tr.doc.resolve(mapped).index(0)
          let caret: number | null = null
          let at = mapped + size
          for (let i = index + 1; i < tr.doc.childCount && caret == null; i += 1) {
            const child = tr.doc.child(i)
            if (child.isTextblock) caret = at + 1
            else at += child.nodeSize
          }
          if (caret == null) {
            at = mapped
            for (let i = index - 1; i >= 0 && caret == null; i -= 1) {
              const child = tr.doc.child(i)
              at -= child.nodeSize
              if (child.isTextblock) caret = at + 1
            }
          }
          if (caret != null) tr.setSelection(TextSelection.create(tr.doc, caret))
        } else {
          const caret = Math.min(mapped + 1, tr.doc.content.size)
          tr.setSelection(TextSelection.near(tr.doc.resolve(caret), 1))
        }
        view.dispatch(tr.scrollIntoView())
        if (collapsedBefore.length) {
          const live = view.state
          const filtered = nextCollapsed.filter(
            (foldPos) => live.doc.nodeAt(foldPos)?.type.name === 'heading',
          )
          view.dispatch(live.tr.setMeta(headingFoldKey, { set: filtered }))
        }
        view.focus()
      } finally {
        if (drag.sourceType === 'table') clearTableActivation()
      }
    }

    const onDragEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || !pointerDrag) return
      event.preventDefault()
      event.stopPropagation()
      cancelPointerDrag()
    }
    window.addEventListener('keydown', onDragEscape, true)

    /** 只认六点抓手（最后一个 operation-item）；加号已隐藏 */
    const gripHandleOf = (target: EventTarget | null): HTMLElement | null => {
      const el = target instanceof Element ? target : null
      const item = el?.closest('.operation-item') as HTMLElement | null
      if (!item) return null
      const handle = item.closest('.milkdown-block-handle') as HTMLElement | null
      if (!handle) return null
      const items = handle.querySelectorAll(':scope > .operation-item')
      if (items.length < 2 || item !== items[items.length - 1]) return null
      return handle
    }

    /** 抓手当前指向的块：按抓手的竖向中心取，避免依赖 Crepe 内部 active 或已失效的 DOM 引用 */
    const blockNearHandle = (handle: HTMLElement): HTMLElement | null => {
      const r = handle.getBoundingClientRect()
      return (
        blockAtHandleY(r.top + r.height / 2, r.left) ??
        blockAtHandleY(r.top + 2, r.left) ??
        blockAtHandleY(r.bottom - 2, r.left)
      )
    }

    /** 指针位置命中的顶层块；命中不到（块间空隙、浮层手柄上）时取竖向距离最近的块 */
    const blockAtPointer = (x: number, y: number): HTMLElement | null => {
      const view = currentView()
      if (!view) return null
      for (const el of document.elementsFromPoint(x, y)) {
        if (!(el instanceof Element) || el === view.dom || !view.dom.contains(el)) continue
        let cur: HTMLElement | null = el as HTMLElement
        while (cur && cur.parentElement !== view.dom) cur = cur.parentElement
        if (cur) return cur
      }
      let best: HTMLElement | null = null
      let bestDist = Number.POSITIVE_INFINITY
      for (const child of Array.from(view.dom.children) as HTMLElement[]) {
        const r = child.getBoundingClientRect()
        if (r.height <= 0) continue
        const d = y < r.top ? r.top - y : y > r.bottom ? y - r.bottom : 0
        if (d < bestDist) {
          bestDist = d
          best = child
        }
      }
      return best
    }

    const onGripDown = (event: PointerEvent) => {
      if (pointerDrag) cancelPointerDrag()
      handleDragStarted = false
      const handle = gripHandleOf(event.target)
      if (!handle) {
        gripPress = null
        return
      }
      // 掐掉默认行为：不选中文字、不进入浏览器原生拖拽
      event.preventDefault()
      const view = currentView()
      // 手柄浮在哪个块旁边就拖哪个块；指针命中只作兜底（手柄贴在块外侧时指针可能落在块外）
      const block = blockNearHandle(handle) ?? blockAtPointer(event.clientX, event.clientY)
      let pos: number | null = null
      if (view && block && !block.closest('table')) pos = blockPosByIdentity(view, block)
      gripPress = {
        x: event.clientX,
        y: event.clientY,
        handle,
        block,
        pos
      }
    }

    // 位移不超过 5px 视为点击：打开块菜单；超过则进入上面的指针拖拽
    const onGripUp = (event: PointerEvent) => {
      const press = gripPress
      gripPress = null
      if (!press || handleDragStarted) return
      if (Math.hypot(event.clientX - press.x, event.clientY - press.y) > 5) return
      if (!gripHandleOf(event.target)) return
      const view = crepeRef.current?.editor.ctx.get(editorViewCtx)
      if (!view) return
      const block = blockNearHandle(press.handle) ?? press.block
      if (!block) return
      const pos = blockPosByIdentity(view, block)
      if (pos == null || !view.state.doc.nodeAt(pos)) return
      const r = press.handle.getBoundingClientRect()
      setBlockMenu({ x: Math.round(r.right + 6), y: Math.round(r.top), pos })
    }

    const onDragStart = (event: DragEvent) => {
      const target = event.target
      if (!(target instanceof Element)) return
      const handle = target.closest('.milkdown-block-handle') as HTMLElement | null
      if (!handle) return
      handleDragStarted = true
      // 拖拽刚起步时指针往往已移出源块（块间有间距，短块尤甚），按手柄锚定的块取源，
      // 否则取不到源块就会退回浏览器默认拖放，落点会插进引用等容器里
      const block = gripPress?.block ?? blockNearHandle(handle) ?? blockAtY(pointerY)
      if (!block || block.closest('table') || !event.dataTransfer) return
      draggingSource = block
      const view = crepeRef.current?.editor.ctx.get(editorViewCtx)
      const pos = gripPress?.pos ?? (view ? blockPosByIdentity(view, block) : null)
      dragSource = pos != null && view?.state.doc.nodeAt(pos)
        ? { pos, size: view.state.doc.nodeAt(pos)!.nodeSize }
        : null
      block.classList.add('m-block-dragging')
      const r = block.getBoundingClientRect()
      event.dataTransfer.effectAllowed = 'move'
      event.dataTransfer.setDragImage(
        block,
        Math.min(Math.max(pointerX - r.left, 12), Math.max(r.width - 12, 12)),
        Math.min(Math.max(pointerY - r.top, 10), Math.max(r.height - 10, 10))
      )
    }

    // Crepe 的块拖拽依赖内部 active 节点；手柄被吸附逻辑强行保活时 active 可能已经清空，
    // 它可能沿用上一次的 NodeSelection（例如误把首个标题当成源块）。这里统一以“手柄锚定的块”
    // 为准，并清掉它塞进去的陈旧 dragging，真正搬动交给下面的 drop 处理。
    const ensureBlockDrag = (event: DragEvent) => {
      const target = event.target
      if (!(target instanceof Element) || !event.dataTransfer) return
      const handle = target.closest('.milkdown-block-handle') as HTMLElement | null
      if (!handle) return
      const view = crepeRef.current?.editor.ctx.get(editorViewCtx)
      if (!view) return
      const block = gripPress?.block ?? blockNearHandle(handle) ?? draggingSource
      const pos =
        gripPress?.pos ??
        (block && !block.closest('table') && block.parentElement === view.dom
          ? blockPosByIdentity(view, block)
          : null)
      const node = pos != null ? view.state.doc.nodeAt(pos) : null
      ;(view as unknown as { dragging: unknown }).dragging = null
      if (pos == null || !node || !NodeSelection.isSelectable(node)) {
        // 定位不到源块就取消这次拖拽，绝不退回 PM 的旧选区拖放
        event.preventDefault()
        return
      }
      dragSource = { pos, size: node.nodeSize }
      try {
        const selection = NodeSelection.create(view.state.doc, pos)
        const slice = selection.content()
        const { dom, text } = view.serializeForClipboard(slice)
        event.dataTransfer.clearData()
        event.dataTransfer.effectAllowed = 'copyMove'
        event.dataTransfer.setData('text/html', dom.innerHTML)
        event.dataTransfer.setData('text/plain', text)
      } catch {
        /* 解析不到块时保留浏览器默认拖拽 */
      }
    }

    // 块拖拽的落点自己算：删除源块 + 插入到目标位置，避免浏览器/PM 默认行为插成副本或删错块
    // 代码块里嵌套着 CodeMirror 等编辑区，默认不接收 drop，浏览器会在这些区域取消拖放。
    // 手柄发起的块拖拽把整个编辑区标记为可放置，drop 才会稳定派发到下面的 onDrop
    const onBlockDragOver = (event: DragEvent) => {
      // 系统拖入文件（视频等）时也要放行，否则浏览器不会派发 drop
      const types = event.dataTransfer?.types
      if (!dragSource && types && Array.from(types).includes('Files')) {
        const item = event.dataTransfer?.items?.[0]
        if (item && item.kind === 'file' && /^video\//i.test(item.type)) {
          event.preventDefault()
          if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy'
        }
        return
      }
      if (!dragSource) return
      event.preventDefault()
      if (event.dataTransfer) event.dataTransfer.dropEffect = 'move'
    }

    const onDrop = (event: DragEvent) => {
      const view = crepeRef.current?.editor.ctx.get(editorViewCtx)
      // 从系统拖入视频文件：插成内嵌视频节点（不复制文件，按目录内/外写相对/绝对路径）
      const droppedFile = !handleDragStarted ? event.dataTransfer?.files?.[0] : undefined
      if (droppedFile && view) {
        const droppedPath = window.m?.file?.pathForFile(droppedFile) || ''
        if (droppedPath && isVideoPathLike(droppedPath)) {
          event.preventDefault()
          event.stopPropagation()
          const at = view.posAtCoords({ left: event.clientX, top: event.clientY })
          if (at) {
            const $pos = view.state.doc.resolve(at.pos)
            view.dispatch(view.state.tr.setSelection(TextSelection.near($pos)))
          }
          void insertVideoPath(droppedPath)
          return
        }
      }
      // 手柄发起的拖拽即使没解析出源块，也要拦住 PM 的默认处理，
      // 否则它会沿用 mousedown 时缓存的旧 NodeSelection 去搬错块
      if (!view || !handleDragStarted) return
      event.preventDefault()
      event.stopPropagation()
      host.querySelectorAll<HTMLElement>('.crepe-drop-cursor').forEach((el) => {
        el.style.display = 'none'
      })
      const source = dragSource
      dragSource = null
      if (!source) return
      const hit = view.posAtCoords({ left: event.clientX, top: event.clientY })
      const doc = view.state.doc
      const { pos: sourcePos, size } = source
      const sourceNode = doc.nodeAt(sourcePos)
      if (!sourceNode || size <= 0) return

      let insertAt: number | null = null
      const blockEl = blockAtY(event.clientY)
      const blockPos = blockEl ? blockPositionOf(view, blockEl) : null
      if (blockPos != null && blockEl) {
        const r = blockEl.getBoundingClientRect()
        const blockSize = doc.nodeAt(blockPos)?.nodeSize ?? 0
        insertAt = event.clientY > r.top + r.height / 2 ? blockPos + blockSize : blockPos
      } else if (hit) {
        const $hit = doc.resolve(hit.pos)
        insertAt = $hit.depth >= 1 ? $hit.before(1) : hit.pos
      } else {
        // 指针落在正文上沿之外（例如拖到顶部工具栏附近）：按位置贴到文档首/尾
        const vr = view.dom.getBoundingClientRect()
        insertAt = event.clientY < vr.top ? 0 : doc.content.size
      }
      if (insertAt == null) return
      if (insertAt >= sourcePos && insertAt <= sourcePos + size) return

      const tr = view.state.tr.delete(sourcePos, sourcePos + size)
      const mapped = tr.mapping.map(insertAt)
      tr.insert(mapped, sourceNode)
      tr.setSelection(TextSelection.near(tr.doc.resolve(mapped + 1), 1))
      view.dispatch(tr.scrollIntoView())
      view.focus()
    }

    const onDragEnd = () => {
      if (pointerDrag) return
      draggingSource?.classList.remove('m-block-dragging')
      draggingSource = null
      dragSource = null
      window.setTimeout(() => {
        handleDragStarted = false
      }, 0)
    }
    const onGripCancel = () => {
      cancelPointerDrag()
      gripPress = null
    }
    let suppressMathClick = false
    let suppressMathTimer = 0
    /**
     * 图片上方的「滚动静默窗口」。
     * 实测：鼠标一移到图片上，Crepe 就会改 DOM（hover 态/工具条），ProseMirror 的
     * MutationObserver 在随后的异步 flush 里把一个陈旧的 DOM 选区补成新选区，并调用
     * scrollToSelection——正文里原本没有光标时（刚打开文件、焦点在侧栏），画面会
     * 突然滚到别处。这一步发生在 mousedown 之前，所以拦截必须从 hover 就开始。
     * 窗口期内 handleScrollToSelection 一律返回 true（不滚）。
     *
     * 另外图片块是原子节点（atom: true）：直接按在图片本体上时，浏览器默认行为会把
     * 焦点/折叠选区落到图片后面的正文位置。这里接管按下：选中该图片节点（NodeSelection），
     * 不让文本光标跑到别处；图注输入框、操作按钮仍交还默认行为。
     * 注意不阻止 click —— 双击打开灯箱、Ctrl+单击定位等仍走 onClick / onDblClick。
     */
    /** 最近一次按下图片的时间：pointerout 紧跟 mousedown 时不算「离开图片」 */
    let lastImagePressAt = 0
    /**
     * 进入图片：置位 hover 标记（不停过期，用「在不在图片上」判断）。
     * 同时把 linger 截止时间往后推，覆盖「刚离开但 flush 还没跑完」的那一拍。
     */
    const armImageHoverGuard = () => {
      imageHoveringRef.current = true
      imageHoverUntilRef.current = performance.now() + IMAGE_HOVER_LINGER_MS
    }
    // 鼠标只是「经过」图片：pointerover/mouseover 在子元素之间移动时也会反复触发，
    // 用 pointermove 兜住「指针停在图片上时 Crepe 又改了一次 DOM」的情况；
    // 离开图片后由 pointerout 提前结束静默期，不影响之后别处的正常滚动。
    const onImageHover = (event: Event) => {
      const target = event.target as Node | null
      if (!target) return
      const el = target instanceof Element ? target : target.parentElement
      if (el?.closest('.milkdown-image-block')) armImageHoverGuard()
    }
    const onImageLeave = (event: Event) => {
      // 只处理「用户真的把指针移出图片」。pointerout 在点击瞬间也会触发（Crepe 改 DOM
      // 导致命中目标变化），此时 relatedTarget 指向 ProseMirror 节点、buttons 还是 1，
      // 但那不是离开：窗口必须继续有效，否则紧接着 PM 的 flush 又滚走。
      const related = (event as MouseEvent).relatedTarget as Element | null
      if (!related) return
      if (related.closest('.milkdown-image-block')) return
      const mouseDown = (event as MouseEvent).buttons !== 0
      const recentlyPressed = performance.now() - lastImagePressAt < 600
      if (mouseDown || recentlyPressed) return
      // 真的离开了：立刻摘掉 hover 标记，只留 linger 给异步 flush 收尾
      imageHoveringRef.current = false
    }
    const onImageMouseDown = (event: MouseEvent) => {
      if (event.button !== 0 || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return
      const target = event.target as HTMLElement | null
      if (!target) return
      const block = target.closest<HTMLElement>('.milkdown-image-block')
      if (!block || !host.contains(block)) return
      if (target.closest('input, textarea, button, .operation, .caption-input')) return
      const view = crepeRef.current?.editor.ctx.get(editorViewCtx)
      if (!view) return
      lastImagePressAt = performance.now()
      armImageHoverGuard()
      try {
        // 取块节点在文档里的起点（posAtDOM(block, 0) 返回的是块内起点，需要取块节点本身）
        let pos: number | null = null
        view.state.doc.descendants((node, p) => {
          if (node.type.name !== 'image-block') return true
          const dom = view.nodeDOM(p)
          if (dom instanceof HTMLElement && (dom === block || dom.contains(block))) {
            pos = p
            return false
          }
          // 文档里有多张图时必须继续往下找，否则只有第一张能点中
          return true
        })
        if (pos == null) return
        event.preventDefault()
        event.stopPropagation()
        event.stopImmediatePropagation()
        const already = view.state.selection instanceof NodeSelection && view.state.selection.from === pos
        freezeProseSelectionSync(view)
        try {
          if (!already) {
            // 不调用 scrollIntoView：保持当前滚动位置，否则在长文档里会把图片所在块重新滚进视野（视觉上像「跳走」）
            view.dispatch(view.state.tr.setSelection(NodeSelection.create(view.state.doc, pos)))
          }
          view.dom.focus({ preventScroll: true })
        } finally {
          unfreezeProseSelectionSync()
        }
      } catch {
        /* 坐标/索引解析失败时退回默认行为 */
      }
    }
    const onMathMouseDown = (event: MouseEvent) => {
      if (
        event.button !== 0 ||
        event.ctrlKey ||
        event.metaKey ||
        event.altKey ||
        event.shiftKey
      ) {
        return
      }
      const target = event.target as HTMLElement | null
      if (!target || target.closest('.milkdown-latex-inline-edit')) return
      const span = target.closest('span[data-type="math_inline"]') as HTMLElement | null
      if (!span || !host.contains(span)) return
      const view = crepeRef.current?.editor.ctx.get(editorViewCtx)
      if (!view) return
      try {
        const pos = view.posAtDOM(span, 0)
        if (view.state.doc.nodeAt(pos)?.type.name !== 'math_inline') return
        event.preventDefault()
        event.stopPropagation()
        event.stopImmediatePropagation()
        const alreadySelected =
          view.state.selection instanceof NodeSelection && view.state.selection.from === pos
        // 切选区时暂停 DOMObserver 回读：选区监听器会改块 class，PM 会把刚选中的公式节点又读成文本选区
        freezeProseSelectionSync(view)
        try {
          if (!alreadySelected) {
            view.dispatch(view.state.tr.setSelection(NodeSelection.create(view.state.doc, pos)))
          }
          // 已经在浮层里编辑时不要抢回外层焦点（双击第二下会走到这里）
          const tipEl = host.querySelector<HTMLElement>('.milkdown-latex-inline-edit')
          if (!tipEl || !tipEl.contains(document.activeElement)) {
            view.dom.focus({ preventScroll: true })
          }
        } finally {
          unfreezeProseSelectionSync()
        }
        suppressMathClick = true
        window.clearTimeout(suppressMathTimer)
        suppressMathTimer = window.setTimeout(() => {
          suppressMathClick = false
        }, 300)
      } catch {
        /* 忽略坐标解析失败 */
      }
    }
    const onMathMouseUp = (event: MouseEvent) => {
      if (!suppressMathClick) return
      event.preventDefault()
      event.stopPropagation()
      event.stopImmediatePropagation()
    }
    const onMathClickSuppress = (event: MouseEvent) => {
      if (!suppressMathClick) return
      event.preventDefault()
      event.stopPropagation()
      event.stopImmediatePropagation()
      suppressMathClick = false
      window.clearTimeout(suppressMathTimer)
    }
    host.addEventListener('mousedown', onImageMouseDown, true)
    // hover 阶段就要打开滚动静默窗口：PM 的补滚动发生在 mousedown 之前
    host.addEventListener('pointerover', onImageHover, true)
    host.addEventListener('pointerout', onImageLeave, true)
    host.addEventListener('pointermove', onImageHover, true)
    host.addEventListener('mouseover', onImageHover, true)
    host.addEventListener('mousedown', onMathMouseDown, true)
    host.addEventListener('mouseup', onMathMouseUp, true)
    host.addEventListener('click', onMathClickSuppress, true)
    host.addEventListener('pointerdown', onGripDown, true)
    host.addEventListener('pointerup', onGripUp, true)
    host.addEventListener('pointercancel', onGripCancel)
    window.addEventListener('pointermove', onGripMove, { passive: false })
    window.addEventListener('pointerup', onGripPointerUp)
    host.addEventListener('dragstart', onDragStart, true)
    host.addEventListener('dragstart', ensureBlockDrag)
    host.addEventListener('dragover', onBlockDragOver, true)
    host.addEventListener('drop', onDrop, true)
    // 正文上沿之外的留白（例如拖到顶部工具栏下方）不属于 host，补在滚动容器上接收，
    // 否则这里不允许放置，drop 根本不会触发，块就拖不到文档最前
    surface?.addEventListener('dragover', onBlockDragOver)
    surface?.addEventListener('drop', onDrop)
    host.addEventListener('dragend', onDragEnd, true)
    window.addEventListener('keydown', onModKey)
    window.addEventListener('keyup', onModKey)
    window.addEventListener('blur', clearModCursor)
    host.addEventListener('click', onClick, true)
    host.addEventListener('dblclick', onDblClick)
    host.addEventListener('dblclick', onCodeBlockDblClick)
    host.addEventListener('mousedown', onBlockGapPointerDown, true)
    host.addEventListener('mousedown', onMouseDown)
    host.addEventListener('mousedown', onClearCodeSel, true)
    host.addEventListener('mousedown', onCodeBlockPadDown, true)
    host.addEventListener('keydown', onTableTab, true)
    return () => {
      document.removeEventListener('mousedown', onDocDown)
      host.removeEventListener('contextmenu', onContextMenu, true)
      host.removeEventListener('pointerdown', onTableCellDown, true)
      host.removeEventListener('pointerdown', onHeldContextDown, true)
      host.removeEventListener('mousedown', onHeldContextDown, true)
      host.removeEventListener('click', onTripleClick, true)
      host.removeEventListener('pointerdown', onRightDown)
      host.removeEventListener('pointerover', labelHandle)
      host.removeEventListener('mousemove', onMouseMove)
      window.clearTimeout(staleTimer)
      window.clearTimeout(suppressMathTimer)
      host.removeEventListener('mousedown', onImageMouseDown, true)
      host.removeEventListener('pointerover', onImageHover, true)
      host.removeEventListener('pointerout', onImageLeave, true)
      host.removeEventListener('pointermove', onImageHover, true)
      host.removeEventListener('mouseover', onImageHover, true)
      // 卸载时把 hover 标记复位：否则文件切换后残留的 true 会让新文档一直不自动滚
      imageHoveringRef.current = false
      imageHoverUntilRef.current = 0
      host.removeEventListener('mousedown', onMathMouseDown, true)
      host.removeEventListener('mouseup', onMathMouseUp, true)
      host.removeEventListener('click', onMathClickSuppress, true)
      host.removeEventListener('pointerdown', onGripDown, true)
      host.removeEventListener('pointerup', onGripUp, true)
      host.removeEventListener('pointercancel', onGripCancel)
      window.removeEventListener('pointermove', onGripMove)
      window.removeEventListener('pointerup', onGripPointerUp)
      window.removeEventListener('dragstart', blockNativeHandleDrag, true)
      window.removeEventListener('dragend', blockNativeHandleDragEnd, true)
      window.removeEventListener('keydown', onDragEscape, true)
      cleanupPointerDrag()
      host.removeEventListener('dragstart', onDragStart, true)
      host.removeEventListener('dragstart', ensureBlockDrag)
      host.removeEventListener('dragover', onBlockDragOver, true)
      host.removeEventListener('drop', onDrop, true)
      surface?.removeEventListener('dragover', onBlockDragOver)
      surface?.removeEventListener('drop', onDrop)
      host.removeEventListener('dragend', onDragEnd, true)
      surface?.removeEventListener('mousemove', onSurfaceMove)
      window.removeEventListener('mousemove', onGlobalMove)
      handleObserver.disconnect()
      window.removeEventListener('keydown', onModKey)
      window.removeEventListener('keyup', onModKey)
      window.removeEventListener('blur', clearModCursor)
      host.removeEventListener('click', onClick, true)
      host.removeEventListener('dblclick', onDblClick)
      host.removeEventListener('dblclick', onCodeBlockDblClick)
      host.removeEventListener('mousedown', onBlockGapPointerDown, true)
      host.removeEventListener('mousedown', onMouseDown)
      host.removeEventListener('mousedown', onClearCodeSel, true)
      host.removeEventListener('mousedown', onCodeBlockPadDown, true)
      host.removeEventListener('keydown', onTableTab, true)
    }
  }, [])

  // 右键菜单里的格式与粘贴动作
  useEffect(() => {
    return bridge.editor.onAction(({ action, payload }) => {
      const editor = crepeRef.current?.editor.ctx.get(editorViewCtx)
      if (!editor) return
      const { state } = editor
      const { from, to } = state.selection
      if (action === 'paste-plain') {
        const text = String(payload ?? '')
        if (!text) return
        editor.dispatch(state.tr.insertText(text, from, to).scrollIntoView())
        editor.focus()
        return
      }
      const markNames =
        action === 'bold'
          ? ['strong']
          : action === 'italic'
            ? ['emphasis', 'em', 'italic']
            : ['inlineCode', 'code_inline', 'code']
      const type = markNames.map((name) => state.schema.marks[name]).find(Boolean)
      if (!type || from === to) return
      const active = type.isInSet(state.storedMarks ?? state.selection.$from.marks())
      const tr = state.tr
      if (active) tr.removeMark(from, to, type)
      else tr.addMark(from, to, type.create())
      editor.dispatch(tr.scrollIntoView())
      editor.focus()
    })
  }, [])

  useEffect(() => {
    const offImage = bridge.capture.onInsertImage(({ url, alt }) => {
      const crepe = crepeRef.current
      if (!crepe) return
      try {
        const view = crepe.editor.ctx.get(editorViewCtx)
        const { state } = view
        const type = state.schema.nodes['image-block']
        if (!type) throw new Error('缺少图片节点')
        const node = type.create({ src: url, caption: alt || '', ratio: 1 })
        const $from = state.selection.$from
        const pos = $from.depth >= 1 ? $from.after(1) : Math.min(state.doc.content.size, 1)
        view.dispatch(state.tr.insert(pos, node).scrollIntoView())
        view.focus()
        useM.getState().showToast('截图已插入文档')
      } catch {
        useM.getState().showToast('插入图片失败，请把光标放到正文中重试', 'error')
      }
    })
    const offText = bridge.capture.onInsertText((text) => {
      const crepe = crepeRef.current
      if (!crepe || !text) return
      try {
        const view = crepe.editor.ctx.get(editorViewCtx)
        const { state } = view
        view.dispatch(
          state.tr
            .insertText(text, state.selection.from, state.selection.to)
            .scrollIntoView()
        )
        view.focus()
        useM.getState().showToast('已插入识别文字')
      } catch {
        useM.getState().showToast('插入文字失败', 'error')
      }
    })
    return () => {
      offImage()
      offText()
    }
  }, [])

  useEffect(() => {
    const paneFocused = () => {
      const host = hostRef.current
      if (!host) return false
      const active = document.activeElement
      return !!(active && host.contains(active))
    }

    const scrollToBlock = (target: Element | null | undefined, align: ScrollLogicalPosition = 'center') => {
      if (!target) return false
      if (target instanceof HTMLElement) target.style.scrollMarginTop = align === 'start' ? '12px' : ''
      target.scrollIntoView({ behavior: 'smooth', block: align })
      flashElement(target as HTMLElement)
      return true
    }

    const onHeading = (event: Event) => {
      const detail = (event as CustomEvent<{ text: string; line: number }>).detail
      const host = hostRef.current
      if (!host || !detail?.text) return
      const domHeadings = Array.from(host.querySelectorAll('h1, h2, h3, h4, h5, h6'))
      const outline = useM.getState().headings
      const want = detail.text.trim()
      const index = outline.findIndex(
        (item) => item.text.trim() === want && (!detail.line || item.line === detail.line)
      )
      const matched =
        (index >= 0 ? domHeadings[index] : undefined) ??
        domHeadings.find((node) => (node.textContent || '').trim() === want)
      if (!matched) return
      event.preventDefault()
      if (matched instanceof HTMLElement) matched.style.scrollMarginTop = '16px'
      matched.scrollIntoView({ behavior: 'smooth', block: 'start' })
      flashHeading(host, want, index)
    }

    const onLine = (event: Event) => {
      const detail = (event as CustomEvent<{ line: number; text?: string; keyword?: string }>).detail
      const scroller = scrollRef.current
      if (!scroller) return
      const markdownLines = Math.max(1, lastEmitted.current.split(/\r?\n/).length)
      const ratio = Math.min(1, Math.max(0, (detail.line - 1) / markdownLines))
      if (scrollToTextBlock(hostRef.current, detail.text ?? '', { keyword: detail.keyword, ratio })) {
        event.preventDefault()
        return
      }
      if (detail.text) return
      scroller.scrollTo({ top: ratio * (scroller.scrollHeight - scroller.clientHeight), behavior: 'smooth' })
    }

    const onDiagram = (event: Event) => {
      const detail = (event as CustomEvent<{ index: number }>).detail
      const blocks = Array.from(
        hostRef.current?.querySelectorAll('.milkdown-code-block:has(.m-mermaid)') ?? []
      )
      scrollToBlock(blocks[detail.index] ?? blocks[0])
    }

    const onInsert = (event: Event) => {
      if (splitPaneRef.current && !paneFocused()) return
      const detail = (event as CustomEvent<{ presetId?: string }>).detail ?? {}
      const preset = DIAGRAM_PRESETS.find((item) => item.id === detail.presetId) ?? DIAGRAM_PRESETS[0]
      const crepe = crepeRef.current
      if (!crepe) return
      try {
        const view = crepe.editor.ctx.get(editorViewCtx)
        const { state } = view
        const node = state.schema.nodes.code_block.create(
          { language: 'mermaid' },
          state.schema.text(preset.code)
        )
        view.dispatch(state.tr.replaceSelectionWith(node).scrollIntoView())
        view.focus()
        useM.getState().showToast(`已插入${preset.label}`)
      } catch {
        useM.getState().showToast('插入图表失败，请把光标放到正文中重试', 'error')
      }
    }

    /** 新插入的代码块：把光标送进块内的 CodeMirror，而不是停在块后面的正文里 */
    const focusCodeBlockEditor = (view: ProseEditorView, node: ProseNode) => {
      type Spec = { cm?: EditorView; initializeCodeMirror?: () => void }
      const doc = view.state.doc
      let index = -1
      doc.forEach((child, _offset, i) => {
        if (child === node) index = i
      })
      if (index < 0) {
        doc.forEach((child, _offset, i) => {
          if (index < 0 && child.type.name === 'code_block' && !child.attrs.language) index = i
        })
      }
      if (index < 0) return
      let tries = 0
      const attempt = () => {
        const dom = view.dom.children[index] as HTMLElement | undefined
        const el = dom
          ? dom.classList.contains('milkdown-code-block')
            ? dom
            : dom.querySelector<HTMLElement>('.milkdown-code-block')
          : null
        if (el) {
          const spec = (el as unknown as { pmViewDesc?: { spec?: Spec } }).pmViewDesc?.spec
          if (spec?.cm) {
            setCodeBlockEditable(spec.cm, true)
            spec.cm.focus()
            spec.cm.dispatch({ selection: { anchor: 0 } })
            // PM 的选区同步可能事后把焦点抢回正文，落定后再确认一次
            const cm = spec.cm
            window.setTimeout(() => {
              if (el.isConnected && !el.contains(document.activeElement)) {
                setCodeBlockEditable(cm, true)
                cm.focus()
                cm.dispatch({ selection: { anchor: 0 } })
              }
            }, 260)
            return
          }
          if (!el.querySelector('.cm-editor')) spec?.initializeCodeMirror?.()
          const readyCm = codeMirrorOfBlock(el)
          if (readyCm) {
            setCodeBlockEditable(readyCm, true)
            readyCm.focus()
            readyCm.dispatch({ selection: { anchor: 0 } })
            return
          }
        }
        // rAF 在后台标签页会被节流，这里用定时器保底重试 3 秒
        if (tries < 60) {
          tries += 1
          window.setTimeout(attempt, 50)
        }
      }
      attempt()
    }

    const onInsertCode = () => {
      if (splitPaneRef.current && !paneFocused()) return
      const view = crepeRef.current?.editor.ctx.get(editorViewCtx)
      if (!view) return
      const { state } = view
      const type = state.schema.nodes.code_block
      if (!type) return
      const node = type.create({ language: '' })
      const $from = state.selection.$from
      for (let depth = $from.depth; depth > 0; depth -= 1) {
        if ($from.node(depth).type === type) {
          const pos = $from.after(depth)
          const tr = state.tr.insert(pos, node)
          tr.setSelection(TextSelection.create(tr.doc, pos + 1))
          view.dispatch(tr.scrollIntoView())
          focusCodeBlockEditor(view, node)
          syncCodeBlockLanguageLabels(view.dom)
          return
        }
      }
      const at = state.selection.from
      const tr = state.tr.replaceSelectionWith(node)
      tr.setSelection(TextSelection.create(tr.doc, at + 1))
      view.dispatch(tr.scrollIntoView())
      focusCodeBlockEditor(view, node)
      syncCodeBlockLanguageLabels(view.dom)
    }

    const onToggleInline = () => {
      if (splitPaneRef.current && !paneFocused()) return
      const view = crepeRef.current?.editor.ctx.get(editorViewCtx)
      if (!view) return
      const mark = view.state.schema.marks.code_inline ?? view.state.schema.marks.inlineCode
      if (!mark) return
      toggleMark(mark)(view.state, view.dispatch)
      view.focus()
    }

    window.addEventListener('m:goto-heading', onHeading)
    window.addEventListener('m:goto-line', onLine)
    window.addEventListener('m:focus-diagram', onDiagram)
    window.addEventListener('m:insert-diagram', onInsert)
    window.addEventListener('m:insert-code', onInsertCode)
    window.addEventListener('m:toggle-code', onToggleInline)
    return () => {
      window.removeEventListener('m:goto-heading', onHeading)
      window.removeEventListener('m:goto-line', onLine)
      window.removeEventListener('m:focus-diagram', onDiagram)
      window.removeEventListener('m:insert-diagram', onInsert)
      window.removeEventListener('m:insert-code', onInsertCode)
      window.removeEventListener('m:toggle-code', onToggleInline)
    }
  }, [])

  const runTableCommand = (command: Command) => {
    const view = crepeRef.current?.editor.ctx.get(editorViewCtx)
    if (!view) return
    command(view.state, view.dispatch, view)
    view.focus()
    // 加减行列后表格尺寸会变，下一帧重新贴合
    requestAnimationFrame(() => syncTableBar())
  }

  // 网格显示的是文档里的行列。改大小只在表格末尾增减，不会插到现有内容中间。
  const applyGridSize = (rows: number, cols: number) => {
    const view = crepeRef.current?.editor.ctx.get(editorViewCtx)
    if (!view) return
    const targetRows = Math.max(1, Math.min(20, rows))
    const targetCols = Math.max(1, Math.min(12, cols))

    const jumpEnd = () => {
      const located = locateTable(view.state)
      if (!located) return null
      const map = TableMap.get(located.node)
      if (!selectTableCell(view, map.height - 1, map.width - 1)) return null
      return locateTable(view.state)
    }

    let located = jumpEnd()
    if (!located) return
    let guard = 0
    while (TableMap.get(located.node).height < targetRows && guard < 24) {
      guard += 1
      if (!addRowAfter(view.state, view.dispatch)) break
      located = jumpEnd()
      if (!located) return
    }
    guard = 0
    while (TableMap.get(located.node).height > targetRows && guard < 24) {
      guard += 1
      if (!deleteRow(view.state, view.dispatch)) break
      located = jumpEnd()
      if (!located) return
    }
    guard = 0
    while (TableMap.get(located.node).width < targetCols && guard < 16) {
      guard += 1
      if (!addColumnAfter(view.state, view.dispatch)) break
      located = jumpEnd()
      if (!located) return
    }
    guard = 0
    while (TableMap.get(located.node).width > targetCols && guard < 16) {
      guard += 1
      if (!deleteColumn(view.state, view.dispatch)) break
      located = jumpEnd()
      if (!located) return
    }
    const map = TableMap.get(located.node)
    setTableSize({ rows: map.height, cols: map.width })
    view.focus()
    setGridMenu(false)
    setGridHover(null)
    scheduleSyncTableBar()
  }

  const openGridMenu = () => {
    const view = crepeRef.current?.editor.ctx.get(editorViewCtx)
    const fromDoc = view ? tableMapSize(view.state) : null
    const rows = fromDoc?.rows ?? tableRef.current?.rows.length ?? 1
    const cols = fromDoc?.cols ?? tableRef.current?.rows[0]?.cells.length ?? 1
    setTableSize({ rows, cols })
    setGridHover({ rows: Math.min(rows, 10), cols: Math.min(cols, 10) })
    setGridMenu(true)
    setTableMenu(false)
  }

  /**
   * 在光标处插入一个内嵌视频节点（复用 image-block / image 节点，src 是视频路径）。
   * 路径落盘策略：不复制文件；文档目录内写相对路径，目录外写绝对路径（主进程 file:pathForDoc）。
   * 放在组件级：runEditorAction（插入菜单）和 onDrop（系统拖入）都要用。
   */
  const insertVideoPath = async (absolutePath: string) => {
    const docPath = pathRef.current
    let src = absolutePath
    if (docPath && !docPath.startsWith('m://')) {
      try {
        src = await bridge.file.pathForDoc(docPath, absolutePath)
      } catch {
        src = absolutePath.replace(/\\/g, '/')
      }
    }
    const current = crepeRef.current?.editor.ctx.get(editorViewCtx)
    if (!current) return
    const type = current.state.schema.nodes['image-block'] ?? current.state.schema.nodes.image
    if (!type) return
    // 插入时的默认名字 = 视频文件名（编码后的主机名 / 路径段在显示时已解码；中文文件名原样保留）
    const rawName = absolutePath.split(/[\\/]/).pop() || ''
    let defaultCaption = rawName
    try {
      defaultCaption = decodeURIComponent(rawName)
    } catch {
      defaultCaption = rawName
    }
    const node =
      type.name === 'image-block'
        ? type.create({ src, caption: defaultCaption, ratio: 1 })
        : type.create({ src, alt: defaultCaption })
    const $from = current.state.selection.$from
    const pos = $from.depth >= 1 ? $from.after(1) : current.state.selection.to
    current.dispatch(current.state.tr.insert(pos, node).scrollIntoView())
    current.focus()
  }

  const runEditorAction = (action: EditorAction) => {
    const view = crepeRef.current?.editor.ctx.get(editorViewCtx)
    if (!view) return
    // 菜单来自代码块：文本编辑动作都作用在块内的 CodeMirror 上
    const cmView = menuCmRef.current
    menuCmRef.current = null
    if (cmView) {
      if (action === 'undo' || action === 'redo') {
        // 与快捷键一致：走统一 Markdown 撤销栈
        applyUnifiedHistory(action === 'undo')
        cmView.focus()
        return
      }
      if (action === 'select-all') {
        cmView.dispatch({ selection: { anchor: 0, head: cmView.state.doc.length } })
        cmView.focus()
        return
      }
      if (action === 'toggle-comment') {
        toggleCodeComment(cmView)
        cmView.focus()
        return
      }
      runCmMenuAction(cmView, action, pathRef.current, {
        requestLink: (request) => setLinkDialog({ kind: 'cm', ...request }),
      })
      return
    }
    let state = view.state
    const schema = state.schema
    const focus = () => view.focus()
    /**
     * 冻结的跨块 / 整格选区：块级命令作用在可用的正文块上（取消冻结选区 → 设为普通选区）；
     * 没有快照、但模型选区为空而浏览器仍有原生选区时，也从原生选区取正文块。
     * 纯表格选区没有正文块可套用，提示一下，避免命令落到过期的模型选区上乱改。
     */
    const prepareBlockAction = (): boolean => {
      if (hasHeldDragSelection(view)) {
        const range = heldProseBlockRange(view)
        if (!range) {
          useM.getState().showToast('表格选区只支持文字格式', 'info')
          return false
        }
        clearCrossBlockDragSelection(view)
        unfreezeProseSelectionSync()
        try {
          view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, range.from, range.to)))
        } catch {
          return false
        }
        if (hostRef.current) syncCodeBlocksInSelection(view, hostRef.current)
        state = view.state
        return true
      }
      if (view.state.selection.empty) {
        const range = domProseBlockRange(view)
        if (range) {
          unfreezeProseSelectionSync()
          try {
            view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, range.from, range.to)))
          } catch {
            return false
          }
          state = view.state
          return true
        }
        if (domSelectionRanges(view).length) {
          useM.getState().showToast('表格选区只支持文字格式', 'info')
          return false
        }
      }
      return true
    }
    const insertAfterBlock = (node: ProseNode) => {
      const $from = view.state.selection.$from
      const pos = $from.depth >= 1 ? $from.after(1) : view.state.selection.to
      view.dispatch(view.state.tr.insert(pos, node).scrollIntoView())
      focus()
    }

    if (action === 'cut') {
      if (hasCellDragSelection(view)) {
        const text = heldSelectionText(view) ?? document.getSelection()?.toString() ?? ''
        void (async () => {
          if (text) await writeClipboardText(text)
          if (crossCellDeleteSelection(view)) {
            unfreezeProseSelectionSync()
            if (hostRef.current) syncCodeBlocksInSelection(view, hostRef.current)
            bridge.editor.copyState(false)
            useM.getState().showToast('已剪切')
          }
        })()
        return
      }
      void performEditorCut({ proseView: view, proseHost: hostRef.current }).then((ok) => {
        if (ok) useM.getState().showToast('已剪切')
        else focus()
      })
      return
    }
    if (action === 'copy') {
      void performEditorCopy({ proseView: view, proseHost: hostRef.current }).then((ok) => {
        if (ok) useM.getState().showToast('已复制')
        else {
          useM.getState().showToast('没有可复制的内容', 'error')
          focus()
        }
      })
      return
    }
    if (action === 'paste') {
      void performEditorPaste({
        runner: crepeRef.current?.editor ?? null,
        proseView: view,
      }).then((ok) => {
        if (ok) useM.getState().showToast('已粘贴')
        else {
          useM.getState().showToast('无法读取剪贴板', 'error')
          focus()
        }
      })
      return
    }
    if (action === 'delete') {
      if (hasCellDragSelection(view)) {
        if (crossCellDeleteSelection(view)) {
          unfreezeProseSelectionSync()
          if (hostRef.current) syncCodeBlocksInSelection(view, hostRef.current)
          bridge.editor.copyState(false)
        }
        focus()
        return
      }
      deleteSelection(state, view.dispatch)
      focus()
      return
    }
    if (action === 'copy-md') {
      void performEditorCopyMarkdown({
        runner: crepeRef.current?.editor ?? null,
        proseView: view,
        proseHost: hostRef.current,
      }).then((ok) => {
        if (ok) useM.getState().showToast('已复制 Markdown')
        else {
          useM.getState().showToast('没有可复制的内容', 'error')
          focus()
        }
      })
      return
    }
    if (action === 'copy-plain') {
      void performEditorCopyPlain({ proseView: view, proseHost: hostRef.current }).then((ok) => {
        if (ok) useM.getState().showToast('已复制纯文本')
        else {
          useM.getState().showToast('没有可复制的内容', 'error')
          focus()
        }
      })
      return
    }
    if (action === 'paste-md') {
      void performEditorPasteMarkdown({
        runner: crepeRef.current?.editor ?? null,
        proseView: view,
      }).then((ok) => {
        if (ok) useM.getState().showToast('已粘贴')
        else {
          useM.getState().showToast('无法读取剪贴板', 'error')
          focus()
        }
      })
      return
    }
    if (action === 'paste-plain') {
      void performEditorPaste({
        runner: crepeRef.current?.editor ?? null,
        proseView: view,
        plain: true,
      }).then((ok) => {
        if (ok) useM.getState().showToast('已粘贴')
        else {
          useM.getState().showToast('无法读取剪贴板', 'error')
          focus()
        }
      })
      return
    }
    if (action === 'bold' || action === 'italic' || action === 'code' || action === 'strike') {
      const markNames =
        action === 'bold'
          ? ['strong']
          : action === 'italic'
            ? ['emphasis', 'em', 'italic']
            : action === 'strike'
              ? ['strike_through', 'strike']
              : ['inlineCode', 'code_inline', 'code']
      const type = markNames.map((name) => schema.marks[name]).find(Boolean)
      if (!type) return
      if (hasHeldDragSelection(view)) {
        toggleHeldInlineMark(view, type)
        if (hostRef.current) syncCodeBlocksInSelection(view, hostRef.current)
        return
      }
      if (toggleDomSelectionMark(view, type)) {
        if (hostRef.current) syncCodeBlocksInSelection(view, hostRef.current)
        return
      }
      toggleMark(type)(state, view.dispatch)
      focus()
      return
    }
    if (action === 'link') {
      const type = schema.marks.link
      if (!type) return
      // window.prompt 在 Electron / 内置浏览器里不可用，改用站内输入框；先记下要加链接的选区区间
      const ranges = activeInlineRanges(view)
      if (!ranges.length) {
        useM.getState().showToast('请先选中要添加链接的文字', 'info')
        return
      }
      setEditorMenu(null)
      setSelectionBar(null)
      setLinkDialog({ kind: 'prose', ranges })
      return
    }
    if (action === 'quote') {
      if (!prepareBlockAction()) return
      const type = schema.nodes.blockquote
      if (!type) return
      let inside = false
      const $from = state.selection.$from
      for (let depth = $from.depth; depth > 0; depth -= 1) {
        if ($from.node(depth).type === type) inside = true
      }
      if (inside) lift(state, view.dispatch)
      else wrapIn(type)(state, view.dispatch)
      focus()
      return
    }
    if (action === 'bullet' || action === 'ordered' || action === 'task') {
      if (!prepareBlockAction()) return
      const listName = action === 'ordered' ? 'ordered_list' : 'bullet_list'
      const list = schema.nodes[listName]
      const item = schema.nodes.list_item
      if (list) wrapInList(list)(state, view.dispatch)
      if (action === 'task' && item) {
        const next = view.state
        const $pos = next.selection.$from
        for (let depth = $pos.depth; depth > 0; depth -= 1) {
          if ($pos.node(depth).type !== item) continue
          const node = $pos.node(depth)
          view.dispatch(
            next.tr.setNodeMarkup($pos.before(depth), undefined, {
              ...node.attrs,
              checked: node.attrs.checked == null ? false : null,
            })
          )
          break
        }
      }
      focus()
      return
    }
    if (action === 'paragraph' && schema.nodes.paragraph) {
      if (!prepareBlockAction()) return
      setBlockType(schema.nodes.paragraph)(state, view.dispatch)
      focus()
      return
    }
    if (/^h[1-6]$/.test(action)) {
      if (!prepareBlockAction()) return
      if (schema.nodes.heading) {
        setBlockType(schema.nodes.heading, { level: Number(action.slice(1)) })(state, view.dispatch)
      }
      focus()
      return
    }
    if (action === 'math-inline') {
      if (!prepareBlockAction()) return
      const type = schema.nodes.math_inline
      if (!type) return
      const selected = state.selection.empty ? '' : state.doc.textBetween(state.selection.from, state.selection.to, '')
      view.dispatch(state.tr.replaceSelectionWith(type.create({ value: selected || 'x' })).scrollIntoView())
      focus()
      return
    }
    if (action === 'math-block' && schema.nodes.code_block) {
      if (!prepareBlockAction()) return
      insertAfterBlock(
        schema.nodes.code_block.create({ language: 'latex' }, schema.text('E = mc^2'))
      )
      return
    }
    if (action === 'codeblock' && schema.nodes.code_block) {
      if (!prepareBlockAction()) return
      setBlockType(schema.nodes.code_block)(view.state, view.dispatch)
      focus()
      return
    }
    if (action === 'hr' && schema.nodes.hr) {
      if (!prepareBlockAction()) return
      insertAfterBlock(schema.nodes.hr.create())
      return
    }
    if (action === 'table') {
      if (!prepareBlockAction()) return
      const cell = schema.nodes.table_cell
      const header = schema.nodes.table_header
      const row = schema.nodes.table_row
      const head = schema.nodes.table_header_row
      const table = schema.nodes.table
      const paragraph = schema.nodes.paragraph
      if (!cell || !header || !row || !head || !table || !paragraph) return
      const makeRow = (headRow: boolean) =>
        (headRow ? head : row).create(
          null,
          Array.from({ length: 3 }, () =>
            (headRow ? header : cell).create(null, paragraph.create())
          )
        )
      insertAfterBlock(table.create(null, [makeRow(true), makeRow(false), makeRow(false)]))
      return
    }
    if (action === 'mermaid' && schema.nodes.code_block) {
      if (!prepareBlockAction()) return
      insertAfterBlock(
        schema.nodes.code_block.create(
          { language: 'mermaid' },
          schema.text('flowchart TD\n  A[开始] --> B[结束]')
        )
      )
      return
    }
    if (action === 'image') {
      if (!prepareBlockAction()) return
      const input = document.createElement('input')
      input.type = 'file'
      input.accept = 'image/*'
      input.onchange = () => {
        const file = input.files?.[0]
        if (!file) return
        void readAsDataURL(file).then(async (dataUrl) => {
          const docPath = pathRef.current
          let src = dataUrl
          if (docPath && !docPath.startsWith('m://')) {
            try {
              src = await bridge.fs.saveImage(docPath, dataUrl, file.name)
            } catch {
              src = dataUrl
            }
          }
          const current = crepeRef.current?.editor.ctx.get(editorViewCtx)
          if (!current) return
          const type = current.state.schema.nodes['image-block'] ?? current.state.schema.nodes.image
          if (!type) return
          const node =
            type.name === 'image-block'
              ? type.create({ src, caption: '', ratio: 1 })
              : type.create({ src, alt: file.name })
          const $from = current.state.selection.$from
          const pos = $from.depth >= 1 ? $from.after(1) : current.state.selection.to
          current.dispatch(current.state.tr.insert(pos, node).scrollIntoView())
          current.focus()
        })
      }
      input.click()
    }
    if (action === 'video') {
      if (!prepareBlockAction()) return
      const input = document.createElement('input')
      input.type = 'file'
      input.accept = 'video/mp4,video/webm,video/quicktime,video/ogg,.mp4,.m4v,.webm,.mov,.ogv'
      input.onchange = () => {
        const file = input.files?.[0]
        if (!file) return
        const filePath = window.m?.file?.pathForFile(file) || ''
        if (!filePath) {
          useM.getState().showToast('读不到文件路径：请把视频拖进正文，或在文件树里双击打开', 'error')
          return
        }
        void insertVideoPath(filePath)
      }
      input.click()
    }
  }

  useEffect(() => {
    const host = hostRef.current
    if (!host) return
    const onMdShortcut = (event: KeyboardEvent) => {
      if (!(event.ctrlKey || event.metaKey) || !event.shiftKey || event.altKey) return
      const key = event.key.toLowerCase()
      if (key !== 'c' && key !== 'v') return
      if (!host.contains(event.target as Node)) return
      const t = event.target
      if (t instanceof HTMLInputElement || t instanceof HTMLTextAreaElement) return
      event.preventDefault()
      runEditorAction(key === 'c' ? 'copy-md' : 'paste-md')
    }
    host.addEventListener('keydown', onMdShortcut, true)
    return () => host.removeEventListener('keydown', onMdShortcut, true)
  }, [])

  const clearMotion = () => {
    const table = tableRef.current
    if (!table) return
    table.querySelectorAll('tr, td, th').forEach((node) => {
      const el = node as HTMLElement
      el.style.transform = ''
      el.style.zIndex = ''
      el.classList.remove('is-row-lift', 'is-col-lift')
    })
  }

  const onGripDown = (kind: 'row' | 'col', index: number, event: ReactPointerEvent<HTMLButtonElement>) => {
    event.preventDefault()
    event.stopPropagation()
    const table = tableRef.current
    if (!table) return
    const slots =
      kind === 'row'
        ? Array.from(table.rows).map((row) => {
            const rect = row.getBoundingClientRect()
            return { start: rect.top, size: rect.height }
          })
        : Array.from(table.rows[0]?.cells ?? []).map((cell) => {
            const rect = cell.getBoundingClientRect()
            return { start: rect.left, size: rect.width }
          })
    dragRef.current = {
      kind,
      from: index,
      to: index,
      grab: kind === 'row' ? event.clientY : event.clientX,
      slots,
    }
    setDropIndex(index)
    setDragPoint({ x: event.clientX, y: event.clientY })
    const move = (ev: PointerEvent) => {
      const drag = dragRef.current
      const current = tableRef.current
      if (!drag || !current) return
      const point = drag.kind === 'row' ? ev.clientY : ev.clientX
      let to = Math.max(0, drag.slots.length - 1)
      for (let slotIndex = 0; slotIndex < drag.slots.length; slotIndex += 1) {
        const slot = drag.slots[slotIndex]
        if (point < slot.start + slot.size / 2) {
          to = slotIndex
          break
        }
      }
      drag.to = to
      setDropIndex(to)
      setDragPoint({ x: ev.clientX, y: ev.clientY })
      const slot = drag.slots[to]
      if (!slot) {
        setDropLine(null)
        return
      }
      const box = current.getBoundingClientRect()
      const edge = drag.from < to ? slot.start + slot.size : slot.start
      if (drag.kind === 'row') setDropLine({ x: box.left, y: edge, w: box.width, h: 2 })
      else setDropLine({ x: edge, y: box.top, w: 2, h: box.height })
    }
    const up = () => {
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', up)
      window.removeEventListener('pointercancel', up)
      const drag = dragRef.current
      const current = tableRef.current
      dragRef.current = null
      setDropIndex(null)
      setDragPoint(null)
      setDropLine(null)
      clearMotion()
      if (!drag || !current || drag.from === drag.to) return
      const editorView = crepeRef.current?.editor.ctx.get(editorViewCtx)
      if (editorView) reorderTable(editorView, current, drag.kind, drag.from, drag.to)
      window.requestAnimationFrame(() => syncTableBar())
    }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up)
    window.addEventListener('pointercancel', up)
  }

  const tableActions: { icon: string; label: string; run: () => void }[] = [
    { icon: 'align-left', label: '左对齐', run: () => runTableCommand(setColumnAlignment('left')) },
    { icon: 'align-center', label: '居中', run: () => runTableCommand(setColumnAlignment('center')) },
    { icon: 'align-right', label: '右对齐', run: () => runTableCommand(setColumnAlignment('right')) },
  ]

  // Typora 的表格菜单：增删行列和整表都在这里
  const tableMenuActions: { label: string; run: Command }[] = [
    { label: '上方插入行', run: addRowBefore },
    { label: '下方插入行', run: addRowAfter },
    { label: '左侧插入列', run: addColumnBefore },
    { label: '右侧插入列', run: addColumnAfter },
    { label: '删除本行', run: deleteRow },
    { label: '删除本列', run: deleteColumn },
    { label: '上移本行', run: shiftRow(-1) },
    { label: '下移本行', run: shiftRow(1) },
    { label: '左移本列', run: shiftColumn(-1) },
    { label: '右移本列', run: shiftColumn(1) },
  ]

  // 表格贴着视口顶部时菜单只能往下开，其它时候往上开，避免压住表头
  const menuDown = !!tableBar && tableBar.top < 240
  // 表格靠右时网格改成右对齐，避免超出窗口
  const gridRight = !!tableBar && tableBar.left + 220 > window.innerWidth

  /**
   * 统一撤销 / 重做：下发后立刻把正文对齐到 store 里的目标版本。
   * 两处必须兜底：
   * 1) 刚提交完还在 Milkdown 200ms 防抖里就按 Ctrl+Z：写入新内容 + 撤销回旧内容在同一个事件里被 React 批处理，
   *    markdown prop 没有变化 → applyRemote 不跑，正文会留在新内容上；
   * 2) 迟到的 markdownUpdated 会把被撤销的内容又写回 store。
   * 这里直接用目标 markdown 整篇替换（不写历史），并同步内嵌视频列表；lastEmitted 指向目标后，
   * 迟到的 markdownUpdated 会被「与当前视图不一致」拦掉。
   */
  const applyUnifiedHistory = (isUndo: boolean) => {
    const path = pathRef.current
    const ok = isUndo ? undoMarkdownDoc(path) : redoMarkdownDoc(path)
    if (!ok) return
    const crepeNow = crepeRef.current
    if (!crepeNow) return
    const storeDoc = useM.getState().docs.find((item) => item.path === path && item.kind === 'markdown')
    const view = crepeNow.editor.ctx.get(editorViewCtx)
    if (!storeDoc || !view?.state) return
    const target = storeDoc.content
    try {
      if (target !== crepeNow.getMarkdown()) {
        crepeNow.editor.action(replaceAllPreservingUndo(target))
        lastEmitted.current = target
      }
      const nextVideos = collectEmbeddedVideos(view.state.doc)
      setEmbeddedVideos((prev) => (sameEmbeddedVideos(prev, nextVideos) ? prev : nextVideos))
    } catch {
      return
    }
    // 整篇替换可能把正在聚焦的播放器节点换掉、焦点掉到 body：下一拍补回正文，连续 Ctrl+Z 才接得上
    const restoreFocus = () => {
      if (document.activeElement && document.activeElement !== document.body) return
      try {
        view.focus()
      } catch {
        /* 忽略 */
      }
    }
    window.setTimeout(restoreFocus, 0)
    window.setTimeout(restoreFocus, 80)
  }

  /** 行内编辑 `![名字](链接)` 提交时写回 image-block 的 src / caption：走正文事务，撤销/重做与 Markdown 保存
      都走原有链路；按出现顺序 + 原 src 校验定位，避免节点位置漂移改错视频。
      改了链接但没改名字、且名字还是「旧文件名」（默认名）时，名字跟着新文件名走；自定义名字不动。 */
  const updateEmbeddedVideoInfo = (index: number, src: string, next: { src: string; caption: string | null }) => {
    const view = crepeRef.current?.editor.ctx.get(editorViewCtx)
    if (!view?.state) return
    const target = collectEmbeddedVideos(view.state.doc)[index]
    if (!target || target.src !== src) return
    const node = view.state.doc.nodeAt(target.pos)
    if (!node) return
    const baseNameOf = (value: string) => {
      const trimmed = value.trim()
      if (/^(https?:)?\/\//i.test(trimmed)) {
        try {
          return decodeURIComponent(new URL(trimmed).pathname.split('/').filter(Boolean).pop() || '')
        } catch {
          return trimmed.split(/[?#]/)[0].split('/').pop() || ''
        }
      }
      return trimmed.split(/[\\/]/).pop() || ''
    }
    const currentCaption = String(node.attrs?.caption ?? '')
    let nextCaption = currentCaption
    if (next.caption !== null) nextCaption = next.caption
    else if (next.src !== src) {
      const oldBase = baseNameOf(src)
      const newBase = baseNameOf(next.src)
      // 只有名字仍是旧文件名（默认名）时才跟着新文件名走；用户主动清空的名字保持为空
      if (currentCaption && currentCaption === oldBase) nextCaption = newBase || currentCaption
    }
    if (next.src === src && nextCaption === currentCaption) return
    try {
      view.dispatch(view.state.tr.setNodeMarkup(target.pos, undefined, { ...node.attrs, src: next.src, caption: nextCaption }))
    } catch {
      return
    }
    const updated = collectEmbeddedVideos(view.state.doc)
    setEmbeddedVideos((prev) => (sameEmbeddedVideos(prev, updated) ? prev : updated))
  }

  return (
    <div
      className={`editor-scroll ${splitPane ? 'is-split-pane' : ''} ${editable ? '' : 'is-reading'}`}
      onFocusCapture={() => {
        if (splitPane && splitAuthorityRef) splitAuthorityRef.current = 'prose'
      }}
      ref={(el) => {
        ;(scrollRef as MutableRefObject<HTMLDivElement | null>).current = el
        if (partnerScrollRef && splitPane) partnerScrollRef.current = el
        if (el && splitPane) onSplitScrollerReadyRef.current?.()
      }}
      onPointerMove={(event) => {
        if (dragRef.current) return
        const view = crepeRef.current?.editor.ctx.get(editorViewCtx)
        const selectionInTable = view ? isInTable(view.state) : false
        const target = event.target as HTMLElement | null
        const block = target?.closest('.milkdown-table-block') as HTMLElement | null
        const hovered = (target?.closest('table') ??
          Array.from(block?.querySelectorAll<HTMLTableElement>('.table-wrapper table') ?? []).find(
            (candidate) => candidate.rows.length > 0
          ) ??
          null) as HTMLTableElement | null
        let table = hovered && hostRef.current?.contains(hovered) ? hovered : null
        if (!table && tableRef.current?.isConnected) {
          // 左侧行抓手带、上沿列抓手带也算「在表格上」，抓手才能在选区不在表格里时出现
          const box = tableRef.current.getBoundingClientRect()
          if (
            event.clientX >= box.left - 36 &&
            event.clientX <= box.right + 12 &&
            event.clientY >= box.top - 40 &&
            event.clientY <= box.bottom + 12
          ) {
            table = tableRef.current
          }
        }
        if (table) {
          if (table !== tableRef.current) {
            pinTableRef.current = table
            tableRef.current = table
            setInTable(true)
            scheduleSyncTableBar()
          }
        } else if (!selectionInTable && tableRef.current) {
          pinTableRef.current = null
          tableRef.current = null
          setInTable(false)
          setTableBar(null)
          setRowGrips([])
          setColGrips([])
        }

        if (!table) {
          setNearRow((value) => (value == null ? value : null))
          setNearCol((value) => (value == null ? value : null))
          return
        }

        const box = table.getBoundingClientRect()
        const rows = Array.from(table.rows)
        let row: number | null = null
        let col: number | null = null
        for (let index = 0; index < rows.length; index += 1) {
          const rect = rows[index].getBoundingClientRect()
          if (
            event.clientY >= rect.top - 4 &&
            event.clientY <= rect.bottom + 4 &&
            event.clientX >= rect.left - 32 &&
            event.clientX <= rect.right + 12
          ) {
            row = index
            break
          }
        }
        const cells = Array.from(rows[0]?.cells ?? [])
        for (let index = 0; index < cells.length; index += 1) {
          const rect = cells[index].getBoundingClientRect()
          if (event.clientX >= rect.left && event.clientX <= rect.right) {
            col = index
            break
          }
        }
        // 左上角归整表六点；上沿带出列抓手，其余位置出行抓手
        const inCorner = event.clientY < box.top && event.clientX < box.left
        const inTopBand = event.clientY >= box.top - 16 && event.clientY <= box.top + 8
        const nextRow = inTopBand || inCorner ? null : row
        const nextCol = inTopBand && !inCorner ? col : null
        setNearRow((value) => (value === nextRow ? value : nextRow))
        setNearCol((value) => (value === nextCol ? value : nextCol))
      }}
      onPointerLeave={() => {
        if (dragRef.current) return
        setNearRow(null)
        setNearCol(null)
        const view = crepeRef.current?.editor.ctx.get(editorViewCtx)
        if (view && isInTable(view.state)) return
        if (!tableRef.current) return
        pinTableRef.current = null
        tableRef.current = null
        setInTable(false)
        setTableBar(null)
        setRowGrips([])
        setColGrips([])
      }}
    >
      {tableBar ? (
        <div
          className={`m-table-bar ${tableMenu || gridMenu ? 'is-open' : ''}`}
          style={{ left: tableBar.left, top: tableBar.top }}
          onMouseDown={(event) => event.preventDefault()}
        >
          <div className="m-table-bar__group">
            <button
              className="m-table-bar__btn"
              title="表格大小"
              aria-label="表格大小"
              onClick={openGridMenu}
            >
              <TableIcon name="table-grid" />
            </button>
            {tableActions.map((action) => (
              <button
                key={action.icon}
                className="m-table-bar__btn"
                title={action.label}
                aria-label={action.label}
                onClick={action.run}
              >
                <TableIcon name={action.icon} />
              </button>
            ))}
          </div>
          <div className="m-table-bar__group">
            <button
              className="m-table-bar__btn"
              title="表格操作"
              aria-label="表格操作"
              onClick={() => {
                setTableMenu((open) => !open)
                setGridMenu(false)
              }}
            >
              <TableIcon name="more" />
            </button>
          </div>
          {gridMenu ? (
            <div
              className={`m-table-bar__grid ${menuDown ? 'is-down' : ''} ${
                gridRight ? 'is-right' : ''
              }`}
              onMouseLeave={() =>
                setGridHover(
                  tableSize
                    ? {
                        rows: Math.min(tableSize.rows, 10),
                        cols: Math.min(tableSize.cols, 10),
                      }
                    : null
                )
              }
            >
              {Array.from({ length: 100 }).map((_, index) => {
                const rows = Math.floor(index / 10) + 1
                const cols = (index % 10) + 1
                const cur = tableSize
                const hover = gridHover ?? cur
                const inCurrent = cur ? rows <= cur.rows && cols <= cur.cols : false
                const inHover = hover ? rows <= hover.rows && cols <= hover.cols : false
                const shrink =
                  !!cur &&
                  !!hover &&
                  inCurrent &&
                  !inHover &&
                  (hover.rows < cur.rows || hover.cols < cur.cols)
                const grow = inHover && !!cur && (rows > cur.rows || cols > cur.cols)
                const keep = inHover && inCurrent
                const cellClass = [
                  inCurrent && !hover ? 'is-base' : '',
                  keep ? 'is-keep' : '',
                  grow ? 'is-grow' : '',
                  shrink ? 'is-shrink' : '',
                  inHover && !cur ? 'is-hover' : '',
                ]
                  .filter(Boolean)
                  .join(' ')
                return (
                  <button
                    key={index}
                    className={cellClass}
                    aria-label={`${rows} 行 ${cols} 列`}
                    onMouseEnter={() => setGridHover({ rows, cols })}
                    onClick={() => applyGridSize(rows, cols)}
                  />
                )
              })}
              <span className="m-table-bar__grid-caption">
                {tableSize ? (
                  <>
                    <span className="m-table-bar__grid-meta is-current">
                      当前{' '}
                      <em>
                        {tableSize.rows}×{tableSize.cols}
                      </em>
                    </span>
                    {gridHover ? (
                      <span
                        className={`m-table-bar__grid-meta is-next${
                          gridHover.rows === tableSize.rows && gridHover.cols === tableSize.cols
                            ? ' is-unchanged'
                            : ''
                        }`}
                      >
                        改为{' '}
                        <em>
                          {gridHover.rows}×{gridHover.cols}
                        </em>
                      </span>
                    ) : null}
                  </>
                ) : (
                  '表格大小'
                )}
              </span>
              {tableSize ? (
                <span className="m-table-bar__grid-legend">
                  灰·已有　青·保留　亮青·新增　红·将删
                </span>
              ) : null}
            </div>
          ) : null}
          {tableMenu ? (
            <div className={`m-table-bar__menu is-right ${menuDown ? 'is-down' : ''}`}>
              {tableMenuActions.map((action) => (
                <button
                  key={action.label}
                  onClick={() => {
                    setTableMenu(false)
                    runTableCommand(action.run)
                  }}
                >
                  {action.label}
                </button>
              ))}
              <hr />
              <button
                className="is-danger"
                onClick={() => {
                  setTableMenu(false)
                  runTableCommand(deleteTable)
                }}
              >
                删除表格
              </button>
            </div>
          ) : null}
        </div>
      ) : null}
      {dropLine ? (
        <div className="m-drop" style={{ left: dropLine.x, top: dropLine.y, width: dropLine.w, height: dropLine.h }} />
      ) : null}
      {tableBar
        ? rowGrips.map((grip) => {
            const dragging = dragPoint != null && dragRef.current?.kind === 'row' && dragRef.current.from === grip.index
            const on = nearRow === grip.index || dragging
            return (
              <button
                key={`row-${grip.index}`}
                className={`m-grip is-row ${on ? 'is-on' : ''} ${dragging ? 'is-dragging' : ''} ${
                  dropIndex === grip.index && dragRef.current?.kind === 'row' ? 'is-target' : ''
                }`}
                style={{ left: dragging && dragPoint ? dragPoint.x : grip.x, top: dragging && dragPoint ? dragPoint.y : grip.y }}
                title="拖动这一行"
                aria-label="拖动这一行"
                onPointerDown={(event) => onGripDown('row', grip.index, event)}
              />
            )
          })
        : null}
      {tableBar
        ? colGrips.map((grip) => {
            const dragging = dragPoint != null && dragRef.current?.kind === 'col' && dragRef.current.from === grip.index
            const on = nearCol === grip.index || dragging
            return (
              <button
                key={`col-${grip.index}`}
                className={`m-grip is-col ${on ? 'is-on' : ''} ${dragging ? 'is-dragging' : ''} ${
                  dropIndex === grip.index && dragRef.current?.kind === 'col' ? 'is-target' : ''
                }`}
                style={{ left: dragging && dragPoint ? dragPoint.x : grip.x, top: dragging && dragPoint ? dragPoint.y : grip.y }}
                title="拖动这一列"
                aria-label="拖动这一列"
                onPointerDown={(event) => onGripDown('col', grip.index, event)}
              />
            )
          })
        : null}
      {linkDialog ? (
        <NameDialog
          title={linkDialog.kind === 'cm' ? `链接地址（${linkDialog.label}）` : '链接地址'}
          placeholder="https://"
          defaultValue="https://"
          confirmText="添加链接"
          onCancel={() => setLinkDialog(null)}
          onConfirm={(href) => {
            if (linkDialog.kind === 'cm') {
              linkDialog.apply(href)
            } else {
              const v = crepeRef.current?.editor.ctx.get(editorViewCtx)
              if (v) {
                applyLinkMarkToRanges(v, href, linkDialog.ranges)
                if (hostRef.current) syncCodeBlocksInSelection(v, hostRef.current)
              }
            }
            setLinkDialog(null)
          }}
        />
      ) : null}
      {selectionBar ? (
        <SelectionToolbar
          anchor={selectionBar.anchor}
          active={selectionBar.active}
          onAction={(action) => {
            runEditorAction(action)
            if (action === 'link') setSelectionBar(null)
            else computeSelectionBarNow()
          }}
        />
      ) : null}
      {editorMenu ? (
        <EditorMenu
          x={editorMenu.x}
          y={editorMenu.y}
          active={editorMenu.active}
          mode={editorMenu.mode}
          onClose={() => {
            setEditorMenu(null)
            menuCmRef.current = null
          }}
          onAction={(action) => {
            runEditorAction(action)
            const v = crepeRef.current?.editor.ctx.get(editorViewCtx)
            if (!v) return
            setEditorMenu((menu) =>
              menu
                ? {
                    ...menu,
                    active: [
                      ...new Set([...activeEditorActions(v.state), ...activeHeldSelectionMarks(v)]),
                    ] as EditorAction[],
                  }
                : menu
            )
          }}
        />
      ) : null}
      {blockMenu ? (
        <ContextMenu
          x={blockMenu.x}
          y={blockMenu.y}
          onClose={() => setBlockMenu(null)}
          items={[
            {
              label: '在上方插入块',
              icon: 'plus',
              onClick: () => runBlockMenuAction('insert-before', blockMenu.pos),
            },
            {
              label: '在下方插入块',
              icon: 'plus',
              onClick: () => runBlockMenuAction('insert-after', blockMenu.pos),
            },
            {
              label: '复制此块',
              icon: 'copy',
              onClick: () => runBlockMenuAction('duplicate', blockMenu.pos),
            },
            {
              label: '剪切此块',
              icon: 'edit',
              onClick: () => runBlockMenuAction('cut', blockMenu.pos),
            },
            {
              label: '删除此块',
              icon: 'trash',
              danger: true,
              onClick: () => runBlockMenuAction('delete', blockMenu.pos),
            },
          ]}
        />
      ) : null}
      <div className={`editor-page ${editable ? 'm-editing' : 'is-reading'}`}>
        <div className="m-milkdown" ref={hostRef} />
        {ready && embeddedVideos.length
          ? embeddedVideos.map((item, index) => (
              <EmbeddedVideo
                // 只用出现顺序作 key：改链接时保留同一个实例（内部 VideoPlayer 自己按 src 重挂），
                // 这样提交后的焦点恢复还能把焦点落回新播放器上，紧接着 Ctrl+Z 不会落空
                key={`m-video:${index}`}
                src={item.src}
                caption={item.caption}
                docPath={path}
                index={index}
                editable={editable}
                scopeRef={hostRef}
                onVideoInfoChange={(next) => updateEmbeddedVideoInfo(index, item.src, next)}
                onOpenPlayer={(absolute) => {
                  void useM.getState().openFile(absolute)
                }}
              />
            ))
          : null}
        {ready ? null : <div className="editor-loading">正在准备编辑器…</div>}
      </div>
    </div>
  )
}
