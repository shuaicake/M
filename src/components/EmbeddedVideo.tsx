import { memo, useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from 'react'
import { createPortal } from 'react-dom'
import { bridge } from '../lib/bridge'
import { useWeft } from '../store'
import { clamp, mediaUrl } from '../lib/video-media'
import { VIDEO_EXT } from '../lib/file-kinds'
import { Icon } from './Icons'
import { VideoPlayer } from './VideoPlayer'

/**
 * Markdown 内嵌视频（编辑态与阅读态共用）：接收文档里写的原始 src（相对路径或绝对路径 / 在线直链），
 * 自己解析成 m-media:// 地址，再交给共用的 VideoPlayer 渲染。
 *
 * - 编辑态与阅读态外观完全一致：同一套自绘控制栏，不使用浏览器原生 controls；
 * - 尺寸按视频真实宽高比铺满正文宽度（竖屏视频限制高度），不再出现左右黑边；
 * - 视频下方只显示一行名字（`![名字](路径)` 里的名字，单行超长省略）；没有名字时行高照占（透明占位），
 *   悬停视频 / 键盘选中节点时才浮出「添加说明…」；
 * - 编辑态点名字（或视频画面）后，这一行原位变成 Markdown 原文 `![名字](链接)`，名字 / 链接是两个行内输入框
 *   直接编辑；行高固定、不参与正文排版，进入 / 退出编辑文档高度不变、下方内容不会抖动；回车或点外面保存，Esc 取消；
 *   同一时刻只允许一个内嵌视频处于行内编辑（点另一个视频会先把上一个保存）；
 * - 右上角按钮常显：本地是「在播放器中打开」「打开所在位置」，在线直链是「复制链接」「在浏览器中打开」；
 * - 同一时刻只让一个内嵌视频在播；不自动播放；
 * - 找不到文件时给出明确占位与「用系统播放器打开 / 重试 / 打开所在位置」。
 */

interface Props {
  src: string
  caption?: string
  docPath: string | null
  /** 在文档中第几个视频（0 起）：外层用它在正文里放一个锚点，组件 portal 到锚点上随文档滚动 */
  index?: number
  /** 编辑态：点头像／按行内原文改名字 / 链接；阅读态只读 */
  editable?: boolean
  /** 所属编辑器容器：锚点查找 / MutationObserver 都限制在本窗格内，分屏时不会串到别的编辑器 */
  scopeRef?: { readonly current: HTMLElement | null }
  /** 编辑态提交行内编辑时回调：caption 为 null 表示没改名字，空串表示清空 */
  onVideoInfoChange?: (next: { src: string; caption: string | null }) => void
  onOpenPlayer?: (absolutePath: string) => void
}

/** 名字输入框上限（与 maxLength 保持一致，粘贴整段 Markdown 时也按它截断） */
const CAPTION_MAX = 200

/** 同一时刻只允许一个内嵌视频处于行内编辑：后进入的先把前一个提交保存，避免两行同时停在编辑态 */
let closeActiveEditor: (() => void) | null = null

/** 用 <canvas> 量文本宽度：输入框宽度按内容伸缩，看起来就是 Markdown 原文而不是一排定宽表单 */
let measureCanvas: HTMLCanvasElement | null = null
function fitInputWidth(input: HTMLInputElement | null, text: string, maxWidth: number) {
  if (!input) return
  if (!measureCanvas) measureCanvas = document.createElement('canvas')
  const ctx = measureCanvas.getContext('2d')
  if (!ctx) return
  const style = window.getComputedStyle(input)
  ctx.font = `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`
  const spacing = Number.parseFloat(style.letterSpacing) || 0
  const width = ctx.measureText(text || ' ').width + Math.max(0, text.length - 1) * spacing
  input.style.width = `${Math.min(maxWidth, Math.max(10, Math.ceil(width) + 2))}px`
}

/** 只关心终态：缺文件。解码失败由 VideoPlayer 自己的错误态处理 */
type Phase = 'idle' | 'missing'

function joinPath(dir: string, relative: string) {
  const parts = `${dir}/${relative}`.split(/[\\/]/)
  const stack: string[] = []
  for (let index = 0; index < parts.length; index += 1) {
    const segment = parts[index]
    if (index === 0 && !segment) {
      stack.push('')
      continue
    }
    if (!segment || segment === '.') continue
    if (segment === '..') {
      stack.pop()
      continue
    }
    stack.push(segment)
  }
  return stack.join('/')
}

/** 文档里写的 src → 绝对路径（http / 协议相对等在线地址返回 null） */
export function resolveEmbeddedVideoPath(src: string, docPath: string | null): string | null {
  const raw = (src || '').trim()
  if (!raw) return null
  if (/^(https?:)?\/\//i.test(raw) || /^(m-media:|data:|blob:)/i.test(raw)) return null
  if (/^[A-Za-z]:[\\/]/.test(raw)) return raw
  const base = (docPath || '').replace(/[\\/][^\\/]*$/, '').replace(/\//g, '/')
  return joinPath(base, raw)
}

/** 在线链接的显示文件名：取路径最后一段并去掉查询参数 / 哈希 */
export function remoteVideoName(url: string) {
  const raw = (url || '').trim()
  const normalized = raw.startsWith('//') ? `https:${raw}` : raw
  try {
    const parsed = new URL(normalized)
    const last = parsed.pathname.split('/').filter(Boolean).pop() || parsed.hostname
    return decodeURIComponent(last)
  } catch {
    return raw.split(/[?#]/)[0].split('/').pop() || raw
  }
}

/**
 * 提交前初检链接：
 * - 空链接、m3u8 流媒体、网页地址 / 非视频扩展名 / 没有扩展名的在线地址直接拦下，返回给用户看的提示；
 * - 本地路径与在线直链都要求是支持的视频扩展名（允许 `.mp4?token=...` 这类查询参数 / 哈希）；
 * - 校验规则必须与 prose-video-block 的 `isVideoPathLike` 一致：插件只按扩展名识别视频，
 *   这里放过的写法保存后必须仍然是视频，否则播放器会消失、节点退回成普通图片。
 */
function srcProblem(value: string): string | null {
  const trimmed = value.trim()
  if (!trimmed) return '链接不能为空，请填写视频路径或直链'
  const clean = trimmed.split(/[?#]/)[0]
  const extMatch = /\.[^./\\]+$/.exec(clean)
  const ext = extMatch ? extMatch[0].toLowerCase() : ''
  if (ext === '.m3u8') return '暂不支持 m3u8 流媒体链接，请改用 mp4 / webm 等视频文件或直链'
  if (/^(https?:)?\/\//i.test(trimmed)) {
    if (!ext || !VIDEO_EXT.has(ext)) {
      return '只支持以 .mp4 / .m4v / .webm / .mov / .ogv 结尾的视频直链，不支持网页链接或没有扩展名的地址'
    }
    return null
  }
  if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed) && !/^[A-Za-z]:[\\/]/.test(trimmed)) {
    return '只支持本地视频路径（如 assets/demo.mp4）或 https:// 视频直链'
  }
  if (!VIDEO_EXT.has(ext)) return '只支持 mp4 / m4v / webm / mov / ogv 视频文件'
  return null
}

/** 粘贴整段 Markdown `![名字](链接)` 时自动拆成名字 / 链接两个输入框的值 */
function parseMarkdownVideo(text: string): { caption: string; src: string } | null {
  const value = text.trim()
  // 名字部分用「转义字符 | 非 ] 非 \」的线性分组：两个分支首字符不重叠，避免回溯
  const match = /^!\[((?:\\[\s\S]|[^\]\\])*)\]\(\s*(?:<([^>]+)>|([^\s)]+))(?:\s+(?:"[^"]*"|'[^']*'))?\s*\)$/.exec(value)
  if (!match) return null
  const src = (match[2] || match[3] || '').trim()
  if (!src) return null
  return { caption: match[1].replace(/\\([\\[\]])/g, '$1'), src }
}

export function EmbeddedVideoBase({
  src,
  caption,
  docPath,
  index,
  editable = false,
  scopeRef,
  onVideoInfoChange,
  onOpenPlayer,
}: Props) {
  const [phase, setPhase] = useState<Phase>('idle')
  const [errorText, setErrorText] = useState('')
  const [mounted, setMounted] = useState(false)
  const [nonce, setNonce] = useState(0)
  /** 视频真实宽高比，loadedmetadata 后拿到；未拿到前先用 16:9 占位 */
  const [aspect, setAspect] = useState<number | null>(null)
  /**
   * 图注行内编辑（编辑态；不弹窗）：
   * - 平时只显示名字一行（阅读态同款）；
   * - 点名字（或视频画面）后，这一行原位切换成 Markdown 原文 `![名字](链接)`，
   *   名字 / 链接分别是两个行内输入框盖在原文对应位置，可直接改；
   * - 行高固定，输入框 absolute 定位，进出编辑不改文档高度、下方内容不抖动。
   */
  const [editing, setEditing] = useState(false)
  const [draftCaption, setDraftCaption] = useState('')
  const [draftSrc, setDraftSrc] = useState('')
  const skipBlurRef = useRef(false)
  /** 编辑结束后的焦点保护窗口截止时间（performance.now）；窗口内焦点掉到 body 就补回播放器 */
  const keepFocusUntilRef = useRef(0)
  const wrapperRef = useRef<HTMLDivElement>(null)
  const captionInputRef = useRef<HTMLInputElement>(null)
  const srcInputRef = useRef<HTMLInputElement>(null)
  /** 正文里该视频节点对应的占位元素；组件把自己的挂载节点搬进去，跟着文档滚动 */
  const [anchor, setAnchor] = useState<HTMLElement | null>(null)
  const anchorRef = useRef<HTMLElement | null>(null)
  /** 自有的常驻挂载节点：即使 ProseMirror 因位置变化换掉占位 widget，也只搬这个节点，
      不换 React 容器 → 视频不会重新挂载、播放进度不丢 */
  const mountRef = useRef<HTMLDivElement | null>(null)
  if (!mountRef.current) {
    const el = document.createElement('div')
    el.className = 'weft-embed-video-mount'
    // 真正的 React 容器是 mount 里面这层：ProseMirror 只搬 mount（常驻），React 只管 content
    const inner = document.createElement('div')
    inner.className = 'weft-embed-video-inner'
    el.appendChild(inner)
    mountRef.current = el
  }
  const mount = mountRef.current
  // ProseMirror 只搬常驻的 mount（里面是 inner）；React 认的是 inner 子节点 —— 二者互不干扰
  const portalTarget = (mount.firstElementChild as HTMLDivElement | null) ?? mount
  const absolute = resolveEmbeddedVideoPath(src, docPath)
  const trimmedSrc = src.trim()
  const isRemote = /^(https?:)?\/\//i.test(trimmedSrc)
  /** 协议相对地址（//cdn...）播放 / 打开时补成 https: */
  const remoteSrc = trimmedSrc.startsWith('//') ? `https:${trimmedSrc}` : trimmedSrc
  const captionText = caption || ''

  // 找到本窗格正文里的占位锚点：按出现顺序的 data-video-index 匹配（不随文档位置漂移）。
  // 关键是只在所属编辑器的容器（scopeRef）里查：分屏时多个编辑器同时有第 0 个视频，
  // 不限定范围会查到别的窗格的 host，把播放器搬错地方、顶掉对方的节点。
  useLayoutEffect(() => {
    if (index == null) {
      anchorRef.current = null
      setAnchor(null)
      return
    }
    const scope = scopeRef?.current ?? null
    const find = () => {
      const selector = `.weft-embed-video-host[data-video-index="${index}"]`
      return scope
        ? scope.querySelector<HTMLElement>(selector)
        : document.querySelector<HTMLElement>(selector)
    }
    const initial = find()
    anchorRef.current = initial
    setAnchor(initial)
    // 只观察本窗格编辑器自己的 ProseMirror 容器；锚点还在文档里时直接跳过，
    // 正文打字 / 播放器更新时间（在 mount 内部）都不再做 querySelector + setState
    const root =
      scope?.querySelector<HTMLElement>('.ProseMirror') ??
      scope ??
      document.querySelector<HTMLElement>('.milkdown .ProseMirror') ??
      document.querySelector<HTMLElement>('.milkdown') ??
      document.body
    const observer = new MutationObserver(() => {
      if (anchorRef.current?.isConnected) return
      const next = find()
      if (!next) return
      anchorRef.current = next
      setAnchor(next)
    })
    observer.observe(root, { childList: true, subtree: true })
    return () => observer.disconnect()
  }, [index, src, scopeRef])

  // 把常驻挂载节点搬进当前锚点（锚点被换掉时只移动节点，不重挂 React 树）
  useLayoutEffect(() => {
    if (!anchor) return
    if (mount.parentElement !== anchor) {
      // 搬动 DOM 会让里面的焦点元素（如刚保存后聚焦的播放器 .vp）失焦到 body，
      // 焦点一掉 Ctrl+Z 就传不到编辑器键盘处理里；搬完把焦点还回去
      const active = document.activeElement
      const keepFocus = active instanceof HTMLElement && mount.contains(active)
      anchor.replaceChildren(mount)
      if (keepFocus && active.isConnected) active.focus({ preventScroll: true })
    }
  }, [anchor, mount])

  // 锚点出现后不立刻建 <video>：进入滚动视口前后 600px 再挂载，长文档里多视频不会一打开就同时 preload 元数据。
  // root 用编辑器自己的滚动容器（.editor-scroll），rootMargin 才能真正越过滚动裁剪提前预加载；
  // 当前位置已经靠近时同步挂载，不依赖观察器首帧；不支持 IntersectionObserver 时直接挂载。
  useEffect(() => {
    if (mounted || !anchor) return
    if (typeof IntersectionObserver === 'undefined') {
      setMounted(true)
      return
    }
    const margin = 600
    const scroller = anchor.closest<HTMLElement>('.editor-scroll')
    const root = scroller && scroller.clientHeight > 0 ? scroller : null
    const rect = anchor.getBoundingClientRect()
    const rootRect = root
      ? root.getBoundingClientRect()
      : { top: 0, bottom: window.innerHeight || document.documentElement.clientHeight || 0 }
    if (rect.bottom >= rootRect.top - margin && rect.top <= rootRect.bottom + margin) {
      setMounted(true)
      return
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (!entries.some((entry) => entry.isIntersecting)) return
        setMounted(true)
        observer.disconnect()
      },
      { root, rootMargin: `${margin}px 0px` }
    )
    observer.observe(anchor)
    return () => observer.disconnect()
  }, [mounted, anchor])

  // 切换源 / 重试时清掉旧状态
  useEffect(() => {
    setPhase('idle')
    setErrorText('')
    setAspect(null)
    setEditing(false)
  }, [src, docPath, nonce])

  // 后台确认本地文件是否存在：缺文件 / 指向文件夹才切到 missing 占位
  useEffect(() => {
    if (!mounted || !absolute) return
    let cancelled = false
    void bridge.fs
      .stat(absolute)
      .then((info) => {
        if (cancelled) return
        if (info.isDir) {
          setPhase('missing')
          setErrorText(`路径指向的是文件夹，不是视频文件：${absolute}`)
        }
      })
      .catch(() => {
        if (cancelled) return
        setPhase('missing')
        setErrorText(`找不到这个视频文件：${absolute}。若文档是从别处拷贝来的，请把视频一起带上，或改用绝对路径引用。`)
      })
    return () => {
      cancelled = true
    }
  }, [mounted, absolute, nonce])

  // 同一时刻只让一个内嵌视频在播
  useEffect(() => {
    if (!mounted || phase === 'missing') return
    const video = wrapperRef.current?.querySelector('video')
    if (!video) return
    const onPlay = () => {
      document.querySelectorAll<HTMLVideoElement>('.weft-embed-video video').forEach((other) => {
        if (other !== video && !other.paused) other.pause()
      })
    }
    video.addEventListener('play', onPlay)
    return () => video.removeEventListener('play', onPlay)
  }, [mounted, phase, nonce, aspect])

  /* ------------------------------ 行内编辑（名字 + 链接） ------------------------------ */

  /** 进入行内编辑：这一行变成 Markdown 原文 ![名字](链接)，名字聚焦并全选 */
  const beginEdit = () => {
    if (!editable || !onVideoInfoChange) return
    // 先把正在编辑的另一个视频提交保存，保证同一时刻只有一行在编辑
    const closeOther = closeActiveEditor
    if (closeOther) {
      closeActiveEditor = null
      closeOther()
    }
    skipBlurRef.current = false
    setDraftCaption(captionText)
    setDraftSrc(src)
    setEditing(true)
  }

  /**
   * 提交 / 取消后把焦点还给播放器，让 Ctrl+Z 继续由正文编辑器的统一撤销栈接管。
   * keepFocusUntilRef 是保护窗口：落盘刷新 / 重锚点等异步更新可能稍后又把焦点弄掉到 body，
   * 窗口内一旦发现焦点落空就补回 .vp；用户一点别处立即失效，绝不抢焦点
   */
  const refocusPlayerIfLost = () => {
    if (performance.now() > keepFocusUntilRef.current) return
    const active = document.activeElement
    if (active && active !== document.body) return
    wrapperRef.current?.querySelector<HTMLElement>('.vp')?.focus({ preventScroll: true })
  }

  const submitEdit = (refocusVideo: boolean) => {
    if (!editing) return
    const rawSrc = draftSrc.trim()
    // 改了链接才校验；只改名字时即使原链接本身不合法也允许保存名字
    const problem = rawSrc !== src ? srcProblem(rawSrc) : null
    if (problem) {
      useWeft.getState().showToast(problem)
      if (refocusVideo) {
        // 回车 / 点画面提交：留在编辑态，聚焦并全选链接框方便直接改
        srcInputRef.current?.focus({ preventScroll: true })
        srcInputRef.current?.select()
        return
      }
      // 失焦（点外面）：保留原链接，只保存名字修改并收起，不把用户卡在编辑态
    }
    // 名字允许清空（写回 ![](url)）；链接不允许留空，非法时保持原值
    const nextSrc = problem ? src : rawSrc
    const nextCaption = draftCaption.trim()
    const captionChanged = nextCaption !== captionText
    // 收起输入框时浏览器可能补一发 focusout/blur，别让它重复提交一次
    skipBlurRef.current = true
    setEditing(false)
    if (refocusVideo) keepFocusUntilRef.current = performance.now() + 3000
    if (!onVideoInfoChange) return
    if (nextSrc !== src || captionChanged) {
      onVideoInfoChange({ src: nextSrc, caption: captionChanged ? nextCaption : null })
    }
  }

  /** 失焦：relatedTarget 还是本行里的另一个输入框时不提交（点链接框而不是名字框时）；失焦到外面才保存 */
  const handleFieldBlur = (event: React.FocusEvent<HTMLInputElement>) => {
    if (skipBlurRef.current) {
      skipBlurRef.current = false
      return
    }
    const next = event.relatedTarget
    if (next instanceof Element && next.closest('.weft-embed-video__caption-line')) return
    submitEdit(false)
  }

  // 供「关闭上一个编辑」调用：始终取最新一次渲染的提交逻辑（草稿值不会过期）
  const submitRef = useRef<() => void>(() => {})
  submitRef.current = () => submitEdit(false)
  useEffect(() => {
    if (!editing) return
    const close = () => submitRef.current()
    closeActiveEditor = close
    return () => {
      if (closeActiveEditor === close) closeActiveEditor = null
    }
  }, [editing])

  const cancelEdit = () => {
    skipBlurRef.current = true
    setEditing(false)
    keepFocusUntilRef.current = performance.now() + 1500
  }

  /** 粘贴整段 `![名字](链接)` 时自动拆到两个输入框 */
  const handleFieldPaste = (event: React.ClipboardEvent<HTMLInputElement>) => {
    const text = event.clipboardData?.getData('text/plain') || ''
    const parsed = parseMarkdownVideo(text)
    if (!parsed) return
    event.preventDefault()
    setDraftCaption(parsed.caption.slice(0, CAPTION_MAX))
    setDraftSrc(parsed.src)
  }

  /** 名字 / 链接两个输入框之间用键盘跨越：光标放到目标框的首 / 尾 */
  const focusMarkdownField = (field: 'caption' | 'src', caret: 'start' | 'end') => {
    const target = field === 'caption' ? captionInputRef.current : srcInputRef.current
    if (!target) return
    target.focus({ preventScroll: true })
    const pos = caret === 'start' ? 0 : target.value.length
    try {
      target.setSelectionRange(pos, pos)
    } catch {
      /* 忽略 */
    }
  }

  // 编辑结束（提交 / 取消 / 换链接）后的这一帧就把焦点落回播放器：
  // 用 useLayoutEffect 同步执行，不依赖 requestAnimationFrame（窗口被遮挡时 rAF 会被暂停）
  useLayoutEffect(() => {
    if (editing) return
    refocusPlayerIfLost()
  }, [editing, src, nonce])

  // 保护窗口内：焦点因异步重排 / 保存刷新掉到 body（focusout 到外面）时补回播放器
  useEffect(() => {
    const onPointerDown = () => {
      keepFocusUntilRef.current = 0
    }
    const onFocusOut = (event: FocusEvent) => {
      if (performance.now() > keepFocusUntilRef.current) return
      const root = wrapperRef.current
      if (!root || !(event.target instanceof Node) || !root.contains(event.target)) return
      const next = event.relatedTarget
      if (next instanceof Node && root.contains(next)) return
      window.setTimeout(refocusPlayerIfLost, 0)
    }
    document.addEventListener('pointerdown', onPointerDown, true)
    document.addEventListener('focusout', onFocusOut, true)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true)
      document.removeEventListener('focusout', onFocusOut, true)
    }
  }, [])

  // 进编辑：名字输入框聚焦并全选
  useEffect(() => {
    if (!editing) return
    const focusInput = () => {
      const input = wrapperRef.current?.querySelector<HTMLInputElement>('.weft-embed-video__md-input.is-caption')
      if (!input) return false
      input.focus({ preventScroll: true })
      input.select()
      return document.activeElement === input
    }
    // 挂载 / 替换后先直接 focus；浏览器若把焦点抢回（点击、ProseMirror）再补一次
    focusInput()
    const raf = requestAnimationFrame(() => {
      if (!focusInput()) requestAnimationFrame(focusInput)
    })
    return () => cancelAnimationFrame(raf)
  }, [editing])

  // 输入框按内容实时伸缩：名字最多 260px、链接最多 520px，超长时框内横向滚动，整行不把正文撑破；
  // 内容为空时按 placeholder 文案量宽，避免清空链接后框缩成十几像素、提示文字被裁掉
  useLayoutEffect(() => {
    if (!editing) return
    const captionWidthText = draftCaption || captionInputRef.current?.placeholder || '名字'
    const srcWidthText = draftSrc || srcInputRef.current?.placeholder || '链接'
    fitInputWidth(captionInputRef.current, captionWidthText, 260)
    fitInputWidth(srcInputRef.current, srcWidthText, 520)
  }, [editing, draftCaption, draftSrc])

  // 编辑期间：Esc 取消；点击这一行 / 输入框之外关闭并保存；点输入框本身或两个输入框之间不关
  useEffect(() => {
    if (!editing) return
    const onKey = (event: KeyboardEvent) => {
      // 输入法组合期间的 Esc 是取消候选词，不能顺手把整次行内编辑关掉丢掉改动
      if (event.isComposing || event.keyCode === 229) return
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        cancelEdit()
      }
    }
    // 点在本行非输入区域（括号 / 空白）上时不要抢走焦点，避免整行收起
    const onMouseDownCapture = (event: MouseEvent) => {
      const t = event.target
      if (!(t instanceof Element) || !t.closest('.weft-embed-video__caption-line')) return
      if (t instanceof HTMLElement && t.tagName !== 'INPUT') event.preventDefault()
    }
    window.addEventListener('keydown', onKey, true)
    document.addEventListener('mousedown', onMouseDownCapture, true)
    return () => {
      window.removeEventListener('keydown', onKey, true)
      document.removeEventListener('mousedown', onMouseDownCapture, true)
    }
  }, [editing])

  // 编辑态：捕获阶段拦下画面上的 pointerdown / click，阻止 VideoPlayer 的单双击播放 / 全屏，改为进入行内编辑；
  // 只拦画面本身（.vp__frame）和缺文件占位；控制栏、右上角按钮、错误页按钮、名字按钮照常工作。
  const pointerDownOnFrameRef = useRef(false)
  const canEdit = editable && Boolean(onVideoInfoChange)
  useEffect(() => {
    if (!canEdit) return
    const root = mountRef.current
    if (!root) return
    const inThis = (target: EventTarget | null): Element | null => {
      if (!(target instanceof Element)) return null
      if (!root.contains(target)) return null
      return target
    }
    const isFrameTarget = (target: EventTarget | null) => {
      const t = inThis(target)
      if (!t) return false
      if (
        t.closest(
          '.vp__error-actions, .weft-embed-video__placeholder-actions, .weft-embed-video__tools, .vp__bar, .vp__top, .vp-pop, .weft-embed-video__md-line'
        )
      )
        return false
      // 在线直链加载失败时没有 .vp__frame，只有 .vp__error：点错误提示区同样进入行内编辑
      return Boolean(t.closest('.vp__frame, .vp__error, .weft-embed-video__placeholder'))
    }
    // 挂 document 的捕获阶段：不管中间有没有别的节点拦事件，都先到我们这里；
    // 只有落在本视频画面 / 缺文件占位上的点击才拦（其他视频、正文、按钮不受影响）
    const onPointerDown = (event: PointerEvent) => {
      if (event.button !== 0) return
      pointerDownOnFrameRef.current = isFrameTarget(event.target)
      if (!pointerDownOnFrameRef.current) return
      event.preventDefault()
      event.stopPropagation()
    }
    const onClick = (event: MouseEvent) => {
      if (!pointerDownOnFrameRef.current) return
      pointerDownOnFrameRef.current = false
      // 按下后拖出画面再松开时，浏览器可能在公共祖先上派发 click：落点不在画面内就不算点击画面
      if (!isFrameTarget(event.target)) return
      event.preventDefault()
      event.stopPropagation()
      // 编辑中再点画面视作「点外面」：保存改动并收起，而不是丢弃
      if (editing) submitEdit(true)
      else beginEdit()
    }
    const onPointerCancel = () => {
      pointerDownOnFrameRef.current = false
    }
    document.addEventListener('pointerdown', onPointerDown, true)
    document.addEventListener('click', onClick, true)
    document.addEventListener('pointercancel', onPointerCancel, true)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true)
      document.removeEventListener('click', onClick, true)
      document.removeEventListener('pointercancel', onPointerCancel, true)
    }
  }, [canEdit, editing, src, captionText, mounted])

  /* ------------------------------ 操作 ------------------------------ */

  const openPlayer = () => {
    if (!absolute) return
    if (onOpenPlayer) {
      onOpenPlayer(absolute)
      useWeft.getState().showToast('已在播放器标签页打开')
    } else {
      void useWeft.getState().openFile(absolute)
    }
  }

  const reveal = () => {
    if (absolute) void bridge.fs.showInFolder(absolute)
  }

  const openInSystem = () => {
    if (absolute) void bridge.fs.openPath(absolute)
  }

  const retry = () => setNonce((n) => n + 1)

  const copyLink = () => {
    void bridge.clipboard.writeText(src.trim()).then(() => useWeft.getState().showToast('已复制视频链接'))
  }

  const openInBrowser = () => {
    void bridge.app.openExternal(remoteSrc)
  }

  /* ------------------------------ 渲染 ------------------------------ */

  const videoSrc = isRemote ? remoteSrc : absolute ? mediaUrl(absolute) : trimmedSrc
  const displayName = captionText || (isRemote ? remoteVideoName(src) : trimmedSrc.split(/[\\/]/).pop() || src)

  // 名字行：
  // - 阅读态：有名字才显示一行小字，与编辑态名字按钮行高一致
  // - 编辑态平时：一个同位置的按钮（有名字显示名字；没名字平时透明占位，悬停视频 / 键盘选中时才浮出「添加说明…」），点击进入行内编辑
  // - 编辑态进入编辑：这一行原位变成 `![名字](链接)`：两个 <input> 直接渲染在括号之间，内容修改走持久 DOM，
  //   不经过 React 重挂；宽度由 JS 按内容同步设置 style.width，行高不变、不抖动、不弹窗
  const captionRow = editable && onVideoInfoChange ? (
    editing ? (
      <div className="weft-embed-video__caption-line is-md-editing">
        <span className="weft-embed-video__md-bang">!</span>
        <span className="weft-embed-video__md-bracket">[</span>
        <input
          ref={captionInputRef}
          className="weft-embed-video__md-input is-caption weft-embed-video__md-line"
          data-field="caption"
          value={draftCaption}
          placeholder="名字"
          aria-label="视频名字"
          spellCheck={false}
          maxLength={CAPTION_MAX}
          onChange={(event) => setDraftCaption(event.target.value)}
          onPaste={handleFieldPaste}
          onBlur={handleFieldBlur}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing) return
            const input = event.currentTarget
            if (
              !event.shiftKey &&
              input.selectionStart === input.selectionEnd &&
              input.selectionEnd === input.value.length &&
              (event.key === 'ArrowRight' || event.key === 'Tab')
            ) {
              event.preventDefault()
              focusMarkdownField('src', 'start')
              return
            }
            if (event.key === 'Enter') {
              event.preventDefault()
              event.stopPropagation()
              submitEdit(true)
            } else if (event.key === 'Escape') {
              event.preventDefault()
              event.stopPropagation()
              cancelEdit()
            }
          }}
        />
        <span className="weft-embed-video__md-bracket">]</span>
        <span className="weft-embed-video__md-bracket">(</span>
        <input
          ref={srcInputRef}
          className="weft-embed-video__md-input is-src weft-embed-video__md-line"
          data-field="src"
          value={draftSrc}
          placeholder="相对路径、绝对路径或 https:// 链接"
          aria-label="视频链接"
          spellCheck={false}
          onChange={(event) => setDraftSrc(event.target.value)}
          onPaste={handleFieldPaste}
          onBlur={handleFieldBlur}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing) return
            const input = event.currentTarget
            const atStart =
              input.selectionStart === input.selectionEnd && input.selectionStart === 0
            if (atStart && ((!event.shiftKey && event.key === 'ArrowLeft') || (event.shiftKey && event.key === 'Tab'))) {
              event.preventDefault()
              focusMarkdownField('caption', 'end')
              return
            }
            if (event.key === 'Enter') {
              event.preventDefault()
              event.stopPropagation()
              submitEdit(true)
            } else if (event.key === 'Escape') {
              event.preventDefault()
              event.stopPropagation()
              cancelEdit()
            }
          }}
        />
        <span className="weft-embed-video__md-bracket">)</span>
      </div>
    ) : (
      <button
        type="button"
        className={`weft-embed-video__caption-btn${captionText ? '' : ' is-empty'}`}
        title={captionText ? `${captionText} · 点击编辑名字和链接` : '点击编辑名字和链接'}
        onClick={(event) => {
          event.preventDefault()
          event.stopPropagation()
          beginEdit()
        }}
      >
        {captionText || '添加说明…'}
      </button>
    )
  ) : captionText ? (
    <div className="weft-embed-video__caption" title={captionText}>
      {captionText}
    </div>
  ) : null

  const content =
    phase === 'missing' ? (
      <div className="weft-embed-video is-error" ref={wrapperRef} data-embedded-video={src}>
        <div className={`weft-embed-video__placeholder${editable ? ' is-editable' : ''}`}>
          <span className="weft-embed-video__placeholder-icon">
            <Icon name="film" size={24} />
          </span>
          <div className="weft-embed-video__placeholder-title">视频无法显示</div>
          <div className="weft-embed-video__placeholder-detail">{errorText}</div>
          {editable && onVideoInfoChange ? (
            <div className="weft-embed-video__placeholder-hint">点击此处编辑名字 / 链接</div>
          ) : null}
          <div className="weft-embed-video__placeholder-actions">
            <button type="button" className="weft-embed-video__btn is-primary" onClick={openInSystem}>
              用系统播放器打开
            </button>
            <button type="button" className="weft-embed-video__btn" onClick={retry}>
              重试
            </button>
            <button type="button" className="weft-embed-video__btn" onClick={reveal}>
              打开所在位置
            </button>
          </div>
        </div>
        {captionRow}
      </div>
    ) : (
      <div
        className={`weft-embed-video${mounted ? ' is-ready' : ''}${editable ? ' is-editable' : ''}${editing ? ' is-editing' : ''}`}
        ref={wrapperRef}
        data-embedded-video={src}
      >
        {mounted ? (
          <div
            className="weft-embed-video__frame"
            style={aspect ? ({ ['--vp-ar' as string]: String(clamp(aspect, 0.35, 3.2)) } as CSSProperties) : undefined}
          >
            <VideoPlayer
              key={`${videoSrc}#${nonce}`}
              src={videoSrc}
              name={displayName}
              path={absolute}
              variant="embed"
              active
              onAspect={(value) => setAspect(clamp(value, 0.35, 3.2))}
              onOpenInSystem={absolute ? openInSystem : undefined}
              onReveal={absolute ? reveal : undefined}
            />
            {absolute ? (
              <div className="weft-embed-video__tools">
                <button type="button" className="weft-embed-video__tool" title="在独立的播放器标签页中打开" onClick={openPlayer}>
                  <Icon name="external" size={13} />
                  <span>在播放器中打开</span>
                </button>
                <button
                  type="button"
                  className="weft-embed-video__tool is-icon"
                  title="打开所在位置"
                  aria-label="打开所在位置"
                  onClick={reveal}
                >
                  <Icon name="folder" size={13} />
                </button>
              </div>
            ) : isRemote ? (
              <div className="weft-embed-video__tools">
                <button type="button" className="weft-embed-video__tool" title="复制视频链接" onClick={copyLink}>
                  <Icon name="copy" size={13} />
                  <span>复制链接</span>
                </button>
                <button
                  type="button"
                  className="weft-embed-video__tool is-icon"
                  title="在浏览器中打开"
                  aria-label="在浏览器中打开"
                  onClick={openInBrowser}
                >
                  <Icon name="external" size={13} />
                </button>
              </div>
            ) : null}
          </div>
        ) : null}
        {captionRow}
      </div>
    )

  // React 始终渲染到自有的常驻节点上；该节点被搬进正文锚点里随文档滚动。
  return createPortal(content, portalTarget)
}

/**
 * 正文每次按键都会重渲染上层组件；视频的渲染 props（src / 名字 / 文档路径 / 顺序）没变时跳过重渲染，
 * 避免播放器整棵子树跟着每次输入白跑一遍。回调捕获的 src / index 与比较项一致，跳过更新不会用到旧值。
 */
export const EmbeddedVideo = memo(
  EmbeddedVideoBase,
  (prev, next) =>
    prev.src === next.src &&
    prev.caption === next.caption &&
    prev.docPath === next.docPath &&
    prev.index === next.index &&
    prev.editable === next.editable &&
    prev.scopeRef === next.scopeRef
)
