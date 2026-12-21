/**
 * Markdown 内嵌视频端到端探针（真实 Electron + CDP）：
 * 验证编辑 / 阅读两态一致、无原生 controls、无左右黑边（比例精确）、按钮常显、
 * 点击播放不挪正文光标、正文打字不触发播放器快捷键、在播放器中打开；
 * 以及行内 Markdown 编辑：`![名字](链接)` 原位编辑、回车保存 / Esc 取消、统一撤销重做、
 * 编辑中点画面保存、单编辑器互斥、长名字单行省略不抖、特殊字符（[] / 空格 / 括号）转义保真。
 * 用法：node scripts/embed-probe.cjs
 */
const { spawn } = require('node:child_process')
const path = require('node:path')
const fs = require('node:fs')
const os = require('node:os')

const ROOT = path.resolve(__dirname, '..')
const OUT = path.join(__dirname, '.diag-out')
const FIXTURE = path.join(OUT, 'embed-fixture.md')
const VIDEO = path.join(__dirname, 'fixtures', 'video-probe.mp4').replace(/\\/g, '/')
const PORT = 9354
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

fs.mkdirSync(OUT, { recursive: true })
fs.writeFileSync(
  FIXTURE,
  [
    '# 内嵌视频测试',
    '',
    '第一段说明文字，视频在下面：',
    '',
    `![演示视频](${VIDEO})`,
    '',
    '中间段落：点这里输入文字，光标应该老老实实待在段落里。',
    '',
    `![第二个视频](${VIDEO})`,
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
  await sleep(50)
  await mouse(cdp, 'mousePressed', x, y)
  await mouse(cdp, 'mouseReleased', x, y)
}

const press = async (cdp, key, code, vk, text, modifiers = 0) => {
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key, code, text, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, modifiers })
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, modifiers })
}
const CTRL_Z = (cdp) => press(cdp, 'z', 'KeyZ', 90, '', 2)
const CTRL_SHIFT_Z = (cdp) => press(cdp, 'Z', 'KeyZ', 90, '', 10)

/** 等焦点稳定落到播发器 .vp 上（保存后异步重排可能短暂掉到 body，有保护窗口补回） */
async function settleFocusOnPlayer(cdp, ms = 2500) {
  const t0 = Date.now()
  let current = ''
  while (Date.now() - t0 < ms) {
    current = await evaluate(cdp, `document.activeElement && (document.activeElement.className || document.activeElement.tagName)`)
    if (String(current).includes('vp')) return current
    await sleep(80)
  }
  return current
}

/** 选中行内某个输入框的全部内容并替换为 text（真实键入，触发 onChange / 宽度伸缩） */
async function replaceField(cdp, field, text) {
  const sel = field === 'caption' ? '.weft-embed-video__md-input.is-caption' : '.weft-embed-video__md-input.is-src'
  const ok = await evaluate(cdp, `(() => { const i = document.querySelector(${JSON.stringify(sel)}); if (!i) return false; i.focus(); i.setSelectionRange(0, i.value.length); return true })()`)
  if (!ok) throw new Error(`输入框不存在：${field}`)
  await cdp.send('Input.insertText', { text })
  await sleep(120)
}

/** 等文件里出现指定片段 */
async function waitFile(substr, ms = 6000) {
  const t0 = Date.now()
  while (Date.now() - t0 < ms) {
    if (fs.readFileSync(FIXTURE, 'utf8').includes(substr)) return true
    await sleep(150)
  }
  return false
}

const assert = (cond, msg) => {
  if (!cond) throw new Error('ASSERT ' + msg)
}

