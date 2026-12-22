/**
 * 拖选期间暂停 replaceAll / 分屏滚动联动，避免选区闪灭（PM + CM 嵌套时的常见坑）。
 */

const EDITOR_SEL =
  '.ProseMirror, .cm-editor, .cm-content, .source-editor, .milkdown-code-block'

let pointerSelecting = false
let guardInstalled = false
const selectionEndListeners = new Set<() => void>()
const selectionDragListeners = new Set<() => void>()
/** 主键按下（拖选起步）时回调，用于记录选区起点 */
const selectionStartListeners = new Set<() => void>()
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

/** 仅在选择文字区域按下才算拖选；滚动条 / 行号槽 / 工具栏按钮不算 */
function isEditorTextPointerTarget(target: Element) {
  // 行内公式浮层里的内层 ProseMirror 不是正文，不能被当成外层拖选起点
  if (target.closest('.milkdown-latex-inline-edit')) return false
  // 点击行内公式是进入编辑，不是拖选起点；否则 pointerup 同步会把公式选区改回文本选区
  if (target.closest('span[data-type="math_inline"]')) return false
  // 工具栏上的按钮（复制、语言选择、折叠）不是文本：按在上面不该算「开始拖选」，
  // 否则刚拖出来的跨块选区会在按下那一刻就被作废，块头「复制」就读不到选区了。
  if (target.closest('button, .tools, .copy-button, .language-button, .weft-code-toggle')) {
    return false
  }
  // 图片块是原子块：按住图片本体不算「正文拖选起手」，否则单击会被当成拖选起手，
  // 直接给整块染上 .weft-range-sel（用户看到的「点一下图片变绿背景」）。
  // 从正文拖选、擦过图片块时仍由跨块选区逻辑照常整块染色（那条路径不经过这里）。
  // 图注输入框等仍按正常文本处理。
  const imageBlock = target.closest('.milkdown-image-block')
  if (imageBlock && !target.closest('input, textarea')) return false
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

function isNativeTextSelecting() {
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

/** 主键按下开始拖选（用于在起点处记录文档位置） */
export function onEditorSelectionStart(listener: () => void) {
  selectionStartListeners.add(listener)
  return () => {
    selectionStartListeners.delete(listener)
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
    // 只有真正可编辑的代码块才按「块内 CM 起手」处理；非聚焦的静态块里只是普通文字，
    // 拖选按正文起手走，才能从块边界连续跨到正文。
    const cmContent = target.closest('.milkdown-code-block .cm-content')
    const inCm = !!cmContent && cmContent.getAttribute('contenteditable') === 'true'
    pmCrossBlockDrag = !inCm
    cmCrossBlockDrag = inCm
    document.documentElement.classList.toggle('weft-pm-drag-select', pmCrossBlockDrag)
    if (inCm) {
      target.closest('.milkdown-code-block')?.classList.remove('weft-range-sel')
    }
    selectionStartListeners.forEach((fn) => {
      try {
        fn()
      } catch {
        /* 忽略 */
      }
    })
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

  const clearPointer = (event?: Event) => {
    if (!pointerSelecting) return
    // 松手位置以 pointerup 本身为准：快速拖动时它可能和最后一次 pointermove 不一致，
    // 否则收尾会按旧坐标把表格算成整块选中
    if (event instanceof PointerEvent && event.type === 'pointerup' && event.button === 0) {
      lastSelectPointer = { x: event.clientX, y: event.clientY }
    }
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

  /**
   * 拖选期间禁止原生「拖放文字」。
   *
   * 在正文里按住鼠标划选时，Chrome 有时会把这段选区当成一次 drag & drop：
   * 松手时把拖动的文字**插入**到落点。实测会把文档写成一行行
   * "ar" / "i" 这种碎块（还会自动存盘，等于毁文件）。
   * 显式 draggable 的元素（表格行列手柄、图片）放行，块拖动不受影响。
   */
  const onDragStart = (event: DragEvent) => {
    const target = event.target
    if (!(target instanceof Element)) return
    if (!inEditorTarget(target)) return
    if (target.closest('[draggable="true"]')) return
    event.preventDefault()
  }
  document.addEventListener('dragstart', onDragStart, true)

  return () => {
    guardInstalled = false
    pointerSelecting = false
    pmCrossBlockDrag = false
    cmCrossBlockDrag = false
    document.documentElement.classList.remove('weft-pm-drag-select')
    document.removeEventListener('dragstart', onDragStart, true)
    document.removeEventListener('pointerdown', onPointerDown, true)
    document.removeEventListener('pointermove', onPointerMove, true)
    document.removeEventListener('pointerup', clearPointer, true)
    document.removeEventListener('pointercancel', clearPointer, true)
    window.removeEventListener('blur', clearPointer)
  }
}