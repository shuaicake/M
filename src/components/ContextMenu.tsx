import { useEffect, useRef } from 'react'
import { Icon, type IconName } from './Icons'

export interface MenuItem {
  label: string
  icon?: IconName
  hint?: string
  danger?: boolean
  separator?: boolean
  onClick?: () => void
}

interface Props {
  x: number
  y: number
  items: MenuItem[]
  onClose: () => void
}

export function ContextMenu({ x, y, items, onClose }: Props) {
  const ref = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const onDown = (event: MouseEvent) => {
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

  const left = Math.min(x, window.innerWidth - 200)
  const top = Math.min(y, window.innerHeight - items.length * 34 - 20)

  return (
    <div ref={ref} className="ctx-menu" style={{ left, top }}>
      {items.map((item, index) =>
        item.separator ? (
          <div key={`sep-${index}`} className="ctx-menu__sep" />
        ) : (
          <button
            key={`${item.label}-${index}`}
            className={`ctx-menu__item ${item.danger ? 'is-danger' : ''}`}
            onClick={() => {
              item.onClick?.()
              onClose()
            }}
          >
            {item.icon ? <Icon name={item.icon} size={15} /> : null}
            <span>{item.label}</span>
            {item.hint ? <span className="ctx-menu__hint">{item.hint}</span> : null}
          </button>
        )
      )}
    </div>
  )
}
