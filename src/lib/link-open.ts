/**
 * 打开 Markdown 链接：网页链接交给系统浏览器，相对路径按当前文档所在目录解析后打开。
 * 编辑 / 源码 / 阅读三种模式共用这一套规则。
 */
import { useWeft } from '../store'
import { bridge } from './bridge'

function joinPath(dir: string, relative: string) {
  const parts = `${dir}/${relative}`.split(/[\\/]/)
  const stack: string[] = []
  parts.forEach((part, index) => {
    if (!part && index === 0) {
      stack.push('')
      return
    }
    if (part === '.' || part === '') return
    if (part === '..') {
      stack.pop()
      return
    }
    stack.push(part)
  })
  return stack.join('/')
}

export function openMarkdownLink(href: string, docPath: string) {
  if (/^https?:/i.test(href)) {
    void bridge.app.openExternal(href)
    return
  }
  if (/^(#|mailto:)/i.test(href)) return
  // weft:// 演示文档没有真实目录，joinPath 会把双斜杠协议压成单斜杠
  if (!docPath || docPath.startsWith('weft://')) return
  let link = href
  try {
    link = decodeURIComponent(href)
  } catch {
    /* 保持原样 */
  }
  const relative = link.split('#')[0]
  if (!relative) return
  const base = docPath.replace(/[\\/][^\\/]*$/, '')
  const target = relative.startsWith('/') ? joinPath('', relative) : joinPath(base.replace(/\\/g, '/'), relative)
  void useWeft.getState().openFile(target)
}

/** 源码模式：光标位置落在哪个 Markdown 链接上（[文字](地址) 或裸网址） */
export function markdownLinkAt(text: string, offset: number): string | null {
  const inline = /\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g
  let match: RegExpExecArray | null
  while ((match = inline.exec(text))) {
    if (offset >= match.index && offset <= match.index + match[0].length) return match[2]
  }
  const bare = /https?:\/\/[^\s<>()\]]+/g
  while ((match = bare.exec(text))) {
    if (offset >= match.index && offset <= match.index + match[0].length) return match[0]
  }
  return null
}
