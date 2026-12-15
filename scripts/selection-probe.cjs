/**
 * 代码块静态化 + 跨块选区回归探针。
 *
 * 用法：
 *   node scripts/selection-probe.cjs <场景>             # 用 Vite dev + electron .（先启动 npm run dev:renderer）
 *   node scripts/selection-probe.cjs <场景> --prod      # 直接测 release/win-unpacked/m.exe
 *   ... --md=scripts/fixtures/adjacent-blocks.md        # 换夹具
 *
 * 场景：cross1 / single / adjacent / adjacent2 / table / toblock / innerstatic / innerdrag /
 *       coldoutdrag / outdrag / flicker / click / type / del / padclick / visualedit / arrowdown
 */
const { spawn } = require('node:child_process')
const path = require('node:path')
const fs = require('node:fs')
const os = require('node:os')

const ROOT = path.resolve(__dirname, '..')
const WORK = path.join(os.tmpdir(), 'weft-sel-fixture')
const mdArg = (process.argv.find((a) => a.startsWith('--md=')) || '').slice(5)
const SRC_MD = mdArg ? path.resolve(ROOT, mdArg) : path.join(__dirname, 'fixtures', 'drag-test.md')
const MD = path.join(WORK, 'drag-test.md')
const PROFILE = path.join(os.tmpdir(), 'weft-sel-probe')
const PROD = process.argv.includes('--prod')
const PORT = PROD ? 9348 : 9347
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
    const events = []
    let id = 0
    ws.onopen = () =>
      resolve({
        send(method, params) {
          const mid = ++id
          ws.send(JSON.stringify({ id: mid, method, params }))
          return new Promise((res, rej) => {
            pending.set(mid, { res, rej })
            setTimeout(() => pending.has(mid) && (pending.delete(mid), rej(new Error(`${method} timeout`))), 15000)
          })
        },
        close: () => ws.close(),
        events,
      })
    ws.onerror = () => reject(new Error('ws error'))
    ws.onmessage = (ev) => {
      const m = JSON.parse(ev.data)
      if (m.method) {
        events.push(m)
        return
      }
      if (!m.id || !pending.has(m.id)) return
      const { res, rej } = pending.get(m.id)
      pending.delete(m.id)
      m.error ? rej(new Error(m.error.message)) : res(m.result)
    }
  })
}

async function ev(cdp, expr) {
  const r = await cdp.send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true })
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || 'eval err')
  return r.result.value
}

async function drag(cdp, from, to, steps = 14) {
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: from.x, y: from.y, button: 'none', buttons: 0 })
  await sleep(40)
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: from.x, y: from.y, button: 'left', buttons: 1, clickCount: 1 })
  for (let i = 1; i <= steps; i += 1) {
    const x = from.x + ((to.x - from.x) * i) / steps
    const y = from.y + ((to.y - from.y) * i) / steps
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'left', buttons: 1 })
    await sleep(18)
  }
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: to.x, y: to.y, button: 'left', buttons: 0, clickCount: 1 })
  await sleep(350)
}

const PTS = `(() => {
  const host = document.querySelector('.milkdown .ProseMirror') || document.querySelector('.ProseMirror')
  if (!host) return { error: 'no editor' }
  const paras = [...host.querySelectorAll(':scope > p')]
  const midOf = (el, ratio) => {
    const range = document.createRange()
    const tn = el.firstChild && el.firstChild.nodeType === 3 ? el.firstChild : el
    const len = tn.textContent ? tn.textContent.length : 0
    const at = Math.max(0, Math.min(len - 1, Math.floor(len * ratio)))
    range.setStart(tn, at)
    range.collapse(true)
    const r = range.getBoundingClientRect()
    if (!r || (!r.width && !r.height)) {
      const er = el.getBoundingClientRect()
      return { x: er.right - 6, y: er.top + er.height / 2 }
    }
    return { x: r.left + 1, y: r.top + r.height / 2 }
  }
  const blocks = [...host.querySelectorAll('.milkdown-code-block')]
  const lineAt = (b, idx) => {
    const lines = [...b.querySelectorAll('.cm-line')]
    if (lines.length) {
      const el = lines[Math.min(idx, lines.length - 1)]
      const r = el.getBoundingClientRect()
      return { x: r.left + Math.min(60, Math.max(10, r.width * 0.4)), y: r.top + r.height / 2 }
    }
    const r = b.getBoundingClientRect()
    return { x: r.left + 46, y: r.top + 30 }
  }
  return {
    paraCount: paras.length,
    paraTexts: paras.map((p) => p.textContent.slice(0, 12)),
    blockCount: blocks.length,
    hasLine: !!document.querySelector('.milkdown-code-block .cm-line'),
    p0: paras[0] ? midOf(paras[0], 0.2) : null,
    p0end: paras[0] ? midOf(paras[0], 0.7) : null,
    p1: paras[1] ? midOf(paras[1], 0.2) : null,
    p1end: paras[1] ? midOf(paras[1], 0.8) : null,
    p2: paras[2] ? midOf(paras[2], 0.2) : null,
    p3: paras[3] ? midOf(paras[3], 0.3) : null,
    b0l1: blocks[0] ? lineAt(blocks[0], 1) : null,
    b0l4: blocks[0] ? lineAt(blocks[0], 4) : null,
    b1l0: blocks[1] ? lineAt(blocks[1], 0) : null,
    b1l2: blocks[1] ? lineAt(blocks[1], 2) : null,
  }
})()`

