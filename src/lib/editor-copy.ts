import { EditorView as CMView } from '@codemirror/view'
import {
  getEditorSelectPointer,
  consumeCmCrossBlockDragEnded,
  consumeProseCrossBlockDragEnded,
  isCmCrossBlockDrag,
  isEditorPointerSelecting,
} from './selection-guard'
import type { Node as ProseNode } from '@milkdown/kit/prose/model'
import { Selection, TextSelection } from '@milkdown/kit/prose/state'
import type { EditorView as ProseView } from '@milkdown/kit/prose/view'

/**
 * 跨块选区：块原子语义（Notion / 飞书同款可观察行为）
 *
 * - 文本块之间（段落、标题、列表、引用、**表格单元格**）：完全交给浏览器原生选区，
 *   字符级连续，不做任何接管；
 * - 不可编辑块（DOM 上 `contenteditable="false"`：code_block / image-block / hr）：
 *   选区一旦跨过它的边界，它就按「一个整体」参与选中，不再算块内第几行。
 *   飞书对图片、表格这类块也是这个行为。
 *
 * 为什么不写模型：
 * 原生选区的端点进不了 `contenteditable="false"` 的 node view，ProseMirror 的
 * `selectionToDOM` 写进去只会让浏览器把**整段**选区夹掉（实测 46 字 → 0 字符），
 * 于是「模型写对了、段落高亮没了」。所以拖选过程与松手都**不写模型**，
 * 视觉由两层各自绘制：正文用原生选区、不可编辑块用 `.weft-range-sel` 整块染色。
 *
 * 哪些块算「不可编辑」按 DOM 属性判定，不按节点名：
 * 以后新增视频块 / HTML 块 / 画布块，只要 node view 是 contenteditable=false，
 * 自动走同一套规则。表格块本身是可编辑的（cell 是文本），不会被卷进来 ——
 * 它内部那几个 contenteditable=false 只是拖拽手柄，所以只认 ProseMirror 的直接子节点。
 */

const ATOMIC_SELECTOR = '[contenteditable="false"]'

type DomObserverLike = { stop: () => void; start: () => void }

function domObserverOf(view: ProseView): DomObserverLike | null {
  const o = (view as unknown as { domObserver?: DomObserverLike }).domObserver
  return o && typeof o.stop === 'function' && typeof o.start === 'function' ? o : null
}

let frozenView: ProseView | null = null

/**
 * 拖选期间让 ProseMirror「闭嘴」：停掉它的 DOMObserver（MutationObserver + selectionchange）。
 *
 * 为什么必须这么做（这是所有抖动的总根因）：
 * 拖动时浏览器在**原生选区**里连续扩选，而 PM 的 DOMObserver 每收到一次 selectionchange
 * 就把 DOM 选区读回模型、再经插件（尤其 prosemirror-tables 的 normalizeSelection）改写，
 * 最后 selectionToDOM 把结果**写回 DOM**。于是每一帧都是
 * 「浏览器扩选 → PM 读 → PM 折回 → PM 写回 → 浏览器再扩」，屏幕上看就是疯狂抖动；
 * 跨单元格的 TextSelection 会被折成「首格内容」，看起来就是「表格选不中 / 只选中一个词」；
 * 端点落在 contenteditable=false 的代码块上会被夹掉，看起来就是「松手就消失」。
 *
 * 冻结期间：不读、不写，原生选区只由浏览器（和我们）控制，稳定。
 */
export function freezeProseSelectionSync(view: ProseView) {
  if (frozenView === view) return
  unfreezeProseSelectionSync()
  const o = domObserverOf(view)
  if (!o) return
  try {
    o.stop()
  } catch {
    return
  }
  frozenView = view
}

export function unfreezeProseSelectionSync() {
  const v = frozenView
  frozenView = null
  if (!v) return
  try {
    domObserverOf(v)?.start()
  } catch {
    /* 版本差异时退回原行为：下一次 selectionchange 自己会同步 */
  }
}

function isProseSelectionFrozen(view?: ProseView) {
  return view ? frozenView === view : frozenView !== null
}

/**
 * 解冻后把 DOM 里的选区读回模型。
 * 冻结期间 PM 的 `state.selection` 是旧值，不补这一步，按 Delete 会删错地方。
 */
export function syncProseSelectionFromDom(view: ProseView) {
  try {
    const sel = (view as unknown as { domSelection?: () => Selection | null }).domSelection?.()
    if (!sel || sel.eq(view.state.selection)) return
    view.dispatch(view.state.tr.setSelection(sel).setMeta('addToHistory', false))
  } catch {
    /* 选区落在块缝上读不回来，保持原样 */
  }
}

/** DEV 下把跨块拖选的关键判定记到 globalThis.__dragLog，探针可以直接读 */
function crossTrace(step: string, data?: Record<string, unknown>) {
  if (!import.meta.env.DEV) return
  const g = globalThis as unknown as { __dragLog?: unknown[] }
  if (!g.__dragLog) g.__dragLog = []
  g.__dragLog.push({ step, ...data })
  if (g.__dragLog.length > 80) g.__dragLog.shift()
}

function atomicBlockEls(host: HTMLElement): HTMLElement[] {
  // host 可能是编辑器外壳（.weft-milkdown / .editor-page），块的直接父节点是 .ProseMirror，
  // 所以先定位根，只认「ProseMirror 的直接子节点」：表格 / 列表内部的 contenteditable=false
  // 是拖拽手柄，不是原子块。
  const root = host.querySelector('.ProseMirror') ?? host
  return [...root.querySelectorAll<HTMLElement>(ATOMIC_SELECTOR)].filter(
    (el) => el.parentElement === root
  )
}

function blockDocRange(view: ProseView, el: HTMLElement): { from: number; to: number } | null {
  try {
    const pos = view.posAtDOM(el, 0)
    const node = view.state.doc.nodeAt(pos)
    if (!node) return null
    return { from: pos, to: pos + node.nodeSize }
  } catch {
    return null
  }
}

function rangesIntersect(aFrom: number, aTo: number, bFrom: number, bTo: number) {
  return Math.min(aFrom, aTo) < bTo && Math.max(aFrom, aTo) > bFrom
}

/** 镜像进 CodeMirror 时打标记：milkdown 的 forwardUpdate 看到后不再写回正文 */
function dispatchMirroredCmSelection(cm: CMView, anchor: number, head: number) {
  const max = cm.state.doc.length
  const a = Math.max(0, Math.min(max, anchor))
  const h = Math.max(0, Math.min(max, head))
  const main = cm.state.selection.main
  if (main.anchor === a && main.head === h) return
  try {
    cm.dispatch({ selection: { anchor: a, head: h } })
  } catch {
    /* 选区越界就丢掉这一次，不能让异常把编辑器打进死循环 */
  }
}

