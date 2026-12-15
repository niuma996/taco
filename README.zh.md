<div align="center">

<img src="assets/taco.png" alt="Taco Logo" width="160" />

<h3>协议优先的 Agent 运行时与多态桌面工作台</h3>

<p>
  <a href="README.md">English</a> · <strong>中文</strong>
</p>

<p>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-C27856?style=flat-square" alt="MIT License" /></a>
  <img src="https://img.shields.io/badge/Node-%3E%3D22-4975A1?style=flat-square" alt="Node >= 22" />
  <img src="https://img.shields.io/badge/Desktop-Tauri%202%20%2B%20React-365C8C?style=flat-square" alt="Tauri 2 + React" />
  <img src="https://img.shields.io/badge/Wire-NDJSON--RPC-2E7B43?style=flat-square" alt="NDJSON-RPC" />
  <img src="https://img.shields.io/badge/Editors-ACP%20Bridge-4975A1?style=flat-square" alt="ACP Ready" />
</p>

<p>
  <a href="#核心特色">核心特色</a> ·
  <a href="#架构与协议">架构与协议</a> ·
  <a href="#快速开始">快速开始</a> ·
  <a href="#协议与第三方接入">协议与接入</a> ·
  <a href="#仓库结构">目录结构</a>
</p>

</div>

Taco 是一个协议优先的 AI Agent 运行时与桌面端工作台，基于 [`@taco-ai/pi-harness`](packages/sidecar/package.json) 与 `pi-ai` 构建。单个常驻 sidecar 守护进程（`@taco-ai/sidecar`）通过 stdio 或本地 socket 暴露 **NDJSON JSON-RPC** 接口，让 Tauri 2 + React 桌面客户端、支持 ACP 协议的编辑器（`@taco-ai/acp`）、命令行工具（`@taco-ai/cli`）以及外部 IM 渠道能够并发驱动多工作区、多会话的智能体协作。

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/readme/hero-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="assets/readme/hero-light.png" />
    <img src="assets/readme/hero-light.png" alt="Taco Desktop 三态一体界面" width="100%" />
  </picture>
</p>

<details>
<summary><img src="https://img.shields.io/badge/%E5%AE%89%E8%A3%85%E6%8F%90%E7%A4%BA-%E6%9C%AA%E7%AD%BE%E5%90%8D%E9%A2%84%E8%A7%88%E7%89%88-C27856?style=flat-square" alt="安装提示" align="absmiddle" /> <strong>从 GitHub Releases 下载安装包？</strong>首次启动 <code>macOS</code> / <code>Windows</code> 安全提示说明</summary>

由于公开发布的预览版安装包尚未使用付费证书签名，操作系统在首次启动时可能会提示安全确认。请仅从仓库所有者发布的官方 Release 页面下载安装包。

**macOS — Gatekeeper「无法打开，因为无法验证开发者」：**

1. 关闭提示框，打开 **系统设置 → 隐私与安全性**。
2. 滚动至页面底部，找到 *"无法打开 Taco，因为开发者无法识别"* 旁的 **仍要打开** 并确认。

如果「仍要打开」按钮已过期（首次拦截后约 1 小时内显示），可对已确认来源的应用手工清除隔离属性：

```bash
xattr -dr com.apple.quarantine "/Applications/Taco.app"
```

**Windows — SmartScreen「Windows 已保护你的电脑」：**

1. 在弹窗中点击 **更多信息**。
2. 展开后点击 **仍要运行**。请勿关闭 SmartScreen 或 Windows Defender；若系统提示应用因信誉过低被阻止，请取消并从官方 Release 页面重新下载。

</details>

---

## 核心特色

### 1. 三态一体纯净界面（工作区 · 渠道 · 机器人）

桌面端外层窗口始终保持纯净的对话体验。顶栏一只滑动胶囊即可在三种心智模式间无缝切换，无需在侧边堆叠多层导航栏：

- **工作区（Workspaces）** — 面向本地代码库与 Git Worktree，提供流式工具执行轨迹、Plan 模式审批闸门、回合级检查点与对话内沙箱产物渲染。
- **渠道聊天（Channels）** — 接入微信、企业微信及自定义渠道插件的双向会话入口，支持按工作区配置的 IM 安全策略与路由。
- **机器人（Bots）** — 拥有独立人格、模板、定时任务与工作区委托能力的自主助理（`bot://`）与多机器人协作群聊。

全部静态配置（子代理、Skill、记忆、工具、MCP、渠道、插件）统一收口至侧栏底部配置坞与配置弹框，并自动跟随当前模式作用域。

---

### 2. 结构化 Prompt Tag 体系（插件可见性与抗压缩控制）

无论是内置子系统还是第三方插件，注入上下文的 `<tag>` 都经由统一的 `TagSpec` 注册表管理，通过两条正交策略在不污染聊天界面和长对话上下文的前提下精准控流：

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/readme/tag-pipeline-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="assets/readme/tag-pipeline-light.svg" />
    <img src="assets/readme/tag-pipeline-light.svg" alt="Taco Prompt Tag 可见性与抗压缩管线" width="100%" />
  </picture>
