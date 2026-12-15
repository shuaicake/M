/**
 * 隐藏窗口里的真实鼠标拖拽回归（CDP Input，走真事件，不用合成 DOM 事件）。
 * 目的：验证跨代码块拖选时 anchor 不被改写、代码块按整块纳入。
 * 不显示窗口、不抢焦点、使用独立 userData，不与正在运行的应用抢单实例锁。
 */
const { spawn } = require('node:child_process')
const path = require('node:path')
const fs = require('node:fs')
const os = require('node:os')

const ROOT = path.resolve(__dirname, '..')
const WORK = path.join(os.tmpdir(), 'weft-drag-fixture')
const SRC_MD = path.join(__dirname, 'fixtures', 'drag-test.md')
const MD = path.join(WORK, 'drag-test.md')
const PROFILE = path.join(os.tmpdir(), 'weft-drag-probe')
const PORT = 9333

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
    ws.onerror = (e) => reject(new Error('ws error'))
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

async function drag(cdp, from, to, steps = 16) {
  await cdp.send('Input.dispatchMouseEvent', {
    type: 'mouseMoved',
    x: from.x,
    y: from.y,
    button: 'none',
    buttons: 0,
  })
  await sleep(30)
  await cdp.send('Input.dispatchMouseEvent', {
    type: 'mousePressed',
    x: from.x,
    y: from.y,
    button: 'left',
    buttons: 1,
    clickCount: 1,
  })
  for (let i = 1; i <= steps; i += 1) {
    const x = from.x + ((to.x - from.x) * i) / steps
    const y = from.y + ((to.y - from.y) * i) / steps
    await cdp.send('Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x,
      y,
      button: 'left',
      buttons: 1,
    })
    await sleep(12)
  }
  await cdp.send('Input.dispatchMouseEvent', {
    type: 'mouseReleased',
    x: to.x,
    y: to.y,
    button: 'left',
    buttons: 0,
    clickCount: 1,
  })
  await sleep(60)
}

const PTS = `(() => {
  const host = document.querySelector('.milkdown .ProseMirror') || document.querySelector('.ProseMirror')
  if (!host) return { error: 'no editor' }
  const paras = [...host.querySelectorAll(':scope > p')]
  const midOf = (el, ratio, dy = 0) => {
    const range = document.createRange()
    const tn = (el.firstChild && el.firstChild.nodeType === 3) ? el.firstChild : el
    const len = tn.textContent ? tn.textContent.length : 0
    const at = Math.max(0, Math.min(len - 1, Math.floor(len * ratio)))
    if (tn.nodeType === 3) range.setStart(tn, at)
    else range.selectNodeContents(tn)
    range.collapse(true)
    const r = range.getBoundingClientRect()
    if (!r || (!r.width && !r.height)) {
      const er = el.getBoundingClientRect()
      return { x: er.right - 6, y: er.top + er.height / 2 + dy }
    }
    return { x: r.left + 1, y: r.top + r.height / 2 + dy }
  }
  const blocks = [...host.querySelectorAll('.milkdown-code-block')]
    .filter((b) => !b.querySelector('.weft-mermaid, .weft-formula'))
  const lineAt = (b, idx) => {
    const lines = [...b.querySelectorAll('.cm-line')]
    if (lines.length) {
      const el = lines[Math.min(idx, lines.length - 1)]
      const r = el.getBoundingClientRect()
      return { x: r.left + Math.min(40, Math.max(8, r.width * 0.3)), y: r.top + r.height / 2 }
    }
    const r = b.getBoundingClientRect()
    return { x: r.left + 46, y: r.top + Math.min(r.height - 8, 22 + idx * 19) }
  }
  return {
    paraCount: paras.length,
    blockCount: blocks.length,
    cmMounted: blocks.filter((b) => b.querySelector('.cm-line')).length,
    p0: paras[0] ? midOf(paras[0], 0.15) : null,
    p0end: paras[0] ? midOf(paras[0], 0.85) : null,
    p1: paras[1] ? midOf(paras[1], 0.15) : null,
    p1end: paras[1] ? midOf(paras[1], 0.8) : null,
    p2: paras[2] ? midOf(paras[2], 0.15) : null,
    p3: paras[3] ? midOf(paras[3], 0.2) : null,
    b0top: blocks[0] ? lineAt(blocks[0], 1) : null,
    b0l0: blocks[0] ? lineAt(blocks[0], 0) : null,
    b0l1: blocks[0] ? lineAt(blocks[0], 1) : null,
    b0l4: blocks[0] ? lineAt(blocks[0], 4) : null,
    b1l0: blocks[1] ? lineAt(blocks[1], 0) : null,
    b1l2: blocks[1] ? lineAt(blocks[1], 2) : null,
  }
})()`

