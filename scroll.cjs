'use strict'

/**
 * 长截图（滚动拼接）引擎 —— Electron 版。
 *
 * 协议与 Tauri 期前端（src/capture/Overlay.tsx + scroll.tsx + scrollmask.tsx +
 * scrollpreview.tsx）对齐：
 * - 三个浮窗：scroll（工具条）、scrollmask（选区遮罩）、scrollpreview（侧边预览）；
 * - 后端按选区反复抓屏，用「行哈希 + 行灰度指纹」找相邻帧重叠，把新内容拼到结果里；
 * - 进度通过 capture:scroll:meta 广播给工具条和预览窗，完成/取消/动作通过
 *   scroll:finish / scroll:cancel / scroll:action 通知覆盖层。
 *
 * 算法是 Tauri 版 scroll.rs 的忠实移植：精确行哈希 → 模糊行签名兜底；支持向上滚
 * 前插、固定顶/底栏识别、裁剪（物理截短）、切换纵横方向、自动滚动注入滚轮。
 */

const fs = require('node:fs')
const fsp = require('node:fs/promises')
const path = require('node:path')
const { spawn } = require('node:child_process')

let electron = null
try {
  electron = require('electron')
} catch {
  electron = null
}

const SIG_BLOCKS = 24

// ---------------------------------------------------------------------------
// 行哈希 / 行签名（与 Rust 版一致）
// ---------------------------------------------------------------------------

/** FNV 风格 64 位哈希（用两个 32 位整数模拟，避免 BigInt 慢） */
function hashRow(row, stride) {
  let h1 = 0x9ce48422 >>> 0
  let h2 = 0xcbf29ce4 >>> 0
  const chunks = Math.floor(stride / 8)
  for (let i = 0; i < chunks; i += 1) {
    const idx = i * 8
    const lo = (row[idx] | (row[idx + 1] << 8) | (row[idx + 2] << 16) | (row[idx + 3] << 24)) >>> 0
    const hi = (row[idx + 4] | (row[idx + 5] << 8) | (row[idx + 6] << 16) | (row[idx + 7] << 24)) >>> 0
    h1 = (h1 ^ lo) >>> 0
    h1 = (Math.imul(h1, 0x01b3) + ((h1 << 13) | (h1 >>> 19))) >>> 0
    h2 = (h2 ^ hi) >>> 0
    h2 = (Math.imul(h2, 0x9e3779b1) + ((h2 << 13) | (h2 >>> 19))) >>> 0
  }
  for (let idx = chunks * 8; idx < stride; idx += 1) {
    h1 = (h1 ^ row[idx]) >>> 0
    h1 = Math.imul(h1, 0x01000193) >>> 0
  }
  return (h1 * 0x100000001b3) % 1 ? ((h1 << 32) >>> 0) | h2 : h2
}

/** 行灰度指纹：横向分 24 块，取每块亮度均值（0~255） */
function rowSig(row, stride) {
  const pixels = stride >> 2
  const sig = new Uint8Array(SIG_BLOCKS)
  if (pixels <= 0) return sig
  for (let b = 0; b < SIG_BLOCKS; b += 1) {
    const x0 = Math.floor((b * pixels) / SIG_BLOCKS)
    let x1 = Math.floor(((b + 1) * pixels) / SIG_BLOCKS)
    if (x1 <= x0) x1 = x0 + 1
    if (x1 > pixels) x1 = pixels
    let sum = 0
    for (let x = x0; x < x1; x += 1) {
      const idx = x * 4
      // BGRA / RGBA 权重接近：偏绿
      sum += Math.floor((row[idx] * 3 + row[idx + 1] * 6 + row[idx + 2]) / 10)
    }
    const denom = Math.max(1, x1 - x0)
    sig[b] = Math.min(255, Math.floor(sum / denom))
  }
  return sig
}

function sigDist(a, b) {
  let sum = 0
  for (let i = 0; i < SIG_BLOCKS; i += 1) sum += Math.abs(a[i] - b[i])
  return Math.floor(sum / SIG_BLOCKS)
}

// ---------------------------------------------------------------------------
// 帧（RGBA 行优先像素）
// ---------------------------------------------------------------------------

class Frame {
  constructor(width, height, pixels) {
    this.width = width
    this.height = height
    this.pixels = pixels // Uint8Array，长度 = width*height*4
  }
  stride() {
    return this.width * 4
  }
  row(y) {
    const s = y * this.stride()
    return this.pixels.subarray(s, s + this.stride())
  }
  /** 转置：原始列变成行（横向长截图复用纵向算法） */
  transpose() {
    const newW = this.height
    const newH = this.width
    const out = new Uint8Array(this.pixels.length)
    const srcStride = this.width * 4
    const dstStride = newW * 4
    for (let y = 0; y < this.height; y += 1) {
      for (let x = 0; x < this.width; x += 1) {
        const src = y * srcStride + x * 4
        const dst = x * dstStride + y * 4
        out[dst] = this.pixels[src]
        out[dst + 1] = this.pixels[src + 1]
        out[dst + 2] = this.pixels[src + 2]
        out[dst + 3] = this.pixels[src + 3]
      }
    }
    return new Frame(newW, newH, out)
  }
}

// ---------------------------------------------------------------------------
// 拼接缓冲
// ---------------------------------------------------------------------------

