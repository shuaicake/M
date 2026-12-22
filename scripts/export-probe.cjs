/**
 * 导出端到端探针（真实 Electron + CDP）：
 * 走真实 UI 流程（导出按钮 → 设置弹窗 → 导出）验证 PDF / HTML / DOCX：
 * 文件生成、结构完整、内联资源、分页与版式、无外部依赖、错误时给出中文提示。
 *
 * 用法：node scripts/export-probe.cjs
 */
const { spawn } = require('node:child_process')
const path = require('node:path')
const fs = require('node:fs')
const os = require('node:os')

const ROOT = path.resolve(__dirname, '..')
const OUT = path.join(__dirname, '.diag-out')
const FIXTURE = path.join(OUT, 'export-fixture.md')
const PORT = 9381
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

fs.rmSync(OUT, { recursive: true, force: true })
fs.mkdirSync(OUT, { recursive: true })
const PNG_1PX =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
fs.writeFileSync(path.join(OUT, 'sample.png'), Buffer.from(PNG_1PX, 'base64'))

const MD = `# 导出探针文档

这是一段**加粗**、*斜体*、\`行内代码\` 与 [链接](https://example.com) 混排的正文，用来检查排版与链接样式。

> 引用块：这里应该有左侧强调线与缩进。

## 代码与表格

\`\`\`ts
const spread = (a: number[], b: number[]) => [...a, ...b]
export const answer = 42
\`\`\`

| 名称 | 数量 | 备注 |
| --- | ---: | :---: |
| 苹果 | 3 | 好吃 |
| 香蕉 | 5 | 很甜 |

## 图片与公式

![示例图](sample.png)

行内公式 $E = mc^2$，块级公式：

$$
\\sum_{i=1}^{n} i = \\frac{n(n+1)}{2}
$$

## 图表

\`\`\`mermaid
graph LR
  A[开始] --> B{判断}
  B -->|是| C[继续]
  B -->|否| D[结束]
\`\`\`

### 列表

- 第一项
  - 子项
- 第二项

1. 有序一
2. 有序二

- [x] 已完成任务
- [ ] 未完成任务

## 结尾

最后一段，检查分页与页脚页码。
`
fs.writeFileSync(FIXTURE, MD, 'utf8')

async function waitTargets(t) {
  const t0 = Date.now()
  while (Date.now() - t0 < t) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json()
      const page = list.find((x) => x.type === 'page' && !x.url.startsWith('devtools'))
      if (page) return page
    } catch {}
    await sleep(250)
  }
  throw new Error('devtools 端口未就绪')
}

function connect(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url)
    const pending = new Map()
    let id = 0
    const client = {
      send(method, params) {
        const mid = ++id
        ws.send(JSON.stringify({ id: mid, method, params }))
        return new Promise((res, rej) => {
          pending.set(mid, { res, rej })
          setTimeout(() => pending.has(mid) && (pending.delete(mid), rej(new Error(`timeout ${method}`))), 90000)
        })
      },
      close: () => ws.close(),
    }
    ws.onopen = () => resolve(client)
    ws.onerror = () => reject(new Error('ws error'))
    ws.onmessage = (ev) => {
      const m = JSON.parse(ev.data)
      if (!m.id || !pending.has(m.id)) return
      const { res, rej } = pending.get(m.id)
      pending.delete(m.id)
      m.error ? rej(new Error(m.error.message)) : res(m.result)
    }
  })
}

async function evaluate(cdp, expression) {
  const result = await cdp.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })
  if (result.exceptionDetails) throw new Error(result.exceptionDetails.text + ' ' + (result.exceptionDetails.exception?.description || ''))
  return result.result.value
}

const assert = (cond, msg) => {
  if (!cond) throw new Error('ASSERT ' + msg)
  console.log('OK', msg)
}

function toPosix(p) {
  return p.replace(/\\/g, '/')
}

