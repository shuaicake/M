/**
 * 表格顶部滚出可视区后工具条隐藏 —— 真机滚动边界验证。
 *
 * 夹具：40 段正文 → 表格 → 20 段正文，打开即 WYSIWYG 模式，窗口约 1320x860。
 * 步骤（每次都用 CDP 真鼠标移动 + 点击表格单元格，再真滚 .editor-scroll）：
 *   1. 表格在下方、未到顶部隐藏线：工具条可见，位置贴着表格上沿
 *   2. 逐步滚到边界两侧：
 *        table.top - visibleTop = 40 → 38 - 34 = 4 … 仍在 visibleTop+4 边界上（可见）
 *        table.top - visibleTop = 37 → 3 < 4（隐藏）
 *      记录临界值是否符合 `box.top - 34 < visibleTop + 4`
 *   3. 表头滚出顶部、表格仍有下半截在视口内：工具条隐藏
 *   4. 表格整体滚出顶部：工具条隐藏
 *   5. 滚回边界以下：工具条恢复显示
 */
const { spawn, execFileSync } = require('node:child_process')
const path = require('node:path')
const fs = require('node:fs')
const os = require('node:os')

const ROOT = 'C:/Users/Administrator/Desktop/code/M'
const EXE = path.join(ROOT, 'release', 'win-unpacked', 'm.exe')
const FIXTURE = path.join(os.tmpdir(), 'weft-tablebar-fixture')
const PROFILE = path.join(os.tmpdir(), 'weft-tablebar-probe')
const PORT = 9355
const MD = path.join(FIXTURE, '表格滚动测试.md')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function prepare() {
  fs.rmSync(FIXTURE, { recursive: true, force: true })
  fs.rmSync(PROFILE, { recursive: true, force: true })
  fs.mkdirSync(FIXTURE, { recursive: true })
  const before = []
  for (let i = 1; i <= 40; i += 1) before.push(`第 ${i} 段：工具条滚动边界测试的正文内容，用来把表格顶到首屏之下。\n`)
  const after = []
  for (let i = 1; i <= 24; i += 1) after.push(`表后第 ${i} 段：让表格能够继续向上滚出视口，同时页面底部仍有很长可滚空间。\n`)
  const md = [
    '# 表格工具条滚动测试',
    '',
    ...before,
    '| 列一 | 列二 | 列三 |',
    '| --- | --- | --- |',
    '| A1 | B1 | C1 |',
    '| A2 | B2 | C2 |',
    '| A3 | B3 | C3 |',
    '| A4 | B4 | C4 |',
    '| A5 | B5 | C5 |',
    '| A6 | B6 | C6 |',
    '',
    ...after,
  ].join('\n')
  fs.writeFileSync(MD, md, 'utf8')
  fs.mkdirSync(PROFILE, { recursive: true })
  fs.writeFileSync(
    path.join(PROFILE, 'settings.json'),
    JSON.stringify(
      {
        sidebarOpen: false,
        sidebarTab: 'files',
        lastFolder: FIXTURE,
        recentFiles: [MD],
        welcomed: true,
        editorMode: 'wysiwyg',
        theme: 'dark',
      },
      null,
      2
    ),
    'utf8'
  )
}

function killTree(pid) {
  try {
    execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
  } catch {
    /* ignore */
  }
}

async function waitTargets(t) {
  const t0 = Date.now()
  while (Date.now() - t0 < t) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json()
      const page = list.find((x) => x.type === 'page' && !x.url.startsWith('devtools'))
      if (page) return page
    } catch {
      /* not ready */
    }
    await sleep(120)
  }
  throw new Error('devtools not ready')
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
            setTimeout(() => pending.has(mid) && (pending.delete(mid), rej(new Error(`${method} timeout`))), 8000)
          })
        },
        close: () => ws.close(),
      })
    ws.onerror = () => reject(new Error('ws error'))
    ws.onmessage = (ev) => {
      const m = JSON.parse(ev.data)
      if (!m.id || !pending.has(m.id)) return
      const { res, rej } = pending.get(m.id)
      pending.delete(m.id)
      m.error ? rej(new Error(m.error.message)) : res(m.result)
    }
  })
}

async function ev(cdp, expr) {
  const r = await cdp.send('Runtime.evaluate', { expression: expr, returnByValue: true })
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || 'eval err')
  return r.result.value
}

