/**
 * 六点手柄跟随手感探针：隐藏窗口 + CDP 真实指针，采样手柄的 top 轨迹。
 * 判定标准：跨块时 top 是一串连续中间值（过渡在跑），而不是 200ms 一跳一格。
 * 不显示窗口、不抢焦点、独立 userData。
 */
const { spawn } = require('node:child_process')
const path = require('node:path')
const fs = require('node:fs')
const os = require('node:os')

const ROOT = path.resolve(__dirname, '..')
const MD = path.join(__dirname, 'fixtures', 'handle-test.md')
const PROFILE = path.join(os.tmpdir(), 'weft-handle-probe')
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
    let eventHandler = null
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
          eventHandler = fn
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
      if (msg.method && eventHandler) eventHandler(msg)
    }
  })
}

async function evaluate(cdp, expression) {
  const r = await cdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || 'evaluate 失败')
  return r.result.value
}

const move = async (cdp, x, y) => {
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none', buttons: 0 })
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
  child.stdout.on('data', () => {})
  child.stderr.on('data', () => {})

  let cdp
  try {
    const page = await waitTargets(40000)
    cdp = await connect(page.webSocketDebuggerUrl)
    await cdp.send('Runtime.enable')
    await cdp.send('Page.enable')
    // 隐藏窗口默认几乎不出帧，指针事件会被合并丢帧；开 screencast 逼它持续渲染
    cdp.onEvent((msg) => {
      if (msg.method === 'Page.screencastFrame') {
        void cdp
          .send('Page.screencastFrameAck', { sessionId: msg.params.sessionId })
          .catch(() => {})
      }
    })
    await cdp.send('Page.startScreencast', { format: 'jpeg', quality: 30, everyNthFrame: 1 })

    let ready = null
    for (let i = 0; i < 60; i += 1) {
      await sleep(500)
      ready = await evaluate(
        cdp,
        `(() => { const h = document.querySelector('.milkdown .ProseMirror'); return h ? { ok: true, handles: document.querySelectorAll('.milkdown-block-handle').length } : null })()`
      )
      if (ready?.ok && ready.handles > 0) break
    }
    console.log('编辑器:', JSON.stringify(ready))

    const box = await evaluate(
      cdp,
      `(() => { const r = document.querySelector('.milkdown .ProseMirror').getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom } })()`
    )
    const x = box.left + (box.right - box.left) * 0.5

    const sample = async (ms) => {
      const out = []
      const t0 = Date.now()
      while (Date.now() - t0 < ms) {
        const v = await evaluate(
          cdp,
          `(() => {
            const all = [...document.querySelectorAll('.milkdown-block-handle')]
            return {
              n: all.length,
              show: all.map((h) => h.dataset.show || '-').join(','),
              top: all.map((h) => parseFloat(getComputedStyle(h).top)).join(','),
              y: window.__lastY ?? null,
            }
          })()`
        )
        out.push({ t: Date.now() - t0, ...(v || { top: null }) })
        await sleep(16)
      }
      return out
    }

    // 起点：第一段
    await move(cdp, x, box.top + 60)
    await sleep(400)
    const start = await evaluate(
      cdp,
      `(() => { const h = document.querySelector('.milkdown-block-handle[data-show="true"]'); if (!h) return null; return { top: parseFloat(getComputedStyle(h).top), show: h.dataset.show, tr: getComputedStyle(h).transitionProperty, dur: getComputedStyle(h).transitionDuration } })()`
    )
    console.log('起始手柄:', JSON.stringify(start))

    // 连续下移，跨过标题、列表、表格
    const from = box.top + 60
    const to = box.top + 320
    const steps = 26
    const traces = []
    const sampling = sample(1400)
    for (let i = 1; i <= steps; i += 1) {
      await move(cdp, x, from + ((to - from) * i) / steps)
      await sleep(18)
    }
    const trace = await sampling
    traces.push(...trace)

    console.log('样本(前12):', JSON.stringify(traces.slice(0, 12)))
    const tops = traces
      .map((p) => (typeof p.top === 'string' ? Number(p.top.split(',')[0]) : p.top))
      .filter((v) => typeof v === 'number' && !Number.isNaN(v))
    const distinct = new Set(tops.map((v) => Math.round(v))).size
    let maxStep = 0
    for (let i = 1; i < tops.length; i += 1) maxStep = Math.max(maxStep, Math.abs(tops[i] - tops[i - 1]))
    console.log('采样点数:', tops.length, '不同高度:', distinct, '单帧最大位移:', maxStep.toFixed(1))
    console.log('样式:', JSON.stringify(traces.find((p) => p.tr) || null))
    console.log('轨迹:', tops.map((v) => v.toFixed(0)).join(' '))

    await cdp.send('Page.stopScreencast').catch(() => {})
  } finally {
    try {
      cdp?.close()
    } catch {}
    child.kill()
    await sleep(400)
    try {
      fs.rmSync(PROFILE, { recursive: true, force: true })
    } catch {}
  }
}

main().then(
  () => process.exit(0),
  (err) => {
    console.error(err)
    process.exit(1)
  }
)