function textPosInInline(doc: ProseNode, pos: number) {
  if (pos < 0 || pos > doc.content.size) return false
  try {
    return doc.resolve(pos).parent.inlineContent
  } catch {
    return false
  }
}

function dispatchTextSelection(view: ProseView, anchor: number, head: number) {
  const doc = view.state.doc
  if (!textPosInInline(doc, anchor) || !textPosInInline(doc, head)) return
  try {
    const sel = TextSelection.create(doc, anchor, head)
    if (sel.eq(view.state.selection)) return
    view.dispatch(view.state.tr.setSelection(sel).setMeta('addToHistory', false))
  } catch {
    /* 端点落在块缝上时 TextSelection 会抛错，这里直接放弃 */
  }
}

function cmSelectionSlice(view: CMView): string | null {
  const { from, to } = view.state.selection.main
  if (from === to) return null
  return view.state.sliceDoc(from, to)
}

function focusedCodeMirror(host: HTMLElement): CMView | null {
  const active = document.activeElement
  if (!active) return null
  const root = active.closest?.('.cm-editor')
  if (!(root instanceof HTMLElement) || !host.contains(root)) return null
  return CMView.findFromDOM(root)
}

function cmView(block: Element) {
  const root = block.querySelector('.cm-editor') ?? block.querySelector('.cm-content')
  if (!root) return null
  return CMView.findFromDOM(root as HTMLElement)
}

/** 代码块在文档里的位置（内容起点 = pos + 1） */
export function codeBlockPos(view: ProseView, block: HTMLElement): number | null {
  try {
    const raw = view.posAtDOM(block, 0)
    const $pos = view.state.doc.resolve(raw)
    for (let depth = $pos.depth; depth > 0; depth -= 1) {
      if ($pos.node(depth).type.name !== 'code_block') continue
      return $pos.before(depth) + 1
    }
    const node = view.state.doc.nodeAt(raw)
    if (node?.type.name === 'code_block') return raw + 1
  } catch {
    return null
  }
  return null
}

function leafText(node: ProseNode): string {
  if (node.type.name === 'hard_break') return '\n'
  if (node.type.isBlock) return '\n'
  return ''
}

/**
 * 把范围扩到「整块」：擦过的 code_block 一律按整块纳入。
 * 这就是块原子语义在复制/删除侧的实现——不需要知道块内第几行。
 */
function expandRange(doc: ProseNode, from: number, to: number) {
  let a = from
  let b = to
  doc.nodesBetween(from, to, (node, pos) => {
    if (node.type.name !== 'code_block') return
    a = Math.min(a, pos + 1)
    b = Math.max(b, pos + node.nodeSize - 1)
  })
  const $from = doc.resolve(from)
  const $to = doc.resolve(to)
  if ($from.nodeBefore?.type.name === 'code_block') {
    const p = from - $from.nodeBefore.nodeSize
    a = Math.min(a, p + 1)
    b = Math.max(b, from)
  }
  if ($to.nodeAfter?.type.name === 'code_block') {
    a = Math.min(a, to + 1)
    b = Math.max(b, to + $to.nodeAfter.nodeSize - 1)
  }
  return { from: a, to: b }
}

export function copyTextForRange(
  doc: ProseNode,
  from: number,
  to: number,
  _view?: ProseView,
  _host?: HTMLElement
) {
  try {
    const size = doc.content.size
    const lo = Math.max(0, Math.min(size, Math.min(from, to)))
    const hi = Math.max(0, Math.min(size, Math.max(from, to)))
    const { from: a, to: b } = expandRange(doc, lo, hi)
    return doc
      .textBetween(a, b, '\n\n', leafText)
      .replace(/\n{3,}/g, '\n\n')
      .trimEnd()
  } catch {
    return ''
  }
}

function cmSelectionParts(view: ProseView, host: HTMLElement, pmFrom: number, pmTo: number) {
  const empty = pmFrom === pmTo
  const out: { pos: number; text: string }[] = []
  host.querySelectorAll('.milkdown-code-block').forEach((block) => {
    if (!(block instanceof HTMLElement)) return
    const cm = cmView(block)
    if (!cm) return
    const { from, to } = cm.state.selection.main
    if (from === to) return
    const base = codeBlockPos(view, block)
    if (base == null) return
    if (!empty && base >= pmFrom && base <= pmTo) return
    out.push({ pos: base, text: cm.state.sliceDoc(from, to) })
  })
  return out
}

/** 拖选结束时握着的跨块选区（只存文档位置，从不写进模型） */
type CrossDragSelection = {
  doc: ProseNode
  from: number
  to: number
  /** 删除整块用：node 边界，避免只删内容留下空块 */
  deleteFrom: number
  deleteTo: number
}

let crossDragSelection: CrossDragSelection | null = null

/**
 * 松手后是否继续保持「选区冻结」。
 * 只要拖选跨过 PM 无法用 TextSelection 表达的块（代码块 / 图片 / 表格 / 列表容器），
 * 就不能解冻 —— 一解冻 PM 立刻把选区改写掉，屏幕上的高亮当场消失。
 */
let holdSelectionAfterDrag = false

export function shouldHoldSelectionAfterDrag() {
  return holdSelectionAfterDrag
}

/** 范围里是否跨过表格 / 列表这类结构性块（PM 会把跨单元格的选区折回首格） */
function crossesStructuralBlock(view: ProseView, host: HTMLElement, span: { from: number; to: number }) {
  const root = host.querySelector('.ProseMirror') ?? host
  const blocks = root.querySelectorAll(':scope > .milkdown-table-block, :scope > ul, :scope > ol')
  let hit = false
  blocks.forEach((el) => {
    if (hit || !(el instanceof HTMLElement)) return
    const range = blockDocRange(view, el)
    if (!range) return
    if (rangesIntersect(span.from, span.to, range.from, range.to)) hit = true
  })
  return hit
}

function liveCrossSelection(view: ProseView): CrossDragSelection | null {
  const held = crossDragSelection
  if (!held) return null
  // 文档一变（输入、撤销、折叠）位置就不可信了；PM 的 doc 是不可变对象，直接比引用
  if (held.doc !== view.state.doc) {
    crossDragSelection = null
    return null
  }
  return held
}

/** 松手后是否握着跨块选区（右键菜单靠它决定是否给出「复制」） */
export function hasCrossBlockDragSelection(view: ProseView): boolean {
  return liveCrossSelection(view) !== null
}

/** 作废跨块选区；返回是否确实作废了（用于同步右键菜单状态） */
export function clearCrossBlockDragSelection(view?: ProseView): boolean {
  if (view && liveCrossSelection(view) === null) {
    holdSelectionAfterDrag = false
    return false
  }
  const had = crossDragSelection !== null
  crossDragSelection = null
  holdSelectionAfterDrag = false
  return had
}

