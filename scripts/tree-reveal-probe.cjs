/**
 * 「点标签 → 侧栏文件树展开到该文件」端到端验证。
 *
 * 夹具：临时目录里放三层嵌套（root/doc/000项目关键/000系统部署.md），
 * 文件树只预读两层，深层目录是 shallow —— 用来验证逐层补读 + 展开 + 滚动高亮。
 *
 * 覆盖三条：
 *   B  侧栏收起时点标签：不自动打开侧栏，只切换文档
 *   C  侧栏开着、停在「大纲」时点标签：切回「文件」并展开定位到深层文件
 *   附带：文件夹行 is-open、行滚动进视口、is-flash 出现
 */
const { spawn } = require('node:child_process')
const path = require('node:path')
const fs = require('node:fs')
const os = require('node:os')

const ROOT = 'C:/Users/Administrator/Desktop/code/M'
const EXE = path.join(ROOT, 'release', 'win-unpacked', 'm.exe')
const FIXTURE = path.join(os.tmpdir(), 'weft-reveal-fixture')
const PROFILE = path.join(os.tmpdir(), 'weft-reveal-probe')
const PORT = 9345
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const DEEP = path.join(FIXTURE, 'doc', '000项目关键', '000系统部署.md')
const ROOT_FILE = path.join(FIXTURE, '另一篇.md')

function prepare() {
  fs.rmSync(FIXTURE, { recursive: true, force: true })
  fs.rmSync(PROFILE, { recursive: true, force: true })
  fs.mkdirSync(path.dirname(DEEP), { recursive: true })
  fs.writeFileSync(DEEP, '# 000系统部署\n\n三层嵌套里的文件。\n', 'utf8')
  fs.writeFileSync(ROOT_FILE, '# 另一篇\n\n根目录下的文件。\n', 'utf8')
  fs.mkdirSync(PROFILE, { recursive: true })
  fs.writeFileSync(
    path.join(PROFILE, 'settings.json'),
    JSON.stringify(
      {
        sidebarOpen: true,
        sidebarTab: 'files',
        lastFolder: FIXTURE,
        recentFiles: [DEEP],
        welcomed: true,
      },
      null,
      2
    ),
    'utf8'
  )
}

async function waitTargets(t) {
  const t0 = Date.now()
  while (Date.now() - t0 < t) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json()
      const page = list.find((x) => x.type === 'page' && !x.url.startsWith('devtools'))
      if (page) return page
    } catch {
      /* 端口还没起来 */
    }
    await sleep(300)
  }
  throw new Error('devtools 未就绪')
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
            setTimeout(() => pending.has(mid) && (pending.delete(mid), rej(new Error('timeout'))), 15000)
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
  const r = await cdp.send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true })
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || expr)
  return r.result.value
}

/** 真实鼠标点击（CDP 要带 buttons，否则部分区域不生效） */
async function clickAt(cdp, x, y) {
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 })
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 1 })
}

async function clickSel(cdp, selector) {
  const rect = await ev(
    cdp,
    `(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return null; const r = el.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 } })()`
  )
  if (!rect) throw new Error(`找不到元素: ${selector}`)
  await clickAt(cdp, rect.x, rect.y)
}

async function clickData(cdp, attr, value) {
  const expr = `(() => {
    const el = [...document.querySelectorAll('[${attr}]')].find((e) => e.getAttribute(${JSON.stringify(attr)}) === ${JSON.stringify(value)})
    if (!el) return null
    const r = el.getBoundingClientRect()
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 }
  })()`
  const rect = await ev(cdp, expr)
  if (!rect) throw new Error(`找不到 [${attr}]=${value}`)
  await clickAt(cdp, rect.x, rect.y)
}

async function waitFor(cdp, expr, timeout = 4000) {
  const t0 = Date.now()
  while (Date.now() - t0 < timeout) {
    const v = await ev(cdp, expr).catch(() => null)
    if (v) return v
    await sleep(60)
  }
  return null
}

const stateExpr = `(() => {
  const rows = [...document.querySelectorAll('[data-tree-path]')]
  const deep = rows.find((r) => r.dataset.treePath.toLowerCase() === ${JSON.stringify(DEEP.toLowerCase())})
  const sidebar = document.querySelector('.sidebar')
  const activeTab = document.querySelector('.tab.is-active')
  const activeTabBtn = document.querySelector('.sidebar__seg button.is-active')
  return {
    sidebarOpen: !!sidebar,
    sidebarTab: activeTabBtn ? activeTabBtn.textContent.trim() : null,
    activeTab: activeTab ? activeTab.dataset.docPath : null,
    deepRow: !!deep,
    deepActive: deep ? deep.classList.contains('is-active') : false,
    deepFlash: deep ? deep.classList.contains('is-flash') : false,
    openDirs: rows.filter((r) => r.classList.contains('is-dir') && r.querySelector('.tree-row__chevron.is-open')).map((r) => r.dataset.treePath.split(/[\\\\/]/).pop()),
    visible: deep && sidebar ? (() => { const a = deep.getBoundingClientRect(); const b = sidebar.getBoundingClientRect(); return a.top >= b.top && a.bottom <= b.bottom })() : null,
  }
})()`

