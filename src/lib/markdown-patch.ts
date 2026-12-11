export interface LineHunk {
  from: number
  to: number
  insert: string
}

/**
 * 按行对齐出多个最小改动区。单点前缀/后缀补丁遇到「上下两处分散改动」时
 * 会退化成整篇替换，CodeMirror 会把视口重新锚定导致跳动。
 */
export function diffLineHunks(oldText: string, newText: string): LineHunk[] | null {
  if (oldText === newText) return []
  const a = oldText.split('\n')
  const b = newText.split('\n')
  const starts: number[] = []
  let offset = 0
  for (const line of a) {
    starts.push(offset)
    offset += line.length + 1
  }
  const hunkAt = (i: number, ai: number, j: number, bj: number): LineHunk => {
    const from = i < a.length ? starts[i] : oldText.length
    const to = ai < a.length ? starts[ai] : oldText.length
    let insert = b.slice(j, bj).join('\n') + (bj < b.length ? '\n' : '')
    // 在无尾换行的文末追加内容时，需要自己补一个换行分隔上一行
    if (i >= a.length && oldText.length > 0 && !oldText.endsWith('\n') && insert) {
      insert = '\n' + insert
    }
    return { from, to, insert }
  }
  const hunks: LineHunk[] = []
  const LOOKAHEAD = 32
  let i = 0
  let j = 0
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) {
      i += 1
      j += 1
      continue
    }
    let ai = -1
    let bj = -1
    outer: for (let d = 1; d <= LOOKAHEAD; d += 1) {
      for (let x = 0; x <= d; x += 1) {
        const y = d - x
        if (i + x < a.length && j + y < b.length && a[i + x] === b[j + y]) {
          ai = i + x
          bj = j + y
          break outer
        }
      }
    }
    if (ai < 0) {
      hunks.push(hunkAt(i, a.length, j, b.length))
      break
    }
    if (ai > i || bj > j) hunks.push(hunkAt(i, ai, j, bj))
    i = ai
    j = bj
  }
  const changed = hunks.reduce((acc, h) => acc + (h.to - h.from) + h.insert.length, 0)
  if (hunks.length > 60 || changed > oldText.length * 0.5) return null
  return hunks
}

/** 围栏代码块 + 表格指纹：未变则不必重扫 Mermaid / 公式 */
export function immutableMarkdownFingerprint(markdown: string) {
  const parts: string[] = []
  const fence = markdown.match(/```[\s\S]*?```/g)
  if (fence) parts.push(...fence)
  const table = markdown.match(/(?:^\|[^\n]+\n)+/gm)
  if (table) parts.push(...table)
  return parts.join('\n\x1e\n')
}