/**
 * 删除跨块选区（Delete / Backspace）。
 * 模型里表达不了「跨代码块 + 表格」的选区，所以按快照的节点边界整块删，
 * 否则会只删掉块内文字、留下一堆空块。
 */
export function crossBlockDeleteSelection(view: ProseView): boolean {
  const held = liveCrossSelection(view)
  if (!held) return false
  crossDragSelection = null
  holdSelectionAfterDrag = false
  try {
    view.dispatch(view.state.tr.delete(held.deleteFrom, held.deleteTo).scrollIntoView())
  } catch {
    return false
  }
  return true
}

/** 代码块头部「复制」：选区跨到本块时复制整条选区（与 Ctrl+C 一致），否则返回 null */
export function crossBlockCopyFor(view: ProseView, host: HTMLElement, block: HTMLElement) {
  const held = liveCrossSelection(view)
  if (!held) return null
  const range = blockDocRange(view, block)
  if (!range) return null
  if (!rangesIntersect(held.from, held.to, range.from, range.to)) return null
  return copyTextForRange(view.state.doc, held.from, held.to, view, host) || null
}

export function gatherLiveCopyText(view: ProseView, host: HTMLElement) {
  const held = liveCrossSelection(view)
  if (held) return copyTextForRange(view.state.doc, held.from, held.to, view, host) || null

  const parts: { pos: number; text: string }[] = []
  const { from, to, empty } = view.state.selection
  if (!empty) {
    parts.push({ pos: from, text: copyTextForRange(view.state.doc, from, to, view, host) })
  }
  cmSelectionParts(view, host, empty ? -1 : from, empty ? -1 : to).forEach((part) => parts.push(part))
  if (!parts.length) {
    const $pos = view.state.selection.$from
    if ($pos.parent.isTextblock && $pos.parent.textContent) {
      return $pos.parent.textContent
    }
    return null
  }
  parts.sort((x, y) => x.pos - y.pos)
  return parts.map((p) => p.text).join('\n\n') || null
}

export function attachUnifiedCopy(
  host: HTMLElement,
  getView: () => ProseView | null,
  options: { editable: () => boolean }
) {
  const onCopy = (event: ClipboardEvent) => {
    if (!options.editable()) return
    if (!host.contains(event.target as Node)) return

    const view = getView()
    if (!view) return

    const held = liveCrossSelection(view)
    if (held) {
      const text = copyTextForRange(view.state.doc, held.from, held.to, view, host)
      if (!text) return
      event.clipboardData?.setData('text/plain', text)
      event.preventDefault()
      return
    }

    const cm = focusedCodeMirror(host)
    if (cm) {
      const { from, to } = cm.state.selection.main
      if (from === to) return
      const slice = cmSelectionSlice(cm)
      if (!slice) return
      event.clipboardData?.setData('text/plain', slice)
      event.preventDefault()
      return
    }

    /**
     * 冻结期间 PM 的 state.selection 是旧值（甚至可能是拖动前的选区），
     * 拿它去拼剪贴板会复制错内容。这时直接放行，让浏览器按原生选区复制。
     */
    if (isProseSelectionFrozen(view)) return
    if (view.state.selection.empty) return
    const text = gatherLiveCopyText(view, host)
    if (!text) return
    event.clipboardData?.setData('text/plain', text)
    event.preventDefault()
  }

  const onCut = (event: ClipboardEvent) => {
    if (!options.editable()) return
    if (!host.contains(event.target as Node)) return

    const view = getView()
    if (!view) return

    const held = liveCrossSelection(view)
    if (held) {
      const text = copyTextForRange(view.state.doc, held.from, held.to, view, host)
      if (!text) return
      crossDragSelection = null
      event.clipboardData?.setData('text/plain', text)
      event.preventDefault()
      // 整块连节点一起删，否则会留下一堆空代码块
      view.dispatch(view.state.tr.delete(held.deleteFrom, held.deleteTo))
      host.querySelectorAll('.weft-range-sel').forEach((el) => el.classList.remove('weft-range-sel'))
      return
    }

    const cm = focusedCodeMirror(host)
    if (cm) {
      const { from, to } = cm.state.selection.main
      if (from === to) return
      const slice = cmSelectionSlice(cm)
      if (!slice) return
      event.clipboardData?.setData('text/plain', slice)
      event.preventDefault()
      cm.dispatch({ changes: { from, to, insert: '' } })
      return
    }

    if (isProseSelectionFrozen(view)) return
    if (view.state.selection.empty) return
    const text = gatherLiveCopyText(view, host)
    if (!text) return
    event.clipboardData?.setData('text/plain', text)
    event.preventDefault()
    view.dispatch(view.state.tr.deleteSelection())
  }

  // 冒泡阶段接管：不抢 ProseMirror / CodeMirror 的选区与默认复制，仅在确有选区时写剪贴板
  host.addEventListener('copy', onCopy)
  host.addEventListener('cut', onCut)

  /**
   * 拖选期间禁止「拖放插入」。
   *
   * 冻结期间 PM 不看 DOM 变化，浏览器若把一次原生文本拖放直接插进 contenteditable，
   * PM 事后回读会把它当成一次结构变更解析 —— 实测会凭空多出
   * "ar" / "itle:  tring" 这种碎块段落（还会自动存盘，等于毁文件）。
   * 冻结期间一律拒收 drop 与 insertFromDrop。
   */
  const onDrop = (event: DragEvent) => {
    if (!isProseSelectionFrozen()) return
    event.preventDefault()
    event.stopPropagation()
  }
  const onBeforeInput = (event: InputEvent) => {
    if (!isProseSelectionFrozen()) return
    if (event.inputType === 'insertFromDrop') {
      event.preventDefault()
      event.stopPropagation()
    }
  }
  host.addEventListener('drop', onDrop, true)
  host.addEventListener('beforeinput', onBeforeInput, true)

  return () => {
    host.removeEventListener('copy', onCopy)
    host.removeEventListener('cut', onCut)
    host.removeEventListener('drop', onDrop, true)
    host.removeEventListener('beforeinput', onBeforeInput, true)
  }
}

function pointerInBlock(block: HTMLElement) {
  const ptr = getEditorSelectPointer()
  if (!ptr) return false
  const rect = block.getBoundingClientRect()
  const inRect =
    ptr.x >= rect.left && ptr.x <= rect.right && ptr.y >= rect.top && ptr.y <= rect.bottom
  if (inRect) return true
  if (!isEditorPointerSelecting()) return false
  const hit = document.elementFromPoint(ptr.x, ptr.y)
  return !!(hit && block.contains(hit))
}

