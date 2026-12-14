import { useEffect, useRef, useState } from 'react'
import { Icon } from './Icons'
import { bridge } from '../lib/bridge'
import { useWeft } from '../store'

/**
 * 从系统资源管理器把文件 / 文件夹拖进窗口打开。
 *
 * 为什么单独做一层：
 * 1. 以前完全没有这个功能 —— 拖进来时 Chrome 想导航到 `file:///…`，
 *    被主进程的 `will-navigate` 拦掉，界面上什么都不发生，看起来像坏了；
 * 2. `will-navigate` 的拦截不能放开（那是安全边界），只能在渲染层自己接 drop；
 * 3. Electron 32 起 `File.path` 已被移除，真实路径只能由 preload 的
 *    `webUtils.getPathForFile` 给，所以路径一律走 `bridge.file.pathForFile`。
 *
 * 判定只认 `dataTransfer.types` 里含 `Files` 的拖拽：编辑器内部的块拖拽带的是
 * `text/html` / `text/plain`，不能被这里拦掉，否则六点手柄就拖不动了。
 */
export function FileDropOverlay() {
  const [active, setActive] = useState(false)
  /** dragenter/dragleave 会在每个子元素上成对触发，用计数判断「真的离开了窗口」 */
  const depth = useRef(0)
  const [count, setCount] = useState(0)

  useEffect(() => {
    const hasFiles = (event: DragEvent) => {
      const types = event.dataTransfer?.types
      if (!types) return false
      for (let i = 0; i < types.length; i += 1) if (types[i] === 'Files') return true
      return false
    }

    const onEnter = (event: DragEvent) => {
      if (!hasFiles(event)) return
      depth.current += 1
      if (depth.current === 1) {
        const items = event.dataTransfer?.items
        setCount(items ? Array.from(items).filter((item) => item.kind === 'file').length : 0)
        setActive(true)
      }
    }

    const onOver = (event: DragEvent) => {
      if (!hasFiles(event)) return
      // 必须阻止默认行为，否则 drop 事件根本不会派发
      event.preventDefault()
      // 拦在捕获阶段：不让 ProseMirror / CodeMirror 把文件当内容插进文档
      event.stopPropagation()
      if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy'
    }

    const onLeave = (event: DragEvent) => {
      if (!hasFiles(event)) return
      depth.current = Math.max(0, depth.current - 1)
      if (depth.current === 0) setActive(false)
    }

    const onDrop = (event: DragEvent) => {
      if (!hasFiles(event)) return
      event.preventDefault()
      event.stopPropagation()
      depth.current = 0
      setActive(false)

      const files = Array.from(event.dataTransfer?.files ?? [])
      const paths = files.map((file) => bridge.file.pathForFile(file)).filter(Boolean)
      if (!paths.length) {
        useWeft
          .getState()
          .showToast('拿不到文件路径，改用「打开文件」试试', 'error')
        return
      }
      void useWeft.getState().openDroppedPaths(paths)
    }

    // 全部挂在 window 的捕获阶段：编辑器内部的 drop 处理器都在冒泡阶段，
    // 这里先拿到就先把文件这一支摘走，块拖拽不受影响（类型不同，直接放过）
    window.addEventListener('dragenter', onEnter, true)
    window.addEventListener('dragover', onOver, true)
    window.addEventListener('dragleave', onLeave, true)
    window.addEventListener('drop', onDrop, true)
    return () => {
      window.removeEventListener('dragenter', onEnter, true)
      window.removeEventListener('dragover', onOver, true)
      window.removeEventListener('dragleave', onLeave, true)
      window.removeEventListener('drop', onDrop, true)
    }
  }, [])

  if (!active) return null

  return (
    <div className="file-drop" aria-hidden="true">
      <div className="file-drop__card">
        <span className="file-drop__icon">
          <Icon name="download" size={22} />
        </span>
        <span className="file-drop__title">松开以打开</span>
        <span className="file-drop__hint">
          {count > 1 ? `${count} 个项目 · ` : ''}
          文件会在编辑器里打开，文件夹会作为工作区
        </span>
      </div>
    </div>
  )
}
