/**
 * 在线直链视频 + 图注编辑端到端探针（真实 Electron + CDP）：
 * - 本地起一个支持 Range 的 HTTP 服务，模拟在线直链（不发 CORS 头，验证不依赖 CORS 也能播）
 * - 验证：CSP 放行、远程按钮（复制链接 / 浏览器打开）、播放与拖动进度条（Range seek）
 * - 验证：图注（`![名字](路径)` 里的名字）可在编辑态点击修改、写回 Markdown、Esc 取消、阅读态只读
 * - 验证：坏链接的错误态与按钮
 * 用法：node scripts/remote-video-probe.cjs
 */
const { spawn } = require('node:child_process')
const http = require('node:http')
const path = require('node:path')
const fs = require('node:fs')
const os = require('node:os')

const ROOT = path.resolve(__dirname, '..')
const OUT = path.join(__dirname, '.diag-out')
const FIXTURE = path.join(OUT, 'remote-fixture.md')
const VIDEO = path.join(__dirname, 'fixtures', 'video-probe.mp4')
const PORT = 9358
const HTTP_PORT = 9359
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const mime = 'video/mp4'

fs.mkdirSync(OUT, { recursive: true })

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1')
  if (url.pathname !== '/video.mp4') {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' })
    res.end('not found')
    return
  }
  const stat = fs.statSync(VIDEO)
  const range = req.headers.range
  if (range) {
    const match = /bytes=(\d*)-(\d*)/.exec(range)
    const start = match && match[1] ? Number(match[1]) : 0
    const end = match && match[2] ? Math.min(Number(match[2]), stat.size - 1) : stat.size - 1
    if (start > end || start >= stat.size) {
      res.writeHead(416, { 'Content-Range': `bytes */${stat.size}` })
      res.end()
      return
    }
    res.writeHead(206, {
      'Content-Type': mime,
      'Accept-Ranges': 'bytes',
      'Content-Range': `bytes ${start}-${end}/${stat.size}`,
      'Content-Length': end - start + 1,
    })
    fs.createReadStream(VIDEO, { start, end }).pipe(res)
    return
  }
  res.writeHead(200, { 'Content-Type': mime, 'Accept-Ranges': 'bytes', 'Content-Length': stat.size })
  fs.createReadStream(VIDEO).pipe(res)
})

const VIDEO_URL = `http://127.0.0.1:${HTTP_PORT}/video.mp4`
const BROKEN_URL = `http://127.0.0.1:${HTTP_PORT}/broken.mp4`

fs.writeFileSync(
  FIXTURE,
  [
    '# 在线视频测试',
    '',
    '第一段说明文字：',
    '',
    `![在线演示](${VIDEO_URL})`,
    '',
    '中间段落：点这里输入文字，光标应该老老实实待在段落里。',
    '',
    `![坏链接](${BROKEN_URL})`,
    '',
    '结尾段落。',
    '',
  ].join('\n'),
  'utf8'
)

async function waitTargets(t) {
  const t0 = Date.now()
  while (Date.now() - t0 < t) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json()
      const page = list.find((x) => x.type === 'page' && !x.url.startsWith('devtools'))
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
    const client = {
      send(method, params) {
        const mid = ++id
        ws.send(JSON.stringify({ id: mid, method, params }))
        return new Promise((res, rej) => {
          pending.set(mid, { res, rej })
          setTimeout(() => pending.has(mid) && (pending.delete(mid), rej(new Error(`timeout ${method}`))), 20000)
        })
      },
      close: () => ws.close(),
    }
    ws.onopen = () => resolve(client)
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

async function evaluate(cdp, expression) {
  const result = await cdp.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })
  if (result.exceptionDetails) throw new Error(result.exceptionDetails.text + ' ' + (result.exceptionDetails.exception?.description || ''))
  return result.result.value
}

async function shot(cdp, name) {
  const r = await cdp.send('Page.captureScreenshot', { format: 'png' })
  fs.writeFileSync(path.join(OUT, name), Buffer.from(r.data, 'base64'))
}

