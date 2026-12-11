/**
 * 将 KaTeX 样式与 woff2 字体内嵌为单段 CSS，供离线 HTML/PDF 导出使用。
 * 在 build / dist 前运行：node scripts/build-katex-export-css.mjs
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const katexDir = path.join(root, 'node_modules', 'katex', 'dist')
const cssPath = path.join(katexDir, 'katex.min.css')
const outPath = path.join(root, 'src', 'lib', 'katex-embedded-css.ts')

if (!fs.existsSync(cssPath)) {
  console.error('[katex-export] 未找到 katex.min.css，请先 npm install')
  process.exit(1)
}

let css = fs.readFileSync(cssPath, 'utf8')
const urlRe = /url\((?:'|")?(fonts\/[^'")]+\.woff2)(?:'|")?\)[^,]*/g

css = css.replace(/url\((?:'|")?fonts\/([^'")]+)\.woff2(?:'|")?\)\s*format\((?:'|")?woff2(?:'|")?\)/g, (_m, file) => {
  const fontPath = path.join(katexDir, 'fonts', `${file}.woff2`)
  if (!fs.existsSync(fontPath)) return _m
  const base64 = fs.readFileSync(fontPath).toString('base64')
  return `url(data:font/woff2;base64,${base64}) format("woff2")`
})

css = css.replace(/,\s*url\((?:'|")?fonts\/[^'")]+\.woff(?:'|")?\)\s*format\((?:'|")?woff(?:'|")?\)/g, '')
css = css.replace(/,\s*url\((?:'|")?fonts\/[^'")]+\.ttf(?:'|")?\)\s*format\((?:'|")?truetype(?:'|")?\)/g, '')

const escaped = css.replace(/\\/g, '\\\\').replace(/`/g, '\\`').replace(/\$\{/g, '\\${')

const banner = `/** 自动生成：node scripts/build-katex-export-css.mjs — 请勿手改 */\n`
const body = `${banner}export const KATEX_EMBEDDED_CSS = \`${escaped}\`\n`

fs.writeFileSync(outPath, body, 'utf8')
console.log('[katex-export] wrote', path.relative(root, outPath), `(${(body.length / 1024).toFixed(0)} KB)`)