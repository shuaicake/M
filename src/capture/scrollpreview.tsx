/**
 * 长截图侧边预览窗口（PixPin 同款）。
 *
 * 只显示「保留下来」的长图（J/K 裁剪掉的部分直接从预览里消失，裁剪后整张重新等比缩放），
 * 无卡片外壳、无内边距，贴着选区外侧：
 *   · 蓝色框（#3388ff）圈住整张长图（PixPin 官方说明：蓝框内为长图预览）
 *   · 绿色框（#95ec69）圈出当前屏幕画面在长图中的位置；两者贴同一条边时绿框盖住蓝框
 * 窗口本身透明、鼠标穿透、对抓屏不可见。
 */
import '../lib/bridge/install'
import { useEffect, useState } from 'react'
import { createRoot } from 'react-dom/client'
import type { ScrollMeta } from '../types'
import './scrollpreview.css'

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value))

function ScrollPreview() {
  useEffect(() => {
    const block = (event: MouseEvent) => event.preventDefault()
    window.addEventListener('contextmenu', block)
    return () => window.removeEventListener('contextmenu', block)
  }, [])

  const cap = window.m?.capture
  const [meta, setMeta] = useState<ScrollMeta | null>(null)
  const [size, setSize] = useState({ w: window.innerWidth || 260, h: window.innerHeight || 480 })

  useEffect(() => {
    const update = () => {
      if (window.innerWidth > 0 && window.innerHeight > 0) {
        setSize({ w: window.innerWidth, h: window.innerHeight })
      }
    }
    update()
    window.addEventListener('resize', update)
    return () => window.removeEventListener('resize', update)
  }, [])

  useEffect(() => {
    let lastEventAt = 0
    const apply = (next: ScrollMeta) => {
      if (!next || typeof next !== 'object') return
      setMeta((prev) => {
        // 轮询拉回来的是 light 版本（不带缩略图），沿用上一次的图
        const merged: ScrollMeta = next.preview ? next : { ...next, preview: prev?.preview }
        // 不能把 preview 本身拼进比较 key：整张缩略图是几十 KB 的 base64 字符串，
        // 每帧拼接/比较一次会把预览窗拖到掉帧。这里用字符串引用比较（同一份缓存
        // 字符串 === 相同），只在真正变化时才重渲染。
        if (
          prev &&
          prev.width === merged.width &&
          prev.height === merged.height &&
          prev.viewTop === merged.viewTop &&
          prev.frameHeight === merged.frameHeight &&
          prev.trimTop === merged.trimTop &&
          prev.trimBottom === merged.trimBottom &&
          prev.axis === merged.axis &&
          (prev.message || '') === (merged.message || '') &&
          prev.preview === merged.preview
        ) {
          return prev
        }
        return merged
      })
    }
    const off = cap?.onScrollMeta?.((next) => {
      lastEventAt = Date.now()
      apply(next)
    })
    // 兜底轮询：只有事件超过 600ms 没来时（漏投 / 窗口被节流）才主动拉一次，
    // 避免每次 meta 都在主线程重新编码预览图
    const timer = window.setInterval(() => {
      if (Date.now() - lastEventAt < 600) return
      void cap
        ?.scrollMeta?.(true)
        .then((value) => {
          if (value) apply(value)
        })
        .catch(() => {})
    }, 250)
    void cap?.scrollMeta?.(false).then((value) => {
      if (value) apply(value)
    })
    return () => {
      window.clearInterval(timer)
      off?.()
    }
  }, [cap])

  if (!meta || !meta.preview) return null

  const axis = meta.axis === 'x' ? 'x' : 'y'
  const imgW = Math.max(1, meta.width)
  const imgH = Math.max(1, meta.height)
  const axisLen = Math.max(1, axis === 'x' ? imgW : imgH)
  // 裁剪范围（裁剪掉的部分直接不显示，预览 = 裁剪后的长图）
  const trimA = clamp(meta.trimTop ?? 0, 0, axisLen - 1)
  const trimB = clamp(meta.trimBottom ?? axisLen, trimA + 1, axisLen)
  const kept = Math.max(1, trimB - trimA)
  const keptW = axis === 'x' ? kept : imgW
  const keptH = axis === 'y' ? kept : imgH
  // 整张（裁剪后的）长图等比缩放到窗口内（贴左上角），长图越长缩得越小；小图不放大
  const fit = Math.min(size.w / keptW, size.h / keptH, 1)
  const boxW = Math.max(24, Math.round(keptW * fit))
  const boxH = Math.max(24, Math.round(keptH * fit))
  const fullW = Math.max(1, Math.round(imgW * fit))
  const fullH = Math.max(1, Math.round(imgH * fit))
  // 完整长图按 fit 缩放后偏移，让保留段正好落在预览框里
  const imgStyle: React.CSSProperties = {
    position: 'absolute',
    left: axis === 'x' ? -Math.round(trimA * fit) : 0,
    top: axis === 'y' ? -Math.round(trimA * fit) : 0,
    width: fullW,
    height: fullH,
    maxWidth: 'none',
  }
  // 绿框：当前画面在长图中的位置（换算到「保留段」坐标）。
  // 当前画面只要超出保留段（比如裁剪后又往上滚到被裁掉的区域），绿框就整体隐藏 ——
  // PixPin 也是「绿框消失说明当前画面超出了范围」；不能只画半个框，会被裁得残缺难看。
  const vpStartRaw = meta.viewTop
  const vpEndRaw = vpStartRaw + meta.frameHeight
  const vpVisible = vpStartRaw >= trimA - 0.5 && vpEndRaw <= trimB + 0.5 && meta.frameHeight > 0
  const vpStart = ((vpStartRaw - trimA) / kept) * 100
  const vpLen = (meta.frameHeight / kept) * 100
  const viewStyle: React.CSSProperties =
    axis === 'y'
      ? { top: `${vpStart}%`, height: `${Math.max(0.6, vpLen)}%`, left: 0, right: 0 }
      : { left: `${vpStart}%`, width: `${Math.max(0.6, vpLen)}%`, top: 0, bottom: 0 }

  return (
    <div className="scp-root">
      <div className="scp-shot" style={{ width: boxW, height: boxH }}>
        <img className="scp-img" style={imgStyle} src={meta.preview} alt="" draggable={false} />
        {/* 蓝框：整张长图（裁剪后的保留段） */}
        <div className="scp-frame is-whole" />
        {/* 绿框：当前画面在长图里的位置（与蓝框重合时盖住蓝框）；超出保留段时隐藏 */}
        {vpVisible ? <div className="scp-frame is-view" style={viewStyle} /> : null}
      </div>
    </div>
  )
}

const container = document.getElementById('root')
if (container) {
  createRoot(container).render(<ScrollPreview />)
}