async function mouse(cdp, type, x, y, extra = {}) {
  await cdp.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1, ...extra })
}

async function click(cdp, x, y) {
  await mouse(cdp, 'mouseMoved', x, y, { button: 'none', clickCount: 0 })
  await sleep(60)
  await mouse(cdp, 'mousePressed', x, y)
  await mouse(cdp, 'mouseReleased', x, y)
}

const press = async (cdp, key, code, vk, text, modifiers = 0) => {
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key, code, text, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, modifiers })
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, modifiers })
}

const SNAP = `(() => {
  const box = (el) => { const r = el.getBoundingClientRect(); return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) } }
  const hosts = Array.from(document.querySelectorAll('.weft-embed-video-host')).map((host) => {
    const frame = host.querySelector('.weft-embed-video__frame')
    const v = host.querySelector('video')
    const tools = host.querySelector('.weft-embed-video__tools')
    const cap = host.querySelector('.weft-embed-video__caption, .weft-embed-video__caption-btn')
    const err = host.querySelector('.vp__error')
    const errBtns = err ? Array.from(err.querySelectorAll('.vp__btn')).map((b) => b.textContent.trim()) : []
    const fb = frame ? frame.getBoundingClientRect() : null
    const ar = v && v.videoWidth ? v.videoWidth / v.videoHeight : 0
    return {
      host: box(host),
      frame: frame ? box(frame) : null,
      ratioErr: fb && v && v.videoWidth ? Number(Math.abs(fb.width / fb.height - ar).toFixed(4)) : null,
      src: v ? v.getAttribute('src') : null,
      readyState: v ? v.readyState : null,
      duration: v ? Number((v.duration || 0).toFixed(2)) : null,
      videoSize: v ? [v.videoWidth, v.videoHeight] : null,
      paused: v ? v.paused : null,
      controls: v ? v.controls : null,
      tools: tools ? tools.textContent.trim() : null,
      toolBtns: tools ? Array.from(tools.querySelectorAll('button')).map((b) => b.getAttribute('title') || b.textContent.trim()) : [],
      caption: cap ? { tag: cap.tagName, cls: cap.className, text: cap.textContent.trim(), opacity: getComputedStyle(cap).opacity } : null,
      input: host.querySelector('.weft-embed-video__md-input') ? true : false,
      error: err ? { detail: err.querySelector('.vp__error-detail')?.textContent.trim(), path: err.querySelector('.vp__error-path')?.textContent.trim(), buttons: errBtns } : null,
    }
  })
  const pm = document.querySelector('.ProseMirror')
  return { viewport: [innerWidth, innerHeight], pm: pm ? box(pm) : null, hosts, overflowX: document.documentElement.scrollWidth - innerWidth }
})()`