async function mouseMove(cdp, x, y) {
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none', buttons: 0 })
}

async function clickAt(cdp, x, y) {
  await mouseMove(cdp, x, y)
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 })
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 1 })
}

const stateExpr = `(() => {
  const sc = document.querySelector('.editor-scroll')
  const table = [...document.querySelectorAll('table.children')].find((t) => t.getBoundingClientRect().height > 0) || document.querySelector('table.children')
  const bar = document.querySelector('.weft-table-bar')
  if (!sc || !table) return { error: 'no scroller/table', hasSc: !!sc, hasTable: !!table }
  const scRect = sc.getBoundingClientRect()
  const box = table.getBoundingClientRect()
  const barRect = bar ? bar.getBoundingClientRect() : null
  return {
    scrollTop: Math.round(sc.scrollTop),
    scrollMax: Math.round(sc.scrollHeight - sc.clientHeight),
    visibleTop: Math.round(scRect.top),
    visibleBottom: Math.round(scRect.bottom),
    tableTop: Math.round(box.top),
    tableTopExact: Number(box.top.toFixed(2)),
    visibleTopExact: Number(scRect.top.toFixed(2)),
    tableBottom: Math.round(box.bottom),
    delta: Math.round(box.top - scRect.top),
    deltaExact: Number((box.top - scRect.top).toFixed(2)),
    bar: !!bar,
    barTop: barRect ? Math.round(barRect.top) : null,
    barLeft: barRect ? Math.round(barRect.left) : null,
    barWidth: barRect ? Math.round(barRect.width) : null,
    tableLeft: Math.round(box.left),
    tableWidth: Math.round(box.width),
  }
})()`

