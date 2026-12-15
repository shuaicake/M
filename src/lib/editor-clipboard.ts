import { EditorView as CMView } from '@codemirror/view'
import type { EditorView as ProseView } from '@milkdown/kit/prose/view'
import { getMarkdown, insert } from '@milkdown/kit/utils'
import {
  gatherLiveCopyText,
  copyTextForRange,
  codeBlockPos,
  hasHeldDragSelection,
  heldSelectionHtml,
  heldSelectionText,
} from './editor-copy'
import { bridge } from './bridge'

/**
 * Electron 下走 webContents 的原生编辑命令，等价于用户按 Ctrl+C/V/X：
 * 选区、富文本、块内 CodeMirror 都由 Chromium 自己处理，且不受
 * 浏览器对其剪贴板权限的限制。浏览器预览里没有这层，返回 false 走降级。
 */
async function nativeEditRole(role: 'cut' | 'copy' | 'paste'): Promise<boolean> {
  if (!bridge.isElectron) return false
  try {
    return await bridge.editor.role(role)
  } catch {
    return false
  }
}

/** 编辑器滚动容器的位置快照：复制时焦点转移会让 PM 的 DOMObserver 触发
 *  scrollToSelection，把视图突然滚到内部选区处；短帧内把滚动位置钉回去 */
function lockEditorScroll<T>(run: () => T): T {
  const nodes = Array.from(document.querySelectorAll<HTMLElement>('.editor-scroll'))
  const tops = nodes.map((el) => el.scrollTop)
  const restore = () => {
    nodes.forEach((el, i) => {
      if (el.isConnected && Math.abs(el.scrollTop - tops[i]) > 1) el.scrollTop = tops[i]
    })
  }
  try {
    return run()
  } finally {
    restore()
    requestAnimationFrame(() => {
      restore()
      requestAnimationFrame(restore)
    })
  }
}

/** 复制 / 剪切结束后把焦点还给编辑器（菜单点击会把焦点留在按钮上，
 *  不还回去代码块光标就没了）；焦点转移引发的滚动用锁钉回原位 */
function focusEditorQuiet(cmView: CMView | null, proseView: ProseView | null) {
  if (cmView) {
    if (!cmView.hasFocus) lockEditorScroll(() => cmView.focus())
  } else if (proseView && !proseView.hasFocus()) {
    lockEditorScroll(() => proseView.focus())
  }
}

/** 浏览器里直接触发编辑器的 copy / cut 事件（与 Ctrl+C / Ctrl+X 同一条路：
 *  由 attachUnifiedCopy 统一写入剪贴板并处理删除）。不走隐藏 textarea，
 *  避免失焦→回焦让 ProseMirror 把视图滚到选区处 */
function editorNativeEdit(
  role: 'copy' | 'cut',
  cmView: CMView | null,
  proseView: ProseView | null
): boolean {
  if (typeof document.execCommand !== 'function' || !document.hasFocus()) return false
  const target: Node | null = cmView ? cmView.contentDOM : proseView ? (proseView.dom as Node) : null
  if (!target || !target.isConnected) return false
  let ok = false
  lockEditorScroll(() => {
    if (cmView) {
      if (!cmView.hasFocus) cmView.focus()
    } else if (proseView && !proseView.hasFocus()) {
      proseView.focus()
    }
    try {
      ok = document.execCommand(role)
    } catch {
      ok = false
    }
  })
  return ok
}

type MilkdownRunner = { action: <T>(run: (ctx: import('@milkdown/ctx').Ctx) => T) => T }

function codeFenceForBlock(view: ProseView, block: HTMLElement | null, body: string): string {
  if (!block) return `\`\`\`\n${body}\n\`\`\``
  try {
    const base = codeBlockPos(view, block)
    if (base != null) {
      const node = view.state.doc.nodeAt(base - 1)
      const lang = String(node?.attrs?.language ?? '').trim()
      if (lang && lang.toLowerCase() !== 'text') return `\`\`\`${lang}\n${body}\n\`\`\``
    }
  } catch {
    /* 忽略 */
  }
  return `\`\`\`\n${body}\n\`\`\``
}

