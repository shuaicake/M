import { useEffect } from 'react'
import { getActiveEditorLayer, updateOutlineScrollActive } from '../lib/outline-scroll'
import { useWeft } from '../store'

/** 监听正文滚动，同步大纲当前节 */
export function OutlineScrollSpy() {
  const activePath = useWeft((state) => state.activePath)
  const headings = useWeft((state) => state.headings)
  const activePane = useWeft((state) => state.activePane)
  const setActiveHeadingId = useWeft((state) => state.setActiveHeadingId)

  useEffect(() => {
    if (!activePath) {
      setActiveHeadingId(null)
      return
    }

    let raf = 0
    const run = () => {
      updateOutlineScrollActive(headings, setActiveHeadingId)
    }
    const onScroll = (event: Event) => {
      const target = event.target
      if (!(target instanceof HTMLElement)) return
      if (!target.closest('.editor-layer.is-active') && !target.closest('.editor-pane.is-active')) return
      if (!target.matches('.editor-scroll, .cm-scroller')) return
      cancelAnimationFrame(raf)
      raf = requestAnimationFrame(run)
    }

    document.addEventListener('scroll', onScroll, { capture: true, passive: true })
    window.addEventListener('resize', run)
    const boot = window.requestAnimationFrame(() => {
      window.requestAnimationFrame(run)
    })

    const layer = getActiveEditorLayer()
    const observer =
      layer &&
      new MutationObserver(() => {
        cancelAnimationFrame(raf)
        raf = requestAnimationFrame(run)
      })
    if (layer && observer) {
      observer.observe(layer, { childList: true, subtree: true })
    }

    return () => {
      cancelAnimationFrame(raf)
      cancelAnimationFrame(boot)
      observer?.disconnect()
      document.removeEventListener('scroll', onScroll, true)
      window.removeEventListener('resize', run)
    }
  }, [activePath, headings, activePane, setActiveHeadingId])

  return null
}