function previewOffsetAtPointer(
  block: HTMLElement,
  text: string,
  x: number,
  y: number
): number | null {
  const surface =
    block.querySelector<HTMLElement>('.weft-code-preview code') ??
    block.querySelector<HTMLElement>('.milkdown-code-block-placeholder code') ??
    block.querySelector<HTMLElement>('.preview-panel code') ??
    block.querySelector<HTMLElement>('.codemirror-host .cm-content')
  if (!surface) return null
  const rect = surface.getBoundingClientRect()
  if (y < rect.top || y > rect.bottom) return null
  const style = getComputedStyle(surface)
  const lineHeight = parseFloat(style.lineHeight) || 20
  const line = Math.max(0, Math.floor((y - rect.top) / lineHeight))
  const lines = text.split('\n')
  let offset = 0
  for (let i = 0; i < Math.min(line, lines.length); i++) offset += lines[i].length + 1
  const mono = parseFloat(style.fontSize) * 0.6 || 8
  const col = Math.max(0, Math.floor((x - rect.left) / mono))
  offset += Math.min(col, lines[line]?.length ?? 0)
  return Math.max(0, Math.min(text.length, offset))
}

function offsetAtPointerInBlock(
  block: HTMLElement,
  text: string,
  x: number,
  y: number,
  cm: CMView | null
): number | null {
  if (cm) {
    try {
      return cm.posAtCoords({ x, y }) ?? null
    } catch {
      return null
    }
  }
  return previewOffsetAtPointer(block, text, x, y)
}

function findBlockAtPointer(host: HTMLElement, ptr: { x: number; y: number }) {
  let block: HTMLElement | null = null
  const hit = document.elementFromPoint(ptr.x, ptr.y)
  if (hit instanceof Element) {
    const found = hit.closest('.milkdown-code-block')
    if (found instanceof HTMLElement && host.contains(found)) block = found
    // 指针确实压在正文文本上时，不要再按块矩形去猜：代码块的外边距 / 阴影
    // 常与相邻段落重叠，回退扫描会把「段落」判成「下一个代码块」。
    if (!block && hit.closest('p, li, h1, h2, h3, h4, h5, h6, blockquote, table')) return null
  }
  if (!block) {
    host.querySelectorAll('.milkdown-code-block').forEach((el) => {
      if (block || !(el instanceof HTMLElement)) return
      if (pointerInBlock(el)) block = el
    })
  }
  return block
}

function docPosAtPointer(
  view: ProseView,
  host: HTMLElement,
  ptr: { x: number; y: number }
): number | null {
  const block = findBlockAtPointer(host, ptr)
  if (block) {
    const base = codeBlockPos(view, block)
    if (base == null) return null
    const node = view.state.doc.nodeAt(base - 1)
    if (node?.type.name !== 'code_block') return null
    const cm = cmView(block)
    const off = offsetAtPointerInBlock(block, node.textContent, ptr.x, ptr.y, cm)
    if (off == null) return null
    return base + Math.max(0, Math.min(node.textContent.length, off))
  }
  try {
    const coords = view.posAtCoords({ left: ptr.x, top: ptr.y })
    return coords?.pos ?? null
  } catch {
    return null
  }
}

/** 位置所属代码块的内容起点（不在块内返回 null） */
function enclosingCodeBlockStart(doc: ProseNode, pos: number): number | null {
  try {
    const $pos = doc.resolve(pos)
    for (let depth = $pos.depth; depth > 0; depth -= 1) {
      if ($pos.node(depth).type.name !== 'code_block') continue
      return $pos.before(depth)
    }
  } catch {
    /* 越界位置当作不在块内 */
  }
  return null
}

/**
 * 模型端点不能落在不可编辑块里：退到相邻正文里最近的文本位置。
 *
 * 注意不能只做一次 findFrom —— code_block 的 content 是 text*，PM 认为块内也是
 * 「合法文本位置」，一次查找可能正好落进**另一个**代码块（H1/H2 那类失败就是这么来的），
 * 所以命中块内就继续往外找。
 */
/**
 * 把焦点从块内 CodeMirror 收回到 ProseMirror。
 *
 * 直接 `view.focus()` 不够：块内 `.cm-content` 自己是 contenteditable，
 * Chrome 会认为焦点仍在编辑区里，外层 `.ProseMirror.focus()` 被忽略，
 * 于是 PM 的 `hasFocus()` 为假 → `selectionToDOM` 直接 return → 正文那半不亮。
 * 先把块内的活动元素 blur 掉，焦点才会真的回到 PM。
 */
function takeProseFocus(view: ProseView) {
  const active = document.activeElement
  if (active instanceof HTMLElement && active.closest('.cm-editor')) active.blur()
  if (!view.hasFocus()) view.focus()
}

/**
 * 直接把「正文范围」写进浏览器原生选区。
 *
 * 块内 CodeMirror 一旦拿到焦点，外层 `.ProseMirror.focus()` 会被浏览器忽略
 * （焦点仍落在 `.cm-content` 这个内层 contenteditable 上），PM 的 `selectionToDOM`
 * 因此不执行。这时只能自己按文档位置构造 Range 铺进原生选区：
 * 选区存在，浏览器就会画出来，PM 的 DOMObserver 也会把它读回 state。
 */
function paintProseDomSelection(view: ProseView, from: number, to: number) {
  try {
    /**
     * 端点必须带「朝外」的 bias：块边界上的位置在 DOM 上有两个落点，
     * 默认那个会落到 contenteditable=false 的块**内部**。一旦原生选区的端点进了块内，
     * Chrome 会把被选中的文本片段「抬」成独立的一层画在块外面 ——
     * 屏幕上就是一行行错位的 "ar" / "i" 碎片。带 bias 才能落在块外。
     */
    const a = view.domAtPos(from, 1)
    const b = view.domAtPos(to, -1)
    const range = document.createRange()
    range.setStart(a.node, a.offset)
    range.setEnd(b.node, b.offset)
    const sel = document.getSelection()
    if (!sel) return
    sel.removeAllRanges()
    sel.addRange(range)
  } catch {
    /* 位置在块缝上时 domAtPos 会抛错，放弃这一次绘制 */
  }
}

/**
 * 把端点退到「块外最近的正文位置」。
 *
 * 块（code_block / 图片 / hr）是原子的：模型选区只负责画块与块之间的正文，
 * 块本身由 `.weft-range-sel` 染色，所以端点绝不能落在块里。
 *
 * 两个容易踩的坑：
 * 1. 只做一次 findFrom 会落进**相邻的另一个块**（两个代码块紧挨着时必然发生），
 *    然后一路逃到第二个块外面，把下面那段正文也点亮了 —— 用户看到的就是
 *    「鼠标还在块里，下面的段落已经选中」；
 * 2. 两个块紧邻、中间没有任何正文时，这一侧压根没有可画的正文，
 *    必须返回 null（只染色，不写模型），不能硬凑一个位置。
 */
