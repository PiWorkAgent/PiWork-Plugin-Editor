# PiWork 插件：代码编辑器（`com.pi.editor`）

PiWork 的首方代码编辑器插件，通过协议 15 的宿主契约工作：

- `contributes.editors` 认领文本文件；
- `workspace.file.read/write` 读写工作区文件（宿主收口，带 mtime 冲突保护）；
- `workspace.dir.list` / `workspace.file.open` 给面包屑的文件树列目录、打开文件；
- `pi-plugin://com.pi.editor/__ws/<工作区>/<相对路径>` 让预览加载工作区里的
  相对资源（图片、样式表、脚本），同样受 `workspace.files` 权限与工作区边界约束；
- `onPanelBeforeClose` 先把缓冲写入磁盘，只有保存失败才确认关闭；
- `panel.setTabState` 把脏标签钉住、干净标签交回 LRU；
- `file.changed` 事件让缓冲随 agent 改动重载；缓冲里还有没写完的改动时提示冲突，避免覆盖；
- `contributes.processes` + `subprocess.*` 启动语言服务（TS/Python 随插件打包，
  Rust/Go/Java 用系统 PATH）；
- `changes.show` 让编辑器头部的「改动」按钮打开改动面板，并选中当前文件；
- `chat.send` 把「询问 AI」的问题连同选中代码发到当前对话。

面板 `editor` 是右栏多标签编辑器（CodeMirror + LSP 诊断/hover/补全/
转到定义/重命名）。改动审阅在协议 15 拆成了独立插件
[PiWork-Plugin-Changes](https://github.com/PiWorkAgent/PiWork-Plugin-Changes)（`com.pi.changes`）；
没有安装它时，「改动」按钮会提示原因。

页面是原生视图里的 CodeMirror 页面，后端进程负责一切文件与宿主交互。

## 编辑体验

照 VS Code / Cursor 的习惯做：

- 配色是 VS Code Light+ / Dark+，跟随应用主题切换；
- 代码不自动换行，Markdown/纯文本换行，`⌥Z` 切换（按两类文件分别记住）；
- 缩进参考线、当前行号高亮、括号匹配、鼠标移到行号栏才显示折叠箭头；
- 头部是面包屑（工作区内的相对路径 › 文件 › 光标所在的符号）：点目录或文件名
  弹出这一层的文件树（`workspace.dir.list`，逐层展开，点文件即打开），点符号
  或按 `⇧⌘O` 打开文件大纲；
- 浮动查找框：大小写/全词/正则、`当前/总数` 计数、替换（`⌥⌘F`）；
- 右键菜单：转到定义、重命名符号、询问 AI、剪切/复制/粘贴、查找/替换、
  切换行注释、复制路径；头部「…」菜单放保存、重新加载、跳转到行、折叠等；
- 自动保存：键入、粘贴、补全，以及撤销智能体的一处改动，停顿约一秒后写入磁盘，
  失焦或 `⌘S` 会立刻写。智能体直接改文件时内容已经在磁盘上，编辑器随
  `file.changed` 载入；只有缓冲里还有来不及写完的改动时才停下来问要重新加载还是覆盖；
- 选中代码后出现「询问 AI ⌘L」，在代码下方弹出提问框，发送后进入当前对话；
- 预览：Markdown（GFM、任务列表、代码高亮、内嵌 Mermaid）、HTML、Mermaid
  （`.mmd`）文件在路径栏有预览按钮。打开后默认和源码左右分栏，各自栏目顶部
  是自己的标签：左边是文件路径，右边是「Markdown 预览」这类标题，都不占用
  窗口顶部的标签栏。点路径标签的 × 只留预览，点预览标签的 × 只留源码；关掉
  窗口上的文件标签会把两边一起关掉。`⇧⌘V` 或 `⌘K V` 打开预览。边写边更新，
  预览跟随编辑器滚动，双击预览里的段落跳回源码。Markdown 经过 DOMPurify 清洗；HTML
  跑在无 `allow-same-origin`
  的沙箱 iframe 里，脚本能执行但拿不到插件 SDK 和宿主。SVG 由宿主当作图片，
  交给图片查看器；
- 状态栏：问题数（点开问题列表）、行列与选中字数（点开跳转到行）、缩进
  （点开切换 2/4 空格或制表符）、编码、换行符、语言、语言服务状态。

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
  只会在状态栏显示「语言服务不可用」。
