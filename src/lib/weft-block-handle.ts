import type { DeriveContext, FilterNodes } from '@milkdown/kit/plugin/block'
import type { Placement } from '@floating-ui/dom'
import type { EditorView } from '@milkdown/kit/prose/view'
import { flip, offset, shift } from '@floating-ui/dom'
import { findParent } from '@milkdown/kit/prose'

/**
 * Crepe 默认 filter 会把「已在 table 祖先下」一律判 false，table 块本身也会被 continue 到上一段。
 * 表格按整块参与块手柄：悬停单元格时向上归到 table 节点；单元格内部仍交给表格自己的行列拖动点。
 * 列表项同理：子块一律上查到 list_item，手柄锚在 li 上，不会在段落 / 列表容器之间来回换位置。
 */
export const weftBlockNodesFilter: FilterNodes = (pos, node) => {
  if (node.type.name === 'table') return true

  if (findParent((n) => n.type.name === 'table')(pos)) return false
  if (findParent((n) => ['blockquote', 'math_inline'].includes(n.type.name))(pos)) return false

  if (node.type.name === 'list_item') return true
  if (findParent((n) => n.type.name === 'list_item')(pos)) return false

  return true
}

/** 手柄与锚点之间的固定间隙（floating-ui offset） */
const HANDLE_OFFSET = 4
/** 标题左缘到手柄右缘的距离：折叠箭头占 [-20, -3]，再留 4px */
const HEADING_HANDLE_GAP = 24
/**
 * 整表六点抬到表格上沿之上的高度。
 * 手柄自身高约 30px，取值需满足「手柄底边不压到首行行抓手」：
 * 首行抓手顶边在 wrapper.top + 10，所以 30 - LIFT <= 10，LIFT 不小于 20。
 * 取 20：六点下沿正好贴住首行抓手上沿，视觉上挂在表格左上角。
 */
export const TABLE_CORNER_LIFT = 20

const LIST_NODE_TYPES = new Set(['bullet_list', 'ordered_list', 'list_item'])

/**
 * Crepe 反查「当前块」的方式是 `posAtCoords({ left: 编辑器水平中线, top: 指针 Y })`，
 * 指针落在列表条目之间、列表尾部空白或缩进子项右侧时，会解析出整个列表容器，
 * 六点就被钉在列表顶部（指针在最后一项，六点却在第一项）。位置函数里拿不到事件对象，
 * 所以这里记一份指针纵向位置，供列表锚定使用。
 */
let lastPointerY = Number.NaN
if (typeof window !== 'undefined') {
  window.addEventListener(
    'pointermove',
    (event) => {
      lastPointerY = event.clientY
    },
    { passive: true, capture: true }
  )
}

/**
 * Crepe 7 的列表项不是 <li>，而是 `div.milkdown-list-item-block > .list-item > .children`，
 * 容器的 <ul>/<ol> 也带着同一个类名。判据：带 `.list-item` 子节点的那个才是「项」。
 * 保留 li 分支兼容未启用自定义视图的场景。
 */
function listItemEls(scope: ParentNode): HTMLElement[] {
  const all = Array.from(
    scope.querySelectorAll<HTMLElement>('.milkdown-list-item-block, li')
  ).filter((el) => el.tagName !== 'UL' && el.tagName !== 'OL')
  // 判据优先用「带 .list-item 直接子节点」；版本差异导致取不到时退回全部候选，
  // 宁可多算几行，也不要因为选择器落空而退回整列表锚定。
  const strict = all.filter((el) => el.tagName === 'LI' || !!el.querySelector(':scope > .list-item'))
  return strict.length ? strict : all
}

/** 是不是一个列表块（容器是 ul/ol，或包着列表项的块） */
function isListBlock(el: HTMLElement) {
  return el.matches('ul, ol') || !!el.querySelector('.milkdown-list-item-block')
}

/** ProseMirror 下包含这个 Y 的一级块 */
function blockUnderY(root: HTMLElement, y: number): HTMLElement | null {
  const prose = root.closest('.ProseMirror') ?? root
  for (const child of Array.from(prose.children)) {
    const el = child as HTMLElement
    const rect = el.getBoundingClientRect()
    if (rect.height > 0 && y >= rect.top && y < rect.bottom) return el
  }
  return null
}

/**
 * 一个列表项「自己那一行」的纵向范围：从它顶边到它第一个嵌套子列表的顶边。
 * 含子列表的项，getBoundingClientRect 会把整棵子树都算进去 —— 指针走到子项下方时
 * 仍然判成「在这一项里」，六点就被钉回父项顶部。按自己那一行算才不会。
 */
function ownLineRange(item: HTMLElement) {
  const rect = item.getBoundingClientRect()
  const nested = item.querySelector<HTMLElement>('ul, ol')
  if (!nested) return { top: rect.top, bottom: rect.bottom }
  const inner = nested.getBoundingClientRect()
  return { top: rect.top, bottom: Math.max(rect.top + 1, inner.top) }
}

/**
 * 列表里指针所在的那一行：命中取更矮（更内层）的项，一行都命中不到时退回纵向最近的一项。
 * 只在这个 Y 所属的列表块内找，不会跨块吸附。
 */
