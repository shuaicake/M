import { Plugin, PluginKey, TextSelection } from '@milkdown/kit/prose/state'
import { Decoration, DecorationSet } from '@milkdown/kit/prose/view'
import type { Node as ProseNode } from '@milkdown/kit/prose/model'
import type { EditorState } from '@milkdown/kit/prose/state'

export const headingFoldKey = new PluginKey<number[]>('weft-heading-fold')
const FOLD_STORE_KEY = 'weft:folded-headings'

interface HeadingRef {
  pos: number
  key: string
}

function collectHeadingRefs(doc: ProseNode): HeadingRef[] {
  const counts = new Map<string, number>()
  const refs: HeadingRef[] = []
  doc.descendants((node, pos) => {
    if (node.type.name !== 'heading') return
    const level = node.attrs.level as number
    const base = `${level}:${node.textContent.trim()}`
    const count = (counts.get(base) ?? 0) + 1
    counts.set(base, count)
    refs.push({ pos, key: `${base}#${count}` })
  })
  return refs
}

function loadFoldKeys(path: string): string[] {
  try {
    const raw = localStorage.getItem(FOLD_STORE_KEY)
    const all = raw ? JSON.parse(raw) : null
    return all && Array.isArray(all[path]) ? (all[path] as string[]) : []
  } catch {
    return []
  }
}

function saveFoldKeys(path: string, keys: string[]) {
  try {
    const raw = localStorage.getItem(FOLD_STORE_KEY)
    const all = raw ? JSON.parse(raw) : {}
    if (keys.length) all[path] = keys
    else delete all[path]
    localStorage.setItem(FOLD_STORE_KEY, JSON.stringify(all))
  } catch {}
}

function keysForPositions(doc: ProseNode, positions: number[]): string[] {
  const set = new Set(positions)
  return collectHeadingRefs(doc)
    .filter((ref) => set.has(ref.pos))
    .map((ref) => ref.key)
}

function positionsForKeys(doc: ProseNode, keys: string[]): number[] {
  if (!keys.length) return []
  const wanted = new Set(keys)
  return collectHeadingRefs(doc)
    .filter((ref) => wanted.has(ref.key))
    .map((ref) => ref.pos)
}

/** 折叠范围：标题之后、下一个同级或更高级标题之前 */
function foldRange(state: EditorState, pos: number) {
  const node = state.doc.nodeAt(pos)
  if (!node || node.type.name !== 'heading') return null
  const level = node.attrs.level as number
  const $pos = state.doc.resolve(pos)
  const parent = $pos.parent
  const items: Array<{ from: number; to: number }> = []
  let offset = pos + node.nodeSize
  for (let i = $pos.index() + 1; i < parent.childCount; i++) {
    const child = parent.child(i)
    if (child.type.name === 'heading' && (child.attrs.level as number) <= level) break
    items.push({ from: offset, to: offset + child.nodeSize })
    offset += child.nodeSize
  }
  return { from: pos + node.nodeSize, to: offset, items }
}

function createToggleButton(collapsed: boolean, onToggle: () => void) {
  const button = document.createElement('button')
  button.type = 'button'
  button.className = `weft-fold-toggle${collapsed ? ' is-collapsed' : ''}`
  button.title = collapsed ? '展开' : '收起'
  button.setAttribute('aria-label', button.title)
  button.innerHTML =
    '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"/></svg>'
  button.addEventListener('mousedown', (event) => event.preventDefault())
  button.addEventListener('click', (event) => {
    event.preventDefault()
    event.stopPropagation()
    onToggle()
  })
  return button
}

/** 已收起的标题整节范围（含标题本身）；未收起返回 null */
export function collapsedHeadingRange(state: EditorState, pos: number) {
  const collapsed = headingFoldKey.getState(state) ?? []
  if (!collapsed.includes(pos)) return null
  const node = state.doc.nodeAt(pos)
  if (!node || node.type.name !== 'heading') return null
  const range = foldRange(state, pos)
  return range ? { from: pos, to: range.to } : null
}

