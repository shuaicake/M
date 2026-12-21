import { useCallback, useEffect, useState } from 'react'
import { bridge } from '../lib/bridge'
import { useWeft } from '../store'
import { isVideoPath, mediaUrl } from '../lib/video-media'
import { VideoPlayer } from './VideoPlayer'

interface Props {
  path: string
  name: string
  active?: boolean
}

interface SiblingVideo {
  path: string
  name: string
}

function normalizedPath(path: string) {
  return path.replace(/\//g, '\\').toLowerCase()
}

/** 列出同目录的视频，用于上一个 / 下一个 */
async function loadSiblingVideos(path: string): Promise<{ list: SiblingVideo[]; index: number }> {
  try {
    const dir = path.replace(/[\\/][^\\/]*$/, '')
    const node = await bridge.fs.readTree(dir, 1)
    const list = (node.children || [])
      .filter((child) => child.type === 'file' && isVideoPath(child.path))
      .map((child) => ({ path: child.path, name: child.name }))
    const target = normalizedPath(path)
    return { list, index: list.findIndex((item) => normalizedPath(item.path) === target) }
  } catch {
    return { list: [], index: -1 }
  }
}

/**
 * 视频文件查看器（doc.kind === 'video'）：外层只负责同目录切歌、拖放换片、外部改写重载，
 * 播放界面本身由共用的 VideoPlayer 提供（与 Markdown 内嵌视频同一套控件）。
 */
export function VideoViewer({ path, name, active = true }: Props) {
  const [siblings, setSiblings] = useState<{ list: SiblingVideo[]; index: number }>({ list: [], index: -1 })
  const [reloadToken, setReloadToken] = useState(0)
  const [lastMtime, setLastMtime] = useState(0)

  // 文件在外部被改写 / 替换时 bump，换源重新加载
  const mtime = useWeft((state) => state.docs.find((doc) => doc.path === path)?.mtime ?? 0)
  useEffect(() => {
    if (mtime && lastMtime && mtime !== lastMtime) setReloadToken((n) => n + 1)
    setLastMtime(mtime)
  }, [mtime, lastMtime])

  useEffect(() => {
    setSiblings({ list: [], index: -1 })
    void loadSiblingVideos(path).then(setSiblings)
  }, [path])

  const openDoc = useCallback(
    async (target: string) => {
      if (normalizedPath(target) === normalizedPath(path)) return
      await useWeft.getState().openFile(target)
    },
    [path]
  )

  const switchSibling = useCallback(
    (direction: 1 | -1) => {
      if (siblings.index < 0 || siblings.list.length < 2) return
      const next = siblings.list[(siblings.index + direction + siblings.list.length) % siblings.list.length]
      if (next) void openDoc(next.path)
    },
    [openDoc, siblings]
  )

  const dropFile = (event: React.DragEvent) => {
    const file = event.dataTransfer?.files?.[0]
    if (!file) return
    event.preventDefault()
    const droppedPath = window.weft?.file?.pathForFile(file) || ''
    if (!droppedPath) return
    if (!isVideoPath(droppedPath)) {
      useWeft.getState().showToast('只能拖入视频文件', 'error')
      return
    }
    void openDoc(droppedPath)
  }

  // 非激活标签不渲染（卸载即暂停并释放解码器）
  if (!active) return null

  return (
    <div
      className="video-viewer"
      data-video-viewer={path}
      onDragOver={(event) => {
        if (event.dataTransfer?.types?.includes('Files')) {
          event.preventDefault()
          event.dataTransfer.dropEffect = 'copy'
        }
      }}
      onDrop={dropFile}
    >
      <VideoPlayer
        key={path}
        src={mediaUrl(path)}
        name={name}
        path={path}
        variant="player"
        active={active}
        reloadToken={reloadToken}
        index={siblings.index >= 0 && siblings.list.length > 1 ? { current: siblings.index + 1, total: siblings.list.length } : null}
        onPrev={() => switchSibling(-1)}
        onNext={() => switchSibling(1)}
      />
    </div>
  )
}
