import { useEffect, useRef, useState, type MouseEvent as ReactMouseEvent } from 'react'

export type EditorAction =
  | 'cut'
  | 'copy'
  | 'paste'
  | 'delete'
  | 'copy-md'
  | 'copy-plain'
  | 'paste-plain'
  | 'paste-md'
  | 'bold'
  | 'italic'
  | 'strike'
  | 'code'
  | 'link'
  | 'quote'
  | 'bullet'
  | 'ordered'
  | 'task'
  | 'select-all'
  | 'undo'
  | 'redo'
  | 'toggle-comment'
  | 'paragraph'
  | 'h1'
  | 'h2'
  | 'h3'
  | 'h4'
  | 'h5'
  | 'h6'
  | 'codeblock'
  | 'table'
  | 'hr'
  | 'image'
  | 'mermaid'
  | 'math-inline'
  | 'math-block'

type IconName =
  | 'cut'
  | 'copy'
  | 'paste'
  | 'trash'
  | 'bold'
  | 'italic'
  | 'strike'
  | 'code'
  | 'link'
  | 'quote'
  | 'bullet'
  | 'ordered'
  | 'task'
  | 'math'
  | 'clip-more'
  | 'turn'
  | 'insert'
  | 'chevron'

interface TileItem {
  label: string
  action: EditorAction
  icon: IconName
  hint?: string
  danger?: boolean
}

interface ListItem {
  label: string
  action: EditorAction
  hint?: string
  level?: number
}

interface Props {
  x: number
  y: number
  active?: EditorAction[]
  mode?: 'doc' | 'code'
  onClose: () => void
  onAction: (action: EditorAction) => void
}

const CLIP_TILES: TileItem[] = [
  { label: '剪切', action: 'cut', icon: 'cut', hint: 'Ctrl+X' },
  { label: '复制', action: 'copy', icon: 'copy', hint: 'Ctrl+C' },
  { label: '粘贴', action: 'paste', icon: 'paste', hint: 'Ctrl+V' },
  { label: '删除', action: 'delete', icon: 'trash', danger: true },
]

const CLIP_MORE: ListItem[] = [
  { label: '复制为 Markdown', action: 'copy-md', hint: 'Ctrl+Shift+C' },
  { label: '复制为纯文本', action: 'copy-plain' },
  { label: '粘贴为 Markdown', action: 'paste-md', hint: 'Ctrl+Shift+V' },
  { label: '粘贴为纯文本', action: 'paste-plain' },
]

const FORMAT_TILES: TileItem[] = [
  { label: '加粗', action: 'bold', icon: 'bold', hint: 'Ctrl+B' },
  { label: '斜体', action: 'italic', icon: 'italic', hint: 'Ctrl+I' },
  { label: '删除线', action: 'strike', icon: 'strike' },
  { label: '行内代码', action: 'code', icon: 'code', hint: 'Ctrl+Shift+`' },
  { label: '链接', action: 'link', icon: 'link' },
  { label: '引用', action: 'quote', icon: 'quote' },
  { label: '有序列表', action: 'ordered', icon: 'ordered' },
  { label: '无序列表', action: 'bullet', icon: 'bullet' },
  { label: '任务列表', action: 'task', icon: 'task' },
  { label: '行内公式', action: 'math-inline', icon: 'math' },
]

const TURN: ListItem[] = [
  { label: '正文', action: 'paragraph' },
  { label: '标题 1', action: 'h1', level: 1 },
  { label: '标题 2', action: 'h2', level: 2 },
  { label: '标题 3', action: 'h3', level: 3 },
  { label: '标题 4', action: 'h4', level: 4 },
  { label: '标题 5', action: 'h5', level: 5 },
  { label: '标题 6', action: 'h6', level: 6 },
  { label: '代码块', action: 'codeblock', hint: 'Ctrl+Shift+K' },
]

const INSERT: ListItem[] = [
  { label: '分割线', action: 'hr' },
  { label: '表格', action: 'table' },
  { label: '图片', action: 'image' },
  { label: '行内公式', action: 'math-inline' },
  { label: '公式块', action: 'math-block' },
  { label: '流程图', action: 'mermaid' },
]

const CODE_ROWS: ListItem[] = [
  { label: '全选', action: 'select-all', hint: 'Ctrl+A' },
  { label: '撤销', action: 'undo', hint: 'Ctrl+Z' },
  { label: '重做', action: 'redo', hint: 'Ctrl+Shift+Z' },
  { label: '切换注释', action: 'toggle-comment', hint: 'Ctrl+/' },
]

