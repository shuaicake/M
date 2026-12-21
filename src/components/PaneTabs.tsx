import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { paneIdsOf, useWeft } from '../store'
import { actionAccel } from '../lib/keymap'
import type { PaneId, PaneSide } from '../types'
import { Icon } from './Icons'

type Side = PaneSide

type DropTarget =
  | { kind: 'reorder'; slot: number }
  | { kind: 'split'; pane: PaneId; side: Side }
  | { kind: 'move'; pane: PaneId }

interface DragState {
  path: string
  name: string
  pane: PaneId
  startX: number
  startY: number
  x: number
  y: number
  grabX: number
  grabY: number
  width: number
  moved: boolean
  target: DropTarget | null
}

interface MenuState {
  path: string
  pane: PaneId
  x: number
  y: number
}

const sideLabel: Record<Side, string> = { right: '右侧', down: '下方', left: '左侧', up: '上方' }
const MAX_PANES = 4

function zoneRect(rect: DOMRect, side: Side) {
  const halfW = rect.width / 2
  const halfH = rect.height / 2
  if (side === 'right') return { left: rect.left + halfW, top: rect.top, width: halfW, height: rect.height }
  if (side === 'left') return { left: rect.left, top: rect.top, width: halfW, height: rect.height }
  if (side === 'down') return { left: rect.left, top: rect.top + halfH, width: rect.width, height: halfH }
  return { left: rect.left, top: rect.top, width: rect.width, height: halfH }
}

function containsPoint(rect: DOMRect, x: number, y: number) {
  return x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom
}

function paneBodyRect(pane: PaneId): DOMRect | null {
  const el = document.querySelector<HTMLElement>(`.editor-pane[data-group="${pane}"] .editor-pane__body`)
  return el ? el.getBoundingClientRect() : null
}

function stripRect(pane: PaneId): DOMRect | null {
  const strip = document.querySelector<HTMLElement>(`.editor-pane[data-group="${pane}"] .pane-tabs`)
  return strip ? strip.getBoundingClientRect() : null
}

function paneAtPoint(x: number, y: number): PaneId | null {
  const element = document.elementFromPoint(x, y) as HTMLElement | null
  const pane = element?.closest<HTMLElement>('.editor-pane')?.dataset.group
  return pane ?? null
}

/** 指针落在窗格标签栏时，计算插入位置（排除被拖标签后的下标） */
function slotAt(pane: PaneId, path: string, x: number): number {
  const container = document.querySelector<HTMLElement>(`.editor-pane[data-group="${pane}"]`)
  const tabs = Array.from(container?.querySelectorAll<HTMLElement>('.tab') ?? []).filter(
    (el) => el.dataset.docPath !== path,
  )
  let slot = 0
  for (const el of tabs) {
    const rect = el.getBoundingClientRect()
    if (x > rect.left + rect.width / 2) slot += 1
  }
  return slot
}

function sameTarget(a: DropTarget | null, b: DropTarget | null) {
  if (a === b) return true
  if (!a || !b || a.kind !== b.kind) return false
  if (a.kind === 'reorder' || b.kind === 'reorder') {
    return a.kind === 'reorder' && b.kind === 'reorder' && a.slot === b.slot
  }
  if (a.kind === 'move' || b.kind === 'move') {
    return a.kind === 'move' && b.kind === 'move' && a.pane === b.pane
  }
  return a.pane === b.pane && a.side === b.side
}

/** 2×2 网格约束：某个方向再分后不能出现第 3 行/列 */
function splitAllowed(pane: PaneId, side: Side): boolean {
  const target = paneBodyRect(pane)
  if (!target) return false
  const rects = Array.from(document.querySelectorAll<HTMLElement>('.editor-pane__body')).map((el) =>
    el.getBoundingClientRect(),
  )
  if (side === 'left' || side === 'right') {
    const columns = new Set<number>()
    for (const rect of rects) {
      if (Math.min(rect.bottom, target.bottom) - Math.max(rect.top, target.top) > 1) {
        columns.add(Math.round(rect.left))
      }
    }
    return columns.size < 2
  }
  const rows = new Set<number>()
  for (const rect of rects) {
    if (Math.min(rect.right, target.right) - Math.max(rect.left, target.left) > 1) {
      rows.add(Math.round(rect.top))
    }
  }
  return rows.size < 2
}

