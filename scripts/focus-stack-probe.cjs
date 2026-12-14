/**
 * 谁在拖选过程中把焦点抢回 CodeMirror？（只观测）
 * 记录 focusin 的调用栈，打印前 5 条。
 */
const { spawn } = require('node:child_process')
const path = require('node:path')
const fs = require('node:fs')
const os = require('node:os')

const ROOT = path.resolve(__dirname, '..')
const MD = path.join(__dirname, 'fixtures', 'cm-out.md')
const PROFILE = path.join(os.tmpdir(), 'weft-focus-probe')
const PORT = 9341

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function waitTargets(timeoutMs) {
  const t0 = Date.now()
  while (Date.now() - t0 < timeoutMs) {
    try {
      const res = await fetch(`http://127.0.0.1:${PORT}/json/list`)
      const list = await res.json()
      const page = list.find((t) => t.type === 'page' && !t.url.startsWith('devtools'))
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
    let onEvent = null
    ws.onopen = () =>
      resolve({
        send(method, params) {
          const mid = ++id
          ws.send(JSON.stringify({ id: mid, method, params }))
          return new Promise((res, rej) => {
            pending.set(mid, { res, rej })
            setTimeout(() => {
              if (pending.has(mid)) {
                pending.delete(mid)
                rej(new Error(`${method} 超时`))
              }
            }, 15000)
          })
        },
        close: () => ws.close(),
        onEvent: (fn) => {
          onEvent = fn
        },
      })
    ws.onerror = () => reject(new Error('ws error'))
    ws.onmessage = (ev) => {
      const msg = JSON.parse(ev.data)
      if (msg.id && pending.has(msg.id)) {
        const { res, rej } = pending.get(msg.id)
        pending.delete(msg.id)
        if (msg.error) rej(new Error(msg.error.message))
        else res(msg.result)
        return
      }
      if (msg.method && onEvent) onEvent(msg)
    }
  })
}

async function evaluate(cdp, expression) {
  const r = await cdp.send('Runtime.evaluate', {
    expression,
    returnByValue: true,
    awaitPromise: true,
  })
  if (r.exceptionDetails) {
    throw new Error(r.exceptionDetails.exception?.description || 'evaluate 失败')
  }
  return r.result.value
}

const mouse = (cdp, type, x, y, buttons) =>
  cdp.send('Input.dispatchMouseEvent', {
    type,
    x,
    y,
    button: type === 'mouseMoved' ? (buttons ? 'left' : 'none') : 'left',
    buttons,
    clickCount: type === 'mouseMoved' ? 0 : 1,
  })

const HELP = `(() => {
  const host = document.querySelector('.milkdown .ProseMirror')
  const blocks = () => [...host.querySelectorAll(':scope > .milkdown-code-block')]
  const paras = () => [...host.querySelectorAll(':scope > p')]
  window.__w = {
    linePoint(text) {
      for (const b of blocks()) {
        const line = [...b.querySelectorAll('.cm-line')].find((l) => l.textContent.includes(text))
        if (!line) continue
        const r = line.getBoundingClientRect()
        return { x: r.left + 24, y: r.top + r.height / 2 }
      }
      return null
    },
    paraPoint(text, ratio = 0.5) {
      const p = paras().find((el) => el.textContent.includes(text))
      if (!p) return null
      const r = p.getBoundingClientRect()
      return { x: r.left + r.width * ratio, y: r.top + r.height / 2 }
    },
    scroll(text) {
      const el = [...host.children].find((e) => (e.textContent || '').includes(text))
      if (!el) return false
      el.scrollIntoView({ block: 'center' })
      return true
    },
  }
  window.__focusLog = []
  document.addEventListener('focusin', (e) => {
    const t = e.target
    const stack = (new Error().stack || '').split('\\n').slice(2, 7).join(' | ')
    window.__focusLog.push({
      cls: t && t.className ? t.className.toString().slice(0, 30) : '',
      stack,
    })
    if (window.__focusLog.length > 12) window.__focusLog.shift()
  }, true)
  return { blocks: blocks().length, cm: host.querySelectorAll('.cm-editor').length }
})()`

