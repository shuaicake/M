/**
 * 「从代码块里往外拖」的真实鼠标回归（CDP Input，真事件）。
 *
 * 复现用户报告：在块内按下，拖到块外，拖动过程中没有任何高亮 / 松手后复制到的是块内那段。
 * 每个 mouseMoved 后都采一次状态，能看出是「没接管」还是「接管了又被覆盖」。
 *
 * 用 Emulation.setFocusEmulationEnabled 让页面自认为有焦点（隐藏窗口本身没有焦点），
 * 这样 PM 的 selectionToDOM / hasFocus() 与用户可见窗口一致，DOM 选区长度才可信。
 */
const { spawn } = require('node:child_process')
const path = require('node:path')
const fs = require('node:fs')
const os = require('node:os')

const ROOT = path.resolve(__dirname, '..')
const MD = path.join(__dirname, 'fixtures', 'cm-out.md')
const PROFILE = path.join(os.tmpdir(), 'weft-cm-out-probe')
const PORT = 9334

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

/** 页内工具：把「第几个块 / 某段文字」换算成坐标 */
const HELPERS = `(() => {
  const host = document.querySelector('.milkdown .ProseMirror')
  const blocks = () => [...host.querySelectorAll(':scope > .milkdown-code-block')]
  const paras = () => [...host.querySelectorAll(':scope > p')]
  const findLine = (block, text) =>
    [...block.querySelectorAll('.cm-line')].find((l) => l.textContent.includes(text)) || null
  window.__w = {
    blocks, paras, findLine,
    linePoint(text) {
      for (const b of blocks()) {
        const line = findLine(b, text)
        if (!line) continue
        const r = line.getBoundingClientRect()
        return { x: r.left + 24, y: r.top + r.height / 2 }
      }
      return null
    },
    /** 块内任意位置（预览态也能用）：按块文本找，取预览文字第一行的中间 */
    blockPoint(text) {
      for (const b of blocks()) {
        if (!b.textContent.includes(text)) continue
        const surface = b.querySelector('.cm-line') || b.querySelector('.weft-code-preview code') || b.querySelector('.preview-panel') || b
        const r = surface.getBoundingClientRect()
        return { x: r.left + Math.min(30, r.width * 0.2), y: r.top + Math.min(10, r.height * 0.4) }
      }
      return null
    },
    paraPoint(text, ratio = 0.5) {
      const p = paras().find((el) => el.textContent.includes(text))
      if (!p) return null
      // 用文字节点里的真实偏移取坐标，避免段落整行很宽、文字只占一半时算到空白处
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
    // 段落下方 / 上方的空白处（落点在段落尾部或头部）
    paraEdge(text, edge) {
      const p = paras().find((el) => el.textContent.includes(text))
      if (!p) return null
      const r = p.getBoundingClientRect()
      return { x: r.right - 3, y: edge === 'bottom' ? r.bottom - 2 : r.top + 2 }
    },
    /** 把含某段文字的顶层块滚到视口中间（编辑器自己的滚动容器，滚 window 没用） */
    scrollTo(text) {
      const el = [...host.children].find((e) => (e.textContent || '').includes(text))
      if (!el) return false
      el.scrollIntoView({ block: 'center' })
      return true
    }
  }
  return { blocks: blocks().length, paras: paras().length, cm: host.querySelectorAll('.cm-editor').length }
})()`

