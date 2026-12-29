/**
 * 安装 `window.m`。
 *
 * - Electron：preload.cjs 在页面脚本前就会注入 `window.m`，这里什么都不用做。
 * - 浏览器预览（无 preload）：`src/lib/bridge.ts` 的 `window.m ?? createMockBridge()`
 *   会回退到内存 mock，直接可用。
 *
 * 仍然保留这个入口是为了保证 `install` 永远最先被求值（各 HTML 入口第一条 import 指向它）。
 */
export {}