const STATE = `(() => {
  const sel = document.getSelection()
  const blocks = [...document.querySelectorAll('.milkdown-code-block')]
  const anchorEl = sel && sel.anchorNode
    ? (sel.anchorNode.nodeType === 1 ? sel.anchorNode : sel.anchorNode.parentElement)
    : null
  return {
    text: sel ? sel.toString().slice(0, 400) : '',
    textLen: sel ? sel.toString().length : 0,
    collapsed: sel ? sel.isCollapsed : true,
    anchorInBlock: anchorEl ? !!anchorEl.closest('.milkdown-code-block') : false,
    anchorParaIndex: anchorEl
      ? [...document.querySelectorAll('.milkdown .ProseMirror > p')].indexOf(anchorEl.closest('p'))
      : -1,
    rangeSel: blocks.map((b) => b.classList.contains('weft-range-sel')),
    tintCount: document.querySelectorAll('.milkdown .weft-range-sel').length,
    tintedIsTable: [...document.querySelectorAll('.weft-range-sel')].some((el) =>
      el.classList.contains('milkdown-table-block')
    ),
    // 真正会进剪贴板的文本：走宿主上的 copy 监听（和用户按 Ctrl+C 同一条路径）
    copyText: (() => {
      const target = document.querySelector('.milkdown .ProseMirror')
      if (!target) return ''
      let captured = ''
      const ev = new ClipboardEvent('copy', { bubbles: true, cancelable: true })
      Object.defineProperty(ev, 'clipboardData', {
        value: {
          setData: (_type, value) => {
            captured = String(value)
          },
        },
      })
      target.dispatchEvent(ev)
      return captured.slice(0, 400)
    })(),
    // 块内 CM 选区背景的总高度：判断「画到第几行」还是「整块」（行高约 15px）
    cmSelHeight: blocks.map((b) => {
      const layers = [...b.querySelectorAll('.cm-selectionBackground')]
      return Math.round(layers.reduce((sum, el) => sum + el.getBoundingClientRect().height, 0))
    }),
  }
})()`