const SAMPLE = `(() => {
  const host = document.querySelector('.milkdown .ProseMirror')
  const sel = document.getSelection()
  const blocks = [...host.querySelectorAll(':scope > .milkdown-code-block')]
  const tint = blocks.map((b) => (b.classList.contains('weft-range-sel') ? 1 : 0))
  // 块内 CM 选区（字符数拿不到，用选区底纹高度当代理：一行约 15~20px）
  const cmSel = blocks.map((b) =>
    Math.round(
      [...b.querySelectorAll('.cm-selectionBackground')].reduce(
        (sum, el) => sum + el.getBoundingClientRect().height,
        0
      )
    )
  )
  const active = document.activeElement
  const activeBlock = active ? blocks.findIndex((b) => b.contains(active)) : -1
  const inCm = !!(active && active.closest('.cm-editor'))
  const r0 = blocks[0] ? blocks[0].getBoundingClientRect() : null
  return {
    box0: r0 ? [Math.round(r0.top), Math.round(r0.bottom)] : null,
    domText: sel ? sel.toString().replace(/\\s+/g, ' ').slice(0, 70) : '',
    domLen: sel ? sel.toString().length : 0,
    tint,
    cmSel,
    activeBlock,
    inCm,
    activeTag: active ? active.className.toString().slice(0, 40) : '',
    focused: document.hasFocus(),
  }
})()`