class StitchBuffer {
  constructor(width) {
    this.width = width
    this.height = 0
    this.pixels = new Uint8Array(0)
    this.rowHashes = []
    this.rowSigs = []
  }
  stride() {
    return this.width * 4
  }
  row(y) {
    const s = y * this.stride()
    return this.pixels.subarray(s, s + this.stride())
  }
  truncateRows(height) {
    const h = Math.min(height, this.height)
    this.height = h
    this.pixels = this.pixels.subarray(0, this.stride() * h).slice()
    this.rowHashes.length = h
    this.rowSigs.length = h
  }
  setFromFrame(frame) {
    this.height = frame.height
    this.pixels = frame.pixels.slice()
    this.rowHashes = []
    this.rowSigs = []
    const stride = frame.stride()
    for (let y = 0; y < frame.height; y += 1) {
      const row = frame.pixels.subarray(y * stride, (y + 1) * stride)
      this.rowHashes.push(hashRow(row, stride))
      this.rowSigs.push(rowSig(row, stride))
    }
  }
  crop(start, end) {
    const s = Math.min(start, this.height)
    const e = Math.max(s, Math.min(end, this.height))
    if (s === 0 && e === this.height) return
    const stride = this.stride()
    this.pixels = this.pixels.subarray(s * stride, e * stride).slice()
    this.rowHashes = this.rowHashes.slice(s, e)
    this.rowSigs = this.rowSigs.slice(s, e)
    this.height = e - s
  }
  appendRows(frame, start, end) {
    if (end <= start) return
    const stride = frame.stride()
    const oldH = this.height
    const count = end - start
    const next = new Uint8Array(stride * (oldH + count))
    next.set(this.pixels, 0)
    for (let i = 0; i < count; i += 1) {
      const y = start + i
      const dst = (oldH + i) * stride
      const src = y * stride
      const row = frame.pixels.subarray(src, src + stride)
      next.set(row, dst)
      this.rowHashes.push(hashRow(row, stride))
      this.rowSigs.push(rowSig(row, stride))
    }
    this.pixels = next
    this.height = oldH + count
  }
  insertRows(frame, start, end, at) {
    if (end <= start) return
    const stride = frame.stride()
    const atRow = Math.min(at, this.height)
    const count = end - start
    const insertBytes = count * stride
    const offset = atRow * stride
    const oldLen = this.pixels.length
    const next = new Uint8Array(oldLen + insertBytes)
    next.set(this.pixels.subarray(0, offset), 0)
    for (let i = 0; i < count; i += 1) {
      const y = start + i
      const src = y * stride
      const row = frame.pixels.subarray(src, src + stride)
      next.set(row, offset + i * stride)
    }
    for (let i = offset; i < oldLen; i += 1) next[i + insertBytes] = this.pixels[i]
    const newHashes = []
    const newSigs = []
    for (let y = start; y < end; y += 1) {
      const s = y * stride
      const row = frame.pixels.subarray(s, s + stride)
      newHashes.push(hashRow(row, stride))
      newSigs.push(rowSig(row, stride))
    }
    this.rowHashes = [
      ...this.rowHashes.slice(0, atRow),
      ...newHashes,
      ...this.rowHashes.slice(atRow),
    ]
    this.rowSigs = [...this.rowSigs.slice(0, atRow), ...newSigs, ...this.rowSigs.slice(atRow)]
    this.pixels = next
    this.height += count
  }
}

// ---------------------------------------------------------------------------
// 拼接会话
// ---------------------------------------------------------------------------

class ScrollSession {
  constructor(bounds, axis) {
    this.bounds = bounds
    const width = axis === 'x' ? bounds.height : bounds.width
    this.result = new StitchBuffer(width)
    this.viewTop = 0
    this.frameCount = 0
    this.lastFrame = null // Uint8Array
    this.baseFrame = null
    this.bandsDecided = false
    this.fixedTop = 0
    this.fixedBottom = 0
    this.axis = axis || 'y'
    this.trimTop = 0
    this.trimBottom = 0
    this.notice = null
    this.autoStall = 0
    this.failStreak = 0
    this.auto = false
  }

  viewportLen() {
    const fh = this.axis === 'x' ? this.bounds.width : this.bounds.height
    return Math.max(1, fh - this.fixedTop - this.fixedBottom)
  }

  /** 精确行哈希匹配：返回带符号 shift（frame 第 y 行 ↔ 结果第 y+shift 行） */
  locate(frame, frameHashes, movingStart, movingEnd) {
    const rh = this.result.height
    if (rh === 0 || movingEnd <= movingStart) return null
    const movingHeight = movingEnd - movingStart
    const minOverlap = Math.max(
      4,
      Math.min(Math.ceil(movingHeight * 0.15), Math.max(1, movingHeight - 1))
    )
    if (rh < minOverlap) return null
    const candidates = []
    const fracs = [0.5, 0.35, 0.65, 0.2, 0.8]
    for (let index = 0; index < fracs.length; index += 1) {
      if (index > 0 && candidates.length) break
      const y = movingStart + Math.min(Math.floor(movingHeight * fracs[index]), movingHeight - 1)
      const anchorHash = frameHashes[y]
      for (let p = 0; p < rh; p += 1) {
        if (this.result.rowHashes[p] === anchorHash && rowsEqual(this.result.row(p), frame.row(y))) {
          candidates.push(p - y)
        }
      }
    }
    if (!candidates.length) return null
    candidates.sort((a, b) => a - b)
    const uniq = [...new Set(candidates)]
    let best = null // (shift, diff, overlap)
    for (const shift of uniq) {
      const y0 = Math.max(movingStart, -shift)
      const y1 = Math.min(movingEnd, rh - shift)
      if (y1 <= y0) continue
      const overlap = y1 - y0
      if (overlap < minOverlap) continue
      const maxDiff = Math.min(Math.max(Math.floor(overlap * 0.08), 3), overlap)
      let diff = 0
      let ok = true
      for (let y = y0; y < y1; y += 1) {
        const ry = y + shift
        if (this.result.rowHashes[ry] !== frameHashes[y]) {
          diff += 1
          if (diff > maxDiff) {
            ok = false
            break
          }
        }
      }
      if (!ok) continue
      const better =
        !best || diff < best[1] || (diff === best[1] && overlap > best[2])
      if (better) best = [shift, diff, overlap]
    }
    return best ? best[0] : null
  }

