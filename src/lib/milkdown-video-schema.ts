/**
 * 内嵌视频的 Markdown 保真补丁。
 *
 * Crepe 的 `image-block` 把 alt 当「显示比例 ratio」、把 title 当「图注 caption」：
 *   `![1.00](assets/demo.mp4 "图注")`
 * 于是 `![演示视频](assets/demo.mp4)` 一经过编辑器保存就会变成 `![1.00](assets/demo.mp4)`，
 * 用户写的说明文字丢失。普通图片是 Crepe 的既有行为（M 里图片原本就不写 alt），
 * 但视频是本次新增能力，按约定 `![说明](x.mp4)` 的方括号应当保留为说明文字。
 *
 * 两个互补的补丁，都只对 src 是视频的文件生效：
 * 1. remark 插件（mdast 阶段，先于 ProseMirror 解析）：把 `![](x.mp4)` 的 alt 挪到 title，
 *    alt 置为 '1.00'。这样 Crepe 原生的 parseMarkdown（title→caption、alt→ratio）就能得到
 *    正确的 caption 和 ratio，首次解析也不丢说明文字。
 * 2. toMarkdown 补丁（schema 建好后）：序列化视频节点时写回 `![caption](src)`，而不是 `![1.00](src)`。
 */
import type { Node as ProseNode, Schema } from '@milkdown/kit/prose/model'
import { isVideoPathLike } from './prose-video-block'

interface MarkdownIoSpec {
  match: (node: unknown) => boolean
  runner: (...args: any[]) => void
}

interface NodeSpecWithVideo {
  toMarkdown?: MarkdownIoSpec
  __weftVideoPatched?: boolean
}

/** mdast 节点（只关心 url/alt/title 与 children） */
interface MdastNode {
  type: string
  url?: string
  alt?: string | null
  title?: string | null
  children?: MdastNode[]
}

/** remark 插件：解析完成后、转 ProseMirror 之前，把视频图片节点的 alt（说明文字）挪进 title */
export function weftVideoRemarkPlugin() {
  return (tree: MdastNode) => {
    const walk = (node: MdastNode) => {
      const url = typeof node.url === 'string' ? node.url : ''
      if ((node.type === 'image' || node.type === 'image-block') && isVideoPathLike(url)) {
        const alt = typeof node.alt === 'string' ? node.alt : ''
        const isNumericRatio = /^\d+(\.\d+)?$/.test(alt.trim())
        if (!isNumericRatio && alt.trim()) {
          // 说明文字挪给 title（→ caption），alt 回到 ratio 语义
          node.title = alt
        }
        node.alt = '1.00'
      }
      if (node.children) node.children.forEach(walk)
    }
    walk(tree)
  }
}

/**
 * 在 schema 构建完成后调用一次（幂等）：改写 image-block 的 toMarkdown，
 * 视频节点序列化回 `![说明](x.mp4)`。只能动序列化（解析侧由 remark 插件负责）。
 * @returns 是否本次打了补丁
 */
export function patchVideoImageBlockSchema(schema: Schema): boolean {
  const nodeType = (schema.nodes as Record<string, { spec: NodeSpecWithVideo } | undefined>)['image-block']
  if (!nodeType) return false
  const spec = nodeType.spec
  if (spec.__weftVideoPatched) return false
  const originalToMarkdown = spec.toMarkdown
  if (!originalToMarkdown) return false
  spec.__weftVideoPatched = true
  spec.toMarkdown = {
    match: (node) => originalToMarkdown.match(node),
    runner: (state, node) => {
      const typed = node as ProseNode & { attrs?: Record<string, unknown> }
      const src = String(typed.attrs?.src ?? '')
      if (isVideoPathLike(src)) {
        state.openNode('paragraph')
        state.addNode('image', undefined, undefined, {
          url: src,
          alt: String(typed.attrs?.caption ?? ''),
          title: undefined,
        })
        state.closeNode()
        return
      }
      originalToMarkdown.runner(state, node)
    },
  }
  return true
}
