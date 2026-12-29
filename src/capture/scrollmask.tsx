/**
 * 长截图时的选区遮罩窗口。
 *
 * 覆盖整块 union 屏幕，透明背景、鼠标穿透；Rust 用 SetWindowRgn 把选区挖成洞，
 * 选区内部没有窗口遮挡（抓屏/滚轮直达应用）。这里只画选区外的压暗和蓝框。
 */
import '../lib/bridge/install'
import { useEffect, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { invoke, listen } from '../lib/bridge/tauri'
import './scrollmask.css'

type MaskInfo = {
  width: number
  height: number
  x: number
  y: number
  w: number
  h: number
}

function ScrollMask() {
useEffect(() => {
  const block = (event: MouseEvent) => event.preventDefault()
  window.addEventListener('contextmenu', block)
  return () => window.removeEventListener('contextmenu', block)
}, [])


  const [info, setInfo] = useState<MaskInfo | null>(null)

  useEffect(() => {
    let alive = true
    let off: (() => void) | null = null
    const apply = (value: MaskInfo | null) => {
      if (!alive || !value || typeof value !== 'object') return
      if (!value.width || !value.height) return
      setInfo(value)
    }
    void invoke<MaskInfo | null>('capture_scroll_mask_info')
      .then(apply)
      .catch(() => {})
    // 拖动选区框（移动/扫描）时 Rust 会更新洞和蓝框位置
    void listen<MaskInfo>('scroll:mask-info', apply)
      .then((unlisten) => {
        if (alive) off = unlisten
        else unlisten()
      })
      .catch(() => {})
    return () => {
      alive = false
      off?.()
    }
  }, [])

  if (!info) return null
  const { width, height, x, y, w, h } = info
  const outer = `M0 0H${width}V${height}H0Z`
  const inner = `M${x} ${y}H${x + w}V${y + h}H${x}Z`

  return (
    <div className="scm-root" style={{ width, height }}>
      <svg width={width} height={height} viewBox={`0 0 ${width} ${height}`} aria-hidden="true">
        <path d={`${outer} ${inner}`} fill="rgba(0, 0, 0, 0.46)" fillRule="evenodd" />
        {/* 窗口区域在选区处挖了洞（选区内部不归遮罩窗口管），
            所以蓝框整体画在选区外侧 2px 内，才不会被裁掉 */}
        <rect x={x - 1} y={y - 1} width={w + 2} height={h + 2} fill="none" stroke="#3388ff" strokeWidth={2} />
      </svg>
    </div>
  )
}

const container = document.getElementById('root')
if (container) {
  createRoot(container).render(<ScrollMask />)
}
