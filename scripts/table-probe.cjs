/**
 * 表格 / 空白处 选取诊断（只观测，不改代码）。
 *
 * 输出三类信息：
 * 1. DOM 结构：.ProseMirror 直接子节点、每个块里 contenteditable=false 的元素；
 * 2. 跨表格拖选逐帧状态：原生选区的 range 数、覆盖的 DOM 节点、染色块；
 * 3. 点空白处光标落点：点击页面空白后 PM 的选区位置。
 */
const { spawn } = require('node:child_process')
const path = require('node:path')
const fs = require('node:fs')
const os = require('node:os')

const ROOT = path.resolve(__dirname, '..')
const MD = path.join(__dirname, 'fixtures', 'table-probe.md')
const PROFILE = path.join(os.tmpdir(), 'weft-table-probe')
const PORT = 9335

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

const STRUCT = `(() => {
  const host = document.querySelector('.milkdown .ProseMirror')
  if (!host) return null
  const kids = [...host.children].map((el) => ({
    tag: el.tagName.toLowerCase(),
    cls: el.className.toString().slice(0, 60),
    ce: el.getAttribute('contenteditable'),
    text: (el.textContent || '').replace(/\\s+/g, ' ').slice(0, 30),
  }))
  const ceFalse = [...host.querySelectorAll('[contenteditable="false"]')].map((el) => ({
    tag: el.tagName.toLowerCase(),
    cls: el.className.toString().slice(0, 50),
    direct: el.parentElement === host,
    owner: el.parentElement ? el.parentElement.className.toString().slice(0, 40) : '',
  }))
  const table = host.querySelector('table')
  return {
    kids,
    ceFalse,
    table: table
      ? {
          parentCls: table.parentElement.className.toString().slice(0, 60),
          tableCE: table.getAttribute('contenteditable'),
          cellCount: table.querySelectorAll('td, th').length,
          ceInTable: table.querySelectorAll('[contenteditable="false"]').length,
        }
      : null,
  }
})()`

/** 选区解剖：range 数、每段 range 落在哪个块里 */
const SEL = `(() => {
  const host = document.querySelector('.milkdown .ProseMirror')
  const sel = document.getSelection()
  const ranges = []
  if (sel) {
    for (let i = 0; i < sel.rangeCount; i += 1) {
      const r = sel.getRangeAt(i)
      const startEl = r.startContainer instanceof Element ? r.startContainer : r.startContainer.parentElement
      const endEl = r.endContainer instanceof Element ? r.endContainer : r.endContainer.parentElement
      ranges.push({
        len: r.toString().length,
        start: startEl ? startEl.tagName.toLowerCase() + '.' + startEl.className.toString().split(' ')[0] : '?',
        end: endEl ? endEl.tagName.toLowerCase() + '.' + endEl.className.toString().split(' ')[0] : '?',
      })
    }
  }
  const tint = [...host.querySelectorAll('.weft-range-sel')].map((el) => el.className.toString().split(' ')[0])
  const active = document.activeElement
  return {
    ranges,
    text: sel ? sel.toString().replace(/\\s+/g, ' ').slice(0, 80) : '',
    len: sel ? sel.toString().length : 0,
    tint,
    active: active ? active.className.toString().slice(0, 40) : '',
    ce: active ? active.getAttribute && active.getAttribute('contenteditable') : null,
  }
})()`

