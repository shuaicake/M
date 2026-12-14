'use strict'

const fs = require('node:fs')
const path = require('node:path')

const root = path.join(__dirname, '..')
const releaseDir = path.join(root, 'release')
const winUnpacked = path.join(releaseDir, 'win-unpacked')
const asar = path.join(winUnpacked, 'resources', 'app.asar')

/**
 * 打包前必须把整个 win-unpacked 移走，**不能**只删 resources/app.asar。
 *
 * 之前的写法是「能删 asar 就只用 release 目录」，结果是：asar 删掉后 win-unpacked
 * 里还留着上一版的 m.exe / dll / resources，electron-builder 看到目录存在就**就地修补**，
 * 不再重建 app.asar —— 打出来的 exe 时间戳是新的，里面装的内容却还是上一次的。
 * 表现就是「重新打了包，界面一点没变」。这个坑排查起来极高成本，所以这里只走一条路：
 * 目录必须整体挪开（rename 是原子的，比逐个删除可靠），挪不动就换输出目录。
 */
function pickOutputDir() {
  if (!fs.existsSync(winUnpacked)) return releaseDir

  // 顺手清掉历史遗留的 stale 目录，避免 release 越堆越大
  for (const name of fs.readdirSync(releaseDir)) {
    if (name.startsWith('win-unpacked.stale-') || name.startsWith('build-')) {
      try {
        fs.rmSync(path.join(releaseDir, name), { recursive: true, force: true })
      } catch {
        /* 还占着就下次再说，不影响本次打包 */
      }
    }
  }

  const stale = path.join(releaseDir, `win-unpacked.stale-${Date.now()}`)
  try {
    fs.renameSync(winUnpacked, stale)
    return releaseDir
  } catch {
    /* 掉到下面换目录 */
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
