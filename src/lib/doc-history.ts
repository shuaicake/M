/**
 * Markdown 文档的统一撤销 / 重做栈（正文模式、源码模式、分屏共用同一份）。
 *
 * 背景：正文编辑走 ProseMirror 自己的历史，源码模式走 CodeMirror 自己的历史，
 * 分屏同步又都是 addToHistory:false —— 两条栈互不相通，跨模式撤销各认各的。
 * 这里把「Markdown 字符串」当作唯一可撤销单元：
 *   - 任何一端（正文 / 源码 / 分屏另一半）的用户改动都会经 store.updateDoc 记一步；
 *   - 撤销 / 重做由本模块算出目标 Markdown，再经 store 以「不记账」方式下发，
 *     两个编辑器收到新 markdown 后各自以 addToHistory:false 同步，不再动自己的历史。
 *
 * 合并规则对齐普通编辑器：短时间内、同一处附近的小改动合并成一步（连续打字 / 连删）。
 */
interface HistoryEntry {
  before: string
  after: string
  time: number
  /** 改动位置（after 坐标系里的区间），用于判断下一次改动是不是接着它 */
  start: number
  end: number
  /** 那一下增量本身是不是小改动（只有小改动才参与合并） */
  small: boolean
}

interface HistoryStack {
  undo: HistoryEntry[]
  redo: HistoryEntry[]
}

const stacks = new Map<string, HistoryStack>()
const COALESCE_MS = 800
const MAX_DEPTH = 200
const SMALL_LIMIT = 48

interface ChangeSpan {
  start: number
  end: number
  beforeLen: number
  afterLen: number
}

function diffSpan(before: string, after: string): ChangeSpan {
  const max = Math.min(before.length, after.length)
  let prefix = 0
  while (prefix < max && before.charCodeAt(prefix) === after.charCodeAt(prefix)) prefix += 1
  let suffix = 0
  while (
    suffix < max - prefix &&
    before.charCodeAt(before.length - 1 - suffix) === after.charCodeAt(after.length - 1 - suffix)
  ) {
    suffix += 1
  }
  return {
    start: prefix,
    end: after.length - suffix,
    beforeLen: before.length - prefix - suffix,
    afterLen: after.length - prefix - suffix,
  }
}

function stackOf(path: string): HistoryStack {
  let stack = stacks.get(path)
  if (!stack) {
    stack = { undo: [], redo: [] }
    stacks.set(path, stack)
  }
  return stack
}

/** 记录一次用户改动（before = 改动前的 Markdown，after = 改动后的） */
export function recordChange(path: string, before: string, after: string): void {
  if (before === after) return
  const stack = stackOf(path)
  stack.redo.length = 0
  const now = Date.now()
  const span = diffSpan(before, after)
  const incremental = Math.max(span.beforeLen, span.afterLen)
  const last = stack.undo[stack.undo.length - 1]
  if (
    last &&
    last.after === before &&
    now - last.time <= COALESCE_MS &&
    incremental <= SMALL_LIMIT &&
    last.small &&
    span.start >= last.start - 2 &&
    span.start <= last.end + 2
  ) {
    last.after = after
    last.time = now
    const merged = diffSpan(last.before, after)
    last.start = merged.start
    last.end = merged.end
    return
  }
  stack.undo.push({
    before,
    after,
    time: now,
    start: span.start,
    end: span.end,
    small: incremental <= SMALL_LIMIT,
  })
  if (stack.undo.length > MAX_DEPTH) stack.undo.splice(0, stack.undo.length - MAX_DEPTH)
}

/** 撤销一步，返回应该应用的 Markdown；没有可撤销的返回 null */
export function undoChange(path: string, current: string): string | null {
  const stack = stacks.get(path)
  if (!stack) return null
  while (stack.undo.length) {
    const entry = stack.undo.pop() as HistoryEntry
    stack.redo.push(entry)
    if (entry.before !== current) return entry.before
    current = entry.before
  }
  return null
}

/** 重做一步，返回应该应用的 Markdown；没有可重做的返回 null */
export function redoChange(path: string, current: string): string | null {
  const stack = stacks.get(path)
  if (!stack) return null
  while (stack.redo.length) {
    const entry = stack.redo.pop() as HistoryEntry
    stack.undo.push(entry)
    if (entry.after !== current) return entry.after
    current = entry.after
  }
  return null
}

/** 外部改了内容（磁盘重载、重新打开等）——历史作废，免得撤销把旧内容顶回来 */
export function clearDocHistory(path: string): void {
  stacks.delete(path)
}
