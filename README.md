# cocos-cli

Cocos Creator 项目的命令行工具，提供**离线资源检查、原生构建和 Funplay MCP 接入**。主要验收版本为 Creator 3.8.8。

### npm 安装

```bash
npm install -g @alanwalk/cocos-cli
cocos --version
```

也可以用 npx 直接运行：

```bash
npx @alanwalk/cocos-cli --version
```

## 常用命令

| 命令 | 用途 |
| --- | --- |
| `cocos create --project <新目录> --type 2d` | 用本机 Creator 3.8.8 模板创建项目，支持 `2d` 和 `3d`。 |
| `cocos info` | 查看项目和编辑器版本。 |
| `cocos open [--foreground]` | 打开 Creator 项目。Windows 默认在后台启动，可从任务栏打开窗口。macOS 默认显示主窗口且不请求焦点。显式传 `--foreground` 可请求焦点。 |
| `cocos check` | 检查 Meta、重复 UUID 和无效序列化引用。 |
| `cocos asset refs <路径或UUID>` | 查找磁盘文本资源中的序列化引用。 |
| `cocos prefab inspect <文件>` / `cocos prefab diff <旧文件> <新文件>` | 只读查看 Prefab 结构或比较字段。 |
| `cocos build --build-config <导出的JSON> --json` | 使用 Creator 原生命令构建。运行机器需要 Creator 支持的 GUI 环境。 |
| `cocos mcp status` / `doctor` / `stop` / `restart` | 查看状态、诊断连接、正常退出或重启。 |

省略 `--project` 时，CLI 从当前目录向上查找 Creator 3.x 项目。CLI 按项目声明的版本查找编辑器，并搜索 Windows 和 macOS 的常见安装目录。自定义安装位置可用 `--editor`。运行 `cocos --help` 或 `cocos <子命令> --help` 查看完整参数。

## MCP

场景编辑、资源管理和预览等 MCP 能力由 [Funplay Cocos MCP](https://github.com/FunplayAI/funplay-cocos-mcp) 提供。`cocos mcp` 负责扩展安装、编辑器生命周期和客户端注册。

连接以 Funplay 0.7.6 的接口为基准，使用 MCP 协议 `2025-11-25` 和工具的 `structuredContent` 结果。没有 Funplay 配置文件且未设置 `COCOS_MCP_PORT` 时，端口按项目派生。已有配置文件省略 `portMode` 时，Funplay 使用固定端口。

| 命令 | 用途 |
| --- | --- |
| `cocos mcp setup [--global]` | 安装 Funplay 扩展。 |
| `cocos mcp update [--global]` | 更新已安装的 Funplay 扩展。 |
| `cocos mcp ensure` | 启动或复用 Creator，等待 MCP 就绪。 |
| `cocos mcp register --client <客户端> [--skills]` | 注册客户端 MCP，可同时安装 Funplay Skills。 |
| `cocos mcp status` | 查看目标项目的编辑器和 MCP 状态。 |
| `cocos mcp doctor` | 诊断 Creator 版本、进程和 MCP 连接。 |
| `cocos mcp preview [--browser edge\|chrome] [--isolated]` | 默认交给日常浏览器，显式隔离时采集日志。 |
| `cocos mcp stop [--save]` | 正常退出 Creator，可先保存场景。 |
| `cocos mcp restart [--save]` | 正常重启 Creator，可先保存场景。 |

### 浏览器预览与日志

从 1.1.0 起，日常操作默认复用常规浏览器；需要自动采集日志时显式使用 `--isolated`。

先打开目标 Creator 项目并确认 Funplay MCP 在线，在预览工具栏选择浏览器模式，再运行：

```powershell
cocos mcp preview --project C:\Workspace\evo-cocos --browser edge --json
```

命令需要本机安装 Edge 或 Chrome。省略 `--browser` 会自动查找浏览器，Windows 优先 Edge，macOS 和 Linux 优先 Chrome。

默认只将已核验的本机预览 URL 交给所选浏览器的常规启动机制。浏览器自行复用正常配置下的现有实例（未运行则正常启动），不会新建独立预览配置、修改扩展或帐号设置、读取其他标签页或启用远程调试。CLI 交付打开请求后立即返回（JSON 为 `browserMode: "reuse"`、`logCapture: false`、`handoff: "requested"`），不会确认网页已载入、自动采集日志或关闭浏览器。日常浏览器的首次提示和企业策略仍由浏览器自身管理。复用失败时不会静默回退到隔离模式。

**自动化验收或持续日志采集必须显式传入 `--isolated`。** 该模式需要支持内置 WebSocket 的 Node.js（推荐 22 或更高版本）：

```powershell
cocos mcp preview --project C:\Workspace\evo-cocos --browser edge --isolated --json
```

CLI 在项目的 `temp/cocos-cli/preview-profile-edge` 或 `preview-profile-chrome` 使用独立的持久浏览器配置，只打开一个游戏标签页。每次启动禁用浏览器同步和扩展，并抑制首次运行提示；不会使用或修改日常浏览器配置。Edge 的系统隐式登录及组织管理策略仍可能自动引入浏览器帐号，CLI 不修改系统策略，也不保证完全匿名；专用配置用于保留项目网站状态。关闭预览会保留专用配置，后续同项目同浏览器复用；清理 Creator 的 `temp` 时会重新初始化。同一配置已被其他预览占用时命令拒绝启动。Console、未捕获的脚本异常和浏览器报告的网络错误实时写入项目的 `temp/cocos-cli/preview-*.jsonl`，单次上限 8 MiB。关闭测试标签页或按 Ctrl+C 即可结束，CLI 只退出自己启动的独立浏览器，日志会保留。`--json` 在结束时输出 `browserMode: "isolated"`、`logCapture: true`、日志路径、记录数和停止原因，采集提示走 stderr。

1.1.2 修复 Windows Edge 启动进程正常交接时独立预览提前中止的问题。关闭预览时，CLI 最多等待 1.5 秒确认本次已核验的调试端口释放；若端口仍监听或无法确认关闭，仍会显示退出提示。不会接管其他浏览器或终止未知进程。

## 参考

- [变更记录](CHANGELOG.md)
- [验收步骤](docs/VALIDATION.md)
- [原生构建](docs/BUILD_HANDOFF.md)
- [Creator 3.8.8 命令行参考](docs/CREATOR_3.8.8_CLI.md)
