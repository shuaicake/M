'use strict'

const { spawnSync } = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')

const root = path.join(__dirname, '..')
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

const result = spawnSync('npx', args, { cwd: root, stdio: 'inherit', shell: true })
if (result.status === 0 && !dirOnly) {
  cleanupRelease(output)
}
process.exit(result.status ?? 1)