# 拖选回归

第一段文字，用来验证从正文起手的跨块选中。这一段要写长一些，方便在段落中间按下，再向右下方拖动，跨过下面这个代码块。

```js
const a = 1
function add(x, y) {
  return x + y
}
const b = add(a, 2)
```

第二段文字，夹在两个代码块之间，用于验证「段落 → 代码块 → 段落」的连续选区是否完整。

```python
def hello(name):
    print("hi", name)
    return name
```

第三段文字，位于第二个代码块之后，作为向前拖选的终点。

| 列一 | 列二 |
| -- | -- |
| A  | B  |
| C  | D  |

表格后面的段落，用来验证跨表格拖选。

```mermaid
graph TD
  A --> B
```
