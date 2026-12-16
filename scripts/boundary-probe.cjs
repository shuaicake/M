/**
 * 边界拖选回归探针：从表格 / 代码块内部拖到外面（上、下）以及反向。
 * 使用真实 CDP 鼠标事件，并开启 screencast + focus emulation，让 rAF / 焦点行为与可见窗口一致。
 *
 * 用法：先启动 vite（npm run dev:renderer），再 node scripts/boundary-probe.cjs [场景名]
 */
const { spawn } = require('node:child_process')
const path = require('node:path')
const fs = require('node:fs')
const os = require('node:os')

const ROOT = path.resolve(__dirname, '..')
const SRC_MD = path.join(__dirname, 'fixtures', 'boundary.md')
const WORK = path.join(os.tmpdir(), 'weft-boundary-fixture')
const MD = path.join(WORK, 'boundary.md')
const PROFILE = path.join(os.tmpdir(), 'weft-boundary-probe')
const PROD = process.argv.includes('--prod')
const PORT = PROD ? 9349 : 9335
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function waitTargets(timeoutMs) {
  const t0 = Date.now()
  while (Date.now() - t0 < timeoutMs) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json()
      const page = list.find((t) => t.type === 'page' && !t.url.startsWith('devtools'))
      if (page) return page
    } catch {}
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

const HELPERS = `(() => {
  const host = document.querySelector('.milkdown .ProseMirror')
  if (!host) return { error: 'no host' }
  const walkText = (el, ratio) => {
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT)
    const nodes = []
    let total = 0
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      if (!n.textContent) continue
      nodes.push({ node: n, start: total })
      total += n.textContent.length
    }
    if (!total) return null
    const at = Math.max(0, Math.min(total - 1, Math.floor(total * ratio)))
    const hit = nodes.find((n) => at < n.start + n.node.textContent.length) || nodes[nodes.length - 1]
    const range = document.createRange()
    range.setStart(hit.node, Math.min(hit.node.textContent.length - 1, Math.max(0, at - hit.start)))
    range.collapse(true)
    const r = range.getBoundingClientRect()
    return { x: r.left + 1, y: r.top + r.height / 2 }
  }
  const paraPoint = (text, ratio = 0.5) => {
    const p = [...host.children].find((el) => el.tagName === 'P' && el.textContent.includes(text))
    return p ? walkText(p, ratio) : null
  }
  const cellPoint = (row, col) => {
    const rows = [...host.querySelectorAll('.milkdown-table-block tr')]
    const cell = rows[row] && rows[row].children[col]
    return cell ? walkText(cell, 0.6) : null
  }
  const codeLinePoint = (blockIndex, textNeedle, ratio = 0.2) => {
    const blocks = [...host.querySelectorAll(':scope > .milkdown-code-block')]
    const block = blocks[blockIndex]
    if (!block) return null
    const line = [...block.querySelectorAll('.cm-line')].find((l) => l.textContent.includes(textNeedle))
    if (!line) return null
    const r = line.getBoundingClientRect()
    return { x: r.left + Math.max(8, r.width * ratio), y: r.top + r.height / 2 }
  }
  return {
    tableTop: paraPoint('表格前段落', 0.5),
    tableBottom: paraPoint('表格后段落', 0.5),
    cell12: cellPoint(2, 1),
    cell11: cellPoint(2, 0),
    cell02: cellPoint(1, 1),
    codeTop: paraPoint('代码块前段落', 0.5),
    codeBottom: paraPoint('代码块后段落', 0.5),
    codeL1: codeLinePoint(0, 'echo', 0.25),
    codeL2: codeLinePoint(0, 'git fetch', 0.3),
  }
})()`

