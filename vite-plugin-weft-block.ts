import { readFileSync } from 'node:fs'
import path from 'node:path'
import type { Plugin } from 'vite'

const PATCH = readFileSync(
  path.resolve(import.meta.dirname, 'src/lib/patch/select-root-node-by-dom.js'),
  'utf8'
)
const PATCH_BODY = PATCH.replace(/^\/\*\*[\s\S]*?\*\/\n?/gm, '').trim()

/** 修补 @milkdown/plugin-block：表格上显示块手柄 + 用真实鼠标 X 定位 */
export function weftMilkdownBlockPatch(): Plugin {
  return {
    name: 'weft-milkdown-block-patch',
    enforce: 'pre',
    transform(code, id) {
      const norm = id.replace(/\\/g, '/')
      // 预打包后的 chunk 名带哈希、会变，按源码特征识别而不是写死文件名
      if (!norm.includes('.vite/deps') && !norm.includes('@milkdown/plugin-block')) return
      if (!code.includes('function selectRootNodeByDom')) return
      let next = code
      if (code.includes('//#region src/__internal__/select-node-by-dom.ts')) {
        next = next.replace(
          /\/\/#region src\/__internal__\/select-node-by-dom\.ts[\s\S]*?\/\/#endregion/,
          `//#region src/__internal__/select-node-by-dom.ts\n${PATCH_BODY}\n//#endregion`
        )
      } else {
        next = next.replace(
          /function selectRootNodeByDom\(view, coords, filterNodes\) \{[\s\S]*?\n\}/,
          PATCH_BODY
        )
      }
      next = next.replace(
        'const x = rect.left + rect.width / 2;',
        'const x = event.clientX;'
      )
      next = next.replace(
        'view.root.elementFromPoint(x, event.clientY)',
        'document.elementFromPoint(x, event.clientY)'
      )
      return next === code ? undefined : next
    },
  }
}