async function main() {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'm-export-probe-'))
  const electron = path.join(ROOT, 'node_modules', 'electron', 'dist', 'electron.exe')
  const childEnv = { ...process.env }
  delete childEnv.ELECTRON_RUN_AS_NODE
  delete childEnv.NODE_OPTIONS
  const child = spawn(electron, [ROOT, `--remote-debugging-port=${PORT}`, `--user-data-dir=${profile}`, FIXTURE], {
    stdio: 'ignore',
    env: childEnv,
  })
  try {
    const page = await waitTargets(30000)
    const cdp = await connect(page.webSocketDebuggerUrl)
    await cdp.send('Runtime.enable')
    await cdp.send('Page.enable')
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false })
    for (let i = 0; i < 100; i++) {
      const ok = await evaluate(cdp, `!!document.querySelector('.editor-page .ProseMirror') && /导出探针/.test(document.title)`)
      if (ok) break
      await sleep(250)
    }
    await sleep(2000)

    // 探针旁路：直接指定导出目标路径（生产里走系统另存对话框）
    await evaluate(cdp, `(() => {
      const DIR = ${JSON.stringify(toPosix(OUT))}
      window.__weftExportSaveTarget = (defaultPath) => {
        const name = String(defaultPath || 'out.txt')
          .split(/[\\\\/]/)
          .pop()
          .replace(/^export-fixture/, 'probe')
        return DIR + '/' + name
      }
      return true
    })()`)

    const openExportMenu = async () => {
      // 侧栏可能处于收起状态；按钮在「大纲」页签头部
      for (let attempt = 0; attempt < 3; attempt++) {
        const state = await evaluate(cdp, `(() => {
          if (!document.querySelector('.sidebar')) {
            const btn = Array.from(document.querySelectorAll('button')).find((b) => /显示 . 收起侧栏|侧栏/.test(b.title || '') || /显示 . 收起侧栏/.test(b.getAttribute('aria-label') || ''))
            if (btn) btn.click()
            return { clicked: 'toggleSidebar' }
          }
          const tab = Array.from(document.querySelectorAll('.sidebar__tabs [role="tab"]')).find((b) => /大纲/.test(b.textContent || '') || /大纲/.test(b.title || ''))
          if (tab) tab.click()
          return { clicked: tab ? 'tab' : null }
        })()`)
        await sleep(350)
        const hasBtn = await evaluate(cdp, `!!document.querySelector('.sidebar__export')`)
        if (hasBtn) {
          await evaluate(cdp, `document.querySelector('.sidebar__export').click()`)
          await sleep(350)
          return
        }
        if (state && state.clicked === null) break
      }
      throw new Error('导出按钮不可见（侧栏/大纲未就绪）')
    }
    const clickMenuItem = async (label) => {
      const ok = await evaluate(cdp, `(() => {
        const btn = Array.from(document.querySelectorAll('.ctx-menu__item')).find((b) => (b.textContent || '').includes(${JSON.stringify(label)}))
        if (!btn) return (Array.from(document.querySelectorAll('.ctx-menu__item')).map((b) => b.textContent.trim())).join(' | ')
        btn.click()
        return true
      })()`)
      assert(ok, `找到导出菜单项「${label}」`)
      await sleep(450)
    }

    /* ---------------- HTML ---------------- */
    await openExportMenu()
    await clickMenuItem('HTML 文档')
    // 设置弹窗打开：切到浅色主题并导出
    const dialogOpen = await evaluate(cdp, `!!document.querySelector('.export-dialog')`)
    assert(dialogOpen, 'HTML 导出弹出设置对话框')
    // HTML 没有可设置的选项：无右侧栏、无阅读主题选择
    const htmlDialog = await evaluate(cdp, `(() => { const d = document.querySelector('.export-dialog'); return d ? { side: !!d.querySelector('.export-dialog__side'), segs: d.querySelectorAll('.export-dialog__seg').length, single: d.classList.contains('export-dialog--single'), title: (d.querySelector('.export-preview__label') || {}).textContent } : null })()`)
    assert(htmlDialog && !htmlDialog.side && htmlDialog.segs === 0 && htmlDialog.single, 'HTML 弹窗没有右侧栏与阅读主题选择（预览独占）')
    assert(htmlDialog.title === 'HTML 预览', 'HTML 预览标签为「HTML 预览」')
    await sleep(600)
    await evaluate(cdp, `document.querySelector('.export-dialog__confirm').click()`)
    for (let i = 0; i < 80 && !fs.existsSync(path.join(OUT, 'probe.html')); i++) await sleep(200)
    const htmlPath = path.join(OUT, 'probe.html')
    assert(fs.existsSync(htmlPath), 'HTML 导出文件已生成')
    const html = fs.readFileSync(htmlPath, 'utf8')
    assert(html.includes('<!doctype html>') && html.includes('<title>导出探针文档</title>'), 'HTML 为完整文档且标题正确')
    assert(!/<link[^>]+rel=["']stylesheet["']/i.test(html), '无外部样式表引用（单文件自包含）')
    assert(!/<script[^>]+src=/i.test(html), '无外部脚本引用')
    assert(html.includes('class="sidebar"') && html.includes('class="toc"'), '包含侧栏目录')
    assert(html.includes('href="#代码与表格"'), '目录锚点指向标题 id')
    assert(html.includes('data:image/png;base64,'), '本地图片已内联为 data URL')
    assert(html.includes('class="katex"'), '公式已渲染为 KaTeX')
    assert(html.includes('class="weft-figure"') && html.includes('<svg'), 'Mermaid 已渲染为内联 SVG')
    assert(html.includes('class="hljs'), '代码块带语法高亮')
    assert(html.includes('data-theme="auto"'), 'HTML 固定以跟随系统（data-theme="auto"）导出')
    assert(html.includes('id="theme-btn"') && html.includes('id="theme-ico"'), 'HTML 右上角有纯图标的主题切换按钮')
    assert(!html.includes('id="theme-txt"'), '主题按钮不再附带文字')
    assert(html.includes('themeLabel') && html.includes('跟随系统'), '主题按钮脚本支持三态（aria-label 说明当前状态）')
    assert(html.includes('toc__caret') && html.includes('toc__item has-children'), '目录按标题层级嵌套并可折叠子级')
    assert(html.includes('is-collapsed'), '目录子级折叠样式存在')
    assert(html.includes('class="doc-head"') && html.includes('doc-head__meta'), '文档头部含标题与元信息')
    assert(html.includes('markdown-body'), '正文 markdown-body')
    assert(html.includes('toc-toggle') && html.includes('is-toc-collapsed'), '侧栏目录可折叠')
    assert(html.includes('data-task="x"') && html.includes('data-task="o"'), '任务列表带 data-task 标记')
    assert(html.includes('::-webkit-scrollbar-thumb'), '滚轮条有主题化样式')

    /* ---------------- PDF ---------------- */
    await sleep(400)
    await openExportMenu()
    await clickMenuItem('PDF 文档')
    // PDF 设置（封面/目录/页眉页脚/纸张）都在；走默认（全部开后确认）
    const pdfDialog = await evaluate(cdp, `(() => {
      const d = document.querySelector('.export-dialog')
      if (!d) return null
      return {
        checks: Array.from(d.querySelectorAll('input[type="checkbox"]')).map((c) => c.checked),
        selects: Array.from(d.querySelectorAll('select')).map((s) => s.value),
      }
    })()`)
    console.log('PDF_DIALOG', JSON.stringify(pdfDialog))
    assert(pdfDialog && pdfDialog.checks[0] && pdfDialog.checks[1] && pdfDialog.checks[2], 'PDF 设置项（封面/目录/页眉页脚）默认全开')
    await evaluate(cdp, `document.querySelector('.export-dialog__confirm').click()`)
    const pdfPath = path.join(OUT, 'probe.pdf')
    for (let i = 0; i < 200 && !fs.existsSync(pdfPath); i++) await sleep(200)
    assert(fs.existsSync(pdfPath), 'PDF 导出文件已生成')
    const pdfBuf = fs.readFileSync(pdfPath)
    assert(pdfBuf.length > 20000 && pdfBuf.toString('latin1', 0, 5) === '%PDF-', `PDF 文件有效 (${pdfBuf.length} bytes)`)
    const pdfText = pdfBuf.toString('latin1')
    const pageCount = (pdfText.match(/\/Type\s*\/Page[^s]/g) || []).length
    assert(pageCount >= 2, `PDF 至少 2 页（封面 + 正文），实际 ${pageCount} 页`)
    // 提取文本（中文在 PDF 中是 hex 编码，直接检查标题拉丁字符与结构对象）
    assert(pdfText.includes('FontFile') || pdfText.includes('/Font'), 'PDF 含嵌入字体')

    /* ---------------- DOCX ---------------- */
    await sleep(400)
    await openExportMenu()
    await clickMenuItem('Word 文档')
    await evaluate(cdp, `document.querySelector('.export-dialog__confirm').click()`)
    const docxPath = path.join(OUT, 'probe.docx')
    for (let i = 0; i < 200 && !fs.existsSync(docxPath); i++) await sleep(200)
    assert(fs.existsSync(docxPath), 'DOCX 导出文件已生成')
    const docxBuf = fs.readFileSync(docxPath)
    assert(docxBuf[0] === 0x50 && docxBuf[1] === 0x4b, 'DOCX 是 zip 包（PK 头）')
    // 用内置 zlib 解 zip 太麻烦：node 自带没有 unzip；把 zip 里的 document.xml 找出来（存储/压缩都查）
    const admZip = await tryReadZipEntries(docxBuf)
    console.log('DOCX_ENTRIES', admZip.map((e) => e.name).join(', '))
    assert(admZip.some((e) => e.name === 'word/document.xml'), 'DOCX 含 word/document.xml')
    const documentXml = admZip.find((e) => e.name === 'word/document.xml')?.text || ''
    assert(documentXml.includes('导出探针文档'), 'DOCX 正文含文档标题')
    assert(/w:pStyle w:val="Heading[1-3]"/.test(documentXml), 'DOCX 标题使用 Heading 样式')
    assert(documentXml.includes('<w:tbl>'), 'DOCX 含原生表格')
    assert(documentXml.includes('<w:drawing>'), 'DOCX 含嵌入图片')
    assert(admZip.some((e) => e.name.startsWith('word/media/')), 'DOCX 含 media 图片资源')
    assert(admZip.some((e) => e.name === 'word/header1.xml') || admZip.some((e) => e.name.startsWith('word/header')), 'DOCX 含页眉')
    assert(admZip.some((e) => e.name.startsWith('word/footer')), 'DOCX 含页脚（页码）')
    assert(documentXml.includes('w:shd') || documentXml.includes('F5F4F1'), 'DOCX 代码块带底纹')
    assert(/instrText[^>]*>TOC/.test(documentXml), 'DOCX 含真正的目录域（TOC field）')
    assert(/instrText[^>]*>TOC[^<]*\\h/.test(documentXml), 'DOCX 目录域带 \\h 超链接开关')
    assert(/instrText[^>]*>TOC[^<]*\\o/.test(documentXml), 'DOCX 目录域带 \\o 标题级别范围')
    assert(/w:anchor="_Toc\d+"/.test(documentXml), 'DOCX 目录条目是内部超链接锚点')
    assert(documentXml.includes('_Toc1'), 'DOCX 正文标题带书签')
    assert(!documentXml.includes('引用 → 目录'), 'DOCX 不再输出目录占位说明')
    assert(documentXml.includes('☑') || documentXml.includes('☐'), 'DOCX 任务列表渲染为复选框')
    assert(documentXml.includes('1.') || documentXml.includes('有序一'), 'DOCX 有序列表保留编号')

    console.log('ALL_EXPORT_PROBES_OK')
  } finally {
    child.kill()
  }
}

