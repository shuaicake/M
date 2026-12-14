/**
 * 「点代码块空白，光标跑到块最前面」的实测探针。
 *
 * 默认跑生产包（release/win-unpacked/m.exe）；PROBE_DEV=1 时跑 vite + WEFT_DEV，
 * 这样能拿到 window.__weftView 读 ProseMirror 选区类型（NodeSelection / TextSelection）。
 *
 * 关键序列（用户报告）：光标在块内 → 点块外 → 点块内空白。
 * 怀疑点：点块外时 PM 落成 NodeSelection(code_block)，之后点块内空白，
 * node view 的 selectNode() 把 CM 选区重置成 0 → 视觉上「光标跑到最前面」。
 */
const { spawn } = require('node:child_process')
const path = require('node:path')
const fs = require('node:fs')
const os = require('node:os')

const ROOT = path.resolve(__dirname, '..')
const DEV = process.env.PROBE_DEV === '1'
/** PROBE_ELECTRON=1：用 electron . 跑本地 dist（生产代码路径，不必打包） */
const LOCAL = process.env.PROBE_ELECTRON === '1'
const EXE = DEV || LOCAL ? require(path.join(ROOT, 'node_modules', 'electron')) : path.join(ROOT, 'release', 'win-unpacked', 'm.exe')
const MD = path.join(__dirname, 'fixtures', 'code-blur.md')
const PROFILE = path.join(os.tmpdir(), 'weft-code-blank-probe')
const PORT = DEV ? 9338 : LOCAL ? 9340 : 9337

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
      })
    ws.onerror = () => reject(new Error('ws error'))
    ws.onmessage = (ev) => {
      const msg = JSON.parse(ev.data)
      if (!msg.id || !pending.has(msg.id)) return
      const { res, rej } = pending.get(msg.id)
      pending.delete(msg.id)
      if (msg.error) rej(new Error(msg.error.message))
      else res(msg.result)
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
    button: 'left',
    buttons,
    clickCount: type === 'mouseMoved' ? 0 : 1,
  })

const SETUP = `(() => {
  const host = document.querySelector('.milkdown .ProseMirror')
  if (!host) return null
  const block = [...host.querySelectorAll(':scope > .milkdown-code-block')].find((b) => b.textContent.includes('title: string'))
  if (!block) return null
  window.__b = block
  window.__pt = (kind) => {
    const r = block.getBoundingClientRect()
    const line = [...block.querySelectorAll('.cm-line')].find((l) => l.textContent.includes('markdown: string')) ||
      block.querySelector('.cm-line')
    const lr = line ? line.getBoundingClientRect() : r
    const cx = r.left + r.width / 2
    switch (kind) {
      case 'topPad': return { x: cx, y: r.top + 6 }
      case 'topPadLeft': return { x: r.left + 24, y: r.top + 6 }
      case 'topPadRight': return { x: r.right - 24, y: r.top + 6 }
      case 'bottomPad': return { x: cx, y: r.bottom - 5 }
      case 'bottomLeft': return { x: r.left + 24, y: r.bottom - 5 }
      case 'leftPad': return { x: r.left + 5, y: lr.top + lr.height / 2 }
      case 'rightPad': return { x: r.right - 6, y: lr.top + lr.height / 2 }
      case 'lineText': return { x: lr.left + 30, y: lr.top + lr.height / 2 }
      case 'belowContent': {
        const cr = block.querySelector('.cm-content').getBoundingClientRect()
        return { x: cx, y: Math.min(r.bottom - 5, cr.bottom + 3) }
      }
      default: return { x: cx, y: r.top + r.height / 2 }
    }
  }
  window.__para = (text) => {
    const p = [...host.querySelectorAll(':scope > p')].find((el) => el.textContent.includes(text))
    if (!p) return null
    const r = p.getBoundingClientRect()
    return { x: r.left + 40, y: r.top + r.height / 2 }
  }
  return {
    lines: [...block.querySelectorAll('.cm-line')].map((l) => l.textContent.slice(0, 30)),
    cm: !!block.querySelector('.cm-editor'),
    box: [Math.round(block.getBoundingClientRect().top), Math.round(block.getBoundingClientRect().bottom)],
    paras: [...host.querySelectorAll(':scope > p')].map((p) => p.textContent.slice(0, 20)),
  }
})()`

const SAMPLE = `(() => {
  const block = window.__b
  const r = block.getBoundingClientRect()
  const active = document.activeElement
  const pm = document.querySelector('.milkdown .ProseMirror')
  const view = window.__weftView || null
  let sel = null
  try {
    const s = view ? view.state.selection : null
    if (s) {
      const $from = view.state.doc.resolve(s.from)
      sel = {
        t: s.constructor.name.replace('Selection', ''),
        from: s.from,
        to: s.to,
        empty: s.empty,
        parent: $from.parent.type.name,
        before: $from.nodeBefore ? $from.nodeBefore.type.name : null,
        after: $from.nodeAfter ? $from.nodeAfter.type.name : null,
        at: (view.state.doc.nodeAt(s.from) || {}).type?.name || null,
      }
    }
  } catch (e) { sel = { err: e.message.slice(0, 50) } }
  let cmSel = null
  try {
    const cmEl = block.querySelector('.cm-content')
    const cm = cmEl && cmEl.cmTile && cmEl.cmTile.root ? cmEl.cmTile.root.view : null
    if (cm) cmSel = { anchor: cm.state.selection.main.anchor, head: cm.state.selection.main.head, len: cm.state.doc.length }
  } catch (e) { cmSel = { err: e.message.slice(0, 40) } }
  let caret = null
  try {
    const s = document.getSelection()
    if (s && s.rangeCount) {
      const rect = s.getRangeAt(0).getBoundingClientRect()
      caret = { top: Math.round(rect.top), left: Math.round(rect.left) }
    }
  } catch (e) { /* ignore */ }
  return { active: active ? active.className.toString().slice(0, 40) : '', inCm: !!(active && active.closest('.cm-editor')), sel, cmSel, caret, blockTop: Math.round(r.top) }
})()`

