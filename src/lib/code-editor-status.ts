/** 代码编辑器 → 状态栏的轻量桥（语言 / 行列号），避免为两个数字把状态塞进全局 store */
export interface CodeEditorStatus {
  path: string
  language: string
  line: number
  col: number
}

let current: CodeEditorStatus | null = null
const listeners = new Set<(value: CodeEditorStatus | null) => void>()

export function setCodeEditorStatus(next: CodeEditorStatus | null) {
  current = next
  listeners.forEach((listener) => {
    try {
      listener(next)
    } catch {
      /* 忽略单个订阅者的异常 */
    }
  })
}

export function getCodeEditorStatus() {
  return current
}

export function subscribeCodeEditorStatus(listener: (value: CodeEditorStatus | null) => void) {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}
