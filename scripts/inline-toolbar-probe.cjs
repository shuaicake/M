/**
 * 行内代码选区浮动工具栏探针。
 * 场景：拖选跨行内代码 / 只选行内代码 / 双击行内代码 / 拖选普通文字（对照）。
 *
 * 用法：先启动 vite（npx vite --port 5173），再：
 *   node scripts/inline-toolbar-probe.cjs [--prod] [场景名]
 */
const { spawn } = require('node:child_process')
const path = require('node:path')
const fs = require('node:fs')
const os = require('node:os')

const ROOT = path.resolve(__dirname, '..')
const SRC_MD = path.join(__dirname, 'fixtures', 'inline-toolbar.md')
const WORK = path.join(os.tmpdir(), 'weft-inline-tb-fixture')
const MD = path.join(WORK, 'inline-toolbar.md')
const PROFILE = path.join(os.tmpdir(), 'weft-inline-tb-probe')
const PROD = process.argv.includes('--prod')
const PORT = PROD ? 9353 : 9352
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

const mouse = (cdp, type, x, y, buttons, clickCount = 1) =>
  cdp.send('Input.dispatchMouseEvent', {
    type,
    x,
    y,
    button: type === 'mouseMoved' ? (buttons ? 'left' : 'none') : 'left',
    buttons,
    clickCount: type === 'mouseMoved' ? 0 : clickCount,
  })

/** 取段落里某个文字节点（可限定在 code 内）的坐标 */
const POINT = (needle, where, ratio) => `(() => {
  const host = document.querySelector('.milkdown .ProseMirror')
  const cell = ${JSON.stringify(where)} === 'cell' ? [...host.querySelectorAll('th, td')].find((el) => el.textContent.includes('${needle}')) : null
  const p = cell || [...host.querySelectorAll('p, li')].find((el) => el.textContent.includes('${needle}'))
  if (!p) return null
  const scope = ${JSON.stringify(where)} === 'code' ? p.querySelector('code') : p
  if (!scope) return null
  const walker = document.createTreeWalker(scope, NodeFilter.SHOW_TEXT)
  const nodes = []
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    if (n.textContent && n.textContent.trim()) nodes.push(n)
  }
  const n = nodes.find((x) => x.textContent.includes('${needle}'.slice(0, 2))) || nodes[0]
  if (!n) return null
  const at = Math.max(0, Math.min(n.textContent.length - 1, Math.floor(n.textContent.length * ${ratio})))
  const range = document.createRange()
  range.setStart(n, at)
  range.collapse(true)
  const r = range.getBoundingClientRect()
  return { x: r.left + (${ratio >= 0.99 ? 1 : 0.5}), y: r.top + r.height / 2, char: n.textContent.slice(Math.max(0, at - 2), at + 2) }
})()`

const SAMPLE = `(() => {
  const host = document.querySelector('.milkdown .ProseMirror')
  const sel = document.getSelection()
  const v = window.__weftView
  const pm = v && v.state ? v.state.selection : null
  const tb = document.querySelector('.milkdown-toolbar')
  const active = document.activeElement
  const codes = [...host.querySelectorAll('p code')].map((c) => {
    const s = getComputedStyle(c)
    return { text: c.textContent.slice(0, 24), bg: s.backgroundColor }
  })
  return {
    dom: sel ? sel.toString().replace(/\\s+/g, ' ').slice(0, 60) : '',
    domLen: sel ? sel.toString().length : 0,
    domAnchor: sel && sel.anchorNode ? (sel.anchorNode.parentElement?.tagName + (sel.anchorNode.parentElement?.closest('code') ? '>code' : '')) : null,
    pm: pm ? { type: pm.constructor.name.replace('_', ''), from: pm.from, to: pm.to, empty: pm.empty, text: pm.empty ? '' : v.state.doc.textBetween(pm.from, pm.to).slice(0, 40) } : null,
    editable: v ? v.editable : null,
    hasFocus: v ? v.hasFocus() : null,
    active: active ? active.tagName + '.' + String(active.className).split(' ').slice(0, 2).join('.') : null,
    tb: tb ? { show: tb.dataset.show, display: getComputedStyle(tb).display, rect: (() => { const r = tb.getBoundingClientRect(); return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) } })(), active: [...tb.querySelectorAll('.toolbar-item.active')].map((e) => e.dataset.itemType || e.getAttribute('data-item-type') || e.title || e.className) } : null,
    codes,
    focused: document.hasFocus(),
  }
})()`