  /** 模糊行签名匹配（平滑滚动 / 滚动条 / 少量动态行时兜底） */
  locateFuzzy(frameSigs, movingStart, movingEnd) {
    const rh = this.result.height
    if (rh === 0 || movingEnd <= movingStart || frameSigs.length < movingEnd) return null
    const movingHeight = movingEnd - movingStart
    const minOverlap = Math.max(
      4,
      Math.min(Math.ceil(movingHeight * 0.15), Math.max(1, movingHeight - 1))
    )
    if (rh < minOverlap) return null
    const ANCHOR_ACCEPT = 20
    const ROW_BAD = 24
    const BAD_RATIO = 0.2
    const AVG_LIMIT = 18
    const candidates = []
    for (const frac of [0.5, 0.35, 0.65, 0.2, 0.8]) {
      const y = movingStart + Math.min(Math.floor(movingHeight * frac), movingHeight - 1)
      const target = frameSigs[y]
      const top = []
      for (let p = 0; p < rh; p += 1) {
        const d = sigDist(target, this.result.rowSigs[p])
        if (d > ANCHOR_ACCEPT) continue
        if (top.length < 3) {
          top.push([d, p])
          top.sort((a, b) => a[0] - b[0])
        } else if (d < top[2][0]) {
          top[2] = [d, p]
          top.sort((a, b) => a[0] - b[0])
        }
      }
      for (const [, p] of top) candidates.push(p - y)
      if (candidates.length) break
    }
    if (!candidates.length) return null
    candidates.sort((a, b) => a - b)
    const uniq = [...new Set(candidates)]
    let best = null
    for (const shift of uniq) {
      const y0 = Math.max(movingStart, -shift)
      const y1 = Math.min(movingEnd, rh - shift)
      if (y1 <= y0) continue
      const overlap = y1 - y0
      if (overlap < minOverlap) continue
      // 与 Rust 版一致：按该候选的重叠高度 / 64 抽样（每 64 行至少看 1 行）。
      // 之前用 movingHeight/40 固定步长，重叠区短时取样过稀、漏判位移。
      const step = Math.max(1, Math.floor(overlap / 64))
      let total = 0
      let count = 0
      let bad = 0
      for (let y = y0; y < y1; y += step) {
        const ry = y + shift
        const d = sigDist(frameSigs[y], this.result.rowSigs[ry])
        total += d
        count += 1
        if (d > ROW_BAD) bad += 1
      }
      if (count === 0 || bad / count > BAD_RATIO) continue
      const avg = Math.floor(total / count)
      if (avg > AVG_LIMIT) continue
      const better =
        !best || avg < best[1] || (avg === best[1] && overlap > best[2])
      if (better) best = [shift, avg, overlap]
    }
    return best ? best[0] : null
  }

  /** 把一帧并入结果，返回进度。失败返回带 message 的进度。 */
  push(raw) {
    const frame = this.axis === 'x' ? raw.transpose() : raw
    if (this.result.width && frame.width !== this.result.width) {
      throw new Error('帧宽度与选区不一致')
    }
    if (this.frameCount === 0) {
      this.result.setFromFrame(frame)
      this.baseFrame = new Frame(frame.width, frame.height, frame.pixels.slice())
      this.viewTop = 0
      this.frameCount = 1
      this.trimTop = 0
      this.trimBottom = frame.height
      return this.progress()
    }
    const fh = frame.height
    if (!this.bandsDecided && this.baseFrame) {
      const base = this.baseFrame
      const stride = frame.stride()
      let prefix = 0
      while (prefix < fh && rowsEqual(base.row(prefix), frame.row(prefix))) prefix += 1
      let suffix = 0
      while (suffix < fh - prefix && rowsEqual(base.row(fh - 1 - suffix), frame.row(fh - 1 - suffix))) {
        suffix += 1
      }
      const changed = fh - prefix - suffix
      if (changed < Math.max(Math.floor(fh / 6), 6)) {
        return this.progress()
      }
      const threshold = Math.max(Math.ceil(fh * 0.035), 4)
      let top = prefix >= threshold ? prefix : 0
      let bottom = suffix >= threshold ? suffix : 0
      if (top + bottom > fh * 0.55) {
        top = 0
        bottom = 0
      }
      this.fixedTop = top
      this.fixedBottom = bottom
      this.bandsDecided = true
      if (bottom > 0) {
        const keep = fh - bottom
        this.result.truncateRows(keep)
        if (this.trimBottom > keep) this.trimBottom = keep
      }
      void stride
    }
    const fixTop = Math.min(this.fixedTop, Math.max(0, fh - 1))
    const fixBottom = Math.min(this.fixedBottom, Math.max(0, fh - fixTop - 1))
    const movingStart = fixTop
    const movingEnd = fh - fixBottom
    if (movingEnd <= movingStart) throw new Error('固定区域占比过大，请重新框选')
    const frameHashes = []
    for (let y = 0; y < fh; y += 1) frameHashes.push(hashRow(frame.row(y), frame.stride()))
    let located = this.locate(frame, frameHashes, movingStart, movingEnd)
    if (located === null) {
      const frameSigs = []
      for (let y = 0; y < fh; y += 1) frameSigs.push(rowSig(frame.row(y), frame.stride()))
      located = this.locateFuzzy(frameSigs, movingStart, movingEnd)
    }
    if (located === null) {
      const progress = this.progress()
      progress.message = '匹配失败：请往回滚一点，或放慢滚动速度'
      return progress
    }
    if (located >= 0) {
      const shift = located
      const oldH = this.result.height
      const startY = Math.max(movingStart, oldH - shift)
      this.result.appendRows(frame, startY, movingEnd)
      this.viewTop = movingStart + shift
      this.frameCount += 1
      if (this.trimBottom >= oldH) this.trimBottom = this.result.height
      this.notice = null
      return this.progress()
    }
    // 向上滚动：把新露出的 delta 行插到结果最前面
    const delta = Math.min(-located, movingEnd - movingStart)
    if (delta > 0) {
      const oldH = this.result.height
      this.result.insertRows(frame, movingStart, movingStart + delta, movingStart)
      if (this.trimTop > 0) {
        this.trimTop = Math.min(this.trimTop + delta, Math.max(0, this.result.height - 1))
      }
      this.trimBottom =
        this.trimBottom >= oldH ? this.result.height : this.trimBottom + delta
      if (this.trimBottom <= this.trimTop) this.trimBottom = this.result.height
    }
    this.viewTop = movingStart
    this.frameCount += 1
    this.notice = null
    return this.progress()
  }

