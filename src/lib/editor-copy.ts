import { Transaction as CMTransaction } from '@codemirror/state'
import { EditorView as CMView } from '@codemirror/view'
import {
  getEditorSelectPointer,
  consumeCmCrossBlockDragEnded,
  consumeProseCrossBlockDragEnded,
  isAnyCrossBlockDrag,
  isCmCrossBlockDrag,
  isEditorPointerSelecting,
  isProseCrossBlockDrag,
} from './selection-guard'
import type { Node as ProseNode } from '@milkdown/kit/prose/model'
import { TextSelection } from '@milkdown/kit/prose/state'
import type { EditorView as ProseView } from '@milkdown/kit/prose/view'
import { clearAllCodeBlockOverlays, clearCodeBlockOverlay } from './code-block-selection-overlay'

/** 镜像进 CodeMirror 时打上标记，milkdown 的 forwardUpdate 看到后不再写回正文。 */
function beginCmMirror() {
  const g = globalThis as { __weftMirrorCm?: number }
  g.__weftMirrorCm = (g.__weftMirrorCm ?? 0) + 1
}

function endCmMirror() {
  const g = globalThis as { __weftMirrorCm?: number }
  g.__weftMirrorCm = Math.max(0, (g.__weftMirrorCm ?? 1) - 1)
}

