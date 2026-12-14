/**
 * 点空白处：光标该落在哪里（只观测）。
 *
 * 分别点：段落右侧空白、最后一段下方空白（编辑器内 / 编辑器外）、页面左右留白。
 * 记录点击前后的 PM 选区、活动元素、块数量变化。
 */
const { spawn } = require('node:child_process')
const path = require('node:path')
const fs = require('node:fs')
const os = require('node:os')

const ROOT = path.resolve(__dirname, '..')
const MD = path.join(__dirname, 'fixtures', 'user-table.md')
const PROFILE = path.join(os.tmpdir(), 'weft-blank-probe')
const PORT = 9338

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

const GEO = `(() => {
  const host = document.querySelector('.milkdown .ProseMirror')
  const page = document.querySelector('.editor-page') || host.parentElement
  const scroller = [...document.querySelectorAll('*')].find((el) => {
    const s = getComputedStyle(el)
    return (s.overflowY === 'auto' || s.overflowY === 'scroll') && el.contains(host) && el.clientHeight > 200
  }) || null
  const r = (el) => {
    if (!el) return null
    const b = el.getBoundingClientRect()
    return { l: Math.round(b.left), t: Math.round(b.top), r: Math.round(b.right), b: Math.round(b.bottom), w: Math.round(b.width), h: Math.round(b.height) }
  }
  return {
    host: r(host),
    page: r(page),
    scroller: r(scroller),
    scrollerCls: scroller ? scroller.className.toString().slice(0, 50) : '',
    padBottom: host ? getComputedStyle(host).paddingBottom : '',
    last: r(host.lastElementChild),
    first: r(host.firstElementChild),
    kids: host.children.length,
    vh: innerHeight,
    vw: innerWidth,
  }
})()`

const STATE = `(() => {
  const host = document.querySelector('.milkdown .ProseMirror')
  const sel = document.getSelection()
  const el = (n) => {
    if (!n) return ''
    const e = n.nodeType === 1 ? n : n.parentElement
    return e ? e.tagName.toLowerCase() + (e.className ? '.' + e.className.toString().split(' ')[0] : '') : ''
  }
  const a = document.activeElement
  return {
    kids: host.children.length,
    len: sel ? sel.toString().length : -1,
    collapsed: sel ? sel.isCollapsed : null,
    anchor: sel ? el(sel.anchorNode) : '',
    anchorText: sel && sel.anchorNode ? (sel.anchorNode.textContent || '').slice(0, 12) : '',
    active: a ? a.tagName.toLowerCase() + '.' + (a.className || '').toString().split(' ')[0] : '',
    pmFocused: !!a && a.classList.contains('ProseMirror'),
  }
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

    let geo = null
    for (let i = 0; i < 80; i += 1) {
      await sleep(500)
      try {
        geo = await evaluate(cdp, GEO)
      } catch {
        geo = null
      }
      if (geo && geo.host && geo.kids >= 4) break
    }
    if (!geo) throw new Error('夹具未加载')
    console.log('几何:', JSON.stringify(geo, null, 1))

    const clickAt = async (label, x, y) => {
      await evaluate(
        cdp,
        `(() => { document.getSelection().removeAllRanges(); document.activeElement?.blur?.(); return 1 })()`
      )
      await sleep(120)
      const before = await evaluate(cdp, STATE)
      const hit = await evaluate(
        cdp,
        `(() => { const e = document.elementFromPoint(${x}, ${y}); return e ? e.tagName.toLowerCase() + '.' + (e.className||'').toString().split(' ')[0] : 'null' })()`
      )
      await mouse(cdp, 'mouseMoved', x, y, 0)
      await mouse(cdp, 'mousePressed', x, y, 1)
      await sleep(30)
      await mouse(cdp, 'mouseReleased', x, y, 0)
      await sleep(320)
      const after = await evaluate(cdp, STATE)
      console.log(`\n== ${label}  (${Math.round(x)},${Math.round(y)}) hit=${hit}`)
      console.log(`   before kids=${before.kids} active=${before.active}`)
      console.log(`   after  kids=${after.kids} active=${after.active} pmFocus=${after.pmFocused} anchor=${after.anchor} ${JSON.stringify(after.anchorText)}`)
    }

    const { host, scroller, last } = geo
    // 1. 段落右侧空白（同一行，正文右侧留白）
    await clickAt('1 段落右侧空白', host.r - 30, last.t - 40)
    // 2. 最后一块下方 40px（编辑器内空白）
    await clickAt('2 最后一块下方 40px', (host.l + host.r) / 2, Math.min(scroller.b - 20, last.b + 40))
    // 3. 最后一块下方 160px
    await clickAt('3 最后一块下方 160px', (host.l + host.r) / 2, Math.min(scroller.b - 20, last.b + 160))
    // 4. 正文左侧留白（纸张左边）
    await clickAt('4 正文左侧留白', host.l - 60, last.t)
    // 5. 页面最底部（滚动容器底边上方 10px）
    await clickAt('5 滚动容器底部', (host.l + host.r) / 2, scroller.b - 10)
  } catch (err) {
    console.error('探针异常:', err.message)
    console.error(logs.join('').slice(-2000))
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
