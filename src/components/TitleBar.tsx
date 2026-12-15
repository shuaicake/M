import { Fragment, useEffect, useState } from 'react'
import { useWeft } from '../store'
import { Icon, WeftMark } from './Icons'
import { bridge } from '../lib/bridge'

export function TitleBar() {
  const docs = useWeft((state) => state.docs)
  const activePath = useWeft((state) => state.activePath)
  const rootPath = useWeft((state) => state.rootPath)
  const openFolder = useWeft((state) => state.openFolder)
  const revealInTree = useWeft((state) => state.revealInTree)
  const focusMode = useWeft((state) => state.settings.focusMode)
  const setFocusMode = useWeft((state) => state.setFocusMode)
  const [maximized, setMaximized] = useState(false)

  const active = docs.find((doc) => doc.path === activePath)

  useEffect(() => {
    void bridge.window.isMaximized().then(setMaximized)
    const off = bridge.window.onMaximized(setMaximized)
    return off
  }, [])

  const folderName = rootPath ? rootPath.split(/[\\/]/).filter(Boolean).pop() : '未选择工作区'

  const docPath = active && !active.path.startsWith('weft://') ? active.path : null

  const relativeParts =
    active && rootPath && docPath && docPath.startsWith(rootPath)
      ? docPath.slice(rootPath.length).split(/[\\/]/).filter(Boolean)
      : []
  const crumbs = relativeParts.map((name, index) => ({
    name,
    full: `${rootPath}\\${relativeParts.slice(0, index + 1).join('\\')}`,
    isFile: index === relativeParts.length - 1,
  }))

  return (
    <header
      className="titlebar"
      onDoubleClick={(event) => {
        if ((event.target as HTMLElement).closest('button')) return
        void bridge.window.maximize()
      }}
    >
      <div className="titlebar__brand">
        <WeftMark size={23} />
      </div>
      <div className="titlebar__divider" />
      <div className="titlebar__doc">
        <button
          className="titlebar__crumb"
          title={rootPath ?? '打开文件夹'}
          onClick={() => (rootPath ? void revealInTree(rootPath) : void openFolder())}
        >
          {folderName}
        </button>
        {crumbs.map((crumb) => (
          <Fragment key={crumb.full}>
            <span className="titlebar__crumb-sep">/</span>
            {crumb.isFile ? (
              <button
                className="titlebar__crumb is-current"
                title={crumb.full}
                onClick={() => void revealInTree(crumb.full)}
              >
                {crumb.name}
                {active?.dirty ? ' •' : ''}
              </button>
            ) : (
              <button
                className="titlebar__crumb"
                title={crumb.full}
                onClick={() => void revealInTree(crumb.full)}
              >
                {crumb.name}
              </button>
            )}
          </Fragment>
        ))}
        {active && !crumbs.length ? (
          <>
            <span className="titlebar__crumb-sep">/</span>
            <strong>
              {active.name}
              {active.dirty ? ' •' : ''}
            </strong>
          </>
        ) : null}
      </div>
      <div className="titlebar__spacer" />
      {focusMode ? (
        <button
          className="focus-exit"
          title="退出专注模式 (Esc)"
          onClick={() => setFocusMode(false)}
        >
          <Icon name="focus" size={14} />
          退出专注
        </button>
      ) : null}
      <div className="window-controls">
        <button title="最小化" onClick={() => void bridge.window.minimize()}>
          <Icon name="minimize" size={15} />
        </button>
        <button title={maximized ? '还原' : '最大化'} onClick={() => void bridge.window.maximize()}>
          <Icon name={maximized ? 'restore' : 'maximize'} size={13} />
        </button>
        <button className="is-close" title="关闭" onClick={() => void bridge.window.close()}>
          <Icon name="close" size={15} />
        </button>
      </div>
    </header>
  )
}