/** 根据指针位置推断投放目标：标签栏排序 / 窗格边缘分屏 / 窗格中心移动 */
function dropTargetAt(event: PointerEvent, drag: DragState): DropTarget | null {
  const strip = stripRect(drag.pane)
  const overStrip =
    strip &&
    event.clientX >= strip.left &&
    event.clientX <= strip.right &&
    event.clientY >= strip.top - 8 &&
    event.clientY <= strip.bottom + 8
  if (overStrip) return { kind: 'reorder', slot: slotAt(drag.pane, drag.path, event.clientX) }

  const pane = paneAtPoint(event.clientX, event.clientY)
  if (!pane) return null
  const body = paneBodyRect(pane)
  if (!body || !containsPoint(body, event.clientX, event.clientY)) return null

  const dx = (event.clientX - (body.left + body.width / 2)) / body.width
  const dy = (event.clientY - (body.top + body.height / 2)) / body.height
  const center = Math.abs(dx) < 0.28 && Math.abs(dy) < 0.28
  const side: Side = Math.abs(dx) >= Math.abs(dy) ? (dx >= 0 ? 'right' : 'left') : (dy >= 0 ? 'down' : 'up')
  const canSplit = paneIdsOf(useWeft.getState().layout).length < MAX_PANES

  if (pane === drag.pane) {
    return canSplit && !center && splitAllowed(pane, side) ? { kind: 'split', pane, side } : null
  }
  if (center) return { kind: 'move', pane }
  if (canSplit && splitAllowed(pane, side)) return { kind: 'split', pane, side }
  return { kind: 'move', pane }
}

function MenuItem({
  label,
  hint,
  disabled,
  onClick,
}: {
  label: string
  hint?: string
  disabled?: boolean
  onClick?: () => void
}) {
  return (
    <button className="pane-menu__item" disabled={disabled} onClick={onClick}>
      <span>{label}</span>
      {hint ? <kbd className="pane-menu__hint">{hint}</kbd> : null}
    </button>
  )
}