;(async () => {
  prepare()
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  const child = spawn(EXE, [`--user-data-dir=${PROFILE}`, `--remote-debugging-port=${PORT}`], {
    cwd: ROOT,
    env,
    stdio: 'ignore',
  })
  let cdp
  try {
    const page = await waitTargets(90000)
    cdp = await connect(page.webSocketDebuggerUrl)
    await cdp.send('Runtime.enable')

    const ready = await waitFor(
      cdp,
      `!!document.querySelector('.tab.is-active') && document.querySelectorAll('[data-tree-path]').length > 0`,
      15000
    )
    if (!ready) throw new Error('启动后标签/文件树未就绪')
    await sleep(300)
    console.log('启动后:', JSON.stringify(await ev(cdp, stateExpr)))

    // ---- B：侧栏收起时点标签：不弹开侧栏，但文件树在后台展开到该文件 ----
    // 先在树里点根目录文件把它打开
    await clickData(cdp, 'data-tree-path', ROOT_FILE)
    const opened = await waitFor(
      cdp,
      `[...document.querySelectorAll('[data-doc-path]')].some((e) => e.getAttribute('data-doc-path') === ${JSON.stringify(ROOT_FILE)})`,
      4000
    )
    console.log('打开根目录文件标签:', opened ? 'OK' : '失败')
    // 收起侧栏
    await clickSel(cdp, '.rail__btn[title*="侧栏"]')
    const closed = await waitFor(cdp, `!document.querySelector('.sidebar')`, 2000)
    console.log('侧栏已收起:', closed ? 'OK' : '失败')
    // 点深层文件的标签
    await clickData(cdp, 'data-doc-path', DEEP)
    await sleep(700)
    const afterB = await ev(cdp, stateExpr)
    console.log('B 侧栏收起时点标签:', JSON.stringify(afterB))
    console.log('  B 判定:', !afterB.sidebarOpen && afterB.activeTab === DEEP ? 'PASS（侧栏未被强行打开）' : 'FAIL')

    // 重新打开侧栏：树应当已经展开到深层文件（不需要再点一次标签，也不是一层层补展开）
    await clickSel(cdp, '.rail__btn[title*="侧栏"]')
    await waitFor(cdp, `!!document.querySelector('.sidebar')`, 2000)
    await sleep(120)
    const reopened = await ev(cdp, stateExpr)
    console.log('  重开侧栏后:', JSON.stringify(reopened))
    const syncPass =
      reopened.deepRow &&
      reopened.deepActive &&
      reopened.openDirs.includes('doc') &&
      reopened.openDirs.includes('000项目关键')
    console.log('  展开同步判定:', syncPass ? 'PASS（树已展开到目标文件）' : 'FAIL')

    // ---- C：侧栏开着、停在「大纲」时点标签 → 切回「文件」并展开到深层文件 ----
    await ev(
      cdp,
      `(() => { const btn = [...document.querySelectorAll('.sidebar__seg button')].find((b) => b.textContent.trim() === '大纲'); if (btn) btn.click(); return !!btn })()`
    )
    await waitFor(cdp, `document.querySelector('.sidebar__seg button.is-active')?.textContent.trim() === '大纲'`, 2000)
    console.log('切到大纲:', JSON.stringify((await ev(cdp, stateExpr)).sidebarTab))

    const t0 = Date.now()
    await clickData(cdp, 'data-doc-path', DEEP)
    let final = null
    let sawFlash = false
    const deadline = Date.now() + 6000
    while (Date.now() < deadline) {
      const s = await ev(cdp, stateExpr)
      if (s.deepFlash) sawFlash = true
      if (s.deepRow && s.deepActive && s.sidebarTab === '文件') {
        final = s
        if (sawFlash) break
      }
      await sleep(80)
    }
    const elapsed = Date.now() - t0
    console.log('C 点标签后:', JSON.stringify(final), `耗时≈${elapsed}ms flash=${sawFlash}`)
    const pass =
      !!final &&
      final.sidebarOpen &&
      final.sidebarTab === '文件' &&
      final.deepRow &&
      final.deepActive &&
      final.openDirs.includes('doc') &&
      final.openDirs.includes('000项目关键') &&
      final.visible === true &&
      sawFlash
    console.log('  C 判定:', pass ? 'PASS（切回文件 + 逐层展开 + 滚动可见 + 高亮闪烁）' : 'FAIL')
  } catch (error) {
    console.error('探针失败:', error.message)
  } finally {
    try {
      cdp?.close()
    } catch {
      /* ignore */
    }
    try {
      child.kill()
    } catch {
      /* ignore */
    }
    await sleep(300)
    try {
      child.kill('SIGKILL')
    } catch {
      /* ignore */
    }
  }
  process.exit(0)
})()
