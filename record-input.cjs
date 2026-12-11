'use strict'

/**
 * 录屏演示层：全局鼠标点击 / 键盘组合（仅录制期间）。
 * 优先使用 uiohook-napi；缺失时静默降级，不阻断录屏。
 */

const { screen } = require('electron')

let uiohook = null
try {
  uiohook = require('uiohook-napi')
} catch {
  uiohook = null
}

/** @type {import('electron').BrowserWindow | null} */
let targetWindow = null
let region = null
let clickOn = false
let keyOn = false
let active = false

function send(payload) {
  if (!targetWindow || targetWindow.isDestroyed()) return
  targetWindow.webContents.send('record:demo', payload)
}

function mapKey(raw) {
  const key = String(raw || '')
  if (!key) return ''
  if (key.length === 1) return key
  const named = {
    CTRL: 'Control',
    CONTROL: 'Control',
    LCONTROL: 'Control',
    RCONTROL: 'Control',
    ALT: 'Alt',
    LALT: 'Alt',
    RALT: 'Alt',
    SHIFT: 'Shift',
    LSHIFT: 'Shift',
    RSHIFT: 'Shift',
    META: 'Meta',
    LMETA: 'Meta',
    RMETA: 'Meta',
    ENTER: 'Enter',
    RETURN: 'Enter',
    BACKSPACE: 'Backspace',
    TAB: 'Tab',
    SPACE: ' ',
    ESCAPE: 'Escape',
    DELETE: 'Delete',
    ARROWUP: 'ArrowUp',
    ARROWDOWN: 'ArrowDown',
    ARROWLEFT: 'ArrowLeft',
    ARROWRIGHT: 'ArrowRight',
  }
  const upper = key.toUpperCase()
  if (named[upper]) return named[upper]
  return key
}

function keyName(event) {
  if (event.keychar && String(event.keychar).trim()) return mapKey(String(event.keychar))
  const code = Number(event.rawcode ?? event.keycode)
  if (!Number.isFinite(code)) return ''
  if (code >= 65 && code <= 90) return String.fromCharCode(code)
  if (code >= 48 && code <= 57) return String.fromCharCode(code)
  return mapKey(String(event.key ?? ''))
}

function onKeyDown(event) {
  if (!active || !keyOn) return
  const parts = []
  if (event.ctrlKey) parts.push('Control')
  if (event.altKey) parts.push('Alt')
  if (event.shiftKey) parts.push('Shift')
  if (event.metaKey) parts.push('Meta')
  const name = keyName(event)
  const mods = new Set(['Control', 'Alt', 'Shift', 'Meta'])
  if (name && !mods.has(name)) parts.push(name)
  if (parts.length < 1) return
  send({ type: 'key', parts })
}

function onMouseDown(event) {
  if (!active || !clickOn || !region) return
  if (event.button != null && event.button !== 1) return
  const x = Math.round(event.x)
  const y = Math.round(event.y)
  const { x: rx, y: ry, width, height } = region
  if (x < rx || y < ry || x > rx + width || y > ry + height) return
  send({ type: 'click', x, y })
}

function start(opts = {}) {
  stop()
  targetWindow = opts.window || null
  region = opts.region || null
  clickOn = !!opts.clickHighlight
  keyOn = !!opts.keyEcho
  if (!targetWindow || (!clickOn && !keyOn)) return false
  if (!uiohook) {
    console.warn('[m] record demo: uiohook-napi not available')
    return false
  }
  const { uIOhook } = uiohook
  uIOhook.removeAllListeners?.('keydown')
  uIOhook.removeAllListeners?.('keyup')
  uIOhook.removeAllListeners?.('mousedown')
  if (keyOn) uIOhook.on('keydown', onKeyDown)
  if (clickOn) uIOhook.on('mousedown', onMouseDown)
  try {
    uIOhook.start()
    active = true
    return true
  } catch (error) {
    console.warn('[m] record demo start failed', error)
    return false
  }
}

function stop() {
  active = false
  targetWindow = null
  region = null
  if (!uiohook) return
  try {
    const { uIOhook } = uiohook
    uIOhook.removeAllListeners?.('keydown')
    uIOhook.removeAllListeners?.('keyup')
    uIOhook.removeAllListeners?.('mousedown')
    uIOhook.stop()
  } catch {
    /* ignore */
  }
}

module.exports = { start, stop, available: () => !!uiohook }