/** 每个窗格自己的标签栏：拖拽可排序、跨窗格移动，拖到窗格边缘可分屏（最多 4 格） */
export function PaneTabs({ pane, onClosePane }: { pane: PaneId; onClosePane?: () => void }) {
  const docs = useWeft((state) => state.docs)
  const activePath = useWeft((state) => state.activePath)
  const activateDoc = useWeft((state) => state.activateDoc)
  const closeDoc = useWeft((state) => state.closeDoc)
  const paneCount = useWeft((state) => paneIdsOf(state.layout).length)
  const groupDocs = docs.filter((doc) => doc.group === pane)

  const [drag, setDrag] = useState<DragState | null>(null)
  const [menu, setMenu] = useState<MenuState | null>(null)
  const menuRef = useRef<HTMLDivElement | null>(null)
  const [menuPos, setMenuPos] = useState<{ left: number; top: number } | null>(null)
  const dragRef = useRef<DragState | null>(null)
  const suppressClick = useRef(false)
  const closeAccel = useWeft((state) => actionAccel(state.settings, 'closeTab'))

  useEffect(() => {
    const onMove = (event: PointerEvent) => {
      const current = dragRef.current
      if (!current) return
      const moved = current.moved || Math.hypot(event.clientX - current.startX, event.clientY - current.startY) > 6
      const target = moved ? dropTargetAt(event, current) : null
      if (
        event.clientX === current.x &&
        event.clientY === current.y &&
        moved === current.moved &&
        sameTarget(target, current.target)
      ) {
        return
      }
      const next = { ...current, moved, target, x: event.clientX, y: event.clientY }
      dragRef.current = next
      setDrag(next)
    }
    const finish = (event: PointerEvent) => {
      const current = dragRef.current
      if (!current) return
      const moved =
        current.moved || Math.hypot(event.clientX - current.startX, event.clientY - current.startY) > 6
      if (moved) {
        suppressClick.current = true
        window.setTimeout(() => {
          suppressClick.current = false
        }, 0)
        const target = dropTargetAt(event, current)
        const state = useWeft.getState()
        if (target?.kind === 'reorder') {
          state.reorderDocInGroup(current.path, target.slot)
        } else if (target?.kind === 'move') {
          state.moveDocToPane(current.path, target.pane)
        } else if (target?.kind === 'split') {
          state.splitPaneWithDoc(current.path, target.pane, target.side)
        }
      }
      dragRef.current = null
      setDrag(null)
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', finish)
    window.addEventListener('pointercancel', finish)
    return () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', finish)
      window.removeEventListener('pointercancel', finish)
    }
  }, [])

  useEffect(() => {
    document.body.classList.toggle('is-tab-dragging', Boolean(drag))
    return () => document.body.classList.remove('is-tab-dragging')
  }, [drag])

  useEffect(() => {
    if (!menu) return
    const close = (event: PointerEvent) => {
      if ((event.target as HTMLElement | null)?.closest('.pane-menu')) return
      setMenu(null)
    }
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setMenu(null)
    }
    document.addEventListener('pointerdown', close, true)
    document.addEventListener('keydown', onKey, true)
    return () => {
      document.removeEventListener('pointerdown', close, true)
      document.removeEventListener('keydown', onKey, true)
    }
  }, [menu])

  /** 菜单贴着窗口边缘弹出时向内收，否则项一多就溢出屏幕 */
  useLayoutEffect(() => {
    if (!menu || !menuRef.current) {
      setMenuPos(null)
      return
    }
    const box = menuRef.current.getBoundingClientRect()
    const pad = 8
    setMenuPos({
      left: Math.max(pad, Math.min(menu.x, window.innerWidth - box.width - pad)),
      top: Math.max(pad, Math.min(menu.y, window.innerHeight - box.height - pad)),
    })
  }, [menu])

  const menuDocs = menu ? docs.filter((doc) => doc.group === menu.pane) : []
  const menuIndex = menu ? menuDocs.findIndex((doc) => doc.path === menu.path) : -1
  const leftDocs = menuIndex > 0 ? menuDocs.slice(0, menuIndex) : []
  const rightDocs = menuIndex >= 0 ? menuDocs.slice(menuIndex + 1) : []
  const otherDocs = menu ? menuDocs.filter((doc) => doc.path !== menu.path) : []
  const closeThese = (list: Array<{ path: string }>) => {
    setMenu(null)
    void useWeft.getState().closeDocs(list.map((doc) => doc.path))
  }

  const preview = (() => {
    if (!drag?.moved || !drag.target || drag.target.kind === 'reorder') return null
    const target = drag.target
    const rect = paneBodyRect(target.pane)
    if (!rect) return null
    if (target.kind === 'split') {
      return { rect: zoneRect(rect, target.side), label: `在${sideLabel[target.side]}分屏`, move: false }
    }
    return {
      rect: { left: rect.left, top: rect.top, width: rect.width, height: rect.height },
      label: '松手移到这里',
      move: true,
    }
  })()

  const dropLine = (() => {
    if (!drag?.moved || drag.target?.kind !== 'reorder') return null
    const target = drag.target
    const strip = document.querySelector<HTMLElement>(`.editor-pane[data-group="${pane}"] .pane-tabs`)
    if (!strip) return null
    const tabs = Array.from(strip.querySelectorAll<HTMLElement>('.tab')).filter(
      (el) => el.dataset.docPath !== drag.path,
    )
    if (!tabs.length) return null
    const stripBox = strip.getBoundingClientRect()
    const slot = Math.min(target.slot, tabs.length)
    let x: number
    if (slot <= 0) x = tabs[0].getBoundingClientRect().left - 2
    else if (slot >= tabs.length) x = tabs[tabs.length - 1].getBoundingClientRect().right + 2
    else x = (tabs[slot - 1].getBoundingClientRect().right + tabs[slot].getBoundingClientRect().left) / 2
    return { left: x, top: stripBox.top + 8, height: Math.max(18, stripBox.height - 18) }
  })()

  if (!groupDocs.length) {
    return (
      <div className="tabbar pane-tabs is-empty">
        {onClosePane ? (
          <button className="pane-tabs__close" title="关闭窗格" onClick={onClosePane}>
            <Icon name="close" size={11} />
          </button>
        ) : null}
      </div>
    )
  }

  return (
    <>
      <div className="tabbar pane-tabs">
        {groupDocs.map((doc) => (
          <div
            key={doc.path}
            data-doc-path={doc.path}
            className={`tab ${doc.path === activePath ? 'is-active' : ''}${
              drag?.moved && drag.path === doc.path ? ' is-dragging' : ''
            }`}
            onPointerDown={(event) => {
              if (event.button !== 0) return
              if ((event.target as HTMLElement).closest('.tab__close')) return
              const rect = event.currentTarget.getBoundingClientRect()
              const next: DragState = {
                path: doc.path,
                name: doc.name.replace(/\.mdx?$|\.markdown$|\.txt$/, ''),
                pane: doc.group,
                startX: event.clientX,
                startY: event.clientY,
                x: event.clientX,
                y: event.clientY,
                grabX: event.clientX - rect.left,
                grabY: event.clientY - rect.top,
                width: Math.round(rect.width),
                moved: false,
                target: null,
              }
              dragRef.current = next
              setDrag(next)
            }}
            onDragStart={(event) => event.preventDefault()}
            onClick={(event) => {
              if (suppressClick.current) return
              if (event.altKey) {
                const state = useWeft.getState()
                const ids = paneIdsOf(state.layout)
                if (ids.length > 1) {
                  const index = ids.indexOf(doc.group)
                  state.moveDocToPane(doc.path, ids[(index + 1) % ids.length])
                }
                return
              }
              activateDoc(doc.path)
              // 侧栏开着：切回「文件」并展开定位（带滚动高亮）
              // 侧栏收起：不弹开侧栏，但同样把树展开到该文件，重新打开侧栏时不会停在旧层级
              const state = useWeft.getState()
              if (state.sidebarOpen) void state.revealInTree(doc.path)
              else void state.syncTreeToPath(doc.path)
            }}
            onContextMenu={(event) => {
              event.preventDefault()
              setMenu({ path: doc.path, pane: doc.group, x: event.clientX, y: event.clientY })
            }}
            onAuxClick={(event) => {
              if (event.button === 1) void closeDoc(doc.path)
            }}
            title={`${doc.path}\n按住拖动可排序；拖到窗格边缘分屏，窗格中央移动，右键更多操作`}
          >
            <span
              className={`tab__icon${doc.kind === 'code' ? ' is-code' : doc.kind === 'image' ? ' is-image' : doc.kind === 'video' ? ' is-video' : ''}`}
            >
              <Icon name={doc.kind === 'code' ? 'source' : doc.kind === 'video' ? 'film' : 'file'} size={13} />
            </span>
            <span className="tab__name">{doc.name.replace(/\.mdx?$|\.markdown$|\.txt$/, '')}</span>
            <button
              className={`tab__close${doc.dirty ? ' has-dirty' : ''}`}
              title={doc.dirty ? '有未保存修改 · 关闭' : '关闭'}
              onClick={(event) => {
                event.stopPropagation()
                void closeDoc(doc.path)
              }}
            >
              {doc.dirty ? <span className="tab__dirty" /> : null}
              <Icon name="close" size={12} />
            </button>
          </div>
        ))}
        {onClosePane ? (
          <button className="pane-tabs__close" title="关闭窗格" onClick={onClosePane}>
            <Icon name="close" size={11} />
          </button>
        ) : null}
      </div>
      {drag?.moved ? (
        <div
          className="tab-drag-ghost"
          style={{ left: drag.x - drag.grabX, top: drag.y - drag.grabY, width: drag.width }}
        >
          <span className="tab-drag-ghost__icon">
            <Icon name="file" size={13} />
          </span>
          <span className="tab-drag-ghost__name">{drag.name}</span>
        </div>
      ) : null}
      {dropLine ? (
        <div
          className="tab-drop-line"
          style={{ left: dropLine.left - 1, top: dropLine.top, height: dropLine.height }}
        />
      ) : null}
      {preview ? (
        <div
          className={`tab-split-zone is-over${preview.move ? ' is-move' : ''}`}
          style={preview.rect}
        >
          <span>{preview.label}</span>
        </div>
      ) : null}
      {menu ? (
        <div
          className="pane-menu"
          ref={menuRef}
          style={{
            left: menuPos?.left ?? menu.x,
            top: menuPos?.top ?? menu.y,
            visibility: menuPos ? 'visible' : 'hidden',
          }}
        >
          <MenuItem
            label="在右侧分屏"
            onClick={() => {
              setMenu(null)
              void useWeft.getState().openInSplit(menu.path, 'right')
            }}
          />
          <MenuItem
            label="在下方分屏"
            onClick={() => {
              setMenu(null)
              void useWeft.getState().openInSplit(menu.path, 'down')
            }}
          />
          <MenuItem
            label="在左侧分屏"
            disabled={paneCount >= MAX_PANES}
            onClick={() => {
              setMenu(null)
              void useWeft.getState().openInSplit(menu.path, 'left')
            }}
          />
          <MenuItem
            label="在上方分屏"
            disabled={paneCount >= MAX_PANES}
            onClick={() => {
              setMenu(null)
              void useWeft.getState().openInSplit(menu.path, 'up')
            }}
          />
          <div className="pane-menu__sep" />
          <MenuItem
            label="关闭标签"
            hint={closeAccel}
            onClick={() => {
              setMenu(null)
              void useWeft.getState().closeDoc(menu.path)
            }}
          />
          {/* 目标数量为 0 时置灰而不是隐藏：VS Code / Chrome 是隐藏的，
              但那会让人以为没这个功能（单标签右键时整片新项凭空消失） */}
          <MenuItem label="关闭其他标签" disabled={!otherDocs.length} onClick={() => closeThese(otherDocs)} />
          <MenuItem label="关闭左侧标签" disabled={!leftDocs.length} onClick={() => closeThese(leftDocs)} />
          <MenuItem label="关闭右侧标签" disabled={!rightDocs.length} onClick={() => closeThese(rightDocs)} />
          <MenuItem
            label="关闭全部标签"
            disabled={menuDocs.length < 2}
            onClick={() => closeThese(menuDocs)}
          />
          <div className="pane-menu__sep" />
          <MenuItem
            label="关闭窗格"
            disabled={paneCount < 2}
            onClick={() => {
              setMenu(null)
              useWeft.getState().closePane(menu.pane)
            }}
          />
        </div>
      ) : null}
    </>
  )
}
