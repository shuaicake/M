/**
 * 一次性截图工具：连上已开调试端口的 M，点一下「打开文件夹」，前后各截一张。
 * 用法：node scripts/shot.cjs 9335 <输出前缀>
 */
const fs = require('node:fs')

const port = process.argv[2] || '9335'
const prefix = process.argv[3] || '/tmp/shot'

async function targets() {
  const res = await fetch(`http://127.0.0.1:${port}/json/list`)
  return (await res.json()).filter((t) => t.type === 'page')
}

function connect(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url)
    let id = 0
    const waiting = new Map()
    ws.addEventListener('open', () => resolve(api))
    ws.addEventListener('error', reject)
    ws.addEventListener('message', (event) => {
      const msg = JSON.parse(event.data)
      const done = waiting.get(msg.id)
      if (!done) return
      waiting.delete(msg.id)
      msg.error ? done.reject(new Error(JSON.stringify(msg.error))) : done.resolve(msg.result)
    })
    const api = {
      send(method, params = {}) {
        const mid = ++id
        ws.send(JSON.stringify({ id: mid, method, params }))
        return new Promise((resolve2, reject2) => waiting.set(mid, { resolve: resolve2, reject: reject2 }))
      },
      close: () => ws.close(),
    }
  })
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function main() {
  const list = await targets()
  if (!list.length) throw new Error('没有找到页面目标')
  const page = list[0]
  console.log('页面:', page.title, page.url.slice(0, 80))
  const cdp = await connect(page.webSocketDebuggerUrl)
  await cdp.send('Page.enable')
  await cdp.send('Runtime.enable')

  const shot = async (name) => {
    const { data } = await cdp.send('Page.captureScreenshot', { format: 'png' })
    fs.writeFileSync(`${prefix}-${name}.png`, Buffer.from(data, 'base64'))
    console.log('已截图:', `${prefix}-${name}.png`)
  }

  await shot('before')

  // 点侧栏里的「打开文件夹」按钮
  const clicked = await cdp.send('Runtime.evaluate', {
    expression: `(() => {
      const btns = [...document.querySelectorAll('button, [role="button"]')]
      const hit = btns.find((b) => /打开文件夹/.test(b.textContent || '') || /打开文件夹/.test(b.title || ''))
      if (!hit) return 'not-found: ' + btns.map(b => (b.textContent||'').trim()).filter(Boolean).slice(0, 20).join(' | ')
      hit.click()
      return 'clicked: ' + (hit.textContent || '').trim().slice(0, 40)
    })()`,
    returnByValue: true,
  })
  console.log('点击结果:', clicked.result && clicked.result.value)

  await sleep(700)
  await shot('after')

  // 顺便把控制台里最近的报错捞出来
  const errs = await cdp.send('Runtime.evaluate', {
    expression: 'window.__weftErrors ? JSON.stringify(window.__weftErrors.slice(-5)) : "none"',
    returnByValue: true,
  })
  console.log('页面错误:', errs.result && errs.result.value)
  cdp.close()
}

main().catch((error) => {
  console.error('失败:', error.message)
  process.exit(1)
})