const SNAP = `(() => {
  const box = (el) => { const r = el.getBoundingClientRect(); return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) } }
  const frames = Array.from(document.querySelectorAll('.weft-embed-video__frame'))
  const blocks = Array.from(document.querySelectorAll('.weft-embed-video-host')).map((host) => {
    const frame = host.querySelector('.weft-embed-video__frame')
    const vp = host.querySelector('.vp')
    const v = host.querySelector('video')
    const tools = host.querySelector('.weft-embed-video__tools')
    const fb = frame ? frame.getBoundingClientRect() : null
    const vb = vp ? vp.getBoundingClientRect() : null
    const vv = v ? v.getBoundingClientRect() : null
    const ar = v && v.videoWidth ? v.videoWidth / v.videoHeight : 0
    return {
      host: box(host), frame: frame ? box(frame) : null, vp: vp ? box(vp) : null, videoEl: v ? box(v) : null,
      intrinsic: v ? [v.videoWidth, v.videoHeight] : null,
      ratioErr: fb && v && v.videoWidth ? Math.abs(fb.width / fb.height - ar) : null,
      fillErr: fb && vv ? Math.abs(fb.width - vv.width) + Math.abs(fb.height - vv.height) : null,
      controls: v ? v.controls : null, autoNative: v ? v.hasAttribute('controls') : null,
      tools: tools ? { opacity: getComputedStyle(tools).opacity, text: tools.textContent.trim(), box: box(tools) } : null,
      buttons: vp ? Array.from(vp.querySelectorAll('.vp__ibtn')).map((b) => b.getAttribute('aria-label')) : [],
      hasBar: !!(vp && vp.querySelector('.vp__bar')),
      paused: v ? v.paused : null,
    }
  })
  const pm = document.querySelector('.ProseMirror')
  const hosts = Array.from(document.querySelectorAll('.weft-embed-video-host'))
  const firstHostBottom = hosts.length ? hosts[0].getBoundingClientRect().bottom : 0
  return {
    viewport: [innerWidth, innerHeight],
    pm: pm ? box(pm) : null,
    pmContentW: pm ? pm.clientWidth - parseFloat(getComputedStyle(pm).paddingLeft) - parseFloat(getComputedStyle(pm).paddingRight) : null,
    legacyVideoWidgets: document.querySelectorAll('.weft-video').length,
    hiddenBlocks: Array.from(document.querySelectorAll('.milkdown-image-block.weft-video-block')).map((el) => getComputedStyle(el).display),
    hosts: hosts.length,
    frames: frames.length,
    blocks,
    bodyOverflowX: document.documentElement.scrollWidth - innerWidth,
    firstHostBottom,
  }
})()`