function fmt(s) {
  const sel = s.sel ? `${s.sel.t}[${s.sel.from},${s.sel.to}] p=${s.sel.parent} before=${s.sel.before} after=${s.sel.after}` : 'sel=?'
  const cm = s.cmSel ? (s.cmSel.err ? 'err' : `cm=${s.cmSel.anchor}/${s.cmSel.len}`) : 'cm=-'
  const caret = s.caret ? `caretΔ${s.caret.top - s.blockTop}` : 'caret=-'
  return `active=${s.inCm ? 'CM' : s.active || '?'} ${cm} ${sel} ${caret}`
}

async function main() {
  fs.mkdirSync(PROFILE, { recursive: true })
  const args = ['--silent-start', `--remote-debugging-port=${PORT}`, `--user-data-dir=${PROFILE}`, MD]
  const child = spawn(EXE, DEV || LOCAL ? ['.', ...args] : args, {
    cwd: ROOT,
    env: (() => {
      const env = { ...process.env }
      delete env.ELECTRON_RUN_AS_NODE
      if (DEV) env.WEFT_DEV = '1'
      return env
    })(),
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const logs = []
  child.stdout.on('data', (d) => logs.push(String(d)))
  child.stderr.on('data', (d) => logs.push(String(d)))

  let cdp
  try {
    const page = await waitTargets(60000)
    cdp = await connect(page.webSocketDebuggerUrl)
    await cdp.send('Runtime.enable')
    await cdp.send('Page.enable')
    await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: true })

    let info = null
    for (let i = 0; i < 120; i += 1) {
      await sleep(500)
      try {
        info = await evaluate(cdp, SETUP)
      } catch {
        info = null
      }
      if (info && info.cm) break
    }
    console.log(`模式: ${DEV ? 'dev' : 'prod'}  结构:`, JSON.stringify(info))
    if (!info || !info.cm) throw new Error('夹具未加载或代码块没挂上 CodeMirror')
    console.log('__weftView:', await evaluate(cdp, '!!window.__weftView'))

    const click = async (p) => {
      await mouse(cdp, 'mouseMoved', p.x, p.y, 0)
      await sleep(30)
      await mouse(cdp, 'mousePressed', p.x, p.y, 1)
      await sleep(60)
      await mouse(cdp, 'mouseReleased', p.x, p.y, 0)
      await sleep(420)
    }

    const hitOf = async (p) =>
      evaluate(
        cdp,
        `(() => { const el = document.elementFromPoint(${p.x}, ${p.y}); return el ? el.tagName.toLowerCase() + '.' + (el.className || '').toString().slice(0, 34) : null })()`
      )

    /** 一组点击：每步点完采样一次 */
    const runCase = async (name, steps) => {
      console.log(`\n== ${name}`)
      for (const step of steps) {
        const p = await evaluate(cdp, step.point)
        if (!p) {
          console.log(`   ${step.label}: 坐标缺失`)
          continue
        }
        const hit = await hitOf(p)
        await click(p)
        const s = await evaluate(cdp, SAMPLE)
        console.log(`   ${step.label} (${Math.round(p.x)},${Math.round(p.y)}) 命中 ${hit}`)
        console.log(`      ${fmt(s)}`)
      }
    }

    await runCase('A 冷启动：块外段落 → 块顶空白', [
      { label: '点块外段落', point: `window.__para('代码块下面的段落')` },
      { label: '点块顶空白', point: `window.__pt('topPad')` },
      { label: '再点块底空白', point: `window.__pt('bottomPad')` },
    ])

    await runCase('B 块内 → 块外 → 块内空白（用户序列）', [
      { label: '点块内第3行', point: `window.__pt('lineText')` },
      { label: '点块外段落', point: `window.__para('代码块下面的段落')` },
      { label: '点块顶空白', point: `window.__pt('topPad')` },
    ])

    await runCase('C 块内 → 块外 → 块底空白', [
      { label: '点块内第3行', point: `window.__pt('lineText')` },
      { label: '点块外段落', point: `window.__para('代码块下面的段落')` },
      { label: '点块底空白', point: `window.__pt('bottomPad')` },
    ])

    await runCase('D 块内 → 块外上方标题 → 块内空白', [
      { label: '点块内第3行', point: `window.__pt('lineText')` },
      { label: '点块外段落', point: `window.__para('代码块下面的段落')` },
      { label: '点块顶空白(中)', point: `window.__pt('topPad')` },
      { label: '点块顶空白(左)', point: `window.__pt('topPadLeft')` },
      { label: '点块顶空白(右)', point: `window.__pt('topPadRight')` },
      { label: '点块底空白(左)', point: `window.__pt('bottomLeft')` },
      { label: '点块右空白', point: `window.__pt('rightPad')` },
    ])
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
    await sleep(400)
    try {
      child.kill('SIGKILL')
    } catch {
      /* ignore */
    }
  }
}

main()
