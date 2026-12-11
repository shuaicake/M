import { bridge } from './bridge'
import { useWeft } from '../store'

function joinPath(dir: string, relative: string) {
  const parts = `${dir}/${relative}`.split(/[\\/]/)
  const stack: string[] = []
  parts.forEach((part, index) => {
    if (!part && index === 0) {
      stack.push('')
      return
    }
    if (part === '.' || part === '') return
    if (part === '..') {
      stack.pop()
      return
    }
    stack.push(part)
  })
  return stack.join('/')
}

function resolveAbsolute(docPath: string, source: string) {
  if (/^[A-Za-z]:[\\/]/.test(source)) return source
  if (/^file:\/\//i.test(source)) return decodeURI(source.replace(/^file:\/\/\/?/i, ''))
  const base = docPath.replace(/[\\/][^\\/]*$/, '')
  let relative = source
  try {
    relative = decodeURI(source)
  } catch {
    /* 非法转义时保留原样 */
  }
  return joinPath(base, relative)
}

export interface ImagePathInfo {
  /** 在大图灯箱里展示的路径文字 */
  text: string
  /** 是否有可定位的本地路径 */
  local: boolean
}

/** 图片在大图灯箱里显示的路径信息；演示文件 / 内嵌图 / 网络图给出说明性文字 */
export function imagePathInfo(docPath: string, raw: string): ImagePathInfo {
  if (!docPath || docPath.startsWith('weft://')) {
    return { text: '演示文件中的图片，没有本地路径', local: false }
  }
  const source = (raw || '').trim()
  if (!source) return { text: '', local: false }
  if (/^data:/i.test(source)) return { text: '内嵌图片，没有本地路径', local: false }
  if (/^https?:/i.test(source)) return { text: source, local: false }
  return { text: resolveAbsolute(docPath, source), local: true }
}

/** Ctrl+单击图片：在文件管理器中定位原图；knownAbsolute 用于已解析过本地路径的场景 */
export function revealImagePath(docPath: string, raw: string, knownAbsolute?: string) {
  if (!docPath || docPath.startsWith('weft://')) {
    useWeft.getState().showToast('演示文件不支持查看图片路径')
    return
  }
  const source = (raw || '').trim()
  if (!source && !knownAbsolute) return
  let absolute = knownAbsolute
  if (!absolute) {
    if (/^data:/i.test(source)) {
      useWeft.getState().showToast('这张图片是内嵌数据，没有本地路径')
      return
    }
    if (/^https?:/i.test(source)) {
      useWeft.getState().showToast('这是网络图片，没有本地路径')
      return
    }
    absolute = resolveAbsolute(docPath, source)
  }
  void bridge.fs
    .exists(absolute)
    .then((found) => {
      if (!found) {
        useWeft.getState().showToast(`没有找到 ${absolute}`, 'error')
        return
      }
      void bridge.fs.showInFolder(absolute)
    })
    .catch(() => useWeft.getState().showToast('无法定位这个路径', 'error'))
}
