export const WELCOME_MARKDOWN = `# 欢迎使用 M

这是 **渲染样张**：把正文里常见 Markdown 元素都摆在一起，方便你对照浅色 / 深色、编辑 / 阅读、源码分栏下的效果。

> 首次启动（或尚未打开工作区时）会出现。**关掉本页标签并打开文件夹** 后不会自动弹出。随时可在侧栏 **演示工作区** 再打开「欢迎使用.md」。

---

## 标题

# 一级标题

## 二级标题

### 三级标题

#### 四级标题

##### 五级标题

###### 六级标题

---

## 段落与强调

普通段落。行距与字号由状态栏的 **字号 +/-** 与设置里的主题共同决定。

**粗体**、*斜体*、~~删除线~~、\`行内代码\`，以及自动识别的链接 https://example.com 。

写成 \`[显示文字](https://example.com)\` 的 [显示文字](https://example.com) 。

---

## 无序列表

- 第一项
- 第二项
  - 嵌套无序
  - 再缩进一层
    - 第三层
- 回到顶层

---

## 有序列表

1. 准备材料
2. 起草正文
   1. 先写骨架
   2. 再填例子
3. 通读删繁

---

## 任务列表

- [x] 看过欢迎样张
- [ ] 打开一个真实文件夹
- [ ] 试一次 \`Ctrl + \\\` 源码分栏（左右滚动会联动）
- [ ] 任务行上按 \`Ctrl + 空格\` 切换勾选
  - [ ] 子任务也会被缩进对齐

---

## 引用

> 引用只改变语气，不改变结构。左缘一条细线，文字略浅，适合摘句或旁注。
>
> 同一块引用里可以有多段。

---

## 分割线

上一段结束。

---

下一段开始（中间是水平线）。

---

## 行内与块级代码

行内：\`const x = 1\`、\`$E=mc^2$\` 与正文同一基线。

\`\`\`typescript
type Doc = {
  title: string
  markdown: string
  dirty: boolean
}

export function greet(name: string) {
  return \`你好，\${name}\`
}
\`\`\`

\`\`\`json
{
  "theme": "system",
  "editorMode": "wysiwyg",
  "fontSize": 17
}
\`\`\`

\`\`\`bash
#!/usr/bin/env bash
set -euo pipefail
echo "部署完成"
\`\`\`

\`\`\`powershell
New-Item -ItemType Directory -Path C:\\Dev\\Demo -Force
Set-Location C:\\Dev\\Demo
\`\`\`

复制代码：在代码块里用 **Ctrl+C** 复制选区；右上角 **复制** 可复制整块。

---

## 表格

在表格行内可用浮动条或快捷键：**Ctrl+Alt+Enter** 插行、**Ctrl+Alt+Backspace** 删行、**Ctrl+Alt+]** 插列、**Ctrl+Alt+[** 删列（预览时会弱化竖线分隔符）。

| 元素 | 源码示例 | 效果说明 |
| --- | --- | --- |
| 粗体 | \`**字**\` | **字** |
| 斜体 | \`*字*\` | *字* |
| 代码 | 反引号包住 | \`字\` |
| 链接 | \`[字](url)\` | [字](https://example.com) |

| 左对齐 | 数字 | 备注 |
| --- | ---: | --- |
| 稿纸随窗口变宽约至 1440px | 17 | 可调字号 |
| 表头浅底 + 斑马纹 | 2 | 深浅主题各一套 |
| 单元格内可含 **混排** 与 \`code\` | 3 | 自动换行 |

---

## 公式

行内：$\\alpha + \\beta = \\gamma$ 与段落同行。

独立块：

$$
\\int_0^1 x^2 \\, dx = \\frac{1}{3}
$$

---

## 流程图

\`\`\`mermaid
flowchart LR
  草稿 --> 排版 --> 发布
  排版 --> 校对
  校对 --> 草稿
\`\`\`

\`\`\`mermaid
sequenceDiagram
  participant 你
  participant M
  你->>M: 输入 Markdown
  M-->>你: 即时光学排版
\`\`\`

双击图形可改 \`mermaid\` 源码；\`Ctrl + Shift + M\` 插入新图。

---

## Markmap 思维导图

\`\`\`markmap
# 写作工作流

## 收集
- 阅读
- 摘录
  - 灵感卡片

## 整理
- 提纲
- 结构

## 成稿
- 初稿
- 修订
\`\`\`

Markdown 的标题和列表层级会自动变成导图分支。点击带圆点的节点可折叠 / 展开，工具条里的 **层级** 可选择显示到第几层。双击图形或点 **源码** 可以修改 \`markmap\` 源码，工具条还能查看大图、复制源码或导出 SVG；命令面板搜索 **Markmap** 可插入模板。

---

## 图片

![样张占位：浅色纸面与青瓷强调色](data:image/svg+xml,%3Csvg%20xmlns%3D%22http%3A//www.w3.org/2000/svg%22%20width%3D%22480%22%20height%3D%22200%22%20viewBox%3D%220%200%20480%20200%22%3E%3Crect%20width%3D%22480%22%20height%3D%22200%22%20rx%3D%2214%22%20fill%3D%22%23ebe9dc%22%20stroke%3D%22%23100f0f22%22/%3E%3Ctext%20x%3D%22240%22%20y%3D%2296%22%20text-anchor%3D%22middle%22%20font-family%3D%22Georgia%2C%20serif%22%20font-size%3D%2242%22%20fill%3D%22%2324837b%22%3EM%3C/text%3E%3Ctext%20x%3D%22240%22%20y%3D%22142%22%20text-anchor%3D%22middle%22%20font-family%3D%22Segoe%20UI%2C%20sans-serif%22%20font-size%3D%2213%22%20fill%3D%22%234b4a46%22%3E%E5%9B%BE%E7%89%87%E5%9D%97%20%C2%B7%20%E6%8B%96%E5%85%A5%E6%88%96%E7%B2%98%E8%B4%B4%3C/text%3E%3C/svg%3E)

---

## 常用快捷键

| 操作 | 按键 |
| --- | --- |
| 打开文件夹 | \`Ctrl + O\` |
| 保存 | \`Ctrl + S\` |
| 命令面板 | \`Ctrl + Shift + P\` |
| 编辑 / 源码分栏 | \`Ctrl + \\\` |
| 编辑 / 阅读 | 状态栏切换 |
| 插入代码块 | \`Ctrl + Shift + K\` |
| 插入流程图 | \`Ctrl + Shift + M\` |
| 查找 | \`Ctrl + F\` |
| 截图 | \`Ctrl + Alt + X\` |
| 设置（含浅色深色） | \`Ctrl + ,\` |

---

## 下一步

用 **Ctrl + O** 打开你的文件夹，这篇欢迎页可以关掉。祝写作顺利。
`