export function listItemAtY(root: HTMLElement, y: number): HTMLElement | null {
  if (!Number.isFinite(y)) return null
  const block = blockUnderY(root, y)
  if (!block || !isListBlock(block)) return null
  let hit: HTMLElement | null = null
  let hitHeight = Number.POSITIVE_INFINITY
  let near: HTMLElement | null = null
  let nearDist = Number.POSITIVE_INFINITY
  for (const item of listItemEls(block)) {
    const { top, bottom } = ownLineRange(item)
    if (bottom <= top) continue
    if (y >= top && y < bottom) {
      const height = bottom - top
      if (height < hitHeight) {
        hit = item
        hitHeight = height
      }
      continue
    }
    const dist = y < top ? top - y : y - bottom
    if (dist < nearDist) {
      near = item
      nearDist = dist
    }
  }
  return hit ?? near
}

function pointRect(left: number, top: number) {
  return { x: left, y: top, left, top, right: left, bottom: top, width: 0, height: 0 }
}

/**
 * 锚点：表格整块六点放在左上角（表格上沿之上），左侧留给行抓手、上沿留给列抓手；
 * 标题块整体左移一列，给折叠箭头让位；列表一律锚到指针所在的那一行（整列表锚定会让
 * 六点永远停在列表顶部）；其余块取自身外框。
 */
export function weftBlockHandlePosition({ active }: DeriveContext) {
  const el = active.el as HTMLElement
  if (active.node.type.name === 'table') {
    const anchor = el.querySelector<HTMLElement>('.table-wrapper') ?? el.querySelector('table') ?? el
    const rect = anchor.getBoundingClientRect()
    return pointRect(rect.left, rect.top - TABLE_CORNER_LIFT)
  }
  if (LIST_NODE_TYPES.has(active.node.type.name)) {
    const item = listItemAtY(el, lastPointerY)
    if (item) return item.getBoundingClientRect()
  }
  const rect = el.getBoundingClientRect()
  if (active.node.type.name === 'heading') {
    return pointRect(rect.left - (HEADING_HANDLE_GAP - HANDLE_OFFSET), rect.top)
  }
  return rect
}

/** 一律贴左上角：left / left-start 来回切换会让手柄上下跳 */
export function weftBlockHandlePlacement(_ctx: DeriveContext): Placement {
  return 'left-start'
}

/** Crepe 重建后会留下没有按钮的空壳手柄：它永远不会被定位，留着只会让「当前手柄」选错 */
export function pruneOrphanBlockHandles(root: ParentNode) {
  root.querySelectorAll<HTMLElement>('.milkdown-block-handle').forEach((handle) => {
    if (!handle.querySelector('.operation-item')) handle.remove()
  })
}

/** 禁止 flip 到右侧（表格旁手柄翻到右边是常见投诉）；shift 保证窄窗口不把手柄挤出可视区 */
export const weftBlockHandleFloating = {
  middleware: [
    offset(HANDLE_OFFSET),
    flip({ fallbackPlacements: ['left-start', 'left'] }),
    shift({ padding: 8 }),
  ],
}

/**
 * 顶层块元素 → 该块在文档中的起始位置。
 * posAtDOM(el, 0) 会落到块内容起点（depth 1），直接拿来插块会拆开段落；
 * 这里优先按 nodeDOM 身份逐块比对，取不到时再退回 posAtDOM 并向上找到块边界。
 */
export function blockPositionOf(view: EditorView, el: HTMLElement): number | null {
  let cur: HTMLElement | null = el
  while (cur && cur.parentElement !== view.dom) cur = cur.parentElement
  // 按文档子节点顺序用 nodeDOM 身份比对：view.dom 里还可能混入
  // ProseMirror-widget 等非块子节点（它们同样带 pmViewDesc），
  // 直接对 view.dom.children 取索引会整体偏移一格，把块解析成下一个块。
  let pos = 0
  for (let i = 0; i < view.state.doc.childCount; i += 1) {
    const dom = view.nodeDOM(pos) as HTMLElement | null
    if (dom && (dom === cur || dom.contains(el))) return pos
    pos += view.state.doc.child(i).nodeSize
  }
  try {
    const hit = view.posAtDOM(el, 0)
    const $hit = view.state.doc.resolve(hit)
    return $hit.depth > 0 ? $hit.before($hit.depth) : hit
  } catch {
    return null
  }
}

/**
 * 顶层块元素 → 文档位置，只认 DOM 身份，不做 posAtDOM 兜底。
 * 拖拽搬块必须用它：兜底路径可能解析到文档开头，把首个标题当成源块搬走。
 */
export function blockPosByIdentity(view: EditorView, el: HTMLElement): number | null {
  let cur: HTMLElement | null = el
  while (cur && cur.parentElement !== view.dom) cur = cur.parentElement
  if (!cur) return null
  let pos = 0
  for (let i = 0; i < view.state.doc.childCount; i += 1) {
    const dom = view.nodeDOM(pos) as HTMLElement | null
    if (dom && (dom === cur || dom.contains(cur))) return pos
    pos += view.state.doc.child(i).nodeSize
  }
  return null
}

/**
 * BlockService 监听的是 pointermove（不是 mousemove），且只处理 view.dom 内的事件。
 * 指针停在左侧留白里时用合成事件把它“推”到当前高度的块上。
 * 不能冒泡：否则会再次进入我们自己的拖拽处理，把拖影挪到编辑区中线。
 */
export function nudgeBlockHandle(view: EditorView, clientX: number, clientY: number) {
  const rect = view.dom.getBoundingClientRect()
  view.dom.dispatchEvent(
    new PointerEvent('pointermove', {
      bubbles: false,
      cancelable: true,
      clientX: clientX >= rect.left && clientX <= rect.right ? clientX : rect.left + rect.width / 2,
      clientY,
    })
  )
}
