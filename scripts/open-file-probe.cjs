/**
 * 「双击 / 打开方式 打开 .sql」的端到端验证。
 * 直接用打包产物 + 文件路径参数启动，看渲染层有没有真的把文档开出来。
 */
const { spawn } = require('node:child_process')
const path = require('node:path')
const fs = require('node:fs')
const os = require('node:os')

const ROOT = 'C:/Users/Administrator/Desktop/code/M'
const EXE = path.join(ROOT, 'release', 'win-unpacked', 'm.exe')
const TARGET = process.argv[2]
const PROFILE = path.join(os.tmpdir(), 'weft-open-probe')
const PORT = 9341
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function waitTargets(t) {
  const t0 = Date.now()
  while (Date.now() - t0 < t) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json()
      const page = list.find((x) => x.type === 'page' && !x.url.startsWith('devtools'))
      if (page) return page
    } catch {
      /* 端口还没起来 */
    }
    await sleep(300)
  }
  throw new Error('devtools 端口未就绪')
}

function connect(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url)
    const pending = new Map()
    let id = 0
    ws.onopen = () =>
      resolve({
        send(method, params) {
          const mid = ++id
          ws.send(JSON.stringify({ id: mid, method, params }))
          return new Promise((res, rej) => {
            pending.set(mid, { res, rej })
            setTimeout(() => pending.has(mid) && (pending.delete(mid), rej(new Error('timeout'))), 15000)
          })
        },
        close: () => ws.close(),
      })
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

async function ev(cdp, expr) {
  const r = await cdp.send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true })
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || 'eval err')
  return r.result.value
}

async function main() {
  fs.mkdirSync(PROFILE, { recursive: true })
  const child = spawn(EXE, ['--silent-start', `--remote-debugging-port=${PORT}`, `--user-data-dir=${PROFILE}`, TARGET], {
    cwd: ROOT,
    env: (() => {
      const e = { ...process.env }
      delete e.ELECTRON_RUN_AS_NODE
      return e
    })(),
    stdio: 'ignore',
  })
  let cdp
  try {
    const page = await waitTargets(60000)
    cdp = await connect(page.webSocketDebuggerUrl)
    await cdp.send('Runtime.enable')
    for (let i = 0; i < 60; i += 1) {
      await sleep(500)
      const tabs = await ev(
        cdp,
        `[...document.querySelectorAll('.pane-tab, [data-tab-path], .tab')].map((t) => t.textContent.trim()).filter(Boolean)`
      ).catch(() => [])
      if (tabs && tabs.some((t) => String(t).includes('.sql'))) {
        console.log('标签:', JSON.stringify(tabs))
        break
      }
    }
    const state = await ev(
      cdp,
      `(() => {
        const tabs = [...document.querySelectorAll('.pane-tab, [data-tab-path], .tab')].map((t) => t.textContent.trim())
        const title = document.title
        const firstLine = (document.querySelector('.source-editor .cm-line, .cm-line') || {}).textContent || ''
        return { tabs, title, firstLine: firstLine.slice(0, 60) }
      })()`
    )
    console.log('结果:', JSON.stringify(state, null, 2))
  } catch (e) {
    console.error('验证失败:', e.message)
    process.exitCode = 2
  } finally {
    try { cdp?.close() } catch {}
    child.kill()
    await sleep(300)
    try { child.kill('SIGKILL') } catch {}
  }
}

main()