function legacyCopyText(text: string): boolean {
  return lockEditorScroll(() => {
    const prev = document.activeElement instanceof HTMLElement ? document.activeElement : null
    const area = document.createElement('textarea')
    try {
      area.value = text
      area.setAttribute('readonly', '')
      area.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0'
      document.body.appendChild(area)
      area.focus({ preventScroll: true })
      area.select()
      return document.execCommand('copy')
    } catch {
      return false
    } finally {
      area.remove()
      prev?.focus({ preventScroll: true })
    }
  })
}

export async function writeClipboardText(text: string): Promise<boolean> {
  if (!text) return false
  // 先同步试 execCommand：能保住菜单点击的 user gesture；
  // 浏览器里 navigator.clipboard 常因权限或失焦失败，异步回退时手势已经丢了
  if (legacyCopyText(text)) return true
  try {
    await navigator.clipboard.writeText(text)
    return true
  } catch {
    return false
  }
}

async function readClipboardText(): Promise<string> {
  if (bridge.isElectron) {
    try {
      return await bridge.clipboard.readText()
    } catch {
      /* 落到下面的浏览器通路 */
    }
  }
  try {
    return await navigator.clipboard.readText()
  } catch {
    /* 浏览器里常被权限拒绝，再试开发服务器 */
  }
  try {
    const res = await fetch('/__weft/clipboard', { cache: 'no-store' })
    if (!res.ok) return ''
    const data = (await res.json()) as { text?: string }
    return typeof data.text === 'string' ? data.text : ''
  } catch {
    return ''
  }
}

/** 写剪贴板但保住当前 DOM 选区（冻结的跨块 / 整格选区复制时不能被临时 textarea 冲掉） */
async function writeClipboardKeepingSelection(text: string, html?: string | null): Promise<boolean> {
  const sel = document.getSelection()
  const ranges: Range[] = []
  if (sel) {
    for (let i = 0; i < sel.rangeCount; i += 1) ranges.push(sel.getRangeAt(i).cloneRange())
  }
  const restore = () => {
    const s = document.getSelection()
    if (!s || !ranges.length) return
    s.removeAllRanges()
    ranges.forEach((r) => s.addRange(r))
  }
  let ok = false
  if (html && navigator.clipboard?.write && typeof ClipboardItem !== 'undefined') {
    try {
      await navigator.clipboard.write([
        new ClipboardItem({
          'text/plain': new Blob([text], { type: 'text/plain' }),
          'text/html': new Blob([html], { type: 'text/html' }),
        }),
      ])
      ok = true
    } catch {
      ok = false
    }
  }
  if (!ok && html) {
    // 降级：用隐藏 contenteditable 承载 HTML，聚焦后走浏览器原生 copy（同时带 text/html 与 text/plain）
    const prevActive = document.activeElement instanceof HTMLElement ? document.activeElement : null
    const holder = document.createElement('div')
    holder.contentEditable = 'true'
    holder.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0;pointer-events:none'
    holder.innerHTML = html
    document.body.appendChild(holder)
    holder.focus({ preventScroll: true })
    const range = document.createRange()
    range.selectNodeContents(holder)
    const s = document.getSelection()
    if (s) {
      s.removeAllRanges()
      s.addRange(range)
    }
    try {
      ok = document.execCommand('copy')
    } catch {
      ok = false
    }
    holder.remove()
    if (prevActive && prevActive.isConnected) prevActive.focus({ preventScroll: true })
  }
  if (!ok) {
    try {
      ok = legacyCopyText(text)
    } catch {
      ok = false
    }
  }
  if (!ok) {
    try {
      await navigator.clipboard.writeText(text)
      ok = true
    } catch {
      ok = false
    }
  }
  restore()
  return ok
}

