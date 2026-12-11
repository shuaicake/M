/** 录屏帧率档位（开录前可选，开录后锁定） */
export const RECORD_FPS_OPTIONS = [15, 20, 24, 25, 30, 48, 60] as const

export type RecordFps = (typeof RECORD_FPS_OPTIONS)[number]

export type RecordFinishMode = 'normal' | 'fast'

export const RECORD_FPS_DEFAULT: RecordFps = 30
export const RECORD_FPS_FAST_DEFAULT: RecordFps = 24

export function defaultFpsForMode(mode: RecordFinishMode): RecordFps {
  return mode === 'fast' ? RECORD_FPS_FAST_DEFAULT : RECORD_FPS_DEFAULT
}

export function clampRecordFps(value: unknown): RecordFps {
  const n = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(n)) return RECORD_FPS_DEFAULT
  const nearest = RECORD_FPS_OPTIONS.reduce((best, item) =>
    Math.abs(item - n) < Math.abs(best - n) ? item : best
  )
  return nearest
}