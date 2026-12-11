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
    const row = outlineRef.current?.querySelector<HTMLElement>(
      `.outline__row[data-heading-id="${CSS.escape(activeHeadingId)}"]`
    )
    row?.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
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
            <button className="outline__label" title={node.heading.text} onClick={() => jump(node.heading)}>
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
