import { EditorView as CMView } from '@codemirror/view'
import {
  getEditorSelectPointer,
  consumeCmCrossBlockDragEnded,
  consumeProseCrossBlockDragEnded,
  isCmCrossBlockDrag,
  isEditorPointerSelecting,
  isProseCrossBlockDrag,
} from './selection-guard'
import { DOMSerializer, type MarkType, type Node as ProseNode } from '@milkdown/kit/prose/model'
import { AllSelection, Selection, TextSelection } from '@milkdown/kit/prose/state'
import { CellSelection } from '@milkdown/kit/prose/tables'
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
  if (frozenView !== view) unfreezeProseSelectionSync()
  const o = domObserverOf(view)
  if (!o) return
  try {
    /**
     * 即使已经冻结也要再 stop 一次：ProseMirror 的 DOMObserver 在指针按下时
     * 可能已经排了一个 20ms 的 flushSoon 定时器，定时器到点后不受 stop 影响仍会 flush，
     * 触发事务 → updateState 里会 `start()` 把观察器重新接上（表格拖选时会把整个单元格
     * 选区写回 DOM，之后的原生选区全被它覆盖）。每次 pointermove 都重新 stop，
     * 才能把这段窗口重新关上。
     */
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
  // 跨块 / 整格选区是模型表达不了的（快照仍在），不能拿 DOM 选区去覆盖模型
  if (liveCrossSelection(view) || liveCellSelection(view)) return
  // 模型里是 CellSelection / NodeSelection / AllSelection 这类非文本选区时也不动：
  // 原生 DOM 选区表达不了它们（Ctrl+A 整表后 DOM 还停在单元格文字上），
  // 用 DOM 去覆盖会把整表选区打回单元格文本，再按一次 Ctrl+A 的层级也跟着错。
  if (!(view.state.selection instanceof TextSelection)) return
  try {
    const dom = (
      view as unknown as {
        domSelectionRange?: () => {
          anchorNode: Node | null
          anchorOffset: number
          focusNode: Node | null
          focusOffset: number
        } | null
      }
    ).domSelectionRange?.()
    if (!dom || !dom.anchorNode || !dom.focusNode) return
    if (!view.dom.contains(dom.anchorNode) || !view.dom.contains(dom.focusNode)) return
    const anchor = view.posAtDOM(dom.anchorNode, dom.anchorOffset)
    const head = view.posAtDOM(dom.focusNode, dom.focusOffset)
    /**
     * 从 DOM 选区换算成模型选区，再交给 `TextSelection.between`：
     * 直接用 `Selection.parse` 或把 `view.domSelection()` 当成模型选区都不行 ——
     * 前者需要内部序列化格式，后者返回的是原生 Selection（没有 eq / from / to），
     * 一调用就抛错，被下面的 catch 吞掉，模型选区就一直停在按下时的折叠位置，
     * 悬浮工具栏的 shouldShow 拿到的是空选区，拖选行内代码 / 普通文字都不弹。
     */
    const sel = TextSelection.between(view.state.doc.resolve(anchor), view.state.doc.resolve(head))
    if (sel.eq(view.state.selection)) return
    view.dispatch(view.state.tr.setSelection(sel).setMeta('addToHistory', false))
  } catch {
    /* 选区落在块缝 / 不可编辑块上读不回来，保持原样 */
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

/**
 * 块 / 单元格的文档范围缓存：同一份 doc 期间 DOM 与模型位置一一对应，不必每帧
 * 对每个块和单元格重新 `posAtDOM`（拖选时每帧全量扫描是滚动卡顿的主要来源之一）。
 * doc 是不可变对象，换文档即换缓存。
 */
let rangeCacheDoc: ProseNode | null = null
let blockRangeCache = new WeakMap<Element, { from: number; to: number } | null>()
let cellRangeCache = new WeakMap<Element, { from: number; to: number } | null>()
let codePosCache = new WeakMap<Element, number | null>()

function ensureRangeCache(doc: ProseNode) {
  if (rangeCacheDoc === doc) return
  rangeCacheDoc = doc
  blockRangeCache = new WeakMap()
  cellRangeCache = new WeakMap()
  codePosCache = new WeakMap()
}

function blockDocRange(view: ProseView, el: HTMLElement): { from: number; to: number } | null {
  ensureRangeCache(view.state.doc)
  const cached = blockRangeCache.get(el)
  if (cached !== undefined) return cached
  let out: { from: number; to: number } | null = null
  try {
    const raw = view.posAtDOM(el, 0)
    const doc = view.state.doc
    const $pos = doc.resolve(raw)
    if ($pos.depth >= 1) {
      // posAtDOM 对非叶节点返回的是内容起点（from + 1），必须上溯到文档的一级子节点
      // 才能拿到真正的块范围；直接 nodeAt(raw) 拿到的是文本片段，范围会整体偏移一格，
      // 导致「选区还在块内」被误判成跨块，拖选刚到块顶部就提前整块染色。
      out = { from: $pos.before(1), to: $pos.after(1) }
    } else {
      const node = doc.nodeAt(raw)
      if (node) out = { from: raw, to: raw + node.nodeSize }
    }
  } catch {
    out = null
  }
  blockRangeCache.set(el, out)
  return out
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
  ensureRangeCache(view.state.doc)
  const cached = codePosCache.get(block)
  if (cached !== undefined) return cached
  let out: number | null = null
  try {
    const raw = view.posAtDOM(block, 0)
    const $pos = view.state.doc.resolve(raw)
    for (let depth = $pos.depth; depth > 0; depth -= 1) {
      if ($pos.node(depth).type.name !== 'code_block') continue
      out = $pos.before(depth) + 1
      break
    }
    if (out == null) {
      const node = view.state.doc.nodeAt(raw)
      if (node?.type.name === 'code_block') out = raw + 1
    }
  } catch {
    out = null
  }
  codePosCache.set(block, out)
  return out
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
/** 正在对冻结选区执行行内格式事务：期间 doc 会变但位置不变，先别把快照作废 */
let heldMarkTransaction = false

/** 整格选中：拖选跨出起手单元格后，被选中的单元格范围（doc 引用一变即过期） */
type CellDragSelection = {
  doc: ProseNode
  ranges: { from: number; to: number }[]
  /** 原始拖选范围（含表外正文），复制时用 */
  from: number
  to: number
}

let cellDragSelection: CellDragSelection | null = null

function liveCellSelection(view: ProseView): CellDragSelection | null {
  const held = cellDragSelection
  if (!held) return null
  if (held.doc !== view.state.doc) {
    if (heldMarkTransaction) return held
    cellDragSelection = null
    clearCellTintStyle()
    return null
  }
  return held
}

export function hasCellDragSelection(view: ProseView): boolean {
  const held = liveCellSelection(view)
  return !!held && held.ranges.length > 0
}

/**
 * 模型里的整格选区（Ctrl+A 选中整表、拖选整行整列等产生的 CellSelection）。
 * 统一换算成和拖选快照同一种「单元格节点范围」结构，染色、复制、删除共用一套逻辑。
 */
function modelCellSelection(view: ProseView): CellDragSelection | null {
  const sel = view.state.selection
  if (!(sel instanceof CellSelection)) return null
  const ranges: { from: number; to: number }[] = []
  sel.forEachCell((node, pos) => {
    ranges.push({ from: pos, to: pos + node.nodeSize })
  })
  if (!ranges.length) return null
  return { doc: view.state.doc, ranges, from: ranges[0].from, to: ranges[ranges.length - 1].to }
}

/** 是否握着松手后保留的跨块 / 整格选区 */
export function hasHeldDragSelection(view: ProseView): boolean {
  return liveCrossSelection(view) !== null || liveCellSelection(view) !== null
}

/** 文档位置是否落在保留的跨块 / 整格选区内（右键菜单判断点没点在选区里） */
export function isPosInHeldSelection(view: ProseView, pos: number): boolean {
  const blocks = liveCrossSelection(view)
  if (blocks && pos >= blocks.from && pos <= blocks.to) return true
  const cells = liveCellSelection(view)
  if (cells && cells.ranges.some((r) => pos > r.from && pos < r.to)) return true
  return false
}

function cellSelectionText(doc: ProseNode, held: CellDragSelection): string {
  const cells = [...held.ranges].sort((a, b) => a.from - b.from)
  if (!cells.length) return ''
  const parts: string[] = []
  if (held.from < cells[0].from) {
    const pre = doc.textBetween(held.from, cells[0].from, '\n', leafText).trim()
    if (pre) parts.push(pre)
  }
  const rows: string[][] = []
  cells.forEach((range, index) => {
    const text = doc.textBetween(range.from + 1, range.to - 1, '\n', leafText).trim()
    if (index === 0 || range.from !== cells[index - 1].to) rows.push([text])
    else rows[rows.length - 1].push(text)
  })
  parts.push(rows.map((row) => row.join('\t')).join('\n'))
  const last = cells[cells.length - 1]
  if (held.to > last.to) {
    const post = doc.textBetween(last.to, held.to, '\n', leafText).trim()
    if (post) parts.push(post)
  }
  return parts.filter(Boolean).join('\n\n')
}

/** 保留选区对应的复制文本：不依赖 DOM 选区（右键 / 焦点切换可能把它缩成单个节点） */
export function heldSelectionText(view: ProseView): string | null {
  const blocks = liveCrossSelection(view)
  if (blocks) return copyTextForRange(view.state.doc, blocks.from, blocks.to, view) || null
  const cells = liveCellSelection(view)
  if (cells && cells.ranges.length) return cellSelectionText(view.state.doc, cells) || null
  return null
}

function serializeSliceHtml(doc: ProseNode, from: number, to: number): string {
  if (to <= from) return ''
  try {
    const serializer = DOMSerializer.fromSchema(doc.type.schema)
    const fragment = doc.slice(from, to).content
    const wrap = document.createElement('div')
    wrap.appendChild(serializer.serializeFragment(fragment))
    return wrap.innerHTML
  } catch {
    return ''
  }
}

/** 整格选区的富文本 HTML：表外正文原样序列化，选中单元格按行拼成 <table> */
function cellSelectionHtml(doc: ProseNode, held: CellDragSelection): string {
  const cells = [...held.ranges].sort((a, b) => a.from - b.from)
  if (!cells.length) return ''
  const serializer = DOMSerializer.fromSchema(doc.type.schema)
  const tableRangeOf = (cellFrom: number): { from: number; to: number } | null => {
    try {
      const $pos = doc.resolve(cellFrom)
      for (let depth = $pos.depth; depth > 0; depth -= 1) {
        if ($pos.node(depth).type.name === 'table') {
          return { from: $pos.before(depth), to: $pos.after(depth) }
        }
      }
    } catch {
      /* ignore */
    }
    return null
  }
  const groups: { table: { from: number; to: number }; cells: { from: number; to: number }[] }[] = []
  for (const range of cells) {
    const table = tableRangeOf(range.from)
    if (!table) continue
    const last = groups[groups.length - 1]
    if (last && last.table.from === table.from) last.cells.push(range)
    else groups.push({ table, cells: [range] })
  }
  if (!groups.length) return ''
  const parts: string[] = []
  let cursor = held.from
  for (const group of groups) {
    if (cursor < group.table.from) {
      const html = serializeSliceHtml(doc, cursor, group.table.from)
      if (html) parts.push(html)
    }
    type Row = { isHeader: boolean; cells: { tag: 'th' | 'td'; html: string }[] }
    const rows: Row[] = []
    group.cells.forEach((range, index) => {
      const node = doc.nodeAt(range.from)
      const tag: 'th' | 'td' = node?.type.name === 'table_header' ? 'th' : 'td'
      let inner = ''
      if (node) {
        try {
          const div = document.createElement('div')
          div.appendChild(serializer.serializeFragment(node.content))
          inner = div.innerHTML
        } catch {
          inner = ''
        }
      }
      const cell = { tag, html: `<${tag}>${inner || '<p></p>'}</${tag}>` }
      if (index === 0 || range.from !== group.cells[index - 1].to) rows.push({ isHeader: tag === 'th', cells: [cell] })
      else rows[rows.length - 1].cells.push(cell)
    })
    if (!rows.length) {
      cursor = group.table.to
      continue
    }
    const emptyCell = (tag: 'th' | 'td') => `<${tag}><p></p></${tag}>`
    // Milkdown 的 GFM 表格 schema 要求「表头行 + 至少一行表体」：补齐结构，粘贴才能还原成表格
    let headerRow: Row | null = null
    let bodyRows: Row[] = []
    if (rows[0].isHeader) {
      headerRow = rows[0]
      bodyRows = rows.slice(1)
    } else {
      bodyRows = rows
    }
    const cols = Math.max(1, ...rows.map((r) => r.cells.length))
    const normalize = (row: Row, tag: 'th' | 'td'): string => {
      const cells = row.cells.map((c) => c.html)
      while (cells.length < cols) cells.push(emptyCell(tag))
      return `<tr>${cells.join('')}</tr>`
    }
    const headHtml = headerRow
      ? normalize(headerRow, 'th')
      : `<tr>${Array.from({ length: cols }, () => emptyCell('th')).join('')}</tr>`
    if (!bodyRows.length) bodyRows = [{ isHeader: false, cells: [] }]
    const bodyHtml = bodyRows.map((row) => normalize(row, 'td')).join('')
    parts.push(`<table><tbody>${headHtml}${bodyHtml}</tbody></table>`)
    cursor = group.table.to
  }
  if (cursor < held.to) {
    const html = serializeSliceHtml(doc, cursor, held.to)
    if (html) parts.push(html)
  }
  return parts.join('')
}

/** 保留选区对应的富文本 HTML（粘贴回编辑器可还原表格结构） */
export function heldSelectionHtml(view: ProseView): string | null {
  const blocks = liveCrossSelection(view)
  if (blocks) return serializeSliceHtml(view.state.doc, blocks.from, blocks.to) || null
  const cells = liveCellSelection(view)
  if (cells && cells.ranges.length) return cellSelectionHtml(view.state.doc, cells) || null
  return null
}

/**
 * 把一段文档范围拆成「每个文本块内部的行内区间」。
 * AddMarkStep 只会往共享父节点允许的 mark 上打标；跨段落/表格的大范围共享父节点是 doc，
 * 会整段静默失效，所以必须按文本块拆开。
 */
function inlineRangesForDocRange(
  view: ProseView,
  from: number,
  to: number
): { from: number; to: number }[] {
  const lo = Math.min(from, to)
  const hi = Math.max(from, to)
  const ranges: { from: number; to: number }[] = []
  view.state.doc.nodesBetween(lo, hi, (node, pos) => {
    if (!node.isTextblock) return
    const a = Math.max(lo, pos + 1)
    const b = Math.min(hi, pos + node.nodeSize - 1)
    if (b > a) ranges.push({ from: a, to: b })
  })
  return ranges
}

/** 选区里可施加行内格式（加粗/斜体等）的文档区间：表外正文 + 每个选中单元格的内容 */
function heldInlineRanges(view: ProseView): { from: number; to: number }[] {
  const blocks = liveCrossSelection(view)
  if (blocks) return inlineRangesForDocRange(view, blocks.from, blocks.to)
  const cells = liveCellSelection(view)
  if (!cells || !cells.ranges.length) return []
  const doc = view.state.doc
  const sorted = [...cells.ranges].sort((a, b) => a.from - b.from)
  const tableRangeOf = (cellFrom: number): { from: number; to: number } | null => {
    try {
      const $pos = doc.resolve(cellFrom)
      for (let depth = $pos.depth; depth > 0; depth -= 1) {
        if ($pos.node(depth).type.name === 'table') {
          return { from: $pos.before(depth), to: $pos.after(depth) }
        }
      }
    } catch {
      /* ignore */
    }
    return null
  }
  const ranges: { from: number; to: number }[] = []
  const firstTable = tableRangeOf(sorted[0].from)
  const lastTable = tableRangeOf(sorted[sorted.length - 1].from)
  if (firstTable && cells.from < firstTable.from) {
    ranges.push(...inlineRangesForDocRange(view, cells.from, firstTable.from))
  }
  for (const range of sorted) {
    ranges.push(...inlineRangesForDocRange(view, range.from + 1, range.to - 1))
  }
  if (lastTable && cells.to > lastTable.to) {
    ranges.push(...inlineRangesForDocRange(view, lastTable.to, cells.to))
  }
  return ranges.filter((r) => r.to > r.from)
}

/** 当前浏览器原生选区对应的文档区间（冻结选区 / 未同步进模型时仍可读） */
export function domSelectionRanges(view: ProseView): { from: number; to: number }[] {
  const sel = document.getSelection()
  if (!sel || sel.isCollapsed) return []
  const ranges: { from: number; to: number }[] = []
  for (let i = 0; i < sel.rangeCount; i += 1) {
    const range = sel.getRangeAt(i)
    try {
      const a = view.posAtDOM(range.startContainer, range.startOffset)
      const b = view.posAtDOM(range.endContainer, range.endOffset)
      if (a !== b) ranges.push({ from: Math.min(a, b), to: Math.max(a, b) })
    } catch {
      /* 端点在非文本节点上时跳过 */
    }
  }
  return ranges
}

function rangeFullyHasMark(
  doc: ProseNode,
  from: number,
  to: number,
  type: MarkType
): boolean {
  let hasText = false
  let all = true
  doc.nodesBetween(from, to, (node) => {
    if (!node.isText) return
    hasText = true
    if (!type.isInSet(node.marks)) all = false
  })
  return hasText && all
}

function toggleInlineMarkRanges(
  view: ProseView,
  type: MarkType,
  attrs: Record<string, unknown> | undefined,
  ranges: { from: number; to: number }[]
): boolean {
  if (!ranges.length) return false
  const doc = view.state.doc
  const tr = view.state.tr
  const allHave = ranges.every((r) => rangeFullyHasMark(doc, r.from, r.to, type))
  for (const r of ranges) {
    if (allHave) tr.removeMark(r.from, r.to, type)
    else tr.addMark(r.from, r.to, type.create(attrs))
  }
  if (tr.docChanged) {
    heldMarkTransaction = true
    try {
      view.dispatch(tr)
    } finally {
      heldMarkTransaction = false
    }
    rebaseHeldSelectionDocs(view.state.doc)
  }
  return true
}

/** 模型选区为空但浏览器仍有原生选区时，直接按 DOM 选区范围施加行内格式 */
export function toggleDomSelectionMark(
  view: ProseView,
  type: MarkType,
  attrs?: Record<string, unknown>
): boolean {
  const modelCells = modelCellSelection(view)
  const ranges = modelCells
    ? modelCells.ranges.flatMap((r) => inlineRangesForDocRange(view, r.from + 1, r.to - 1))
    : domSelectionRanges(view).flatMap((r) => inlineRangesForDocRange(view, r.from, r.to))
  if (!ranges.length) return false
  const ok = toggleInlineMarkRanges(view, type, attrs, ranges)
  if (ok && !modelCells) {
    // PM 事务重绘后按原文档范围重铺原生选区，避免格式化后高亮消失
    paintProseDomSelection(view, ranges[0].from, ranges[ranges.length - 1].to)
  }
  return ok
}

function rebaseHeldSelectionDocs(doc: ProseNode) {
  if (cellDragSelection) cellDragSelection = { ...cellDragSelection, doc }
  if (crossDragSelection) crossDragSelection = { ...crossDragSelection, doc }
}

/** 当前可施加行内格式的区间（冻结选区 / 模型整格选区 / 原生选区 / 模型选区） */
export function activeInlineRanges(view: ProseView): { from: number; to: number }[] {
  const held = heldInlineRanges(view)
  if (held.length) return held
  const modelCells = modelCellSelection(view)
  if (modelCells) {
    const ranges = modelCells.ranges.flatMap((r) => inlineRangesForDocRange(view, r.from + 1, r.to - 1))
    if (ranges.length) return ranges
  }
  const dom = domSelectionRanges(view).flatMap((r) => inlineRangesForDocRange(view, r.from, r.to))
  if (dom.length) return dom
  const { from, to } = view.state.selection
  if (to > from) return inlineRangesForDocRange(view, from, to)
  return []
}

/** 给指定文档区间设置链接（替换原有链接），并恢复原生选区 */
export function applyLinkMarkToRanges(
  view: ProseView,
  href: string,
  ranges: { from: number; to: number }[]
): boolean {
  if (!ranges.length) return false
  const doc = view.state.doc
  const type = doc.type.schema.marks.link
  if (!type) return false
  const tr = view.state.tr
  for (const r of ranges) {
    tr.removeMark(r.from, r.to, type)
    tr.addMark(r.from, r.to, type.create({ href }))
  }
  if (tr.docChanged) {
    heldMarkTransaction = true
    try {
      view.dispatch(tr)
    } finally {
      heldMarkTransaction = false
    }
    rebaseHeldSelectionDocs(view.state.doc)
  }
  paintProseDomSelection(view, ranges[0].from, ranges[ranges.length - 1].to)
  return true
}

/** 当前冻结选区 / 原生选区上已经生效的行内格式（供右键菜单高亮按钮） */
export function activeHeldSelectionMarks(view: ProseView): string[] {
  const doc = view.state.doc
  const schema = doc.type.schema
  let ranges = heldInlineRanges(view)
  if (!ranges.length) {
    const modelCells = modelCellSelection(view)
    if (modelCells) ranges = modelCells.ranges.flatMap((r) => inlineRangesForDocRange(view, r.from + 1, r.to - 1))
  }
  if (!ranges.length) {
    ranges = domSelectionRanges(view).flatMap((r) => inlineRangesForDocRange(view, r.from, r.to))
  }
  if (!ranges.length) return []
  const on = (...names: string[]) => {
    const type = names.map((name) => schema.marks[name]).find(Boolean)
    if (!type) return false
    return ranges.some((r) => doc.rangeHasMark(r.from, r.to, type))
  }
  const out: string[] = []
  if (on('strong')) out.push('bold')
  if (on('emphasis', 'em', 'italic')) out.push('italic')
  if (on('strike_through', 'strike')) out.push('strike')
  if (on('inlineCode', 'code_inline', 'code')) out.push('code')
  if (on('link')) out.push('link')
  return out
}

/** 对冻结选区施加 / 取消行内格式（marks 不改变位置，快照区间继续有效） */
export function toggleHeldInlineMark(
  view: ProseView,
  type: MarkType,
  attrs?: Record<string, unknown>
): boolean {
  const domRanges = domSelectionRanges(view)
  const ok = toggleInlineMarkRanges(view, type, attrs, heldInlineRanges(view))
  if (ok && domRanges.length) {
    // 冻结期间模型选区是旧值，PM 重绘会冲掉原生选区；按原范围补铺回来
    paintProseDomSelection(view, domRanges[0].from, domRanges[domRanges.length - 1].to)
  }
  return ok
}

/**
 * 冻结选区里可以交给块级命令（引用/列表/标题等）处理的正文范围。
 * 表格单元格内 schema 只允许段落，不含任何正文时返回 null。
 */
function proseBlockRangeForRanges(
  view: ProseView,
  raw: { from: number; to: number }[]
): { from: number; to: number } | null {
  const doc = view.state.doc
  if (!raw.length) return null
  const hits: { from: number; to: number }[] = []
  doc.forEach((node, offset) => {
    if (node.type.name === 'table') return
    const from = offset
    const to = offset + node.nodeSize
    if (raw.some((r) => r.from < to && r.to > from)) hits.push({ from, to })
  })
  if (!hits.length) return null
  let from = hits[0].from
  let to = hits[0].to
  for (let i = 1; i < hits.length; i += 1) {
    let crossingTable = false
    doc.forEach((node, offset) => {
      if (offset >= to && offset < hits[i].from && node.type.name === 'table') crossingTable = true
    })
    if (crossingTable) break
    to = hits[i].to
  }
  const a = Math.min(doc.content.size, from + 1)
  const b = Math.max(a, to - 1)
  return b > a ? { from: a, to: b } : null
}

/** 冻结选区（跨块 / 整格）中可用于块级命令的正文范围 */
export function heldProseBlockRange(view: ProseView): { from: number; to: number } | null {
  const raw: { from: number; to: number }[] = []
  const blocks = liveCrossSelection(view)
  if (blocks) {
    raw.push({ from: blocks.from, to: blocks.to })
  } else {
    const cells = liveCellSelection(view)
    if (!cells || !cells.ranges.length) return null
    const doc = view.state.doc
    const sorted = [...cells.ranges].sort((a, b) => a.from - b.from)
    const tableRangeOf = (cellFrom: number): { from: number; to: number } | null => {
      try {
        const $pos = doc.resolve(cellFrom)
        for (let depth = $pos.depth; depth > 0; depth -= 1) {
          if ($pos.node(depth).type.name === 'table') {
            return { from: $pos.before(depth), to: $pos.after(depth) }
          }
        }
      } catch {
        /* ignore */
      }
      return null
    }
    const firstTable = tableRangeOf(sorted[0].from)
    const lastTable = tableRangeOf(sorted[sorted.length - 1].from)
    if (firstTable && cells.from < firstTable.from) raw.push({ from: cells.from, to: firstTable.from })
    if (lastTable && cells.to > lastTable.to) raw.push({ from: lastTable.to, to: cells.to })
  }
  return proseBlockRangeForRanges(view, raw)
}

/** 浏览器原生选区中可用于块级命令的正文范围（表格内没有可套用的正文块） */
export function domProseBlockRange(view: ProseView): { from: number; to: number } | null {
  return proseBlockRangeForRanges(view, domSelectionRanges(view))
}

/**
 * 整格染色不往单元格上挂类名：PM 重绘表格时会把 td/th 的 class/节点一起重写或替换。
 * 改成往 <head> 里写一条按 DOM 结构选择器（:nth-child 路径）命中的动态样式，
 * 单元格被重绘后选择器路径不变，样式自动继续生效。
 */
const CELL_TINT_STYLE_ID = 'weft-cell-tint-style'

function cellTintStyleEl(): HTMLStyleElement {
  let el = document.getElementById(CELL_TINT_STYLE_ID) as HTMLStyleElement | null
  if (!el) {
    el = document.createElement('style')
    el.id = CELL_TINT_STYLE_ID
    document.head.appendChild(el)
  }
  return el
}

function clearCellTintStyle() {
  const el = document.getElementById(CELL_TINT_STYLE_ID) as HTMLStyleElement | null
  if (el && el.textContent) el.textContent = ''
  clearTableDragHighlight()
}

function cellCssSelector(view: ProseView, el: HTMLElement): string | null {
  const root = view.dom as HTMLElement
  const parts: string[] = []
  let cur: HTMLElement | null = el
  while (cur && cur !== root) {
    const parent: HTMLElement | null = cur.parentElement
    if (!parent) return null
    const idx = Array.prototype.indexOf.call(parent.children, cur) + 1
    if (idx <= 0) return null
    parts.unshift(`:nth-child(${idx})`)
    cur = parent
  }
  if (cur !== root || !parts.length) return null
  return `.milkdown .ProseMirror > ${parts.join(' > ')}`
}

function tableCellEls(host: HTMLElement): HTMLElement[] {
  return [...host.querySelectorAll<HTMLElement>('.milkdown-table-block th, .milkdown-table-block td')]
}

function cellDocRange(view: ProseView, el: HTMLElement): { from: number; to: number } | null {
  ensureRangeCache(view.state.doc)
  const cached = cellRangeCache.get(el)
  if (cached !== undefined) return cached
  let out: { from: number; to: number } | null = null
  try {
    const raw = view.posAtDOM(el, 0)
    const node = view.state.doc.nodeAt(raw)
    if (node && (node.type.name === 'table_cell' || node.type.name === 'table_header')) {
      out = { from: raw, to: raw + node.nodeSize }
    } else {
      const $pos = view.state.doc.resolve(raw)
      for (let depth = $pos.depth; depth > 0; depth -= 1) {
        const name = $pos.node(depth).type.name
        if (name === 'table_cell' || name === 'table_header') {
          out = { from: $pos.before(depth), to: $pos.after(depth) }
          break
        }
      }
    }
  } catch {
    out = null
  }
  cellRangeCache.set(el, out)
  return out
}

/**
 * 选区命中的单元格范围。完全落在同一个单元格内时返回空数组：
 * 单格内保持原生文字级选区，只有跨格（或跨出/跨入表格）才按整格选中。
 */
function cellRangesForSelection(
  view: ProseView,
  host: HTMLElement,
  from: number,
  to: number
): { from: number; to: number }[] {
  if (from === to) return []
  const lo = Math.min(from, to)
  const hi = Math.max(from, to)
  const ranges: { from: number; to: number }[] = []
  for (const el of tableCellEls(host)) {
    const range = cellDocRange(view, el)
    if (!range) continue
    if (lo > range.from && hi < range.to) return []
    if (rangesIntersect(lo, hi, range.from, range.to)) ranges.push(range)
  }
  return ranges
}

/**
 * 松手后是否继续保持「选区冻结」。
 * 只要拖选跨过 PM 无法用 TextSelection 表达的块（代码块 / 图片 / 表格跨格），
 * 就不能解冻 —— 一解冻 PM 立刻把选区改写掉，屏幕上的高亮当场消失。
 */
let holdSelectionAfterDrag = false

export function shouldHoldSelectionAfterDrag() {
  return holdSelectionAfterDrag
}

function liveCrossSelection(view: ProseView): CrossDragSelection | null {
  const held = crossDragSelection
  if (!held) return null
  // 文档一变（输入、撤销、折叠）位置就不可信了；PM 的 doc 是不可变对象，直接比引用
  if (held.doc !== view.state.doc) {
    if (heldMarkTransaction) return held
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
  if (view) {
    const had = liveCrossSelection(view) !== null || liveCellSelection(view) !== null
    crossDragSelection = null
    cellDragSelection = null
    clearCellTintStyle()
    holdSelectionAfterDrag = false
    return had
  }
  const had = crossDragSelection !== null || cellDragSelection !== null
  crossDragSelection = null
  cellDragSelection = null
  clearCellTintStyle()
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
  cellDragSelection = null
  clearCellTintStyle()
  holdSelectionAfterDrag = false
  try {
    view.dispatch(view.state.tr.delete(held.deleteFrom, held.deleteTo).scrollIntoView())
  } catch {
    return false
  }
  return true
}

/** 清空一组单元格的内容、保留表格结构；anchorPos 是删完后光标回落的单元格节点位置 */
function clearCellContentsByRanges(
  view: ProseView,
  ranges: { from: number; to: number }[],
  anchorPos: number
): boolean {
  const doc = view.state.doc
  const paragraph = doc.type.schema.nodes.paragraph
  const sorted = [...ranges].sort((a, b) => b.from - a.from)
  const tr = view.state.tr
  try {
    for (const range of sorted) {
      if (range.to - range.from <= 2) continue
      if (paragraph) tr.replaceWith(range.from + 1, range.to - 1, paragraph.create())
      else tr.delete(range.from + 1, range.to - 1)
    }
  } catch {
    return false
  }
  try {
    tr.setSelection(Selection.near(tr.doc.resolve(anchorPos + 1)))
  } catch {
    /* 落点兜底失败时保留映射后的选区 */
  }
  view.dispatch(tr)
  return true
}

/**
 * 删除整格选区：清空被选中单元格的内容、保留表格结构。
 * 自己动手是因为模型里跨单元格的 TextSelection 会被 prosemirror-tables 折回首格。
 */
export function crossCellDeleteSelection(view: ProseView): boolean {
  const held = liveCellSelection(view)
  if (!held || !held.ranges.length) return false
  const first = held.ranges.reduce((a, b) => (a.from <= b.from ? a : b))
  cellDragSelection = null
  clearCellTintStyle()
  holdSelectionAfterDrag = false
  return clearCellContentsByRanges(view, held.ranges, first.from)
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
  const modelCells = modelCellSelection(view)
  if (modelCells) return cellSelectionText(view.state.doc, modelCells) || null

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
      const html = heldSelectionHtml(view)
      if (html) event.clipboardData?.setData('text/html', html)
      event.preventDefault()
      return
    }

    if (hasCellDragSelection(view)) {
      const text = heldSelectionText(view)
      if (text) {
        event.clipboardData?.setData('text/plain', text)
        const html = heldSelectionHtml(view)
        if (html) event.clipboardData?.setData('text/html', html)
        event.preventDefault()
        return
      }
    }

    /** 模型整格选区（Ctrl+A 选中整表等）：表格按行输出 TSV，同时带上可还原表格的 HTML */
    const modelCells = modelCellSelection(view)
    if (modelCells) {
      const text = cellSelectionText(view.state.doc, modelCells)
      if (text) {
        event.clipboardData?.setData('text/plain', text)
        const html = cellSelectionHtml(view.state.doc, modelCells)
        if (html) event.clipboardData?.setData('text/html', html)
        event.preventDefault()
        return
      }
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

    if (hasCellDragSelection(view)) {
      const text = heldSelectionText(view)
      if (text) {
        event.clipboardData?.setData('text/plain', text)
        const html = heldSelectionHtml(view)
        if (html) event.clipboardData?.setData('text/html', html)
        event.preventDefault()
        if (crossCellDeleteSelection(view)) {
          unfreezeProseSelectionSync()
          syncCodeBlocksInSelection(view, host)
        }
        return
      }
    }

    if (isProseSelectionFrozen(view)) return
    if (view.state.selection.empty) return
    const text = gatherLiveCopyText(view, host)
    if (!text) return
    event.clipboardData?.setData('text/plain', text)
    event.preventDefault()
    view.dispatch(view.state.tr.deleteSelection())
  }

  /**
   * 模型整格选区的剪切必须在捕获阶段截住：
   * ProseMirror 自己在 view.dom 上有 cut 处理器（先于 host 的冒泡监听执行），
   * 会把 CellSelection 当普通切片序列化（纯文本被改写成 Markdown 表格）并立刻 deleteSelection，
   * 等事件冒泡到我们这里时选区已经没了。捕获阶段先写剪贴板（TSV + 表格 HTML）再清空单元格。
   */
  const onCutModelCells = (event: ClipboardEvent) => {
    if (!options.editable()) return
    if (!host.contains(event.target as Node)) return
    const view = getView()
    if (!view) return
    if (!(view.state.selection instanceof CellSelection)) return
    const modelCells = modelCellSelection(view)
    if (!modelCells) return
    const text = cellSelectionText(view.state.doc, modelCells)
    if (!text) return
    event.clipboardData?.setData('text/plain', text)
    const html = cellSelectionHtml(view.state.doc, modelCells)
    if (html) event.clipboardData?.setData('text/html', html)
    event.preventDefault()
    event.stopPropagation()
    const first = modelCells.ranges.reduce((a, b) => (a.from <= b.from ? a : b))
    if (clearCellContentsByRanges(view, modelCells.ranges, first.from)) {
      syncCodeBlocksInSelection(view, host)
    }
  }

  // 冒泡阶段接管：不抢 ProseMirror / CodeMirror 的选区与默认复制，仅在确有选区时写剪贴板
  host.addEventListener('copy', onCopy)
  host.addEventListener('cut', onCut)
  host.addEventListener('cut', onCutModelCells, true)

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
  // 行内代码的选中态类：选区每次变化（含拖选）都同步一次，决定它的底色/边框是否让位
  const onSelectionChange = () => syncInlineCodeSelectedClass(getView())
  document.addEventListener('selectionchange', onSelectionChange)

  return () => {
    document.removeEventListener('selectionchange', onSelectionChange)
    host.removeEventListener('copy', onCopy)
    host.removeEventListener('cut', onCut)
    host.removeEventListener('cut', onCutModelCells, true)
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

function visibleCellsRect(block: HTMLElement): { top: number; bottom: number } | null {
  const cells = [...block.querySelectorAll<HTMLElement>('th, td')].filter(
    (cell) => cell.getBoundingClientRect().height > 0
  )
  if (!cells.length) return null
  let top = Number.POSITIVE_INFINITY
  let bottom = Number.NEGATIVE_INFINITY
  for (const cell of cells) {
    const rect = cell.getBoundingClientRect()
    if (rect.top < top) top = rect.top
    if (rect.bottom > bottom) bottom = rect.bottom
  }
  return { top, bottom }
}

function tableBlockDocRange(view: ProseView, block: HTMLElement): { from: number; to: number } | null {
  try {
    const raw = view.posAtDOM(block, 0)
    const node = view.state.doc.nodeAt(raw)
    if (node?.type.name === 'table') return { from: raw, to: raw + node.nodeSize }
    const $pos = view.state.doc.resolve(raw)
    for (let depth = $pos.depth; depth > 0; depth -= 1) {
      if ($pos.node(depth).type.name === 'table') {
        return { from: $pos.before(depth), to: $pos.after(depth) }
      }
    }
  } catch {
    /* 不在表格上 */
  }
  return null
}

function textPosBefore(view: ProseView, pos: number): number {
  try {
    return Selection.findFrom(view.state.doc.resolve(pos), -1, true)?.from ?? pos
  } catch {
    return pos
  }
}

function textPosAfter(view: ProseView, pos: number): number {
  try {
    return Selection.findFrom(view.state.doc.resolve(pos), 1, true)?.from ?? pos
  } catch {
    return pos
  }
}

/** 指针位置换算的选区范围是否真正碰到某个单元格 */
function rangeTouchesCell(view: ProseView, host: HTMLElement, from: number, to: number): boolean {
  const lo = Math.min(from, to)
  const hi = Math.max(from, to)
  for (const el of tableCellEls(host)) {
    const range = cellDocRange(view, el)
    if (range && rangesIntersect(lo, hi, range.from, range.to)) return true
  }
  return false
}

/**
 * 指针落在表格块留白（padding / 工具条覆盖区）时，posAtCoords 可能静默给表尾位置，
 * 拖选会把整张表都算进去。这里按可见单元格包围盒给出「表前 / 表后 / 夹进行内」的位置。
 */
function tableBlankPos(
  view: ProseView,
  block: HTMLElement,
  x: number,
  y: number
): number | null {
  const rect = visibleCellsRect(block)
  const range = tableBlockDocRange(view, block)
  if (!rect || !range) return null
  if (y < rect.top) return textPosBefore(view, range.from)
  if (y > rect.bottom) return textPosAfter(view, range.to)
  const outer = block.getBoundingClientRect()
  const cy = Math.min(Math.max(y, rect.top + 1), rect.bottom - 1)
  const cx = Math.min(Math.max(x, outer.left + 1), outer.right - 1)
  return view.posAtCoords({ left: cx, top: cy })?.pos ?? null
}

function pointerDocPos(view: ProseView, host: HTMLElement, ptr: { x: number; y: number }): number | null {
  let hit = document.elementFromPoint(ptr.x, ptr.y)
  let hitEl = hit instanceof Element ? hit : null
  // 浮动工具条 / 手柄盖在正文上时，看下层的正文元素
  if (hitEl && !hitEl.closest('.ProseMirror')) {
    const under = document.elementsFromPoint(ptr.x, ptr.y).find((el) => el.closest('.ProseMirror'))
    if (under instanceof Element) hitEl = under
  }
  const tableBlock = hitEl?.closest('.milkdown-table-block') as HTMLElement | null
  const cellHit = hitEl?.closest('th, td')
  if (tableBlock && !cellHit) {
    const pos = tableBlankPos(view, tableBlock, ptr.x, ptr.y)
    if (pos != null) return pos
  }
  const coords = view.posAtCoords({ left: ptr.x, top: ptr.y })
  if (!coords) return null
  /**
   * 指针在表格外（上方空隙 / 工具条 / 下方空隙）时，posAtCoords 可能把位置落到表格内部、
   * 表尾甚至表后位置。只要指针明显在表格上方，就不允许 head 超过表格起点；
   * 明显在表格下方，就不允许 head 回到表格终点之前 —— 否则从段落拖到表头上沿会把整表选中。
   * 先用表格块自身的矩形粗筛，避免每帧对表格里所有单元格读一遍布局。
   */
  for (const block of host.querySelectorAll<HTMLElement>('.milkdown-table-block')) {
    const outer = block.getBoundingClientRect()
    // 粗筛：指针离这张表很远时没必要再去读每个单元格的布局
    if (ptr.y < outer.top - 80 || ptr.y > outer.bottom + 80) continue
    const rect = visibleCellsRect(block)
    const range = tableBlockDocRange(view, block)
    if (!rect || !range) continue
    if (ptr.y < rect.top - 1) {
      if (coords.pos > range.from) return textPosBefore(view, range.from)
      continue
    }
    if (ptr.y > rect.bottom + 1) {
      if (coords.pos < range.to) return textPosAfter(view, range.to)
      continue
    }
  }
  return coords.pos
}

/**
 * 指针 → 文档位置的帧内缓存：同一帧里 refreshCrossBlockSelectionHead、syncBlocksNow、
 * syncCellsNow 都会拿同一个指针算位置，之前每处都重新 elementFromPoint + posAtCoords
 * （一个事件期会强制多次布局）。指针坐标、文档、视图位置都没变时直接复用。
 */
let pointerDocCache: {
  view: ProseView
  doc: ProseNode
  x: number
  y: number
  top: number
  pos: number | null
} | null = null

function docPosAtPointer(
  view: ProseView,
  host: HTMLElement,
  ptr: { x: number; y: number }
): number | null {
  let top = 0
  try {
    top = Math.round((view.dom as HTMLElement).getBoundingClientRect().top)
  } catch {
    top = 0
  }
  const cache = pointerDocCache
  if (
    cache &&
    cache.view === view &&
    cache.doc === view.state.doc &&
    cache.x === ptr.x &&
    cache.y === ptr.y &&
    cache.top === top
  ) {
    return cache.pos
  }
  let pos: number | null = null
  const block = findBlockAtPointer(host, ptr)
  if (block) {
    const base = codeBlockPos(view, block)
    if (base == null) {
      pos = null
    } else {
      const node = view.state.doc.nodeAt(base - 1)
      if (node?.type.name !== 'code_block') {
        pos = null
      } else {
        const cm = cmView(block)
        const off = offsetAtPointerInBlock(block, node.textContent, ptr.x, ptr.y, cm)
        pos = off == null ? null : base + Math.max(0, Math.min(node.textContent.length, off))
      }
    }
  } else {
    try {
      pos = pointerDocPos(view, host, ptr)
    } catch {
      pos = null
    }
  }
  pointerDocCache = { view, doc: view.state.doc, x: ptr.x, y: ptr.y, top, pos }
  return pos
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
/**
 * 记录上一次铺进原生选区的 Range 端点与浏览器实际选区状态。
 * 拖选每帧都会调用 paintProseDomSelection，目标范围没变、浏览器选区也没被别人改过时
 * 直接跳过 removeAllRanges/addRange —— 反复重写原生选区会触发整段选区重绘，是拖动卡顿的主因。
 */
let lastProsePaint: {
  startNode: Node
  startOffset: number
  endNode: Node
  endOffset: number
  anchorNode: Node | null
  anchorOffset: number
  focusNode: Node | null
  focusOffset: number
} | null = null

function paintProseDomSelection(view: ProseView, from: number, to: number) {
  try {
    /**
     * Range 必须按文档顺序给起点 / 终点：向上拖选时调用方传进来的 from（锚点在下）
     * 会大于 to（指针在上），不排序的话 setEnd 落在 setStart 之前，浏览器会把选区
     * 收成折叠光标 —— 表现就是「从代码块/表格往上拖到外面什么都没有」。
     * 方向不影响高亮，持有选区的复制/删除用的是文档位置快照。
     */
    const lo = Math.min(from, to)
    const hi = Math.max(from, to)
    /**
     * 端点必须带「朝外」的 bias：块边界上的位置在 DOM 上有两个落点，
     * 默认那个会落到 contenteditable=false 的块**内部**。一旦原生选区的端点进了块内，
     * Chrome 会把被选中的文本片段「抬」成独立的一层画在块外面 ——
     * 屏幕上就是一行行错位的 "ar" / "i" 碎片。带 bias 才能落在块外。
     */
    const a = view.domAtPos(lo, 1)
    const b = view.domAtPos(hi, -1)
    const sel = document.getSelection()
    if (!sel) return
    const prev = lastProsePaint
    if (
      prev &&
      prev.startNode === a.node &&
      prev.startOffset === a.offset &&
      prev.endNode === b.node &&
      prev.endOffset === b.offset &&
      sel.rangeCount > 0 &&
      sel.anchorNode === prev.anchorNode &&
      sel.anchorOffset === prev.anchorOffset &&
      sel.focusNode === prev.focusNode &&
      sel.focusOffset === prev.focusOffset
    ) {
      return
    }
    const range = document.createRange()
    range.setStart(a.node, a.offset)
    range.setEnd(b.node, b.offset)
    sel.removeAllRanges()
    sel.addRange(range)
    lastProsePaint = {
      startNode: a.node,
      startOffset: a.offset,
      endNode: b.node,
      endOffset: b.offset,
      anchorNode: sel.anchorNode,
      anchorOffset: sel.anchorOffset,
      focusNode: sel.focusNode,
      focusOffset: sel.focusOffset,
    }
  } catch {
    /* 位置在块缝上时 domAtPos 会抛错，放弃这一次绘制 */
  }
}

/** 文档位置是否落在某个表格里（含单元格） */
function posInTable(doc: ProseNode, pos: number): boolean {
  try {
    const $pos = doc.resolve(pos)
    for (let depth = $pos.depth; depth > 0; depth -= 1) {
      if ($pos.node(depth).type.name === 'table') return true
    }
  } catch {
    /* 越界位置当作不在表格里 */
  }
  return false
}

function tableRangeAtPos(doc: ProseNode, pos: number): { from: number; to: number } | null {
  try {
    const $pos = doc.resolve(pos)
    for (let depth = $pos.depth; depth > 0; depth -= 1) {
      if ($pos.node(depth).type.name === 'table') {
        return { from: $pos.before(depth), to: $pos.after(depth) }
      }
    }
  } catch {
    /* 不在表格里 */
  }
  return null
}

/**
 * 表格拖选的「表外正文」高亮。
 *
 * Chrome 在拖选起点位于单元格、终点在表外时，原生选区虽然数据上跨到了表外
 * （getSelection 拿得到文字、getClientRects 也有矩形），但绘制时只画出单元格那半，
 * 表外文字不上色（向下拖出时尤其明显）。这里用 CSS Custom Highlight API 单独给
 * 表外那段文字上色：它不改 DOM、不改选区，Range 跟着文字排版自动走，滚动也不飘；
 * 表格内被选中的单元格仍由整格染色负责，两层颜色不会叠在同一个文字上。
 */
const TABLE_DRAG_HIGHLIGHT = 'weft-drag-outside'

type HighlightRegistryLike = {
  set: (name: string, highlight: unknown) => void
  delete: (name: string) => void
}

function highlightRegistry(): HighlightRegistryLike | null {
  const css = (globalThis as unknown as { CSS?: { highlights?: HighlightRegistryLike } }).CSS
  return css && css.highlights ? css.highlights : null
}

export function clearTableDragHighlight() {
  lastTableHighlight = null
  try {
    highlightRegistry()?.delete(TABLE_DRAG_HIGHLIGHT)
  } catch {
    /* 旧内核不支持时忽略 */
  }
  setTableDragOutsideClass(false)
}

/**
 * 表格拖选覆盖到表外文字时，那段文字由 `::highlight(weft-drag-outside)` 单独上色，
 * 原生选区的 `::selection` 必须在这期间对表外段落透明，否则同一段文字被半透明青色叠两次，
 * 颜色翻倍成「双重阴影」。用根节点上的类做开关，CSS 只需让这个类下的正文选区透明；
 * 表格单元格仍由整格染色负责（其 ::selection 本来就是透明的）。
 */
function setTableDragOutsideClass(on: boolean) {
  try {
    document.documentElement.classList.toggle('weft-table-drag', on)
  } catch {
    /* 无 DOM 环境忽略 */
  }
}

function tableDragOutsideRange(
  view: ProseView,
  anchorPos: number,
  headPos: number
): Range | null {
  const doc = view.state.doc
  const table = tableRangeAtPos(doc, anchorPos)
  if (!table) return null
  let from: number
  let to: number
  if (headPos >= anchorPos) {
    if (headPos <= table.to) return null
    from = textPosAfter(view, table.to)
    to = headPos
  } else {
    if (headPos >= table.from) return null
    from = headPos
    to = textPosBefore(view, table.from)
  }
  if (!(to > from)) return null
  try {
    const a = view.domAtPos(from, 1)
    const b = view.domAtPos(to, -1)
    const range = document.createRange()
    range.setStart(a.node, a.offset)
    range.setEnd(b.node, b.offset)
    return range
  } catch {
    return null
  }
}

type PausableDomObserver = {
  stop: () => void
  start: () => void
  observer?: {
    disconnect: () => void
    observe: (target: Node, options: MutationObserverInit) => void
  } | null
}

/** 与 prosemirror-view 的 DOMObserver 完全一致的观察选项，重连时不能少任何一项 */
const PROSE_OBSERVE_OPTIONS: MutationObserverInit = {
  childList: true,
  characterData: true,
  characterDataOldValue: true,
  attributes: true,
  attributeOldValue: true,
  subtree: true,
}

/**
 * 临时让 ProseMirror 的 MutationObserver 看不见这次 DOM 改动。
 *
 * 为什么必须这样：给 PM 托管的 `<code>` 切 `.weft-inline-selected` 只是样式开关，
 * 不是文档内容变化。若被 PM 的 DOMObserver 记到，属性变更会被当成外部改 DOM 并把
 * 所在节点标脏，随后 `updateState` 整篇重画 → Milkdown 列表项等自定义节点视图被
 * 销毁重建 → 列表项挂载时的 `scheduleRestore` 拿全选（AllSelection）的 anchor/head
 * 回放成文档开头的折叠选区，表现就是「Ctrl+A 全选后闪一下选区消失」。
 *
 * 这里只摘掉原生 observer 的连接（不动 PM 的 selectionchange 监听与队列），改完立即
 * 用同一组选项重新 observe，期间产生的样式类变更不会进入 PM 的记录队列。
 */
function withoutProseMutations(view: ProseView | null, mutate: () => void) {
  const o = view
    ? (view as unknown as { domObserver?: PausableDomObserver }).domObserver
    : null
  const mo = o?.observer
  const dom = view ? (view as unknown as { dom?: HTMLElement }).dom : null
  // 拖选冻结期间 observer 本来就被摘掉了，直接改即可
  if (!view || !mo || !dom || frozenView === view) {
    mutate()
    return
  }
  try {
    mo.disconnect()
  } catch {
    mutate()
    return
  }
  try {
    mutate()
  } finally {
    try {
      mo.observe(dom, PROSE_OBSERVE_OPTIONS)
    } catch {
      /* 重新连接失败时退回 PM 自己的 stop/start 体系，下次事务会重连 */
      try {
        o?.stop()
        o?.start()
      } catch {
        /* ignore */
      }
    }
  }
}

/**
 * 行内代码被选中时给 `code` 加类：它的灰底/边框和选区色叠在一起，会被看成「左右多出
 * 一截空白块」。用类在原生选区变化时切换（`:has(::selection)` 在 Chrome 里不可靠），
 * 选中期间把代码自身底色/边框让位，只留选区一层。
 *
 * 注意：类切换必须放在 `withoutProseMutations` 里，否则会触发 PM 整篇重画并弄丢选区
 * （见该函数注释）。
 */
function syncInlineCodeSelectedClass(view?: ProseView | null) {
  try {
    const sel = document.getSelection()
    const selected = new Set<Element>()
    if (sel && sel.rangeCount) {
      for (let i = 0; i < sel.rangeCount; i += 1) {
        const range = sel.getRangeAt(i)
        if (range.collapsed) continue
        const startEl =
          range.startContainer.nodeType === 1
            ? (range.startContainer as Element)
            : range.startContainer.parentElement
        const endEl =
          range.endContainer.nodeType === 1
            ? (range.endContainer as Element)
            : range.endContainer.parentElement
        const root = range.commonAncestorContainer
        const rootEl = root.nodeType === 1 ? (root as Element) : root.parentElement
        if (rootEl) {
          rootEl.querySelectorAll('code').forEach((code) => {
            if (sel.containsNode(code, true)) selected.add(code)
          })
        }
        const sc = startEl?.closest('code')
        if (sc && sel.containsNode(sc, true)) selected.add(sc)
        const ec = endEl?.closest('code')
        if (ec && sel.containsNode(ec, true)) selected.add(ec)
      }
    }
    const toRemove: Element[] = []
    document.querySelectorAll('code.weft-inline-selected').forEach((code) => {
      if (!selected.has(code)) toRemove.push(code)
    })
    const toAdd: Element[] = []
    selected.forEach((code) => {
      if (!code.classList.contains('weft-inline-selected')) toAdd.push(code)
    })
    if (!toRemove.length && !toAdd.length) return
    withoutProseMutations(view ?? null, () => {
      for (const code of toRemove) code.classList.remove('weft-inline-selected')
      for (const code of toAdd) code.classList.add('weft-inline-selected')
    })
  } catch {
    /* 选区不可读时忽略 */
  }
}

/** 上一次表格拖选的表外高亮范围：范围没变就不重建 Highlight 对象（每帧重建会触发样式重算） */
let lastTableHighlight: { doc: ProseNode; anchor: number; head: number } | null = null

/** 给表格拖选的表外正文铺/清高亮；不支持 Highlight API 时静默跳过（原生选区仍生效） */
function paintTableDragHighlight(view: ProseView, anchorPos: number, headPos: number) {
  const registry = highlightRegistry()
  const HighlightCtor = (globalThis as unknown as { Highlight?: new (range: Range) => unknown })
    .Highlight
  if (!registry || typeof HighlightCtor !== 'function') return
  const doc = view.state.doc
  if (
    lastTableHighlight &&
    lastTableHighlight.doc === doc &&
    lastTableHighlight.anchor === anchorPos &&
    lastTableHighlight.head === headPos
  ) {
    return
  }
  try {
    const range = tableDragOutsideRange(view, anchorPos, headPos)
    if (!range) {
      lastTableHighlight = null
      registry.delete(TABLE_DRAG_HIGHLIGHT)
      setTableDragOutsideClass(false)
      return
    }
    registry.set(TABLE_DRAG_HIGHLIGHT, new HighlightCtor(range))
    lastTableHighlight = { doc, anchor: anchorPos, head: headPos }
    setTableDragOutsideClass(true)
  } catch {
    /* 位置在块缝上时忽略这一次上色 */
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
let dragAnchorBlock: HTMLElement | null = null
let cmAnchorDoc: number | null = null
let cmOriginBlock: HTMLElement | null = null

export function beginDragSelectionAnchor(view: ProseView, host: HTMLElement) {
  dragAnchorDoc = null
  dragAnchorBlock = null
  cmAnchorDoc = null
  cmOriginBlock = null
  holdSelectionAfterDrag = false
  crossDragSelection = null
  cellDragSelection = null
  clearCellTintStyle()
  const ptr = getEditorSelectPointer()
  dragAnchorDoc = ptr ? docPosAtPointer(view, host, ptr) : null
  if (ptr && dragAnchorDoc != null && enclosingCodeBlockStart(view.state.doc, dragAnchorDoc) != null) {
    dragAnchorBlock = findBlockAtPointer(host, ptr)
  }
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
 * 拖选起点落在「冷代码块」（未聚焦、CM 是 contenteditable=false）里的原生文字选区。
 *
 * 冷块在 pointerdown 时被 selection-guard 归为「正文起手」（pmCrossBlockDrag），
 * 于是整块被当成跨块选区染成 `.weft-range-sel`——哪怕指针始终在这个块里、只是拖选
 * 块内几行文字。这里在整块被纳入前拦掉：起点和指针都在同一个冷块里 = 块内字符级
 * 选区，不整块染色。
 */
function dragStaysInsideColdCodeBlock(
  view: ProseView,
  host: HTMLElement,
  from: number,
  to: number
): boolean {
  const lo = Math.min(from, to)
  const hi = Math.max(from, to)
  const codeStart = enclosingCodeBlockStart(view.state.doc, lo)
  if (codeStart == null) return false
  const blockNode = view.state.doc.nodeAt(codeStart)
  const codeEnd = codeStart + (blockNode?.nodeSize ?? 0)
  if (hi <= codeStart || lo >= codeEnd) return false
  const ptr = getEditorSelectPointer()
  if (!ptr) return false
  const hit = document.elementFromPoint(ptr.x, ptr.y)
  const hitBlock = hit instanceof Element ? hit.closest('.milkdown-code-block') : null
  if (!(hitBlock instanceof HTMLElement) || !host.contains(hitBlock)) return false
  // 起手块 = 锚点所在的那个代码块 DOM
  const origin = dragAnchorBlock ?? cmOriginBlock
  if (!origin || hitBlock !== origin) return false
  // 冷块（CM 不可编辑）才是「原生文字拖选」形态；热块内拖选本就走 CM 选区
  const content = origin.querySelector('.cm-content')
  return !!content && content.getAttribute('contenteditable') === 'false'
}

export function refreshCrossBlockSelectionHead(view: ProseView, host: HTMLElement) {
  const ptr = getEditorSelectPointer()
  if (!ptr) return crossTrace('head:no-ptr')
  if (!isCmCrossBlockDrag()) {
    if (!isProseCrossBlockDrag()) return
    /**
     * 表格单元格内起手 → 拖到表格外：prosemirror-tables 会把跨格 / 跨表选区折回单元格内容，
     * 浏览器原生选区也停在单元格里，表外正文只剩一个光标（「从表格往下/往上选不到外面」）。
     * 这里按「锚点 → 指针」自己把原生选区铺到表外：被选中的单元格由整格染色的样式覆盖
     * （`::selection` 透明），表外的正文由原生选区正常上色。不写模型，PM 观察器仍是冻结的。
     */
    const tableAnchor = dragAnchorDoc
    if (tableAnchor == null) return
    const doc = view.state.doc
    /**
     * 冷代码块（未聚焦、contenteditable=false）内起手 → 拖到正文：
     * 这种块按正文起手处理（不是 CM 起手），但没有逐帧补画，正文那半在拖动过程中
     * 完全没有原生选区高亮，只有整块染色 —— 看起来就是「块被选中了、文字没选中」，
     * 松手收尾时才被补上。这里和表格内起手一样，逐帧把块外那段正文铺进原生选区。
     * 拖选期间块本身只留 `.weft-range-sel` 一层染色（CSS 同时把冷块的 ::selection 隐藏）。
     */
    const codeStart = enclosingCodeBlockStart(doc, tableAnchor)
    if (codeStart != null) {
      let rawHead = docPosAtPointer(view, host, ptr)
      if (rawHead == null) return
      const blockEl = dragAnchorBlock
      const blockNode = doc.nodeAt(codeStart)
      const blockTo = codeStart + (blockNode?.nodeSize ?? 0)
      const hit = document.elementFromPoint(ptr.x, ptr.y)
      const hitEl = hit instanceof Element ? hit : null
      const hitOrigin = !!blockEl && hitEl?.closest('.milkdown-code-block') === blockEl
      // 指针还在起手那个代码块里：块内本身就是原生文字选区，不整块染色、不重画
      if (hitOrigin && rawHead > codeStart && rawHead < blockTo) {
        crossTrace('code:in-origin', { y: Math.round(ptr.y) })
        return
      }
      // 冷代码块内起手 → 始终没离开这个块：纯块内拖选，交给 CM / 原生选区，不整块染色
      if (blockEl && hitOrigin) {
        crossTrace('code:cold-in-origin')
        return
      }
      if (rawHead >= codeStart && rawHead <= blockTo) {
        /**
         * 指针已经离开代码块（或在块的留白边缘），但 posAtCoords 仍把位置映回块内。
         * 按指针相对块的位置钳到块外最近的正文：向上取块前、向下取块后，
         * 否则正文那半会算成空范围（拖选卡在块边缘时只有整块染色、没有文字高亮）。
         */
        const rect = blockEl?.getBoundingClientRect()
        const above = rect ? ptr.y < rect.top + rect.height / 2 : rawHead < tableAnchor
        rawHead = above ? textPosBefore(view, codeStart) : textPosAfter(view, blockTo)
      }
      const down = tableAnchor <= rawHead
      const paintFrom = modelPosOutsideBlocks(doc, tableAnchor, down ? 1 : -1)
      const paintTo = modelPosOutsideBlocks(doc, rawHead, down ? -1 : 1)
      if (paintFrom == null || paintTo == null || paintFrom === paintTo) {
        crossTrace('code:unmapped', { anchor: tableAnchor, rawHead, paintFrom, paintTo })
        return
      }
      paintProseDomSelection(view, paintFrom, paintTo)
      crossTrace('code:paint', { anchor: tableAnchor, head: rawHead, from: paintFrom, to: paintTo })
      return
    }
    if (!posInTable(doc, tableAnchor)) return
    const hit = document.elementFromPoint(ptr.x, ptr.y)
    const hitEl = hit instanceof Element ? hit : null
    if (hitEl && hitEl.closest('.milkdown-table-block')) {
      clearTableDragHighlight()
      return
    }
    const rawHead = docPosAtPointer(view, host, ptr)
    if (rawHead == null) return
    const headPos = modelPosOutsideBlocks(doc, rawHead, tableAnchor <= rawHead ? -1 : 1)
    if (headPos == null || headPos === tableAnchor) return
    paintProseDomSelection(view, tableAnchor, headPos)
    paintTableDragHighlight(view, tableAnchor, headPos)
    crossTrace('prose:paint', { anchor: tableAnchor, head: rawHead, mapped: headPos })
    return
  }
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
/** 原生选区是否粘到了表格块（含 .table-wrapper / 单元格等任意内部节点） */
function domSelectionTouchesTable(
  host: HTMLElement,
  sel: NonNullable<ReturnType<typeof document.getSelection>>
): boolean {
  const inTableBlock = (node: Node | null): boolean => {
    if (!node) return false
    const el = node.nodeType === 1 ? (node as Element) : node.parentElement
    return !!el?.closest?.('.milkdown-table-block')
  }
  for (let i = 0; i < sel.rangeCount; i += 1) {
    const range = sel.getRangeAt(i)
    if (inTableBlock(range.startContainer) || inTableBlock(range.endContainer)) return true
  }
  let hit = false
  host.querySelectorAll('.milkdown-table-block').forEach((block) => {
    if (!hit && sel.containsNode(block, true)) hit = true
  })
  return hit
}

/**
 * 兜底：某些拖选路径（或非标准 pointer 流程）没有走到本模块的跨块快照，但浏览器原生选区
 * 却粘在表格块里、指针实际停在表格外（例如表格上方空隙）。按指针位置纠正原生选区。
 */
function normalizeStrayTableSelection(
  view: ProseView,
  host: HTMLElement,
  ptr: { x: number; y: number } | null
) {
  if (!ptr) return
  if (liveCellSelection(view) || liveCrossSelection(view)) return
  const domSel = document.getSelection()
  if (!domSel || domSel.isCollapsed) return
  if (!domSelectionTouchesTable(host, domSel)) return
  const hit = document.elementFromPoint(ptr.x, ptr.y)
  if (hit instanceof Element && hit.closest('th, td')) return
  const head = pointerDocPos(view, host, ptr)
  if (head == null) return
  let anchor: number | null = null
  try {
    if (domSel.anchorNode) anchor = view.posAtDOM(domSel.anchorNode, domSel.anchorOffset)
  } catch {
    anchor = null
  }
  if (anchor == null) return
  if (rangeTouchesCell(view, host, anchor, head)) return
  paintProseDomSelection(view, Math.min(anchor, head), Math.max(anchor, head))
}

export function finalizeProseCrossBlockSelection(view: ProseView, host: HTMLElement) {
  const wasProse = consumeProseCrossBlockDragEnded()
  const wasCm = consumeCmCrossBlockDragEnded()
  const ptr = getEditorSelectPointer()
  crossTrace('final', { wasProse, wasCm, ptr: ptr ? [Math.round(ptr.x), Math.round(ptr.y)] : null })
  if (!wasProse && !wasCm) {
    normalizeStrayTableSelection(view, host, ptr)
    return
  }

  const anchor = wasCm ? cmAnchorDoc : dragAnchorDoc
  const originBlock = wasCm ? cmOriginBlock : dragAnchorBlock
  const head = ptr ? docPosAtPointer(view, host, ptr) : null
  dragAnchorDoc = null
  dragAnchorBlock = null
  cmAnchorDoc = null
  cmOriginBlock = null

  // 块内 → 块内：块内本来就是 CM 的字符级选区，不要卷进整块语义
  if (originBlock && ptr && pointerInBlock(originBlock)) {
    crossDragSelection = null
    cellDragSelection = null
    clearCellTintStyle()
    /**
     * 松手后必须继续冻结：一解冻，PM 的 DOMObserver 会把这层「冷块内的原生选区」读回模型
     * （块内是 contenteditable=false 的节点视图，posAtDOM 只能折到块起点），再 selectionToDOM
     * 写回 DOM —— 屏幕上的选区当场消失（实测松手后 getSelection().toString() 变 0）。
     * 保持冻结，选区留在 DOM 里，复制 / 下一次点击时 beginDragSelectionAnchor 会再解冻。
     */
    holdSelectionAfterDrag = true
    syncCodeBlocksInSelection(view, host)
    return
  }

  if (anchor == null || head == null || anchor === head) {
    crossDragSelection = null
    cellDragSelection = null
    clearCellTintStyle()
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
  const cellRanges = cellRangesForSelection(view, host, anchor, head)
  /**
   * 指针在表格外（例如拖回表格上方空隙）但浏览器原生选区还粘在表格上时，
   * 按指针换算出的正文范围重铺一次原生选区。
   * 注意终点可能落在 `.table-wrapper` / 表格块容器（不一定是单元格），所以按整个表格块判断。
   */
  if (!wasCm && !cellRanges.length && !rangeTouchesCell(view, host, anchor, head)) {
    const domSel = document.getSelection()
    if (domSel && !domSel.isCollapsed && domSelectionTouchesTable(host, domSel)) {
      paintProseDomSelection(view, Math.min(anchor, head), Math.max(anchor, head))
    }
  }
  const crossedStructure = crossed || cellRanges.length > 0
  holdSelectionAfterDrag = crossedStructure

  crossDragSelection = crossed
    ? { doc, from: span.from, to: span.to, deleteFrom, deleteTo }
    : null
  cellDragSelection = cellRanges.length ? { doc, ranges: cellRanges, from: lo, to: hi } : null
  if (!cellDragSelection) clearCellTintStyle()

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
    const tableDrag = !!cellDragSelection && cellDragSelection.doc === doc
    window.setTimeout(() => {
      if (view.state.doc !== doc) return
      if (tableDrag) {
        /**
         * 表格内起手：模型里的跨表 TextSelection 会被 prosemirror-tables 的
         * normalizeSelection 折回单元格，所以不走 dispatchTextSelection，
         * 直接把「锚点 → 指针」铺进原生选区；表内被选中的单元格由整格染色负责。
         */
        if (!liveCellSelection(view)) return
        const paintHead = modelPosOutsideBlocks(doc, head, anchor <= head ? -1 : 1) ?? head
        takeProseFocus(view)
        paintProseDomSelection(view, anchor, paintHead)
        paintTableDragHighlight(view, anchor, paintHead)
        if (import.meta.env.DEV) {
          ;(globalThis as unknown as { __post?: unknown }).__post = {
            tableDrag: true,
            hasFocus: view.hasFocus(),
            domLen: document.getSelection()?.toString().length ?? -1,
            active: document.activeElement?.className,
          }
        }
        return
      }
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
  /**
   * 松手后**保留**表外高亮与 `weft-table-drag` 类：拖动中和松手后始终由同一层
   * `::highlight` 上色。之前松手就把高亮清掉、换回原生 `::selection` 上色，
   * 两种绘制方式算出来的行框矩形不一致（Highlight 铺满整行高度，原生选区只包字行），
   * 看起来就是「松手前后文字背景粗细不一样」。高亮和类只在选区被清掉 / 被替换时
   * （beginDragSelectionAnchor、clearCrossBlockDragSelection、syncCellsNow 无实时范围等）才清。
   */
}

let syncingBlocks = false

export function syncCodeBlocksInSelection(view: ProseView, host: HTMLElement) {
  if (syncingBlocks) return
  syncingBlocks = true
  try {
    syncBlocksNow(view, host)
    syncCellsNow(view, host)
  } finally {
    syncingBlocks = false
  }
}

/**
 * 当前 TextSelection 是否恰好覆盖了「一个单元格的全部内容」。
 * 命中时返回该单元格的节点范围，用于把它按整格染色（Ctrl+A 第一级）。
 */
function wholeCellTextSelection(view: ProseView): { from: number; to: number } | null {
  const sel = view.state.selection
  if (!(sel instanceof TextSelection) || sel.empty) return null
  const { from, to } = sel
  const $from = sel.$from
  // 找 $from 所在的最近单元格
  let cellDepth = -1
  for (let depth = $from.depth; depth > 0; depth -= 1) {
    const name = $from.node(depth).type.name
    if (name === 'table_cell' || name === 'table_header') {
      cellDepth = depth
      break
    }
    if (name === 'table') break
  }
  if (cellDepth <= 0) return null
  const cellFrom = $from.before(cellDepth)
  const cellTo = $from.after(cellDepth)
  // 单元格内第一个 / 最后一个「可放文本的位置」：从 cell 内容起点 / 终点往里找最近 inline 文本位
  const doc = view.state.doc
  const firstText = (() => {
    for (let p = cellFrom + 1; p < cellTo; p += 1) {
      if (doc.resolve(p).parent.inlineContent) return p
    }
    return null
  })()
  const lastText = (() => {
    for (let p = cellTo - 1; p > cellFrom; p -= 1) {
      if (doc.resolve(p).parent.inlineContent) return p
    }
    return null
  })()
  if (firstText == null || lastText == null) return null
  // 选区覆盖 cell 内全部文本（含首尾）才按整格染色
  if (from <= firstText && to >= lastText) return { from: cellFrom, to: cellTo }
  return null
}

/**
 * 标记「这个 TextSelection 是 Ctrl+A 第一级（选中整格文字）产生的」。
 * 只有带这个标记的整格文字选区才按整格染色——否则双击选词（选中的词恰好等于整格文字）
 * 也会被当成整格选中、染色铺满整个单元格。
 */
let selectAllCellPending: { from: number; to: number } | null = null
export function armSelectAllCell(from: number, to: number) {
  selectAllCellPending = { from, to }
}

/** 整格选中染色：拖选过程中按实时范围算，松手后按快照算，普通整格选区（CellSelection）按模型算 */
function syncCellsNow(view: ProseView, host: HTMLElement) {
  const live = liveDragRange(view, host)
  let selected: { from: number; to: number }[] = []
  if (live) selected = cellRangesForSelection(view, host, live.from, live.to)
  else {
    const held = liveCellSelection(view)
    if (held) selected = held.ranges
    else if (view.state.selection instanceof AllSelection) {
      // 全文选中（AllSelection）时不做整格染色：整篇里所有表格的单元格都写进动态 <style>
      // 会触发全文档样式重算（大文档实测 ~1s），全选/取消全选会明显卡。这里退回原生 ::selection 上色。
      selected = []
    } else {
      const modelCells = modelCellSelection(view)
      if (modelCells) selected = modelCells.ranges
      else {
        // Ctrl+A 第一级：TextSelection 恰好覆盖整个单元格内容时，也按整格染色（只染这一格），
        // 否则只有文字被原生 ::selection 铺色、格子背景没铺满，和整表那级的观感不一致。
        // 只在 Ctrl+A 触发的选区上生效（selectAllCellPending）：双击选词等普通选区即使
        // 恰好选中了整格文字，也不该整格染色。
        const sel = view.state.selection
        const armed =
          selectAllCellPending && sel.from === selectAllCellPending.from && sel.to === selectAllCellPending.to
        const cell = armed ? wholeCellTextSelection(view) : null
        if (cell) selected = [cell]
      }
    }
  }
  const selectors: string[] = []
  tableCellEls(host).forEach((el) => {
    const range = cellDocRange(view, el)
    if (!range) return
    if (!selected.some((r) => rangesIntersect(r.from, r.to, range.from, range.to))) return
    const sel = cellCssSelector(view, el)
    if (sel) selectors.push(sel)
  })
  const style = cellTintStyleEl()
  const css = !selectors.length
    ? ''
    : [
        `${selectors.join(',\n')} { background-color: var(--selection) !important; }`,
        `${selectors.map((sel) => `${sel}::selection, ${sel} *::selection`).join(',\n')} { background: transparent !important; color: inherit !important; }`,
      ].join('\n')
  if (style.textContent !== css) style.textContent = css
  // Ctrl+A 第一级的标记在选区真正落到目标范围并消费后清掉；没匹配上就保留，
  // 因为 dispatch 会先触发一次同步（此时 state.selection 还是旧值），不能在那时误清。
  if (view.state.selection.from !== undefined && selectAllCellPending) {
    const sel = view.state.selection
    if (sel.from === selectAllCellPending.from && sel.to === selectAllCellPending.to) {
      selectAllCellPending = null
    }
  }
}

function isTableDragClassOn() {
  try {
    return document.documentElement.classList.contains('weft-table-drag')
  } catch {
    return false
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
  // 冷代码块内起手、指针也一直在同一个块里：这是块内文字拖选，不是「擦过整块」
  if (dragStaysInsideColdCodeBlock(view, host, anchor, head)) return null
  return { from: Math.min(anchor, head), to: Math.max(anchor, head) }
}

function syncBlocksNow(view: ProseView, host: HTMLElement) {
  const held = liveCrossSelection(view)
  const live = liveDragRange(view, host)
  const active = document.activeElement
  const { from, to, empty } = view.state.selection
  const blocks = atomicBlockEls(host)
  const engaged = new Set<HTMLElement>()

  blocks.forEach((el) => {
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
      // 键盘扩选 / 松手后的普通选区：只认模型范围，且块内有焦点时不算（那是在块里编辑）。
      // 例外：全选全文（AllSelection）时即使焦点还停在块内 CM 里也照常整块染色——
      // 代码块里按 Mod+A 的第二下会经 dispatch → selectionUpdated 立刻触发本函数，
      // 那时 prose.focus() 还没生效、activeElement 仍是块内 .cm-content，按「块内有焦点」
      // 判断会把当前块漏掉，只剩它退回原生逐行染色、和别的块不一致。
      if (!(active && el.contains(active)) || view.state.selection instanceof AllSelection) {
        on = rangesIntersect(from, to, range.from, range.to)
      }
    }
    // 图片块默认不参与整块染色：单击图片是 ProseMirror 的 NodeSelection（范围恰好
    // 等于整块），鼠标按下也会落一个折叠 TextSelection 在块上——这两种都不是「选文字」，
    // 不该整块染成 .weft-range-sel（用户说的「点一下图片变绿背景」）。
    // 只有真正在拖选（live/held，即指针正拖着）或 Ctrl+A 全选（AllSelection）时，
    // 图片块才随选区一起整块染色。
    if (on && el.classList.contains('milkdown-image-block')) {
      const dragging = !!live || !!held
      const all = view.state.selection instanceof AllSelection
      if (!dragging && !all) on = false
    }
    if (!on) return

    engaged.add(el)
    if (!el.classList.contains('weft-range-sel')) el.classList.add('weft-range-sel')
    /**
     * 这里**不能**再清块内 CM 选区。
     * `cm.dispatch` 会让 CM 重新绘制并把「折叠在块内」的选区写进 DOM，
     * 于是每一帧都是「我们染色 → CM 写折叠选区 → 原生选区被顶掉」，
     * 表现就是疯狂抖动 + 拖出来以后外面什么都没有。
     * 块内那层高亮由 CSS 在 `.weft-range-sel` 里直接隐藏（纯视觉，不碰 CM）。
     */
  })

  blocks.forEach((el) => {
    if (engaged.has(el)) return
    if (el.classList.contains('weft-range-sel')) el.classList.remove('weft-range-sel')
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

