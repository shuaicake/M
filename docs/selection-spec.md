# 选区系统规格档

> 用途：记录 M 编辑器选区 / 光标 / 拖选的**现状**与**为什么是这样**。
> 改坏了先看第 7 节（踩过的坑），回退看第 10 节（存档点）。
> 最后更新：2026-12-15

***

## 1. 文件地图

| 文件                                 | 职责                                     | 规模      |
| ---------------------------------- | -------------------------------------- | ------- |
| `src/lib/editor-copy.ts`           | 跨块选区全部逻辑：冻结开关、原子块染色、指针→文档位置、落点修正、复制/删除 | 1246 行  |
| `src/lib/selection-guard.ts`       | 全局指针与拖拽状态（谁在拖、拖到哪），供上面判断               | 约 180 行 |
| `src/components/WysiwygEditor.tsx` | 事件绑定与主循环（`2181` 起是拖选状态机，`2244` 起是点击落点） | 4952 行  |
| `src/styles/editor.css`            | `.weft-range-sel` 整块染色、块内 CM 高亮隐藏      | —       |
| `src/lib/editor-clipboard.ts`      | 复制走 `gatherLiveCopyText`               | 385 行   |

**代码块是特殊项**：Milkdown 用 CodeMirror 渲染 `code_block`，DOM 上是 `contenteditable="false"` 的 node view。对 ProseMirror 来说 `code_block` 的 content 是 `text*`，`TextSelection` 本该能跨；但 DOM 层断了，`selectionToDOM` 写不进去，PM 会把跨块选区夹掉或折叠。**这是本系统所有复杂度的源头。**

***

## 2. 架构现状：三个真相源

飞书那套是「选区数组 = 唯一真相，单向驱动渲染」。M 现在**不是**，而是三个源并存、靠冻结强行隔离：

```
DOM Selection  ←→  PM state.selection  ←→  crossDragSelection 快照
        ↑                                          ↑
        └──── 靠 freezeProseSelectionSync() 掐断 ───┘
```

* **`freezeProseSelectionSync()`**：停掉 PM 的 `domObserver`（MutationObserver + selectionchange）。不停的话，拖动时每帧都是「浏览器扩选 → PM 读 → PM 折回 → PM 写回 DOM」，屏幕上是疯狂抖动。
* **`crossDragSelection`**：松手后的选区快照 `{doc, from, to, deleteFrom, deleteTo}`，用 `doc` 引用比较判断是否过期。
* **`holdSelectionAfterDrag`**：跨过代码块/表格时必须**继续冻结**，否则一解冻高亮当场消失。

**这就是「问题很大」的结构性原因**：没有模型层，每个 bug 都是在补三个源的不同步。

***

## 3. 拖选状态机

事件来自 `selection-guard.ts`，主循环在 `WysiwygEditor.tsx:2181`。

| 阶段 | 回调                | 动作                                                                                                                                  |
| -- | ----------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| 按下 | `runStart`        | 先 `unfreeze`（否则光标落不下去）→ `beginDragSelectionAnchor` 记锚点 → 清 copyState                                                                |
| 拖动 | `runDrag`（rAF 节流） | `isAnyCrossBlockDrag()` 时 `freeze` → `refreshCrossBlockSelectionHead` 跟 head → `syncCodeBlocksInSelection`                          |
| 松手 | `runEnd`          | `finalizeProseCrossBlockSelection` → `syncCodeBlocksInSelection` → 不 hold 才 `unfreeze` + `syncProseSelectionFromDom` → 回写 copyState |

**关键约束**：`runStart` 必须解冻、`runDrag` 必须冻结，顺序反了光标落不下去或抖动。

***

## 4. 关键函数契约

### 冻结三件套

* `freezeProseSelectionSync(view)` — 幂等，重复调用不叠加
* `unfreezeProseSelectionSync()` — 无参，解冻全局那一个
* `syncProseSelectionFromDom(view)` — 解冻后把 DOM 选区读回模型，**不补这一步按 Delete 会删错地方**

### 指针 → 文档位置

* `docPosAtPointer(view, host, ptr)` — 唯一入口。指针在代码块上走 CM 的 `posAtCoords`，否则走 PM 的 `posAtCoords`
* `findBlockAtPointer` — 指针压在正文文本上时**直接返回 null**，防止代码块外边距与相邻段落重叠时误判
* `previewOffsetAtPointer` — CM 不可用时的兜底，按 `lineHeight` + 等宽字宽估算

### 原子块染色

* `atomicBlockEls(host)` — 只认 `[contenteditable="false"]` 且**是 `.ProseMirror` 直接子节点**。表格内部的拖拽手柄也是 contenteditable=false，靠这条过滤掉
* `syncBlocksNow` — 每帧给命中的块加 `.weft-range-sel`。**不能碰块内 CM**（dispatch 会让 CM 写折叠选区，顶掉原生选区）
* `collapseTintedCmSelections` — 松手后必须收，CM 里留着选区会把块内内容当改动写回，**属于毁数据问题**

