import { useEffect, useRef, useState } from 'react'

interface Props {
  title: string
  placeholder?: string
  defaultValue?: string
  confirmText?: string
  onConfirm: (value: string) => void
  onCancel: () => void
}

export function NameDialog({
  title,
  placeholder,
  defaultValue = '',
  confirmText = '确定',
  onConfirm,
  onCancel,
}: Props) {
  const [value, setValue] = useState(defaultValue)
  const inputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    inputRef.current?.focus()
    const dot = defaultValue.lastIndexOf('.')
    if (dot > 0) inputRef.current?.setSelectionRange(0, dot)
    else inputRef.current?.select()
  }, [defaultValue])

  const submit = () => {
    const trimmed = value.trim()
    if (!trimmed) return
    onConfirm(trimmed)
  }

  return (
    <div className="palette-overlay" style={{ paddingTop: '22vh' }} onMouseDown={onCancel}>
      <div
        className="palette"
        style={{ width: 'min(420px, 80vw)', maxHeight: 'none' }}
        onMouseDown={(event) => event.stopPropagation()}
      >
        <div className="palette__input" style={{ height: 44, fontSize: 12 }}>
          {title}
        </div>
        <div style={{ padding: '16px 16px 6px' }}>
          <input
            ref={inputRef}
            value={value}
            placeholder={placeholder}
            onChange={(event) => setValue(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') submit()
              if (event.key === 'Escape') onCancel()
            }}
            style={{
              width: '100%',
              height: 38,
              padding: '0 12px',
              borderRadius: 8,
              border: '1px solid var(--border)',
              background: 'var(--surface)',
              color: 'var(--text)',
              fontSize: 13.5,
              outline: 'none',
            }}
          />
        </div>
        <div
          style={{
            display: 'flex',
            justifyContent: 'flex-end',
            gap: 8,
            padding: '10px 16px 16px',
          }}
        >
          <button className="pill-btn" onClick={onCancel}>
            取消
          </button>
          <button className="pill-btn is-primary" onClick={submit}>
            {confirmText}
          </button>
        </div>
      </div>
    </div>
  )
}
