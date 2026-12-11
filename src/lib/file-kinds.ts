/**
 * 文件类型 → 文档类型 / 语言。
 * 主进程 main.cjs 里有一份同名的扩展名白名单（CJS 无法 import TS），改这里时记得同步。
 */
import type { DocKind } from '../types'

/** 继续用 Milkdown 渲染的 Markdown 文档（与原来的 MD_EXT 保持一致） */
export const MARKDOWN_EXT = new Set(['.md', '.markdown', '.mdown', '.mkd', '.txt', '.mdx'])

/** 走代码编辑器 + 语法高亮的扩展名 */
export const CODE_EXT = new Set([
  // 数据库 / 脚本
  '.sql', '.sh', '.bash', '.zsh', '.ps1', '.bat', '.cmd',
  // Java 生态
  '.java', '.kt', '.kts', '.groovy', '.gradle', '.properties',
  // 配置 / 数据
  '.xml', '.yml', '.yaml', '.json', '.toml', '.ini', '.conf',
  // Python / 前端
  '.py', '.js', '.jsx', '.mjs', '.cjs', '.ts', '.tsx', '.vue', '.html', '.htm',
  '.css', '.scss', '.less',
  // 其他常用
  '.go', '.rs', '.c', '.h', '.cc', '.cpp', '.hpp', '.hh', '.cs', '.php', '.rb', '.lua',
])

/** 纯文本浏览（不高亮） */
export const TEXT_EXT = new Set(['.log', '.csv', '.env'])

export function kindForPath(path: string): DocKind {
  const lower = path.toLowerCase()
  if (MARKDOWN_EXT.has(extOf(lower))) return 'markdown'
  return 'code'
}

export function isOpenablePath(path: string): boolean {
  const ext = extOf(path.toLowerCase())
  return MARKDOWN_EXT.has(ext) || CODE_EXT.has(ext) || TEXT_EXT.has(ext) || isDockerfile(path)
}

export function extOf(path: string): string {
  const match = /(\.[^./\\]+)$/.exec(path)
  return match ? match[1].toLowerCase() : ''
}

export function isDockerfile(path: string): boolean {
  return /(^|[\\/])dockerfile(\.[\w-]+)?$/i.test(path)
}
