import { useEffect, useMemo, useRef, type Dispatch, type SetStateAction } from 'react'
import { useWeft } from '../store'
import { Icon } from './Icons'
import type { Heading } from '../types'

interface OutlineNode {
  heading: Heading
  children: OutlineNode[]
}

interface Props {
  collapsed: Set<string>
  setCollapsed: Dispatch<SetStateAction<Set<string>>>
}

function buildTree(headings: Heading[]): OutlineNode[] {
  const roots: OutlineNode[] = []
  const stack: OutlineNode[] = []
  headings.forEach((heading) => {
    const node: OutlineNode = { heading, children: [] }
    while (stack.length && stack[stack.length - 1].heading.level >= heading.level) stack.pop()
    if (stack.length) stack[stack.length - 1].children.push(node)
    else roots.push(node)
    stack.push(node)
  })
  return roots
}

export function OutlinePanel({ collapsed, setCollapsed }: Props) {
  const headings = useWeft((state) => state.headings)
  const activePath = useWeft((state) => state.activePath)
  const activeHeadingId = useWeft((state) => state.activeHeadingId)
  const outlineRef = useRef<HTMLDivElement>(null)

  const tree = useMemo(() => buildTree(headings), [headings])

  useEffect(() => {
    if (!activeHeadingId) return
    const container = outlineRef.current
    const row = container?.querySelector<HTMLElement>(
      `.outline__row[data-heading-id="${CSS.escape(activeHeadingId)}"]`
    )
    // 只滚侧栏目录自身：scrollIntoView 会连带滚动所有祖先/可滚动容器，
    // 正文滚动区（.editor-scroll）也在其中，会导致点一下图片、目录高亮一变
    // 就把正文滚到别的位置（用户看到的「点击后跳走」）。
    if (!container || !row) return
    const box = container.getBoundingClientRect()
    const r = row.getBoundingClientRect()
    if (r.top < box.top) container.scrollTop -= box.top - r.top + 8
    else if (r.bottom > box.bottom) container.scrollTop += r.bottom - box.bottom + 8
  }, [activeHeadingId])

  if (!activePath) {
    return <div className="sidebar__empty">打开一篇文档后，这里会显示它的结构。</div>
  }

  if (!headings.length) {
    return <div className="sidebar__empty">这篇文档还没有标题。写下 # 再加一个空格试试。</div>
  }

  const toggle = (id: string) => {
    setCollapsed((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  const jump = (heading: Heading) => {
    window.dispatchEvent(
      new CustomEvent('weft:goto-heading', {
        detail: { text: heading.text, line: heading.line },
      })
    )
  }

  const renderNodes = (nodes: OutlineNode[], depth: number) =>
    nodes.map((node) => {
      const hasChildren = node.children.length > 0
      const isCollapsed = collapsed.has(node.heading.id)
      return (
        <div key={node.heading.id} className="outline__group">
          <div
            className={`outline__row${activeHeadingId === node.heading.id ? ' is-active' : ''}`}
            data-level={node.heading.level}
            data-heading-id={node.heading.id}
            style={{ paddingLeft: 2 + depth * 12 }}
            onClick={(event) => {
              // 整行可点：点在文字右侧的空白处也要能跳转（原来只有文字按钮响应）。
              // 折叠箭头是独立开关、左侧的圆点只是装饰，两者都不触发跳转。
              // 只有折叠箭头是独立开关；圆点是行的装饰，也算整行的一部分，点它同样跳转
              if ((event.target as HTMLElement).closest('.outline__chevron')) return
              jump(node.heading)
            }}
          >
            {hasChildren ? (
              <button
                className={`outline__chevron ${isCollapsed ? 'is-collapsed' : ''}`}
                title={isCollapsed ? '展开' : '收起'}
                onClick={() => toggle(node.heading.id)}
              >
                <Icon name="chevron" size={12} />
              </button>
            ) : (
              <span className="outline__dot" />
            )}
            <button
              type="button"
              className="outline__label"
              title={node.heading.text}
              onClick={(event) => {
                // 行本身也绑了 click，这里阻止冒泡避免跳两次
                event.stopPropagation()
                jump(node.heading)
              }}
            >
              {node.heading.text || '未命名标题'}
            </button>
          </div>
          {hasChildren && !isCollapsed ? renderNodes(node.children, depth + 1) : null}
        </div>
      )
    })

  return (
    <div className="outline" ref={outlineRef}>
      {renderNodes(tree, 0)}
    </div>
  )
}