export const DEMO_TREE = {
  name: '演示工作区',
  path: 'weft://demo',
  type: 'dir' as const,
  children: [
    {
      name: '欢迎使用.md',
      path: 'weft://demo/欢迎使用.md',
      type: 'file' as const,
      ext: '.md',
      openable: true,
      mtime: Date.now(),
    },
    {
      name: '写作',
      path: 'weft://demo/写作',
      type: 'dir' as const,
      children: [
        {
          name: '长文的结构.md',
          path: 'weft://demo/写作/长文的结构.md',
          type: 'file' as const,
          ext: '.md',
          openable: true,
          mtime: Date.now(),
        },
        {
          name: '清晨笔记.md',
          path: 'weft://demo/写作/清晨笔记.md',
          type: 'file' as const,
          ext: '.md',
          openable: true,
          mtime: Date.now(),
        },
      ],
    },
    {
      name: '流程',
      path: 'weft://demo/流程',
      type: 'dir' as const,
      children: [
        {
          name: '发布流程.md',
          path: 'weft://demo/流程/发布流程.md',
          type: 'file' as const,
          ext: '.md',
          openable: true,
          mtime: Date.now(),
        },
      ],
    },
  ],
}

export const DEMO_FILES: Record<string, string> = {
  'weft://demo/欢迎使用.md': WELCOME_MARKDOWN,
  'weft://demo/写作/长文的结构.md': `# 长文的结构

一篇长文的力量，来自它愿意慢下来。

## 开头要短

先给一个具体的画面，再给出概念。读者需要先站在地上，才愿意抬头。

## 中段要稳

- 每一节只做一件事
- 每一段只推进一个动作
- 每一个例子都要能被复述

## 结尾要轻

不要总结所有内容，只留一个能被带走的句子。

> 写完之后，把最后一段删掉试试。通常剩下的就是它。

\`\`\`mermaid
flowchart TD
  S[开头：一个画面] --> M[中段：三个动作]
  M --> E[结尾：一句话]
  E --> R{读者能复述吗}
  R -->|否| M
  R -->|是| OK([完成])
\`\`\`
`,
  'weft://demo/写作/清晨笔记.md': `# 清晨笔记

六点二十分，窗外的光还没有完全亮起来。

## 今天要写的东西

- [x] 把流程图那节补齐
- [ ] 重写开头第三段
- [ ] 删掉所有副词

## 一个句子

> 好的文字像玻璃，你透过它看世界，却看不见它。
`,
  'weft://demo/流程/发布流程.md': `# 发布流程

从草稿到发布，一共要过四道门。

\`\`\`mermaid
flowchart LR
  D[草稿] --> R[自查]
  R -->|通过| E[编辑评审]
  R -->|退回| D
  E -->|通过| P[发布]
  E -->|退回| D
  P --> A([归档])
\`\`\`

## 自查清单

| 项目 | 标准 |
| --- | --- |
| 标题 | 不超过 18 个字 |
| 首段 | 三句以内 |
| 图表 | 每张都要有说明 |
`,
}