function EmdIcon({ name }: { name: IconName }) {
  const p = {
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 1.65,
    strokeLinecap: 'round' as const,
    strokeLinejoin: 'round' as const,
  }
  return (
    <svg className="emd__svg" viewBox="0 0 24 24" aria-hidden="true">
      {name === 'cut' ? (
        <>
          <circle {...p} cx="7.2" cy="16.5" r="2.1" />
          <circle {...p} cx="16.8" cy="16.5" r="2.1" />
          <path {...p} d="m8.8 15 9.2-9M15.2 15 6 6" />
        </>
      ) : null}
      {name === 'copy' ? (
        <>
          <rect {...p} x="8.5" y="8.5" width="10" height="10" rx="1.8" />
          <path {...p} d="M15.5 8.5V6.2A1.7 1.7 0 0 0 13.8 4.5H6.2A1.7 1.7 0 0 0 4.5 6.2v7.6c0 .9.8 1.7 1.7 1.7H8.5" />
        </>
      ) : null}
      {name === 'paste' ? (
        <>
          <path {...p} d="M9 4.5h6V7H9z" />
          <rect {...p} x="6.5" y="6.2" width="11" height="13.3" rx="1.8" />
        </>
      ) : null}
      {name === 'trash' ? <path {...p} d="M5 7.5h14M9.5 7.5V5.5h5v2M8.2 7.5l.8 11h6l.8-11" /> : null}
      {name === 'bold' ? (
        <text x="12" y="16.8" textAnchor="middle" fontSize="14.5" fontWeight="700" fill="currentColor" fontFamily="Georgia, serif">
          B
        </text>
      ) : null}
      {name === 'italic' ? (
        <text x="12" y="16.8" textAnchor="middle" fontSize="14.5" fontStyle="italic" fill="currentColor" fontFamily="Georgia, serif">
          I
        </text>
      ) : null}
      {name === 'strike' ? (
        <text x="12" y="16.8" textAnchor="middle" fontSize="14.5" fontWeight="600" fill="currentColor" fontFamily="Georgia, serif">
          S
        </text>
      ) : null}
      {name === 'code' ? <path {...p} d="m9 8-3.5 4L9 16M15 8l3.5 4L15 16" /> : null}
      {name === 'link' ? (
        <path {...p} d="M10.2 13.2a3.6 3.6 0 0 0 5.2.4l1.8-1.8a3.6 3.6 0 0 0-5.1-5.1l-1 1M13.8 10.8a3.6 3.6 0 0 0-5.2-.4l-1.8 1.8a3.6 3.6 0 0 0 5.1 5.1l1-1" />
      ) : null}
      {name === 'quote' ? <path {...p} d="M6.5 16.5c.2-3.6 1.6-5.8 4-6.8M13.5 16.5c.2-3.6 1.6-5.8 4-6.8" /> : null}
      {name === 'bullet' ? <path {...p} d="M9 7h10M9 12h10M9 17h10M5 7h.01M5 12h.01M5 17h.01" /> : null}
      {name === 'ordered' ? <path {...p} d="M10 7h9M10 12h9M10 17h9M4.5 6.2h2.2M5.6 6.2v2.6M4.6 15h2.2L4.6 17.4h2.2" /> : null}
      {name === 'task' ? (
        <>
          <rect {...p} x="5" y="5" width="14" height="14" rx="3" />
          <path {...p} d="m8.5 12 2.3 2.3 4.7-5.2" />
        </>
      ) : null}
      {name === 'math' ? (
        <text x="12" y="16.5" textAnchor="middle" fontSize="13.5" fontWeight="600" fill="currentColor" fontFamily="Georgia, 'Times New Roman', serif">
          ∑
        </text>
      ) : null}
      {name === 'clip-more' ? (
        <>
          <path {...p} d="M7 10h10M7 14h6" />
          <circle {...p} cx="12" cy="6.5" r="2.5" />
        </>
      ) : null}
      {name === 'turn' ? <path {...p} d="M5 6h14M5 12h11M5 18h8" /> : null}
      {name === 'insert' ? <path {...p} d="M12 5v14M5 12h14" /> : null}
      {name === 'chevron' ? <path {...p} d="m10 6 6 6-6 6" /> : null}
    </svg>
  )
}

function Tile({
  item,
  on,
  onPick,
}: {
  item: TileItem
  on: boolean
  onPick: (action: EditorAction) => void
}) {
  return (
    <button
      type="button"
      className={`emd__tile ${on ? 'is-on' : ''} ${item.danger ? 'is-danger' : ''}`}
      title={`${item.label}${item.hint ? ` (${item.hint})` : ''}`}
      aria-label={item.label}
      onClick={() => onPick(item.action)}
    >
      <EmdIcon name={item.icon} />
    </button>
  )
}

function ListRow({
  item,
  on,
  onPick,
}: {
  item: ListItem
  on: boolean
  onPick: (action: EditorAction) => void
}) {
  return (
    <button
      type="button"
      role="menuitem"
      className={`emd__row ${on ? 'is-on' : ''} ${item.level ? `is-h${item.level}` : ''}`}
      onClick={() => onPick(item.action)}
    >
      <span className="emd__row-label">{item.label}</span>
      {item.hint ? <span className="emd__row-hint">{item.hint}</span> : null}
    </button>
  )
}

