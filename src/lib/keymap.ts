import type { KeyboardEvent as ReactKeyboardEvent } from 'react'
import type { Settings } from '../types'

export type KeymapPreset = 'm' | 'idea' | 'vscode'

export type KeyActionId =
  | 'newDoc'
  | 'openFolder'
  | 'openFile'
  | 'save'
  | 'saveAs'
  | 'closeTab'
  | 'quickOpen'
  | 'commandPalette'
  | 'recent'
  | 'nextTab'
  | 'prevTab'
  | 'find'
  | 'replace'
  | 'findNext'
  | 'findPrev'
  | 'projectSearch'
  | 'toggleMode'
  | 'capture'
  | 'zoomIn'
  | 'zoomOut'

export interface KeyActionDef {
  id: KeyActionId
  label: string
  group: string
}

export const KEY_ACTIONS: KeyActionDef[] = [
  { id: 'newDoc', label: '新建文档', group: '文件' },
  { id: 'openFolder', label: '打开文件夹', group: '文件' },
  { id: 'openFile', label: '打开文件', group: '文件' },
  { id: 'save', label: '保存', group: '文件' },
  { id: 'saveAs', label: '另存为', group: '文件' },
  { id: 'closeTab', label: '关闭标签', group: '文件' },
  { id: 'quickOpen', label: '快速打开', group: '导航' },
  { id: 'commandPalette', label: '命令面板', group: '导航' },
  { id: 'recent', label: '最近文件', group: '导航' },
  { id: 'nextTab', label: '下一个标签', group: '导航' },
  { id: 'prevTab', label: '上一个标签', group: '导航' },
  { id: 'find', label: '查找', group: '查找' },
  { id: 'replace', label: '查找替换', group: '查找' },
  { id: 'findNext', label: '下一个匹配', group: '查找' },
  { id: 'findPrev', label: '上一个匹配', group: '查找' },
  { id: 'projectSearch', label: '文件夹内搜索', group: '查找' },
  { id: 'toggleMode', label: '编辑 / 源码切换', group: '编辑' },
  { id: 'capture', label: '截图', group: '视图' },
  { id: 'zoomIn', label: '放大字号', group: '视图' },
  { id: 'zoomOut', label: '缩小字号', group: '视图' },
]

const M_DEFAULTS: Record<KeyActionId, string> = {
  newDoc: 'Ctrl+N',
  openFolder: 'Ctrl+O',
  openFile: 'Ctrl+Shift+O',
  save: 'Ctrl+S',
  saveAs: 'Ctrl+Shift+S',
  closeTab: 'Ctrl+W',
  quickOpen: 'Ctrl+P',
  commandPalette: 'Ctrl+Shift+P',
  recent: 'Ctrl+E',
  nextTab: 'Ctrl+Tab',
  prevTab: 'Ctrl+Shift+Tab',
  find: 'Ctrl+F',
  replace: 'Ctrl+R',
  findNext: 'F3',
  findPrev: 'Shift+F3',
  projectSearch: 'Ctrl+Shift+F',
  toggleMode: 'Ctrl+\\',
  capture: 'Ctrl+Alt+X',
  zoomIn: 'Ctrl+=',
  zoomOut: 'Ctrl+-',
}

const PRESETS: Record<KeymapPreset, Record<KeyActionId, string>> = {
  m: M_DEFAULTS,
  idea: {
    ...M_DEFAULTS,
    quickOpen: 'Ctrl+Shift+N',
    commandPalette: 'Ctrl+Shift+A',
    closeTab: 'Ctrl+F4',
    replace: 'Ctrl+R',
    projectSearch: 'Ctrl+Shift+F',
  },
  vscode: {
    ...M_DEFAULTS,
    replace: 'Ctrl+H',
  },
}

export const PRESET_LABELS: Record<KeymapPreset, string> = {
  m: 'M 默认',
  idea: 'IDEA',
  vscode: 'VS Code',
}

export function resolveKeymap(
  preset: KeymapPreset,
  overrides: Record<string, string> | null | undefined,
): Record<KeyActionId, string> {
  const base = { ...(PRESETS[preset] ?? PRESETS.m) }
  if (overrides) {
    for (const [id, combo] of Object.entries(overrides)) {
      if (id in base) base[id as KeyActionId] = combo
    }
  }
  return base
}

export function actionAccel(
  settings: Pick<Settings, 'keymapPreset' | 'keybindings'>,
  id: KeyActionId,
): string {
  return resolveKeymap(settings.keymapPreset, settings.keybindings)[id]
}

function keyNameFromEvent(event: KeyboardEvent | ReactKeyboardEvent): string | null {
  const code = event.code
  if (/^Key[A-Z]$/.test(code)) return code.slice(3)
  if (/^Digit\d$/.test(code)) return code.slice(5)
  if (/^F\d{1,2}$/.test(code)) return code
  if (code === 'Backslash') return '\\'
  if (code === 'Backquote') return '`'
  if (code === 'Equal') return '='
  if (code === 'Minus') return '-'
  if (code === 'Comma') return ','
  if (code === 'Space') return 'Space'
  if (code === 'Tab') return 'Tab'
  if (code === 'Enter') return 'Enter'
  if (code === 'NumpadAdd') return 'Num+'
  if (code === 'NumpadSubtract') return 'Num-'
  return null
}

export function accelFromEvent(event: KeyboardEvent | ReactKeyboardEvent): string | null {
  const key = keyNameFromEvent(event)
  if (!key) return null
  const mods: string[] = []
  if (event.ctrlKey || event.metaKey) mods.push('Ctrl')
  if (event.altKey) mods.push('Alt')
  if (event.shiftKey) mods.push('Shift')
  if (!mods.length && !/^F\d{1,2}$/.test(key)) return null
  return [...mods, key].join('+')
}

export function matchesAccel(event: KeyboardEvent | ReactKeyboardEvent, accel: string | null | undefined): boolean {
  if (!accel) return false
  const parts = accel.split('+')
  const key = parts[parts.length - 1]
  const mods = parts.slice(0, -1)
  const ctrl = event.ctrlKey || event.metaKey
  if (ctrl !== mods.includes('Ctrl')) return false
  if (event.altKey !== mods.includes('Alt')) return false
  if (event.shiftKey !== mods.includes('Shift')) return false
  return keyNameFromEvent(event) === key
}

export function matchesAction(
  settings: Pick<Settings, 'keymapPreset' | 'keybindings'>,
  event: KeyboardEvent | ReactKeyboardEvent,
  id: KeyActionId,
): boolean {
  return matchesAccel(event, actionAccel(settings, id))
}

export function prettyCombo(accel: string): string {
  if (!accel) return '未设置'
  return accel.split('+').join(' + ')
}
