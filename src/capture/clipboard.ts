/**
 * 当前 Electron 的主进程 clipboard.write 只接受 ClipboardItem 数组，
 * 而主进程里没有 ClipboardItem 这个类，写图片会直接抛 TypeError。
 * 图片剪贴板统一由渲染层用标准 Async Clipboard API 写入。
 */
type ClipboardItemCtor = new (items: Record<string, Blob>) => unknown

/**
 * 截图页的 CSP 里 connect-src 不含 data:，fetch(dataUrl) 会直接 failed to fetch，
 * 所以这里自己把 base64 解成字节，不经过网络层。
 */
function dataUrlToBlob(dataUrl: string): { type: string; blob: Blob } | null {
  const match = /^data:([^;,]+)(;base64)?,(.*)$/s.exec(dataUrl)
  if (!match) return null
  const type = match[1] || 'image/png'
  if (!match[2]) return null
  try {
    const binary = atob(match[3])
    const bytes = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i)
    return { type, blob: new Blob([bytes], { type }) }
  } catch {
    return null
  }
}

export async function copyImageToClipboard(dataUrl: string): Promise<boolean> {
  if (!String(dataUrl || '').startsWith('data:image/')) return false
  try {
    const decoded = dataUrlToBlob(String(dataUrl))
    if (!decoded) return false
    const Item = (window as unknown as { ClipboardItem?: ClipboardItemCtor }).ClipboardItem
    if (!navigator.clipboard || typeof Item !== 'function') return false
    // 必须挂在 navigator.clipboard 上调用，取出来单独调用会 Illegal invocation
    const clip = navigator.clipboard as unknown as { write: (items: unknown[]) => Promise<void> }
    await clip.write([new Item({ [decoded.type]: decoded.blob })])
    return true
  } catch (error) {
    console.warn('[m] 写入图片剪贴板失败', error)
    return false
  }
}