</p>

- **`tuiVisibility`（`visible` / `hidden` / `ephemeral` / `quote`）** — 将「模型需要看到的上下文」与「前端需要展示的内容」彻底解耦。`<instructions>`、`<memory>`、`<skill_body>` 等内部提示词对用户完全隐藏，引用内容则可按 `quote` 卡片优雅渲染。
- **`compression`（`pin` / `pinOnce` / `summarize` / `drop`）** — 精确声明标签在上下文压缩时的抗压缩策略。例如 `<skill_body name="…">` 采用带 `dedupAttr: "name"` 的 `pinOnce`，保证已激活技能在首轮压缩后依然完整可用、避免重复占位；每轮动态注入的标签则配置为 `drop`，在压缩时剥离并在下轮重新注入最新快照。
- **插件原生扩展** — 插件通过 `@taco-ai/extension-api` 注册自定义 `<tag>` 后，自动获得同等的解析、前端显隐与抗压缩能力。

---

### 3. 一等公民机器人、多 Bot 群聊与双向 IM 桥接

Taco 将常驻个人助理与多角色协作直接内置为与本地编程同等重要的一等能力：

- **独立机器人（`bot://`）** — 每个机器人拥有独立工作区、`AGENTS.md` 人设、头像、可复用模板（支持随附 `defaultJobs`）与首次主动引导对话。
- **多机器人协作群聊** — 在同一群聊内调度多个专长机器人，支持 `@mention` 精准唤醒、接力上限防死循环、消息引用与文件附件。
- **托管工作区委托（`botDelegateToWorkspace`）** — 机器人可将编码或分析任务安全委托给已授权的本地项目工作区执行，支持 Git Worktree 隔离与 Work 账本实时追踪。
- **无人值守安全围栏与 IM 桥接** — 机器人群聊、定时任务及外部 IM 桥接回合默认采用 `read-only` 策略，并支持按需放宽为 `queue-approval`（挂起审批）或 `allow-scoped`。内置微信、企业微信及可扩展 Channel SDK，支持成员白名单、回环抑制与限流。

---

<a id="架构与协议"></a>

### 4. 协议优先 & 一核多端（`NDJSON-RPC` + `ACP` 编辑器桥接）

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/readme/architecture-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="assets/readme/architecture-light.svg" />
    <img src="assets/readme/architecture-light.svg" alt="Taco 协议优先多端架构" width="100%" />
  </picture>
</p>

- **一 Daemon 多工作区** — `@taco-ai/sidecar` 既支持直接 `NDJSON over stdio` 驱动，也可作为常驻守护进程（`taco start`）运行，按 `cwd` 在同一 Unix Socket / Windows 命名管道上并发服务多个客户端与工作区。
- **ACP 编辑器无缝接入（`@taco-ai/acp`）** — 通过 `taco acp` 将正在运行的 Taco 守护进程桥接至 Zed、JetBrains、Neovim 等支持 Agent Client Protocol 的编辑器，共享同一套会话、权限与扩展生态。
- **Append-Only JSONL 存储** — 会话树、对话历史与事件日志均以追加写 JSONL 持久化，全程可回放、零 schema 迁移成本。

---

### 5. 完备的原生 Agent 运行时 —— 外部 Agent 以子代理协同

不同于只为外部 CLI 包一层界面的「Agent 壳」应用，Taco 本身内置了一套完整的原生 Agent 运行时（`standard` 引擎），自带工具循环、Plan 模式、Tasks、检查点、主题记忆、Prompt Tag、权限围栏、Skill 与扩展体系。

- **外部 Agent 作为子代理接入** — 对其他 Agent（`Claude Code`、`Codex` 以及外部 `ACP` Agent）的调度并非替代主运行时，而是以可插拔子代理（Subagent Runtime）的形式纳入 Taco 统一的 `agent` / `chatToAgent` / `listAgentSessions` 编排层，共享工作区边界与原生会话续聊能力。
- **基于 MCP 的双向通信能力** — 启动 `Claude Code`（进程内 SDK MCP Server）或 `Codex`（单次运行带令牌鉴权的本地 Socket/Stdio MCP 桥）子代理时，Taco 会将 `chatToAgent` 与 `listAgentSessions` 挂载进子代理，使外部 Agent 也能反向发起通信并与其他会话协同。

---

## 更多内置运行时能力