let primary = null
let cdp = null
;(async () => {
  setTimeout(() => {
    console.error('watchdog timeout')
    if (primary?.pid) killTree(primary.pid)
    process.exit(3)
  }, 50000)
  prepare()
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  primary = spawn(EXE, [`--user-data-dir=${PROFILE}`, `--remote-debugging-port=${PORT}`], {
    cwd: ROOT,
    env,
    stdio: 'ignore',
  })
  try {
    const page = await waitTargets(25000)
    cdp = await connect(page.webSocketDebuggerUrl)
    await cdp.send('Runtime.enable')
    let ready = false
    for (let i = 0; i < 120; i += 1) {
      ready = await ev(
        cdp,
        `!!([...document.querySelectorAll('table.children')].find((t) => t.getBoundingClientRect().height > 0) || document.querySelector('table.children')) && !!document.querySelector('.editor-scroll')`
      ).catch(() => false)
      if (ready) break
      await sleep(150)
    }
    if (!ready) { console.log('DEBUG title=', await ev(cdp, 'document.title'), 'tabs=', JSON.stringify(await ev(cdp, "[...document.querySelectorAll('[data-doc-path]')].map(e=>e.getAttribute('data-doc-path'))")), 'html=', (await ev(cdp, 'document.body.innerText.slice(0,300)'))); throw new Error('table not ready') }
    await sleep(500)

    // 先滚到表格整体在视口下方偏中位置
    await ev(cdp, `(() => { const sc = document.querySelector('.editor-scroll'); const t = ([...document.querySelectorAll('table.children')].find((t) => t.getBoundingClientRect().height > 0) || document.querySelector('table.children')); sc.scrollTop = 0; sc.scrollTop += t.getBoundingClientRect().top - sc.getBoundingClientRect().top - 260 })()`)
    await sleep(250)
    // 找到表格首行单元格位置
    const cell = await ev(
      cdp,
      `(() => {
        const t = ([...document.querySelectorAll('table.children')].find((t) => t.getBoundingClientRect().height > 0) || document.querySelector('table.children'))
        const td = t.querySelector('td, th')
        const r = td.getBoundingClientRect()
        return { x: r.left + r.width / 2, y: r.top + r.height / 2 }
      })()`
    )
    await clickAt(cdp, cell.x, cell.y)
    await sleep(250)
    let s = await ev(cdp, stateExpr)
    console.log('[1] 表格在视口中部:', JSON.stringify(s))

    const pass1 = s.bar && Math.abs(s.barTop - (s.tableTop - 34)) <= 1 && Math.abs(s.barLeft - s.tableLeft) <= 1
    console.log('    判定:', pass1 ? 'PASS（工具条显示，视觉上贴表格上沿上方 34px、左端对齐）' : 'FAIL')

    // 表头滚到接近顶部隐藏边界：delta 从 40 往下试到 36，记录临界
    const results = []
    for (const target of [60, 42, 40, 39, 38, 37, 36, 30, 10, -30, -120, -600]) {
      await ev(
        cdp,
        `(() => {
          const sc = document.querySelector('.editor-scroll')
          const t = ([...document.querySelectorAll('table.children')].find((t) => t.getBoundingClientRect().height > 0) || document.querySelector('table.children'))
          const delta = t.getBoundingClientRect().top - sc.getBoundingClientRect().top
          sc.scrollTop += delta - (${target})
        })()`
      )
      await sleep(140)
      const st = await ev(cdp, stateExpr)
      results.push({ target, delta: st.delta, deltaExact: st.deltaExact, bar: st.bar, tableTop: st.tableTop, tableTopExact: st.tableTopExact, tableBottom: st.tableBottom, visibleTop: st.visibleTop, visibleTopExact: st.visibleTopExact, visibleBottom: st.visibleBottom })
    }
    console.log('[2] 边界扫描:', JSON.stringify(results, null, 0))
    // 规则：delta - 34 < 4 即 delta < 38 隐藏；delta >= 38 显示（前提是表格与视口有交集）
    let boundaryOk = true
    for (const r of results) {
      const tableInView = r.tableBottom > r.visibleTop + 1 && r.tableTop < r.visibleBottom - 1
      const expected = tableInView && (r.tableTopExact - 34 >= r.visibleTopExact + 4)
      if (r.bar !== expected) {
        boundaryOk = false
        console.log('    边界不符:', JSON.stringify(r), 'expected bar =', expected)
      }
    }
    console.log('    判定:', boundaryOk ? 'PASS（临界值 delta=38 两侧切换正确）' : 'FAIL')

    // 滚回中部：工具条恢复
    await ev(
      cdp,
      `(() => {
        const sc = document.querySelector('.editor-scroll')
        const t = ([...document.querySelectorAll('table.children')].find((t) => t.getBoundingClientRect().height > 0) || document.querySelector('table.children'))
        sc.scrollTop += (t.getBoundingClientRect().top - sc.getBoundingClientRect().top) - 200
      })()`
    )
    await sleep(200)
    s = await ev(cdp, stateExpr)
    console.log('[3] 滚回中部:', JSON.stringify(s))
    console.log('    判定:', s.bar ? 'PASS（工具条恢复显示）' : 'FAIL')

    // 表格表头滚出顶部但下半截可见：delta 约 -20
    await ev(
      cdp,
      `(() => {
        const sc = document.querySelector('.editor-scroll')
        const t = ([...document.querySelectorAll('table.children')].find((t) => t.getBoundingClientRect().height > 0) || document.querySelector('table.children'))
        sc.scrollTop += (t.getBoundingClientRect().top - sc.getBoundingClientRect().top) + 20
      })()`
    )
    await sleep(200)
    s = await ev(cdp, stateExpr)
    console.log('[4] 表头滚出顶部、下半截可见:', JSON.stringify(s))
    console.log('    判定:', !s.bar && s.tableBottom > s.visibleTop ? 'PASS（表格仍可见但工具条隐藏）' : 'FAIL')

    // 整张表滚出顶部
    await ev(
      cdp,
      `(() => {
        const sc = document.querySelector('.editor-scroll')
        const t = ([...document.querySelectorAll('table.children')].find((t) => t.getBoundingClientRect().height > 0) || document.querySelector('table.children'))
        sc.scrollTop += (t.getBoundingClientRect().bottom - sc.getBoundingClientRect().top) + 40
      })()`
    )
    await sleep(200)
    s = await ev(cdp, stateExpr)
    console.log('[5] 整张表滚出顶部:', JSON.stringify(s))
    console.log('    判定:', !s.bar && s.tableBottom <= s.visibleTop + 1 ? 'PASS（工具条隐藏）' : 'FAIL')
  } catch (e) {
    console.error('probe failed:', e.message)
  } finally {
    try {
      cdp?.close()
    } catch {
      /* ignore */
    }
    if (primary?.pid) killTree(primary.pid)
  }
  process.exit(0)
})()