function modelPosOutsideBlocks(doc: ProseNode, pos: number, dir: 1 | -1): number | null {
  let p = pos
  // 先出块：只退到块的近侧边界，一次只跨一个块
  for (let i = 0; i < 8; i += 1) {
    const start = enclosingCodeBlockStart(doc, p)
    if (start == null) break
    const node = doc.nodeAt(start)
    if (!node) return null
    p = dir < 0 ? start : start + node.nodeSize
  }
  if (enclosingCodeBlockStart(doc, p) != null) return null
  // 再找最近的正文位置：一旦落进别的块，说明这一侧没有正文，放弃
  for (let i = 0; i < 4; i += 1) {
    if (textPosInInline(doc, p)) return p
    const found = Selection.findFrom(doc.resolve(p), dir, true)
    if (!found) return null
    if (enclosingCodeBlockStart(doc, found.from) != null) return null
    if (textPosInInline(doc, found.from)) return found.from
    p = found.from
  }
  return null
}

/** 拖选起点（正文起手是按下那一刻的文档位置，块内起手是 CM 里的位置映射回来） */
let dragAnchorDoc: number | null = null
let cmAnchorDoc: number | null = null
let cmOriginBlock: HTMLElement | null = null

export function beginDragSelectionAnchor(view: ProseView, host: HTMLElement) {
  dragAnchorDoc = null
  cmAnchorDoc = null
  cmOriginBlock = null
  holdSelectionAfterDrag = false
  crossDragSelection = null
  const ptr = getEditorSelectPointer()
  dragAnchorDoc = ptr ? docPosAtPointer(view, host, ptr) : null
}

/** 块内起手时把 CM 里的字符位置映射回文档位置，作为整段选区的锚点 */
function ensureCmDragAnchor(view: ProseView, host: HTMLElement) {
  if (!isCmCrossBlockDrag() || cmAnchorDoc != null) return
  const cm = focusedCodeMirror(host)
  if (!cm) return
  const block = cm.dom.closest('.milkdown-code-block')
  if (!(block instanceof HTMLElement)) return
  const base = codeBlockPos(view, block)
  if (base == null) return
  const main = cm.state.selection.main
  cmAnchorDoc = base + Math.min(main.anchor, main.head)
  cmOriginBlock = block
}

/**
 * 代码块内起手 → 拖到正文：算出「块外侧 → 指针」的正文范围并铺原生选区。
 *
 * 模型只覆盖正文那半，块本身由 `.weft-range-sel` 整块染色。
 */
export function refreshCrossBlockSelectionHead(view: ProseView, host: HTMLElement) {
  if (!isCmCrossBlockDrag()) return
  const ptr = getEditorSelectPointer()
  if (!ptr) return crossTrace('head:no-ptr')
  ensureCmDragAnchor(view, host)
  const anchor = cmAnchorDoc
  if (anchor == null) return crossTrace('head:no-anchor')
  /**
   * 指针还在**起手那个块**里：块内是 CM 自己的字符级选区，别用模型盖它。
   * 但指针压到**别的**代码块上时要继续接管 —— 那半段正文（两块之间的文字）
   * 得靠 PM 的选区画出来，否则只有两块染色、中间的文字没有高亮。
   */
  const hit = document.elementFromPoint(ptr.x, ptr.y)
  const hitBlock = hit instanceof Element ? hit.closest('.milkdown-code-block') : null
  if (hitBlock && hitBlock === cmOriginBlock) {
    return crossTrace('head:in-origin', { y: Math.round(ptr.y) })
  }
  /**
   * 指针离开起手块之后：块内那层 CM 选区保持原样（CSS 在 `.weft-range-sel` 里已经把它藏掉），
   * 正文那半交给原生选区。
   *
   * 这里**不要**去 destroy CodeMirror 的 mouseSelection：一旦把它拆掉，Chrome 会接手
   * 变成原生文本拖拽（dragstart → drop），松手时把拖动的文字片段插进文档 —— 实测
   * 会把正文写成一行行 "ar" / "i" 的碎块，属于毁数据的 bug。
   */
  const head = docPosAtPointer(view, host, ptr)
  if (head == null) return crossTrace('head:no-head', { y: Math.round(ptr.y) })
  const doc = view.state.doc
  const a = modelPosOutsideBlocks(doc, anchor, head >= anchor ? 1 : -1)
  const h = modelPosOutsideBlocks(doc, head, anchor <= head ? -1 : 1)
  if (a == null || h == null) return crossTrace('head:unmapped', { anchor, head, a, h })
  if (a === h) return crossTrace('head:empty', { anchor, head, a, h })
  const before = document.activeElement?.className?.toString().slice(0, 30) ?? ''
  /**
   * 正文那半直接把原生选区铺上去，不写模型、不抢焦点。
   *
   * 为什么不再自己画：自绘层是 `position: fixed` 的视口贴片，画完那一刻是对的，
   * 之后只要滚动、缩放、上面的块折叠重排，文字挪了贴片不动 ——
   * 屏幕上就是一片高亮飘在文字上方。原生选区长在文档里，这些全部免费跟随。
   *
   * 端点已经过 `modelPosOutsideBlocks` 退到块外的正文位置，不会再出现
   * 「端点落在 contenteditable=false 上、Chrome 把文本碎片抬到块外」那个老问题。
   * PM 的 DOMObserver 在这期间是冻结的，也不会回读改写这条选区。
   */
  paintProseDomSelection(view, a, h)
  crossTrace('head:paint', { a, h, before })
}

/**
 * 松手：只把「跨了哪些块」记成一份文档位置快照，**不写模型**。
 * 写模型会把原生选区夹掉（端点落在 contenteditable=false 上），段落那半就没了。
 */
