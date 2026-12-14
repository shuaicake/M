# 行内与块级代码

行内：`const x = 1`、`$E=mc^2$` 与正文同一基线。

```ts
type Doc = {
  title: string
  markdown: string
  dirty: boolean
}

export function greet(name: string) {
  return `你好，${name}`
}
```

代码块下面的段落，用来验证点下方文字不会跳回代码块。
