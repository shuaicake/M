export type Ripple = { x: number; y: number; at: number }

export type KeyBadge = { text: string; until: number }

export function purgeRipples(list: Ripple[], now: number, maxAge = 720): Ripple[] {
  return list.filter((item) => now - item.at < maxAge)
}

export function formatKeyLabel(parts: string[]): string {
  return parts
    .map((part) => {
      const upper = part.trim()
      if (!upper) return ''
      const alias: Record<string, string> = {
        Control: 'Ctrl',
        Meta: 'Win',
        OS: 'Win',
        Escape: 'Esc',
        ' ': 'Space',
        ArrowUp: '↑',
        ArrowDown: '↓',
        ArrowLeft: '←',
        ArrowRight: '→',
      }
      if (alias[upper]) return alias[upper]
      if (upper.length === 1) return upper.toUpperCase()
      return upper
    })
    .filter(Boolean)
    .join(' + ')
}

export function drawDemoLayer(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  ripples: Ripple[],
  badge: KeyBadge | null,
  now: number
) {
  for (const ripple of ripples) {
    const age = now - ripple.at
    if (age < 0 || age > 720) continue
    const rings = [0, 0.22, 0.45]
    for (const offset of rings) {
      const t = Math.max(0, age / 720 - offset)
      if (t > 1) continue
      const radius = 10 + t * 48
      const alpha = (1 - t) * 0.55
      ctx.beginPath()
      ctx.arc(ripple.x, ripple.y, radius, 0, Math.PI * 2)
      ctx.strokeStyle = `rgba(47, 123, 255, ${alpha})`
      ctx.lineWidth = 2.2
      ctx.stroke()
    }
  }

  if (badge && badge.until > now && badge.text) {
    const label = badge.text
    ctx.font = '600 18px "Segoe UI", "Microsoft YaHei", sans-serif'
    const padX = 16
    const padY = 9
    const textW = ctx.measureText(label).width
    const boxW = textW + padX * 2
    const boxH = 36
    const x = (width - boxW) / 2
    const y = height - boxH - 18
    ctx.fillStyle = 'rgba(16, 16, 18, 0.92)'
    roundRect(ctx, x, y, boxW, boxH, 8)
    ctx.fill()
    ctx.fillStyle = '#fff'
    ctx.textAlign = 'center'
    ctx.textBaseline = 'middle'
    ctx.fillText(label, x + boxW / 2, y + boxH / 2 + 1)
    ctx.textAlign = 'start'
    ctx.textBaseline = 'alphabetic'
  }
}

function roundRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number
) {
  const radius = Math.min(r, w / 2, h / 2)
  ctx.beginPath()
  ctx.moveTo(x + radius, y)
  ctx.arcTo(x + w, y, x + w, y + h, radius)
  ctx.arcTo(x + w, y + h, x, y + h, radius)
  ctx.arcTo(x, y + h, x, y, radius)
  ctx.arcTo(x, y, x + w, y, radius)
  ctx.closePath()
}

/** 屏幕坐标 → 录制区内 canvas 坐标 */
export function screenToLocal(
  screenX: number,
  screenY: number,
  region: { x: number; y: number; width: number; height: number },
  canvasW: number,
  canvasH: number
) {
  const lx = screenX - region.x
  const ly = screenY - region.y
  if (lx < 0 || ly < 0 || lx > region.width || ly > region.height) return null
  return {
    x: (lx / region.width) * canvasW,
    y: (ly / region.height) * canvasH,
  }
}