'use strict'

const fs = require('node:fs')
const path = require('node:path')

const root = path.join(__dirname, '..')
const releaseDir = path.join(root, 'release')
const winUnpacked = path.join(releaseDir, 'win-unpacked')
const asar = path.join(winUnpacked, 'resources', 'app.asar')

function tryRemoveAsar() {
  if (!fs.existsSync(asar)) return true
  try {
    fs.unlinkSync(asar)
    return true
  } catch {
    return false
  }
}

function tryRenameWinUnpacked() {
  if (!fs.existsSync(winUnpacked)) return true
  const stale = path.join(releaseDir, `win-unpacked.stale-${Date.now()}`)
  try {
    fs.renameSync(winUnpacked, stale)
    return true
  } catch {
    return false
  }
}

function pickOutputDir() {
  if (tryRemoveAsar() || tryRenameWinUnpacked()) {
    return releaseDir
  }
  const alt = path.join(releaseDir, `build-${Date.now()}`)
  fs.mkdirSync(alt, { recursive: true })
  console.warn('')
  console.warn('[pack] release\\win-unpacked 正被占用（常见：m.exe 未退出、资源管理器打开该目录、杀毒扫描）。')
  console.warn(`[pack] 本次输出目录改为：${path.relative(root, alt)}`)
  console.warn('[pack] 打包结束后请关闭占用进程，再删除旧的 win-unpacked 后重新 dist。')
  console.warn('')
  return alt
}

const output = pickOutputDir()
process.stdout.write(output)