import { execFileSync } from 'node:child_process'
import { defineConfig, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'
import { weftMilkdownBlockPatch } from './vite-plugin-weft-block'

// 仅开发服务器可用：浏览器预览里 navigator.clipboard.readText 会被权限直接拒绝，
// 右键菜单「粘贴」需要一条读出系统剪贴板的兜底通路（打包版走 Electron IPC）
function weftDevClipboard(): Plugin {
  return {
    name: 'weft-dev-clipboard',
    configureServer(server) {
      server.middlewares.use('/__weft/clipboard', (_req, res) => {
        let text = ''
        try {
          text = execFileSync(
            'powershell.exe',
            [
              '-NoProfile',
              '-NonInteractive',
              '-Command',
              '[Console]::OutputEncoding=[Text.Encoding]::UTF8; [Console]::Out.Write((Get-Clipboard -Raw))',
            ],
            { encoding: 'utf8', timeout: 2000 }
          )
        } catch {
          /* 剪贴板为空或被占用时返回空串 */
        }
        res.setHeader('Content-Type', 'application/json')
        res.setHeader('Cache-Control', 'no-store')
        res.end(JSON.stringify({ text }))
      })
    },
  }
}

export default defineConfig({
  base: './',
  plugins: [weftMilkdownBlockPatch(), react(), weftDevClipboard()],
  server: {
    port: 5173,
    strictPort: true,
    watch: {
      ignored: ['**/release/**', '**/dist/**'],
    },
  },
  build: {
    // 不为每个产物算一遍 gzip 体积：mermaid 单块 3.3MB，压缩体积统计要额外几秒，
    // 而体积数据只在 `vite build` 的终端报表里看一眼，打包流程并不需要。
    reportCompressedSize: false,
    modulePreload: {
      resolveDependencies: (_filename, deps) =>
        deps.filter((dep) => !/(?:^|[/\\])(?:mermaid|crepe|codemirror)-[^/\\]+\.js$/i.test(dep)),
    },
    outDir: 'dist',
    emptyOutDir: true,
    target: 'chrome120',
    chunkSizeWarningLimit: 6000,
    rollupOptions: {
      input: {
        main: 'index.html',
        capture: 'capture.html',
        pin: 'pin.html',
        control: 'control.html',
        record: 'record.html',
      },
      output: {
        manualChunks(id) {
          // 预加载助手被并进 codemirror 大块时，入口会静态依赖 1.7M 的编辑器代码
          if (id.includes('vite/preload-helper')) return 'vite-preload'
          if (!id.includes('node_modules')) return
          if (id.includes('mermaid') || id.includes('d3-') || id.includes('/d3/')) return 'mermaid'
          if (id.includes('@milkdown') || id.includes('prosemirror')) return 'crepe'
          if (id.includes('@codemirror') || id.includes('@lezer')) return 'codemirror'
          if (id.includes('react')) return 'react'
        },
      },
    },
  },
})
