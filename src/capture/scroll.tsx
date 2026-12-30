/**
 * 长截图工具条窗口（PixPin 风格紧凑悬浮条）。
 *
 * 图标顺序对齐 PixPin：
 *   握把 · 尺寸 · 移动选区框(⇅) · 纵向/横向 · 自动滚动 · 裁剪(剪刀)
 *   · 编辑 · 文字识别 · 贴图 · 保存 · 快速保存 · 关闭 · 复制并关闭
 *
 * 选区外压暗 + 蓝框由独立的遮罩窗口负责（选区内部挖洞，不影响抓屏和滚轮）。
 */
import '../lib/bridge/install'
import { useEffect, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { invoke } from '../lib/bridge/tauri'
import type { ScrollMeta } from '../types'
import './scroll.css'

function Icon({ name }: { name: string }) {
  const common = {
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 1.75,
    strokeLinecap: 'round' as const,
    strokeLinejoin: 'round' as const,
  }
  return (
    <svg width="17" height="17" viewBox="0 0 24 24" {...common}>
      {name === 'grip' ? (
        <>
          <circle cx="9" cy="6" r="1.45" fill="currentColor" stroke="none" />
          <circle cx="15" cy="6" r="1.45" fill="currentColor" stroke="none" />
          <circle cx="9" cy="12" r="1.45" fill="currentColor" stroke="none" />
          <circle cx="15" cy="12" r="1.45" fill="currentColor" stroke="none" />
          <circle cx="9" cy="18" r="1.45" fill="currentColor" stroke="none" />
          <circle cx="15" cy="18" r="1.45" fill="currentColor" stroke="none" />
        </>
      ) : null}
      {name === 'move' ? (
        <>
          <path d="M12 4.6v14.8" />
          <path d="m8.6 8 3.4-3.5L15.4 8" />
          <path d="m8.6 16 3.4 3.5 3.4-3.5" />
        </>
      ) : null}
      {name === 'auto' ? (
        <>
          <circle cx="12" cy="12" r="8.4" />
          <path d="M12 7.6v7.6" />
          <path d="m8.8 12.3 3.2 3 3.2-3" />
        </>
      ) : null}
      {name === 'scissors' ? (
        <>
          <circle cx="6.4" cy="17.4" r="2.4" />
          <circle cx="17.6" cy="17.4" r="2.4" />
          <path d="M8.4 15.8 18.4 4.6" />
          <path d="M15.6 15.8 5.6 4.6" />
        </>
      ) : null}
      {name === 'edit' ? (
        <>
          <path d="M20 12.6V17a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6.8a2 2 0 0 1 2-2h4.6" />
          <path d="m5.4 15 3.4-3.2 2.7 2.6 2-2" />
          <path d="m13.2 15 6-6-2.2-2.2-6 6v2.2z" />
        </>
      ) : null}
      {name === 'ocr' ? (
        <>
          <path d="M4 8.2V5.8A1.8 1.8 0 0 1 5.8 4h2.4" />
          <path d="M15.8 4h2.4A1.8 1.8 0 0 1 20 5.8v2.4" />
          <path d="M20 15.8v2.4a1.8 1.8 0 0 1-1.8 1.8h-2.4" />
          <path d="M8.2 20H5.8A1.8 1.8 0 0 1 4 18.2v-2.4" />
          <path d="m9 16 2.55-8h.9L15 16" />
          <path d="M10 13.2h4" />
        </>
      ) : null}
      {name === 'pin' ? (
        <>
          <path d="M9.2 4.4h5.6l-.6 4.5 2.1 2.2v1.4H7.7v-1.4l2.1-2.2z" />
          <path d="M12 12.5V20" />
        </>
      ) : null}
      {name === 'save' ? (
        <>
          <path d="M12 4.4v10.4" />
          <path d="m8.2 11 3.8 3.8 3.8-3.8" />
          <path d="M4.8 16.8V18a2 2 0 0 0 2 2h10.4a2 2 0 0 0 2-2v-1.2" />
        </>
      ) : null}
      {name === 'quick' ? (
        <>
          <path d="M4.6 8.2V5.4h2.8" />
          <path d="M16.6 5.4h2.8v2.8" />
          <path d="M19.4 15.8v2.8h-2.8" />
          <path d="M7.4 18.6H4.6v-2.8" />
          <path d="m13.2 6.6-4.2 6.6h3l-1 4.2 4.2-6.6h-3z" fill="currentColor" stroke="none" />
        </>
      ) : null}
      {name === 'close' ? (
        <>
          <path d="M6 6l12 12" />
          <path d="M18 6 6 18" />
        </>
      ) : null}
      {name === 'copy' ? (
        <>
          <rect x="8.6" y="8.6" width="10.4" height="10.4" rx="2" />
          <path d="M15.4 8.6V6.6a2 2 0 0 0-2-2H6.6a2 2 0 0 0-2 2v6.8a2 2 0 0 0 2 2h1.9" />
        </>
      ) : null}
      {name === 'chevron' ? <path d="m7 9.5 5 5 5-5" /> : null}
    </svg>
  )
}

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value))

