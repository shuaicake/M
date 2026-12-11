/**
 * 分屏滚动联动：行比例中转（Joplin 式），避免左右总高度不同却硬对齐像素比。
 */
import {
  cmLinePercentFromScroll,
  cmScrollTopForLinePercent,
  proseLinePercentFromScroll,
  proseScrollTopForLinePercent,
  type ScrollMapEntry,
} from './split-line-scroll'
import { shouldPauseSplitScrollSync } from './selection-guard'
import { applyScrollRatio, scrollRatioOf, SPLIT_SCROLL_EPS } from './split-scroll'
import type { EditorView } from '@codemirror/view'

type ScrollSide = 'editor' | 'preview'

let muteSplitScroll = 0
let holdUntil = 0

/** 程序化设置 scrollTop 时暂时屏蔽联动，避免互相拉扯 */
export function muteSplitScrollSync(run: () => void) {
  muteSplitScroll += 1
  try {
    run()
  } finally {
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        muteSplitScroll = Math.max(0, muteSplitScroll - 1)
      })
    })
  }
}

/**
 * 一侧内容被外部改稿后，浏览器/编辑器会为保持阅读位置自己调整 scrollTop。
 * 这些非用户滚动如果被联动放大，另一侧就会「跟着抖」。短时间内只看不动。
 */
export function holdSplitScrollSync(ms = 260) {
  holdUntil = Math.max(holdUntil, performance.now() + ms)
}

export type SplitScrollBridge = {
  getView: () => EditorView | null
  getMap: () => ScrollMapEntry[]
  getLineCount: () => number
  getMarkdown: () => string
  proseRoot: () => HTMLElement | null
  /** 地图为空时尝试补建（例如 replaceAll 刚结束） */
  ensureMap?: () => void
  /** 文档/布局已变，地图过期时在下次滚动前重建 */
  isMapStale?: () => boolean
}

export function bindSplitScrollSync(
  editorScroller: HTMLElement,
  previewScroller: HTMLElement,
  bridge: SplitScrollBridge,
  onLinePercent?: (p: number) => void
) {
  const echo: Record<ScrollSide, number> = { editor: 0, preview: 0 }
  let editorRaf = 0
  let previewRaf = 0

  /** 用户主动滚动（滚轮/按住滚动条/触屏）才触发联动；打字引起的重锚定不算 */
  const onGesture = () => {
    holdUntil = 0
  }
  editorScroller.addEventListener('wheel', onGesture, { passive: true })
  editorScroller.addEventListener('pointerdown', onGesture, { passive: true })
  editorScroller.addEventListener('touchstart', onGesture, { passive: true })
  previewScroller.addEventListener('wheel', onGesture, { passive: true })
  previewScroller.addEventListener('pointerdown', onGesture, { passive: true })
  previewScroller.addEventListener('touchstart', onGesture, { passive: true })

  const makeHandler = (
    from: 'editor' | 'preview',
    srcKey: ScrollSide,
    dstKey: ScrollSide,
    rafSlot: 'editorRaf' | 'previewRaf'
  ) => {
    return () => {
      if (shouldPauseSplitScrollSync() || muteSplitScroll > 0 || performance.now() < holdUntil) {
        if (echo[srcKey] > 0) echo[srcKey] -= 1
        return
      }
      if (echo[srcKey] > 0) {
        echo[srcKey] -= 1
        return
      }
      if (rafSlot === 'editorRaf' ? editorRaf : previewRaf) return
      const id = requestAnimationFrame(() => {
        if (rafSlot === 'editorRaf') editorRaf = 0
        else previewRaf = 0
        /** 派发改稿到本帧之间可能才进入 hold，帧内再确认一次 */
        if (muteSplitScroll > 0 || performance.now() < holdUntil) return

        const view = bridge.getView()
        if (bridge.isMapStale?.()) bridge.ensureMap?.()
        const map = bridge.getMap()
        if (!map.length) bridge.ensureMap?.()
        const lineCount = bridge.getLineCount()
        if (lineCount <= 1) return

        let linePercent: number | null = null
        if (from === 'editor' && view) {
          linePercent = cmLinePercentFromScroll(view)
        } else if (from === 'preview') {
          if (!map.length) return
          linePercent = proseLinePercentFromScroll(map, previewScroller, lineCount)
        }

        if (linePercent == null) return
        onLinePercent?.(linePercent)

        if (from === 'editor') {
          if (!map.length) {
            applyScrollRatio(previewScroller, scrollRatioOf(editorScroller))
            return
          }
          const top = proseScrollTopForLinePercent(map, previewScroller, linePercent, lineCount)
          if (Math.abs(previewScroller.scrollTop - top) <= SPLIT_SCROLL_EPS) return
          echo.preview += 1
          previewScroller.scrollTop = top
          return
        }

        if (view) {
          if (!map.length) {
            const ratio = scrollRatioOf(previewScroller)
            applyScrollRatio(editorScroller, ratio)
            return
          }
          const top = cmScrollTopForLinePercent(view, linePercent)
          if (Math.abs(editorScroller.scrollTop - top) <= SPLIT_SCROLL_EPS) return
          echo.editor += 1
          editorScroller.scrollTop = top
        }
      })
      if (rafSlot === 'editorRaf') editorRaf = id
      else previewRaf = id
    }
  }

  const onEditor = makeHandler('editor', 'editor', 'preview', 'editorRaf')
  const onPreview = makeHandler('preview', 'preview', 'editor', 'previewRaf')

  editorScroller.addEventListener('scroll', onEditor, { passive: true })
  previewScroller.addEventListener('scroll', onPreview, { passive: true })

  return () => {
    cancelAnimationFrame(editorRaf)
    cancelAnimationFrame(previewRaf)
    editorScroller.removeEventListener('scroll', onEditor)
    previewScroller.removeEventListener('scroll', onPreview)
    editorScroller.removeEventListener('wheel', onGesture)
    editorScroller.removeEventListener('pointerdown', onGesture)
    editorScroller.removeEventListener('touchstart', onGesture)
    previewScroller.removeEventListener('wheel', onGesture)
    previewScroller.removeEventListener('pointerdown', onGesture)
    previewScroller.removeEventListener('touchstart', onGesture)
  }
}