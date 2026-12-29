/**
 * 导出预览/打印用的隐藏窗口。
 *
 * 只做一件事：收到导出 HTML 后把它写进当前文档，等字体与图片都就绪，
 * 再回调后端「可以打印了」。WebView2 的 PrintToPdf 拿到的是已排版好的页面，
 * 所以这里的等待不能省 —— 否则图片会打成空白。
 */

import { useEffect } from 'react'
import { createRoot } from 'react-dom/client'
import { invoke } from '../lib/bridge/tauri'

async function waitForAssets() {
  try {
    await document.fonts?.ready
  } catch {
    /* 字体接口不存在时直接继续 */
  }
  const images = Array.from(document.images ?? [])
  await Promise.all(
    images.map(
      (image) =>
        new Promise<void>((resolve) => {
          if (image.complete) {
            resolve()
            return
          }
          image.addEventListener('load', () => resolve(), { once: true })
          image.addEventListener('error', () => resolve(), { once: true })
          // 单张图卡住不能拖死整次导出
          setTimeout(resolve, 3000)
        })
    )
  )
  await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))
}

function Viewer() {
  useEffect(() => {
    let stopped = false
    let timer: number | undefined

    const loop = async () => {
      if (stopped) return
      let task: { id: number; html: string } | null = null
      try {
        task = await invoke<{ id: number; html: string } | null>('export_take')
      } catch {
        task = null
      }
      if (task) {
        try {
          document.open()
          document.write(task.html)
          document.close()
          await waitForAssets()
        } catch (error) {
          console.warn('[m] 导出页面渲染失败', error)
        } finally {
          void invoke('export_ready', { id: task.id }).catch(() => {})
        }
      }
      // 主动轮询而不是等事件：窗口首次加载比后端 emit 慢，订阅必然迟到
      timer = window.setTimeout(loop, task ? 60 : 150)
    }

    void loop()
    return () => {
      stopped = true
      if (timer) window.clearTimeout(timer)
    }
  }, [])

  return null
}

const container = document.getElementById('root')
if (container) createRoot(container).render(<Viewer />)