### 点击落点（2026-12-14 新增）

* `placeCaretOnNearestLine(view, pm, x, y)` — 只修正坐标，不重写换算。点在行内直接 `return false` 零干预；y 在行外才移到最近行中线、x 不变重问 `posAtCoords`
* `placeCaretInTableBlank(view, block, x, y)` — 表格 padding 区。**必须用可见 `th/td` 的包围盒**，不能用 `block.querySelector('table')`（块里有 0×0 的 table，会全判成"表格下方"）
* `placeCaretFromBlankClick(view, host, x, y)` — 正文外的留白，末块下方 → 文档末尾
* `placeCaretInCodeBlock(cm, x, y)` — 代码块四周留白（38px 工具行 / 块内 padding / 行尾右空带）。**y 在 `.cm-content` 之外时不能采信 `posAtCoords`**，见踩坑 7；先把 y 夹进内容区再问，x 原样传下去

***

## 5. 行为规格

### 拖选

1. 文本块之间（段落/标题/列表/引用/**表格单元格**）：完全交给浏览器原生选区，字符级连续，不接管
2. 选区跨过代码块/图片/hr：该块**按一个整体**参与选中，整块染色
3. 拖选过程中不写模型；松手时若跨过结构块，保持冻结
4. 从块间距（行外）**起拖会被拦截**——这是 `placeCaretOnNearestLine` 的已知取舍

### 点击

1. 行内点击：零干预，交给 PM
2. 行距/块间距（y 不在任何行矩形内）：落在点击的水平位置
3. 表格上下 padding：上方 → 首格行首，下方 → 末格行尾，左右 → 夹进该行
4. 文档末尾下方留白：落到文档末尾（**不是**新建段落）
5. 表格、代码块走各自分支，不进入 `placeCaretOnNearestLine`
6. 代码块内留白（工具行 / padding / 行尾右）：垂直吸附最近行 + 水平就近。**点顶部工具行那条空白，光标落在第 1 行、与点击 x 对应的列**，不是永远列 0

***

## 6. 已知缺陷（未修）

| 编号 | 现象                            | 定位                                                                   |
| -- | ----------------------------- | -------------------------------------------------------------------- |
| A1 | 单块拖选抖动，一帧亮一帧灭                 | `syncBlocksNow` 的 `live === null` 分支拿旧模型选区染色                         |
| A2 | 多个代码块连续选不中                    | `modelPosOutsideBlocks` 在两块紧邻、中间无正文时返回 null                          |
| A3 | 从代码块往外拉，焦点在 CM 里 Chrome 可能不绘制 | `paintProseDomSelection`，未实测                                         |
| A4 | 松手消失                          | `finalize` 的 `setTimeout(0)` 里有 `if (view.state.doc !== doc) return` |
| B1 | 表格整块高亮选不上                     | `atomicBlockEls` 不认 `.tableWrapper`，表格不是原子块                          |
| B2 | 跨单元格选区被折回首格                   | prosemirror-tables 的 `normalizeSelection`，目前靠冻结绕过                    |

***

## 7. 踩过的坑（改之前必读）

1. **自绘贴片层不能做**。曾经用 `position: fixed` 的贴片画高亮，不跟随滚动重排，整屏错位方块。已整体删除，正文交回原生选区。**HMR 不会移除挂在 body 上的节点，验证前必须整页刷新。**
2. **不要给代码块 dispatch 选区**。`cm.dispatch` 会让 CM 重绘并把折叠选区写进 DOM，与原生选区互相顶，表现就是抖动 + 拖出来外面什么都没有。
3. **`posAtCoords` 在 padding 区给不出位置**。点表格上下边缘会掉回上一段，这不是 CSS 问题，改样式没用。
4. **表格块里有 0×0 的 table**。`querySelector('table')` 拿到的是它，导致所有点都被判成"表格下方"。
5. **`preventDefault` 不够，必须 `stopPropagation`**。PM 在 `view.dom` 冒泡阶段会拿原坐标再算一次，把设好的光标覆盖回行末。
6. **块间距起拖会被拦截**。事件被阻止到达 PM，那里不能拖选。若改成 mouseup 再修正，光标会先跳行末再回来。
7. **CM 的 `posAtCoords` 对内容区之外不返回 null，而是静默给首/末**。实测：块顶留白（y 在 `.cm-content` 上方）→ `0`；块底留白 → `doc.length`。它**不抛错也不返回 null**，所以任何「拿不到就兜底」的写法都发现不了，x 也一起丢掉 —— 表现就是点代码块顶部那条空白（语言名平时 `opacity:0`，整条看着就是空的）光标跳到第 1 行行首。判据必须自己算：`y` 落在 `contentDOM` 矩形内才采信结果，否则把 y 夹到 `rect.top + 1` / `rect.bottom - 1` 再问一次。

***

## 8. 回归探针

`scripts/` 下，都是 CDP 真事件（不是合成 DOM 事件），起独立 userData 实例，不碰正在跑的 exe。

| 脚本                      | 验什么                                                                                                                                 |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `blank-probe.cjs`       | 点正文外空白，光标落点                                                                                                                         |
| `drag-probe.cjs`        | 跨代码块拖选，anchor 不被改写、块整块纳入                                                                                                            |
| `cm-out-probe.cjs`      | 从代码块里往外拖                                                                                                                            |
| `code-blank-probe.cjs`  | 代码块四周留白（工具行 / 块底 / 行尾右）落点。`PROBE_DEV=1` 走 vite（能读 `__weftView` 的选区类型），`PROBE_ELECTRON=1` 走本地 `dist` 生产路径，默认走 `release/win-unpacked` |
| `table-probe.cjs`       | 表格/空白处选取诊断                                                                                                                          |
| `table-probe2.cjs`      | 表格拖选「钳制」诊断，区分浏览器钳制还是有人重写选区                                                                                                          |
| `handle-probe.cjs`      | 六点手柄跟随手感，看 top 是否连续                                                                                                                 |
| `focus-stack-probe.cjs` | 谁在拖选过程中抢焦点，打印 focusin 调用栈                                                                                                           |
| `shot.cjs`              | 截图                                                                                                                                  |

夹具在 `scripts/fixtures/`：`cm-out.md`、`drag-test.md`、`handle-test.md`、`table-probe.md`、`user-table.md`、`code-blur.md`。

***

## 9. 清理记录（2026-12-14）

**已删的死代码**（全部经引用计数确认零调用）：

| 文件                            | 删除内容                                                                                       |
| ----------------------------- | ------------------------------------------------------------------------------------------ |
| `lib/file-kinds.ts`           | `isOpenablePath`、`CODE_EXT`、`TEXT_EXT`、`isDockerfile`（只有 `kindForPath` 在用）                 |
| `lib/goto-bridge.ts`          | **整个文件**。`gotoHeadingInCm` / `gotoHeadingInPreview` 无人调用；`GotoHeadingDetail` 迁到 `types.ts` |
| `lib/mermaid.ts`              | `mermaidGeneration`、`refreshSplitPaneVisuals`                                              |
| `lib/diagrams.ts`             | `extractDiagrams`                                                                          |
| `lib/export.ts`               | `renderMarkdownPreview`                                                                    |
| `lib/export-paper-css.ts`     | `buildPaperCss`                                                                            |
| `lib/outline-scroll.ts`       | `pickActiveEditorScroller`                                                                 |
| `lib/prose-code-fold.ts`      | `setCodeCollapsedMeta`                                                                     |
| `lib/prose-selection-span.ts` | `expandSelectionAcrossCodeBlocks`                                                          |
| `lib/split-scroll.ts`         | `canScrollRatio`                                                                           |
| `lib/editor-copy.ts`          | `attachSourceCopy`                                                                         |

**顺带清掉的**：19 处未使用局部变量 / 导入（`tsc --noUnusedLocals` 归零）、35 个仅内部使用的多余 `export`。

**注意**：`lib/samples.ts` 里的 `greet` 看着像死函数，其实是欢迎文档模板字符串里的示例代码，**不能删**。

**仍待处理**：`WysiwygEditor.tsx` 4952 行偏大，拆分会牵动大量闭包，暂不动。

***

## 10. 存档点

* `v0.1.0-selection-baseline` — 2026-12-14，本轮所有修复落地后的基线（多标签菜单、块间距落点、表格 padding 落点、ER 图配色、打包链路修复）
* `v0.1.1-cleanup` — 2026-12-14，死代码清理（净减 196 行，构建与运行均验证通过）
* `v0.1.2-nav-pack` — **2026-12-15 09:37 +0800**，当前最新稳定点：代码块留白点击按「最近行 + 就近列」落点、`.sql` 等代码文件双击/打开方式可用、打开对话框过滤项顺序修正、打包拆 target（`dist` / `dist:portable` / `dist:all` / `pack`）、`.md` 关联指向 `release\win-unpacked\m.exe`、点标签联动文件树（折中：侧栏开着才切回「文件」并逐层展开定位）
* 回退到当前：`git checkout v0.1.2-nav-pack -- .`
* 回退到任一存档：`git checkout <tag> -- .`
* 看差异：`git diff v0.1.2-nav-pack -- src/`