| 能力 | 说明 |
|---|---|
| **子代理隔离与防护** | 支持 `standard`、`claude-code`、`codex` 与 `acp` 四类子代理运行时，提供工具白名单、递归深度限制、`independent` / `fork` 上下文模式与原生会话续聊。 |
| **Plan 模式与检查点** | `planEnter` / `planExit` 围绕 `.taco/plans/<slug>.md` 实施写前审批硬闸门；回合级写前快照支持随时一键回滚。 |
| **对话内沙箱产物渲染** | `publishArtifact` 可在会话卡片内就地预览单文件 HTML、含独立 CSS/JS/ES Module 的 HTML 目录、Markdown、CSV 与图片，并支持实验性回传原 IM 渠道（参见[渠道产出物配置](docs/03-config.zh.md#channel-artifacts)）。 |
| **5 级风险 PermissionBroker** | 覆盖 `readOnly` 到 `privilegeEscape` 五级风险判定，支持 `once` / `session` / `global` 授权作用域、子代理继承与按工作区覆盖的 IM 策略。 |
| **主题记忆与 Dream 整理** | 基于主题文件的长期记忆（`MEMORY.md` + `projects/`），支持后台 Dream 自动整合与按轮按需注入。 |
| **扩展系统与按需 MCP** | 通过 `@taco-ai/extension-api` 统一贡献工具、Skill、Tag 与 IM 渠道；支持 stdio 与 Streamable HTTP MCP 服务按需动态加载。 |

---

## 仓库结构

```text
taco/
├── packages/
│   ├── protocol/              # 协议合约（类型、Schema 与常量）
│   ├── shared/                # Node 类型化客户端与守护进程拉起辅助
│   ├── extension-api/         # 扩展作者公共 TypeScript 类型契约
│   ├── builtin-extensions/    # 内置扩展与技能（Git、PDF、Office、脱敏等）
│   ├── builtin-channels/      # 内置 IM 渠道（微信、企业微信、Channel SDK）
│   ├── sidecar/               # NDJSON-RPC 智能体运行时与守护进程
│   ├── acp/                   # 面向编辑器的 Agent Client Protocol 桥接
│   └── cli/                   # `taco` 命令行启动器与守护进程监管工具
├── clients/
│   ├── taco-desktop/          # Tauri 2 + React 三态一体桌面工作台
│   └── debug-console/         # 终端调试客户端
├── examples/
│   ├── python-cli/            # 零依赖 Python 接入示例
│   ├── extension-minimal/     # 最小扩展开发示例
│   └── node-tui/              # 基于 @taco-ai/shared 的 Node.js TUI 示例
├── docs/                      # 架构、配置、协议与扩展开发指南
└── assets/                    # 品牌 Logo 与 README 矢量图示
```

---

## 快速开始

### 方式一：通过 CLI 启动守护进程（`@taco-ai/cli`）

```bash
npm i -g @taco-ai/cli

taco start       # 启动（或复用）共享守护进程并输出 socket 路径
taco status      # 查看进程 PID、运行时长与实例状态
taco install     # 注册为系统服务（macOS LaunchAgent / Windows Task Scheduler）
taco acp         # 以 stdio 模式服务支持 ACP 的编辑器
taco stop        # 优雅关闭守护进程
```

### 方式二：从源码运行

```bash
git clone <repo> taco
cd taco
pnpm install
pnpm protocol:build && pnpm shared:build && pnpm acp:build && pnpm extension-api:build
```

以热重载模式启动 sidecar（stdio 输出 NDJSON）：

```bash
pnpm dev:sidecar
```

或启动 Tauri 2 + React 桌面客户端（Rust 后端会自动解析并拉起共享的 `taco-sidecar` 守护进程，详见 [docs/02-architecture.zh.md](docs/02-architecture.zh.md)）：

```bash
pnpm dev:desktop
```

---

## 协议与第三方接入

### 强制握手与协议规范

客户端连接后必须先完成 `initialize` 握手，服务端才会受理其余 RPC 请求：

```text
client → server:   initialize   { protocolVersion, clientCapabilities }
server → client:   initialize   { serverVersion, serverCapabilities, instanceId, pid }
```

完整线路协议见 [docs/sidecar-protocol.md](docs/sidecar-protocol.md)（修改 RPC 后可执行 `pnpm sidecar:docs` 重新生成）。

### ACP 编辑器桥接与插件扩展

- **编辑器（ACP）** — 将编辑器中的 ACP Agent 命令指向 `taco acp`，即可复用桌面端同一套守护进程、工作区与权限规则。
- **扩展开发** — 参考[插件作者指南](docs/05-extension-authoring.zh.md)与[最小示例](examples/extension-minimal/)，为工作区或全局注册自定义工具、Skill、Prompt Tag 与 IM 渠道。

### 多语言客户端接入示例

| 语言 | 示例目录 | 说明 |
|---|---|---|
| TypeScript / Node.js | [examples/node-tui/](examples/node-tui/) | 使用 `@taco-ai/shared` 类型化 `TacoClient` |
| Python | [examples/python-cli/](examples/python-cli/) | 零依赖（`subprocess.Popen` + 标准库） |

```typescript
import { TacoClient } from "@taco-ai/shared/node";
import { createDefaultSidecarSpawn } from "@taco-ai/shared/spawn";

const client = new TacoClient(
    createDefaultSidecarSpawn({ command: "taco-sidecar", args: [] }),
);

await client.start();
await client.handshake();
client.onPush((frame) => console.log("[push]", frame.method));

await client.workspaceList();
const { sessionId } = await client.sessionCreate({ workspace: cwd, initialPrompt: "hello" });
await client.sessionPrompt({ workspace: cwd, sessionId, text: "echo ping" });
```

---

## License

MIT — see [LICENSE](LICENSE).