export function finalizeProseCrossBlockSelection(view: ProseView, host: HTMLElement) {
  const wasProse = consumeProseCrossBlockDragEnded()
  const wasCm = consumeCmCrossBlockDragEnded()
  const ptr = getEditorSelectPointer()
  crossTrace('final', { wasProse, wasCm, ptr: ptr ? [Math.round(ptr.x), Math.round(ptr.y)] : null })
  if (!wasProse && !wasCm) return

  const anchor = wasCm ? cmAnchorDoc : dragAnchorDoc
  const originBlock = wasCm ? cmOriginBlock : null
  const head = ptr ? docPosAtPointer(view, host, ptr) : null
  dragAnchorDoc = null
  cmAnchorDoc = null
  cmOriginBlock = null

  // 块内 → 块内：块内本来就是 CM 的字符级选区，不要卷进整块语义
  if (originBlock && ptr && pointerInBlock(originBlock)) {
    crossDragSelection = null
    syncCodeBlocksInSelection(view, host)
    return
  }

  if (anchor == null || head == null || anchor === head) {
    crossDragSelection = null
    syncCodeBlocksInSelection(view, host)
    return
  }

  const doc = view.state.doc
  const lo = Math.min(anchor, head)
  const hi = Math.max(anchor, head)
  const span = expandRange(doc, lo, hi)

  let deleteFrom = lo
  let deleteTo = hi
  let crossed = false
  atomicBlockEls(host).forEach((el) => {
    const range = blockDocRange(view, el)
    if (!range) return
    if (!rangesIntersect(span.from, span.to, range.from, range.to)) return
    crossed = true
    deleteFrom = Math.min(deleteFrom, range.from)
    deleteTo = Math.max(deleteTo, range.to)
  })

  /**
   * 跨过表格 / 列表这类「PM 自己会把选区折回」的结构时也要保持冻结：
   * prosemirror-tables 的 normalizeSelection 会把跨单元格的 TextSelection 折成首格内容，
   * 一解冻选区就当场缩水。这里只冻结、不接管复制 —— 表格文本让浏览器原生复制，
   * 比我们 `textBetween` 拼出来的更标准。
   */
  const crossedStructure = crossed || crossesStructuralBlock(view, host, span)
  holdSelectionAfterDrag = crossedStructure

  crossDragSelection = crossed
    ? { doc, from: span.from, to: span.to, deleteFrom, deleteTo }
    : null

  /**
   * 松手后补一次「只覆盖正文」的模型选区，等浏览器自己的默认动作跑完再写。
   *
   * 两个原因：
   * 1. 指针停在代码块里时，浏览器 mouseup 的默认动作会把焦点塞回块内的 CodeMirror，
   *    原生选区当场被清空（实测松手后 getSelection() 长度 0）——正文那半就没了；
   * 2. 块内起手的拖选，正常路径在拖动中已经写过，rAF 被节流漏帧时这里补上。
   *
   * 端点一律退到块外的正文位置（modelPosOutsideBlocks），所以这次写入不会触发
   * 「端点落在 contenteditable=false 上、整段选区被夹掉」那个老问题。
   */
  const a = modelPosOutsideBlocks(doc, anchor, head >= anchor ? 1 : -1)
  const h = modelPosOutsideBlocks(doc, head, anchor <= head ? -1 : 1)
  if (import.meta.env.DEV) {
    ;(globalThis as unknown as { __fin?: unknown }).__fin = {
      anchor,
      head,
      a,
      h,
      crossed,
      same: a === h,
      hasFocus: view.hasFocus(),
    }
  }
  /**
   * 块内起手的拖选：正文那半是原生选区，松手后原样留着就行（不碰模型）。
   * 正文起手的拖选：松手时浏览器默认动作可能把原生选区清掉，补写一次。
   */
  if (wasCm && a != null && h != null && a !== h) {
    paintProseDomSelection(view, a, h)
  }
  if (!wasCm && a != null && h != null && a !== h) {
    window.setTimeout(() => {
      if (view.state.doc !== doc) return
      if (!crossDragSelection || crossDragSelection.doc !== doc) return
      /**
       * 必须无条件抢回焦点：焦点被浏览器塞进块内 CM 之后，PM 的 state 可能还留着
       * 这段正文范围，但 DOM 选区已经被清了 —— 只比对 state 会误判成「已经是这个选区」，
       * 于是什么都不做，正文那半就一直不亮。
       * 顺序同拖动中：先写选区再抢焦点，否则 focus() 铺的还是块上的 NodeSelection。
       */
      dispatchTextSelection(view, a, h)
      takeProseFocus(view)
      // 焦点抢不回来（块内 CM 仍握着）时，至少把原生选区铺上去，正文那半才有高亮
      if (!view.hasFocus()) paintProseDomSelection(view, a, h)
      if (import.meta.env.DEV) {
        ;(globalThis as unknown as { __post?: unknown }).__post = {
          hasFocus: view.hasFocus(),
          sel: view.state.selection.from + '-' + view.state.selection.to,
          domLen: document.getSelection()?.toString().length ?? -1,
          active: document.activeElement?.className,
        }
      }
    }, 0)
  }

  syncCodeBlocksInSelection(view, host)
  collapseTintedCmSelections(host)
}

let syncingBlocks = false

export function syncCodeBlocksInSelection(view: ProseView, host: HTMLElement) {
  if (syncingBlocks) return
  syncingBlocks = true
  try {
    syncBlocksNow(view, host)
  } finally {
    syncingBlocks = false
  }
}

/**
 * 拖选过程中的实时范围：按下那一刻的文档位置 → 当前指针位置。
 *
 * 以前用「竖直扫掠」估块有没有被擦过，指针落在两块之间的空隙里时会误判，
 * 而且落进另一个代码块时拿不到块内位置。改成文档位置后，指针在块内、
 * 块缝、块外都能算准，多个块也能一次全部纳入。
 */
function liveDragRange(view: ProseView, host: HTMLElement): { from: number; to: number } | null {
  const ptr = getEditorSelectPointer()
  if (!ptr || !isEditorPointerSelecting()) return null
  const anchor = cmAnchorDoc ?? dragAnchorDoc
  if (anchor == null) return null
  const head = docPosAtPointer(view, host, ptr)
  if (head == null || head === anchor) return null
  return { from: Math.min(anchor, head), to: Math.max(anchor, head) }
}

function syncBlocksNow(view: ProseView, host: HTMLElement) {
  const held = liveCrossSelection(view)
  const live = liveDragRange(view, host)
  const active = document.activeElement
  const { from, to, empty } = view.state.selection
  const engaged = new Set<HTMLElement>()

  atomicBlockEls(host).forEach((el) => {
    const range = blockDocRange(view, el)
    if (!range) return
    // 块内容区间：两个端点都在里面 = 块内字符级选区，整块语义不介入
    const innerFrom = range.from + 1
    const innerTo = range.to - 1

    let on = false
    if (live) {
      const insideOnly = live.from >= innerFrom && live.to <= innerTo
      if (!insideOnly) on = rangesIntersect(live.from, live.to, range.from, range.to)
    }
    if (!on && held) on = rangesIntersect(held.from, held.to, range.from, range.to)
    if (!on && !live && !held && !empty) {
      // 键盘扩选 / 松手后的普通选区：只认模型范围，且块内有焦点时不算（那是在块里编辑）
      if (!(active && el.contains(active))) on = rangesIntersect(from, to, range.from, range.to)
    }
    if (!on) return

    engaged.add(el)
    el.classList.add('weft-range-sel')
    /**
     * 这里**不能**再清块内 CM 选区。
     * `cm.dispatch` 会让 CM 重新绘制并把「折叠在块内」的选区写进 DOM，
     * 于是每一帧都是「我们染色 → CM 写折叠选区 → 原生选区被顶掉」，
     * 表现就是疯狂抖动 + 拖出来以后外面什么都没有。
     * 块内那层高亮由 CSS 在 `.weft-range-sel` 里直接隐藏（纯视觉，不碰 CM）。
     */
  })

  atomicBlockEls(host).forEach((el) => {
    if (engaged.has(el)) return
    el.classList.remove('weft-range-sel')
  })
}