  progress(light = false) {
    const axisLen = this.result.height
    const vertical = this.axis !== 'x'
    const width = vertical ? this.result.width : this.result.height
    const height = vertical ? this.result.height : this.result.width
    const trimTop = Math.min(this.trimTop, axisLen)
    const trimBottom =
      axisLen === 0 ? 0 : Math.max(Math.min(trimTop + 1, axisLen), Math.min(this.trimBottom, axisLen))
    // 预览图是整张长图缩略图：只有结果真的变了（拼进新内容 / 裁剪 / 换轴）才重新
    // 编码成 PNG，否则每次轮询都重编码一帧 480x1200 的图再 IPC 给三个窗口，主进程卡死。
    let preview = null
    if (!light) {
      const key = `${this.result.width}x${this.result.height}:${this.axis}:${trimTop}:${trimBottom}:${this.frameCount}`
      if (this._previewKey !== key) {
        this._previewKey = key
        this._preview = previewDataUrl(this.result, this.axis)
      }
      preview = this._preview || null
    }
    return {
      width,
      height,
      viewTop: this.viewTop,
      frameHeight: this.viewportLen(),
      frameCount: this.frameCount,
      message: this.notice,
      trimTop,
      trimBottom,
      axis: this.axis,
      auto: this.auto,
      preview,
    }
  }

  /** 导出当前保留段（裁剪后的）图像 */
  encodeImage() {
    return encodeImage(this.result, this.axis, this.trimTop, this.trimBottom)
  }
}

function rowsEqual(a, b) {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) if (a[i] !== b[i]) return false
  return true
}

// ---------------------------------------------------------------------------
// 图像编码（Node 端：拼长图 → nativeImage / png）
// ---------------------------------------------------------------------------

function imageOfBuffer(buffer, axis, trimTop, trimBottom) {
  if (!buffer.width || !buffer.height) return null
  const top = Math.min(trimTop, buffer.height - 1)
  const bottom = Math.max(top + 1, Math.min(trimBottom, buffer.height))
  const kept = bottom - top
  const stride = buffer.stride()
  let outW, outH, pixels
  if (axis !== 'x') {
    outW = buffer.width
    outH = kept
    pixels = buffer.pixels.subarray(top * stride, bottom * stride)
  } else {
    outW = kept
    outH = buffer.width
    pixels = new Uint8Array(outW * outH * 4)
    for (let y = 0; y < outH; y += 1) {
      for (let x = 0; x < outW; x += 1) {
        const src = ((top + x) * buffer.width + y) * 4
        const dst = (y * outW + x) * 4
        pixels[dst] = buffer.pixels[src]
        pixels[dst + 1] = buffer.pixels[src + 1]
        pixels[dst + 2] = buffer.pixels[src + 2]
        pixels[dst + 3] = buffer.pixels[src + 3]
      }
    }
  }
  return { outW, outH, pixels }
}

/** 把 RGBA 像素交给 Electron nativeImage 编码成 PNG dataURL */
function pixelsToPngDataUrl(width, height, rgba) {
  const { nativeImage } = electron || {}
  if (!nativeImage) return ''
  // Electron nativeImage.createFromBuffer 支持 raw 位图：需要 BGRA 预乘
  // pixels 来自 nativeImage.toBitmap()，本身已是 BGRA（Windows 位图顺序）。
  // 之前这里又交换了一次 R/B，导致从 Bitmap 出来的图红蓝颠倒（长图颜色发脏）。
  const bgra = Buffer.alloc(width * height * 4)
  for (let i = 0; i < width * height; i += 1) {
    const s = i * 4
    bgra[s] = rgba[s]
    bgra[s + 1] = rgba[s + 1]
    bgra[s + 2] = rgba[s + 2]
    bgra[s + 3] = rgba[s + 3]
  }
  const img = nativeImage.createFromBuffer(bgra, { width, height })
  return img.toDataURL()
}

function encodeImage(buffer, axis, trimTop, trimBottom) {
  const img = imageOfBuffer(buffer, axis, trimTop, trimBottom)
  if (!img) throw new Error('长图是空的')
  return { dataUrl: pixelsToPngDataUrl(img.outW, img.outH, img.pixels), width: img.outW, height: img.outH }
}

function previewDataUrl(buffer, axis) {
  if (!buffer.width || !buffer.height) return null
  const outW = axis === 'x' ? buffer.height : buffer.width
  const outH = axis === 'x' ? buffer.width : buffer.height
  if (!outW || !outH) return null
  const MAX_W = 480
  const MAX_H = 1200
  const scale = Math.min(MAX_W / outW, MAX_H / outH, 1)
  const tw = Math.max(1, Math.min(MAX_W, Math.round(outW * scale)))
  const th = Math.max(1, Math.min(MAX_H, Math.round(outH * scale)))
  const rgb = Buffer.alloc(tw * th * 4)
  for (let ty = 0; ty < th; ty += 1) {
    const sy = Math.min(outH - 1, Math.floor(((ty + 0.5) / th) * outH))
    for (let tx = 0; tx < tw; tx += 1) {
      const sx = Math.min(outW - 1, Math.floor(((tx + 0.5) / tw) * outW))
      const idx =
        axis === 'x'
          ? (sx * buffer.width + sy) * 4
          : (sy * buffer.width + sx) * 4
      const dst = (ty * tw + tx) * 4
      // pixels 本身是 BGRA，直接复制（B,G,R）到 createFromBuffer 需要的 BGRA
      rgb[dst] = buffer.pixels[idx]
      rgb[dst + 1] = buffer.pixels[idx + 1]
      rgb[dst + 2] = buffer.pixels[idx + 2]
      rgb[dst + 3] = 255
    }
  }
  const { nativeImage } = electron || {}
  if (!nativeImage) return null
  const img = nativeImage.createFromBuffer(rgb, { width: tw, height: th })
  // 与 Rust 版一致：预览缩略图用 JPEG（quality 82）。PNG 的 dataURL 有几百 KB，
  // 每拼一帧都要编码一遍再 IPC 给预览窗，JPEG 体积小、编码快，预览窗刷新更跟手。
  try {
    return `data:image/jpeg;base64,${img.toJPEG(82).toString('base64')}`
  } catch {
    return img.toDataURL()
  }
}

// ---------------------------------------------------------------------------
// 抓屏（Electron desktopCapturer）
// ---------------------------------------------------------------------------

