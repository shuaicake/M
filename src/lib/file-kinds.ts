/**
 * 文件类型 → 文档类型 / 语言。
 * 主进程 main.cjs 里有一份同名的扩展名白名单（CJS 无法 import TS），改这里时记得同步。
 */
import type { DocKind } from '../types'

/** 继续用 Milkdown 渲染的 Markdown 文档（与原来的 MD_EXT 保持一致） */
const MARKDOWN_EXT = new Set(['.md', '.markdown', '.mdown', '.mkd', '.txt', '.mdx'])

/** 图片文件：只读查看器打开。主进程 main.cjs 里有同一份 IMAGE_EXT，改这里时同步 */
export const IMAGE_EXT = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.svg', '.ico', '.avif'])

/** 视频文件：只读视频查看器打开。主进程 main.cjs 里有同一份 VIDEO_EXT，改这里时同步 */
export const VIDEO_EXT = new Set(['.mp4', '.m4v', '.webm', '.mov', '.ogv'])

export function kindForPath(path: string): DocKind {
  const lower = path.toLowerCase()
  const ext = extOf(lower)
  if (IMAGE_EXT.has(ext)) return 'image'
  if (VIDEO_EXT.has(ext)) return 'video'
  if (MARKDOWN_EXT.has(ext)) return 'markdown'
  return 'code'
}

function extOf(path: string): string {
  const match = /(\.[^./\\]+)$/.exec(path)
  return match ? match[1].toLowerCase() : ''
}