/**
 * 松手后把被整块染色的代码块里那层 CodeMirror 选区收掉。
 *
 * 拖动过程中不能碰（每帧 dispatch 会让 CM 把折叠选区写进 DOM，跟原生选区互相顶，
 * 就是「疯狂抖动」的来源）；但松手后必须收：CM 里留着一条选区时，正文的镜像同步
 * 会把块内内容当成「待写回」的改动，实测会把别的块的文字换进来，属于毁数据的问题。
 */
function collapseTintedCmSelections(host: HTMLElement) {
  host.querySelectorAll('.milkdown-code-block.weft-range-sel').forEach((el) => {
    if (!(el instanceof HTMLElement)) return
    const cm = cmView(el)
    if (!cm) return
    const { from, to } = cm.state.selection.main
    if (from === to) return
    dispatchMirroredCmSelection(cm, from, from)
  })
}

export function clearInactiveCodeBlockSelections(host: HTMLElement, keep?: CMView | null) {
  host.querySelectorAll('.milkdown-code-block .cm-editor').forEach((el) => {
    const cm = cmView(el)
    if (!cm || cm === keep) return
    const main = cm.state.selection.main
    if (main.from === main.to) return
    dispatchMirroredCmSelection(cm, main.from, main.from)
  })
}

/**
 * 点正文外的空白：把光标放到「用户直觉上该在的地方」。
 *
 * 现在的行为是**什么都不发生**（点击落在 .ProseMirror 外面，PM 根本收不到），
 * 用户点了页面底部空白、左右留白，光标留在原处，看起来像编辑器坏了。
 *
 * 标准行为（Word / 飞书 / Notion 一致）：
 * - 最后一块下方的空白 → 文档末尾；
 * - 第一块上方的空白 → 文档开头；
 * - 左右留白（纵向落在某块范围内）→ 那一块的行首 / 行尾。
 */
export function placeCaretFromBlankClick(
  view: ProseView,
  host: HTMLElement,
  x: number,
  y: number
): boolean {
  const root = host.querySelector('.ProseMirror') as HTMLElement | null
  if (!root) return false
  const blocks = [...root.children].filter((el): el is HTMLElement => el instanceof HTMLElement)
  if (!blocks.length) return false

  let target: HTMLElement | null = null
  let best = Number.POSITIVE_INFINITY
  blocks.forEach((el) => {
    const r = el.getBoundingClientRect()
    const dist = y < r.top ? r.top - y : y > r.bottom ? y - r.bottom : 0
    if (dist < best) {
      best = dist
      target = el
    }
  })
  if (!target) return false

  const doc = view.state.doc
  const rect = (target as HTMLElement).getBoundingClientRect()
  let pos: number | null = null

  if (y > rect.bottom + 4) {
    // 最后一块下方（或某块下方）：落到那块之后最近的正文位置
    const el = target as HTMLElement
    const after = view.posAtDOM(el, el.childNodes.length)
    pos = modelPosOutsideBlocks(doc, after, 1) ?? modelPosOutsideBlocks(doc, after, -1)
    if (pos == null) pos = Selection.atEnd(doc).from
  } else if (y < rect.top - 4) {
    const before = view.posAtDOM(target, 0)
    pos = modelPosOutsideBlocks(doc, before, -1) ?? modelPosOutsideBlocks(doc, before, 1)
    if (pos == null) pos = Selection.atStart(doc).from
  } else {
    // 左右留白：把坐标夹进这一块的竖直范围内再取位置
    const cy = Math.min(Math.max(y, rect.top + 2), rect.bottom - 2)
    const cx = x < rect.left ? rect.left + 1 : x > rect.right ? rect.right - 1 : x
    const coords = view.posAtCoords({ left: cx, top: cy })
    if (coords) pos = coords.pos
  }

  if (pos == null) return false
  return setCaret(view, pos)
}

/** 顶层文本块。表格、代码块、图片、分割线是原子块，走各自的分支，不在这里处理 */
const TEXT_BLOCK_TAGS = new Set(['P', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'BLOCKQUOTE'])

/**
 * 把一个块里的可见文字按行合并成行矩形。
 * 行内 code / 链接 / 强调会各自返回切片，不合并的话一行会被当成好几行。
 */
function mergedLineRects(block: HTMLElement): { top: number; bottom: number }[] {
  const range = document.createRange()
  range.selectNodeContents(block)
  let raw: DOMRect[]
  try {
    raw = [...range.getClientRects()].filter((rect) => rect.height > 0.5 && rect.width > 0.5)
  } catch {
    return []
  }
  if (!raw.length) return []

  raw.sort((a, b) => a.top - b.top || a.left - b.left)
  const lines: { top: number; bottom: number }[] = []
  for (const rect of raw) {
    const last = lines[lines.length - 1]
    /**
     * 同一行的切片在纵向上必然重叠。留 2px 容差（行内 code 的背景会让切片高一两像素）。
     * 跨行元素的矩形（比如长链接）会把两行并成一行，这种情况极少，按一行处理也不会点错位置。
     */
    if (last && rect.top < last.bottom - 2) {
      last.bottom = Math.max(last.bottom, rect.bottom)
      continue
    }
    lines.push({ top: rect.top, bottom: rect.bottom })
  }
  return lines
}

/**
 * 点落在「行距」或「块间距」里：Chrome 会把 y 归到最近那一行，但 x 在那一步已经失真，
 * 于是光标跑到行末（块外还会被 posFromCaret 直接吸到块边界，同样丢掉 x）。
 *
 * 标准语义是「垂直吸附最近行 + 水平就近」（Word 即点即输 / Google Docs / CodeMirror 6）。
 * 这里不重写坐标换算，只修正输入坐标：
 * 1. 原生结果本来就在某一行里 → 原样交给 PM，零干预。行内点击、拖选、双击选词都不受影响；
 * 2. y 在行外 → 取最近一行，把 y 夹到该行中线、x 原样再问一次 posAtCoords。
 *    夹进行内之后 PM 走的是精确路径，全角、双向文本、Firefox 折行这些补丁仍然是它自己的。
 */