function grabFrame(bounds) {
  const { desktopCapturer, screen } = electron
  if (!desktopCapturer || !screen) return Promise.resolve(null)
  const display = screen.getDisplayNearestPoint({
    x: Math.round(bounds.x + bounds.width / 2),
    y: Math.round(bounds.y + bounds.height / 2),
  })
  const scale = display.scaleFactor || 1
  const physicalW = Math.round(display.bounds.width * scale)
  const physicalH = Math.round(display.bounds.height * scale)
  return desktopCapturer
    .getSources({
      types: ['screen'],
      thumbnailSize: { width: physicalW, height: physicalH },
      fetchWindowIcons: false,
    })
    .then((sources) => {
      const source =
        sources.find((s) => String(s.display_id) === String(display.id)) || sources[0]
      if (!source) return null
      const image = source.thumbnail
      const size = image.getSize()
      if (!size.width || !size.height) return null
      const kx = size.width / physicalW
      const ky = size.height / physicalH
      // 选区相对显示器的物理坐标（bounds 已经是物理像素）
      const x = Math.max(0, Math.min(size.width - 1, Math.round((bounds.x - display.bounds.x * scale) * kx)))
      const y = Math.max(0, Math.min(size.height - 1, Math.round((bounds.y - display.bounds.y * scale) * ky)))
      const w = Math.max(1, Math.min(size.width - x, Math.round(bounds.width * kx)))
      const h = Math.max(1, Math.min(size.height - y, Math.round(bounds.height * ky)))
      let cropped
      try {
        cropped = image.crop({ x, y, width: w, height: h })
      } catch {
        cropped = image
      }
      const csize = cropped.getSize()
      if (!csize.width || !csize.height) return null
      const bmp = cropped.toBitmap() // Electron: RGBA? 实际是 BGRA (nativeImage.toBitmap)
      return new Frame(csize.width, csize.height, new Uint8Array(bmp))
    })
    .catch(() => null)
}

// ---------------------------------------------------------------------------
// 滚轮注入（PowerShell user32）
// ---------------------------------------------------------------------------

const WHEEL_PS = `
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class MWheel2 {
  [DllImport("user32.dll")] public static extern void mouse_event(uint dwFlags, uint dx, uint dy, int dwData, UIntPtr dwExtraInfo);
  [DllImport("user32.dll")] public static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, UIntPtr dwExtraInfo);
}
"@
while ($true) {
  $line = [Console]::In.ReadLine()
  if ($null -eq $line -or $line -eq 'quit') { break }
  $parts = $line.Split(' ')
  $cmd = $parts[0]
  $amt = 120
  if ($parts.Length -gt 1) { $amt = [int]$parts[1] }
  if ($cmd -eq 'down') { [MWheel2]::mouse_event(0x0800, 0, 0, -$amt, [UIntPtr]::Zero) }
  elseif ($cmd -eq 'up') { [MWheel2]::mouse_event(0x0800, 0, 0, $amt, [UIntPtr]::Zero) }
  elseif ($cmd -eq 'hdown' -or $cmd -eq 'hup') {
    $d = $amt
    if ($cmd -eq 'hdown') { $d = -$amt }
    [MWheel2]::keybd_event(0x10, 0, 0, [UIntPtr]::Zero)
    [MWheel2]::mouse_event(0x0800, 0, 0, $d, [UIntPtr]::Zero)
    [MWheel2]::keybd_event(0x10, 0, 2, [UIntPtr]::Zero)
  }
}
`

// ---------------------------------------------------------------------------
// 模块实现
// ---------------------------------------------------------------------------

const state = {
  session: null, // ScrollSession
  auto: false,
  paused: false,
  epoch: 0,
  timer: null,
  wheel: null,
  finished: null, // 暂存的完成图
  bar: null, // BrowserWindow 工具条
  mask: null,
  preview: null,
  maskInfo: null,
  hotkeyBound: false,
  deps: null,
  devUrl: 'http://localhost:5173',
  isDev: false,
}

function ensureWheel() {
  if (state.wheel && state.wheel.exitCode == null && !state.wheel.killed) return
  const tmp = path.join(require('node:os').tmpdir(), 'm-scroll-wheel2.ps1')
  try {
    fs.writeFileSync(tmp, WHEEL_PS, 'utf8')
  } catch {
    return
  }
  const ps = spawn(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', tmp],
    { windowsHide: true, stdio: ['pipe', 'ignore', 'ignore'] }
  )
  state.wheel = ps
  ps.on('exit', () => {
    if (state.wheel === ps) state.wheel = null
  })
}

function sendWheel(dir, delta = 120) {
  try {
    ensureWheel()
    state.wheel?.stdin.write(`${dir} ${delta}\n`)
  } catch {
    /* 注入失败时用户仍可自己滚 */
  }
}

function stopWheel() {
  const ps = state.wheel
  state.wheel = null
  if (!ps) return
  try {
    ps.stdin.write('quit\n')
  } catch {}
  setTimeout(() => {
    try {
      ps.kill()
    } catch {}
  }, 300)
}

/** 往光标所在窗口注入滚轮：axis='y' 时 amount>0 = 向下；'x' 时 >0 = 向右 */
function injectWheel(axis, amount) {
  const amt = amount === 0 ? 1 : amount
  const steps = Math.abs(amt)
  const dir =
    axis === 'x' ? (amt > 0 ? 'hdown' : 'hup') : amt > 0 ? 'down' : 'up'
  for (let i = 0; i < steps; i += 1) sendWheel(dir, 120)
  return true
}

function autoNotches(axis, bounds) {
  if (axis === 'x') return Math.max(1, Math.min(4, Math.floor(bounds.width / 320)))
  return Math.max(1, Math.min(5, Math.floor(bounds.height / 260)))
}

function emitToOverlay(channel, payload) {
  const deps = state.deps
  if (!deps) return
  const win = deps.getOverlayWindow ? deps.getOverlayWindow() : null
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload)
}

function broadcast(channel, payload) {
  if (channel === 'capture:scroll:meta' && payload && typeof payload === 'object') {
    // preview 是整张长图缩略图（几十到上百 KB base64）。只有预览窗需要它；
    // 工具条、遮罩、覆盖层收到只会白白复制/反序列化一次，高频下来就是掉帧源。
    const light = { ...payload, preview: null }
    for (const win of [state.bar, state.mask]) {
      if (win && !win.isDestroyed()) win.webContents.send(channel, light)
    }
    if (state.preview && !state.preview.isDestroyed()) {
      state.preview.webContents.send(channel, payload)
    }
    emitToOverlay(channel, light)
    return
  }
  for (const win of [state.bar, state.mask, state.preview]) {
    if (win && !win.isDestroyed()) win.webContents.send(channel, payload)
  }
  if (channel === 'capture:scroll:meta') emitToOverlay(channel, payload)
}

