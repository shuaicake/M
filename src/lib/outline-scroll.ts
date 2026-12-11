import type { Heading } from '../types'

const SCROLL_ANCHOR = 80

export type HeadingDomPair = { heading: Heading; el: HTMLElement }

/** 与正文跳转一致：优先按大纲顺序对齐 DOM 标题 */
export function resolveHeadingDomPairs(host: ParentNode, headings: Heading[]): HeadingDomPair[] {
  const dom = Array.from(host.querySelectorAll('h1, h2, h3, h4, h5, h6'))
  const pairs: HeadingDomPair[] = []
  for (let i = 0; i < headings.length; i++) {
    const el = dom[i]
    if (el instanceof HTMLElement) pairs.push({ heading: headings[i], el })
  }
  if (pairs.length) return pairs
  for (const heading of headings) {
    const want = heading.text.trim()
    const el = dom.find((node) => (node.textContent || '').trim() === want)
    if (el instanceof HTMLElement) pairs.push({ heading, el })
  }
  return pairs
}

export function activeHeadingIdFromProse(
  scroller: HTMLElement,
  pairs: HeadingDomPair[]
): string | null {
  if (!pairs.length) return null
  const scRect = scroller.getBoundingClientRect()
  const anchor = scroller.scrollTop + SCROLL_ANCHOR
  let id = pairs[0].heading.id
  for (const { heading, el } of pairs) {
    const top = el.getBoundingClientRect().top - scRect.top + scroller.scrollTop
    if (top <= anchor + 2) id = heading.id
    else break
  }
  return id
}

export function activeHeadingIdFromSource(
  scroller: HTMLElement,
  headings: Heading[]
): string | null {
  if (!headings.length) return null
  const lines = scroller.querySelectorAll('.cm-line')
  if (!lines.length) return headings[0]?.id ?? null
  const scRect = scroller.getBoundingClientRect()
  const anchor = scroller.scrollTop + SCROLL_ANCHOR
  let id = headings[0].id
  for (const heading of headings) {
    const lineEl = lines[heading.line - 1]
    if (!(lineEl instanceof HTMLElement)) continue
    const top = lineEl.getBoundingClientRect().top - scRect.top + scroller.scrollTop
    if (top <= anchor + 2) id = heading.id
    else break
  }
  return id
}

/** 当前激活的编辑区容器（新旧布局兼容） */
export function getActiveEditorLayer(): HTMLElement | null {
  return (
    document.querySelector<HTMLElement>('.editor-layer.is-active') ??
    document.querySelector<HTMLElement>('.editor-pane.is-active .editor-pane__body')
  )
}

export function pickActiveEditorScroller(): HTMLElement | null {
  const layer = getActiveEditorLayer()
  if (!layer) return null
  return (
    layer.querySelector<HTMLElement>('.editor-scroll') ??
    layer.querySelector<HTMLElement>('.cm-scroller') ??
    null
  )
}

export function updateOutlineScrollActive(headings: Heading[], setId: (id: string | null) => void) {
  if (!headings.length) {
    setId(null)
    return
  }
  const layer = getActiveEditorLayer()
  if (!layer) return

  const proseScroller = layer.querySelector<HTMLElement>('.editor-scroll')
  const proseRoot =
    layer.querySelector<HTMLElement>('.ProseMirror') ?? layer.querySelector<HTMLElement>('.milkdown')
  if (proseScroller && proseRoot) {
    const pairs = resolveHeadingDomPairs(proseRoot, headings)
    if (pairs.length) {
      setId(activeHeadingIdFromProse(proseScroller, pairs))
      return
    }
  }

  const cmScroller = layer.querySelector<HTMLElement>('.source-pane:not(.source-pane--prose) .cm-scroller')
  if (cmScroller) {
    setId(activeHeadingIdFromSource(cmScroller, headings))
    return
  }

  if (proseScroller && proseRoot) {
    setId(activeHeadingIdFromProse(proseScroller, resolveHeadingDomPairs(proseRoot, headings)))
  }
}