/** 标题整节折叠（飞书式）：标题左侧小箭头，按同级/更高级标题切分 */
export function createHeadingFoldPlugin(path: string) {
  return new Plugin<number[]>({
    key: headingFoldKey,
    state: {
      init: (_config, state) => positionsForKeys(state.doc, loadFoldKeys(path)),      apply(tr, value, _oldState, newState) {
        let next = value.map((pos) => tr.mapping.mapResult(pos, 1).pos)
        const meta = tr.getMeta(headingFoldKey) as
          | number
          | { pos: number; collapsed?: boolean }
          | { set: number[] }
          | undefined
        let changed = false
        if (meta && typeof meta === 'object' && Array.isArray((meta as { set?: number[] }).set)) {
          next = [...(meta as { set: number[] }).set]
          changed = true
        } else if (typeof meta === 'number') {
          next = next.includes(meta) ? next.filter((pos) => pos !== meta) : [...next, meta]
          changed = true
        } else if (meta && typeof meta === 'object') {
          const target = meta as { pos: number; collapsed?: boolean }
          const has = next.includes(target.pos)
          if (target.collapsed === false) next = next.filter((pos) => pos !== target.pos)
          else if (!target.collapsed) next = has ? next.filter((pos) => pos !== target.pos) : [...next, target.pos]
          else if (!has) next = [...next, target.pos]
          changed = true
        }
        next = next.filter((pos) => newState.doc.nodeAt(pos)?.type.name === 'heading')
        if (changed) saveFoldKeys(path, keysForPositions(newState.doc, next))
        return next
      },
    },
    props: {
      decorations(state) {
        const collapsed = headingFoldKey.getState(state) ?? []
        const decos: Decoration[] = []
        if (collapsed.length) {
          for (const pos of collapsed) {
          const node = state.doc.nodeAt(pos)
          if (!node || node.type.name !== 'heading') continue
          const range = foldRange(state, pos)
          if (!range) continue
          decos.push(
            Decoration.node(pos, pos + node.nodeSize, { class: 'weft-heading-collapsed' }),
          )
          if (range.items.length) {
            for (const item of range.items) {
              decos.push(Decoration.node(item.from, item.to, { class: 'weft-folded' }))
            }
          }
          }
        }
        // 箭头挂在每个标题开头；折叠状态由按钮自身 class 表现
        state.doc.descendants((node, pos) => {
          if (node.type.name !== 'heading') return
          const isCollapsed = collapsed.includes(pos)
          decos.push(
            Decoration.widget(
              pos + 1,
              (view) =>
                createToggleButton(isCollapsed, () => {
                  const { state: current } = view
                  const heading = current.doc.nodeAt(pos)
                  if (!heading) return
                  const willCollapse = !(headingFoldKey.getState(current) ?? []).includes(pos)
                  let tr = current.tr.setMeta(headingFoldKey, pos)
                  if (willCollapse) {
                    const range = foldRange(current, pos)
                    if (range) {
                      const sel = current.selection
                      if (sel.from >= range.from && sel.from <= range.to) {
                        tr = tr.setSelection(
                          TextSelection.near(current.doc.resolve(pos + heading.nodeSize - 1), -1),
                        )
                      }
                    }
                  }
                  view.dispatch(tr)
                }),
              { side: -1, key: `weft-fold-${pos}-${isCollapsed}` },
            ),
          )
        })
        return DecorationSet.create(state.doc, decos)
      },
    },
    view(view) {
      // Milkdown 建 state 时正文可能还没填进来，挂载后补一次持久化恢复
      let cancelled = false
      const restore = () => {
        if (cancelled) return
        const keys = loadFoldKeys(path)
        if (!keys.length) return
        const positions = positionsForKeys(view.state.doc, keys)
        const current = headingFoldKey.getState(view.state) ?? []
        const missing = positions.filter((pos) => !current.includes(pos))
        if (!missing.length) return
        const tr = missing.reduce((acc, pos) => acc.setMeta(headingFoldKey, pos), view.state.tr)
        view.dispatch(tr)
      }
      const timer = window.setTimeout(restore, 260)
      return {
        destroy() {
          cancelled = true
          window.clearTimeout(timer)
        },
      }
    },
  })
}