function cursorInside(bounds) {
  const { screen } = electron
  if (!screen) return true
  const p = screen.getCursorScreenPoint()
  // bounds 是物理像素；转成与 cursorScreenPoint 相同的 DIP 坐标比较。
  // 选区中心用于判断落在哪块屏（不能只拿左上角，跨屏时会落到相邻显示器）。
  const cx = Math.round(bounds.x + bounds.width / 2)
  const cy = Math.round(bounds.y + bounds.height / 2)
  const display =
    screen.getDisplayNearestPoint({ x: cx, y: cy }) || screen.getPrimaryDisplay()
  if (!display) return true
  const scale = display.scaleFactor || 1
  const dipX = display.bounds.x + (bounds.x - display.bounds.x * scale) / scale
  const dipY = display.bounds.y + (bounds.y - display.bounds.y * scale) / scale
  return p.x >= dipX && p.x < dipX + bounds.width / scale && p.y >= dipY && p.y < dipY + bounds.height / scale
}

// ---------------------------------------------------------------------------
// 三窗口
// ---------------------------------------------------------------------------

function devOrFile(win, page) {
  const rel = page
  if (state.isDev) return win.loadURL(`${state.devUrl}/${rel}.html`)
  return win.loadFile(path.join(__dirname, 'dist', `${rel}.html`))
}

function closeWindows() {
  // 关闭浮窗时同步停掉采样循环并清掉会话，否则定时器还会继续抓屏/拼帧
  state.session = null
  state.auto = false
  state.paused = false
  state.epoch += 1
  if (state.timer) clearTimeout(state.timer)
  state.timer = null
  stopWheel()
  for (const key of ['bar', 'mask', 'preview']) {
    const win = state[key]
    state[key] = null
    if (win && !win.isDestroyed()) {
      try {
        win.destroy()
      } catch {}
    }
  }
  state.maskInfo = null
}

function createBarWindow(x, y) {
  const { BrowserWindow } = electron
  if (state.bar && !state.bar.isDestroyed()) state.bar.destroy()
  const win = new BrowserWindow({
    x: Math.round(x),
    y: Math.round(y),
    width: 500,
    height: 58,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    resizable: false,
    movable: true,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    hasShadow: false,
    show: false,
    title: 'M 长截图',
    webPreferences: { preload: path.join(__dirname, 'preload.cjs'), contextIsolation: true, sandbox: true, nodeIntegration: false, backgroundThrottling: false },
  })
  state.bar = win
  win.setAlwaysOnTop(true, 'screen-saver')
  win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true })
  win.webContents.on('context-menu', (e) => e.preventDefault())
  win.on('closed', () => {
    if (state.bar === win) state.bar = null
  })
  void devOrFile(win, 'pages/scroll')
    .then(() => {
      if (!win.isDestroyed()) win.showInactive()
    })
    .catch((error) => {
      console.error('[scroll] 工具条页面加载失败:', error && error.message)
    })
  return win
}

function setIgnore(win, ignore) {
  try {
    if (ignore) win.setIgnoreMouseEvents(true, { forward: true })
    else win.setIgnoreMouseEvents(false)
  } catch {}
}

function createMaskWindow(x, y, width, height, sx, sy, sw, sh) {
  const { BrowserWindow } = electron
  if (state.mask && !state.mask.isDestroyed()) state.mask.destroy()
  state.maskInfo = { width, height, x: sx, y: sy, w: sw, h: sh }
  const win = new BrowserWindow({
    x: Math.round(x),
    y: Math.round(y),
    width: Math.max(1, Math.round(width)),
    height: Math.max(1, Math.round(height)),
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    hasShadow: false,
    show: false,
    title: 'M 长截图选区',
    webPreferences: { preload: path.join(__dirname, 'preload.cjs'), contextIsolation: true, sandbox: true, nodeIntegration: false, backgroundThrottling: false },
  })
  state.mask = win
  win.setAlwaysOnTop(true, 'screen-saver')
  setIgnore(win, true)
  win.webContents.on('context-menu', (e) => e.preventDefault())
  // 选区范围内用 setShape 挖洞（Electron 的 setShape 只保留指定区域）
  // 不挖洞时用透明背景 + 鼠标穿透，抓屏会带上蒙层；所以挖掉选区：
  try {
    const w = Math.max(1, Math.round(width))
    const h = Math.max(1, Math.round(height))
    const hx = Math.round(sx)
    const hy = Math.round(sy)
    const hw = Math.round(sw)
    const hh = Math.round(sh)
    // setShape 保留区域：整个窗口挖掉选区
    const rects = []
    if (hy > 0) rects.push({ x: 0, y: 0, width: w, height: hy })
    if (hy + hh < h) rects.push({ x: 0, y: hy + hh, width: w, height: h - (hy + hh) })
    if (hx > 0) rects.push({ x: 0, y: Math.max(0, hy), width: hx, height: Math.min(h, hy + hh) - Math.max(0, hy) })
    const rightW = w - (hx + hw)
    if (rightW > 0) rects.push({ x: hx + hw, y: Math.max(0, hy), width: rightW, height: Math.min(h, hy + hh) - Math.max(0, hy) })
    win.setShape(rects.filter((r) => r.width > 0 && r.height > 0))
  } catch {}
  win.on('closed', () => {
    if (state.mask === win) state.mask = null
  })
  void devOrFile(win, 'pages/scrollmask')
    .then(() => {
      if (!win.isDestroyed()) win.showInactive()
    })
    .catch((error) => {
      console.error('[scroll] 选区遮罩页面加载失败:', error && error.message)
    })
  return win
}

function createPreviewWindow(x, y, width, height) {
  const { BrowserWindow } = electron
  if (state.preview && !state.preview.isDestroyed()) state.preview.destroy()
  const win = new BrowserWindow({
    x: Math.round(x),
    y: Math.round(y),
    width: Math.max(1, Math.round(width)),
    height: Math.max(1, Math.round(height)),
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    hasShadow: false,
    show: false,
    title: 'M 长截图预览',
    webPreferences: { preload: path.join(__dirname, 'preload.cjs'), contextIsolation: true, sandbox: true, nodeIntegration: false, backgroundThrottling: false },
  })
  state.preview = win
  win.setAlwaysOnTop(true, 'screen-saver')
  setIgnore(win, true)
  win.webContents.on('context-menu', (e) => e.preventDefault())
  win.on('closed', () => {
    if (state.preview === win) state.preview = null
  })
  void devOrFile(win, 'pages/scrollpreview')
    .then(() => {
      if (!win.isDestroyed()) win.showInactive()
    })
    .catch((error) => {
      console.error('[scroll] 拼接预览页面加载失败:', error && error.message)
    })
  return win
}

