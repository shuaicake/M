/**
 * 安装 `window.m`。
 *
 * 必须在任何业务模块之前执行 —— `src/lib/bridge.ts` 在模块求值时就做了
 * `window.m ?? createMockBridge()`，晚一步就会整棵树退化成浏览器 mock。
 * 各 HTML 入口的第一条 import 指向本文件即可。
 */

import { createMBridge } from './tauri-bridge'
import { isTauri } from './tauri'

if (isTauri && !window.m) {
  window.m = createMBridge()
}