async function main() {
  fs.rmSync(PROFILE, { recursive: true, force: true })
  fs.mkdirSync(PROFILE, { recursive: true })
  fs.rmSync(WORK, { recursive: true, force: true })
  fs.mkdirSync(WORK, { recursive: true })
  fs.copyFileSync(SRC_MD, MD)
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
    const page = await waitTargets(40000)
    cdp = await connect(page.webSocketDebuggerUrl)
    await cdp.send('Runtime.enable')
    await cdp.send('Page.enable')
    // 隐藏窗口默认几乎不出帧：rAF 驱动的手柄交接 / 同步会被节流掉。
    // 开 screencast 逐帧 ack，逼它按 60fps 渲染，才和用户可见窗口里的节奏一致。
    cdp.onEvent((msg) => {
      if (msg.method === 'Page.screencastFrame') {
        void cdp
          .send('Page.screencastFrameAck', { sessionId: msg.params.sessionId })
          .catch(() => {})
      }
    })
    await cdp.send('Page.startScreencast', { format: 'jpeg', quality: 20, everyNthFrame: 1 })

    let pts = null
    for (let i = 0; i < 60; i += 1) {
      await sleep(500)
      pts = await evaluate(cdp, PTS)
      if (pts && pts.blockCount >= 2 && pts.paraCount >= 3) break
    }
    console.log('坐标:', JSON.stringify(pts))

    /** 代码块默认是预览态，点一下才挂 CodeMirror；块内用例必须先挂上 */
    const clickAt = async (p) => {
      await cdp.send('Input.dispatchMouseEvent', {
        type: 'mousePressed',
        x: p.x,
        y: p.y,
        button: 'left',
        buttons: 1,
        clickCount: 1,
      })
      await sleep(40)
      await cdp.send('Input.dispatchMouseEvent', {
        type: 'mouseReleased',
        x: p.x,
        y: p.y,
        button: 'left',
        buttons: 0,
        clickCount: 1,
      })
      await sleep(500)
    }
    if (pts.cmMounted === 0) {
      if (pts.b0top) await clickAt(pts.b0top)
      if (pts.b1l0) await clickAt(pts.b1l0)
      pts = await evaluate(cdp, PTS)
      console.log('挂载后:', JSON.stringify({ cmMounted: pts.cmMounted, b0l4: pts.b0l4 }))
    }

    const results = []
    const run = async (name, fromKey, toKey, check, mountKey) => {
      if (mountKey) {
        const cur = await evaluate(cdp, PTS)
        if (cur[mountKey]) await clickAt(cur[mountKey])
      } else {
        await evaluate(cdp, `document.getSelection().removeAllRanges(); document.activeElement?.blur?.(); 1`)
        await sleep(120)
      }
      const fresh = await evaluate(cdp, PTS)
      const from = fresh[fromKey]
      const to = fresh[toKey]
      if (!from || !to) {
        console.log(`SKIP  ${name}（坐标缺失）`)
        return
      }
      await evaluate(
        cdp,
        `(() => { const el = document.elementFromPoint(${from.x}, ${from.y}); el?.scrollIntoView({block:'center'}); return 1 })()`
      )
      await sleep(200)
      const p2 = await evaluate(cdp, PTS)
      await drag(cdp, p2[fromKey] || from, p2[toKey] || to)
      const st = await evaluate(cdp, STATE)
      const pass = check(st)
      results.push({ name, pass, st })
      console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}`)
      console.log('   text:', JSON.stringify(st.text.slice(0, 90)))
      console.log('   copy:', JSON.stringify(st.copyText.slice(0, 90)))
      console.log('   cmSelHeight:', JSON.stringify(st.cmSelHeight), '整块染色:', st.tintCount)
      console.log('   anchorPara:', st.anchorParaIndex, 'anchorInBlock:', st.anchorInBlock, 'rangeSel:', JSON.stringify(st.rangeSel))
    }

    await run('A 段1 → 段2（跨第一个代码块）', 'p0', 'p1end', (s) =>
      s.copyText.includes('const a = 1') && s.copyText.includes('第二段') && s.rangeSel[0]
    )
    await run('B 段2 → 段3（跨第二个代码块）', 'p1', 'p2', (s) =>
      s.copyText.includes('def hello') && s.copyText.includes('第三段') && s.rangeSel[1]
    )
    await run('C 段1 → 代码块末行（整块纳入）', 'p0', 'b0l4', (s) =>
      s.copyText.includes('const a = 1') &&
      s.copyText.includes('const b = add(a, 2)') &&
      !s.copyText.includes('第二段')
    )
    await run('D 代码块内 → 代码块内（块内字符级，不整块）', 'b0l0', 'b0l4', (s) =>
      s.textLen > 10 && s.text.includes('function add') && !s.rangeSel[0]
    )
    await run('E 代码块尾 → 段2（内 → 外）', 'b0l4', 'p1', (s) =>
      s.copyText.includes('add(a, 2)') && s.copyText.includes('第二段') && s.rangeSel[0]
    , 'b0top')
    await run('F 代码块内 → 段3（内 → 外，跨块）', 'b1l2', 'p2', (s) =>
      s.copyText.includes('name') && s.copyText.includes('第三段')
    , 'b1l0')
    await run('G 段1 → 代码块第2行（整块，不看落点）', 'p0', 'b0l1', (s) =>
      s.copyText.includes('const a = 1') && s.copyText.includes('const b = add(a, 2)')
    )
    // 表格跨块选区：原生选区直接画（表格不整块染色）。冻结期间复制交给浏览器原生，
    // 所以这里只校验原生选区文本，不再要求我们自己的 copy 通道有内容。
    await run('H 段3 → 跨表格 → 段4（表格保持原生）', 'p2', 'p3', (s) =>
      s.text.includes('列一') && s.text.includes('表格后') && !s.tintedIsTable
    )

    const failed = results.filter((r) => !r.pass)
    console.log(`\n结果: ${results.length - failed.length}/${results.length} 通过`)
    if (failed.length) {
      console.log('失败项:', failed.map((f) => f.name).join(' | '))
      process.exitCode = 1
    }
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
