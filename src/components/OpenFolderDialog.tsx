import { useEffect, useRef, useState } from 'react'
import { Icon, type IconName } from './Icons'

type OpenMode = 'this' | 'new'

interface Props {
  /** 已选中的文件夹绝对路径 */
  folder: string
  onChoose: (mode: OpenMode, remember: boolean) => void
  onCancel: () => void
}

const OPTIONS: { mode: OpenMode; icon: IconName; label: string; hint: string }[] = [
  { mode: 'this', icon: 'panel', label: '在当前窗口打开', hint: '替换当前工作区，适合接着写这一个项目' },
  { mode: 'new', icon: 'external', label: '在新窗口打开', hint: '保留当前窗口，两个项目可以并排对照' },
]

function splitPath(path: string) {
  const parts = path.split(/[\\/]/).filter(Boolean)
  const name = parts[parts.length - 1] ?? path
  const parent = parts.slice(0, -1).join('\\')
  return { name, parent }
}

/**
 * 打开文件夹时询问「在哪个窗口打开」。
 * 用应用内弹窗而不是 Electron 的原生 messageBox：Windows 上非通用按钮会被渲染成
 * 整行命令链接（箭头 + 卡片），跟深色界面完全不搭，且取消会被排成第三个动作。
 * 顺序按本应用既有对话框惯例：选项做主决策，取消固定在底部左侧当退路。
 */
export function OpenFolderDialog({ folder, onChoose, onCancel }: Props) {
  const [active, setActive] = useState(0)
  const [remember, setRemember] = useState(false)
  const cardRef = useRef<HTMLDivElement>(null)
  const optionRefs = useRef<Array<HTMLButtonElement | null>>([])
  const { name, parent } = splitPath(folder)

  useEffect(() => {
    // 先聚焦第一项：Enter 直接确认默认动作，Esc 走取消
    optionRefs.current[0]?.focus()
  }, [])

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        onCancel()
        return
      }
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault()
        const next = event.key === 'ArrowDown' ? (active + 1) % OPTIONS.length : (active + OPTIONS.length - 1) % OPTIONS.length
        setActive(next)
        optionRefs.current[next]?.focus()
      }
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [active, onCancel])

  return (
    <div className="folder-ask__overlay" onMouseDown={onCancel}>
      <div
        ref={cardRef}
        className="folder-ask"
        role="dialog"
        aria-modal="true"
        aria-labelledby="folder-ask-title"
        onMouseDown={(event) => event.stopPropagation()}
      >
        <header className="folder-ask__head">
          <span className="folder-ask__eyebrow">打开文件夹</span>
          <button className="folder-ask__close" onClick={onCancel} aria-label="取消">
            <Icon name="close" size={13} />
          </button>
        </header>

        <h2 className="folder-ask__title" id="folder-ask-title">
          在哪个窗口打开？
        </h2>

        <div className="folder-ask__target" title={folder}>
          <Icon name="folder-open" size={15} />
          <span className="folder-ask__name">{name}</span>
          {parent ? <span className="folder-ask__path">{parent}</span> : null}
        </div>

        <div className="folder-ask__options">
          {OPTIONS.map((option, index) => (
            <button
              key={option.mode}
              ref={(el) => {
                optionRefs.current[index] = el
              }}
              className={`folder-ask__option${index === active ? ' is-active' : ''}`}
              data-mode={option.mode}
              onMouseEnter={() => setActive(index)}
              onFocus={() => setActive(index)}
              onClick={() => onChoose(option.mode, remember)}
            >
              <span className="folder-ask__option-icon">
                <Icon name={option.icon} size={16} />
              </span>
              <span className="folder-ask__option-text">
                <span className="folder-ask__option-label">{option.label}</span>
                <span className="folder-ask__option-hint">{option.hint}</span>
              </span>
            </button>
          ))}
        </div>

        <footer className="folder-ask__foot">
          <label className="folder-ask__remember">
            <input type="checkbox" checked={remember} onChange={(event) => setRemember(event.target.checked)} />
            <span>记住选择，下次不再询问</span>
          </label>
          <button className="folder-ask__cancel" onClick={onCancel}>
            取消
          </button>
        </footer>
      </div>
    </div>
  )
}