async function main() {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'm-embed-probe-'))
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
    for (let i = 0; i < 60; i++) {
      const ok = await evaluate(cdp, `document.querySelectorAll('.weft-embed-video .vp').length === 2`)
      if (ok) break
      await sleep(400)
    }
    await sleep(2200)
    const edit = await evaluate(cdp, SNAP)
    console.log('EDIT', JSON.stringify(edit))
    await shot(cdp, 'embed-edit-1440.png')

    // 真实鼠标点播放按钮
    const playBtn = await evaluate(cdp, `(() => { const r = document.querySelector('.weft-embed-video .vp__ibtn--play').getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 } })()`)
    await mouse(cdp, 'mousePressed', playBtn.x, playBtn.y)
    await mouse(cdp, 'mouseReleased', playBtn.x, playBtn.y)
    await sleep(700)
    const playRes = await evaluate(cdp, `(() => { const v = document.querySelector('.weft-embed-video video'); const sel = window.getSelection(); return { paused: v.paused, t: Math.round(v.currentTime * 100) / 100, activeTag: document.activeElement && document.activeElement.tagName, activeCls: document.activeElement && document.activeElement.className, selAnchor: sel.anchorNode ? (sel.anchorNode.nodeType === 1 ? sel.anchorNode.className : sel.anchorNode.parentElement && sel.anchorNode.parentElement.className) : null, inHost: !!(document.activeElement && document.activeElement.closest && document.activeElement.closest('.weft-embed-video-host')) } })()`)
    console.log('PLAY', JSON.stringify(playRes))

    // 点中间段落末尾并打字：确认光标在段落里、打字不触发播放器快捷键（f 不全屏，空格不暂停）
    const para = await evaluate(cdp, `(() => { const ps = Array.from(document.querySelectorAll('.ProseMirror p')); const p = ps.find((el) => el.textContent.startsWith('中间段落')); const r = p.getBoundingClientRect(); return { x: r.right - 10, y: r.y + r.height / 2, text: p.textContent } })()`)
    await mouse(cdp, 'mousePressed', para.x, para.y)
    await mouse(cdp, 'mouseReleased', para.x, para.y)
    await sleep(250)
    await cdp.send('Input.insertText', { text: 'f ' })
    await sleep(250)
    await press(cdp, 'f', 'KeyF', 70, 'f')
    await sleep(250)
    const typed = await evaluate(cdp, `(() => {
      const ps = Array.from(document.querySelectorAll('.ProseMirror p'));
      const p = ps.find((el) => el.textContent.startsWith('中间段落'));
      const v = document.querySelector('.weft-embed-video video');
      const sel = window.getSelection();
      let selInPara = false;
      let node = sel.anchorNode;
      while (node) { if (node === p) { selInPara = true; break; } node = node.parentNode; }
      return { paraText: p.textContent, selInPara, fullscreen: !!document.fullscreenElement, videoPaused: v.paused, videoT: Math.round(v.currentTime * 100) / 100, hosts: document.querySelectorAll('.weft-embed-video-host').length, vps: document.querySelectorAll('.weft-embed-video .vp').length };
    })()`)
    console.log('TYPE', JSON.stringify(typed))
    await shot(cdp, 'embed-edit-typed.png')

    // ---------------- 行内 Markdown 编辑：![名字](链接) ----------------
    const hostBox = (idx) =>
      evaluate(cdp, `(() => { const host = document.querySelectorAll('.weft-embed-video-host')[${idx}]; const cap = host.querySelector('.weft-embed-video__caption-btn'); const r = (cap || host).getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2, hostH: Math.round(host.getBoundingClientRect().height), text: cap ? cap.textContent.trim() : null, editing: !!host.querySelector('.weft-embed-video__md-input') } })()`)
    const centerHost = async (idx) => {
      await evaluate(cdp, `(() => { const host = document.querySelectorAll('.weft-embed-video-host')[${idx}]; if (host) host.scrollIntoView({ block: 'center' }); return 1 })()`)
      await sleep(400)
    }
    const framePoint = async (idx) =>
      evaluate(cdp, `(() => { const host = document.querySelectorAll('.weft-embed-video-host')[${idx}]; const f = host.querySelector('.weft-embed-video__frame'); if (f) f.scrollIntoView({ block: 'center' }); const r = f.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height * 0.35 } })()`)

    // A. 点名字 → 原位出现 `![名字](链接)` 两个输入框，行高不变；改名回车保存
    await centerHost(0)
    const beforeA = await hostBox(0)
    await click(cdp, beforeA.x, beforeA.y)
    await sleep(400)
    const openA = await evaluate(cdp, `(() => { const host = document.querySelectorAll('.weft-embed-video-host')[0]; const cap = host.querySelector('.weft-embed-video__md-input.is-caption'); const src = host.querySelector('.weft-embed-video__md-input.is-src'); return { line: !!host.querySelector('.weft-embed-video__caption-line.is-md-editing'), focused: !!cap && document.activeElement === cap, caption: cap ? cap.value : null, src: src ? src.value : null, hostH: Math.round(host.getBoundingClientRect().height), brackets: Array.from(host.querySelectorAll('.weft-embed-video__md-bang, .weft-embed-video__md-bracket')).map((s) => s.textContent).join('') } })()`)
    console.log('EDIT_OPEN', JSON.stringify({ beforeA, openA }))
    assert(openA.line && openA.focused, 'inline editor should open and focus caption')
    assert(openA.caption === '演示视频' && openA.src === VIDEO, 'inline editor should show raw markdown values: ' + JSON.stringify(openA))
    assert(openA.brackets === '![]()' && Math.abs(openA.hostH - beforeA.hostH) <= 2, 'inline editor layout mismatch: ' + JSON.stringify({ beforeA, openA }))
    await replaceField(cdp, 'caption', '演示视频改名')
    await press(cdp, 'Enter', 'Enter', 13, '\r')
    await sleep(700)
    const afterA = await hostBox(0)
    console.log('RENAMED', JSON.stringify(afterA))
    assert(!afterA.editing && afterA.text === '演示视频改名', 'rename should collapse and show new name: ' + JSON.stringify(afterA))
    assert(await waitFile(`![演示视频改名](${VIDEO})`), 'rename should be saved to markdown')

    // B. 统一撤销 / 重做：Ctrl+Z 回到旧名字，Ctrl+Shift+Z 重做，再撤销回来
    const activeAfterA = await settleFocusOnPlayer(cdp)
    assert(String(activeAfterA).includes('vp'), 'focus should return to player after Enter, got ' + activeAfterA)
    await CTRL_Z(cdp); await sleep(800)
    assert((await hostBox(0)).text === '演示视频', 'Ctrl+Z should restore old caption: ' + JSON.stringify(await hostBox(0)))
    assert(await waitFile(`![演示视频](${VIDEO})`), 'undo should save old caption')
    await CTRL_SHIFT_Z(cdp); await sleep(800)
    assert((await hostBox(0)).text === '演示视频改名', 'Ctrl+Shift+Z should redo caption: ' + JSON.stringify(await hostBox(0)))
    await CTRL_Z(cdp); await sleep(800)
    assert((await hostBox(0)).text === '演示视频', 'second undo should restore caption: ' + JSON.stringify(await hostBox(0)))
    console.log('UNDO_REDO', JSON.stringify({ text: (await hostBox(0)).text }))

    // C. 编辑中直接点视频画面：应保存改动（不是丢弃）
    await centerHost(0)
    const c0 = await hostBox(0)
    await click(cdp, c0.x, c0.y); await sleep(400)
    await replaceField(cdp, 'caption', '点画面保存')
    const fp = await framePoint(0)
    await click(cdp, fp.x, fp.y); await sleep(500)
    const afterC = await hostBox(0)
    console.log('CLICK_FRAME_SAVES', JSON.stringify(afterC))
    assert(!afterC.editing && afterC.text === '点画面保存', 'clicking video frame while editing should save: ' + JSON.stringify(afterC))
    assert(await waitFile(`![点画面保存](${VIDEO})`), 'click-frame save should persist')
    await CTRL_Z(cdp); await sleep(800)
    assert((await hostBox(0)).text === '演示视频', 'undo after frame-click save should restore: ' + JSON.stringify(await hostBox(0)))

    // D. 同一时刻只允许一个视频在编辑：编辑视频 0 时点视频 1 画面 → 视频 0 先保存，视频 1 进入编辑
    await centerHost(0)
    const d0 = await hostBox(0)
    assert(d0.text === '演示视频', 'second undo should have restored caption before D: ' + JSON.stringify(d0))
    await centerHost(0)
    await click(cdp, d0.x, d0.y); await sleep(400)
    await replaceField(cdp, 'caption', '第一个编辑')
    await framePoint(1)
    await sleep(300)
    const fp1b = await framePoint(1)
    await click(cdp, fp1b.x, fp1b.y); await sleep(500)
    const afterD = await evaluate(cdp, `(() => { const hs = Array.from(document.querySelectorAll('.weft-embed-video-host')); return { editingLines: document.querySelectorAll('.weft-embed-video__caption-line.is-md-editing').length, h0: { edit: !!hs[0].querySelector('.weft-embed-video__md-input'), text: hs[0].querySelector('.weft-embed-video__caption-btn')?.textContent.trim() }, h1: { edit: !!hs[1].querySelector('.weft-embed-video__md-input'), caption: hs[1].querySelector('.weft-embed-video__md-input.is-caption')?.value || null }, active: document.activeElement && (document.activeElement.className || document.activeElement.tagName) } })()`)
    console.log('SINGLE_EDITOR', JSON.stringify(afterD))
    assert(afterD.editingLines === 1 && afterD.h1.edit && !afterD.h0.edit, 'only the second video should stay in edit mode: ' + JSON.stringify(afterD))
    assert(afterD.h0.text === '第一个编辑', 'first video edit should be committed: ' + JSON.stringify(afterD))
    assert(await waitFile(`![第一个编辑](${VIDEO})`), 'first video caption should be saved')
    await press(cdp, 'Escape', 'Escape', 27, '')
    await sleep(400)
    assert((await hostBox(1)).text === '第二个视频' && !(await hostBox(1)).editing, 'Esc should cancel second video edit')

    // E. 超长名字：单行省略，显示 / 编辑切换行高不变（不抖动）
    const LONG = '超长视频名字'.repeat(30)
    await centerHost(0)
    const e0 = await hostBox(0)
    await click(cdp, e0.x, e0.y); await sleep(400)
    await replaceField(cdp, 'caption', LONG)
    await press(cdp, 'Enter', 'Enter', 13, '\r'); await sleep(700)
    const longDisplay = await evaluate(cdp, `(() => { const host = document.querySelectorAll('.weft-embed-video-host')[0]; const b = host.querySelector('.weft-embed-video__caption-btn'); const r = b.getBoundingClientRect(); const cs = getComputedStyle(b); return { hostH: Math.round(host.getBoundingClientRect().height), capH: Math.round(r.height), nowrap: cs.whiteSpace, overflow: cs.overflow, ellipsis: cs.textOverflow, scrollW: b.scrollWidth, clientW: b.clientWidth, text: b.textContent.trim() } })()`)
    const el = await evaluate(cdp, `(() => { const host = document.querySelectorAll('.weft-embed-video-host')[0]; const b = host.querySelector('.weft-embed-video__caption-btn'); const r = b.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 } })()`)
    await click(cdp, el.x, el.y); await sleep(400)
    const longEdit = await evaluate(cdp, `(() => { const host = document.querySelectorAll('.weft-embed-video-host')[0]; const line = host.querySelector('.weft-embed-video__caption-line.is-md-editing'); const inputs = Array.from(host.querySelectorAll('.weft-embed-video__md-input')).map((i) => Math.round(i.getBoundingClientRect().height)); return { hostH: Math.round(host.getBoundingClientRect().height), lineH: line ? Math.round(line.getBoundingClientRect().height) : null, inputH: inputs, rows: line ? Math.round(line.getBoundingClientRect().height) : null } })()`)
    console.log('LONG_CAPTION', JSON.stringify({ longDisplay, longEdit }))
    assert(longDisplay.nowrap === 'nowrap' && longDisplay.ellipsis === 'ellipsis' && longDisplay.capH <= 30 && longDisplay.scrollW > longDisplay.clientW, 'long caption should be single-line ellipsis: ' + JSON.stringify(longDisplay))
    assert(Math.abs(longEdit.hostH - longDisplay.hostH) <= 2 && longEdit.inputH.every((h) => h <= 22), 'long caption edit height should match display: ' + JSON.stringify({ longDisplay, longEdit }))
    await replaceField(cdp, 'caption', '演示视频')
    await press(cdp, 'Enter', 'Enter', 13, '\r'); await sleep(600)
    assert((await hostBox(0)).text === '演示视频', 'restore caption failed')

    // F. 特殊字符回归：名字带 []、路径带空格和括号 → 正确转义并原样解析回来
    const SPACED = `${OUT.replace(/\\/g, '/')}/my video (1).mp4`
    fs.copyFileSync(VIDEO, SPACED)
    await centerHost(1)
    const f0 = await hostBox(1)
    await click(cdp, f0.x, f0.y); await sleep(400)
    await replaceField(cdp, 'caption', '名字 [x]')
    await replaceField(cdp, 'src', SPACED)
    await press(cdp, 'Enter', 'Enter', 13, '\r'); await sleep(600)
    const escapedLine = '![名字 \\[x\\]](<' + SPACED + '>)'
    const escapedOk = await waitFile(escapedLine)
    const afterF = await evaluate(cdp, `(() => { const host = document.querySelectorAll('.weft-embed-video-host')[1]; const cap = host.querySelector('.weft-embed-video__caption-btn'); const v = host.querySelector('video'); return { text: cap ? cap.textContent.trim() : null, editing: !!host.querySelector('.weft-embed-video__md-input'), readyState: v ? v.readyState : null, hasError: !!host.querySelector('.vp__error') } })()`)
    let readyF = afterF.readyState
    for (let i = 0; i < 30 && !(readyF >= 2); i++) { await sleep(250); readyF = await evaluate(cdp, `(() => { const v = document.querySelectorAll('.weft-embed-video-host')[1].querySelector('video'); return v ? v.readyState : null })()`) }
    console.log('SPECIAL_CHARS', JSON.stringify({ escapedOk, afterF, readyF, line: fs.readFileSync(FIXTURE, 'utf8').split('\n').find((l) => l.includes('my video')) }))
    assert(escapedOk, 'special chars should be escaped in markdown')
    assert(afterF.text === '名字 [x]' && !afterF.editing, 'special-char caption should round-trip: ' + JSON.stringify(afterF))
    assert(!afterF.hasError && readyF >= 2, 'spaced path video should still load after round-trip: ' + JSON.stringify({ afterF, readyF }))

    // 阅读态
    await setMode(cdp, '阅读')
    const read = await evaluate(cdp, SNAP)
    console.log('READ', JSON.stringify(read))
    await shot(cdp, 'embed-read-1440.png')

    // 窄窗口 / 宽窗口比例
    for (const [w, h, name] of [[1024, 700, 'narrow'], [1680, 1000, 'widewin']]) {
      await cdp.send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile: false })
      await sleep(800)
      const snap = await evaluate(cdp, SNAP)
      console.log('SIZE_' + name.toUpperCase(), JSON.stringify({ vp: snap.viewport, pmContentW: Math.round(snap.pmContentW), frames: snap.blocks.map((b) => ({ frame: b.frame, ratioErr: Number(b.ratioErr.toFixed(4)), fillErr: b.fillErr, host: b.host })), overflowX: snap.bodyOverflowX }))
      await shot(cdp, `embed-read-${w}.png`)
    }
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false })
    await sleep(500)

    // 竖屏比例模拟：把 --vp-ar 改成 9:16，检查按 62vh 限高且居中，不溢出（宽 < 820 时高度由 62vh 封顶）
    const portrait = await evaluate(cdp, `(() => { const f = document.querySelector('.weft-embed-video__frame'); f.style.setProperty('--vp-ar', '0.5625'); const r = f.getBoundingClientRect(); const host = f.closest('.weft-embed-video-host').getBoundingClientRect(); const res = { frameW: Math.round(r.width), frameH: Math.round(r.height), expectedH: Math.round(Math.min(innerHeight * 0.62, host.width / 0.5625)), centerDelta: Math.round((r.left - host.left) - (host.right - r.right)) }; f.style.removeProperty('--vp-ar'); return res })()`)
    console.log('PORTRAIT', JSON.stringify(portrait))

    // 点击「在播放器中打开」：应切出独立播放器标签页
    await evaluate(cdp, `(() => { const host = document.querySelectorAll('.weft-embed-video-host')[0]; if (host) host.scrollIntoView({ block: 'center' }); return 1 })()`)
    await sleep(400)
    const openBtn = await evaluate(cdp, `(() => { const b = document.querySelector('.weft-embed-video__tool'); const r = b.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2, text: b.textContent.trim() } })()`)
    await mouse(cdp, 'mousePressed', openBtn.x, openBtn.y)
    await mouse(cdp, 'mouseReleased', openBtn.x, openBtn.y)
    await sleep(1800)
    const opened = await evaluate(cdp, `(() => ({ viewer: !!document.querySelector('.video-viewer .vp'), embedOnPage: document.querySelectorAll('.weft-embed-video').length, tabs: Array.from(document.querySelectorAll('.tab')).map((t) => t.textContent.trim()) }))()`)
    console.log('OPEN_PLAYER', JSON.stringify({ openBtn: openBtn.text, opened }))
    await shot(cdp, 'embed-opened-player.png')

    await cdp.close()
  } finally {
    child.kill()
    await sleep(500)
    try { fs.rmSync(profile, { recursive: true, force: true }) } catch {}
  }
}

main().then(() => process.exit(0)).catch((e) => { console.error('PROBE_FAIL', e); process.exit(1) })
