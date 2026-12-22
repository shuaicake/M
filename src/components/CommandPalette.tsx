import { useEffect, useMemo, useRef, useState } from 'react'
import { useWeft } from '../store'
import { Icon, type IconName } from './Icons'
import { DIAGRAM_PRESETS } from '../lib/diagrams'
import { bridge } from '../lib/bridge'
import { jumpCodeEditorWhenReady } from '../lib/code-editor-registry'
import { actionAccel } from '../lib/keymap'
import type { FileNode } from '../types'

function loadExport() {
  return import('../lib/export')
}

interface Entry {
  id: string
  label: string
  hint?: string
  icon: IconName
  group: string
  detail?: string
  run: () => void
}

function flattenFiles(node: FileNode | null, out: FileNode[] = []) {
  if (!node) return out
  if (node.type === 'file' && node.openable) out.push(node)
  node.children?.forEach((child) => flattenFiles(child, out))
  return out
}

export function CommandPalette() {
  const palette = useWeft((state) => state.palette)
  const setPalette = useWeft((state) => state.setPalette)
  if (palette === 'none') return null
  return <Palette mode={palette} onClose={() => setPalette('none')} />
}

function Palette({ mode, onClose }: { mode: 'commands' | 'quickopen' | 'recent'; onClose: () => void }) {
  const store = useWeft
  const docs = useWeft((state) => state.docs)
  const tree = useWeft((state) => state.tree)
  const activePath = useWeft((state) => state.activePath)
  const recentFiles = useWeft((state) => state.settings.recentFiles)
  const headings = useWeft((state) => state.headings)
  const [query, setQuery] = useState('')
  const [index, setIndex] = useState(0)
  const inputRef = useRef<HTMLInputElement>(null)
  const listRef = useRef<HTMLDivElement>(null)

  const active = docs.find((doc) => doc.path === activePath)

  const commands = useMemo<Entry[]>(() => {
    const state = store.getState()
    const items: Entry[] = [
      {
        id: 'new-file',
        label: '新建文件',
        hint: 'Ctrl+N',
        icon: 'plus',
        group: '文件',
        run: () => window.dispatchEvent(new CustomEvent('weft:new-file')),
      },
      {
        id: 'new-folder',
        label: '新建文件夹',
        icon: 'folder-plus',
        group: '文件',
        run: () => window.dispatchEvent(new CustomEvent('weft:new-folder')),
      },
      {
        id: 'open-folder',
        label: '打开文件夹…',
        hint: 'Ctrl+O',
        icon: 'folder-open',
        group: '文件',
        run: () => void state.openFolder(),
      },
      {
        id: 'new-window',
        label: '新建窗口',
        icon: 'panel',
        group: '文件',
        run: () => void bridge.window.openNew(),
      },
      {
        id: 'open-file',
        label: '打开文件…',
        hint: 'Ctrl+Shift+O',
        icon: 'file',
        group: '文件',
        run: () => void state.openFileDialog(),
      },
      {
        id: 'save',
        label: '保存当前文档',
        hint: 'Ctrl+S',
        icon: 'save',
        group: '文件',
        run: () => {
          if (state.activePath) void state.saveDoc(state.activePath, true)
        },
      },
      {
        id: 'save-as',
        label: '另存为…',
        hint: 'Ctrl+Shift+S',
        icon: 'save',
        group: '文件',
        run: () => void state.saveActiveAs(),
      },
      {
        id: 'find',
        label: '在当前文档查找…',
        hint: actionAccel(state.settings, 'find'),
        icon: 'search',
        group: '查找',
        run: () => state.openFind(undefined, false),
      },
      {
        id: 'replace',
        label: '在当前文档替换…',
        hint: actionAccel(state.settings, 'replace'),
        icon: 'edit',
        group: '查找',
        run: () => state.openFind(undefined, true),
      },
      {
        id: 'export-pdf',
        label: '导出 PDF',
        icon: 'pdf',
        group: '导出',
        run: () => {
          if (!active || active.kind !== 'markdown') return
          state.showToast('正在导出 PDF…')
          void loadExport()
            .then(({ exportPdf }) =>
              exportPdf(
                active.name,
                active.content,
                active.path.startsWith('weft://') ? null : active.path
              )
            )
            .then((result) => {
              if (result) state.showToast(`已导出 ${result.fileName}`)
            })
            .catch((error) => {
              state.showToast(error instanceof Error ? error.message : 'PDF 导出失败', 'error')
            })
        },
      },
      {
        id: 'export-html',
        label: '导出 HTML 文档',
        icon: 'html',
        group: '导出',
        run: () => {
          if (!active || active.kind !== 'markdown') return
          state.showToast('正在导出 HTML…')
          void loadExport()
            .then(({ exportHtml }) =>
              exportHtml(
                active.content,
                active.name,
                active.path.startsWith('weft://') ? null : active.path
              )
            )
            .then((result) => {
              if (result) state.showToast(`已导出 ${result.fileName}`)
            })
            .catch((error) => {
              state.showToast(error instanceof Error ? error.message : 'HTML 导出失败', 'error')
            })
        },
      },
      {
        id: 'export-docx',
        label: '导出 Word 文档',
        icon: 'docx',
        group: '导出',
        run: () => {
          if (!active || active.kind !== 'markdown') return
          state.showToast('正在导出 Word…')
          void loadExport()
            .then(({ exportWord }) =>
              exportWord(
                active.content,
                active.name,
                active.path.startsWith('weft://') ? null : active.path
              )
            )
            .then((result) => {
              if (result) state.showToast(`已导出 ${result.fileName}`)
            })
            .catch((error) => {
              state.showToast(error instanceof Error ? error.message : 'Word 导出失败', 'error')
            })
        },
      },
      {
        id: 'capture-screen',
        label: '截图（框选 / 标注 / 贴图）',
        hint: 'Ctrl+Alt+X',
        icon: 'camera',
        group: '工具',
        run: () => void bridge.capture.start(),
      },
      {
        id: 'mode-wysiwyg',
        label: '切换到编辑',
        icon: 'eye',
        group: '视图',
        run: () => state.setMode('wysiwyg'),
      },
      {
        id: 'mode-source',
        label: '切换到源码分栏',
        hint: 'Ctrl+\\',
        icon: 'split',
        group: '视图',
        run: () => state.setMode('source'),
      },
      {
        id: 'mode-read',
        label: '切换到阅读模式',
        icon: 'source',
        group: '视图',
        run: () => state.setMode('read'),
      },
      {
        id: 'focus',
        label: '切换专注模式',
        icon: 'focus',
        group: '视图',
        run: () => state.setFocusMode(!state.settings.focusMode),
      },
      {
        id: 'theme',
        label: '切换深浅主题',
        icon: 'sun',
        group: '视图',
        run: () => void state.toggleTheme(),
      },
      {
        id: 'sidebar',
        label: '收起 / 展开侧栏',
        icon: 'panel',
        group: '视图',
        run: () => state.toggleSidebar(),
      },
      {
        id: 'insert-code',
        label: '插入代码块',
        hint: 'Ctrl+Shift+K',
        icon: 'source',
        group: '编辑',
        run: () => window.dispatchEvent(new CustomEvent('weft:insert-code')),
      },
      {
        id: 'inline-code',
        label: '行内代码',
        hint: 'Ctrl+Shift+`',
        icon: 'edit',
        group: '编辑',
        run: () => window.dispatchEvent(new CustomEvent('weft:toggle-code')),
      },
      ...DIAGRAM_PRESETS.map<Entry>((preset) => ({
        id: `diagram-${preset.id}`,
        label: `插入${preset.label}`,
        hint: preset.hint,
        icon: 'diagram',
        group: '图表',
        run: () =>
          window.dispatchEvent(
            new CustomEvent('weft:insert-diagram', { detail: { presetId: preset.id } })
          ),
      })),
    ]
    return items
  }, [active, store])

  const files = useMemo(() => flattenFiles(tree), [tree])

  const entries = useMemo<Entry[]>(() => {
    const raw = query.trim()
    // “文件名:行号” → 打开后跳到那一行（代码文件）
    const target = /^(.*?):(\d+)$/.exec(raw)
    const keyword = (target ? target[1] : raw).trim().toLowerCase()
    const line = target ? Number(target[2]) : 0
    const openWithLine = (path: string) => {
      const state = useWeft.getState()
      void state.openFile(path).then(() => {
        if (line > 0) jumpCodeEditorWhenReady(path, line)
      })
    }
    if (mode === 'recent') {
      return recentFiles
        .filter((path) => !keyword || path.toLowerCase().includes(keyword))
        .slice(0, 40)
        .map<Entry>((path) => ({
          id: path,
          label: path.split(/[\\/]/).pop() || path,
          detail: path,
          hint: path.replace(/[\\/][^\\/]*$/, '').split(/[\\/]/).pop(),
          icon: 'file',
          group: '最近',
          run: () => openWithLine(path),
        }))
    }
    if (mode === 'quickopen') {
      if (raw.startsWith('@')) {
        const keyword = raw.slice(1).trim().toLowerCase()
        return headings
          .filter((heading) => !keyword || heading.text.toLowerCase().includes(keyword))
          .slice(0, 60)
          .map<Entry>((heading) => ({
            id: `sym:${heading.id}`,
            label: heading.text,
            detail: `H${heading.level}`,
            hint: '标题',
            icon: 'outline',
            group: '当前文档符号',
            run: () =>
              window.dispatchEvent(
                new CustomEvent('weft:goto-heading', {
                  detail: { text: heading.text, line: heading.line },
                })
              ),
          }))
      }
      return files
        .filter((file) => !keyword || file.path.toLowerCase().includes(keyword))
        .slice(0, 60)
        .map<Entry>((file) => ({
          id: file.path,
          label: file.name,
          detail: file.path,
          hint: file.path.replace(/[\\/][^\\/]*$/, '').split(/[\\/]/).pop(),
          icon: 'file',
          group: '文件',
          run: () => openWithLine(file.path),
        }))
    }
    return commands
      .filter((entry) => !keyword || `${entry.label}${entry.group}`.toLowerCase().includes(keyword))
      .slice(0, 40)
  }, [commands, files, headings, mode, query, recentFiles])

  useEffect(() => {
    inputRef.current?.focus()
  }, [])

  useEffect(() => {
    setIndex(0)
  }, [query, mode])

  useEffect(() => {
    const item = listRef.current?.querySelector<HTMLElement>(`[data-index="${index}"]`)
    item?.scrollIntoView({ block: 'nearest' })
  }, [index])

  const runEntry = (entry: Entry | undefined) => {
    if (!entry) return
    onClose()
    entry.run()
  }

  let group = ''

  return (
    <div className="palette-overlay" onMouseDown={onClose}>
      <div className="palette" onMouseDown={(event) => event.stopPropagation()}>
        <div className="palette__input">
          <Icon name={mode === 'commands' ? 'search' : 'file'} size={16} />
          <input
            ref={inputRef}
            value={query}
            placeholder={
              mode === 'commands'
                ? '输入命令名称…'
                : mode === 'recent'
                  ? '最近打开的文件…'
                  : '文件名快速打开；输入 @ 搜索当前文档标题…'
            }
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'ArrowDown') {
                event.preventDefault()
                setIndex((value) => Math.min(entries.length - 1, value + 1))
              }
              if (event.key === 'ArrowUp') {
                event.preventDefault()
                setIndex((value) => Math.max(0, value - 1))
              }
              if (event.key === 'Enter') {
                event.preventDefault()
                runEntry(entries[index])
              }
              if (event.key === 'Escape') {
                event.preventDefault()
                onClose()
              }
            }}
          />
          <span className="palette__kbd">Esc</span>
        </div>
        <div className="palette__list" ref={listRef}>
          {entries.length === 0 ? (
            <div className="palette__empty">
              {mode === 'commands' ? '没有找到匹配的命令' : '没有找到匹配的文件'}
            </div>
          ) : (
            entries.map((entry, position) => {
              const showGroup = entry.group !== group
              group = entry.group
              return (
                <div key={entry.id}>
                  {showGroup ? <div className="palette__group">{entry.group}</div> : null}
                  <button
                    className={`palette__item ${position === index ? 'is-selected' : ''}`}
                    data-index={position}
                    onMouseEnter={() => setIndex(position)}
                    onClick={() => runEntry(entry)}
                    title={entry.detail}
                  >
                    <span className="palette__item-icon">
                      <Icon name={entry.icon} size={15} />
                    </span>
                    <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {entry.label}
                    </span>
                    {entry.hint ? <span className="palette__item-hint">{entry.hint}</span> : null}
                  </button>
                </div>
              )
            })
          )}
        </div>
      </div>
    </div>
  )
}