async function main() {
  await new Promise((resolve) => server.listen(HTTP_PORT, '127.0.0.1', resolve))
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'm-remote-probe-'))
  const electron = path.join(ROOT, 'node_modules', 'electron', 'dist', 'electron.exe')
  const childEnv = { ...process.env }
  delete childEnv.ELECTRON_RUN_AS_NODE
  delete childEnv.NODE_OPTIONS
  const child = spawn(electron, [ROOT, `--remote-debugging-port=${PORT}`, `--user-data-dir=${profile}`, FIXTURE], { stdio: 'ignore', env: childEnv })
  const setMode = async (cdp, label) => {
    await evaluate(cdp, `(() => { const b = Array.from(document.querySelectorAll('.statusbar .segmented button')).find((x) => x.textContent.trim() === ${JSON.stringify(label)}); if (b) b.click(); return !!b })()`)
    await sleep(1500)
  }
  try {
    const page = await waitTargets(30000)
    const cdp = await connect(page.webSocketDebuggerUrl)
    await cdp.send('Runtime.enable')
    await cdp.send('Page.enable')
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false })
    for (let i = 0; i < 80; i++) {
      const ok = await evaluate(cdp, `(() => { const v = document.querySelector('.weft-embed-video video'); return !!v && v.readyState >= 2 && document.querySelectorAll('.weft-embed-video .vp').length === 2 })()`)
      if (ok) break
      await sleep(300)
    }
    await sleep(1200)

    console.log('EDIT', JSON.stringify(await evaluate(cdp, SNAP)))
    await shot(cdp, 'remote-edit.png')

    const centerHost = async (idx) => {
      await evaluate(cdp, `(() => { const host = document.querySelectorAll('.weft-embed-video-host')[${idx}]; if (host) host.scrollIntoView({ block: 'center' }); return 1 })()`)
      await sleep(350)
    }
    const cap = (idx) => `(() => { const host = document.querySelectorAll('.weft-embed-video-host')[${idx}]; const b = host.querySelector('.weft-embed-video__caption-btn'); const r = b.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2, text: b.textContent.trim(), tag: b.tagName } })()`

    // 播放
    await centerHost(0)
    const playBtn = await evaluate(cdp, `(() => { const host = document.querySelectorAll('.weft-embed-video-host')[0]; const r = host.querySelector('.vp__ibtn--play').getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 } })()`)
    await click(cdp, playBtn.x, playBtn.y)
    await sleep(900)
    let st = await evaluate(cdp, `(() => { const v = document.querySelectorAll('.weft-embed-video-host')[0].querySelector('video'); return { paused: v.paused, t: Number(v.currentTime.toFixed(2)), duration: Number(v.duration.toFixed(2)) } })()`)
    console.log('PLAY', JSON.stringify(st))

    // 进度条：点 60% 处，验证 Range seek（点完立刻测，避免把播放推进的时间算进去）
    const prog = await evaluate(cdp, `(() => { const host = document.querySelectorAll('.weft-embed-video-host')[0]; const r = host.querySelector('.vp__progress').getBoundingClientRect(); return { x: r.left + r.width * 0.6, y: r.top + r.height / 2, w: r.width, hit: (() => { const el = document.elementFromPoint(r.left + r.width * 0.6, r.top + r.height / 2); return el ? (el.className && el.className.baseVal === undefined ? el.className : el.tagName) : null })() } })()`)
    await click(cdp, prog.x, prog.y)
    await sleep(140)
    st = await evaluate(cdp, `(() => { const v = document.querySelectorAll('.weft-embed-video-host')[0].querySelector('video'); return { paused: v.paused, t: Number(v.currentTime.toFixed(2)), duration: Number(v.duration.toFixed(2)), target60: Number((v.duration * 0.6).toFixed(2)), ratio: Number((v.currentTime / v.duration).toFixed(3)) } })()`)
    console.log('SEEK', JSON.stringify({ prog, st }))

    // 图注编辑：点图注 → 全选改成「在线视频新名字」→ 回车保存
    await centerHost(0)
    const capPos = await evaluate(cdp, cap(0))
    await click(cdp, capPos.x, capPos.y)
    await sleep(350)
    const editOpen = await evaluate(cdp, `(() => { const host = document.querySelectorAll('.weft-embed-video-host')[0]; const input = host.querySelector('.weft-embed-video__md-input.is-caption'); return { open: !!input, focused: !!input && document.activeElement === input, value: input ? input.value : null, inputs: host.querySelectorAll('.weft-embed-video__md-input').length, fullscreen: !!document.fullscreenElement } })()`)
    console.log('CAPTION_OPEN', JSON.stringify({ capPos, editOpen }))
    if (!editOpen.open) throw new Error('图注输入框没有打开')
    await shot(cdp, 'remote-caption-editing.png')
    await evaluate(cdp, `(() => { const input = document.querySelector('.weft-embed-video__md-input.is-caption'); input.setSelectionRange(0, input.value.length); return 1 })()`)
    await cdp.send('Input.insertText', { text: '在线视频新名字' })
    await sleep(200)
    await press(cdp, 'Enter', 'Enter', 13, '\r')
    await sleep(500)
    const capAfter = await evaluate(cdp, `(() => { const host = document.querySelectorAll('.weft-embed-video-host')[0]; const cap = host.querySelector('.weft-embed-video__caption-btn'); const v = host.querySelector('video'); return { tag: cap.tagName, text: cap.textContent.trim(), input: !!host.querySelector('.weft-embed-video__md-input'), paused: v.paused, fullscreen: !!document.fullscreenElement } })()`)
    console.log('CAPTION_SAVED', JSON.stringify(capAfter))
    let savedOk = false
    for (let i = 0; i < 25; i++) {
      const text = fs.readFileSync(FIXTURE, 'utf8')
      if (text.includes(`![在线视频新名字](${VIDEO_URL})`)) { savedOk = true; break }
      await sleep(250)
    }
    console.log('CAPTION_FILE', JSON.stringify({ savedOk, line: fs.readFileSync(FIXTURE, 'utf8').split('\n').find((l) => l.includes('video.mp4')) }))

    // Esc 取消：不应改动图注和文件；顺便验证在输入框里按 f 不触发全屏 / 暂停
    await centerHost(0)
    const capPos2 = await evaluate(cdp, cap(0))
    await click(cdp, capPos2.x, capPos2.y)
    await sleep(300)
    await press(cdp, 'f', 'KeyF', 70, 'f')
    await sleep(250)
    const whileTyping = await evaluate(cdp, `(() => { const host = document.querySelectorAll('.weft-embed-video-host')[0]; const input = host.querySelector('.weft-embed-video__md-input.is-caption'); const v = host.querySelector('video'); return { inputValue: input ? input.value : null, fullscreen: !!document.fullscreenElement, paused: v.paused } })()`)
    if (whileTyping.inputValue == null) throw new Error('第二次图注输入框没有打开')
    await evaluate(cdp, `(() => { const input = document.querySelector('.weft-embed-video__md-input.is-caption'); input.setSelectionRange(0, input.value.length); return 1 })()`)
    await cdp.send('Input.insertText', { text: '临时改的名字' })
    await press(cdp, 'Escape', 'Escape', 27, '')
    await sleep(600)
    const capAfterEsc = await evaluate(cdp, `(() => { const host = document.querySelectorAll('.weft-embed-video-host')[0]; const cap = host.querySelector('.weft-embed-video__caption-btn'); return { tag: cap.tagName, text: cap.textContent.trim(), input: !!host.querySelector('.weft-embed-video__md-input') } })()`)
    console.log('CAPTION_ESC', JSON.stringify({ whileTyping, capAfterEsc, fileHasTemp: fs.readFileSync(FIXTURE, 'utf8').includes('临时改的名字') }))

    // 清空图注：应写回 ![](url)（不写 1.00），占位提示出现；再恢复名字
    await centerHost(0)
    const capPos3 = await evaluate(cdp, cap(0))
    await click(cdp, capPos3.x, capPos3.y)
    await sleep(300)
    await evaluate(cdp, `(() => { const input = document.querySelector('.weft-embed-video__md-input.is-caption'); input.setSelectionRange(0, input.value.length); return 1 })()`)
    await press(cdp, 'Backspace', 'Backspace', 8, '')
    await press(cdp, 'Enter', 'Enter', 13, '\r')
    await sleep(500)
    const capCleared = await evaluate(cdp, `(() => { const host = document.querySelectorAll('.weft-embed-video-host')[0]; const b = host.querySelector('.weft-embed-video__caption-btn'); return { tag: b.tagName, text: b.textContent.trim(), cls: b.className } })()`)
    let emptyOk = false
    for (let i = 0; i < 25; i++) {
      const text = fs.readFileSync(FIXTURE, 'utf8')
      if (text.includes(`![](${VIDEO_URL})`)) { emptyOk = true; break }
      await sleep(250)
    }
    console.log('CAPTION_EMPTY', JSON.stringify({ capCleared, emptyOk, line: fs.readFileSync(FIXTURE, 'utf8').split('\n').find((l) => l.includes('video.mp4')) }))
    await centerHost(0)
    const capPos4 = await evaluate(cdp, cap(0))
    await click(cdp, capPos4.x, capPos4.y)
    await sleep(300)
    await cdp.send('Input.insertText', { text: '在线视频新名字' })
    await press(cdp, 'Enter', 'Enter', 13, '\r')
    await sleep(500)
    let restored = false
    for (let i = 0; i < 25; i++) {
      if (fs.readFileSync(FIXTURE, 'utf8').includes(`![在线视频新名字](${VIDEO_URL})`)) { restored = true; break }
      await sleep(250)
    }
    console.log('CAPTION_RESTORED', JSON.stringify({ restored, text: await evaluate(cdp, `document.querySelectorAll('.weft-embed-video-host')[0].querySelector('.weft-embed-video__caption-btn').textContent.trim()`) }))

    // 正文输入不影响远程视频
    await centerHost(0)
    const para = await evaluate(cdp, `(() => { const p = Array.from(document.querySelectorAll('.ProseMirror p')).find((el) => el.textContent.startsWith('中间段落')); p.scrollIntoView({ block: 'center' }); const r = p.getBoundingClientRect(); return { x: r.right - 10, y: r.y + r.height / 2 } })()`)
    await sleep(250)
    const para2 = await evaluate(cdp, `(() => { const p = Array.from(document.querySelectorAll('.ProseMirror p')).find((el) => el.textContent.startsWith('中间段落')); const r = p.getBoundingClientRect(); return { x: r.right - 10, y: r.y + r.height / 2 } })()`)
    await click(cdp, para2.x, para2.y)
    await sleep(250)
    await cdp.send('Input.insertText', { text: 'xy' })
    await sleep(300)
    const typed = await evaluate(cdp, `(() => { const p = Array.from(document.querySelectorAll('.ProseMirror p')).find((el) => el.textContent.startsWith('中间段落')); const host = document.querySelectorAll('.weft-embed-video-host')[0]; const v = host.querySelector('video'); const sel = window.getSelection(); let inPara = false; let n = sel.anchorNode; while (n) { if (n === p) { inPara = true; break } n = n.parentNode } return { paraEndsWith: p.textContent.slice(-4), inPara, paused: v.paused, hosts: document.querySelectorAll('.weft-embed-video-host').length } })()`)
    console.log('TYPE', JSON.stringify(typed))

    // 坏链接错误态
    const broken = await evaluate(cdp, `(() => { const host = document.querySelectorAll('.weft-embed-video-host')[1]; const err = host.querySelector('.vp__error'); const v = host.querySelector('video'); return { hasError: !!err, detail: err ? err.querySelector('.vp__error-detail')?.textContent.trim() : null, path: err ? err.querySelector('.vp__error-path')?.textContent.trim() : null, buttons: err ? Array.from(err.querySelectorAll('.vp__btn')).map((b) => b.textContent.trim()) : [], tools: host.querySelector('.weft-embed-video__tools')?.textContent.trim(), videoSrc: v ? v.getAttribute('src') : null } })()`)
    console.log('BROKEN', JSON.stringify(broken))
    await shot(cdp, 'remote-edit-broken.png')

    // 阅读态：图注只读，在线按钮仍在
    await setMode(cdp, '阅读')
    const read = await evaluate(cdp, SNAP)
    console.log('READ', JSON.stringify({ hosts: read.hosts.map((h) => ({ caption: h.caption, input: h.input, tools: h.tools, toolBtns: h.toolBtns, paused: h.paused, error: h.error ? { detail: h.error.detail, buttons: h.error.buttons } : null })), overflowX: read.overflowX }))
    await shot(cdp, 'remote-read.png')

    await cdp.close()
  } finally {
    child.kill()
    await sleep(500)
    try { fs.rmSync(profile, { recursive: true, force: true }) } catch {}
    server.close()
  }
}

main().then(() => process.exit(0)).catch((e) => { console.error('PROBE_FAIL', e); server.close(); process.exit(1) })
