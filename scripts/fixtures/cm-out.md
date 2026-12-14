# 代码块内往外拖

块前段落，用来验证从代码块里向上拖出时的下半段高亮。

```ts
type Doc = {
  title: string
  markdown: string
  dirty: boolean
}
```

块后段落，用来验证从代码块里向下拖出时的上半段高亮。

```js
function greet(name) {
  const msg = 'hi ' + name
  return name
}
```

夹在中间的段落，作为跨两个代码块的落点。

```ts
const a = 1
const b = 2
```

```json
{
  "a": 1,
  "b": 2
}
```