async function main() {
  const scenario = process.argv[2] && !process.argv[2].startsWith('-') ? process.argv[2] : 'all'
  fs.rmSync(PROFILE, { recursive: true, force: true })
  fs.mkdirSync(PROFILE, { recursive: true })
  fs.rmSync(WORK, { recursive: true, force: true })
  fs.mkdirSync(WORK, { recursive: true })
  fs.copyFileSync(SRC_MD, MD)
  const electron = require(path.join(ROOT, 'node_modules', 'electron'))
  const child = PROD
    ? spawn(path.join(ROOT, 'release', 'win-unpacked', 'm.exe'), ['--silent-start', `--remote-debugging-port=${PORT}`, `--user-data-dir=${PROFILE}`, MD], {
        cwd: ROOT,
        env: (() => {
          const env = { ...process.env }
          delete env.ELECTRON_RUN_AS_NODE
          return env
        })(),
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    : spawn(electron, ['.', '--silent-start', `--remote-debugging-port=${PORT}`, `--user-data-dir=${PROFILE}`, MD], {
        cwd: ROOT,
        env: (() => {
          const env = { ...process.env, WEFT_DEV: '1' }
          delete env.ELECTRON_RUN_AS_NODE
          return env
        })(),
        stdio: ['ignore', 'pipe', 'pipe'],
      })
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
      pt = await ev(cdp, POINT('sms-boot', 'code', 0.1)).catch(() => null)
      if (pt) break
    }
    if (!pt) throw new Error('夹具未加载')
    await SLEEP(900)

    const shot = async (name) => {
      if (!process.argv.includes('--shot')) return
      await SLEEP(100)
      const r = await cdp.send('Page.captureScreenshot', { format: 'png' })
      const out = path.join(os.tmpdir(), 'weft-inline-tb-' + name + '.png')
      fs.writeFileSync(out, Buffer.from(r.data, 'base64'))
      console.log('SHOT', out)
    }

    const drag = async (a, b) => {
      await mouse(cdp, 'mouseMoved', a.x, a.y, 0)
      await SLEEP(30)
      await mouse(cdp, 'mousePressed', a.x, a.y, 1)
      await SLEEP(40)
      const steps = 8
      for (let i = 1; i <= steps; i += 1) {
        const x = a.x + ((b.x - a.x) * i) / steps
        const y = a.y + ((b.y - a.y) * i) / steps
        await mouse(cdp, 'mouseMoved', x, y, 1)
        await SLEEP(18)
      }
      await SLEEP(80)
      console.log('   DRAGGING', JSON.stringify(await ev(cdp, SAMPLE)))
      await mouse(cdp, 'mouseReleased', b.x, b.y, 0)
      await SLEEP(450)
    }

    const reset = async () => {
      const r = await ev(cdp, `(() => {
        const host = document.querySelector('.milkdown .ProseMirror')
        const h = host.querySelector('h1')
        const r = h.getBoundingClientRect()
        return { x: r.left + 12, y: r.top + r.height / 2 }
      })()`)
      await mouse(cdp, 'mouseMoved', r.x, r.y, 0)
      await SLEEP(20)
      await mouse(cdp, 'mousePressed', r.x, r.y, 1)
      await mouse(cdp, 'mouseReleased', r.x, r.y, 0)
      await SLEEP(250)
    }

    const want = (name) => scenario === 'all' || scenario === name

    // 1) 从「在」前一路拖过整段行内代码
    if (want('cross')) {
      await reset()
      const a = await ev(cdp, POINT('工作目录', 'para', 0.99))
      const b = await ev(cdp, POINT('logs', 'code', 0.5))
      console.log('== cross', JSON.stringify({ a, b }))
      await drag(a, b)
      console.log('   AFTER', JSON.stringify(await ev(cdp, SAMPLE)))
      await shot('cross')
    }

    // 2) 只在行内代码内部拖选
    if (want('inside')) {
      await reset()
      const a = await ev(cdp, POINT('sms-boot', 'code', 0.05))
      const b = await ev(cdp, POINT('sms-boot', 'code', 0.8))
      console.log('== inside', JSON.stringify({ a, b }))
      await drag(a, b)
      console.log('   AFTER', JSON.stringify(await ev(cdp, SAMPLE)))
      await shot('inside')
    }

    // 3) 双击行内代码
    if (want('dblclick')) {
      await reset()
      const a = await ev(cdp, POINT('sms-boot', 'code', 0.4))
      console.log('== dblclick', JSON.stringify(a))
      await mouse(cdp, 'mouseMoved', a.x, a.y, 0)
      await mouse(cdp, 'mousePressed', a.x, a.y, 1, 1)
      await mouse(cdp, 'mouseReleased', a.x, a.y, 0, 1)
      await SLEEP(60)
      await mouse(cdp, 'mousePressed', a.x, a.y, 1, 2)
      await mouse(cdp, 'mouseReleased', a.x, a.y, 0, 2)
      await SLEEP(500)
      console.log('   AFTER', JSON.stringify(await ev(cdp, SAMPLE)))
      await shot('dblclick')
    }

    // 6) 跨两个列表项拖选
    if (want('multi')) {
      await reset()
      const a = await ev(cdp, POINT('列表项：在', 'para', 0.05))
      const b = await ev(cdp, POINT('列表项二', 'para', 0.7))
      console.log('== multi', JSON.stringify({ a, b }))
      await drag(a, b)
      console.log('   AFTER', JSON.stringify(await ev(cdp, SAMPLE)))
      await shot('multi')
    }

    // 8) 表格单元格内拖选文字
    if (want('cell')) {
      await reset()
      const a = await ev(cdp, POINT('单元格内', 'cell', 0.05))
      const b = await ev(cdp, POINT('单元格内', 'cell', 0.55))
      console.log('== cell', JSON.stringify({ a, b }))
      await drag(a, b)
      console.log('   AFTER', JSON.stringify(await ev(cdp, SAMPLE)))
      await shot('cell')
    }

    // 9) 拖选行内代码后点工具栏「行内代码」按钮，确认选区没丢、Mark 能切换
    if (want('toggle')) {
      await reset()
      const a = await ev(cdp, POINT('sms-boot', 'code', 0.05))
      const b = await ev(cdp, POINT('sms-boot', 'code', 0.8))
      await drag(a, b)
      console.log('   BEFORE TOGGLE', JSON.stringify(await ev(cdp, SAMPLE)))
      const btn = await ev(cdp, `(() => {
        const items = [...document.querySelectorAll('.milkdown-toolbar .toolbar-item')]
        const hit = items.find((e) => /行内代码/.test(e.getAttribute('title') || e.getAttribute('aria-label') || ''))
        if (!hit) return null
        const r = hit.getBoundingClientRect()
        return { x: r.left + r.width / 2, y: r.top + r.height / 2, title: hit.getAttribute('title') }
      })()`)
      console.log('   BTN', JSON.stringify(btn))
      if (btn) {
        await mouse(cdp, 'mouseMoved', btn.x, btn.y, 0)
        await SLEEP(20)
        await mouse(cdp, 'mousePressed', btn.x, btn.y, 1)
        await mouse(cdp, 'mouseReleased', btn.x, btn.y, 0)
        await SLEEP(350)
        console.log('   AFTER TOGGLE', JSON.stringify(await ev(cdp, SAMPLE)))
        console.log('   HTML', await ev(cdp, `(() => {
          const host = document.querySelector('.milkdown .ProseMirror')
          return host.querySelector('p').innerHTML.slice(0, 240)
        })()`))
      }
    }

    // 7) 普通文字拖选（对照）
    if (want('plain')) {
      await reset()
      const a = await ev(cdp, POINT('普通文字选区', 'para', 0.05))
      const b = await ev(cdp, POINT('普通文字选区', 'para', 0.6))
      console.log('== plain', JSON.stringify({ a, b }))
      await drag(a, b)
      console.log('   AFTER', JSON.stringify(await ev(cdp, SAMPLE)))
      await shot('plain')
    }

    // 5) 列表项内拖选跨行内代码
    if (want('list')) {
      await reset()
      const a = await ev(cdp, POINT('列表项：在', 'para', 0.05))
      const b = await ev(cdp, POINT('列表项：在', 'code', 0.6))
      console.log('== list', JSON.stringify({ a, b }))
      await drag(a, b)
      console.log('   AFTER', JSON.stringify(await ev(cdp, SAMPLE)))
      await shot('list')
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