function dispatchMirroredCmSelection(cm: CMView, anchor: number, head: number) {
  const max = cm.state.doc.length
  const a = Math.max(0, Math.min(max, anchor))
  const h = Math.max(0, Math.min(max, head))
  const main = cm.state.selection.main
  if (main.anchor === a && main.head === h) return
  beginCmMirror()
  try {
    cm.dispatch({
      selection: { anchor: a, head: h },
      annotations: CMTransaction.addToHistory.of(false),
    })
  } catch {
    /* 选区越界就丢掉这一次，不能让异常把编辑器打进死循环 */
  } finally {
    endCmMirror()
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

function codeBlockDom(view: ProseView, pos: number): HTMLElement | null {
  try {
    const dom = view.nodeDOM(pos)
    if (!(dom instanceof HTMLElement)) return null
    return dom.closest('.milkdown-code-block') as HTMLElement | null
  } catch {
    return null
  }
}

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

function liveCodeBlockText(view: ProseView, block: HTMLElement, fallback: string): string {
  const cm = cmView(block)
  return cm ? cm.state.doc.toString() : fallback
}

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

function leafText(node: ProseNode, view?: ProseView, host?: HTMLElement): string {
  if (node.type.name === 'code_block') {
    if (view && host) {
      for (const el of host.querySelectorAll('.milkdown-code-block')) {
        if (!(el instanceof HTMLElement)) continue
        const base = codeBlockPos(view, el)
        if (base == null) continue
        const at = view.state.doc.nodeAt(base - 1)
        if (at === node || at?.eq(node)) {
          return liveCodeBlockText(view, el, node.textContent)
        }
      }
    }
    return node.textContent
  }
  if (node.type.name === 'hard_break') return '\n'
  if (node.type.isBlock) return '\n'
  return ''
}

export function copyTextForRange(
  doc: ProseNode,
  from: number,
  to: number,
  view?: ProseView,
  host?: HTMLElement
) {
  try {
    const size = doc.content.size
    const lo = Math.max(0, Math.min(size, Math.min(from, to)))
    const hi = Math.max(0, Math.min(size, Math.max(from, to)))
    const { from: a, to: b } = expandRange(doc, lo, hi)
    const start = Math.max(0, Math.min(size, Math.min(a, b)))
    const end = Math.max(0, Math.min(size, Math.max(a, b)))
    return doc
      .textBetween(start, end, '\n\n', (node) => leafText(node, view, host))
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

export function gatherLiveCopyText(view: ProseView, host: HTMLElement) {
  const parts: { pos: number; text: string }[] = []
  const { from, to, empty } = view.state.selection
  if (!empty) {
    parts.push({
      pos: from,
      text: copyTextForRange(view.state.doc, from, to, view, host),
    })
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

/** @deprecated 使用 gatherLiveCopyText */
export function buildUnifiedCopyText(view: ProseView, host: HTMLElement) {
  return gatherLiveCopyText(view, host)
}

export function attachUnifiedCopy(
  host: HTMLElement,
  getView: () => ProseView | null,
  options: { editable: () => boolean }
) {
  const onCopy = (event: ClipboardEvent) => {
    if (!options.editable()) return
  if (!host.contains(event.target as Node)) return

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

    const view = getView()
    if (!view || view.state.selection.empty) return
    const text = gatherLiveCopyText(view, host)
    if (!text) return
    event.clipboardData?.setData('text/plain', text)
    event.preventDefault()
  }

  const onCut = (event: ClipboardEvent) => {
    if (!options.editable()) return
    if (!host.contains(event.target as Node)) return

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

    const view = getView()
    if (!view || view.state.selection.empty) return
    const text = gatherLiveCopyText(view, host)
    if (!text) return
    event.clipboardData?.setData('text/plain', text)
    event.preventDefault()
    view.dispatch(view.state.tr.deleteSelection())
    host.querySelectorAll('.milkdown-code-block').forEach((block) => {
      const inner = cmView(block)
      if (!inner) return
      const { from: a, to: b } = inner.state.selection.main
      if (a === b) return
      inner.dispatch({ changes: { from: a, to: b, insert: '' } })
    })
  }

  // 冒泡阶段接管：不抢 ProseMirror / CodeMirror 的选区与默认复制，仅在确有选区时写剪贴板
  host.addEventListener('copy', onCopy)
  host.addEventListener('cut', onCut)
  return () => {
    host.removeEventListener('copy', onCopy)
    host.removeEventListener('cut', onCut)
  }
}

function cmOffsetAtPointer(cm: CMView, x: number, y: number): number | null {
  try {
    // posAtCoords 只接受 { x, y }：早先连传三次 side:-1 / side:1 / 无 side 是无效写法，
    // 三次调用完全等价（side 会被忽略），留下第一次即可。
    return cm.posAtCoords({ x, y }) ?? null
  } catch {
    return null
  }
}

function pointerInBlock(block: HTMLElement) {
  const ptr = getEditorSelectPointer()
  if (!ptr) return false
  const rect = block.getBoundingClientRect()
  const inRect =
    ptr.x >= rect.left &&
    ptr.x <= rect.right &&
    ptr.y >= rect.top &&
    ptr.y <= rect.bottom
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
  if (cm) return cmOffsetAtPointer(cm, x, y)
  return previewOffsetAtPointer(block, text, x, y)
}

function blockInVerticalSweep(
  view: ProseView,
  block: HTMLElement,
  ptr: { x: number; y: number }
) {
  try {
    const anchorCoords = view.coordsAtPos(view.state.selection.anchor)
    if (!anchorCoords) return pointerInBlock(block)
    const blockRect = block.getBoundingClientRect()
    const top = Math.min(anchorCoords.top, ptr.y)
    const bottom = Math.max(anchorCoords.bottom, ptr.y)
    return blockRect.bottom >= top - 2 && blockRect.top <= bottom + 2
  } catch {
    return pointerInBlock(block)
  }
}

function selectionEngagesCodeBlock(
  view: ProseView,
  pos: number,
  nodeSize: number,
  block: HTMLElement,
  cm: CMView | null,
  focusedCm: CMView | null
) {
  if (cm && cm === focusedCm && cm.hasFocus && !isAnyCrossBlockDrag()) return false

  const { anchor, head, from, to, empty } = view.state.selection
  const contentFrom = pos + 1
  const contentTo = pos + nodeSize - 1
  const ptr = getEditorSelectPointer()

  if (empty) {
    return !!(isEditorPointerSelecting() && ptr && pointerInBlock(block))
  }

  const lo = Math.min(from, to)
  const hi = Math.max(from, to)
  if (lo < contentTo && hi > contentFrom) return true

  const aLo = Math.min(anchor, head)
  const aHi = Math.max(anchor, head)
  if (aLo < contentTo && aHi > contentFrom) return true

  if (isAnyCrossBlockDrag() && ptr) {
    if (blockInVerticalSweep(view, block, ptr)) return true
    return pointerInBlock(block)
  }

  if (!isEditorPointerSelecting() || !ptr) return false
  return pointerInBlock(block)
}

function clearPreviewRangeHighlight(block: HTMLElement) {
  block.querySelectorAll('.weft-sel-mark').forEach((mark) => {
    const parent = mark.parentNode
    if (!parent) return
    parent.replaceChild(document.createTextNode(mark.textContent || ''), mark)
    parent.normalize()
  })
}

function applyPreviewRangeHighlight(
  block: HTMLElement,
  from: number,
  to: number,
  text: string
) {
  if (from >= to) {
    clearPreviewRangeHighlight(block)
    return
  }
  const el =
    block.querySelector<HTMLElement>('.weft-code-preview code') ??
    block.querySelector<HTMLElement>('.milkdown-code-block-placeholder code') ??
    block.querySelector<HTMLElement>('.preview-panel code')
  if (!el) return
  const raw = text || el.textContent || ''
  if (from >= raw.length) return
  const a = Math.max(0, Math.min(raw.length, from))
  const b = Math.max(a, Math.min(raw.length, to))
  clearPreviewRangeHighlight(block)
  if (el.querySelector('.hljs, span[class]')) return
  const before = raw.slice(0, a)
  const mid = raw.slice(a, b)
  const after = raw.slice(b)
  el.textContent = ''
  if (before) el.append(document.createTextNode(before))
  if (mid) {
    const mark = document.createElement('span')
    mark.className = 'weft-sel-mark'
    mark.textContent = mid
    el.append(mark)
  }
  if (after) el.append(document.createTextNode(after))
}

let storedCmDragAnchorDoc: number | null = null
let storedCmDragOriginBlock: HTMLElement | null = null

function pointerInProseOutsideCodeBlock(host: HTMLElement, ptr: { x: number; y: number }) {
  const hit = document.elementFromPoint(ptr.x, ptr.y)
  if (!(hit instanceof Element) || !host.contains(hit)) return false
  if (hit.closest('.milkdown-code-block .codemirror-host, .milkdown-code-block .cm-editor')) {
    return false
  }
  return !!hit.closest('.ProseMirror')
}

function ensureCmDragAnchor(view: ProseView, host: HTMLElement) {
  if (!isCmCrossBlockDrag() || storedCmDragAnchorDoc != null) return
  const cm = focusedCodeMirror(host)
  if (!cm) return
  const block = cm.dom.closest('.milkdown-code-block')
  if (!(block instanceof HTMLElement)) return
  const base = codeBlockPos(view, block)
  if (base == null) return
  const main = cm.state.selection.main
  storedCmDragAnchorDoc = base + Math.min(main.anchor, main.head)
  storedCmDragOriginBlock = block
}

/**
 * 仅「代码块内起手 → 拖到正文」：把 PM head 拉到指针，块外用原生高亮。
 * 外→内拖选走浮层，拖的过程中不改 PM（避免回退）。
 */
export function refreshCrossBlockSelectionHead(view: ProseView, host: HTMLElement) {
  if (!isCmCrossBlockDrag()) return
  const ptr = getEditorSelectPointer()
  if (!ptr) return
  ensureCmDragAnchor(view, host)

  const inProse = pointerInProseOutsideCodeBlock(host, ptr)
  const hit = document.elementFromPoint(ptr.x, ptr.y)
  const ptrBlock =
    hit instanceof Element ? (hit.closest('.milkdown-code-block') as HTMLElement | null) : null
  const leftOrigin =
    storedCmDragOriginBlock && ptrBlock && ptrBlock !== storedCmDragOriginBlock
  if (!inProse && !leftOrigin) return

  const head = docPosAtPointer(view, host, ptr)
  if (head == null) return
  const anchor = storedCmDragAnchorDoc ?? view.state.selection.anchor
  const { head: curHead } = view.state.selection
  if (curHead === head && view.state.selection.anchor === anchor) return
  if (inProse) {
    const active = document.activeElement
    if (active?.closest?.('.milkdown-code-block .cm-editor')) {
      view.focus()
    }
  }
  dispatchTextSelection(view, anchor, head)
}

function findBlockAtPointer(host: HTMLElement, ptr: { x: number; y: number }) {
  let block: HTMLElement | null = null
  const hit = document.elementFromPoint(ptr.x, ptr.y)
  if (hit instanceof Element) {
    const found = hit.closest('.milkdown-code-block')
    if (found instanceof HTMLElement && host.contains(found)) block = found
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

/**
 * 正文跨块拖选结束：按指针落点写回 head（复制 / 后续同步用）。
 */
export function finalizeProseCrossBlockSelection(view: ProseView, host: HTMLElement) {
  const wasProse = consumeProseCrossBlockDragEnded()
  const wasCm = consumeCmCrossBlockDragEnded()
  clearAllCodeBlockOverlays(host)
  const ptr = getEditorSelectPointer()
  if (!wasProse && !wasCm) return
  if (!ptr) {
    storedCmDragAnchorDoc = null
    storedCmDragOriginBlock = null
    return
  }
  if (wasCm) ensureCmDragAnchor(view, host)
  const { empty } = view.state.selection
  if (empty && !wasCm) {
    storedCmDragAnchorDoc = null
    storedCmDragOriginBlock = null
    return
  }
  const anchor =
    wasCm && storedCmDragAnchorDoc != null ? storedCmDragAnchorDoc : view.state.selection.anchor
  const head = docPosAtPointer(view, host, ptr)
  storedCmDragAnchorDoc = null
  storedCmDragOriginBlock = null
  if (head == null || head === anchor) {
    syncCodeBlocksInSelection(view, host)
    return
  }
  if (head !== view.state.selection.head || view.state.selection.anchor !== anchor) {
    dispatchTextSelection(view, anchor, head)
  }
  syncCodeBlocksInSelection(view, host)
}

/** @deprecated 用 finalizeProseCrossBlockSelection */
export function extendProseSelectionOverCodeBlock(view: ProseView, host: HTMLElement) {
  finalizeProseCrossBlockSelection(view, host)
}

function mirrorCodeBlockSelection(
  view: ProseView,
  node: ProseNode,
  pos: number,
  block: HTMLElement,
  cm?: CMView | null
): { cmFrom: number; cmTo: number } | null {
  const contentFrom = pos + 1
  const contentTo = pos + node.nodeSize - 1
  const anchor = view.state.selection.anchor
  const head = view.state.selection.head
  const textLen = node.textContent.length
  const pmToCm = (docPos: number) =>
    Math.max(0, Math.min(textLen, docPos - contentFrom))

  const ptr = getEditorSelectPointer()
  if (isEditorPointerSelecting() && ptr && isAnyCrossBlockDrag()) {
    const blockRect = block.getBoundingClientRect()
    const inBlock = pointerInBlock(block)
    const at = inBlock
      ? offsetAtPointerInBlock(block, node.textContent, ptr.x, ptr.y, cm ?? null)
      : null
    if (anchor < contentFrom) {
      if (at != null) return { cmFrom: 0, cmTo: Math.max(0, at) }
      if (blockInVerticalSweep(view, block, ptr) && ptr.y > blockRect.bottom)
        return { cmFrom: 0, cmTo: textLen }
    }
    if (anchor > contentTo) {
      if (at != null) return { cmFrom: Math.min(textLen, at), cmTo: textLen }
      if (blockInVerticalSweep(view, block, ptr) && ptr.y < blockRect.top)
        return { cmFrom: 0, cmTo: textLen }
    }
    if (anchor >= contentFrom && anchor <= contentTo && !inBlock && head > contentTo) {
      const cmA = pmToCm(anchor)
      return { cmFrom: cmA, cmTo: textLen }
    }
    if (anchor >= contentFrom && anchor <= contentTo && !inBlock && head < contentFrom) {
      const cmA = pmToCm(anchor)
      return { cmFrom: 0, cmTo: cmA }
    }
    if (inBlock && at != null) {
      if (anchor < contentFrom) {
        return { cmFrom: 0, cmTo: Math.max(0, at) }
      }
      if (anchor > contentTo) {
        return { cmFrom: Math.min(textLen, at), cmTo: textLen }
      }
      if (anchor >= contentFrom && anchor <= contentTo) {
        const cmA = pmToCm(anchor)
        return { cmFrom: Math.min(cmA, at), cmTo: Math.max(cmA, at) }
      }
    }
  }

  const selLo = Math.min(anchor, head)
  const selHi = Math.max(anchor, head)
  const hitLo = Math.max(selLo, contentFrom)
  const hitHi = Math.min(selHi, contentTo)
  if (hitLo >= hitHi) return null
  return { cmFrom: hitLo - contentFrom, cmTo: hitHi - contentFrom }
}

let syncingBlocks = false

/** 正文选区覆盖到的代码块：标记 + 失焦 CM 内画出与复制一致的局部选区 */
export function syncCodeBlocksInSelection(view: ProseView, host: HTMLElement) {
  if (syncingBlocks) return
  syncingBlocks = true
  try {
    syncCodeBlocksInSelectionNow(view, host)
  } catch {
    /* 单次同步失败不能把选区更新打成死循环 */
  } finally {
    syncingBlocks = false
  }
}

function syncCodeBlocksInSelectionNow(view: ProseView, host: HTMLElement) {
  const active = document.activeElement
  const focusedCmRoot = active?.closest?.('.cm-editor')
  const focusedCm =
    focusedCmRoot instanceof HTMLElement && host.contains(focusedCmRoot)
      ? CMView.findFromDOM(focusedCmRoot)
      : null

  const inRange = new Set<HTMLElement>()
  const { from, to, empty } = view.state.selection

  if (empty && !isEditorPointerSelecting()) {
    clearAllCodeBlockOverlays(host)
    host.querySelectorAll('.milkdown-code-block.weft-range-sel').forEach((el) => {
      el.classList.remove('weft-range-sel')
      if (el instanceof HTMLElement) {
        clearPreviewRangeHighlight(el)
        const cm = cmView(el)
        if (cm && cm !== focusedCm) {
          const main = cm.state.selection.main
          if (main.from !== main.to) {
            dispatchMirroredCmSelection(cm, main.from, main.from)
          }
        }
      }
    })
    clearInactiveCodeBlockSelections(host, focusedCm)
    storedCmDragAnchorDoc = null
    storedCmDragOriginBlock = null
    return
  }

  const applyMirror = (node: ProseNode, pos: number, block: HTMLElement) => {
    const cm = cmView(block)
    const contentFrom = pos + 1
    const contentTo = pos + node.nodeSize - 1
    const { anchor, head } = view.state.selection
    const pmEdgeDrag =
      isEditorPointerSelecting() &&
      (anchor < contentFrom || anchor > contentTo || head < contentFrom || head > contentTo)
    if (
      isCmCrossBlockDrag() &&
      cm === focusedCm &&
      pointerInBlock(block) &&
      block === storedCmDragOriginBlock
    )
      return
    // 块内正在编辑：不要镜像 PM 选区进 CM（会 dispatch 无历史 selection，扰乱块内撤销）
    // cm 来自 cmView(block)，块未挂载时为 null；focusedCm 在焦点落在正文时也是 null，
    // 两边同为 null 会让 cm === focusedCm 成立，接着访问 cm.hasFocus 就抛异常
    // （外层 try/catch 会吞掉，表现为整次选区同步被静默中断）。先判 cm 存在。
    if (cm && cm === focusedCm && cm.hasFocus && !isAnyCrossBlockDrag()) return
    if (
      cm === focusedCm &&
      !pmEdgeDrag &&
      !pointerInBlock(block) &&
      !isAnyCrossBlockDrag()
    )
      return
    if (cm && isProseCrossBlockDrag() && pointerInBlock(block)) {
      cm.dom.blur()
    }
    const span = mirrorCodeBlockSelection(view, node, pos, block, cm)
    if (!span || span.cmFrom >= span.cmTo) {
      clearPreviewRangeHighlight(block)
      clearCodeBlockOverlay(block)
      return
    }

    clearCodeBlockOverlay(block)
    if (cm) {
      const { from: af, to: at } = cm.state.selection.main
      if (af !== span.cmFrom || at !== span.cmTo) {
        dispatchMirroredCmSelection(cm, span.cmFrom, span.cmTo)
      }
    } else {
      applyPreviewRangeHighlight(block, span.cmFrom, span.cmTo, node.textContent)
    }
  }

  if (!empty || isEditorPointerSelecting()) {
    host.querySelectorAll('.milkdown-code-block').forEach((el) => {
      if (!(el instanceof HTMLElement)) return
      const base = codeBlockPos(view, el)
      if (base == null) return
      const pos = base - 1
      const node = view.state.doc.nodeAt(pos)
      if (!node || node.type.name !== 'code_block') return
      const cm = cmView(el)
      if (!selectionEngagesCodeBlock(view, pos, node.nodeSize, el, cm, focusedCm)) return
      inRange.add(el)
      el.classList.add('weft-range-sel')
      applyMirror(node, pos, el)
    })
  }

  host.querySelectorAll('.milkdown-code-block.weft-range-sel').forEach((el) => {
    if (!(el instanceof HTMLElement) || inRange.has(el)) return
    el.classList.remove('weft-range-sel')
    clearPreviewRangeHighlight(el)
    clearCodeBlockOverlay(el)
    const cm = cmView(el)
    if (!cm || cm === focusedCm || cm.hasFocus) return
    const main = cm.state.selection.main
    if (main.from === main.to) return
    dispatchMirroredCmSelection(cm, main.from, main.from)
  })

  if (empty) {
    clearAllCodeBlockOverlays(host)
    clearInactiveCodeBlockSelections(host, focusedCm)
  }

  if (!isEditorPointerSelecting() && !isAnyCrossBlockDrag()) {
    clearAllCodeBlockOverlays(host)
  }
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

export function attachSourceCopy(host: HTMLElement, getView: () => CMView | null) {
  const pickText = (view: CMView) => {
    const { from, to } = view.state.selection.main
    return from === to ? view.state.doc.lineAt(from).text : view.state.sliceDoc(from, to)
  }
  const onCopy = (event: ClipboardEvent) => {
    const view = getView()
    if (!view?.hasFocus) return
    const text = pickText(view)
    if (!text) return
    event.clipboardData?.setData('text/plain', text)
    event.preventDefault()
    event.stopPropagation()
  }
  const onCut = (event: ClipboardEvent) => {
    const view = getView()
    if (!view?.hasFocus) return
    const text = pickText(view)
    if (!text) return
    const { from, to } = view.state.selection.main
    event.clipboardData?.setData('text/plain', text)
    event.preventDefault()
    event.stopPropagation()
    if (from !== to) view.dispatch({ changes: { from, to, insert: '' } })
  }
  host.addEventListener('copy', onCopy)
  host.addEventListener('cut', onCut)
  return () => {
    host.removeEventListener('copy', onCopy)
    host.removeEventListener('cut', onCut)
  }
}