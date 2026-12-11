/** 把一组画面压成 GIF。颜色收成 256 色，方便区域录屏直接存成动图。 */

export type GifFrame = {
  width: number
  height: number
  pixels: Uint8ClampedArray
  delay: number
}

function paletteColor(index: number) {
  const r = ((index >> 5) & 7) * 36
  const g = ((index >> 2) & 7) * 36
  const b = (index & 3) * 85
  return [r, g, b]
}

function quantize(pixels: Uint8ClampedArray) {
  const out = new Uint8Array(pixels.length / 4)
  for (let i = 0, p = 0; i < pixels.length; i += 4, p += 1) {
    out[p] = ((pixels[i] >> 5) << 5) | ((pixels[i + 1] >> 5) << 2) | (pixels[i + 2] >> 6)
  }
  return out
}

function codeOf(token: string, dict: Map<string, number>) {
  return token.includes(',') ? dict.get(token) || 0 : Number(token)
}

function lzw(indices: Uint8Array) {
  const minCodeSize = 8
  const clear = 1 << minCodeSize
  const eoi = clear + 1
  let codeSize = minCodeSize + 1
  let nextCode = eoi + 1
  const dict = new Map<string, number>()
  const reset = () => {
    dict.clear()
    codeSize = minCodeSize + 1
    nextCode = eoi + 1
  }
  const bytes: number[] = [minCodeSize]
  let bitBuf = 0
  let bitLen = 0
  const chunk: number[] = []
  const emit = (code: number) => {
    bitBuf |= code << bitLen
    bitLen += codeSize
    while (bitLen >= 8) {
      chunk.push(bitBuf & 255)
      bitBuf >>= 8
      bitLen -= 8
      if (chunk.length === 255) {
        bytes.push(255, ...chunk)
        chunk.length = 0
      }
    }
  }
  emit(clear)
  if (indices.length) {
    let token = String(indices[0])
    for (let i = 1; i < indices.length; i += 1) {
      const next = indices[i]
      const joined = `${token},${next}`
      if (dict.has(joined)) {
        token = joined
        continue
      }
      emit(codeOf(token, dict))
      if (nextCode >= 4096) {
        emit(clear)
        reset()
      } else {
        dict.set(joined, nextCode)
        nextCode += 1
        if (nextCode === 1 << codeSize && codeSize < 12) codeSize += 1
      }
      token = String(next)
    }
    emit(codeOf(token, dict))
  }
  emit(eoi)
  if (bitLen > 0) chunk.push(bitBuf & 255)
  if (chunk.length) bytes.push(chunk.length, ...chunk)
  bytes.push(0)
  return bytes
}

function u16(value: number) {
  return [value & 255, (value >> 8) & 255]
}

export function encodeGif(frames: GifFrame[]) {
  const first = frames[0]
  if (!first) return new Uint8Array()
  const width = first.width
  const height = first.height
  const bytes: number[] = [
    0x47, 0x49, 0x46, 0x38, 0x39, 0x61,
    ...u16(width),
    ...u16(height),
    0xf7, 0x00, 0x00,
  ]
  for (let i = 0; i < 256; i += 1) bytes.push(...paletteColor(i))
  bytes.push(
    0x21, 0xff, 0x0b,
    0x4e, 0x45, 0x54, 0x53, 0x43, 0x41, 0x50, 0x45, 0x32, 0x2e, 0x30,
    0x03, 0x01, 0x00, 0x00, 0x00
  )
  for (const frame of frames) {
    const delay = Math.max(2, Math.round(frame.delay / 10))
    bytes.push(0x21, 0xf9, 0x04, 0x08, ...u16(delay), 0x00, 0x00)
    bytes.push(0x2c, 0x00, 0x00, 0x00, 0x00, ...u16(frame.width), ...u16(frame.height), 0x00)
    bytes.push(...lzw(quantize(frame.pixels)))
  }
  bytes.push(0x3b)
  return Uint8Array.from(bytes)
}
