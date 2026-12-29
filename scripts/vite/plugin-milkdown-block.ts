import { readFileSync } from 'node:fs'
import path from 'node:path'
import type { Plugin } from 'vite'

const PATCH = readFileSync(
  path.resolve(import.meta.dirname, '../../src/lib/patch/select-root-node-by-dom.js'),
  'utf8'
)
const PATCH_BODY = PATCH.replace(/^\/\*\*[\s\S]*?\*\/\n?/gm, '').trim()

/** 修补 @milkdown/plugin-block：表格上显示块手柄 + 用真实鼠标 X 定位 */
export function milkdownBlockPatch(): Plugin {
  return {
    // 名字带版本号：Vite 的依赖预构建 hash 会包含插件名，改名可让旧的 immutable
    // 依赖缓存失效，确保新补丁（代码块语言竞态修复）在重启 dev 后立刻生效。
    name: 'm-milkdown-block-patch-v2',
    enforce: 'pre',
    transform(code, id) {
      const norm = id.replace(/\\/g, '/')
      let next = code

      // 修 @milkdown/components 代码块视图的语言加载竞态：
      // 代码块离屏回收（teardown，5s）后再次进入视口会 initializeCodeMirror 新建
      // CodeMirror；如果上一次的语言加载 promise 迟到 resolve（把 languageName 写回），
      // 新的 updateLanguage() 会因「languageName === this.languageName」直接早退，
      // 新 CM 永远没有语言解析器 → 滚动出来的代码块白字无高亮。
      // 每次重新初始化时清空 languageName，强制重新 load 并 reconfigure 语言。
      if (next.includes('initializeCodeMirror() {') && next.includes('this.languageName = ""')) {
        const fixed = next.replace(
          /initializeCodeMirror\(\) \{\r?\n([ \t]*)if \(this\.initialized\) return;\r?\n([ \t]*)this\.initialized = true;/,
          (match, indent) => `${match}\n${indent}this.languageName = "";`
        )
        if (fixed !== next) next = fixed
      }

      // 预打包后的 chunk 名带哈希、会变，按源码特征识别而不是写死文件名
      if (
        (!norm.includes('.vite/deps') && !norm.includes('@milkdown/plugin-block')) ||
        !next.includes('function selectRootNodeByDom')
      ) {
        return next === code ? undefined : next
      }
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