const STATE = `(() => {
  const sel = document.getSelection()
  const blocks = [...document.querySelectorAll('.milkdown-code-block')]
  const info = (n) => {
    if (!n) return null
    const el = n.nodeType === 1 ? n : n.parentElement
    const block = el && el.closest('.milkdown-code-block')
    return {
      tag: el ? el.tagName + '.' + String(el.className).split(' ').slice(0, 2).join('.') : null,
      inBlock: block ? blocks.indexOf(block) : -1,
      text: n.nodeType === 3 ? n.textContent.slice(0, 20) : null,
    }
  }
  const pm = window.__weftView && window.__weftView.state && window.__weftView.state.selection
  return {
    selText: sel ? sel.toString().slice(0, 160) : '',
    selLen: sel ? sel.toString().length : 0,
    collapsed: sel ? sel.isCollapsed : true,
    anchor: info(sel && sel.anchorNode),
    focus: info(sel && sel.focusNode),
    rangeCount: sel ? sel.rangeCount : 0,
    blocks: blocks.map((b) => ({
      ce: b.querySelector('.cm-content')?.contentEditable,
      cm: !!b.querySelector('.cm-editor'),
      rangeSel: b.classList.contains('weft-range-sel'),
      selected: b.classList.contains('selected'),
      active: b.contains(document.activeElement),
    })),
    activeEl: document.activeElement ? document.activeElement.tagName + '.' + String(document.activeElement.className).slice(0, 40) : null,
    pm: pm ? { from: pm.from, to: pm.to, empty: pm.empty, type: pm.constructor.name, json: JSON.stringify(pm.toJSON()).slice(0, 80) } : null,
    docText: window.__weftView ? window.__weftView.state.doc.textContent.slice(0, 90) : '',
    copyText: (() => {
      const target = document.querySelector('.milkdown .ProseMirror')
      if (!target) return ''
      let captured = ''
      const e = new ClipboardEvent('copy', { bubbles: true, cancelable: true })
      Object.defineProperty(e, 'clipboardData', { value: { setData: (_t, v) => { captured = String(v) } } })
      target.dispatchEvent(e)
      return captured.slice(0, 160)
    })(),
  }
})()`

