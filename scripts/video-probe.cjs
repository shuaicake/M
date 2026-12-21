/**
 * 独立视频播放器端到端探针（真实 Electron + CDP）：
 * 验证进度条点击 / 悬停气泡、倍速菜单锚定、设置 / 快捷键弹层不溢出、缩放、音量竖条、宽屏等。
 * 用法：node scripts/video-probe.cjs [video-path]
 */
const { spawn } = require('node:child_process')
const path = require('node:path')
const fs = require('node:fs')
const os = require('node:os')

const ROOT = path.resolve(__dirname, '..')
const TARGET = path.resolve(process.argv[2] || path.join(ROOT, '..', '001.mp4'))
const OUT = path.join(__dirname, '.diag-out')
const PORT = 9348
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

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
  if (result.exceptionDetails) {
    throw new Error(result.exceptionDetails.text + ' ' + (result.exceptionDetails.exception?.description || ''))
  }
  return result.result.value
}

async function shot(cdp, name) {
  fs.mkdirSync(OUT, { recursive: true })
  const r = await cdp.send('Page.captureScreenshot', { format: 'png' })
  fs.writeFileSync(path.join(OUT, name), Buffer.from(r.data, 'base64'))
}

async function mouse(cdp, type, x, y, extra = {}) {
  await cdp.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1, ...extra })
}