export function focusedCodeMirror(host?: HTMLElement | null): CMView | null {
  const active = document.activeElement
  if (!active) return null
  const root = active.closest?.('.cm-editor')
  if (!(root instanceof HTMLElement)) return null
  if (host && !host.contains(root)) return null
  return CMView.findFromDOM(root)
}

export function cmSelectionSlice(view: CMView): string | null {
  const { from, to } = view.state.selection.main
  if (from === to) return null
  return view.state.sliceDoc(from, to)
}

/** 源码栏 / 无选区时复制当前行 */
function copyTextFromCm(view: CMView): string {
  const { from, to } = view.state.selection.main
  if (from !== to) return view.state.sliceDoc(from, to)
  return view.state.doc.lineAt(from).text
}

function copyTextFromProse(view: ProseView, host: HTMLElement): string | null {
  const cm = focusedCodeMirror(host)
  if (cm) {
    const slice = cmSelectionSlice(cm)
    if (slice) return slice
  }
  const merged = gatherLiveCopyText(view, host)
  if (merged) return merged
  const { from, to, empty } = view.state.selection
  if (!empty) return copyTextForRange(view.state.doc, from, to, view, host)
  const $pos = view.state.selection.$from
  if ($pos.parent.isTextblock) return $pos.parent.textContent
  return null
}

export async function performEditorCopy(options: {
  proseView?: ProseView | null
  proseHost?: HTMLElement | null
  cmView?: CMView | null
}): Promise<boolean> {
  const cm = options.cmView ?? null
  const view = options.proseView ?? null
  /**
   * 冻结的跨块 / 整格选区：PM 的 state.selection 还是拖选前的旧值，走 view.focus() +
   * 原生 copy 会被 selectionToDOM 用旧选区覆盖（右键后只剩点中的那个格子）。直接按快照取文本。
   */
  if (view && hasHeldDragSelection(view)) {
    const text = heldSelectionText(view)
    if (!text) return false
    return writeClipboardKeepingSelection(text, heldSelectionHtml(view))
  }
  const hasSelection = cm
    ? !cm.state.selection.main.empty
    : !!view && !view.state.selection.empty

  if (bridge.isElectron) {
    // 原生 copy 作用在聚焦的元素上：先把焦点还给编辑器
    if (cm) cm.focus()
    else view?.focus()
    if (hasSelection && (await nativeEditRole('copy'))) return true
  } else if (hasSelection && editorNativeEdit('copy', cm, view)) {
    return true
  }

  const text = cm
    ? copyTextFromCm(cm)
    : view && options.proseHost
      ? copyTextFromProse(view, options.proseHost)
      : null
  if (!text) return false
  const ok = await writeClipboardText(text)
  if (ok) focusEditorQuiet(cm, view)
  return ok
}

function markdownFromProseSelection(
  runner: MilkdownRunner,
  view: ProseView,
  host: HTMLElement
): string | null {
  const cm = focusedCodeMirror(host)
  if (cm) {
    const { from, to } = cm.state.selection.main
    const body = from === to ? cm.state.doc.toString() : cm.state.sliceDoc(from, to)
    if (!body && from === to) return null
    if (from !== to) {
      const block = cm.dom.closest('.milkdown-code-block')
      return codeFenceForBlock(view, block instanceof HTMLElement ? block : null, body)
    }
    return body
  }
  const { from, to, empty } = view.state.selection
  if (empty) return null
  return runner.action(getMarkdown({ from, to }))
}

export async function performEditorCopyPlain(options: {
  proseView?: ProseView | null
  proseHost?: HTMLElement | null
  cmView?: CMView | null
}): Promise<boolean> {
  return performEditorCopy(options)
}

export async function performEditorCopyMarkdown(options: {
  runner?: MilkdownRunner | null
  proseView?: ProseView | null
  proseHost?: HTMLElement | null
  cmView?: CMView | null
}): Promise<boolean> {
  if (options.cmView) {
    const text = copyTextFromCm(options.cmView)
    if (!text) return false
    const ok = await writeClipboardText(text)
    if (ok) focusEditorQuiet(options.cmView, null)
    return ok
  }
  if (options.runner && options.proseView && options.proseHost) {
    const md = markdownFromProseSelection(options.runner, options.proseView, options.proseHost)
    if (!md) return false
    const ok = await writeClipboardText(md)
    if (ok) focusEditorQuiet(null, options.proseView)
    return ok
  }
  return false
}

