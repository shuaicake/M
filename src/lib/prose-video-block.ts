/**
 * 文档内嵌视频：ProseMirror 插件。
 *
 * `![说明](assets/demo.mp4)` 在文档模型里仍是 Crepe 的 image-block 节点（序列化保真不变），
 * 这里只改视图层：
 *   1. 给每个「src 是视频」的图片节点挂 Decoration.node 标记（class `weft-video-block`），
 *      CSS 把节点自带的图片块彻底隐藏（编辑态、阅读态都隐藏），避免空块占位与光标落进去；
 *   2. 在节点位置挂一个空的占位 widget（`.weft-embed-video-host`），外层 React 的 EmbeddedVideo
 *      把共用播放器 portal 到这个占位上。widget 的 stopEvent 让 ProseMirror 忽略播放器内部的
 *      鼠标 / 键盘 / 滚轮事件，编辑时点控件不会移动正文光标，打字也不会被播放器快捷键干扰；
 *   3. 编辑态与阅读态用同一套渲染，外观、按钮、尺寸保持一致。
 */
import { Plugin, PluginKey } from '@milkdown/kit/prose/state'
import { Decoration, DecorationSet } from '@milkdown/kit/prose/view'
import type { Node as ProseNode } from '@milkdown/kit/prose/model'
import { VIDEO_EXT } from './file-kinds'

function extOf(path: string) {
  const match = /\.[^./\\]+$/.exec(path.split(/[?#]/)[0])
  return match ? match[0].toLowerCase() : ''
}

/** 只看扩展名的纯函数：路径是否指向视频（不碰磁盘、不依赖运行时） */
export function isVideoPathLike(src: string) {
  if (!src) return false
  return VIDEO_EXT.has(extOf(src.trim()))
}

/** 从 image / image-block 节点取视频 src；不是视频返回 null */
export function videoSrcOfNode(node: ProseNode): string | null {
  if (node.type.name !== 'image' && node.type.name !== 'image-block') return null
  const src = String(node.attrs?.src ?? '')
  return isVideoPathLike(src) ? src : null
}

export interface EmbeddedVideoInfo {
  /** ProseMirror 文档内位置（React key / 锚点定位用） */
  pos: number
  /** 文档里写的原始 src（相对或绝对路径） */
  src: string
  /** alt / 图注文字 */
  caption: string
}

/** 渲染用的视频列表是否等价：只比 src / caption / 顺序，不比 pos（前面打字会挪 pos，但画面不需要重渲染） */
export function sameEmbeddedVideos(a: EmbeddedVideoInfo[], b: EmbeddedVideoInfo[]): boolean {
  return (
    a.length === b.length &&
    a.every((item, index) => item.src === b[index].src && item.caption === b[index].caption)
  )
}

/** 收集文档里所有视频节点（编辑态 / 阅读态 React 渲染与导出兜底用） */
export function collectEmbeddedVideos(doc: ProseNode): EmbeddedVideoInfo[] {
  const found: EmbeddedVideoInfo[] = []
  doc.descendants((node, pos) => {
    const src = videoSrcOfNode(node)
    if (src) {
      const caption = String(node.attrs?.alt ?? node.attrs?.caption ?? '')
      found.push({ pos, src, caption })
    }
    return true
  })
  return found
}

export const VIDEO_BLOCK_CLASS = 'weft-video-block'
export const VIDEO_BLOCK_SRC_ATTR = 'data-weft-video-src'
export const VIDEO_BLOCK_CAPTION_ATTR = 'data-weft-video-caption'

/** 从 DOM 上读回视频节点的元信息（用于「进入播放器」按钮与阅读态定位） */
export function videoInfoFromDom(el: Element | null): { src: string; caption: string } | null {
  const host = el?.closest(`[${VIDEO_BLOCK_SRC_ATTR}]`)
  if (!host) return null
  return {
    src: host.getAttribute(VIDEO_BLOCK_SRC_ATTR) || '',
    caption: host.getAttribute(VIDEO_BLOCK_CAPTION_ATTR) || '',
  }
}

export const videoBlockPluginKey = new PluginKey('weft-video-block')

function createHostWidget(index: number, src: string): HTMLElement {
  const host = document.createElement('div')
  host.className = 'weft-embed-video-host'
  host.dataset.videoIndex = String(index)
  host.dataset.videoSrc = src
  return host
}

function buildDecorations(doc: ProseNode): DecorationSet {
  const videos = collectEmbeddedVideos(doc)
  if (!videos.length) return DecorationSet.empty
  const decos: Decoration[] = []
  videos.forEach(({ pos, src, caption }, index) => {
    const node = doc.nodeAt(pos)
    if (!node) return
    // 标记真实节点（CSS 在两种模式下都把它隐藏，只留占位 widget 显示播放器）
    decos.push(
      Decoration.node(pos, pos + node.nodeSize, {
        class: VIDEO_BLOCK_CLASS,
        [VIDEO_BLOCK_SRC_ATTR]: src,
        [VIDEO_BLOCK_CAPTION_ATTR]: caption,
      })
    )
    // 空占位 widget：EmbeddedVideo 用 portal 把播放器渲染进来。
    // key 按出现顺序（不随 pos 漂移）：正文里别处打字时 ProseMirror 复用同一个 host DOM，
    // 正在播放的视频不会被重建、不会跳回 0 秒；
    // toDOM 用函数形式：ProseMirror 在 key 相同时复用已有 widget 节点（toDOM.parentNode 检查）。
    // stopEvent 返回 true：播放器内部的鼠标 / 键盘事件不交给 ProseMirror 处理，
    // 编辑时点播放器控件不会挪动正文光标，输入也不会触发编辑器快捷键。
    decos.push(
      Decoration.widget(pos, () => createHostWidget(index, src), {
        side: -1,
        key: `weft-video-host:${index}:${src}`,
        ignoreSelection: true,
        stopEvent: () => true,
      })
    )
  })
  return DecorationSet.create(doc, decos)
}

/**
 * 插件：给视频节点打标记并在原位放播放器锚点。
 * 文档结构始终不变，所以撤销/重做、保存、源码模式、导出都不受影响。
 */
export function createVideoBlockPlugin() {
  return new Plugin({
    key: videoBlockPluginKey,
    props: {
      decorations(state) {
        return buildDecorations(state.doc)
      },
    },
  })
}