function refocus() {
  const deps = state.deps
  if (deps && deps.focusPrev) deps.focusPrev()
}

// ---------------------------------------------------------------------------
// 采样循环
// ---------------------------------------------------------------------------

function broadcastMeta(light = false) {
  const session = state.session
  if (!session) return
  const progress = session.progress(light)
  broadcast('capture:scroll:meta', progress)
}

function restartSampler() {
  const epoch = ++state.epoch
  const tick = async () => {
    state.timer = null
    if (epoch !== state.epoch) return
    try {
      await samplerTick(epoch)
    } catch {
      /* 忽略单帧异常 */
    }
    if (epoch === state.epoch && state.session) {
      state.timer = setTimeout(tick, 100)
    }
  }
  state.timer = setTimeout(tick, 60)
}

async function samplerTick(epoch) {
  if (state.paused || !state.session) return
  const session = state.session
  const frame = await grabFrame(session.bounds)
  if (epoch !== state.epoch || state.session !== session || !frame) return
  const changed = !session.lastFrame || !bytesEqual(session.lastFrame, frame.pixels)
  const autoEnabled = state.auto
  const cursorOk = cursorInside(session.bounds)
  let emit = false
  let wheel = null
  let failureMessage = null
  const autoToggled = session.auto !== autoEnabled
  session.auto = autoEnabled
  if (autoToggled) emit = true
  if (changed) {
    session.lastFrame = frame.pixels
    try {
      const progress = session.push(frame)
      if (!progress.message) {
        session.autoStall = 0
        session.failStreak = 0
        session.notice = null
      } else {
        session.failStreak += 1
        if (session.failStreak >= 3) {
          failureMessage = progress.message
          session.notice = progress.message
        }
        if (autoEnabled) {
          state.auto = false
          session.auto = false
          session.autoStall = 0
        }
      }
      emit = true
    } catch (error) {
      session.failStreak += 1
      const message = error instanceof Error ? error.message : String(error)
      if (session.failStreak >= 3) {
        failureMessage = message
        session.notice = message
      }
      if (autoEnabled) {
        state.auto = false
        session.auto = false
        session.autoStall = 0
      }
      emit = true
    }
  }
  if (!autoEnabled && session.notice && session.notice.startsWith('把鼠标移到选区内')) {
    session.notice = null
    emit = true
  }
  if (autoEnabled) {
    if (!cursorOk) {
      const outside = '把鼠标移到选区内以自动滚动'
      if (session.notice !== outside) {
        session.notice = outside
        session.autoStall = 0
        emit = true
      }
    } else {
      if (session.notice === '把鼠标移到选区内以自动滚动') {
        session.notice = null
        emit = true
      }
      // 与 Rust 版一致：只有「画面没变（!changed）」才累计 autoStall ——
      // 滚轮发出去后页面在动，等它稳定下来再发下一次滚轮，避免连续滚过头抛帧。
      if (!changed) {
        session.autoStall += 1
        if (session.autoStall === 1) {
          wheel = [session.axis, autoNotches(session.axis, session.bounds)]
        } else if (session.autoStall >= 22) {
          state.auto = false
          session.auto = false
          session.autoStall = 0
          session.notice = '已滚动到底部，按 A 可继续或点完成'
          emit = true
        }
      }
    }
  }
  if (wheel && autoEnabled && cursorOk) injectWheel(wheel[0], wheel[1])
  if (emit) {
    const progress = session.progress()
    if (failureMessage) progress.message = failureMessage
    broadcast('capture:scroll:meta', progress)
  }
}

function bytesEqual(a, b) {
  if (a.length !== b.length) return false
  // Buffer.equals 是 native memcmp，比 JS 逐字节循环快一个量级（长截图每帧对整屏
  // 做一次比较，几 MB 的循环在 10fps 下足以把主进程拖到掉帧）。
  if (Buffer.isBuffer(a) && Buffer.isBuffer(b)) return a.equals(b)
  const bufA = Buffer.isBuffer(a) ? a : Buffer.from(a.buffer, a.byteOffset, a.byteLength)
  const bufB = Buffer.isBuffer(b) ? b : Buffer.from(b.buffer, b.byteOffset, b.byteLength)
  return bufA.equals(bufB)
}

// ---------------------------------------------------------------------------
// 命令（由 capture.cjs 注册）
// ---------------------------------------------------------------------------

function attach(options) {
  state.deps = options
  state.isDev = !!options.isDev
  state.devUrl = options.devUrl || 'http://localhost:5173'
}

/** 设置选区遮罩信息（拖动选区框后调用） */
function shiftMask(dx, dy) {
  if (!state.maskInfo) return
  const info = state.maskInfo
  const next = { ...info, x: info.x + dx, y: info.y + dy }
  state.maskInfo = next
  if (state.mask && !state.mask.isDestroyed()) {
    state.mask.webContents.send('scroll:mask-info', next)
    try {
      const w = Math.round(next.width)
      const h = Math.round(next.height)
      const hx = Math.round(next.x)
      const hy = Math.round(next.y)
      const hw = Math.round(next.w)
      const hh = Math.round(next.h)
      const rects = []
      if (hy > 0) rects.push({ x: 0, y: 0, width: w, height: hy })
      if (hy + hh < h) rects.push({ x: 0, y: hy + hh, width: w, height: h - (hy + hh) })
      if (hx > 0) rects.push({ x: 0, y: Math.max(0, hy), width: hx, height: Math.min(h, hy + hh) - Math.max(0, hy) })
      const rightW = w - (hx + hw)
      if (rightW > 0) rects.push({ x: hx + hw, y: Math.max(0, hy), width: rightW, height: Math.min(h, hy + hh) - Math.max(0, hy) })
      state.mask.setShape(rects.filter((r) => r.width > 0 && r.height > 0))
    } catch {}
  }
}

