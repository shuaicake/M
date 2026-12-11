import { useEffect, useRef, useState } from 'react'

export function Pin() {
  const cap = window.weft?.capture
  const [id, setId] = useState<string | null>(null)
  const [src, setSrc] = useState('')
  const [tip, setTip] = useState('')
  const dragRef = useRef<{ x: number; y: number } | null>(null)

  useEffect(() => {
    const off = cap?.onPinInit((payload) => setId(payload.id))
    return () => off?.()
  }, [cap])

  useEffect(() => {
    if (!tip || tip === '正在识别…') return
    const timer = window.setTimeout(() => setTip(''), 1600)
    return () => window.clearTimeout(timer)
  }, [tip])

  useEffect(() => {
    if (!id || !cap) return
    void cap.pinGet(id).then((data) => {
      if (data) setSrc(data.dataUrl)
    })
  }, [id, cap])

  useEffect(() => {
    if (!cap) return
    const off = cap.onPinAction((payload) => {
      if (payload.action !== 'rotate' || !id) return
      void rotate(id)
    })
    return () => off()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cap, id])

  async function rotate(pinId: string) {
    if (!cap) return
    const image = new Image()
    await new Promise<void>((resolve) => {
      image.onload = () => resolve()
      image.onerror = () => resolve()
      image.src = src
    })
    if (!image.naturalWidth) return
    const canvas = document.createElement('canvas')
    canvas.width = image.naturalHeight
    canvas.height = image.naturalWidth
    const ctx = canvas.getContext('2d')
    if (!ctx) return
    ctx.translate(canvas.width / 2, canvas.height / 2)
    ctx.rotate(Math.PI / 2)
    ctx.drawImage(image, -image.naturalWidth / 2, -image.naturalHeight / 2)
    const next = canvas.toDataURL('image/png')
    setSrc(next)
    await cap.pinSetImage(pinId, next, canvas.width, canvas.height)
  }

  return (
    <div
      className="pin-wrap"
      onContextMenu={(event) => {
        event.preventDefault()
        if (id) void cap?.pinMenu(id)
      }}
      onDoubleClick={() => {
        if (id) void cap?.pinClose(id)
      }}
      onPointerDown={(event) => {
        if (event.button !== 0) return
        dragRef.current = { x: event.clientX, y: event.clientY }
        event.currentTarget.setPointerCapture(event.pointerId)
      }}
      onPointerMove={(event) => {
        const start = dragRef.current
        if (!start || !id) return
        void cap?.pinMove(id, Math.round(event.screenX - start.x), Math.round(event.screenY - start.y))
      }}
      onPointerUp={() => {
        dragRef.current = null
      }}
      onWheel={(event) => {
        if (!id) return
        const factor = event.deltaY < 0 ? 1.1 : 0.9
        void cap?.pinZoom(id, factor)
      }}
    >
      {src ? <img className="pin-img" src={src} alt="" draggable={false} /> : null}
      <div
        className="pin-bar"
        onPointerDown={(event) => event.stopPropagation()}
        onDoubleClick={(event) => event.stopPropagation()}
      >
        <button
          title="复制"
          onClick={() => {
            if (!src) return
            void cap?.copy(src).then(() => setTip('已复制'))
          }}
        >
          <svg viewBox="0 0 16 16" aria-hidden="true">
            <rect x="5" y="5" width="8" height="8" rx="1.2" />
            <path d="M3 11V3.5h7.5" />
          </svg>
        </button>
        <button
          title="另存为"
          onClick={() => {
            if (!src) return
            void cap?.saveAs(src).then((path) => {
              if (path) setTip('已保存')
            })
          }}
        >
          <svg viewBox="0 0 16 16" aria-hidden="true">
            <path d="M3 13h10M8 3v7M5.5 7.5 8 10l2.5-2.5" />
          </svg>
        </button>
        <button
          title="识别文字"
          onClick={() => {
            if (!src || !cap) return
            setTip('正在识别…')
            void cap
              .ocr(src)
              .then(async (text) => {
                const value = text.trim()
                if (!value) {
                  setTip('没有识别到文字')
                  return
                }
                await cap.copyText(value)
                setTip('文字已复制')
              })
              .catch(() => setTip('识别失败'))
          }}
        >
          <svg viewBox="0 0 16 16" aria-hidden="true">
            <path d="M3 4h10M8 4v8M5.5 12h5" />
          </svg>
        </button>
        <button title="旋转" onClick={() => id && void rotate(id)}>
          <svg viewBox="0 0 16 16" aria-hidden="true">
            <path d="M12.5 6.5A4.5 4.5 0 1 0 8 12" />
            <path d="M12.5 3.5v3h-3" />
          </svg>
        </button>
        <button title="关闭" className="is-close" onClick={() => id && void cap?.pinClose(id)}>
          <svg viewBox="0 0 16 16" aria-hidden="true">
            <path d="M4 4l8 8M12 4l-8 8" />
          </svg>
        </button>
      </div>
      {tip ? <div className="pin-tip">{tip}</div> : null}
    </div>
  )
}
