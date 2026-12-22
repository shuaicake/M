import { useCallback, useEffect, useRef, useState } from 'react'
import { bridge } from '../lib/bridge'
import { useWeft } from '../store'
import { createImagePanZoom, type ImagePanZoomHandle } from '../lib/image-pan-zoom'
import { Icon } from './Icons'

interface Props {
  path: string
  name: string
  active?: boolean
}

interface Meta {
  width: number
  height: number
  size: number
}

function formatBytes(bytes: number) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB']
  let value = bytes
  let index = 0
  while (value >= 1024 && index < units.length - 1) {
    value /= 1024
    index += 1
  }
  return `${value >= 100 || index === 0 ? Math.round(value) : value.toFixed(1)} ${units[index]}`
}

/** 本地图片路径 → file:// URL（保留中文/空格转义；盘符路径补成 file:///C:/...） */
function toFileUrl(filePath: string) {
  const normalized = filePath.replace(/\\/g, '/')
  return `file:///${encodeURI(normalized).replace(/#/g, '%23').replace(/\?/g, '%3F')}`
}

/** 图片文件查看器：标签页内直接缩放/平移（滚轮缩放、拖拽平移、缩放按钮、适应窗口、双击切换 100%），底部显示尺寸/大小 */
export function ImageViewer({ path, name, active = true }: Props) {
  const [meta, setMeta] = useState<Meta | null>(null)
  const [failed, setFailed] = useState(false)
  const [nonce, setNonce] = useState(0)
  // 文件在外部被改写/替换时 bump，让 <img> 换 src 重新加载
  const mtime = useWeft((state) => state.docs.find((doc) => doc.path === path)?.mtime ?? 0)
  const [lastMtime, setLastMtime] = useState(mtime)
  useEffect(() => {
    if (mtime && lastMtime && mtime !== lastMtime) setNonce((n) => n + 1)
    setLastMtime(mtime)
  }, [mtime, lastMtime])
  const src = toFileUrl(path)

  const viewportRef = useRef<HTMLDivElement>(null)
  const imgRef = useRef<HTMLImageElement>(null)
  const zoomLabelRef = useRef<HTMLSpanElement>(null)
  const flipHRef = useRef<HTMLButtonElement>(null)
  const flipVRef = useRef<HTMLButtonElement>(null)
  const controllerRef = useRef<ImagePanZoomHandle | null>(null)

  const loadInfo = useCallback(async () => {
    try {
      const info = await bridge.fs.imageInfo(path)
      setMeta((prev) => ({
        width: prev?.width ?? 0,
        height: prev?.height ?? 0,
        size: info.size,
      }))
    } catch {
      /* 拿不到信息不影响看图 */
    }
  }, [path])

  useEffect(() => {
    setMeta(null)
    setFailed(false)
    setNonce((n) => n + 1)
    void loadInfo()
  }, [path, loadInfo])

  // 图片挂载后接上缩放/平移视口；切到后台标签会卸载，切回来重新从「适应窗口」开始
  useEffect(() => {
    if (!active || failed) return
    const viewport = viewportRef.current
    const img = imgRef.current
    if (!viewport || !img) return
    const handle = createImagePanZoom({
      viewport,
      img,
      fitPadding: 48,
      onZoom: (percent) => {
        if (zoomLabelRef.current) zoomLabelRef.current.textContent = `${percent}%`
      },
      onReveal: () => {
        void bridge.fs.showInFolder(path)
      },
      onDoubleClick: () => controllerRef.current?.toggleActual(),
      onTransform: (t) => {
        if (flipHRef.current) {
          flipHRef.current.classList.toggle('is-active', t.flipH)
          flipHRef.current.setAttribute('aria-pressed', String(t.flipH))
        }
        if (flipVRef.current) {
          flipVRef.current.classList.toggle('is-active', t.flipV)
          flipVRef.current.setAttribute('aria-pressed', String(t.flipV))
        }
      },
    })
    controllerRef.current = handle
    return () => {
      handle.destroy()
      if (controllerRef.current === handle) controllerRef.current = null
    }
  }, [active, failed, path, src, nonce])

  // 切到后台标签时不渲染，切回来换一次 src 防止文件已变化
  if (!active) return null

  const reveal = () => {
    void bridge.fs.showInFolder(path)
  }

  return (
    <div className="image-viewer" data-image-viewer={path}>
      <div className="image-viewer__stage" ref={viewportRef}>
        {failed ? (
          <div className="image-viewer__error">
            <Icon name="file" size={26} />
            <div>无法加载这张图片</div>
            <div className="image-viewer__error-path">{path}</div>
            <button
              type="button"
              className="image-viewer__btn"
              onClick={() => {
                setFailed(false)
                setNonce((n) => n + 1)
              }}
            >
              重试
            </button>
          </div>
        ) : (
          <div className="image-viewer__layer">
            <img
              key={`${src}#${nonce}`}
              ref={imgRef}
              className="image-viewer__img"
              src={src}
              alt={name}
              draggable={false}
              title="滚轮缩放 · Ctrl+滚轮上下平移 · Shift+滚轮左右平移 · 拖拽平移 · 双击切换适应窗口/100%"
              onLoad={(event) => {
                const img = event.currentTarget
                setMeta((prev) => ({
                  width: img.naturalWidth,
                  height: img.naturalHeight,
                  size: prev?.size ?? 0,
                }))
                void loadInfo()
              }}
              onError={() => setFailed(true)}
            />
          </div>
        )}
      </div>
      <div className="image-viewer__bar">
        <span className="image-viewer__name" title={path}>
          {name}
        </span>
        {meta && meta.width > 0 ? (
          <span className="image-viewer__meta">
            {meta.width} × {meta.height}
            {meta.size > 0 ? ` · ${formatBytes(meta.size)}` : ''}
          </span>
        ) : null}
        <span className="image-viewer__spacer" />
        <p className="weft-lightbox__hint image-viewer__hints">
          <span data-hint="zoom">
            <kbd>滚轮</kbd>缩放
          </span>
          <span data-hint="ctrl">
            <kbd>Ctrl</kbd>+滚轮上下
          </span>
          <span data-hint="shift">
            <kbd>Shift</kbd>+滚轮左右
          </span>
          <span data-hint="drag">拖拽平移</span>
        </p>
        <div className="weft-lightbox__zoom-group" role="group" aria-label="缩放">
          <button
            type="button"
            title="缩小"
            aria-label="缩小"
            onClick={() => controllerRef.current?.zoomOut()}
          >
            −
          </button>
          <span className="weft-lightbox__zoom" ref={zoomLabelRef}>
            100%
          </span>
          <button
            type="button"
            title="放大"
            aria-label="放大"
            onClick={() => controllerRef.current?.zoomIn()}
          >
            +
          </button>
        </div>
        <div className="weft-lightbox__transform" role="group" aria-label="旋转与镜像">
          <button
            type="button"
            className="weft-lightbox__chip"
            title="向左旋转 90°"
            onClick={() => controllerRef.current?.rotate(-1)}
          >
            左旋
          </button>
          <button
            type="button"
            className="weft-lightbox__chip"
            title="向右旋转 90°"
            onClick={() => controllerRef.current?.rotate(1)}
          >
            右旋
          </button>
          <button
            type="button"
            ref={flipHRef}
            className="weft-lightbox__chip"
            title="水平镜像翻转"
            aria-pressed="false"
            onClick={() => controllerRef.current?.flipHorizontal()}
          >
            水平镜像
          </button>
          <button
            type="button"
            ref={flipVRef}
            className="weft-lightbox__chip"
            title="垂直镜像翻转"
            aria-pressed="false"
            onClick={() => controllerRef.current?.flipVertical()}
          >
            垂直镜像
          </button>
        </div>
        <button
          type="button"
          className="weft-lightbox__chip"
          onClick={reveal}
          title="在资源管理器中显示"
        >
          打开所在位置
        </button>
      </div>
    </div>
  )
}