async function main() {
  fs.mkdirSync(OUT, { recursive: true })
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'm-video-probe-'))
  const electron = path.join(ROOT, 'node_modules', 'electron', 'dist', 'electron.exe')
  const childEnv = { ...process.env }
  delete childEnv.ELECTRON_RUN_AS_NODE
  delete childEnv.NODE_OPTIONS
  const child = spawn(electron, [ROOT, `--remote-debugging-port=${PORT}`, `--user-data-dir=${profile}`, TARGET], {
    stdio: 'ignore',
    env: childEnv,
  })
  const press = async (cdp, key, code, vk, text) => {
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key, code, text, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk })
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk })
  }
  try {
    const page = await waitTargets(30000)
    const cdp = await connect(page.webSocketDebuggerUrl)
    await cdp.send('Runtime.enable')
    await cdp.send('Page.enable')
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false })

    let ready = false
    for (let i = 0; i < 60; i++) {
      ready = await evaluate(cdp, `(() => { const v = document.querySelector('.video-viewer .vp video'); return !!(v && document.querySelector('.video-viewer .vp__bar')) })()`)
      if (ready) break
      await sleep(400)
    }
    if (!ready) throw new Error('视频播放器没有出现')
    await sleep(2000)

    // 1) 基础状态
    const base = await evaluate(cdp, `(async () => {
      const root = document.querySelector('.video-viewer .vp');
      const v = root.querySelector('video');
      const seekable = v.seekable.length ? [v.seekable.start(0), v.seekable.end(0)] : null;
      const range = await fetch(v.src, { headers: { Range: 'bytes=0-15' } }).then((r) => r.status).catch(() => 'ERR');
      return {
        ready: v.readyState, duration: Math.round(v.duration * 100) / 100, size: [v.videoWidth, v.videoHeight], seekable,
        nativeControls: v.controls, spinner: !!document.querySelector('.vp__spinner'),
        range, buttons: Array.from(root.querySelectorAll('.vp__ibtn')).map((b) => b.getAttribute('aria-label')),
        barPad: getComputedStyle(root.querySelector('.vp__bar')).padding,
        overflow: { scrollW: document.documentElement.scrollWidth, innerW: innerWidth },
      };
    })()`)
    console.log('BASE', JSON.stringify(base))

    // 2) 进度条：悬停时间气泡 + 真实鼠标点击到 60%
    const progRect = await evaluate(cdp, `(() => { const r = document.querySelector('.vp__progress').getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height } })()`)
    const clickX = progRect.x + progRect.w * 0.6
    const clickY = progRect.y + progRect.h / 2
    await mouse(cdp, 'mouseMoved', clickX, clickY)
    await sleep(200)
    const hover = await evaluate(cdp, `(() => { const tip = document.querySelector('.vp__progress-tip'); if (!tip) return null; const r = tip.getBoundingClientRect(); const p = document.querySelector('.vp__progress').getBoundingClientRect(); return { text: tip.textContent, left: Math.round(r.left), right: Math.round(r.right), tipTop: Math.round(r.top), progTop: Math.round(p.top), inBounds: r.left >= p.left - 31 && r.right <= p.right + 31 } })()`)
    await mouse(cdp, 'mousePressed', clickX, clickY)
    await mouse(cdp, 'mouseReleased', clickX, clickY)
    await sleep(600)
    const seek = await evaluate(cdp, `(() => { const v = document.querySelector('.video-viewer .vp video'); const d = document.querySelector('.vp__progress').getBoundingClientRect(); return { t: Math.round(v.currentTime * 100) / 100, duration: Math.round(v.duration * 100) / 100, expected: Math.round(v.duration * 0.6 * 100) / 100, playIcon: document.querySelector('.vp__ibtn--play').getAttribute('aria-label'), paused: v.paused, tipLeftAt60: Math.round(d.left + d.width * 0.6) } })()`)
    console.log('PROGRESS', JSON.stringify({ hover, seek }))

    // 3) 倍速菜单锚定
    const rateRes = await evaluate(cdp, `(async () => {
      const btn = document.querySelector('.vp__tbtn');
      btn.click();
      await new Promise((r) => setTimeout(r, 180));
      const menu = document.querySelector('.vp-pop--rate .vp-menu');
      const br = btn.getBoundingClientRect(); const mr = menu.getBoundingClientRect();
      const items = Array.from(menu.querySelectorAll('.vp-menu__item')).map((b) => b.textContent.trim());
      const progTop = document.querySelector('.vp__progress').getBoundingClientRect().top;
      const anchored = mr.bottom <= progTop - 4 && Math.abs(mr.right - br.right) < 2 && mr.left >= 8 && mr.right <= innerWidth - 8;
      return { items, br: { top: Math.round(br.top), right: Math.round(br.right) }, mr: { left: Math.round(mr.left), right: Math.round(mr.right), top: Math.round(mr.top), bottom: Math.round(mr.bottom) }, anchored };
    })()`)
    await shot(cdp, 'p2-rate-menu.png')
    const twoRes = await evaluate(cdp, `(async () => {
      const menu = document.querySelector('.vp-pop--rate .vp-menu');
      const two = Array.from(menu.querySelectorAll('.vp-menu__item')).find((b) => b.textContent.trim().startsWith('2.0×'));
      two.click();
      await new Promise((r) => setTimeout(r, 150));
      const v = document.querySelector('.video-viewer .vp video');
      return { rate: v.playbackRate, btn: document.querySelector('.vp__tbtn').textContent, menuGone: !document.querySelector('.vp-pop--rate') };
    })()`)
    console.log('RATE', JSON.stringify({ rateRes, twoRes }))

    // 4) 设置弹层锚定 + 内部项
    const setRes = await evaluate(cdp, `(async () => {
      const btn = document.querySelector('[aria-label="设置"]');
      btn.click();
      await new Promise((r) => setTimeout(r, 180));
      const menu = document.querySelector('.vp-pop--setting .vp-menu');
      const br = btn.getBoundingClientRect(); const mr = menu.getBoundingClientRect();
      const items = Array.from(menu.querySelectorAll('.vp-menu__item')).map((b) => b.textContent.trim());
      const progTop = document.querySelector('.vp__progress').getBoundingClientRect().top;
      const anchored = mr.bottom <= progTop - 4 && Math.abs(mr.right - br.right) < 2 && mr.left >= 8 && mr.right <= innerWidth - 8 && mr.top >= 8;
      return { items, anchored, box: [Math.round(mr.left), Math.round(mr.top), Math.round(mr.right), Math.round(mr.bottom)] };
    })()`)
    await shot(cdp, 'p2-setting-menu.png')
    await press(cdp, 'Escape', 'Escape', 27)
    await sleep(150)
    const escClose = await evaluate(cdp, `!document.querySelector('.vp-pop')`)
    console.log('SETTING', JSON.stringify({ setRes, escClose }))

    // 5) 快捷键面板 + 键盘缩放
    await evaluate(cdp, `document.querySelector('.video-viewer .vp').focus()`)
    await press(cdp, '?', 'Slash', 191, '?')
    await sleep(200)
    const help = await evaluate(cdp, `(() => { const p = document.querySelector('.vp-pop--shortcuts .vp-menu'); if (!p) return null; const r = p.getBoundingClientRect(); return { rows: p.querySelectorAll('.vp-shortcut').length, inViewport: r.left >= 8 && r.right <= innerWidth - 8 && r.top >= 8 && r.bottom <= innerHeight - 8, box: [Math.round(r.left), Math.round(r.top), Math.round(r.right), Math.round(r.bottom)] } })()`)
    await shot(cdp, 'p2-shortcuts.png')
    await press(cdp, '?', 'Slash', 191, '?')
    await sleep(120)
    await press(cdp, 'z', 'KeyZ', 90, 'z')
    await sleep(250)
    const zoomIn = await evaluate(cdp, `({ transform: document.querySelector('.vp__frame').style.transform, chip: document.querySelector('.vp__chip')?.textContent || null })`)
    await press(cdp, 'x', 'KeyX', 88, 'x')
    await sleep(250)
    const zoomOut = await evaluate(cdp, `document.querySelector('.vp__frame').style.transform || 'none'`)
    console.log('KEYS', JSON.stringify({ help, zoomIn, zoomOut }))

    // 6) 音量竖条：悬停展开、点击 30%
    const volBtn = await evaluate(cdp, `(() => { const b = document.querySelector('.vp__volume .vp__ibtn').getBoundingClientRect(); return { x: b.x + b.width / 2, y: b.y + b.height / 2 } })()`)
    await mouse(cdp, 'mouseMoved', volBtn.x, volBtn.y)
    await sleep(300)
    const volPop = await evaluate(cdp, `(() => { const pop = document.querySelector('.vp__vol-panel'); const cs = getComputedStyle(document.querySelector('.vp__vol-pop')); const r = pop.getBoundingClientRect(); return { opacity: cs.opacity, visibility: cs.visibility, box: [Math.round(r.left), Math.round(r.top), Math.round(r.right), Math.round(r.bottom)], radius: getComputedStyle(pop).borderTopLeftRadius } })()`)
    await shot(cdp, 'p2-volume.png')
    const slider = await evaluate(cdp, `(() => { const r = document.querySelector('.vp__vol-slider').getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y, h: r.height } })()`)
    await mouse(cdp, 'mousePressed', slider.x, slider.y + slider.h * 0.7)
    await mouse(cdp, 'mouseReleased', slider.x, slider.y + slider.h * 0.7)
    await sleep(200)
    const volRes = await evaluate(cdp, `({ volume: document.querySelector('.video-viewer .vp video').volume, muted: document.querySelector('.video-viewer .vp video').muted, pct: document.querySelector('.vp__vol-pct').textContent })`)
    await mouse(cdp, 'mouseMoved', progRect.x + progRect.w / 2, 30)
    console.log('VOLUME', JSON.stringify({ volPop, volRes }))

    // 7) 宽屏切换
    await evaluate(cdp, `document.querySelector('[aria-label="宽屏"]').click()`)
    await sleep(300)
    const wide = await evaluate(cdp, `(() => { const r = document.querySelector('.video-viewer .vp').getBoundingClientRect(); const bar = document.querySelector('.vp__bar').getBoundingClientRect(); const prog = document.querySelector('.vp__progress').getBoundingClientRect(); return { box: [Math.round(r.width), Math.round(r.height)], isWide: document.querySelector('.video-viewer .vp').classList.contains('is-wide'), barBottom: Math.round(bar.bottom), progBottom: Math.round(prog.bottom), rowBottom: Math.round(document.querySelector('.vp__row').getBoundingClientRect().bottom), innerH: innerHeight } })()`)
    await shot(cdp, 'p2-wide.png')
    await evaluate(cdp, `document.querySelector('[aria-label="宽屏"]').click()`)
    console.log('WIDE', JSON.stringify(wide))

    await cdp.close()
  } finally {
    child.kill()
    await sleep(500)
    try { fs.rmSync(profile, { recursive: true, force: true }) } catch {}
  }
}

main().then(() => process.exit(0)).catch((e) => { console.error('PROBE_FAIL', e); process.exit(1) })
