/**
 * Crepe 的代码块用 IntersectionObserver 做懒初始化 + 离屏回收：
 *   - 进入视口 200px 之前：只有源码 <pre> 占位（高度很小）
 *   - 进入视口：才初始化 CodeMirror 与预览面板（mermaid / 公式块此时才开始绘制，高度变大）
 *   - 滑出视口 200px 后：卸载，换回 <pre> 占位
 *
 * mermaid / 公式块的预览高度（几百 px）和占位高度（80px 左右）差很大，于是：
 *   1. 滚动到图附近时它才初始化 → 高度突然变大 → 下方内容被顶下去（抖动）；
 *   2. 滑出再滑回，预览反复卸载/重建 → 来回上下跳。
 * 这里对代码块做两件事：
 *   - 吞掉「离开视口」的通知：可视块（mermaid / 公式 / 收起态）常驻，不卸载；
 *   - 挂载时就补一次「已在视口」通知：不等滚动，代码块一开始就初始化并渲染出最终高度，
 *     滚动到它时不会突然长高。
 */
function shouldKeepAlive(target: Element): boolean {
  if (!target.classList.contains('milkdown-code-block')) return false
  if (target.classList.contains('weft-code-collapsed')) return true
  if (target.getAttribute('data-weft-visual-block') === '1') return true
  if (target.querySelector('.weft-mermaid, .weft-formula')) return true
  // 还没初始化时没有预览节点，只能靠语言判断：
  // 工具条的 .language-button 文本就是语言名（mermaid / latex / …）
  const btn = target.querySelector('.language-button')
  const lang = (target.getAttribute('data-weft-lang') || btn?.textContent || '').trim()
  return /^(mermaid|mmd|latex|tex|math)$/i.test(lang)
}

export function installVisualBlockKeepAlive() {
  const Native = window.IntersectionObserver
  if (!Native) return
  const flag = '__weftVisualKeepAlive'
  if ((window as unknown as Record<string, unknown>)[flag]) return
  ;(window as unknown as Record<string, unknown>)[flag] = true

  /** observer 实例 → 它注册的回调（供补发「已在视口」通知用） */
  const callbacks = new WeakMap<IntersectionObserver, IntersectionObserverCallback>()
  /** 待补发通知的目标（下一帧统一发，避免 observe 同步回调里又触发 observe） */
  const pending = new Set<{ target: Element; observer: IntersectionObserver }>()
  let flushScheduled = false

  const flushPending = () => {
    flushScheduled = false
    const batch = Array.from(pending)
    pending.clear()
    for (const { target, observer } of batch) {
      if (!target.isConnected) continue
      const callback = callbacks.get(observer)
      if (!callback) continue
      try {
        callback([{ isIntersecting: true, target } as IntersectionObserverEntry], observer)
      } catch {
        /* 单个块通知失败不影响其它块 */
      }
    }
  }

  class WeftIntersectionObserver extends Native {
    constructor(callback: IntersectionObserverCallback, options?: IntersectionObserverInit) {
      super((entries, observer) => {
        const kept = entries.filter((entry) => entry.isIntersecting || !shouldKeepAlive(entry.target))
        if (kept.length) callback(kept, observer)
      }, options)
      callbacks.set(this, callback)
    }

    observe(target: Element) {
      super.observe(target)
      // 此刻块刚构造完（只有 <pre> 占位），data-weft-lang 还没补上，不能只靠 shouldKeepAlive。
      // 带 placeholder 的代码块一律补发一次「已在视口」，让它立刻初始化并渲染，
      // 这样高度从第一帧就是最终高度，之后滚动到它时不会突然长高。
      if (!target.classList.contains('milkdown-code-block')) return
      if (!target.querySelector('.milkdown-code-block-placeholder')) return
      pending.add({ target, observer: this })
      if (flushScheduled) return
      flushScheduled = true
      window.requestAnimationFrame(flushPending)
    }
  }

  window.IntersectionObserver = WeftIntersectionObserver
}