export async function performEditorCut(options: {
  proseView?: ProseView | null
  proseHost?: HTMLElement | null
  cmView?: CMView | null
}): Promise<boolean> {
  const cutCm = options.cmView ?? null
  const cutView = options.proseView ?? null
  const hasSelection = cutCm
    ? !cutCm.state.selection.main.empty
    : !!cutView && !cutView.state.selection.empty

  if (bridge.isElectron) {
    if (cutCm) cutCm.focus()
    else cutView?.focus()
    if (hasSelection && (await nativeEditRole('cut'))) return true
  } else if (hasSelection && editorNativeEdit('cut', cutCm, cutView)) {
    return true
  }

  const text = cutCm
    ? copyTextFromCm(cutCm)
    : cutView && options.proseHost
      ? copyTextFromProse(cutView, options.proseHost)
      : null
  if (!text) return false
  const ok = await writeClipboardText(text)
  if (!ok) return false

  const cm = options.cmView ?? (options.proseHost ? focusedCodeMirror(options.proseHost) : null)
  if (cm) {
    const { from, to } = cm.state.selection.main
    if (from !== to) cm.dispatch({ changes: { from, to, insert: '' } })
    focusEditorQuiet(cm, null)
    return true
  }

  const view = options.proseView
  if (view && !view.state.selection.empty) {
    view.dispatch(view.state.tr.deleteSelection())
    options.proseHost?.querySelectorAll('.milkdown-code-block').forEach((block) => {
      const inner = CMView.findFromDOM(block.querySelector('.cm-editor') as HTMLElement)
      if (!inner) return
      const { from, to } = inner.state.selection.main
      if (from !== to) inner.dispatch({ changes: { from, to, insert: '' } })
    })
    focusEditorQuiet(null, view)
  }
  return true
}

export async function performEditorPaste(options: {
  runner?: MilkdownRunner | null
  proseView?: ProseView | null
  cmView?: CMView | null
  plain?: boolean
}): Promise<boolean> {
  if (bridge.isElectron) {
    if (options.cmView) options.cmView.focus()
    else options.proseView?.focus()
    // 原生粘贴与 Ctrl+V 完全同路，富文本 / Markdown 解析都交给浏览器和正文
    if (!options.plain && (await nativeEditRole('paste'))) return true
  }

  const text = await readClipboardText()
  if (!text) return false

  const cm = options.cmView ?? null
  if (cm) {
    if (!cm.hasFocus) cm.focus()
    const { from, to } = cm.state.selection.main
    cm.dispatch({ changes: { from, to, insert: text }, selection: { anchor: from + text.length } })
    cm.focus()
    return true
  }

  if (options.runner && !options.plain) {
    options.runner.action(insert(text))
    options.proseView?.focus()
    return true
  }

  const view = options.proseView
  if (!view) return false
  const { from, to } = view.state.selection
  view.dispatch(view.state.tr.insertText(text, from, to))
  view.focus()
  return true
}

export async function performEditorPasteMarkdown(options: {
  runner?: MilkdownRunner | null
  proseView?: ProseView | null
  cmView?: CMView | null
}): Promise<boolean> {
  const text = await readClipboardText()
  if (!text) return false

  const cm = options.cmView ?? null
  if (cm) {
    if (!cm.hasFocus) cm.focus()
    const { from, to } = cm.state.selection.main
    cm.dispatch({ changes: { from, to, insert: text }, selection: { anchor: from + text.length } })
    cm.focus()
    return true
  }

  if (options.runner) {
    options.runner.action(insert(text))
    options.proseView?.focus()
    return true
  }

  return performEditorPaste({ proseView: options.proseView, plain: true })
}