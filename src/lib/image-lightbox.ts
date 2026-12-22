import { createImagePanZoom, type ImagePanZoomHandle } from './image-pan-zoom'

/** 图片大图预览（遮罩灯箱）：滚轮缩放（锚点跟随指针）、拖拽平移、双击 / Ctrl+0 复位、Esc 关闭 */
interface ImageLightboxOptions {
  /** 大图底部展示的图片路径 / 说明文字 */
  path?: string
  /** 该路径能否在资源管理器中定位 */
  revealable?: boolean
  /** Ctrl+单击大图或路径条时执行（定位到资源管理器） */
  onReveal?: () => void
}

/** 同一时间只保留一个图片灯箱；重开前先释放旧实例的监听 */
let activeDispose: (() => void) | null = null

export function openImageLightbox(src: string, options?: ImageLightboxOptions) {
  if (!src) return
  activeDispose?.()
  document.getElementById('weft-image-lightbox')?.remove()

  const overlay = document.createElement('div')
  overlay.id = 'weft-image-lightbox'
  overlay.className = 'weft-lightbox'
  overlay.innerHTML = `
    <div class="weft-lightbox__viewport">
      <div class="weft-lightbox__stage"><img alt="" draggable="false" /></div>
    </div>
    <div class="weft-lightbox__dock">
      <div class="weft-lightbox__path" hidden></div>
      <div class="weft-lightbox__bar">
        <div class="weft-lightbox__zoom-group" role="group" aria-label="缩放">
          <button type="button" data-act="out" title="缩小" aria-label="缩小">−</button>
          <span class="weft-lightbox__zoom">100%</span>
          <button type="button" data-act="in" title="放大" aria-label="放大">+</button>
        </div>
        <div class="weft-lightbox__transform" role="group" aria-label="旋转与镜像">
          <button type="button" data-act="rot-left" class="weft-lightbox__chip" title="向左旋转 90°">左旋</button>
          <button type="button" data-act="rot-right" class="weft-lightbox__chip" title="向右旋转 90°">右旋</button>
          <button type="button" data-act="flip-h" class="weft-lightbox__chip" title="水平镜像翻转" aria-pressed="false">水平镜像</button>
          <button type="button" data-act="flip-v" class="weft-lightbox__chip" title="垂直镜像翻转" aria-pressed="false">垂直镜像</button>
        </div>
        <p class="weft-lightbox__hint">
          <span data-hint="zoom"><kbd>滚轮</kbd>缩放</span>
          <span data-hint="ctrl"><kbd>Ctrl</kbd>+滚轮上下</span>
          <span data-hint="shift"><kbd>Shift</kbd>+滚轮左右</span>
          <span data-hint="drag">拖拽平移</span>
          <span class="weft-lightbox__hint-esc" data-hint="esc"><kbd>Esc</kbd>关闭</span>
        </p>
        <button type="button" data-act="close" class="weft-lightbox__close" title="关闭" aria-label="关闭">×</button>
      </div>
    </div>`

  const viewport = overlay.querySelector<HTMLDivElement>('.weft-lightbox__viewport')!
  const stage = overlay.querySelector<HTMLDivElement>('.weft-lightbox__stage')!
  const img = stage.querySelector('img')!
  const label = overlay.querySelector<HTMLSpanElement>('.weft-lightbox__zoom')!
  const pathRow = overlay.querySelector<HTMLDivElement>('.weft-lightbox__path')!

  if (options?.path) {
    pathRow.textContent = options.path
    pathRow.title = options.revealable
      ? `${options.path}\nCtrl+单击在资源管理器中显示`
      : options.path
    pathRow.classList.toggle('is-local', !!options.revealable)
    pathRow.hidden = false
  }

  let controller: ImagePanZoomHandle | null = null
  let disposed = false

  const dispose = () => {
    if (disposed) return
    disposed = true
    controller?.destroy()
    controller = null
    window.removeEventListener('keydown', onKey, true)
    overlay.remove()
    if (activeDispose === dispose) activeDispose = null
  }

  const onKey = (event: KeyboardEvent) => {
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      dispose()
      return
    }
    if ((event.ctrlKey || event.metaKey) && event.key === '0') {
      event.preventDefault()
      resetAll()
    }
  }

  activeDispose = dispose

  const syncMirrorButtons = (flipH: boolean, flipV: boolean) => {
    const h = overlay.querySelector<HTMLButtonElement>('[data-act="flip-h"]')
    const v = overlay.querySelector<HTMLButtonElement>('[data-act="flip-v"]')
    if (h) {
      h.classList.toggle('is-active', flipH)
      h.setAttribute('aria-pressed', String(flipH))
    }
    if (v) {
      v.classList.toggle('is-active', flipV)
      v.setAttribute('aria-pressed', String(flipV))
    }
  }

  /** 复位是「视角复位」：旋转/镜像也一起还原，按钮高亮同步清掉 */
  const resetAll = () => {
    controller?.reset()
    syncMirrorButtons(false, false)
  }
  overlay.addEventListener('click', (event) => {
    const act = (event.target as HTMLElement).closest<HTMLElement>('[data-act]')?.dataset.act
    if (!act) return
    if (act === 'in') controller?.zoomIn()
    if (act === 'out') controller?.zoomOut()
    if (act === 'rot-left') controller?.rotate(-1)
    if (act === 'rot-right') controller?.rotate(1)
    if (act === 'flip-h') controller?.flipHorizontal()
    if (act === 'flip-v') controller?.flipVertical()
    if (act === 'close') dispose()
  })

  pathRow.addEventListener('click', (event) => {
    if (!options?.revealable || !(event.ctrlKey || event.metaKey)) return
    event.preventDefault()
    event.stopPropagation()
    options.onReveal?.()
  })

  window.addEventListener('keydown', onKey, true)
  document.body.appendChild(overlay)

  img.src = src
  controller = createImagePanZoom({
    viewport,
    img,
    fitPadding: 64,
    onZoom: (percent) => {
      label.textContent = `${percent}%`
    },
    onReveal: options?.onReveal,
    onBlankClick: dispose,
    onDoubleClick: resetAll,
    onTransform: (t) => syncMirrorButtons(t.flipH, t.flipV),
  })
}
