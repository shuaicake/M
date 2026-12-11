/**
 * Crepe 的代码块用 IntersectionObserver 做离屏回收：滑出视口 200px 后卸载
 * CodeMirror 与整个预览面板，换成显示源码的 <pre> 占位；滑回来再重建。
 * mermaid / 公式块的预览高度和占位高度差几百像素，滚动时来回切换会让正文
 * 整体上下跳动。这里对可视代码块吞掉「离开视口」的通知，让预览面板常驻，
 * 普通代码块仍按 Crepe 默认回收。
 * 收起态的代码块同样不回收：占位块没有工具条，收起后语言名和按钮会一起消失。
 */
function shouldKeepAlive(target: Element): boolean {
  if (!target.classList.contains('milkdown-code-block')) return false
  if (target.classList.contains('weft-code-collapsed')) return true
  if (target.getAttribute('data-weft-visual-block') === '1') return true
  return Boolean(target.querySelector('.weft-mermaid, .weft-formula'))
}

export function installVisualBlockKeepAlive() {
  const Native = window.IntersectionObserver
  if (!Native) return
  const flag = '__weftVisualKeepAlive'
  if ((window as unknown as Record<string, unknown>)[flag]) return
  ;(window as unknown as Record<string, unknown>)[flag] = true

  class WeftIntersectionObserver extends Native {
    constructor(callback: IntersectionObserverCallback, options?: IntersectionObserverInit) {
      super((entries, observer) => {
        const kept = entries.filter((entry) => entry.isIntersecting || !shouldKeepAlive(entry.target))
        if (kept.length) callback(kept, observer)
      }, options)
    }
  }

  window.IntersectionObserver = WeftIntersectionObserver
}
