/**
 * 文件类型 → 文档类型 / 语言。
 * 主进程 main.cjs 里有一份同名的扩展名白名单（CJS 无法 import TS），改这里时记得同步。
 */
import type { DocKind } from '../types'

/** 继续用 Milkdown 渲染的 Markdown 文档（与原来的 MD_EXT 保持一致） */
const MARKDOWN_EXT = new Set(['.md', '.markdown', '.mdown', '.mkd', '.txt', '.mdx'])

export function kindForPath(path: string): DocKind {
  const lower = path.toLowerCase()
  if (MARKDOWN_EXT.has(extOf(lower))) return 'markdown'
  return 'code'
}

function extOf(path: string): string {
  const match = /(\.[^./\\]+)$/.exec(path)
  return match ? match[1].toLowerCase() : ''
}