const SAMPLE = `(() => {
  const host = document.querySelector('.milkdown .ProseMirror')
  const sel = document.getSelection()
  const blocks = [...host.querySelectorAll(':scope > .milkdown-code-block')]
  const v = window.__weftView
  const pm = v && v.state ? v.state.selection : null
  const active = document.activeElement
  return {
    domLen: sel ? sel.toString().length : 0,
    domText: sel ? sel.toString().replace(/\\s+/g, ' ').slice(0, 90) : '',
    anchorIn: (() => { const n = sel && sel.anchorNode; const e = n && (n.nodeType === 1 ? n : n.parentElement); return e ? (e.closest('.milkdown-table-block') ? 'table' : e.closest('.milkdown-code-block') ? 'code' : 'text') : '-' })(),
    focusIn: (() => { const n = sel && sel.focusNode; const e = n && (n.nodeType === 1 ? n : n.parentElement); return e ? (e.closest('.milkdown-table-block') ? 'table' : e.closest('.milkdown-code-block') ? 'code' : 'text') : '-' })(),
    pm: pm ? { from: pm.from, to: pm.to, type: pm.constructor.name.replace('_', ''), empty: pm.empty } : null,
    blocks: blocks.map((b) => ({
      ce: b.querySelector('.cm-content')?.getAttribute('contenteditable'),
      tint: b.classList.contains('weft-range-sel'),
      cmSel: Math.round([...b.querySelectorAll('.cm-selectionBackground')].reduce((s, e) => s + e.getBoundingClientRect().height, 0)),
      active: b.contains(active),
    })),
    tintStyle: (document.getElementById('weft-cell-tint-style')?.textContent || '').length,
    tdrag: document.documentElement.classList.contains('weft-table-drag'),
    dragLog: (window.__dragLog || []).slice(-2),
    active: active ? active.tagName + '.' + String(active.className).split(' ').slice(0, 2).join('.') : null,
    focused: document.hasFocus(),
  }
})()`

