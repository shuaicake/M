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

这会同时启动 Vite（`http://localhost:5173`）和 Tauri 窗口（`tauri dev`）。只编译页面、不打开窗口：

```bat
npm run build
```

`build` 会先跑类型检查（`tsc --noEmit`），类型错误会直接中断构建。只想单独检查类型：

```bat
npm run typecheck
```

## 打包

```bat
npm run dist
```

会先重建图标，再通过 Tauri CLI 生成 Windows 安装包（NSIS），产物在 `src-tauri/target/release/bundle/nsis/M_<版本>_x64-setup.exe`，可执行文件本体在 `src-tauri/target/release/m.exe`。只编译可执行文件、不打安装包用 `npm run pack`。打包配置见 `src-tauri/tauri.conf.json`。

`dist` 会触发 `npm run build`（已含类型检查 `tsc --noEmit`），类型错误会直接中断构建。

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
├── index.html               主窗口页面
├── pages/                   其他窗口的 HTML 入口
│   ├── capture.html         全屏截图覆盖层
│   ├── pin.html             贴图窗口
│   ├── record.html          录屏窗口
│   ├── scroll.html          长截图窗口
│   ├── scrollmask.html      长截图遮罩
│   ├── scrollpreview.html   长截图预览
│   └── viewer.html          导出渲染窗口
├── package.json             依赖与脚本
├── package-lock.json        依赖锁定
├── tsconfig.json            TypeScript 配置
├── vite.config.ts           构建配置（页面入口清单）
├── scripts/                 构建辅助脚本
│   ├── build-katex-export-css.mjs
│   ├── make-ico.cjs         图标唯一源 build/icon.svg → 生成 png/ico 并同步到 src-tauri/icons/
│   └── vite/                自定义 Vite 插件
├── build/                   应用图标源文件（icon.svg / png / ico）
├── src/                     前端源码
│   ├── main.tsx             编辑器入口
│   ├── App.tsx              主界面布局
│   ├── store.ts             文档与设置状态
│   ├── types.ts             共用类型
│   ├── components/          界面组件
│   ├── lib/                 渲染、图表、导出等逻辑
│   │   ├── bridge/          Tauri 桥（tauri.ts / tauri-bridge.ts / install.ts）
│   │   ├── cm/              CodeMirror 扩展
│   │   ├── patch/           Milkdown 补丁
│   │   └── ...
│   ├── styles/              界面样式
│   ├── capture/             截图 / 长截图 / 录屏界面
│   ├── pin/                 贴图窗口界面
│   └── viewer/              导出渲染窗口
├── src-tauri/               Rust 桌面外壳（Tauri 2）
│   ├── src/
│   │   ├── ipc/             命令层（只做转发）
│   │   ├── core/            纯逻辑：路径、设置、文件树、打印参数
│   │   ├── capture/         截图 / 录屏
│   │   ├── platform/        系统能力封装（Win32 / OCR / WebView2）
│   │   ├── state.rs         全局状态
│   │   └── lib.rs           入口与命令注册
│   ├── capabilities/        窗口权限
│   ├── icons/               应用图标
│   └── tauri.conf.json      Tauri 配置
├── dist/                    vite 编译结果（不提交）
└── node_modules/            依赖
```

### 生成目录

| 目录 | 作用 |
| --- | --- |
| `dist/` | `npm run build` 的页面产物，Tauri 打包时嵌入。 |
| `src-tauri/target/` | Rust 构建产物与安装包。 |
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