function fmt(s) {
  return `box0=${s.box0 ? s.box0.join('-') : '?'} dom=${String(s.domLen).padStart(3)} tint=${s.tint.join('')} cmSel=${s.cmSel.join(',')} active=${s.activeBlock}${s.inCm ? '(cm)' : ''} ${JSON.stringify(s.domText)}`
}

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
    // 隐藏窗口默认不出帧；screencast 逐帧 ack 逼它按 60fps 跑 rAF
    let lastFrame = null
    cdp.onEvent((msg) => {
      if (msg.method === 'Page.screencastFrame') {
        lastFrame = msg.params.data
        void cdp.send('Page.screencastFrameAck', { sessionId: msg.params.sessionId }).catch(() => {})
      }
    })
    await cdp.send('Page.startScreencast', { format: 'jpeg', quality: 20, everyNthFrame: 1 })
    // 页面自认为有焦点：PM 的 hasFocus() / selectionToDOM 才会真的执行
    await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: true })

    let info = null
    for (let i = 0; i < 80; i += 1) {
      await sleep(500)
      try {
        info = await evaluate(cdp, HELPERS)
      } catch {
        info = null
      }
      if (info && info.blocks >= 4) break
    }
    console.log('结构:', JSON.stringify(info))
    if (!info || info.blocks < 4) throw new Error('夹具未加载')

    const click = async (p) => {
      await mouse(cdp, 'mousePressed', p.x, p.y, 1)
      await sleep(40)
      await mouse(cdp, 'mouseReleased', p.x, p.y, 0)
      await sleep(450)
    }

    // 代码块默认预览态，点一下挂上 CodeMirror（点不到就换几个落点再试）
    const mountAll = async () => {
      for (let i = 0; i < 12; i += 1) {
        const cur = await evaluate(cdp, HELPERS)
        if (cur.cm >= cur.blocks) return
        const need = await evaluate(
          cdp,
          `(() => {
            const host = document.querySelector('.milkdown .ProseMirror')
            const b = [...host.querySelectorAll(':scope > .milkdown-code-block')].find((el) => !el.querySelector('.cm-editor'))
            if (!b) return null
            const r = b.getBoundingClientRect()
            const pick = b.querySelector('.weft-code-preview code') || b.querySelector('.preview-panel') || b.querySelector('.cm-line') || b
            const pr = pick.getBoundingClientRect()
            return { x: pr.left + Math.min(60, pr.width * 0.2), y: pr.top + Math.min(12, pr.height * 0.4), blockTop: r.top }
          })()`
        )
        if (!need) return
        await evaluate(
          cdp,
          `(() => { const el = document.elementFromPoint(${need.x}, ${need.y}); (el || document.body).scrollIntoView({ block: 'center' }); return 1 })()`
        )
        await sleep(250)
        await click(need)
        const after = await evaluate(cdp, HELPERS)
        if (after.cm === cur.cm) {
          // 预览层没接住点击：退回块头附近再点一次
          await click({ x: need.x, y: need.blockTop + 8 })
        }
      }
    }
    await mountAll()
    console.log('挂载后:', JSON.stringify(await evaluate(cdp, HELPERS)))
    console.log('块状态:', JSON.stringify(await evaluate(cdp, `[...document.querySelectorAll('.milkdown .ProseMirror > .milkdown-code-block')].map((b) => [b.querySelector('.cm-editor') ? 1 : 0, b.textContent.replace(/\s+/g,' ').slice(0, 26)])`)))
    await evaluate(cdp, `(() => { window.__cmFind = null; return 1 })()`)

    const clean = async () => {
      await evaluate(
        cdp,
        `(() => { document.getSelection().removeAllRanges(); document.activeElement?.blur?.(); return 1 })()`
      )
      await sleep(150)
    }

    const dragCase = async (name, start, end, steps = 14, scrollText = '') => {
      await clean()
      if (scrollText) {
        await evaluate(cdp, `window.__w.scrollTo(${JSON.stringify(scrollText)})`)
        await sleep(300)
      }
      const p0 = await evaluate(cdp, start)
      const p1 = await evaluate(cdp, end)
      if (!p0 || !p1) {
        console.log(`SKIP  ${name}（坐标缺失）`)
        return null
      }
      // 起止点都要落在视口里：按两点中点滚一次，滚完重新取坐标
      let a = p0
      let b = p1
      const vh = await evaluate(cdp, 'innerHeight')
      const mid = (p0.y + p1.y) / 2
      if (p0.y < 50 || p1.y > vh - 50 || p1.y < 50 || p0.y > vh - 50) {
        await evaluate(cdp, `window.scrollBy(0, ${mid} - ${vh / 2})`)
        await sleep(300)
        a = (await evaluate(cdp, start)) || p0
        b = (await evaluate(cdp, end)) || p1
      }
      const vh2 = await evaluate(cdp, 'innerHeight')
      if (a.y < 40 || b.y < 40 || a.y > vh2 - 40 || b.y > vh2 - 40) {
        console.log(`\nSKIP  ${name}（起止点不在视口内 a.y=${Math.round(a.y)} b.y=${Math.round(b.y)} vh=${vh2}）`)
        return null
      }
      console.log(`\n== ${name}`)
      console.log(`   from ${JSON.stringify(a)} → ${JSON.stringify(b)}`)
      const trace = []
      const shots = process.env.SHOT === '1'
      await mouse(cdp, 'mouseMoved', a.x, a.y, 0)
      await sleep(20)
      await mouse(cdp, 'mousePressed', a.x, a.y, 1)
      for (let i = 1; i <= steps; i += 1) {
        const x = a.x + ((b.x - a.x) * i) / steps
        const y = a.y + ((b.y - a.y) * i) / steps
        await mouse(cdp, 'mouseMoved', x, y, 1)
        await sleep(28)
        const s = await evaluate(cdp, SAMPLE)
        trace.push({ i: i / steps, y, s })
        if (shots && i === steps && lastFrame) {
          const file = `scripts/.shots/${name.replace(/[^0-9a-zA-Z]+/g, '')}-${Math.round((i / steps) * 100)}.jpg`
          fs.mkdirSync(path.dirname(path.join(ROOT, file)), { recursive: true })
          fs.writeFileSync(path.join(ROOT, file), Buffer.from(lastFrame, 'base64'))
        }
      }
      await mouse(cdp, 'mouseReleased', b.x, b.y, 0)
      await sleep(250)
      if (process.env.SHOT === '1' && lastFrame) {
        const file = `scripts/.shots/${name.replace(/[^0-9a-zA-Z]+/g, '')}-rel.jpg`
        fs.mkdirSync(path.dirname(path.join(ROOT, file)), { recursive: true })
        fs.writeFileSync(path.join(ROOT, file), Buffer.from(lastFrame, 'base64'))
      }
      const after = await evaluate(cdp, SAMPLE)
      const copy = await evaluate(
        cdp,
        `(() => {
          const target = document.querySelector('.milkdown .ProseMirror')
          let captured = ''
          const ev = new ClipboardEvent('copy', { bubbles: true, cancelable: true })
          Object.defineProperty(ev, 'clipboardData', {
            value: { setData: (_t, v) => { captured = String(v) } }
          })
          target.dispatchEvent(ev)
          return captured
        })()`
      )
      const diag = await evaluate(cdp, `({ fin: window.__fin || null, post: window.__post || null })`)
      const paint = await evaluate(
        cdp,
        `(() => {
          const layer = document.querySelector('.weft-drag-layer')
          const boxes = layer ? [...layer.children].map((b) => [Math.round(b.getBoundingClientRect().left), Math.round(b.getBoundingClientRect().top), Math.round(b.getBoundingClientRect().width)]) : []
          const v = window.__weftView
          let rects = -1
          try {
            const fin = window.__fin
            if (v && fin && fin.a != null && fin.h != null) {
              const a = v.domAtPos(fin.a, 1), b = v.domAtPos(fin.h, -1)
              const r = document.createRange()
              r.setStart(a.node, a.offset); r.setEnd(b.node, b.offset)
              rects = r.getClientRects().length
            }
          } catch (e) { rects = 'err:' + e.message.slice(0, 40) }
          return { boxes, rects, tinted: document.querySelectorAll('.weft-range-sel').length }
        })()`
      )
      console.log(`   paint ${JSON.stringify(paint)}`)
      const own = await evaluate(cdp, `(window.__dragLog || []).slice(-14)`)
      trace.forEach((t) => {
        const at = `${String(Math.round(t.i * 100)).padStart(3)}% y=${String(Math.round(t.y)).padStart(4)}`
        console.log(`   ${at} ${fmt(t.s)}`)
      })
      console.log(`   release ${fmt(after)}`)
      console.log(`   copy ${JSON.stringify((copy || '').slice(0, 160))}`)
      console.log(`   diag ${JSON.stringify(diag)}`)
      console.log(`   内部: ${JSON.stringify(own)}`)
      const kids = await evaluate(
        cdp,
        `[...document.querySelectorAll('.milkdown .ProseMirror > *')].map((e) => e.tagName.toLowerCase() + ':' + (e.textContent || '').replace(/\s+/g, ' ').slice(0, 16))`
      )
      if (global.__lastKids && JSON.stringify(kids) !== JSON.stringify(global.__lastKids)) {
        console.log(`   !! 文档结构被改动`)
        console.log(`      before ${JSON.stringify(global.__lastKids)}`)
        console.log(`      after  ${JSON.stringify(kids)}`)
      }
      global.__lastKids = kids
      return { trace, after, copy, diag }
    }

    await dragCase(
      '1 块内(第2行) → 向下拖出到块后段落',
      `window.__w.linePoint('title: string')`,
      `window.__w.paraPoint('块后段落', 0.55)`
    )
    await dragCase(
      '2 块内(第2行) → 向上拖出到块前段落',
      `window.__w.linePoint('markdown: string')`,
      `window.__w.paraPoint('块前段落', 0.5)`
    )
    await dragCase(
      '3 块内(第2行) → 拖过整个块后段落、落到下一个代码块里',
      `window.__w.linePoint('title: string')`,
      `window.__w.linePoint('return name')`
    )
    await dragCase(
      '4 块内(第2行) → 拖到表格后面那一段（跨段落的远距）',
      `window.__w.linePoint('title: string')`,
      `window.__w.paraPoint('夹在中间的段落', 0.5)`,
      16,
      'title: string'
    )
    await dragCase(
      '5 块内(最后一行) → 相邻代码块里（两个块紧邻）',
      `window.__w.linePoint('const b = 2')`,
      `window.__w.blockPoint('"a": 1')`,
      14,
      'const b = 2'
    )
    await dragCase(
      '6 块内(第2行) → 同在块内（对照，应保持字符级）',
      `window.__w.linePoint('title: string')`,
      `window.__w.linePoint('dirty: boolean')`,
      10,
      'title: string'
    )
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