const COPY = `(() => {
  const target = document.querySelector('.milkdown .ProseMirror')
  let captured = ''
  const e = new ClipboardEvent('copy', { bubbles: true, cancelable: true })
  Object.defineProperty(e, 'clipboardData', { value: { setData: (_t, v) => { captured = String(v) } } })
  target.dispatchEvent(e)
  return captured.slice(0, 240)
})()`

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

    let pts = null
    for (let i = 0; i < 80; i += 1) {
      await sleep(250)
      pts = await ev(cdp, HELPERS).catch(() => null)
      if (pts && !pts.error && pts.cell12 && pts.codeL1 && pts.codeTop) break
    }
    if (!pts || pts.error || !pts.cell12) throw new Error('夹具未加载 ' + JSON.stringify(pts))
    await sleep(900)
    pts = await ev(cdp, HELPERS)
    await ev(cdp, 'window.__p = ' + JSON.stringify(pts) + '; 1')

    const clickAt = async (p) => {
      await mouse(cdp, 'mouseMoved', p.x, p.y, 0)
      await sleep(30)
      await mouse(cdp, 'mousePressed', p.x, p.y, 1)
      await sleep(40)
      await mouse(cdp, 'mouseReleased', p.x, p.y, 0)
      await sleep(450)
    }

    const reset = async () => {
      await ev(cdp, `(() => { document.getSelection().removeAllRanges(); document.activeElement?.blur?.(); return 1 })()`)
      await sleep(120)
      // 点标题清掉残留的编辑态 / 选区
      const hp = await ev(cdp, `(() => { const h = document.querySelector('.milkdown .ProseMirror > h1'); const r = h.getBoundingClientRect(); return { x: r.left + 20, y: r.top + r.height / 2 } })()`)
      await clickAt(hp)
      await sleep(250)
    }

    const dragCase = async (name, fromExpr, toExpr, steps = 14) => {
      await reset()
      const a = await ev(cdp, fromExpr)
      const b = await ev(cdp, toExpr)
      if (!a || !b) {
        console.log(`SKIP ${name} 坐标缺失`)
        return
      }
      // 两者都要在视口内
      const vh = await ev(cdp, 'innerHeight')
      if (a.y < 30 || b.y < 30 || a.y > vh - 30 || b.y > vh - 30) {
        console.log(`SKIP ${name} 不在视口 ${Math.round(a.y)}→${Math.round(b.y)} vh=${vh}`)
        return
      }
      console.log(`\n== ${name}`)
      console.log(`   from ${JSON.stringify(a)} -> ${JSON.stringify(b)}`)
      const trace = []
      await mouse(cdp, 'mouseMoved', a.x, a.y, 0)
      await sleep(20)
      await mouse(cdp, 'mousePressed', a.x, a.y, 1)
      for (let i = 1; i <= steps; i += 1) {
        const x = a.x + ((b.x - a.x) * i) / steps
        const y = a.y + ((b.y - a.y) * i) / steps
        await mouse(cdp, 'mouseMoved', x, y, 1)
        await sleep(26)
        trace.push(await ev(cdp, SAMPLE))
        if (process.env.SHOT === '1' && i === 14) {
          const r = await cdp.send('Page.captureScreenshot', { format: 'png' })
          const out = path.join(os.tmpdir(), 'weft-code-cold-' + (process.env.COLD ? 'cold' : 'warm') + '.png')
          fs.writeFileSync(out, Buffer.from(r.data, 'base64'))
          console.log('   SHOT', out)
        }
      }
      await mouse(cdp, 'mouseReleased', b.x, b.y, 0)
      await sleep(320)
      const after = await ev(cdp, SAMPLE)
      const copy = await ev(cdp, COPY)
      const fmt = (s) =>
        `dom=${String(s.domLen).padStart(3)} [${s.anchorIn}→${s.focusIn}] pm=${s.pm ? `${s.pm.from}-${s.pm.to}(${s.pm.type})` : '-'} tint=${s.blocks.map((x) => (x.tint ? 1 : 0)).join('')} ce=${s.blocks.map((x) => (x.ce === 'true' ? 1 : 0)).join('')} cmSel=${s.blocks.map((x) => x.cmSel).join(',')} act=${s.active} ${s.tdrag === undefined ? '' : 'drag=' + s.tdrag} ${JSON.stringify(s.domText)} LOG=${JSON.stringify(s.dragLog||[])}`
      trace.forEach((s, idx) => console.log(`   ${String(Math.round(((idx + 1) / steps) * 100)).padStart(3)}% ${fmt(s)}`))
      console.log(`   松手 ${fmt(after)}`)
      if (process.argv.includes('--dom')) {
        console.log('   DOMDBG', JSON.stringify(await ev(cdp, `(() => { const host = document.querySelector('.milkdown .ProseMirror'); const tb = host.querySelector('.milkdown-table-block'); const cells = [...host.querySelectorAll('.milkdown-table-block th, .milkdown-table-block td')]; const v = window.__weftView; return { tbTag: tb && tb.tagName, tbParent: tb && tb.parentElement && tb.parentElement.className, tbCls: tb && tb.className, cells: cells.map(c => ({tag:c.tagName, parent:c.parentElement&&c.parentElement.className, pos:(()=>{try{return v.posAtDOM(c, 0)}catch(e){return 'ERR:'+e.message.slice(0,30)}})()})), style: document.getElementById('weft-cell-tint-style')?.textContent?.slice(0,200) } })()`)))
      }

      if (process.env.SHOT === '1') {
        await sleep(120)
        const r = await cdp.send('Page.captureScreenshot', { format: 'png' })
        const out = path.join(os.tmpdir(), 'weft-boundary-' + name.split(' ')[0] + '.png')
        fs.writeFileSync(out, Buffer.from(r.data, 'base64'))
        console.log('   SHOT', out)
      }
      console.log(`   复制 ${JSON.stringify(copy)}`)
      console.log(`   dragLog ${JSON.stringify(await ev(cdp, '(window.__dragLog||[]).slice(-8)'))}`)
    }

    const only = process.argv[2]
    const run = (key) => !only || only === key

    if (run('table-down')) {
      await dragCase('A 表格内 → 向下拖到表格后段落', `window.__p.cell12`, `window.__p.tableBottom`)
    }
    if (run('table-up')) {
      await dragCase('B 表格内 → 向上拖到表格前段落', `window.__p.cell12`, `window.__p.tableTop`)
    }
    if (run('table-in-down')) {
      await dragCase('C 表格前段落 → 向下拖进表格', `window.__p.tableTop`, `window.__p.cell12`)
    }
    if (run('table-in-up')) {
      await dragCase('D 表格后段落 → 向上拖进表格', `window.__p.tableBottom`, `window.__p.cell12`)
    }
    if (run('code-cold-up-table')) {
      await dragCase('G 冷代码块 → 向上拖过表格到表前段落', `window.__p.codeL1`, `window.__p.tableTop`, 20)
    }
    if (run('code-down')) {
      // 先点进代码块进入编辑态，再拖出
      await reset()
      const l1 = await ev(cdp, `window.__p.codeL1`)
      if (!process.env.COLD) await clickAt(l1)
      console.log(process.env.COLD ? '\n== E2 代码块（冷块）→ 向下拖到代码块后段落' : '\n== E 代码块（编辑态）→ 向下拖到代码块后段落')
      console.log('   点击后', JSON.stringify(await ev(cdp, SAMPLE)))
      const a = await ev(cdp, `window.__p.codeL1`)
      const b = await ev(cdp, `window.__p.codeBottom`)
      await mouse(cdp, 'mouseMoved', a.x, a.y, 0)
      await sleep(20)
      await mouse(cdp, 'mousePressed', a.x, a.y, 1)
      const trace = []
      for (let i = 1; i <= 14; i += 1) {
        const x = a.x + ((b.x - a.x) * i) / 14
        const y = a.y + ((b.y - a.y) * i) / 14
        await mouse(cdp, 'mouseMoved', x, y, 1)
        await sleep(26)
        trace.push(await ev(cdp, SAMPLE))
        if (process.env.SHOT === '1' && i === 14) {
          const r = await cdp.send('Page.captureScreenshot', { format: 'png' })
          const out = path.join(os.tmpdir(), 'weft-code-cold-' + (process.env.COLD ? 'cold' : 'warm') + '.png')
          fs.writeFileSync(out, Buffer.from(r.data, 'base64'))
          console.log('   SHOT', out)
        }
      }
      await mouse(cdp, 'mouseReleased', b.x, b.y, 0)
      await sleep(320)
      const fmt = (s) =>
        `dom=${String(s.domLen).padStart(3)} [${s.anchorIn}→${s.focusIn}] pm=${s.pm ? `${s.pm.from}-${s.pm.to}(${s.pm.type})` : '-'} tint=${s.blocks.map((x) => (x.tint ? 1 : 0)).join('')} ce=${s.blocks.map((x) => (x.ce === 'true' ? 1 : 0)).join('')} cmSel=${s.blocks.map((x) => x.cmSel).join(',')} act=${s.active} ${s.tdrag === undefined ? '' : 'drag=' + s.tdrag} ${JSON.stringify(s.domText)}`
      trace.forEach((s, idx) => console.log(`   ${String(Math.round(((idx + 1) / 14) * 100)).padStart(3)}% ${fmt(s)}`))
      console.log(`   松手 ${fmt(await ev(cdp, SAMPLE))}`)
      console.log(`   复制 ${JSON.stringify(await ev(cdp, COPY))}`)
      console.log(`   dragLog ${JSON.stringify(await ev(cdp, '(window.__dragLog||[]).slice(-8)'))}`)
    }
    if (run('code-up')) {
      await reset()
      const l1 = await ev(cdp, `window.__p.codeL1`)
      if (!process.env.COLD) await clickAt(l1)
      console.log(process.env.COLD ? '\n== F2 代码块（冷块）→ 向上拖到代码块前段落' : '\n== F 代码块（编辑态）→ 向上拖到代码块前段落')
      const a = await ev(cdp, `window.__p.codeL1`)
      const b = await ev(cdp, `window.__p.codeTop`)
      console.log(`   from ${JSON.stringify(a)} -> ${JSON.stringify(b)}`)
      await mouse(cdp, 'mouseMoved', a.x, a.y, 0)
      await sleep(20)
      await mouse(cdp, 'mousePressed', a.x, a.y, 1)
      const trace = []
      for (let i = 1; i <= 14; i += 1) {
        const x = a.x + ((b.x - a.x) * i) / 14
        const y = a.y + ((b.y - a.y) * i) / 14
        await mouse(cdp, 'mouseMoved', x, y, 1)
        await sleep(26)
        trace.push(await ev(cdp, SAMPLE))
        if (process.env.SHOT === '1' && i === 14) {
          const r = await cdp.send('Page.captureScreenshot', { format: 'png' })
          const out = path.join(os.tmpdir(), 'weft-code-cold-' + (process.env.COLD ? 'cold' : 'warm') + '.png')
          fs.writeFileSync(out, Buffer.from(r.data, 'base64'))
          console.log('   SHOT', out)
        }
      }
      await mouse(cdp, 'mouseReleased', b.x, b.y, 0)
      await sleep(320)
      const fmt = (s) =>
        `dom=${String(s.domLen).padStart(3)} [${s.anchorIn}→${s.focusIn}] pm=${s.pm ? `${s.pm.from}-${s.pm.to}(${s.pm.type})` : '-'} tint=${s.blocks.map((x) => (x.tint ? 1 : 0)).join('')} ce=${s.blocks.map((x) => (x.ce === 'true' ? 1 : 0)).join('')} cmSel=${s.blocks.map((x) => x.cmSel).join(',')} act=${s.active} ${s.tdrag === undefined ? '' : 'drag=' + s.tdrag} ${JSON.stringify(s.domText)}`
      trace.forEach((s, idx) => console.log(`   ${String(Math.round(((idx + 1) / 14) * 100)).padStart(3)}% ${fmt(s)}`))
      console.log(`   松手 ${fmt(await ev(cdp, SAMPLE))}`)
      console.log(`   复制 ${JSON.stringify(await ev(cdp, COPY))}`)
      console.log(`   dragLog ${JSON.stringify(await ev(cdp, '(window.__dragLog||[]).slice(-8)'))}`)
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
    await sleep(250)
    try {
      child.kill('SIGKILL')
    } catch {}
  }
}
main()
