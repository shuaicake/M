import { useEffect, useState } from 'react'
import { useWeft } from '../store'
import type { FileNode } from '../types'
import { Icon } from './Icons'
import { ContextMenu, type MenuItem } from './ContextMenu'
import { NameDialog } from './NameDialog'
import { bridge } from '../lib/bridge'

type DialogState =
  | { mode: 'file' | 'dir'; dir: string }
  | { mode: 'rename'; node: FileNode }
  | null

export function FileTree() {
  const tree = useWeft((state) => state.tree)
  const rootPath = useWeft((state) => state.rootPath)
  const expanded = useWeft((state) => state.expanded)
  const activePath = useWeft((state) => state.activePath)
  const docs = useWeft((state) => state.docs)
  const toggleExpanded = useWeft((state) => state.toggleExpanded)
  const expandDirChildren = useWeft((state) => state.expandDirChildren)
  const openFile = useWeft((state) => state.openFile)
  const createNode = useWeft((state) => state.createNode)
  const renameNode = useWeft((state) => state.renameNode)
  const deleteNode = useWeft((state) => state.deleteNode)
  const openFolder = useWeft((state) => state.openFolder)
  const showToast = useWeft((state) => state.showToast)

  const [menu, setMenu] = useState<{ x: number; y: number; node: FileNode } | null>(null)
  const [dialog, setDialog] = useState<DialogState>(null)

  const dirtyPaths = new Set(docs.filter((doc) => doc.dirty).map((doc) => doc.path))

  const buildMenu = (node: FileNode): MenuItem[] => {
    const isVirtual = node.path.startsWith('weft://')
    if (node.type === 'dir') {
      return [
        { label: '新建文件', icon: 'file', onClick: () => setDialog({ mode: 'file', dir: node.path }) },
        { label: '新建文件夹', icon: 'folder-plus', onClick: () => setDialog({ mode: 'dir', dir: node.path }) },
        { separator: true, label: 'sep' },
        {
          label: '在资源管理器中显示',
          icon: 'external',
          onClick: () => void bridge.fs.showInFolder(node.path),
        },
        { separator: true, label: 'sep2' },
        { label: '重命名', icon: 'edit', onClick: () => setDialog({ mode: 'rename', node }) },
        { label: '移入回收站', icon: 'trash', danger: true, onClick: () => void deleteNode(node.path) },
      ]
    }
    return [
      ...(node.openable
        ? [{ label: '打开', icon: 'file' as const, onClick: () => void openFile(node.path) }]
        : []),
      {
        label: '在资源管理器中显示',
        icon: 'external',
        onClick: () => void (isVirtual ? showToast('演示文件不支持此操作') : bridge.fs.showInFolder(node.path)),
      },
      { separator: true, label: 'sep' },
      { label: '重命名', icon: 'edit', onClick: () => setDialog({ mode: 'rename', node }) },
      { label: '移入回收站', icon: 'trash', danger: true, onClick: () => void deleteNode(node.path) },
    ]
  }

  const renderNode = (node: FileNode, depth: number) => {
    const isDir = node.type === 'dir'
    const isOpen = Boolean(expanded[node.path])
    const isActive = activePath === node.path
    return (
      <div key={node.path}>
        <div
          className={`tree-row ${isDir ? 'is-dir' : ''} ${isActive ? 'is-active' : ''}`}
          style={{ paddingLeft: 6 + depth * 13 }}
          data-tree-path={node.path}
          onClick={() => {
            if (isDir) {
              const willOpen = !expanded[node.path]
              toggleExpanded(node.path)
              if (willOpen && node.shallow) void expandDirChildren(node.path)
            } else if (node.openable) void openFile(node.path)
            else showToast('暂不支持预览该文件类型')
          }}
          onContextMenu={(event) => {
            event.preventDefault()
            setMenu({ x: event.clientX, y: event.clientY, node })
          }}
          title={node.path}
        >
          {isDir ? (
            <span className={`tree-row__chevron ${isOpen ? 'is-open' : ''}`}>
              <Icon name="chevron" size={12} strokeWidth={2} />
            </span>
          ) : (
            <span style={{ width: 14, flex: 'none' }} />
          )}
          <span className="tree-row__icon">
            <Icon name={isDir ? (isOpen ? 'folder-open' : 'folder') : 'file'} size={15} />
          </span>
          <span className={`tree-row__name ${!isDir && !node.openable ? 'is-unsupported' : ''}`}>
            {node.name}
          </span>
          {!isDir && dirtyPaths.has(node.path) ? <span className="tree-row__dirty" /> : null}
          <button
            className="tree-row__more"
            onClick={(event) => {
              event.stopPropagation()
              const rect = (event.currentTarget as HTMLElement).getBoundingClientRect()
              setMenu({ x: rect.left, y: rect.bottom + 4, node })
            }}
          >
            <Icon name="dots" size={14} />
          </button>
        </div>
        {isDir && isOpen && node.children
          ? node.children.map((child) => renderNode(child, depth + 1))
          : null}
      </div>
    )
  }

  if (!rootPath) {
    return (
      <div className="sidebar__empty">
        还没有打开文件夹。
        <br />
        选择一篇想写的 Markdown，或者直接打开一个笔记目录。
        <div className="sidebar__empty-actions">
          <button className="is-primary" onClick={() => void openFolder()}>
            打开文件夹
          </button>
          <button onClick={() => void useWeft.getState().openFileDialog()}>打开文件</button>
        </div>
      </div>
    )
  }

  return (
    <>
      {tree?.children?.length ? (
        <div className="tree">{tree.children.map((child) => renderNode(child, 0))}</div>
      ) : (
        <div className="sidebar__empty">
          这个文件夹还是空的。
          <div>
            <button onClick={() => setDialog({ mode: 'file', dir: rootPath })}>新建第一篇</button>
          </div>
        </div>
      )}

      {menu ? (
        <ContextMenu x={menu.x} y={menu.y} items={buildMenu(menu.node)} onClose={() => setMenu(null)} />
      ) : null}

      {dialog ? (
        <NameDialog
          title={
            dialog.mode === 'rename'
              ? '重命名'
              : dialog.mode === 'dir'
                ? '新建文件夹'
                : '新建 Markdown 文件'
          }
          placeholder={dialog.mode === 'dir' ? '文件夹名称' : '例如：新的想法.md'}
          defaultValue={dialog.mode === 'rename' ? dialog.node.name : ''}
          confirmText={dialog.mode === 'rename' ? '重命名' : '创建'}
          onCancel={() => setDialog(null)}
          onConfirm={(value) => {
            if (dialog.mode === 'rename') {
              void renameNode(dialog.node.path, value)
            } else {
              void createNode(dialog.dir, dialog.mode, value)
            }
            setDialog(null)
          }}
        />
      ) : null}
    </>
  )
}