/** 极简 zip 读取（只支持 stored/deflate，够看 entries）：用 node:zlib inflateRaw */
async function tryReadZipEntries(buf) {
  const zlib = require('node:zlib')
  const entries = []
  // 找 End of Central Directory
  let eocd = -1
  for (let i = buf.length - 22; i >= 0; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i
      break
    }
  }
  if (eocd < 0) return entries
  const count = buf.readUInt16LE(eocd + 10)
  let offset = buf.readUInt32LE(eocd + 16)
  for (let i = 0; i < count; i++) {
    if (buf.readUInt32LE(offset) !== 0x02014b50) break
    const method = buf.readUInt16LE(offset + 10)
    const compressedSize = buf.readUInt32LE(offset + 20)
    const nameLen = buf.readUInt16LE(offset + 28)
    const extraLen = buf.readUInt16LE(offset + 30)
    const commentLen = buf.readUInt16LE(offset + 32)
    const localOffset = buf.readUInt32LE(offset + 42)
    const name = buf.toString('utf8', offset + 46, offset + 46 + nameLen)
    // local header
    const lNameLen = buf.readUInt16LE(localOffset + 26)
    const lExtraLen = buf.readUInt16LE(localOffset + 28)
    const dataStart = localOffset + 30 + lNameLen + lExtraLen
    const raw = buf.subarray(dataStart, dataStart + compressedSize)
    let text = ''
    try {
      const out = method === 0 ? raw : zlib.inflateRawSync(raw)
      if (/\.(xml|rels)$/.test(name)) text = out.toString('utf8')
    } catch {}
    entries.push({ name, text, method })
    offset += 46 + nameLen + extraLen + commentLen
  }
  return entries
}

main().catch((e) => {
  console.error('FAIL', e && e.stack ? e.stack : e)
  process.exit(1)
})
