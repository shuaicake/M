/** 预览布局变化（图、mermaid 等）后通知分屏刷新行→像素地图 */

export const SPLIT_SCROLL_MAP_DIRTY = 'weft:split-scroll-map-dirty'

let splitDirtyTimer = 0

export function markSplitScrollMapDirty() {
  window.dispatchEvent(new CustomEvent(SPLIT_SCROLL_MAP_DIRTY))
}

/** 分屏里图/公式高度已稳定后合并刷新，避免绘制过程中滚动地图连环跳 */
export function markSplitScrollMapDirtyDebounced() {
  window.clearTimeout(splitDirtyTimer)
  splitDirtyTimer = window.setTimeout(() => markSplitScrollMapDirty(), 500)
}