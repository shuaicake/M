# 参与贡献

感谢你愿意参与 M。这是一个一个人起步的 Windows 桌面工具，欢迎任何形式的帮助：代码、文档、测试、反馈与校对。

## 开始之前

- 先搜一下 [Issues](https://github.com/shuaicake/M/issues) 和 [Discussions](https://github.com/shuaicake/M/discussions)，避免重复。
- 大的改动（新模块、重构、改交互）请先开 Issue 或 Discussion 对齐方案，避免写完才发现方向不对。
- 小的修复可以直接提 PR。

## 开发环境

- Windows 10 或更高（macOS 适配进行中，暂不作为默认开发环境）
- Node.js 20+（CI 使用 22）
- Rust stable 工具链 + MSVC Build Tools（Tauri 2 桌面外壳）

```bat
npm install
npm run dev
```

常用命令：

| 命令 | 作用 |
| --- | --- |
| `npm run dev` | 启动 Vite 开发服务器和 Tauri 窗口（`tauri dev`） |
| `npm run typecheck` | 类型检查，CI 会执行 |
| `npm run build` | 类型检查 + 生成 KaTeX 导出样式 + Vite 构建，CI 会执行 |
| `npm run dist` | 重建图标并打 Windows 安装包（NSIS） |
| `npm run pack` | 只编译可执行文件，不打安装包 |

> 提交前请确保 `npm run typecheck` 和 `npm run build` 都能通过，CI 会自动再跑一遍。

## 分支与提交

1. Fork 本仓库，clone 你的 fork。
2. 从 `main` 新建分支，例如 `feat/xxx`、`fix/xxx`、`docs/xxx`。
3. 只包含本次改动相关的内容，不要把格式化、重命名和功能修改混在同一个 PR 里。
4. 提交信息沿用 Conventional Commits：

```
feat(editor): 新增 xxx
fix(capture): 修复 xxx
docs: 更新 xxx
refactor: 整理 xxx
chore: 升级 xxx
```

5. 推送分支并向上游 `main` 提 PR，合并策略为 Squash merge。

## 代码约定

- 界面文案只保留中文和英文（`zh-CN` / `en-US`），新增文案需要同时补齐两种语言。
- 不要提交 `node_modules/`、`dist/`、`release/`、`src-tauri/target/` 等产物。
- 不保留 `_old`、`_bak`、`legacy` 命名和注释掉的旧代码；未使用的 import、变量、函数请一并清理。
- 遵循现有目录结构：界面组件放 `src/components/`，与界面无关的逻辑放 `src/lib/`，样式放 `src/styles/`。
- 交互改动请附截图或录屏（GIF 即可）。
- 涉及截图、贴图、长截图、块拖拽等功能时，优先补充或更新 `scripts/` 下的探针脚本。

## PR 要求

- 描述里写清楚：改了什么、为什么改、怎么验证（界面改动附截图）。
- 关联对应 Issue，例如 `Closes #12`。
- CI 必须通过。

## 当前可认领的方向

- macOS 适配：窗口红绿灯、应用菜单、`open-file`、屏幕录制权限、文件关联
- 自动化测试：把 `scripts/` 下的探针整理成可重复执行的测试
- 大文档渲染性能
- README 补充截图与英文文档校对
- 主题与配色

## 许可证

本项目采用 [MIT](LICENSE) 许可证。提交 PR 即表示你同意本次贡献以 MIT 许可证发布。
