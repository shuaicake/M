import { useEffect, useMemo, useState } from 'react'
import { useWeft } from '../store'
import { countWords } from '../lib/text'
import { getCodeEditorStatus, subscribeCodeEditorStatus, type CodeEditorStatus } from '../lib/code-editor-status'
import { Icon } from './Icons'
import type { EditorMode } from '../types'

const modes: { id: EditorMode; label: string }[] = [
  { id: 'wysiwyg', label: '编辑' },
  { id: 'source', label: '源码分栏' },
  { id: 'read', label: '阅读' },
]

export function StatusBar() {
  const docs = useWeft((state) => state.docs)
  const activePath = useWeft((state) => state.activePath)
  const mode = useWeft((state) => state.settings.editorMode)
  const setMode = useWeft((state) => state.setMode)
  const fontSize = useWeft((state) => state.settings.fontSize)
  const setFontSize = useWeft((state) => state.setFontSize)

  const active = docs.find((doc) => doc.path === activePath)
  const stats = useMemo(() => countWords(active?.content ?? ''), [active?.content])
  const isCode = active?.kind === 'code'
  const isImage = active?.kind === 'image'

  const [codeStatus, setCodeStatus] = useState<CodeEditorStatus | null>(() => getCodeEditorStatus())
  useEffect(() => subscribeCodeEditorStatus(setCodeStatus), [])

  return (
    <div className="statusbar">
      {isImage ? (
        <span className="statusbar__item">图片 · 只读查看</span>
      ) : isCode ? (
        <span className="statusbar__item">
          {codeStatus ? `${codeStatus.line} 行 · ${codeStatus.col} 列` : '—'}
          <span style={{ opacity: 0.55 }}>·</span>
          {active?.content.length.toLocaleString() ?? 0} 字符
        </span>
      ) : (
        <span className="statusbar__item">
          {stats.words} 字
          <span style={{ opacity: 0.55 }}>·</span>
          {stats.chars} 字符
        </span>
      )}
      {isImage ? null : (
        <span className="statusbar__item">
          <Icon name="file" size={11} />
          {active ? (active.dirty ? '未保存' : '已保存') : '未打开文档'}
        </span>
      )}
      <span className="statusbar__spacer" />
      {isImage ? null : isCode ? (
        <span className="statusbar__item">{codeStatus?.language || '纯文本'}</span>
      ) : (
        <>
          <span className="statusbar__item" style={{ gap: 2 }}>
            <button className="icon-btn" style={{ width: 20, height: 20 }} onClick={() => setFontSize(fontSize - 1)} title="减小字号">
              −
            </button>
            <span style={{ minWidth: 24, textAlign: 'center' }}>{fontSize}</span>
            <button className="icon-btn" style={{ width: 20, height: 20 }} onClick={() => setFontSize(fontSize + 1)} title="增大字号">
              +
            </button>
          </span>
          <span className="segmented">
            {modes.map((item) => (
              <button
                key={item.id}
                className={mode === item.id ? 'is-active' : ''}
                onClick={() => setMode(item.id)}
                title={item.label}
              >
                {item.label}
              </button>
            ))}
          </span>
        </>
      )}
    </div>
  )
}