export function placeCaretOnNearestLine(
  view: ProseView,
  root: HTMLElement,
  x: number,
  y: number
): boolean {
  const probe = view.posAtCoords({ left: x, top: y })
  if (!probe) return false

  try {
    const onLine = view.coordsAtPos(probe.pos)
    if (onLine && y >= onLine.top - 1 && y <= onLine.bottom + 1) return false
  } catch {
    return false
  }

  /**
   * 点落在原子块（代码块 / 表格 / 图片 / 分隔线）身上时一律放行。
   * 这些块里没有「文本行」的概念，y 必然不在任何行内，会被下面的逻辑误判成
   * 「块间空隙」，然后把光标抢到上方最近的段落——代码块因此点不进去。
   */
  for (const el of root.children) {
    if (!(el instanceof HTMLElement) || TEXT_BLOCK_TAGS.has(el.tagName)) continue
    const rect = el.getBoundingClientRect()
    if (rect.height > 0 && y >= rect.top - 1 && y <= rect.bottom + 1) return false
  }

  const blocks = [...root.children].filter(
    (el): el is HTMLElement => el instanceof HTMLElement && TEXT_BLOCK_TAGS.has(el.tagName)
  )
  if (!blocks.length) return false

  /** 首块上方、末块下方各有自己的语义（文档开头 / 末尾），不在这儿抢 */
  const firstRect = blocks[0].getBoundingClientRect()
  const lastRect = blocks[blocks.length - 1].getBoundingClientRect()
  if (y < firstRect.top - 1 || y > lastRect.bottom + 1) return false

  let target = blocks[0]
  let blockDist = Number.POSITIVE_INFINITY
  for (const el of blocks) {
    const rect = el.getBoundingClientRect()
    const dist = y < rect.top ? rect.top - y : y > rect.bottom ? y - rect.bottom : 0
    if (dist < blockDist) {
      blockDist = dist
      target = el
    }
    if (dist === 0) break
  }

  const lines = mergedLineRects(target)
  if (!lines.length) return false
  if (lines.some((line) => y >= line.top - 1 && y <= line.bottom + 1)) return false

  let line = lines[0]
  let lineDist = Number.POSITIVE_INFINITY
  for (const item of lines) {
    const dist = y < item.top ? item.top - y : y > item.bottom ? y - item.bottom : 0
    if (dist < lineDist) {
      lineDist = dist
      line = item
    }
  }

  const coords = view.posAtCoords({ left: x, top: (line.top + line.bottom) / 2 })
  if (!coords) return false
  return setCaret(view, coords.pos)
}

function setCaret(view: ProseView, pos: number): boolean {
  try {
    const sel = TextSelection.create(view.state.doc, pos)
    view.dispatch(view.state.tr.setSelection(sel).scrollIntoView().setMeta('addToHistory', false))
    view.focus()
    return true
  } catch {
    return false
  }
}

/** 表格单元格内、朝 dir 方向最近的文本位置 */
function textPosInCell(view: ProseView, cell: Element | null, dir: 1 | -1): number | null {
  if (!cell) return null
  try {
    const raw = view.posAtDOM(cell, dir === 1 ? 0 : cell.childNodes.length)
    const found = Selection.findFrom(view.state.doc.resolve(raw), dir, true)
    return found ? found.from : null
  } catch {
    return null
  }
}

/**
 * 点在表格块的留白上（`.milkdown-table-block` 有 padding，命中的是 wrapper 而不是单元格）。
 *
 * PM 的 posAtCoords 在这条带子里给不出位置，默认行为会把光标丢回**表格外的上一块**
 * （点表格上边缘 → 光标跑到上面的段落末尾）。这里接管：
 * - 表格上方留白 → 第一个单元格的行首
 * - 表格下方留白 → 最后一个单元格的行尾
 * - 左右留白 → 夹进该行后取最近位置
 */
export function placeCaretInTableBlank(
  view: ProseView,
  block: HTMLElement,
  x: number,
  y: number
): boolean {
  /**
   * 不能用 block.querySelector('table') 取范围：表格块里不止一个 table，
   * 先命中的那个 rect 是 0×0（宽高全 0），拿它算上下会把每次点击都判成「表格下方」。
   * 直接量可见单元格的包围盒。
   */
  const cells = [...block.querySelectorAll<HTMLElement>('th, td')].filter(
    (cell) => cell.getBoundingClientRect().height > 0
  )
  if (!cells.length) return false

  let top = Number.POSITIVE_INFINITY
  let bottom = Number.NEGATIVE_INFINITY
  for (const cell of cells) {
    const rect = cell.getBoundingClientRect()
    if (rect.top < top) top = rect.top
    if (rect.bottom > bottom) bottom = rect.bottom
  }

  let pos: number | null = null
  if (y < top) {
    pos = textPosInCell(view, cells[0], 1)
  } else if (y > bottom) {
    pos = textPosInCell(view, cells[cells.length - 1], -1)
  } else {
    const outer = block.getBoundingClientRect()
    const cy = Math.min(Math.max(y, top + 1), bottom - 1)
    const cx = Math.min(Math.max(x, outer.left + 1), outer.right - 1)
    pos = view.posAtCoords({ left: cx, top: cy })?.pos ?? null
  }

  if (pos == null) return false
  return setCaret(view, pos)
}

/**
 * 点在代码块四周的留白上（38px 工具行、块内 padding、行尾右边的空带）。
 *
 * 这些坐标不在 `.cm-content` 里。实测 CM 的 `posAtCoords` 对内容区之外**不返回 null**，
 * 而是静默给出首 / 末：y 在内容区上方 → 0（点块顶那条空白光标就跳到第 1 行行首，
 * 语言名平时 opacity:0，整条看着就是空的，所以像「点了空白跑到最前面」），
 * 下方 → 文档末尾。x 也一并丢掉。
 *
 * 所以这里不采信区外的结果：y 夹进内容区（= 吸附最近一行）再问一次，x 原样传下去，
 * 让 CM 自己算行内第几列 —— 与正文段落那套「垂直吸附 + 水平就近」一致。
 * 内容区高度为 0（CM 被隐藏 / 预览态）时不动选区，免得往看不见的编辑器里塞位置。
 */
export function placeCaretInCodeBlock(cm: CMView, x: number, y: number): boolean {
  const rect = cm.contentDOM.getBoundingClientRect()
  if (rect.height <= 0) return false
  const inside = y >= rect.top - 1 && y <= rect.bottom + 1
  const cy = Math.min(Math.max(y, rect.top + 1), rect.bottom - 1)
  const pos = cm.posAtCoords({ x, y: inside ? y : cy })
  if (pos == null) return false
  cm.dispatch({ selection: { anchor: pos } })
  cm.focus()
  return true
}

