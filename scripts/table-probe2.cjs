/**
 * 表格拖选「钳制」诊断：为什么拖进 / 拖出单元格时选区会被截断。
 *
 * 每帧记录原生选区的 anchor/head 节点路径，以及 selectionchange 的触发源，
 * 用来区分是「浏览器钳制」还是「有人 preventDefault / 重写选区」。
 */
const { spawn } = require('node:child_process')
const path = require('node:path')
const fs = require('node:fs')
const os = require('node:os')

const ROOT = path.resolve(__dirname, '..')
const MD = path.join(__dirname, 'fixtures', 'table-probe.md')
const PROFILE = path.join(os.tmpdir(), 'weft-table-probe2')
const PORT = 9336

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
  const pointIn = (el, ratio = 0.5) => {
    const r = el.getBoundingClientRect()
    return { x: r.left + r.width * ratio, y: r.top + r.height / 2 }
  }
  window.__t = {
    top(text) {
      return [...host.children].find((el) => (el.textContent || '').includes(text)) || null
    },
    cell(text) {
      const cell = [...host.querySelectorAll('td, th')].find((c) => (c.textContent || '').includes(text))
      return cell ? pointIn(cell) : null
    },
    para(text, ratio = 0.5) {
      const p = [...host.querySelectorAll(':scope > p')].find((el) => (el.textContent || '').includes(text))
      if (!p) return null
      const walker = document.createTreeWalker(p, NodeFilter.SHOW_TEXT)
      const nodes = []
      let total = 0
      for (let n = walker.nextNode(); n; n = walker.nextNode()) {
        nodes.push({ node: n, start: total })
        total += n.textContent.length
      }
      if (!total) return null
      const at = Math.max(0, Math.min(total - 1, Math.floor(total * ratio)))
      const hit = nodes.find((n) => at < n.start + n.node.textContent.length) || nodes[nodes.length - 1]
      const range = document.createRange()
      range.setStart(hit.node, Math.min(hit.node.textContent.length - 1, at - hit.start))
      range.collapse(true)
      const r = range.getBoundingClientRect()
      return { x: r.left + 1, y: r.top + r.height / 2 }
    },
    scroll(text) {
      const el = this.top(text)
      if (!el) return false
      el.scrollIntoView({ block: 'center' })
      return true
    },
  }
  // 记录 selectionchange 与 mousedown 的 preventDefault 情况
  window.__trace = []
  document.addEventListener('selectionchange', () => {
    const s = document.getSelection()
    window.__trace.push({
      t: 'change',
      n: s ? s.rangeCount : -1,
      txt: s ? s.toString().replace(/\\s+/g, ' ').slice(0, 30) : '',
    })
  })
  document.addEventListener('mousedown', (e) => {
    const t = e.target
    window.__trace.push({
      t: 'mousedown',
      tag: t && t.tagName ? t.tagName.toLowerCase() : '',
      cls: t && t.className ? t.className.toString().slice(0, 40) : '',
      prevented: e.defaultPrevented,
    })
  }, true)
  document.addEventListener('mousemove', (e) => {
    if (window.__trace.length > 200) return
    window.__trace.push({
      t: 'move',
      tag: e.target && e.target.tagName ? e.target.tagName.toLowerCase() : '',
      cls: e.target && e.target.className ? e.target.className.toString().slice(0, 30) : '',
    })
  }, true)
  return { kids: host.children.length }
})()`

const SAMPLE = `(() => {
  const s = document.getSelection()
  const desc = (n) => {
    if (!n) return 'null'
    const el = n.nodeType === 1 ? n : n.parentElement
    if (!el) return '?'
    const path = []
    let cur = el
    for (let i = 0; i < 3 && cur; i += 1) {
      path.push(cur.tagName.toLowerCase() + (cur.className ? '.' + cur.className.toString().split(' ')[0] : ''))
      cur = cur.parentElement
    }
    return path.join('<')
  }
  const host = document.querySelector('.milkdown .ProseMirror')
  const cells = [...host.querySelectorAll('td, th')].filter((c) => c.classList.contains('selectedCell')).length
  return {
    len: s ? s.toString().length : -1,
    a: s ? desc(s.anchorNode) : '',
    h: s ? desc(s.headNode) : '',
    type: s ? s.type : '',
    cells,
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

    let ready = null
    for (let i = 0; i < 80; i += 1) {
      await sleep(500)
      try {
        ready = await evaluate(cdp, HELP)
      } catch {
        ready = null
      }
      if (ready && ready.kids >= 5) break
    }
    if (!ready) throw new Error('夹具未加载')

    const clean = async () => {
      await evaluate(
        cdp,
        `(() => { window.__trace = []; document.getSelection().removeAllRanges(); document.activeElement?.blur?.(); return 1 })()`
      )
      await sleep(120)
    }

    const drag = async (name, start, end, steps = 10) => {
      await clean()
      const a = await evaluate(cdp, start)
      const b = await evaluate(cdp, end)
      if (!a || !b) {
        console.log(`\nSKIP ${name}`)
        return
      }
      console.log(`\n== ${name}`)
      console.log(`   ${JSON.stringify(a)} → ${JSON.stringify(b)}`)
      await mouse(cdp, 'mouseMoved', a.x, a.y, 0)
      await sleep(20)
      await mouse(cdp, 'mousePressed', a.x, a.y, 1)
      await sleep(30)
      console.log(`   down  ${JSON.stringify(await evaluate(cdp, SAMPLE))}`)
      for (let i = 1; i <= steps; i += 1) {
        const x = a.x + ((b.x - a.x) * i) / steps
        const y = a.y + ((b.y - a.y) * i) / steps
        await mouse(cdp, 'mouseMoved', x, y, 1)
        await sleep(30)
        const s = await evaluate(cdp, SAMPLE)
        console.log(
          `   ${String(Math.round((i / steps) * 100)).padStart(3)}% len=${String(s.len).padStart(3)} a=${s.a} h=${s.h} cells=${s.cells}`
        )
      }
      await mouse(cdp, 'mouseReleased', b.x, b.y, 0)
      await sleep(250)
      console.log(`   up    ${JSON.stringify(await evaluate(cdp, SAMPLE))}`)
      const tr = await evaluate(cdp, `(window.__trace || []).filter((e) => e.t !== 'move').slice(-12)`)
      console.log(`   trace ${JSON.stringify(tr)}`)
      const moves = await evaluate(
        cdp,
        `(window.__trace || []).filter((e) => e.t === 'move').map((e) => e.tag + '.' + e.cls).slice(0, 14)`
      )
      console.log(`   targets ${JSON.stringify(moves)}`)
    }

    await evaluate(cdp, `window.__t.scroll('表格上方的段落')`)
    await sleep(300)

    await drag('A 段落 → 单元格（进入表格）', `window.__t.para('表格上方的段落', 0.35)`, `window.__t.cell('乙二')`)
    await drag('B 单元格 → 表格下段落（出表格）', `window.__t.cell('甲一')`, `window.__t.para('表格下方的段落', 0.5)`)
    await drag('C 单元格 → 单元格（表内）', `window.__t.cell('甲一')`, `window.__t.cell('丙三')`)
    await drag('D 表格下段落 → 单元格（向上进表格）', `window.__t.para('表格下方的段落', 0.3)`, `window.__t.cell('乙二')`)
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
