/**
 * 拖选期间暂停 replaceAll / 分屏滚动联动，避免选区闪灭（PM + CM 嵌套时的常见坑）。
 */

const EDITOR_SEL =
  '.ProseMirror, .cm-editor, .cm-content, .source-editor, .milkdown-code-block'

let pointerSelecting = false
let guardInstalled = false
const selectionEndListeners = new Set<() => void>()
const selectionDragListeners = new Set<() => void>()
/** 主键拖选过程中的最新指针位置（用于外→代码块内局部高亮） */
let lastSelectPointer: { x: number; y: number } | null = null
/** 拖选起点在正文 PM，而非代码块内 CM（外→内跨块选区） */
let pmCrossBlockDrag = false
let proseCrossBlockDragEnded = false
/** 拖选起点在代码块 CM（内→外跨块选区） */
let cmCrossBlockDrag = false
let cmCrossBlockDragEnded = false
let dragPointerStart: { x: number; y: number } | null = null
let crossDragMoved = false

const CROSS_DRAG_MOVE_PX = 5

export function getEditorSelectPointer() {
  return lastSelectPointer
}

function inEditorTarget(target: EventTarget | null) {
  if (!(target instanceof Element)) return false
  return !!target.closest(EDITOR_SEL)
}

/** 仅在选择文字区域按下才算拖选；滚动条 / 行号槽不算 */
function isEditorTextPointerTarget(target: Element) {
  if (target.closest('.cm-line, .cm-content')) return true
  if (target.closest('.ProseMirror')) return true
  return false
}

/** 当前是否正在编辑器里用主键拖选 / 扩选 */
export function isEditorPointerSelecting() {
  return pointerSelecting
}

/** 从正文发起、需要擦过代码块的拖选（用于禁用块内 CM 抢焦点） */
export function isProseCrossBlockDrag() {
  return pointerSelecting && pmCrossBlockDrag && crossDragMoved
}

export function isCmCrossBlockDrag() {
  return pointerSelecting && cmCrossBlockDrag && crossDragMoved
}

export function isAnyCrossBlockDrag() {
  return isProseCrossBlockDrag() || isCmCrossBlockDrag()
}

/** 刚结束的跨块拖选（pointerup 后一帧内可读） */
export function consumeProseCrossBlockDragEnded() {
  const v = proseCrossBlockDragEnded
  proseCrossBlockDragEnded = false
  return v
}

export function consumeCmCrossBlockDragEnded() {
  const v = cmCrossBlockDragEnded
  cmCrossBlockDragEnded = false
  return v
}

function editorHasFocus(editorRoot: Element) {
  if (editorRoot.matches(':focus-within')) return true
  const active = document.activeElement
  return !!(active && editorRoot.contains(active))
}

export function isNativeTextSelecting() {
  const sel = document.getSelection()
  if (!sel || sel.isCollapsed) return false
  const node = sel.anchorNode
  if (!node) return false
  const el = node instanceof Element ? node : node.parentElement
  const editorRoot = el?.closest(EDITOR_SEL)
  if (!editorRoot) return false
  /** 失焦侧残留的选区不算「正在拖选」，否则分屏另一侧无法及时回填 */
  return editorHasFocus(editorRoot)
}

/** 同步 replaceAll / CM 补丁前应暂停（含已保留的 DOM 选区） */
export function shouldPauseEditorSync() {
  return pointerSelecting || isNativeTextSelecting()
}

/** 分屏滚动联动：仅在拖选时暂停；保留选区时仍允许滚轮联动，避免两侧逐渐脱节 */
export function shouldPauseSplitScrollSync() {
  return pointerSelecting
}

/** 主键拖选结束（pointerup）时回调，用于补跑被推迟的 replaceAll / CM 同步 */
export function onEditorSelectionEnd(listener: () => void) {
  selectionEndListeners.add(listener)
  return () => {
    selectionEndListeners.delete(listener)
  }
}

/** 主键拖选移动中（用于外→代码块跟随指针的高亮） */
export function onEditorSelectionDrag(listener: () => void) {
  selectionDragListeners.add(listener)
  return () => {
    selectionDragListeners.delete(listener)
  }
}

export function installEditorSelectionGuard() {
  if (guardInstalled) return () => {}
  guardInstalled = true

  const onPointerDown = (event: PointerEvent) => {
    if (event.button !== 0) return
    const target = event.target
    if (!(target instanceof Element)) return
    if (!inEditorTarget(target)) return
    if (!isEditorTextPointerTarget(target)) return
    pointerSelecting = true
    lastSelectPointer = { x: event.clientX, y: event.clientY }
    dragPointerStart = { x: event.clientX, y: event.clientY }
    crossDragMoved = false
    const inCm = !!target.closest(
      '.milkdown-code-block .codemirror-host, .milkdown-code-block .cm-editor'
    )
    pmCrossBlockDrag = !inCm
    cmCrossBlockDrag = inCm
    document.documentElement.classList.toggle('weft-pm-drag-select', pmCrossBlockDrag)
    document.querySelectorAll('.milkdown-code-block .weft-cm-sel-layer').forEach((el) => el.remove())
    if (inCm) {
      target.closest('.milkdown-code-block')?.classList.remove('weft-range-sel')
    }
  }

  const onPointerMove = (event: PointerEvent) => {
    if (!pointerSelecting) return
    if (event.buttons !== 1) return
    lastSelectPointer = { x: event.clientX, y: event.clientY }
    if (dragPointerStart && !crossDragMoved) {
      const dx = event.clientX - dragPointerStart.x
      const dy = event.clientY - dragPointerStart.y
      if (dx * dx + dy * dy >= CROSS_DRAG_MOVE_PX * CROSS_DRAG_MOVE_PX) crossDragMoved = true
    }
    selectionDragListeners.forEach((fn) => {
      try {
        fn()
      } catch {
        /* 忽略 */
      }
    })
  }

  const clearPointer = () => {
    if (!pointerSelecting) return
    proseCrossBlockDragEnded = pmCrossBlockDrag && crossDragMoved
    cmCrossBlockDragEnded = cmCrossBlockDrag && crossDragMoved
    selectionEndListeners.forEach((fn) => {
      try {
        fn()
      } catch {
        /* 忽略 */
      }
    })
    pointerSelecting = false
    pmCrossBlockDrag = false
    cmCrossBlockDrag = false
    dragPointerStart = null
    crossDragMoved = false
    document.documentElement.classList.remove('weft-pm-drag-select')
    lastSelectPointer = null
  }

  document.addEventListener('pointerdown', onPointerDown, true)
  document.addEventListener('pointermove', onPointerMove, true)
  document.addEventListener('pointerup', clearPointer, true)
  document.addEventListener('pointercancel', clearPointer, true)
  window.addEventListener('blur', clearPointer)

  return () => {
    guardInstalled = false
    pointerSelecting = false
    pmCrossBlockDrag = false
    cmCrossBlockDrag = false
    document.documentElement.classList.remove('weft-pm-drag-select')
    document.removeEventListener('pointerdown', onPointerDown, true)
    document.removeEventListener('pointermove', onPointerMove, true)
    document.removeEventListener('pointerup', clearPointer, true)
    document.removeEventListener('pointercancel', clearPointer, true)
    window.removeEventListener('blur', clearPointer)
  }
}