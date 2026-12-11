import { DEMO_FILES } from './samples'

/** 演示工作区 weft:// 虚拟路径 → Markdown 正文 */
export function virtualMarkdown(path: string): string | null {
  if (DEMO_FILES[path]) return DEMO_FILES[path]
  const slash = path.replace(/\\/g, '/')
  if (DEMO_FILES[slash]) return DEMO_FILES[slash]
  return null
}