/**
 * 单实例下「双击 .md」打开耗时测量：
 *   主实例已启动 → 启动第二个 m.exe <文件>（模拟文件关联双击）→
 *   量从 spawn 到主实例里出现该文件标签的墙钟时间。
 * 同时输出第二进程退出耗时，区分「第二进程冷启动」和「主实例渲染/打开」两段。
 *
 * 用法：node scripts/second-open-probe.cjs [--hidden]
 *   --hidden 先关主窗口（收进托盘），模拟「后台驻留时双击 .md」
 */
const { spawn, execFileSync } = require('node:child_process')
const path = require('node:path')
const fs = require('node:fs')
const os = require('node:os')

const ROOT = 'C:/Users/Administrator/Desktop/code/M'
const EXE = path.join(ROOT, 'release', 'win-unpacked', 'm.exe')
const FIXTURE = path.join(os.tmpdir(), 'weft-second2-fixture')
const PROFILE = path.join(os.tmpdir(), 'weft-second2-profile')
const PORT = 9351
const TARGET = path.join(FIXTURE, 'second-open-target.md')
const HIDDEN = process.argv.includes('--hidden')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const log = (...args) => console.log(`[${Date.now() % 100000}]`, ...args)

function prepare() {
  fs.rmSync(FIXTURE, { recursive: true, force: true })
  fs.rmSync(PROFILE, { recursive: true, force: true })
  fs.mkdirSync(path.join(FIXTURE, 'sub', 'deep'), { recursive: true })
  fs.writeFileSync(TARGET, `# 第二实例打开测试\n\n第一次打开 ${Date.now()}\n`, 'utf8')
  for (let i = 0; i < 30; i += 1) {
    fs.writeFileSync(path.join(FIXTURE, `note-${i}.md`), `# note ${i}\n`, 'utf8')
  }
  fs.mkdirSync(PROFILE, { recursive: true })
  fs.writeFileSync(
    path.join(PROFILE, 'settings.json'),
    JSON.stringify({ sidebarOpen: true, sidebarTab: 'files', welcomed: true, lastFolder: FIXTURE }, null, 2),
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
    await sleep(100)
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
            setTimeout(() => pending.has(mid) && (pending.delete(mid), rej(new Error('timeout'))), 3000)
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

let primary = null
let cdp = null
let finished = false
;(async () => {
  setTimeout(() => {
    if (finished) return
    console.error('watchdog timeout')
    if (primary?.pid) killTree(primary.pid)
    process.exit(3)
  }, 45000)
  prepare()
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  primary = spawn(EXE, [`--user-data-dir=${PROFILE}`, `--remote-debugging-port=${PORT}`], {
    cwd: ROOT,
    env,
    stdio: 'ignore',
  })
  try {
    log('spawned primary', primary.pid)
    const page = await waitTargets(25000)
    log('devtools ready')
    cdp = await connect(page.webSocketDebuggerUrl)
    await cdp.send('Runtime.enable')
    for (let i = 0; i < 80; i += 1) {
      const ok = await ev(cdp, `!!document.querySelector('.app-shell')`).catch(() => false)
      if (ok) break
      await sleep(150)
    }
    log('app shell ready')
    if (HIDDEN) {
      // 与标题栏关闭按钮同一条路径：window:close → win.close() → preventDefault 后 hide 到托盘
      await ev(cdp, 'window.weft.window.close().catch(() => {})').catch(() => {})
      await sleep(1200)
      let listed = ''
      try {
        const l = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json()
        listed = l.map((x) => `${x.type}:${x.title}`).join(',')
      } catch {
        /* ignore */
      }
      log('window closed (hidden to tray), targets:', listed || '(none)')
    } else {
      await sleep(600)
    }

    const t0 = Date.now()
    const second = spawn(EXE, [`--user-data-dir=${PROFILE}`, TARGET], { cwd: ROOT, env, stdio: 'ignore' })
    let secondExitAt = null
    second.on('exit', () => {
      secondExitAt = Date.now() - t0
    })
    // 窗口收进托盘后旧页面目标会从 /json/list 消失，showMain 后再出现，
    // 所以不能一直拿旧 ws 去轮询 —— 按列表里的新 ws 重连。
    let liveCdp = cdp
    let liveUrl = page.webSocketDebuggerUrl
    let seenAt = null
    let reconnectAt = null
    for (let i = 0; i < 200; i += 1) {
      let target = null
      try {
        const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json()
        target = list.find((x) => x.type === 'page' && !x.url.startsWith('devtools'))
      } catch {
        /* devtools 可能还没恢复 */
      }
      if (target && target.webSocketDebuggerUrl !== liveUrl) {
        try {
          liveUrl = target.webSocketDebuggerUrl
          liveCdp = await connect(liveUrl)
          await liveCdp.send('Runtime.enable')
          if (reconnectAt == null) reconnectAt = Date.now() - t0
        } catch {
          /* 页面还在初始化 */
        }
      }
      const has = target
        ? await ev(
            liveCdp,
            `[...document.querySelectorAll('[data-doc-path]')].some((e) => e.getAttribute('data-doc-path') === ${JSON.stringify(TARGET)})`
          ).catch(() => false)
        : false
      if (has) {
        seenAt = Date.now() - t0
        break
      }
      await sleep(30)
    }
    await sleep(300)
    console.log(JSON.stringify({ hidden: HIDDEN, secondExitMs: secondExitAt, targetBackMs: reconnectAt, tabVisibleMs: seenAt }))
    finished = true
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