const HELP = `(() => {
  const host = document.querySelector('.milkdown .ProseMirror')
  const pointIn = (el, ratio = 0.5) => {
    const r = el.getBoundingClientRect()
    return { x: r.left + r.width * ratio, y: r.top + r.height / 2 }
  }
  window.__t = {
    /** 含某段文字的第一个顶层块 */
    top(text) {
      return [...host.children].find((el) => (el.textContent || '').includes(text)) || null
    },
    /** 单元格里某段文字的坐标 */
    cell(text) {
      const cell = [...host.querySelectorAll('td, th')].find((c) => (c.textContent || '').includes(text))
      return cell ? pointIn(cell) : null
    },
    /** 顶层块的坐标（按比例） */
    at(text, ratio = 0.5) {
      const el = this.top(text)
      return el ? pointIn(el, ratio) : null
    },
    /** 段落里真实文字坐标 */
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
  return { kids: host.children.length }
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

    const struct = await evaluate(cdp, STRUCT)
    console.log('== DOM 结构')
    struct.kids.forEach((k, i) => {
      console.log(`  ${String(i).padStart(2)} ${k.tag}.${k.cls} ce=${k.ce} ${JSON.stringify(k.text)}`)
    })
    console.log('== contenteditable=false')
    struct.ceFalse.forEach((c) => {
      console.log(`  ${c.direct ? 'DIRECT' : '  inner'} ${c.tag}.${c.cls} owner=${c.owner}`)
    })
    console.log('== table:', JSON.stringify(struct.table))

    const shot = async (name) => {
      const s = await cdp.send('Page.captureScreenshot', { format: 'png' })
      const dir = path.join(ROOT, 'scripts', '.shots')
      fs.mkdirSync(dir, { recursive: true })
      fs.writeFileSync(path.join(dir, `${name}.png`), Buffer.from(s.data, 'base64'))
    }

    const clean = async () => {
      await evaluate(
        cdp,
        `(() => { document.getSelection().removeAllRanges(); document.activeElement?.blur?.(); return 1 })()`
      )
      await sleep(150)
    }

    const drag = async (name, start, end, steps = 12) => {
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
      for (let i = 1; i <= steps; i += 1) {
        const x = a.x + ((b.x - a.x) * i) / steps
        const y = a.y + ((b.y - a.y) * i) / steps
        await mouse(cdp, 'mouseMoved', x, y, 1)
        await sleep(30)
        if (i === steps || i === Math.ceil(steps / 2)) {
          const s = await evaluate(cdp, SEL)
          console.log(
            `   ${String(Math.round((i / steps) * 100)).padStart(3)}% y=${String(Math.round(y)).padStart(4)} len=${String(s.len).padStart(3)} r=${s.ranges.length} tint=[${s.tint.join(',')}] ${JSON.stringify(s.text)}`
          )
          await shot(`${name.replace(/[^0-9a-zA-Z]+/g, '')}-${Math.round((i / steps) * 100)}`)
        }
      }
      await mouse(cdp, 'mouseReleased', b.x, b.y, 0)
      await sleep(250)
      const after = await evaluate(cdp, SEL)
      console.log(
        `   release len=${after.len} r=${after.ranges.length} tint=[${after.tint.join(',')}] active=${after.active} ${JSON.stringify(after.text)}`
      )
      console.log(`   ranges ${JSON.stringify(after.ranges)}`)
      await shot(`${name.replace(/[^0-9a-zA-Z]+/g, '')}-rel`)
    }

    // 1. 段落 → 跨表格 → 表格后段落
    await evaluate(cdp, `window.__t.scroll('表格上方的段落')`)
    await sleep(300)
    await drag(
      '1 表格上段落 → 表格下段落',
      `window.__t.para('表格上方的段落', 0.4)`,
      `window.__t.para('表格下方的段落', 0.5)`
    )

    // 2. 单元格里起手 → 拖到表格外
    await drag('2 单元格内 → 表格外段落', `window.__t.cell('甲一')`, `window.__t.para('表格下方的段落', 0.6)`)

    // 3. 段落 → 只拖进表格里
    await drag('3 表格上段落 → 表格中间', `window.__t.para('表格上方的段落', 0.4)`, `window.__t.cell('甲二')`)

    // 4. 点空白处：编辑器最后一段下方的空白
    await clean()
    const blank = await evaluate(
      cdp,
      `(() => {
        const host = document.querySelector('.milkdown .ProseMirror')
        const last = host.lastElementChild
        const r = last.getBoundingClientRect()
        const scroller = host.closest('.editor-scroll, .editor-page, .milkdown') || host
        const sr = scroller.getBoundingClientRect()
        return { x: Math.round(sr.left + sr.width / 2), y: Math.round(r.bottom + 120), lastBottom: Math.round(r.bottom), scrollBottom: Math.round(sr.bottom) }
      })()`
    )
    console.log('\n== 点空白处', JSON.stringify(blank))
    await mouse(cdp, 'mouseMoved', blank.x, blank.y, 0)
    await mouse(cdp, 'mousePressed', blank.x, blank.y, 1)
    await mouse(cdp, 'mouseReleased', blank.x, blank.y, 0)
    await sleep(300)
    const afterBlank = await evaluate(
      cdp,
      `(() => {
        const host = document.querySelector('.milkdown .ProseMirror')
        const sel = document.getSelection()
        const a = document.activeElement
        const paras = [...host.querySelectorAll(':scope > p, :scope > h1, :scope > h2')]
        const last = paras[paras.length - 1]
        return {
          active: a ? a.className.toString().slice(0, 40) : '',
          len: sel ? sel.toString().length : -1,
          collapsed: sel ? sel.isCollapsed : null,
          anchorEl: sel && sel.anchorNode ? (sel.anchorNode.parentElement || sel.anchorNode).className.toString().slice(0, 40) : '',
          lastBlockText: last ? (last.textContent || '').slice(-20) : '',
          childCount: host.children.length,
        }
      })()`
    )
    console.log('   结果:', JSON.stringify(afterBlank))
    await shot('blank-click')
  } catch (err) {
    console.error('探针异常:', err.message)
    console.error(logs.join('').slice(-3000))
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
