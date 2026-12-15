/**
 * 表格内 Ctrl+A 逐级选中探针。
 * 点击单元格 → 连续按 Ctrl+A，每次记录 PM 选区类型、DOM 选区、整格染色、复制结果。
 *
 * 用法：先启动 vite（npx vite --port 5173），再：
 *   node scripts/table-ctrl-a-probe.cjs [--prod] [--shot]
 * 环境变量：
 *   STEPS=3        按几次 Ctrl+A
 *   COPYKEY=1      第二次 Ctrl+A 后按真实 Ctrl+C 并读系统剪贴板
 *   CUTKEY=1       第二次 Ctrl+A 后按真实 Ctrl+X（检查剪贴板与表格是否保留）
 *   CUTSYN=1       合成 cut 事件检查统一剪切分支
 *   DEL=1          第二次 Ctrl+A 后按退格
 *   BOLD=1         第二次 Ctrl+A 后按 Ctrl+B
 *   CLICKOUT=1     第二次 Ctrl+A 后点表外段落
 */
const { spawn } = require('node:child_process')
const path = require('node:path')
const fs = require('node:fs')
const os = require('node:os')

const ROOT = path.resolve(__dirname, '..')
const SRC_MD = path.join(__dirname, 'fixtures', 'boundary.md')
const WORK = path.join(os.tmpdir(), 'weft-ctrla-fixture')
const MD = path.join(WORK, 'boundary.md')
const PROFILE = path.join(os.tmpdir(), 'weft-ctrla-probe')
const PROD = process.argv.includes('--prod')
const PORT = PROD ? 9351 : 9350
const SLEEP = (ms) => new Promise((r) => setTimeout(r, ms))

async function waitTargets(timeoutMs) {
  const t0 = Date.now()
  while (Date.now() - t0 < timeoutMs) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json()
      const page = list.find((t) => t.type === 'page' && !t.url.startsWith('devtools'))
      if (page) return page
    } catch {}
    await SLEEP(300)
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

async function ev(cdp, expression) {
  const r = await cdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || 'evaluate 失败')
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

const CELL_POINT = `(() => {
  const host = document.querySelector('.milkdown .ProseMirror')
  const rows = [...host.querySelectorAll('.milkdown-table-block tr')]
  const cell = rows[2] && rows[2].children[1]
  if (!cell) return null
  const walker = document.createTreeWalker(cell, NodeFilter.SHOW_TEXT)
  const n = walker.nextNode()
  if (!n) return null
  const range = document.createRange()
  const at = Math.max(0, Math.floor(n.textContent.length * 0.5))
  range.setStart(n, at)
  range.collapse(true)
  const r = range.getBoundingClientRect()
  return { x: r.left + 2, y: r.top + r.height / 2 }
})()`

const SAMPLE = `(() => {
  const host = document.querySelector('.milkdown .ProseMirror')
  const sel = document.getSelection()
  const v = window.__weftView
  const pm = v && v.state ? v.state.selection : null
  const active = document.activeElement
  return {
    domLen: sel ? sel.toString().length : 0,
    domText: sel ? sel.toString().replace(/\\s+/g, ' ').slice(0, 80) : '',
    domRanges: sel ? sel.rangeCount : 0,
    pm: pm ? { from: pm.from, to: pm.to, type: pm.constructor.name.replace('_', ''), empty: pm.empty } : null,
    selectedCells: host.querySelectorAll('.milkdown-table-block .selectedCell').length,
    selectedAfter: (() => {
      const c = host.querySelector('.milkdown-table-block .selectedCell')
      if (!c) return null
      const s = getComputedStyle(c, '::after')
      return { bg: s.backgroundColor, border: s.borderTopWidth + ' ' + s.borderTopColor }
    })(),
    cellBg: (() => {
      const c = host.querySelector('.milkdown-table-block tr:nth-child(3) td:nth-child(2)')
      return c ? getComputedStyle(c).backgroundColor : null
    })(),
    tintStyle: (document.getElementById('weft-cell-tint-style')?.textContent || '').length,
    active: active ? active.tagName + '.' + String(active.className).split(' ').slice(0, 2).join('.') : null,
    focused: document.hasFocus(),
  }
})()`

const COPY = `(() => {
  const host = document.querySelector('.milkdown .ProseMirror')
  const target = document.querySelector('.milkdown .ProseMirror')
  let text = ''
  let html = ''
  const e = new ClipboardEvent('copy', { bubbles: true, cancelable: true })
  const data = {
    setData: (t, v) => { if (t === 'text/plain') text = String(v); if (t === 'text/html') html = String(v) },
    getData: () => '',
  }
  Object.defineProperty(e, 'clipboardData', { value: data })
  target.dispatchEvent(e)
  // 也看看浏览器原生 copy 会带什么（不拦截时）
  return { prevented: e.defaultPrevented, text: text.slice(0, 200), html: html.slice(0, 260), host: !!host }
})()`

