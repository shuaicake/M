import { execFileSync } from 'node:child_process'
import { defineConfig, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'
import { milkdownBlockPatch } from './scripts/vite/plugin-milkdown-block'

function mDevClipboard(): Plugin {
  return {
    name: 'm-dev-clipboard',
    configureServer(server) {
      server.middlewares.use('/__m/clipboard', (_req, res) => {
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
  plugins: [milkdownBlockPatch(), react(), mDevClipboard()],
  server: {
    // 明确绑 IPv4 回环：默认只绑 [::1]（IPv6）时，WebView2 若走 127.0.0.1 会连不上
    // → 导航失败、窗口空白（实测 `curl 127.0.0.1:5173` 000，`curl localhost:5173` 200）。
    host: '127.0.0.1',
    port: 5173,
    strictPort: true,
    watch: {
      // src-tauri/target 里是 Rust 编译产物，编译期间被独占写入，
      // chokidar 监视它们会在 Windows 上抛 EBUSY 把整个 dev server 拖崩
      ignored: ['**/release/**', '**/dist/**', '**/src-tauri/**'],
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
        capture: 'pages/capture.html',
        pin: 'pages/pin.html',
        record: 'pages/record.html',
        scroll: 'pages/scroll.html',
        scrollmask: 'pages/scrollmask.html',
        scrollpreview: 'pages/scrollpreview.html',
        viewer: 'pages/viewer.html',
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