async function main() {
  fs.mkdirSync(PROFILE, { recursive: true })
  const electron = require(path.join(ROOT, 'node_modules', 'electron'))
  const child = spawn(
    electron,
    ['.', '--silent-start', `--remote-debugging-port=${PORT}`, `--user-data-dir=${PROFILE}`, MD],
    {
      cwd: ROOT,
      env: (() => {
        const env = { ...process.env, WEFT_DEV: '1' }
        delete env.ELECTRON_RUN_AS_NODE
        return env
      })(),
      stdio: ['ignore', 'pipe', 'pipe'],
    }
  )
  let cdp
  try {
    const page = await waitTargets(45000)
    cdp = await connect(page.webSocketDebuggerUrl)
    await cdp.send('Runtime.enable')
    await cdp.send('Page.enable')
    cdp.onEvent((msg) => {
      if (msg.method === 'Page.screencastFrame') {
        void cdp.send('Page.screencastFrameAck', { sessionId: msg.params.sessionId }).catch(() => {})
      }
    })
    await cdp.send('Page.startScreencast', { format: 'jpeg', quality: 20, everyNthFrame: 1 })
    await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: true })

    let info = null
    for (let i = 0; i < 80; i += 1) {
      await sleep(500)
      try {
        info = await evaluate(cdp, HELP)
      } catch {
        info = null
      }
      if (info && info.blocks >= 4) break
    }
    if (!info) throw new Error('夹具未加载')

    // 点一下代码块挂上 CM
    const click = async (p) => {
      await mouse(cdp, 'mouseMoved', p.x, p.y, 0)
      await mouse(cdp, 'mousePressed', p.x, p.y, 1)
      await sleep(40)
      await mouse(cdp, 'mouseReleased', p.x, p.y, 0)
      await sleep(350)
    }
    for (let i = 0; i < 8; i += 1) {
      const cur = await evaluate(cdp, HELP)
      if (cur.cm >= cur.blocks) break
      const need = await evaluate(
        cdp,
        `(() => {
          const host = document.querySelector('.milkdown .ProseMirror')
          const b = [...host.querySelectorAll(':scope > .milkdown-code-block')].find((el) => !el.querySelector('.cm-editor'))
          if (!b) return null
          const pick = b.querySelector('.weft-code-preview code') || b.querySelector('.preview-panel') || b
          const pr = pick.getBoundingClientRect()
          return { x: pr.left + Math.min(40, pr.width * 0.2), y: pr.top + Math.min(10, pr.height * 0.4) }
        })()`
      )
      if (!need) break
      await click(need)
    }

    await evaluate(cdp, `window.__w.scroll('块前段落')`)
    await sleep(300)
    await evaluate(cdp, `(() => { window.__focusLog = []; return 1 })()`)

    const a = await evaluate(cdp, `window.__w.linePoint('markdown: string')`)
    const b = await evaluate(cdp, `window.__w.paraPoint('块前段落', 0.5)`)
    console.log('from', JSON.stringify(a), '→', JSON.stringify(b))

    await mouse(cdp, 'mouseMoved', a.x, a.y, 0)
    await mouse(cdp, 'mousePressed', a.x, a.y, 1)
    for (let i = 1; i <= 10; i += 1) {
      const x = a.x + ((b.x - a.x) * i) / 10
      const y = a.y + ((b.y - a.y) * i) / 10
      await mouse(cdp, 'mouseMoved', x, y, 1)
      await sleep(40)
      const s = await evaluate(
        cdp,
        `(() => {
          const sel = document.getSelection()
          const a = document.activeElement
          return { y: Math.round(${y}), active: a ? a.className.toString().slice(0, 22) : '', len: sel ? sel.toString().length : -1, n: sel ? sel.rangeCount : -1 }
        })()`
      )
      console.log(`  ${String(i * 10).padStart(3)}% y=${s.y} active=${s.active} len=${s.len} n=${s.n}`)
    }
    await mouse(cdp, 'mouseReleased', b.x, b.y, 0)
    await sleep(300)
    const log = await evaluate(cdp, `window.__focusLog`)
    console.log('\nfocusin 调用栈:')
    log.forEach((l, i) => console.log(` ${i} ${l.cls}\n    ${l.stack}`))
  } catch (err) {
    console.error('探针异常:', err.message)
    process.exitCode = 2
  } finally {
    try {
      cdp?.close()
    } catch {
      /* ignore */
    }
    child.kill()
    await sleep(300)
    try {
      child.kill('SIGKILL')
    } catch {
      /* ignore */
    }
  }
}

main()
