/** 略放宽死区，减轻动态块（代码/Mermaid）旁 micro-scroll 抖动 */
export const SPLIT_SCROLL_EPS = 4

export function scrollRatioOf(el: HTMLElement): number {
  const max = el.scrollHeight - el.clientHeight
  return max > SPLIT_SCROLL_EPS ? el.scrollTop / max : 0
}

export function applyScrollRatio(el: HTMLElement, ratio: number) {
  const max = el.scrollHeight - el.clientHeight
  if (max <= SPLIT_SCROLL_EPS) return
  const target = ratio * max
  if (Math.abs(el.scrollTop - target) <= SPLIT_SCROLL_EPS) return
  el.scrollTop = target
}

export function canScrollRatio(el: HTMLElement) {
  return el.scrollHeight - el.clientHeight > SPLIT_SCROLL_EPS
}