function ScrollBar() {
  const cap = window.m?.capture
  const [meta, setMeta] = useState<ScrollMeta | null>(null)
  const [auto, setAuto] = useState(false)
  const [busy, setBusy] = useState(false)
  const [trimOpen, setTrimOpen] = useState(false)
  const [notice, setNotice] = useState('')
  const dragRef = useRef<{ startY: number; startTop: number; originX: number } | null>(null)
  const moveDragRef = useRef<{ x: number; y: number } | null>(null)
  const shiftPendingRef = useRef({ dx: 0, dy: 0 })
  const shiftBusyRef = useRef(false)
  const autoRef = useRef(false)
  const busyRef = useRef(false)
  const axisRef = useRef<'y' | 'x'>('y')
  autoRef.current = auto
  busyRef.current = busy

  useEffect(() => {
    const apply = (next: ScrollMeta | null) => {
      if (!next || typeof next !== 'object') return
      // 轻量字段比较：采样每 100ms 广播一次 meta，字段没变就不重渲染工具条
      setMeta((prev) => {
        if (
          prev &&
          prev.width === next.width &&
          prev.height === next.height &&
          prev.frameCount === next.frameCount &&
          prev.axis === next.axis &&
          prev.viewTop === next.viewTop &&
          prev.frameHeight === next.frameHeight &&
          (prev.message || '') === (next.message || '') &&
          prev.auto === next.auto
        ) {
          return prev
        }
        return next
      })
      setAuto(!!next.auto)
    }
    const off = cap?.onScrollMeta(apply)
    void cap?.scrollMeta?.().then((value) => {
      if (value) apply(value)
    })
    return () => off?.()
  }, [cap])

  const axis = meta?.axis === 'x' ? 'x' : 'y'
  axisRef.current = axis
  const axisLen = meta ? (axis === 'x' ? meta.width : meta.height) : 0
  const viewStart = meta?.viewTop ?? 0
  const viewLen = meta?.frameHeight ?? 0

  // 本地提示（识别成功 / 失败等）2 秒后消失
  useEffect(() => {
    if (!notice) return
    const timer = window.setTimeout(() => setNotice(''), 2200)
    return () => window.clearTimeout(timer)
  }, [notice])

  const message = notice || meta?.message || ''

  // 有提示或裁剪菜单时把窗口临时拉高，平时保持 58px 紧凑条
  useEffect(() => {
    const height = trimOpen ? 186 : message ? 94 : 58
    void invoke('capture_scroll_window_resize', { height }).catch(() => {})
  }, [trimOpen, message])

  // PixPin 式裁剪：以当前画面为界把长图真的剪短（后端物理裁掉，后续上下滚动从新边界继续拼）。
  // 裁掉开头 → 保留 [当前画面上沿 .. 末尾]；裁掉结尾 → 保留 [0 .. 当前画面下沿]。
  const trimStart = () => {
    if (!meta || !axisLen) return
    const top = clamp(Math.round(viewStart), 0, Math.max(0, axisLen - 1))
    if (top <= 0) {
      setNotice(axis === 'y' ? '已经在长图开头，无需裁剪' : '已经在长图左侧，无需裁剪')
      return
    }
    void window.m?.app.log?.(`scroll trim top ${top}`)
    void cap?.scrollTrim?.(top, axisLen)
    setNotice(axis === 'y' ? '已裁掉开头' : '已裁掉左侧')
  }

  const trimEnd = () => {
    if (!meta || !axisLen) return
    const bottom = clamp(Math.round(viewStart + viewLen), 1, axisLen)
    if (bottom >= axisLen) {
      setNotice(axis === 'y' ? '已经在长图结尾，无需裁剪' : '已经在长图右侧，无需裁剪')
      return
    }
    void window.m?.app.log?.(`scroll trim bottom ${bottom}`)
    void cap?.scrollTrim?.(0, bottom)
    setNotice(axis === 'y' ? '已裁掉结尾' : '已裁掉右侧')
  }

  const toggleAuto = () => {
    const next = !autoRef.current
    setAuto(next)
    void cap?.scrollAuto?.(next)
  }

  const changeAxis = (next: 'y' | 'x') => {
    if (next === axis) return
    void cap?.scrollAxis?.(next)
  }

  /** 让覆盖层执行右侧动作（编辑 / 复制 / 贴图 / 保存 / 快速保存） */
  const notifyAction = async (action: string) => {
    if (!cap || busyRef.current) return
    busyRef.current = true
    setBusy(true)
    setNotice('')
    try {
      await invoke('capture_scroll_notify', { kind: 'action', action }).catch(() => {})
    } finally {
      busyRef.current = false
      setBusy(false)
    }
  }

  const cancel = async () => {
    void window.m?.app.log?.('scroll cancel clicked')
    await cap?.scrollCancel()
    await invoke('capture_scroll_notify', { kind: 'cancel' }).catch(() => {})
    await invoke('capture_scroll_window_close', {}).catch(() => {})
  }

  // 右键不退出长截图，也不弹浏览器默认菜单（PixPin 长截图里右键不会变成普通截图页面）
  useEffect(() => {
    const block = (event: MouseEvent) => {
      event.preventDefault()
      event.stopPropagation()
      void window.m?.app.log?.('scroll contextmenu blocked')
    }
    window.addEventListener('contextmenu', block, true)
    return () => window.removeEventListener('contextmenu', block, true)
  }, [])

  /** 文字识别：取当前拼接图 → 本地 OCR → 复制全部文字（不结束长截图） */
  const recognize = async () => {
    if (!cap || busyRef.current || !cap.scrollPeekImage || !cap.ocrDetail) return
    busyRef.current = true
    setBusy(true)
    setNotice('正在识别文字…')
    try {
      const image = await cap.scrollPeekImage()
      if (!image?.dataUrl) {
        setNotice('没有可识别的图像')
        return
      }
      const detail = await cap.ocrDetail(image.dataUrl)
      const text = (
        detail?.text || (detail?.lines || []).map((line) => line.text).join('\n')
      ).trim()
      if (!text) {
        setNotice('没有识别到文字')
        return
      }
      let ok = await cap.copyText(text).catch(() => false)
      if (ok === false || ok == null) {
        ok = await navigator.clipboard
          .writeText(text)
          .then(() => true)
          .catch(() => false)
      }
      setNotice(ok ? '已识别并复制全部文字' : '复制失败')
    } catch (error) {
      setNotice(error instanceof Error ? error.message : '识别失败')
    } finally {
      busyRef.current = false
      setBusy(false)
    }
  }

  // 键盘快捷键：A 自动滚动 / J K 裁剪 / E 编辑 / Shift+C 识别文字
  // Ctrl+C 复制并关闭 / Ctrl+T 贴图 / Ctrl+S 保存 / Ctrl+Shift+S 快速保存 / Esc 关闭
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA')) return
      const key = event.key
      const lower = key.toLowerCase()
      const mod = event.ctrlKey || event.metaKey
      if (key === 'Escape') {
        event.preventDefault()
        void window.m?.app.log?.('scroll esc keydown')
        void cancel()
        return
      }
      if (key === 'Enter') {
        event.preventDefault()
        void notifyAction('edit')
        return
      }
      if (mod && lower === 'c') {
        event.preventDefault()
        void notifyAction('copy')
        return
      }
      if (mod && lower === 't') {
        event.preventDefault()
        void notifyAction('pin')
        return
      }
      if (mod && lower === 's') {
        event.preventDefault()
        void notifyAction(event.shiftKey ? 'quickSave' : 'save')
        return
      }
      if (!mod && event.shiftKey && lower === 'c') {
        event.preventDefault()
        void recognize()
        return
      }
      if (event.ctrlKey || event.metaKey || event.altKey) return
      if (lower === 'a') {
        event.preventDefault()
        toggleAuto()
      } else if (lower === 'j') {
        event.preventDefault()
        trimStart()
      } else if (lower === 'k') {
        event.preventDefault()
        trimEnd()
      } else if (lower === 'e') {
        event.preventDefault()
        void notifyAction('edit')
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  })

  // 拖动选区框（⇅）：按住拖动，沿滚动方向把框外新露出的内容接进长图
  const flushShift = async () => {
    if (shiftBusyRef.current) return
    const pending = shiftPendingRef.current
    if (axisRef.current === 'y') pending.dx = 0
    else pending.dy = 0
    // 只沿截图方向向前移动
    if (axisRef.current === 'y' && pending.dy <= 0) {
      pending.dy = 0
      return
    }
    if (axisRef.current === 'x' && pending.dx <= 0) {
      pending.dx = 0
      return
    }
    if (Math.abs(pending.dx) < 1 && Math.abs(pending.dy) < 1) return
    const dx = pending.dx
    const dy = pending.dy
    pending.dx = 0
    pending.dy = 0
    shiftBusyRef.current = true
    try {
      await cap?.scrollShift?.(dx, dy)
    } catch {
      /* 忽略单次移动失败 */
    }
    shiftBusyRef.current = false
    const rest = shiftPendingRef.current
    if (
      (axisRef.current === 'y' && rest.dy > 0) ||
      (axisRef.current === 'x' && rest.dx > 0)
    ) {
      void flushShift()
    }
  }
  const onMoveDown = (event: React.PointerEvent) => {
    event.preventDefault()
    event.stopPropagation()
    event.currentTarget.setPointerCapture(event.pointerId)
    moveDragRef.current = { x: event.screenX, y: event.screenY }
  }
  const onMoveMove = (event: React.PointerEvent) => {
    const drag = moveDragRef.current
    if (!drag) return
    const dpr = window.devicePixelRatio || 1
    const dx = (event.screenX - drag.x) * dpr
    const dy = (event.screenY - drag.y) * dpr
    drag.x = event.screenX
    drag.y = event.screenY
    shiftPendingRef.current.dx += dx
    shiftPendingRef.current.dy += dy
    void flushShift()
  }
  const onMoveUp = () => {
    moveDragRef.current = null
  }

  // 拖动工具条：按下时向 Rust 要一次窗口真实位置，移动时按指针位移改坐标
  const onBarDown = async (event: React.PointerEvent) => {
    event.preventDefault()
    event.currentTarget.setPointerCapture(event.pointerId)
    dragRef.current = null
    try {
      const origin = await invoke<{ x: number; y: number }>('capture_toolbar_position')
      dragRef.current = { startY: event.screenY, startTop: origin.y, originX: origin.x }
    } catch {
      dragRef.current = { startY: event.screenY, startTop: 0, originX: 0 }
    }
  }
  const onBarMove = (event: React.PointerEvent) => {
    const drag = dragRef.current
    if (!drag) return
    const dy = event.screenY - drag.startY
    void invoke('capture_toolbar_move', {
      x: drag.originX,
      y: drag.startTop + dy,
    }).catch(() => {})
  }
  const onBarUp = () => {
    dragRef.current = null
  }

  // 长截图期间的低层键盘钩子（Rust 端）会把快捷键转成 scroll:hotkey 事件发到这里；
  // 工具条窗口不抢焦点，输入/滚轮仍留给被截的应用
  const actionsRef = useRef<Record<string, (() => void) | undefined>>({})
  actionsRef.current = {
    escape: () => void cancel(),
    edit: () => void notifyAction('edit'),
    copy: () => void notifyAction('copy'),
    pin: () => void notifyAction('pin'),
    save: () => void notifyAction('save'),
    quickSave: () => void notifyAction('quickSave'),
    ocr: () => void recognize(),
    auto: toggleAuto,
    trimStart,
    trimEnd,
  }
  useEffect(() => {
    const off = cap?.onScrollHotkey?.(({ key }) => {
      void window.m?.app.log?.(`scroll hotkey ${key}`)
      actionsRef.current[key]?.()
    })
    return () => off?.()
  }, [cap])

  return (
    <div className="scroll-dock" onContextMenu={(event) => event.preventDefault()}>
      <button
        type="button"
        className="scroll-dock__grip"
        title="按住拖动工具条"
        onPointerDown={onBarDown}
        onPointerMove={onBarMove}
        onPointerUp={onBarUp}
        onPointerCancel={onBarUp}
      >
        <Icon name="grip" />
      </button>

      <span
        className="scroll-dock__size"
        title={
          meta && Number.isFinite(meta.width) && Number.isFinite(meta.height)
            ? `${meta.width} × ${meta.height} px · 已拼 ${meta.frameCount} 屏`
            : ''
        }
      >
        {meta && Number.isFinite(meta.width) && Number.isFinite(meta.height)
          ? `${meta.width} x ${meta.height}`
          : '准备中'}
      </span>

      <button
        type="button"
        className={`scroll-dock__icon scroll-dock__icon--move is-${axis}`}
        title={
          axis === 'y'
            ? '按住向下拖动选区框：把框下方新露出的内容接进长图（页面滚到底时用）'
            : '按住向右拖动选区框：把框右侧新露出的内容接进长图（页面滚到底时用）'
        }
        onPointerDown={onMoveDown}
        onPointerMove={onMoveMove}
        onPointerUp={onMoveUp}
        onPointerCancel={onMoveUp}
      >
        <Icon name="move" />
      </button>

      <button
        type="button"
        className="scroll-dock__dir"
        title={`当前${axis === 'y' ? '纵向' : '横向'}拼接，点击切换方向（切换后从当前画面重新开始拼）`}
        onClick={() => changeAxis(axis === 'y' ? 'x' : 'y')}
      >
        <span className="scroll-dock__dir-pill">
          {axis === 'y' ? '纵向' : '横向'}
          <Icon name="chevron" />
        </span>
      </button>

      <span className="scroll-dock__sep" aria-hidden="true" />

      <button
        type="button"
        className={`scroll-dock__icon scroll-dock__icon--auto ${auto ? 'is-on' : ''}`}
        title={
          auto
            ? '停止自动滚动 (A)：自动滚动只在鼠标位于选区内时进行'
            : '自动滚动 (A)：鼠标放在选区内自动往下滚，滚到底自动停'
        }
        aria-pressed={auto}
        onClick={toggleAuto}
      >
        <Icon name="auto" />
      </button>

      <div className="scroll-dock__trim">
        <button
          type="button"
          className={`scroll-dock__icon ${trimOpen ? 'is-on' : ''}`}
          title="裁剪 (J 裁开头 / K 裁结尾)"
          onClick={() => setTrimOpen((value) => !value)}
        >
          <Icon name="scissors" />
        </button>
        {trimOpen ? (
          <div
            className="scroll-dock__pop"
            onPointerDown={(event) => event.stopPropagation()}
          >
            <button
              type="button"
              onClick={() => {
                trimStart()
                setTrimOpen(false)
              }}
            >
              裁掉开头
              <kbd>J</kbd>
            </button>
            <button
              type="button"
              onClick={() => {
                trimEnd()
                setTrimOpen(false)
              }}
            >
              裁掉结尾
              <kbd>K</kbd>
            </button>
          </div>
        ) : null}
      </div>

      <button
        type="button"
        className="scroll-dock__icon"
        disabled={busy}
        title="编辑并标注 (E)"
        onClick={() => void notifyAction('edit')}
      >
        <Icon name="edit" />
      </button>

      <button
        type="button"
        className="scroll-dock__icon"
        disabled={busy}
        title="识别全部文字并复制 (Shift+C)"
        onClick={() => void recognize()}
      >
        <Icon name="ocr" />
      </button>

      <button
        type="button"
        className="scroll-dock__icon"
        disabled={busy}
        title="贴图 (Ctrl+T)"
        onClick={() => void notifyAction('pin')}
      >
        <Icon name="pin" />
      </button>

      <button
        type="button"
        className="scroll-dock__icon"
        disabled={busy}
        title="保存… (Ctrl+S)"
        onClick={() => void notifyAction('save')}
      >
        <Icon name="save" />
      </button>

      <button
        type="button"
        className="scroll-dock__icon"
        disabled={busy}
        title="快速保存 (Ctrl+Shift+S)"
        onClick={() => void notifyAction('quickSave')}
      >
        <Icon name="quick" />
      </button>

      <span className="scroll-dock__sep" aria-hidden="true" />

      <button
        type="button"
        className="scroll-dock__icon is-close"
        title="关闭长截图 (Esc)"
        onClick={() => void cancel()}
      >
        <Icon name="close" />
      </button>

      <button
        type="button"
        className="scroll-dock__icon is-copy"
        disabled={busy}
        title="复制并关闭 (Ctrl+C)"
        onClick={() => void notifyAction('copy')}
      >
        <Icon name="copy" />
      </button>

      {message ? (
        <div className="scroll-dock__status" title={message}>
          {message}
        </div>
      ) : null}
    </div>
  )
}

const container = document.getElementById('root')
if (container) {
  createRoot(container).render(<ScrollBar />)
}
