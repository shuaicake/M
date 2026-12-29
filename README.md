# M

写作、流程图和截图放在一起的 Windows 桌面工具。用 Markdown 写文档，在正文里画 Mermaid 图，需要配图时直接截图、标注、贴到文档上。

当前版本 `0.1.0`。项目采用 [MIT](LICENSE) 许可证。

> 官方下载仅通过 [GitHub Releases](https://github.com/shuaicake/M/releases) 发布，其他站点提供的 M 安装包均非官方。

## 能做什么

**写作**

- 编辑、源码分栏、阅读三种模式（阅读与编辑共用同一页排版）
- 文件夹、多标签、全文搜索、大纲
- 专注模式、打字机模式、深浅色主题
- 粘贴或拖入图片，按设置存到文档旁或自定义目录
- 导出 PDF、HTML、Word（`.doc`）、Markdown、纯文本

**图表**

正文里的 Mermaid 代码块会直接渲染。可以插入流程图、时序图、状态机、类图、甘特图、饼图和思维导图。数学公式使用 KaTeX。

**截图**

默认全局快捷键是 `Ctrl + Alt + X`，可在设置里改。

- 框选后标注：矩形、椭圆、箭头、直线、画笔、荧光笔、文字、贴纸、马赛克、模糊、放大镜
- 长截图：框住滚动区域后，上下或左右滚动，按相邻画面拼接
- 离线文字识别（Windows 自带 OCR），`Shift + C` 识别并复制
- 贴图置顶（`Ctrl + T`），可调透明度、缩放、旋转和鼠标穿透
- 截图历史保存在本机用户目录，可在截图工具条找回

## 环境

- Windows 10 或更高
- Node.js（脚本会优先使用 `C:\Dev\SDK\Node`，否则使用系统安装的 Node）

安装依赖：

```bat
npm install
```

## 开发

```bat
npm run dev
```

这会同时启动 Vite（`http://localhost:5173`）和 Electron。只编译页面、不打开窗口：

```bat
npm run build
```

`build` 会先跑类型检查（`tsc --noEmit`），类型错误会直接中断构建。只想单独检查类型：

```bat
npm run typecheck
```

## 打包

双击或在项目目录运行：

```bat
build.bat
```

脚本会先结束正在运行的 `m.exe`，再生成图标、编译页面并打 Windows 包。完成后文件在 `release`：

| 文件 | 用途 |
| --- | --- |
| `release\win-unpacked\m.exe` | 免安装，直接运行 |
| `release\M-Setup-0.1.0-x64.exe` | 安装包，可选安装目录 |
| `release\M-0.1.0-x64.exe` | 便携版 |

也可以分步执行：

```bat
npm run icon
npm run build
npx electron-builder --win
```

`npm run pack` 只生成未打包的 `win-unpacked` 目录（约 40 秒，适合验证打包后行为，不产出安装包）。

打包相关的几处提速配置（见 `package.json` 的 `build` 字段）：

| 配置 | 作用 |
| --- | --- |
| `npmRebuild: false` | 原生模块 `uiohook-napi` 自带 N-API 预编译产物，跳过 electron-builder 的依赖重编译 |
| `electronLanguages: ["zh-CN", "en-US"]` | 只带两个语言包，其余 50 多个 locale 不再复制进安装包 |
| `electronDist: node_modules/electron/dist` | 复用本地 Electron，不再下载 |
| `asar: true` + 收紧 `files` | 只打 `dist`、四个 `.cjs`、图标与 `package.json` |

`npm run build` 已包含类型检查（`tsc --noEmit`），类型错误会直接中断构建。

## 常用快捷键

| 快捷键 | 作用 |
| --- | --- |
| `Ctrl + N` | 新建文档 |
| `Ctrl + O` | 打开文件夹 |
| `Ctrl + Shift + O` | 打开文件 |
| `Ctrl + S` | 保存 |
| `Ctrl + Shift + S` | 另存为 |
| `Ctrl + P` | 快速打开 |
| `Ctrl + Shift + P` | 命令面板 |
| `Ctrl + F` | 全文搜索 |
| `Ctrl + \` | 收起 / 展开侧栏 |
| `Ctrl + Shift + M` | 插入流程图 |
| `Ctrl + Shift + E` | 导出 PDF |
| `Ctrl + Shift + F` | 专注模式 |
| `Ctrl + Alt + X` | 截图（可在设置中修改） |

截图进行中：`W A S D` 微调选区（按住 `Shift` 每次 10 像素），`L` 进入长截图，`Shift + C` 识别文字，`Ctrl + T` 贴图，`F1` 显示或隐藏快捷键提示，`Esc` 取消。

## 目录

```
M/
├── main.cjs                 主进程
├── capture.cjs              截图主进程
├── preload.cjs              渲染进程桥
├── index.html               编辑器窗口
├── pages/                   独立窗口页面入口
│   ├── capture.html         截图覆盖层
│   ├── pin.html             贴图窗口
│   ├── record.html          录制窗口
│   ├── scroll.html          长截图工具条
│   ├── scrollmask.html      长截图遮罩
│   ├── scrollpreview.html   长截图预览
│   └── viewer.html          独立查看器
├── build.bat                一键打包
├── package.json             依赖、脚本、安装包配置
├── package-lock.json        依赖锁定
├── tsconfig.json            TypeScript 配置
├── vite.config.ts           各页面入口的构建配置
├── scripts/make-ico.cjs     由 icon.svg 生成 png 和 ico
├── build/                   应用图标
├── src/                     界面源码
│   ├── main.tsx             编辑器入口
│   ├── App.tsx              主界面布局
│   ├── store.ts             文档和设置状态
│   ├── types.ts             共用类型
│   ├── components/          编辑器界面组件
│   ├── lib/                 Markdown、图表、导出等逻辑
│   ├── styles/              界面样式
│   ├── capture/             截图、长截图和录制界面
│   ├── pin/                 贴图窗口界面
│   └── viewer/              独立查看器界面
├── dist/                    vite 编译结果（打包时生成）
├── release/                 安装包和 exe（打包后生成）
└── node_modules/            依赖
```

### 根目录

| 文件 | 作用 |
| --- | --- |
| `main.cjs` | Electron 主进程。创建主窗口，读写文件和设置，处理导出、菜单和与截图模块的通信。 |
| `capture.cjs` | 截图主进程。冻结屏幕、框选、抓取滚动画面、离线 OCR、贴图窗口和全局截图快捷键。 |
| `preload.cjs` | 把主进程能力暴露给页面，前端通过它访问文件、窗口和截图。 |
| `index.html` | 写作主窗口页面，加载 `src/main.tsx`。 |
| `pages/capture.html` | 全屏截图覆盖层，加载 `src/capture/main.tsx`。 |
| `pages/pin.html` | 置顶贴图窗口，加载 `src/pin/main.tsx`。 |
| `pages/record.html` | 录制窗口，加载 `src/capture/record.tsx`。 |
| `pages/scroll.html` | 长截图工具条，加载 `src/capture/scroll.tsx`。 |
| `pages/scrollmask.html` | 长截图遮罩，加载 `src/capture/scrollmask.tsx`。 |
| `pages/scrollpreview.html` | 长截图预览，加载 `src/capture/scrollpreview.tsx`。 |
| `pages/viewer.html` | 独立查看器，加载 `src/viewer/main.tsx`。 |
| `build.bat` | 结束正在运行的程序，然后生成图标、编译并打 Windows 包。 |
| `package.json` | 项目信息、npm 脚本，以及 electron-builder 的安装包配置。 |
| `vite.config.ts` | 开发服务器和各个 HTML 入口的打包配置。 |
| `tsconfig.json` | 只检查 `src`，不单独输出编译文件。 |

### `build/`

| 文件 | 作用 |
| --- | --- |
| `icon.svg` | 图标源文件。 |
| `icon.png` | 窗口和界面用的 PNG，由脚本生成。 |
| `icon.ico` | Windows 安装包和图标，由脚本生成。 |

### `src/`

| 文件 | 作用 |
| --- | --- |
| `main.tsx` | 编辑器页面入口。 |
| `App.tsx` | 主界面布局：侧栏、标签、编辑区和各种浮层。 |
| `store.ts` | 文档、设置和界面状态。 |
| `types.ts` | 文档、设置、文件树和截图消息的类型。 |

`src` 下一级目录：

| 目录 | 作用 |
| --- | --- |
| `src/components/` | 编辑器界面：标题栏、侧栏、编辑器、设置和对话框。 |
| `src/lib/` | 与界面分开的逻辑：渲染、图表、搜索、导出和主进程调用。 |
| `src/styles/` | 颜色变量和编辑器、窗口样式。 |
| `src/capture/` | 截图覆盖层和长截图拼接界面。 |
| `src/pin/` | 截图贴到屏幕上之后的置顶窗口。 |

### `src/components/`

| 文件 | 作用 |
| --- | --- |
| `TitleBar.tsx` | 自定义标题栏：文件、导出、窗口按钮。 |
| `TabBar.tsx` | 已打开文档的标签。 |
| `Sidebar.tsx` | 侧栏外壳，切换文件、大纲、图表和搜索。 |
| `FileTree.tsx` | 文件夹树：新建、重命名、删除、拖放。 |
| `OutlinePanel.tsx` | 按标题生成大纲，点击跳转。 |
| `DiagramPanel.tsx` | 列出文档里的 Mermaid 图。 |
| `SearchPanel.tsx` | 在当前文件夹里全文搜索。 |
| `FindBar.tsx` | 当前文档内查找。 |
| `CommandPalette.tsx` | 命令面板和快速打开。 |
| `SettingsDialog.tsx` | 外观、编辑器、图片、截图和快捷键设置。 |
| `WysiwygEditor.tsx` | 正文编辑器（编辑模式可写，阅读模式只读）。 |
| `SourceEditor.tsx` | 源码分栏编辑器。 |
| `ReadingPane.tsx` | 备用 HTML 渲染（当前阅读由 `WysiwygEditor` 只读承载）。 |
| `EditorMenu.tsx` | 编辑器右键和格式菜单。 |
| `StatusBar.tsx` | 底部状态栏：模式、字数、字号。 |
| `Icons.tsx` | 界面图标。 |
| `ContextMenu.tsx` | 通用右键菜单。 |
| `NameDialog.tsx` | 新建或重命名时的名称输入框。 |

### `src/lib/`

| 文件 | 作用 |
| --- | --- |
| `bridge.ts` | 前端调用主进程的接口。 |
| `markdown.ts` | Markdown 渲染，含公式和代码高亮。 |
| `mermaid.ts` | 渲染和刷新 Mermaid 图。 |
| `diagrams.ts` | 流程图、时序图等插入模板。 |
| `text.ts` | 标题提取、字数统计和文本编解码。 |
| `export.ts` | 导出 PDF、HTML、Word 前的页面整理。 |
| `find.ts` | 文档内搜索的高亮。 |
| `jump.ts` | 从搜索或大纲跳到指定行。 |
| `code-highlight.ts` | 代码块语法高亮。 |
| `samples.ts` | 第一次打开时的欢迎文档。 |

### `src/styles/`

| 文件 | 作用 |
| --- | --- |
| `tokens.css` | 颜色、字号、间距等设计变量。 |
| `app.css` | 窗口、侧栏、对话框等界面样式。 |
| `editor.css` | 编辑器和阅读区样式。 |

### `src/capture/`

| 文件 | 作用 |
| --- | --- |
| `main.tsx` | 截图覆盖层入口。 |
| `Overlay.tsx` | 框选、标注、工具条、快捷键提示和像素放大镜。 |
| `draw.ts` | 标注图形的数据结构和绘制。 |
| `capture.css` | 截图覆盖层样式。 |
| `control-main.tsx` | 长截图窗口入口。 |
| `control.tsx` | 长截图预览、滚动拼接、裁剪和工具条。 |
| `control.css` | 长截图窗口样式。 |
| `clipboard.ts` | 把截图写入系统剪贴板。 |

### `src/pin/`

| 文件 | 作用 |
| --- | --- |
| `main.tsx` | 贴图窗口入口。 |
| `Pin.tsx` | 置顶图片：拖动、缩放、旋转、透明度和鼠标穿透。 |
| `pin.css` | 贴图窗口样式。 |

### 生成目录

| 目录 | 作用 |
| --- | --- |
| `dist/` | `npm run build` 的页面产物，打包时打进应用。 |
| `release/` | `build.bat` 的输出：免安装目录、安装包和便携版。 |
| `node_modules/` | npm 安装的依赖，不提交、不手改。 |

文档和设置保存在本机用户数据目录。卸载安装包时默认不删除这些数据。

## 参与贡献

欢迎提交 Issue 和 Pull Request。开发环境、提交规范与 PR 流程见 [CONTRIBUTING.md](CONTRIBUTING.md)。

CI 会在每次 PR 时自动执行类型检查和构建。当前可认领的方向：

- macOS 适配（窗口红绿灯、应用菜单、`open-file`、屏幕录制权限、文件关联）
- 自动化测试（把 `scripts/` 下的探针整理成测试）
- 大文档渲染性能
- README 截图、英文文案校对

## 许可证

本项目采用 [MIT](LICENSE) 许可证。
