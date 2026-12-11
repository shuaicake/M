import { Plugin, PluginKey } from '@milkdown/kit/prose/state'
import { Decoration, DecorationSet } from '@milkdown/kit/prose/view'
import type { Node as ProseNode } from '@milkdown/kit/prose/model'

export const codeFoldKey = new PluginKey<number[]>('weft-code-fold')
const FOLD_STORE_KEY = 'weft:folded-code'

interface CodeRef {
  pos: number
  key: string
}

function collectCodeRefs(doc: ProseNode): CodeRef[] {
  const counts = new Map<string, number>()
  const refs: CodeRef[] = []
  doc.descendants((node, pos) => {
    if (node.type.name !== 'code_block') return
    const language = String(node.attrs.language ?? '')
    const base = `${language}|${node.textContent.slice(0, 80)}`
    const count = (counts.get(base) ?? 0) + 1
    counts.set(base, count)
    refs.push({ pos, key: `${base}#${count}` })
  })
  return refs
}

function loadKeys(path: string): string[] {
  try {
    const raw = localStorage.getItem(FOLD_STORE_KEY)
    const all = raw ? JSON.parse(raw) : null
    return all && Array.isArray(all[path]) ? (all[path] as string[]) : []
  } catch {
    return []
  }
}

function saveKeys(path: string, keys: string[]) {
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
  return collectCodeRefs(doc)
    .filter((ref) => set.has(ref.pos))
    .map((ref) => ref.key)
}

function positionsForKeys(doc: ProseNode, keys: string[]): number[] {
  if (!keys.length) return []
  const wanted = new Set(keys)
  return collectCodeRefs(doc)
    .filter((ref) => wanted.has(ref.key))
    .map((ref) => ref.pos)
}

/** 代码块折叠：只保留语言/复制工具条，隐藏下方代码区域 */
export function createCodeFoldPlugin(path: string) {
  return new Plugin<number[]>({
    key: codeFoldKey,
    state: {
      init: (_config, state) => positionsForKeys(state.doc, loadKeys(path)),
      apply(tr, value, _oldState, newState) {
        let next = value.map((pos) => tr.mapping.mapResult(pos, 1).pos)
        const meta = tr.getMeta(codeFoldKey) as number | { pos: number; collapsed?: boolean } | undefined
        let changed = false
        if (typeof meta === 'number') {
          next = next.includes(meta) ? next.filter((pos) => pos !== meta) : [...next, meta]
          changed = true
        } else if (meta && typeof meta === 'object') {
          const has = next.includes(meta.pos)
          if (meta.collapsed === false) next = next.filter((pos) => pos !== meta.pos)
          else if (!meta.collapsed) next = has ? next.filter((pos) => pos !== meta.pos) : [...next, meta.pos]
          else if (!has) next = [...next, meta.pos]
          changed = true
        }
        next = next.filter((pos) => newState.doc.nodeAt(pos)?.type.name === 'code_block')
        if (changed) saveKeys(path, keysForPositions(newState.doc, next))
        return next
      },
    },
    props: {
      decorations(state) {
        const collapsed = codeFoldKey.getState(state) ?? []
        if (!collapsed.length) return null
        const decos: Decoration[] = []
        for (const pos of collapsed) {
          const node = state.doc.nodeAt(pos)
          if (!node || node.type.name !== 'code_block') continue
          decos.push(Decoration.node(pos, pos + node.nodeSize, { class: 'weft-code-collapsed' }))
        }
        return DecorationSet.create(state.doc, decos)
      },
    },
    view(view) {
      let cancelled = false
      const restore = () => {
        if (cancelled) return
        const keys = loadKeys(path)
        if (!keys.length) return
        const positions = positionsForKeys(view.state.doc, keys)
        const current = codeFoldKey.getState(view.state) ?? []
        const missing = positions.filter((pos) => !current.includes(pos))
        if (!missing.length) return
        const tr = missing.reduce((acc, pos) => acc.setMeta(codeFoldKey, pos), view.state.tr)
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

export function setCodeCollapsedMeta(
  tr: import('@milkdown/kit/prose/state').Transaction,
  pos: number,
  collapsed: boolean,
) {
  return tr.setMeta(codeFoldKey, { pos, collapsed })
}
