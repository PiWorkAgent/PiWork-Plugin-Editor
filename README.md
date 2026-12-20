# PiWork 插件：代码编辑器（`com.pi.editor`）

PiWork 的首方代码编辑器插件，通过协议 15 的宿主契约工作：

- `contributes.editors` 认领文本文件；
- `workspace.file.read/write` 读写工作区文件（宿主收口，带 mtime 冲突保护）；
- `onPanelBeforeClose` 在关闭前确认未保存的改动；
- `panel.setTabState` 把脏标签钉住、干净标签交回 LRU；
- `file.changed` 事件让缓冲随 agent 改动重载或提示冲突；
- `contributes.processes` + `subprocess.*` 启动语言服务（TS/Python 随插件打包，
  Rust/Go/Java 用系统 PATH）；
- `changes.show` 让编辑器头部的「改动」按钮打开改动面板，并选中当前文件。

面板 `editor` 是右栏多标签编辑器（CodeMirror + LSP 诊断/hover/补全/
转到定义/重命名）。改动审阅在协议 15 拆成了独立插件
[PiWork-Plugin-Changes](https://github.com/PiWorkAgent/PiWork-Plugin-Changes)（`com.pi.changes`）；
没有安装它时，「改动」按钮会提示原因。

页面是原生视图里的 CodeMirror 页面，后端进程负责一切文件与宿主交互。

## 构建

```bash
npm install
npm run build          # dist/backend.mjs + ui/index.html
npm run typecheck
```

## 本地开发（在 PiWork 仓库里）

```bash
git clone https://github.com/PiWorkAgent/PiWork-Plugin-Editor
PI_DEV_PLUGINS=/path/to/PiWork-Plugin-Editor pnpm dev:desktop:plugins
```

打开右栏的「代码编辑器」标签，点文件树里的文本文件。dev 根会覆盖用户插件目录
里已安装的同 id 插件，所以改完源码重新 `npm run build` 即可看到效果。

## 发布

```bash
# 1. 改 manifest.json 的 version
# 2. 提交并推送 tag v<version>，Actions 自动构建并发布 Release：
git tag v0.1.0 && git push origin v0.1.0
```

Release 资产包含 `<id>-<version>.zip` 与 `index.json`：zip 里只有运行时内容
（manifest、`dist/`、`ui/`、以及语言服务所需的 node_modules 闭包），
`index.json` 里的 sha256/绝对 URL 供 [PiWork-Registry](https://github.com/PiWorkAgent/PiWork-Registry)
聚合进插件市场。发版后不需要再改 registry。

## 说明

- Python 语言服务使用 pyright 的 Node 入口（`node_modules/pyright/langserver.index.js`），
  随插件一起打包，不要求系统装有 Python。
- toolchain 下载（让 Rust/Go/Java 无需系统安装）尚未实现，缺失的语言服务
  只会显示「LSP 不可用」。