export function EditorMenu({ x, y, active = [], mode = 'doc', onClose, onAction }: Props) {
  const ref = useRef<HTMLDivElement>(null)
  const [sub, setSub] = useState<'clip' | 'turn' | 'insert' | null>(null)
  const [subShift, setSubShift] = useState(0)
  const [subLeft, setSubLeft] = useState(false)
  const on = new Set(active)

  useEffect(() => {
    const onDown = (event: MouseEvent) => {
      if (event.button === 2) return
      if (!ref.current?.contains(event.target as Node)) onClose()
    }
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose()
    }
    window.addEventListener('mousedown', onDown)
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('mousedown', onDown)
      window.removeEventListener('keydown', onKey)
    }
  }, [onClose])

  const run = (action: EditorAction) => {
    onAction(action)
    onClose()
  }

  const width = 248
  const height = mode === 'code' ? 240 : 352
  let left = x
  let top = y
  if (left + width > window.innerWidth - 8) left = window.innerWidth - width - 8
  if (top + height > window.innerHeight - 8) top = window.innerHeight - height - 8
  left = Math.max(8, left)
  top = Math.max(8, top)

  const openSub = (id: 'clip' | 'turn' | 'insert', event: ReactMouseEvent<HTMLElement>) => {
    const rect = event.currentTarget.getBoundingClientRect()
    const subHeight = id === 'turn' ? 332 : id === 'clip' ? 120 : 196
    const overflow = rect.top + subHeight - (window.innerHeight - 8)
    setSubShift(overflow > 0 ? -overflow : 0)
    setSubLeft(rect.right + 212 > window.innerWidth)
    setSub(id)
  }

  const subPanel = (id: 'clip' | 'turn' | 'insert', items: ListItem[]) =>
    sub === id ? (
      <div className={`emd__sub ${subLeft ? 'is-left' : ''}`} style={{ top: subShift }} role="menu">
        {items.map((item) => (
          <ListRow key={item.action} item={item} on={on.has(item.action)} onPick={run} />
        ))}
      </div>
    ) : null

  const entry = (
    id: 'clip' | 'turn' | 'insert',
    label: string,
    icon: IconName,
    items: ListItem[],
    activeHint: boolean
  ) => (
    <div className="emd__entry" onMouseEnter={(event) => openSub(id, event)}>
      <button type="button" className={`emd__entry-btn ${activeHint ? 'is-on' : ''}`} onClick={(event) => openSub(id, event)}>
        <span className="emd__entry-ico">
          <EmdIcon name={icon} />
        </span>
        <span className="emd__entry-label">{label}</span>
        <span className="emd__entry-chev">
          <EmdIcon name="chevron" />
        </span>
      </button>
      {subPanel(id, items)}
    </div>
  )

  // 代码块内：插入 / 段落结构对 CM 没有意义，只保留文本编辑类操作
  if (mode === 'code') {
    return (
      <div
        ref={ref}
        className="emd"
        style={{ left, top, width }}
        role="menu"
        onMouseDown={(event) => event.preventDefault()}
        onContextMenu={(event) => event.preventDefault()}
      >
        <div className="emd__grid emd__grid--4" onMouseEnter={() => setSub(null)}>
          {CLIP_TILES.map((item) => (
            <Tile key={item.action} item={item} on={false} onPick={run} />
          ))}
        </div>
        <div className="emd__list">
          {entry('clip', '复制 / 粘贴为…', 'clip-more', CLIP_MORE, false)}
          {CODE_ROWS.map((item) => (
            <ListRow key={item.action} item={item} on={false} onPick={run} />
          ))}
        </div>
      </div>
    )
  }

  return (
    <div
      ref={ref}
      className="emd"
      style={{ left, top, width }}
      role="menu"
      onMouseDown={(event) => event.preventDefault()}
      onContextMenu={(event) => event.preventDefault()}
    >
      <div className="emd__grid emd__grid--4" onMouseEnter={() => setSub(null)}>
        {CLIP_TILES.map((item) => (
          <Tile key={item.action} item={item} on={false} onPick={run} />
        ))}
      </div>
      <div className="emd__grid emd__grid--5" onMouseEnter={() => setSub(null)}>
        {FORMAT_TILES.map((item) => (
          <Tile key={item.action} item={item} on={on.has(item.action)} onPick={run} />
        ))}
      </div>
      <div className="emd__list">
        {entry('clip', '复制 / 粘贴为…', 'clip-more', CLIP_MORE, false)}
        {entry('turn', '段落与结构', 'turn', TURN, TURN.some((item) => on.has(item.action)))}
        {entry('insert', '插入', 'insert', INSERT, INSERT.some((item) => on.has(item.action)))}
      </div>
    </div>
  )
}