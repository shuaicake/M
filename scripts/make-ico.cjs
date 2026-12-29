'use strict'

const fs = require('node:fs')
const path = require('node:path')
const sharp = require('sharp')

const SRC = path.join(__dirname, '..', 'build', 'icon.png')
const SVG = path.join(__dirname, '..', 'build', 'icon.svg')
const OUT = path.join(__dirname, '..', 'build', 'icon.ico')
const SIZES = [16, 24, 32, 48, 64, 128, 256]

function dibFromRaw(raw, size) {
  const header = Buffer.alloc(40)
  header.writeUInt32LE(40, 0)
  header.writeInt32LE(size, 4)
  header.writeInt32LE(size * 2, 8)
  header.writeUInt16LE(1, 12)
  header.writeUInt16LE(32, 14)
  header.writeUInt32LE(0, 16)
  const maskRow = Math.ceil(size / 32) * 4
  header.writeUInt32LE(size * size * 4 + maskRow * size, 20)

  const pixels = Buffer.alloc(size * size * 4)
  for (let y = 0; y < size; y += 1) {
    const srcRow = (size - 1 - y) * size * 4
    const dstRow = y * size * 4
    for (let x = 0; x < size; x += 1) {
      const s = srcRow + x * 4
      const d = dstRow + x * 4
      pixels[d] = raw[s + 2]
      pixels[d + 1] = raw[s + 1]
      pixels[d + 2] = raw[s]
      pixels[d + 3] = raw[s + 3]
    }
  }

  const mask = Buffer.alloc(maskRow * size)
  return Buffer.concat([header, pixels, mask])
}

async function main() {
  if (fs.existsSync(SVG)) {
    await sharp(SVG, { density: 384 }).resize(1024, 1024).png().toFile(SRC)
    console.log(`icon.svg -> ${SRC}`)
  }

  const images = []
  for (const size of SIZES) {
    const { data } = await sharp(SRC)
      .resize(size, size, { fit: 'cover' })
      .ensureAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true })
    images.push({ size, buffer: dibFromRaw(data, size) })
  }

  const dir = Buffer.alloc(6)
  dir.writeUInt16LE(0, 0)
  dir.writeUInt16LE(1, 2)
  dir.writeUInt16LE(images.length, 4)

  let offset = 6 + images.length * 16
  const entries = images.map(({ size, buffer }) => {
    const entry = Buffer.alloc(16)
    entry[0] = size >= 256 ? 0 : size
    entry[1] = size >= 256 ? 0 : size
    entry[2] = 0
    entry[3] = 0
    entry.writeUInt16LE(1, 4)
    entry.writeUInt16LE(32, 6)
    entry.writeUInt32LE(buffer.length, 8)
    entry.writeUInt32LE(offset, 12)
    offset += buffer.length
    return entry
  })

  fs.writeFileSync(OUT, Buffer.concat([dir, ...entries, ...images.map((i) => i.buffer)]))
  console.log(`icon.ico -> ${OUT} (${SIZES.join(', ')})`)
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
