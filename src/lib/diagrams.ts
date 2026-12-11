export interface DiagramPreset {
  id: string
  label: string
  hint: string
  code: string
}

export const DIAGRAM_PRESETS: DiagramPreset[] = [
  {
    id: 'flow',
    label: '流程图',
    hint: 'Flowchart',
    code: `flowchart LR
  A([开始]) --> B{判断}
  B -->|是| C[执行]
  B -->|否| D[结束]
  C --> D`,
  },
  {
    id: 'sequence',
    label: '时序图',
    hint: 'Sequence',
    code: `sequenceDiagram
  participant U as 用户
  participant S as 系统
  U->>S: 发起请求
  S-->>U: 返回结果`,
  },
  {
    id: 'state',
    label: '状态机',
    hint: 'State',
    code: `stateDiagram-v2
  [*] --> 草稿
  草稿 --> 评审: 提交
  评审 --> 发布: 通过
  评审 --> 草稿: 退回
  发布 --> [*]`,
  },
  {
    id: 'class',
    label: '类图',
    hint: 'Class',
    code: `classDiagram
  class 文档 {
    +String 标题
    +String 正文
    +保存()
  }
  class 章节 {
    +String 名称
  }
  文档 "1" --> "*" 章节`,
  },
  {
    id: 'gantt',
    label: '甘特图',
    hint: 'Gantt',
    code: `gantt
  title 写作计划
  dateFormat YYYY-MM-DD
  section 初稿
  收集材料 :a1, 2026-11-01, 4d
  写第一版 :a2, after a1, 6d
  section 打磨
  自查     :b1, after a2, 2d
  发布     :b2, after b1, 1d`,
  },
  {
    id: 'pie',
    label: '饼图',
    hint: 'Pie',
    code: `pie title 时间分配
  "写作" : 45
  "阅读" : 30
  "整理" : 25`,
  },
  {
    id: 'mindmap',
    label: '思维导图',
    hint: 'Mindmap',
    code: `mindmap
  root((主题))
    分支一
      要点
    分支二
      要点`,
  },
]

export interface DiagramEntry {
  index: number
  code: string
  label: string
}

export function extractDiagrams(markdown: string): DiagramEntry[] {
  const entries: DiagramEntry[] = []
  const regex = /```mermaid[^\n]*\n([\s\S]*?)```/g
  let match: RegExpExecArray | null
  while ((match = regex.exec(markdown))) {
    const code = match[1].trimEnd()
    const first = code
      .split('\n')
      .map((line) => line.trim())
      .find((line) => line && !line.startsWith('%%'))
    let label = first || '未命名图表'
    const titleMatch = code.match(/^\s*(?:flowchart|graph)\s+[A-Za-z]{2}\s*$/m)
    if (titleMatch) label = `流程图 · ${Math.round(match.index / Math.max(1, markdown.length) * 100)}%`
    entries.push({
      index: entries.length,
      code,
      label: label.replace(/^(flowchart|graph|sequenceDiagram|stateDiagram-v2|classDiagram|gantt|pie|mindmap)\s*/, '') || label,
    })
  }
  return entries
}
