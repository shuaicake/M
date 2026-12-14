'use strict'

const { spawnSync } = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')

const root = path.join(__dirname, '..')
const releaseDir = path.join(root, 'release')
const dirOnly = process.argv.includes('--dir')

const output = spawnSync(process.execPath, [path.join(__dirname, 'prep-release-output.cjs')], {
  cwd: root,
  encoding: 'utf8',
}).stdout.trim()

const args = ['electron-builder', '--win']
if (dirOnly) args.push('--dir')
if (output && output !== path.join(root, 'release')) {
  const rel = path.relative(root, output).replace(/\\/g, '/')
  args.push(`-c.directories.output=${rel}`)
}

// 打包产物只保留最终的 exe：调试产物、差分更新索引和中间解包目录都不留在 release 里。
// 目录被占用（应用未退出、杀毒扫描）时跳过即可，不影响打包结果。
function removeQuiet(target) {
  try {
    fs.rmSync(target, { recursive: true, force: true })
  } catch {
    console.warn(`[pack] 跳过清理（仍被占用）：${target}`)
  }
}

function cleanupRelease(dir) {
  if (!fs.existsSync(dir)) return
  for (const name of ['builder-debug.yml', 'builder-effective-config.yaml']) {
    removeQuiet(path.join(dir, name))
  }
  for (const name of fs.readdirSync(dir)) {
    if (
      name.endsWith('.blockmap') ||
      name.startsWith('win-unpacked') ||
      name.startsWith('build-')
    ) {
      removeQuiet(path.join(dir, name))
    }
  }
}

const startedAt = Date.now()
const result = spawnSync('npx', args, { cwd: root, stdio: 'inherit', shell: true })

/**
 * 打包后自检：确认 app.asar 真的是这次生成的。
 *
 * 前面 `prep-release-output.cjs` 负责把旧的 win-unpacked 整体挪走，但打包链路
 * 一旦被外部条件（目录占用、残留缓存）干扰，就会出现「exe 时间戳是新的、
 * 里面装的还是上一次的内容」—— 排查一次要拆 asar 对比文件哈希，代价太大。
 * 这里用 mtime 一句话兜住：比开工时间还旧就是没重建，直接让本次打包失败，
 * 走 batch 的重试，而不是把旧包当成功交给用户。
 */
function asarIsFresh(dir) {
  const target = path.join(dir, 'win-unpacked', 'resources', 'app.asar')
  if (!fs.existsSync(target)) return true
  const mtime = fs.statSync(target).mtimeMs
  return mtime >= startedAt - 3000
}

if (result.status === 0 && !asarIsFresh(output)) {
  console.error('')
  console.error('[pack] app.asar 没有重新生成：包内仍是上一次的内容。')
  console.error('[pack] 请先完全退出 M（含托盘），删掉 release\\win-unpacked 后重新打包。')
  console.error('')
  process.exit(1)
}

// 输出目录被换成 build-<ts> 时，cleanupRelease 会把整个目录删掉，用户就拿不到包了。
// 这里先把 exe 拷回 release，保证 build.bat 打印的路径永远是有效的。
if (result.status === 0 && output !== releaseDir) {
  for (const name of fs.readdirSync(output)) {
    if (!name.endsWith('.exe')) continue
    try {
      fs.copyFileSync(path.join(output, name), path.join(releaseDir, name))
      console.warn(`[pack] 已复制回 release\\${name}`)
    } catch (error) {
      console.warn(`[pack] 复制 ${name} 失败：${error.message}`)
    }
  }
}

if (result.status === 0 && !dirOnly) {
  cleanupRelease(output)
}
process.exit(result.status ?? 1)