// --- 对外暴露 ---

async function start(bounds) {
  if (state.session) return false
  if (!bounds || !bounds.width || !bounds.height) throw new Error('截图区域为空')
  // 选区尺寸以第一帧实际抓到的像素尺寸为准：抓帧用 nativeImage.crop 裁出的
  // 结果可能因取整或 DPI kx/ky 与传入 bounds 差 1px，后续每一帧都会按第一帧宽度
  // 校验，若结果宽度不一致会一直报「帧宽度与选区不一致」。
  const first = await grabFrame(bounds)
  if (!first) return false
  const exact = { ...bounds, width: first.width, height: first.height }
  const session = new ScrollSession(exact, 'y')
  session.push(first)
  session.lastFrame = first.pixels
  session.trimBottom = session.result.height
  state.session = session
  state.auto = false
  state.paused = false
  state.finished = null
  // 预热滚轮注入进程：首次编译约 300ms，提前启动好，第一次滚轮/自动滚动不用等
  ensureWheel()
  restartSampler()
  return true
}

function meta(light) {
  if (!state.session) return null
  return state.session.progress(!!light)
}

/** 主动抓一帧并拼接（滚轮之后调用） */
async function tickImmediate() {
  if (!state.session || state.paused) return false
  const session = state.session
  const frame = await grabFrame(session.bounds)
  if (!frame) return false
  const changed = !session.lastFrame || !bytesEqual(session.lastFrame, frame.pixels)
  if (!changed) return true
  const progress = session.push(frame)
  if (!progress.message) session.lastFrame = frame.pixels
  broadcast('capture:scroll:meta', progress)
  return !progress.message
}

function peekImage() {
  const session = state.session
  if (!session) throw new Error('没有可用的长截图')
  const img = encodeImage(session.result, session.axis, session.trimTop, session.trimBottom)
  return img
}

function trim(top, bottom) {
  const session = state.session
  if (!session) return false
  const h = session.result.height
  if (!h) return false
  const t = Math.min(Math.max(0, Math.round(top)), h - 1)
  const b = Math.max(t + 1, Math.min(Math.round(bottom), h))
  if (t > 0 || b < h) {
    session.result.crop(t, b)
    session.viewTop = Math.min(Math.max(0, session.viewTop - t), Math.max(0, session.result.height - 1))
    session.trimTop = 0
    session.trimBottom = session.result.height
  }
  broadcast('capture:scroll:meta', session.progress())
  return true
}

function shift(dx, dy) {
  const session = state.session
  if (!session) return false
  const axis = session.axis
  const total = Math.round(axis === 'x' ? dx : dy)
  if (total <= 0) return true
  const viewLen = axis === 'x' ? session.bounds.width : session.bounds.height
  const maxStep = Math.max(8, Math.floor(viewLen / 3))
  let remaining = total
  let moved = 0
  return (async () => {
    while (remaining > 0) {
      const step = Math.min(remaining, maxStep)
      const next = { ...session.bounds }
      if (axis === 'x') next.x += step
      else next.y += step
      const frame = await grabFrame(next)
      if (!frame) break
      const oldBounds = session.bounds
      session.bounds = next
      let pushed
      try {
        pushed = session.push(frame)
      } catch {
        session.bounds = oldBounds
        break
      }
      if (pushed.message) {
        session.bounds = oldBounds
        break
      }
      session.lastFrame = frame.pixels
      moved += step
      remaining -= step
    }
    if (moved > 0) {
      const display = electron.screen.getDisplayNearestPoint({ x: Math.round(session.bounds.x), y: Math.round(session.bounds.y) })
      const scale = display.scaleFactor || 1
      const logical = moved / scale
      if (axis === 'x') shiftMask(logical, 0)
      else shiftMask(0, logical)
    }
    broadcast('capture:scroll:meta', session.progress())
    return moved > 0
  })()
}

function finish() {
  const session = state.session
  if (!session) throw new Error('没有可用的长截图')
  state.session = null
  state.auto = false
  state.paused = false
  state.epoch += 1
  if (state.timer) clearTimeout(state.timer)
  state.timer = null
  const image = encodeImage(session.result, session.axis, session.trimTop, session.trimBottom)
  state.finished = image
  return image
}

function takeFinished() {
  const image = state.finished || null
  state.finished = null
  return image
}

function setAuto(on) {
  state.auto = !!on
  const session = state.session
  if (session) {
    session.auto = !!on
    session.autoStall = 0
    if (on) session.notice = null
    else if (session.notice && session.notice.startsWith('把鼠标移到选区内')) session.notice = null
    broadcast('capture:scroll:meta', session.progress())
  }
  return true
}

function setPaused(on) {
  state.paused = !!on
  return true
}

function cancel() {
  state.session = null
  state.auto = false
  state.paused = false
  state.epoch += 1
  if (state.timer) clearTimeout(state.timer)
  state.timer = null
  return true
}

function setAxis(axis) {
  const session = state.session
  if (!session) return false
  const target = axis === 'x' ? 'x' : 'y'
  if (session.axis === target) return true
  const bounds = session.bounds
  let raw = null
  if (session.lastFrame) raw = new Frame(session.result.width || (session.axis === 'x' ? bounds.height : bounds.width), session.axis === 'x' ? bounds.width : bounds.height, session.lastFrame)
  if (!raw) return false
  const next = new ScrollSession(bounds, target)
  try {
    next.push(raw)
  } catch {
    return false
  }
  next.trimBottom = next.result.height
  next.lastFrame = raw.pixels.slice()
  next.auto = state.auto
  next.notice = target === 'x' ? '已切换为横向，重新开始拼接' : '已切换为纵向，重新开始拼接'
  state.session = next
  broadcast('capture:scroll:meta', next.progress())
  return true
}

module.exports = {
  attach,
  state,
  // commands
  start,
  meta,
  tickImmediate,
  peekImage,
  trim,
  shift,
  finish,
  takeFinished,
  setAuto,
  setPaused,
  cancel,
  setAxis,
  injectWheel,
  // windows
  createBarWindow,
  createMaskWindow,
  createPreviewWindow,
  closeWindows,
  refocus,
  // events
  emitToOverlay,
}
