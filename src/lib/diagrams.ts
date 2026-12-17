interface DiagramPreset {
  id: string
  label: string
  hint: string
  /** 代码块语言；不填按 mermaid 处理 */
  language?: 'mermaid' | 'markmap'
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
  {
    id: 'markmap',
    label: 'Markmap 思维导图',
    hint: 'Markmap',
    language: 'markmap',
    code: `# 主题

## 分支一

- 要点 A
- 要点 B

## 分支二

- 要点 C
- 要点 D`,
  },
]

export interface DiagramEntry {
  index: number
  code: string
  label: string
}