const KEY = (cdp, type) =>
  cdp.send('Input.dispatchKeyEvent', {
    type,
    key: 'a',
    code: 'KeyA',
    windowsVirtualKeyCode: 65,
    nativeVirtualKeyCode: 65,
    modifiers: 2,
  })

async function main() {
  fs.rmSync(PROFILE, { recursive: true, force: true })
  fs.mkdirSync(PROFILE, { recursive: true })
  fs.rmSync(WORK, { recursive: true, force: true })
  fs.mkdirSync(WORK, { recursive: true })
  fs.copyFileSync(SRC_MD, MD)
  const electron = require(path.join(ROOT, 'node_modules', 'electron'))
  const child = PROD
    ? spawn(
        path.join(ROOT, 'release', 'win-unpacked', 'm.exe'),
        ['--silent-start', `--remote-debugging-port=${PORT}`, `--user-data-dir=${PROFILE}`, MD],
        {
          cwd: ROOT,
          env: (() => {
            const env = { ...process.env }
            delete env.ELECTRON_RUN_AS_NODE
            return env
          })(),
          stdio: ['ignore', 'pipe', 'pipe'],
        }
      )
    : spawn(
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
  const logs = []
  child.stdout.on('data', (d) => logs.push(String(d)))
  child.stderr.on('data', (d) => logs.push(String(d)))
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

    let pt = null
    for (let i = 0; i < 80; i += 1) {
      await SLEEP(250)
      pt = await ev(cdp, CELL_POINT).catch(() => null)
      if (pt) break
    }
    if (!pt) throw new Error('夹具未加载')
    await SLEEP(900)
    pt = await ev(cdp, CELL_POINT)
    console.log('CELL', JSON.stringify(pt))
    await mouse(cdp, 'mouseMoved', pt.x, pt.y, 0)
    await SLEEP(30)
    await mouse(cdp, 'mousePressed', pt.x, pt.y, 1)
    await SLEEP(40)
    await mouse(cdp, 'mouseReleased', pt.x, pt.y, 0)
    await SLEEP(450)
    console.log('AFTER CLICK', JSON.stringify(await ev(cdp, SAMPLE)))

    const shot = async (name) => {
      if (!process.argv.includes('--shot')) return
      await SLEEP(100)
      const r = await cdp.send('Page.captureScreenshot', { format: 'png' })
      const out = path.join(os.tmpdir(), 'weft-ctrla-' + name + '.png')
      fs.writeFileSync(out, Buffer.from(r.data, 'base64'))
      console.log('SHOT', out)
    }

    const steps = Number(process.env.STEPS || 3)
    for (let i = 1; i <= steps; i += 1) {
      await KEY(cdp, 'keyDown')
      await KEY(cdp, 'keyUp')
      await SLEEP(350)
      console.log(`\n== CTRL+A #${i}`, JSON.stringify(await ev(cdp, SAMPLE)))
      console.log('   COPY', JSON.stringify(await ev(cdp, COPY)))
      await shot('step' + i)
      if (i === 2 && process.env.CUTSYN) {
        const res = await ev(cdp, `(() => {
          const target = document.querySelector('.milkdown .ProseMirror')
          let text = ''
          let html = ''
          const e = new ClipboardEvent('cut', { bubbles: true, cancelable: true })
          Object.defineProperty(e, 'clipboardData', { value: {
            setData: (t, v) => { if (t === 'text/plain') text = String(v); if (t === 'text/html') html = String(v) },
            getData: () => '',
          } })
          target.dispatchEvent(e)
          const host = document.querySelector('.milkdown .ProseMirror')
          return {
            prevented: e.defaultPrevented,
            text: text.slice(0, 160),
            html: html.slice(0, 160),
            cellCount: host.querySelectorAll('.milkdown-table-block th, .milkdown-table-block td').length,
            cells: [...host.querySelectorAll('.milkdown-table-block th, .milkdown-table-block td')].map(c => c.textContent),
          }
        })()`)
        console.log('   CUTSYN', JSON.stringify(res))
      }
      if (i === 2 && process.env.COPYKEY) {
        await cdp.send('Input.dispatchKeyEvent', {
          type: 'keyDown',
          key: 'c',
          code: 'KeyC',
          windowsVirtualKeyCode: 67,
          nativeVirtualKeyCode: 67,
          modifiers: 2,
        })
        await cdp.send('Input.dispatchKeyEvent', {
          type: 'keyUp',
          key: 'c',
          code: 'KeyC',
          windowsVirtualKeyCode: 67,
          nativeVirtualKeyCode: 67,
          modifiers: 2,
        })
        await SLEEP(500)
        const clip = await ev(cdp, '(async () => { try { return await window.weft.clipboard.readText() } catch (e) { return "ERR:" + e.message } })()')
        console.log('   REAL CLIPBOARD', JSON.stringify(clip))
      }
      if (i === 2 && process.env.CUTKEY) {
        await cdp.send('Input.dispatchKeyEvent', {
          type: 'keyDown',
          key: 'x',
          code: 'KeyX',
          windowsVirtualKeyCode: 88,
          nativeVirtualKeyCode: 88,
          modifiers: 2,
        })
        await cdp.send('Input.dispatchKeyEvent', {
          type: 'keyUp',
          key: 'x',
          code: 'KeyX',
          windowsVirtualKeyCode: 88,
          nativeVirtualKeyCode: 88,
          modifiers: 2,
        })
        await SLEEP(500)
        const clip = await ev(cdp, '(async () => { try { return await window.weft.clipboard.readText() } catch (e) { return "ERR:" + e.message } })()')
        console.log('   CUT CLIPBOARD', JSON.stringify(clip))
        console.log('   AFTER CUT', JSON.stringify(await ev(cdp, SAMPLE)))
        const info = await ev(cdp, `(() => {
          const host = document.querySelector('.milkdown .ProseMirror')
          return {
            tables: host.querySelectorAll('.milkdown-table-block').length,
            cellCount: host.querySelectorAll('.milkdown-table-block th, .milkdown-table-block td').length,
            cells: [...host.querySelectorAll('.milkdown-table-block th, .milkdown-table-block td')].map(c => c.textContent),
          }
        })()`)
        console.log('   CUT INFO', JSON.stringify(info))
      }
      if (i === 2 && process.env.DEL) {
        await cdp.send('Input.dispatchKeyEvent', {
          type: 'keyDown',
          key: 'Backspace',
          code: 'Backspace',
          windowsVirtualKeyCode: 8,
          nativeVirtualKeyCode: 8,
        })
        await cdp.send('Input.dispatchKeyEvent', {
          type: 'keyUp',
          key: 'Backspace',
          code: 'Backspace',
          windowsVirtualKeyCode: 8,
          nativeVirtualKeyCode: 8,
        })
        await SLEEP(400)
        const info = await ev(cdp, `(() => {
          const host = document.querySelector('.milkdown .ProseMirror')
          return {
            tables: host.querySelectorAll('.milkdown-table-block').length,
            rows: host.querySelectorAll('.milkdown-table-block tr').length,
            cells: [...host.querySelectorAll('.milkdown-table-block th, .milkdown-table-block td')].map(c => c.textContent),
            cellCount: host.querySelectorAll('.milkdown-table-block th, .milkdown-table-block td').length,
            pm: (() => { const s = window.__weftView?.state.selection; return s ? s.constructor.name + ' ' + s.from + '-' + s.to : null })(),
          }
        })()`)
        console.log('   AFTER DEL', JSON.stringify(info))
        console.log('   SAMPLE', JSON.stringify(await ev(cdp, SAMPLE)))
        await shot('del')
      }
      if (i === 2 && process.env.BOLD) {
        await cdp.send('Input.dispatchKeyEvent', {
          type: 'keyDown',
          key: 'b',
          code: 'KeyB',
          windowsVirtualKeyCode: 66,
          nativeVirtualKeyCode: 66,
          modifiers: 2,
        })
        await cdp.send('Input.dispatchKeyEvent', {
          type: 'keyUp',
          key: 'b',
          code: 'KeyB',
          windowsVirtualKeyCode: 66,
          nativeVirtualKeyCode: 66,
          modifiers: 2,
        })
        await SLEEP(400)
        const info = await ev(cdp, `(() => {
          const host = document.querySelector('.milkdown .ProseMirror')
          const strongs = [...host.querySelectorAll('.milkdown-table-block strong')].map(e => e.textContent)
          return { strongs, pm: (() => { const s = window.__weftView?.state.selection; return s ? s.constructor.name : null })() }
        })()`)
        console.log('   AFTER BOLD', JSON.stringify(info))
        await shot('bold')
      }
      if (i === 2 && process.env.CLICKOUT) {
        const pt2 = await ev(cdp, `(() => {
          const host = document.querySelector('.milkdown .ProseMirror')
          const p = [...host.children].find((el) => el.tagName === 'P' && el.textContent.includes('表格后段落'))
          const r = p.getBoundingClientRect()
          return { x: r.left + 30, y: r.top + r.height / 2 }
        })()`)
        await mouse(cdp, 'mouseMoved', pt2.x, pt2.y, 0)
        await SLEEP(30)
        await mouse(cdp, 'mousePressed', pt2.x, pt2.y, 1)
        await SLEEP(40)
        await mouse(cdp, 'mouseReleased', pt2.x, pt2.y, 0)
        await SLEEP(450)
        console.log('   AFTER CLICKOUT', JSON.stringify(await ev(cdp, SAMPLE)))
        await shot('clickout')
      }
    }
  } catch (err) {
    console.error('探针异常:', err.message)
    console.error(logs.join('').slice(-2000))
    process.exitCode = 2
  } finally {
    try {
      cdp?.close()
    } catch {}
    child.kill()
    await SLEEP(250)
    try {
      child.kill('SIGKILL')
    } catch {}
  }
}
main()