async function main() {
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
    const page = await waitTargets(40000)
    cdp = await connect(page.webSocketDebuggerUrl)
    await cdp.send('Runtime.enable')
    await cdp.send('Page.enable')
    let pts = null
    for (let i = 0; i < 80; i += 1) {
      await sleep(300)
      pts = await ev(cdp, PTS).catch(() => null)
      if (pts && pts.blockCount >= 1 && pts.paraCount >= 1 && pts.hasLine) break
    }
    await sleep(1200)
    console.log('PTS', JSON.stringify(pts))
    console.log('INIT', JSON.stringify(await ev(cdp, STATE)))
    console.log('HTML', JSON.stringify(await ev(cdp, "window.__weftView ? window.__weftView.state.doc.childCount : 'no-view'")));
    const scenario = process.argv[2] || 'cross1'
    const fresh = await ev(cdp, PTS)
    if (scenario === 'cross1') {
      console.log('-- drag p0 -> p1end (cross block 0)')
      await drag(cdp, fresh.p0, fresh.p1end)
      console.log('AFTER', JSON.stringify(await ev(cdp, STATE)))
    } else if (scenario === 'click') {
      console.log('-- click block0 line0')
      const f = await ev(cdp, PTS)
      await drag(cdp, f.b0l1, f.b0l1, 1)
      console.log('AFTER', JSON.stringify(await ev(cdp, STATE)))
    } else if (scenario === 'adjacent') {
      console.log('-- drag p1 -> p2 (cross block 1)')
      await drag(cdp, fresh.p1, fresh.p2)
      console.log('AFTER', JSON.stringify(await ev(cdp, STATE)))
    } else if (scenario === 'table') {
      console.log('-- drag p2 -> p3 (cross table)')
      await drag(cdp, fresh.p2, fresh.p3)
      console.log('AFTER', JSON.stringify(await ev(cdp, STATE)))
    } else if (scenario === 'type') {
      const f = await ev(cdp, PTS)
      await drag(cdp, f.b0l1, f.b0l1, 1)
      console.log('CLICKED', JSON.stringify(await ev(cdp, STATE)))
      await cdp.send('Input.insertText', { text: 'ZZ' })
      await sleep(400)
      console.log('AFTER TYPE', JSON.stringify(await ev(cdp, STATE)))
      console.log('DOC', JSON.stringify(await ev(cdp, 'window.__weftView.state.doc.textContent.slice(0, 120)')))
      const fresh2 = await ev(cdp, PTS)
      await drag(cdp, fresh2.p1, fresh2.p1, 1)
      await sleep(300)
      console.log('AFTER CLICK OUT', JSON.stringify(await ev(cdp, STATE)))
    } else if (scenario === 'innerdrag') {
      const f = await ev(cdp, PTS)
      await drag(cdp, f.b0l1, f.b0l1, 1)
      await sleep(200)
      const g = await ev(cdp, PTS)
      console.log('BLOCK PTS', JSON.stringify({ b0l1: g.b0l1, b0l4: g.b0l4 }))
      // 用真实坐标取两行：按块内 .cm-line 重新算
      const lines = await ev(cdp, "(()=>{const b=document.querySelectorAll('.milkdown-code-block')[0];return [...b.querySelectorAll('.cm-line')].map(l=>{const r=l.getBoundingClientRect();return {l:r.left,r:r.right,y:r.top+r.height/2}})})()")
      console.log('LINES', JSON.stringify(lines))
      if (lines.length >= 2) {
        await drag(cdp, { x: lines[0].l + 6, y: lines[0].y }, { x: lines[lines.length - 1].r - 6, y: lines[lines.length - 1].y })
        console.log('AFTER INNER DRAG', JSON.stringify(await ev(cdp, STATE)))
      }
    } else if (scenario === 'outdrag') {
      const f = await ev(cdp, PTS)
      await drag(cdp, f.b0l1, f.b0l1, 1)
      await sleep(200)
      const g = await ev(cdp, PTS)
      const lines = await ev(cdp, "(()=>{const b=document.querySelectorAll('.milkdown-code-block')[0];return [...b.querySelectorAll('.cm-line')].map(l=>{const r=l.getBoundingClientRect();return {l:r.left,r:r.right,y:r.top+r.height/2}})})()")
      if (lines.length >= 2) {
        await drag(cdp, { x: lines[0].l + 6, y: lines[0].y }, g.p1)
        console.log('AFTER OUT DRAG', JSON.stringify(await ev(cdp, STATE)))
      }
    } else if (scenario === 'toblock') {
      await drag(cdp, fresh.p0, fresh.b0l4)
      console.log('AFTER', JSON.stringify(await ev(cdp, STATE)))
    } else if (scenario === 'single') {
      await drag(cdp, fresh.p0, fresh.p0end)
      console.log('AFTER', JSON.stringify(await ev(cdp, STATE)))
    } else if (scenario === 'coldoutdrag') {
      const lines = await ev(cdp, "(()=>{const b=document.querySelectorAll('.milkdown-code-block')[0];return [...b.querySelectorAll('.cm-line')].map(l=>{const r=l.getBoundingClientRect();return {l:r.left,r:r.right,y:r.top+r.height/2}})})()")
      await drag(cdp, { x: lines[0].l + 6, y: lines[0].y }, fresh.p1)
      console.log('AFTER', JSON.stringify(await ev(cdp, STATE)))
    } else if (scenario === 'flicker') {
      const log = []
      const from = fresh.p0, to = fresh.p1end
      await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: from.x, y: from.y, button: 'left', buttons: 1, clickCount: 1 })
      for (let i = 1; i <= 18; i += 1) {
        const x = from.x + ((to.x - from.x) * i) / 18
        const y = from.y + ((to.y - from.y) * i) / 18
        await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'left', buttons: 1 })
        await sleep(16)
        log.push(await ev(cdp, "(()=>{const s=getSelection();return (s?s.toString().length:0)+':'+(document.querySelectorAll('.weft-range-sel').length)} )()"))
      }
      await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: to.x, y: to.y, button: 'left', buttons: 0, clickCount: 1 })
      await sleep(350)
      console.log('FLICKER', JSON.stringify(log))
      console.log('AFTER', JSON.stringify(await ev(cdp, STATE)))
    } else if (scenario === 'del') {
      await drag(cdp, fresh.p0, fresh.p1end)
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8, nativeVirtualKeyCode: 8 })
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8, nativeVirtualKeyCode: 8 })
      await sleep(400)
      console.log('AFTER DEL', JSON.stringify(await ev(cdp, STATE)))
    } else if (scenario === 'innerstatic') {
      const lines = await ev(cdp, "(()=>{const b=document.querySelectorAll('.milkdown-code-block')[0];return [...b.querySelectorAll('.cm-line')].map(l=>{const r=l.getBoundingClientRect();return {l:r.left,r:r.right,y:r.top+r.height/2}})})()")
      await drag(cdp, { x: lines[0].l + 6, y: lines[0].y }, { x: lines[lines.length - 1].r - 6, y: lines[lines.length - 1].y })
      console.log('AFTER', JSON.stringify(await ev(cdp, STATE)))
    } else if (scenario === 'visualedit') {
      let btn = null
      for (let i = 0; i < 40; i += 1) {
        btn = await ev(cdp, "!!document.querySelector('.weft-mermaid__bar [data-act=\"edit\"]')").catch(() => false)
        if (btn) break
        await sleep(150)
      }
      console.log('BTN', btn)
      console.log('BEFORE', JSON.stringify(await ev(cdp, STATE)))
      const clickRes = await ev(cdp, "(()=>{const b=document.querySelector('.weft-mermaid__bar [data-act=\"edit\"]'); if(!b) return 'no-btn'; b.click(); return 'clicked'})()")
      console.log('CLICK', clickRes)
      await sleep(600)
      console.log('AFTER', JSON.stringify(await ev(cdp, STATE)))
      console.log('FLAGS', JSON.stringify(await ev(cdp, "(()=>{const b=document.querySelector('.milkdown-code-block'); return {edit:b.dataset.weftVisualUserEdit, hostHidden: b.querySelector('.codemirror-host')?.classList.contains('hidden')}})()")))
    } else if (scenario === 'arrowdown') {
      const q = await ev(cdp, "(()=>{const p=document.querySelector('.milkdown .ProseMirror > p'); const r=p.getBoundingClientRect(); return {x:r.left+30,y:r.top+r.height/2}})()")
      await drag(cdp, q, q, 1)
      await sleep(200)
      for (let i = 0; i < 3; i += 1) {
        await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'ArrowDown', code: 'ArrowDown', windowsVirtualKeyCode: 40, nativeVirtualKeyCode: 40 })
        await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'ArrowDown', code: 'ArrowDown', windowsVirtualKeyCode: 40, nativeVirtualKeyCode: 40 })
        await sleep(250)
        console.log('STEP' + i, JSON.stringify(await ev(cdp, STATE)))
      }
    } else if (scenario === 'padclick') {
      const pad = await ev(cdp, "(()=>{const b=document.querySelectorAll('.milkdown-code-block')[0]; const r=b.getBoundingClientRect(); return {x:r.left+40,y:r.bottom-5}})()")
      console.log('ELEM', await ev(cdp, "(()=>{const e=document.elementFromPoint("+pad.x+","+pad.y+"); return e ? e.tagName+'.'+String(e.className).slice(0,60) : null})()"), JSON.stringify(pad))
      await drag(cdp, pad, pad, 1)
      await sleep(250)
      console.log('AFTER', JSON.stringify(await ev(cdp, STATE)))
    } else if (scenario === 'copytool') {
      const r = await ev(cdp, "(()=>{const b=document.querySelectorAll('.milkdown-code-block')[0]; const btn=b.querySelector('.copy-button'); if(!btn) return 'no-btn'; btn.click(); return 'clicked'})")
      await sleep(500)
      console.log('COPY', r, JSON.stringify(await ev(cdp, "(()=>{const b=document.querySelectorAll('.milkdown-code-block')[0]; return {isCopied:b.classList.contains('is-copied'), ce:b.querySelector('.cm-content').contentEditable, toast:document.querySelector('.toast')?.textContent?.slice(0,30)}})()")))
    } else if (scenario === 'adjacent2') {
      await drag(cdp, fresh.p0, fresh.p1)
      console.log('AFTER', JSON.stringify(await ev(cdp, STATE)))
    } else if (scenario === 'all') {
      for (const [name, from, to] of [
        ['cross1 p0->p1end', 'p0', 'p1end'],
        ['cross2 p1->p2', 'p1', 'p2'],
        ['table p2->p3', 'p2', 'p3'],
      ]) {
        await ev(cdp, `document.getSelection().removeAllRanges(); document.activeElement?.blur?.(); document.querySelector('.ProseMirror')?.focus(); window.scrollTo(0,0); 1`)
        await sleep(150)
        const fp = await ev(cdp, PTS)
        console.log('-- ' + name)
        await drag(cdp, fp[from], fp[to])
        console.log('AFTER', JSON.stringify(await ev(cdp, STATE)))
      }
    }
  } catch (err) {
    console.error('PROBE ERR', err.message)
    console.error(logs.join('').slice(-1500))
    process.exitCode = 2
  } finally {
    try { cdp?.close() } catch {}
    child.kill()
    await sleep(200)
    try { child.kill('SIGKILL') } catch {}
  }
}
main()
