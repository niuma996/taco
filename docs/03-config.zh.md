# 配置指南

> 本文回答"如何配置 Taco"。

## 1. 安装

```bash
cd taco
pnpm install
pnpm protocol:build && pnpm shared:build && pnpm extension-api:build
```

`pnpm install` 一次性安装所有 workspace package（`@taco-ai/sidecar` + `@taco-ai/shared` +
`@taco-ai/desktop`）并把 pi-harness/pi-ai 从 npm 拉下来。

如果遇到 `Ignored build scripts` 警告，先去 `pnpm-workspace.yaml` 中允许：

```yaml
allowBuilds:
  '@biomejs/biome': true
  '@google/genai': false
  esbuild: true
  protobufjs: false
```

### 1.1 系统服务注册（仅 release 构建）

非 debug 桌面端在首次启动时，setup 流程会自动执行 `taco install`
把 sidecar 注册成系统服务，使其在登出 / 重启后继续运行。CLI 在
首次启动时静默完成，不需要用户额外操作。

| 平台 | 注册方式 | 崩溃后自动重启 |
|---|---|---|
| macOS | LaunchAgent 写在 `~/Library/LaunchAgents/`，配 `RunAtLoad` | ✅（`KeepAlive`） |
| Windows | 当前用户登录时运行的 Task Scheduler 任务（`ONLOGON`） | ❌（本版本未配置） |
| Linux | `taco install` 直接返回 `unsupported platform` | ❌ |

`taco uninstall` 会移除系统注册但保留用户数据（sessions、logs、
`~/.taco/`）。检查状态用 `taco status`，清理用 `taco stop` + `taco uninstall`。

Linux 用户若要 daemon-on-boot，需要自写 systemd user unit。`taco start`
本身在 Linux 上是可用的——只要用户登录，daemon 就一直跑。

## 2. 存储位置

Taco 会读 / 写下列文件路径。基准目录是 `$TACO_HOME`，默认 `~/.taco/`。

| 路径 | 归属 | 说明 |
|------|------|------|
| `$TACO_HOME/taco.json` | sidecar + desktop | 全局配置（`TacoGlobalConfigShape`）。权限 `0600`。 |
| `$TACO_HOME/desktop.json` | 仅 desktop | 安装引导状态、debug 开关。sidecar 不读。 |
| `$TACO_HOME/workspace/` | desktop | 桌面端没有 workspace 时的默认 cwd。首次启动时创建。 |
| `$TACO_HOME/skills/` | sidecar + 用户 | 全局 skill 扫描根目录。**本地主** session 可以直接用 `write` 写进去 —— 不触发权限询问、不需要退回 shell。IM 与 subagent session 拿不到这个权限。 |
| `$TACO_HOME/agents/` | sidecar + 用户 | 全局 agent 扫描根目录。同一条直写路径，同样的限制。 |
| `$TACO_HOME/sessions/--<cwd-slug>--/<timestamp>_<sessionId>.jsonl` | sidecar | 本地 session transcript（`JsonlSessionRepo`），按工作区 cwd 的 slug 分目录（`/`、`\`、`:` 替换为 `-`，外包 `--…--`）；文件名中的 `<sessionId>` 经过 URI 编码。 |
| `$TACO_HOME/sessions/im/<channelId>/--<cwd-slug>--/<timestamp>_<sessionId>.jsonl` | sidecar | 按 IM 渠道存放的 session transcript（渠道 sessions 根目录下同样按 slug 子目录组织）。 |
| `$TACO_HOME/sessions/bots/<botId>/` | sidecar | Bot 会话 transcript 根目录（内部同样按 slug 子目录组织）。 |
| `$TACO_HOME/sessions/<sid>/tasks/` | sidecar | 按 session 的 task store —— 位于 `sessionsRoot` 下与 transcript 目录平级的 `<sid>` 目录，不在 transcript 目录内。 |
| `$TACO_HOME/bots/<botId>/` | sidecar | Bot 定义（`AGENTS.md`）、独立 `workspace/` 与状态。 |
| `$TACO_HOME/bot-groups/<groupId>/` | sidecar | Bot 群组定义、共享工作区与消息记录。 |
| `$TACO_HOME/bot-templates/<id>/` | sidecar + 用户 | 用户自建 Bot 模板（`template.json`、`AGENTS.md` 等）。 |
| `$TACO_HOME/channels/<channelId>.json` | channel SDK | 渠道凭证。权限 `0600`。不放进 `taco.json`。 |
| `$TACO_HOME/checkpoints/<workspaceHash>/` | sidecar | turn 级的写前文件快照。`index.json` + 内容寻址的 `blobs/<sha256>`。 |
| `$TACO_HOME/im-workspace-policies/<channelId>.json` | sidecar | 按渠道的 IM workspace 策略（`imPolicy.*`）。 |
| `$TACO_HOME/work/` | sidecar | Work 记录、尝试、结果和投递状态。 |
| `$TACO_HOME/work-queue/` | sidecar | 定时与 IM 入站工作的持久执行意图。 |
| `$TACO_HOME/inbox/` | sidecar | IM 入站回执与冻结消息批次。 |
| `$TACO_HOME/artifacts/` | sidecar | 按会话隔离的产出物快照与附件投递状态。 |
| `$TACO_HOME/vendor/` | sidecar + 用户 | 可选外部 SDK 安装。 |
| `$TACO_HOME/memory/projects/<source-key>/` | sidecar | 按工作区或完整 IM 对话身份存放主题记忆。 |
| `$TACO_HOME/logs/taco-desktop.log` | desktop | 轮转主日志（上限 10 MiB，保留 3 份，`0600`）。 |
| `$TACO_HOME/logs/llm-dump.log` | desktop | 可选的 LLM payload dump（仅当 `TACO_DEBUG_LLM_PAYLOAD=1` 且用户开启）。 |

`$TACO_HOME` 本身（也就是 `taco.json`）**不在**上面这份可写清单里：
它保存 API key 与 shell 权限规则，静默写入等于能绕过后续所有审批。

## 3. 模型配置

### 3.1 配置加载顺序（后者覆盖前者）

> 模型 key（`ANTHROPIC_API_KEY` / `OPENAI_API_KEY` 等）由 pi-ai 直接读
> process.env，不在 taco 的覆盖链里。taco.json 的 `apiKeys` 字段
> (`anthropic` / `openai` / 自定义 id) 会由 `injectApiKeysToEnv` 写回
> process.env，可作为 shell env 之外的兜底。

| 优先级 | 来源 | 覆盖谁 |
| --- | --- | --- |
| 1（最低） | 环境变量 `TACO_DEFAULT_MODEL` / `TACO_SESSIONS_ROOT` | — |
| 2 | **`~/.taco/taco.json`** | 配置文件 |
| 3（最高） | CLI 参数 `--default-model` / `--sessions-root` | config 文件 + 环境变量 |

### 3.2 global config：写 `~/.taco/taco.json`

默认路径 `~/.taco/taco.json`（`TacoGlobalConfigShape` schema）。
工作区级 agents、skills 和计划仍可使用项目内 `.taco/`；该目录不存放全局 `taco.json`。

最小示例（只是声明默认 model，key 走 env var）：

```json
{
  "defaultModel": "claude-sonnet-4-5",
  "systemPrompt": "Be concise."
}
```

完整示例（覆盖主要字段）：

```json
{
  "defaultModel": "claude-sonnet-4-5",
  "defaultProvider": "anthropic",
  "liteModel": "claude-haiku-4-5",
  "liteThinkingLevel": "minimal",
  "systemPrompt": "Be concise. You are a helpful assistant.",
  "apiKeys": {
    "anthropic": "sk-ant-...",
    "openai": "sk-...",
    "groq": "gsk-...",
    "deepseek": "sk-..."
  },
  "sessionsRoot": "/custom/path/to/sessions",
  "thinkingLevel": "medium",
  "memoryEnabled": true,
  "compaction": {
    "enabled": true,
    "threshold": 0.7
  },
  "commandPermissions": {
    "mode": "ask",
    "allow": ["git status", "ls *", "npm test *"],
    "deny": ["git push *", "rm -rf *"],
    "decisionModel": "claude-haiku-4-5"
  },
  "sandbox": {
    "enabled": true,
    "network": "allow",
    "allowToolchainCaches": true
  },
  "customProviders": [
    {
      "id": "custom:abcd1234",
      "name": "Local llama",
      "api": "chatcomplete",
      "baseUrl": "http://127.0.0.1:1234/v1",
      "models": [{ "id": "llama-3" }]
    }
  ],
  "providerExtraModels": {
    "minimax": [{ "id": "MiniMax-M3.1-Flash-Preview" }]
  },
  "providerHiddenModels": {
    "minimax": ["MiniMax-M2.7-highspeed"]
  },
  "userAgent": "my-gateway/1.0",
  "productName": "Acme",
  "artifactRetentionDays": 60,
  "mcpServers": [
    {
      "id": "dbx",
      "transport": "stdio",
      "enabled": true,
      "command": "node",
      "args": ["/opt/dbx/server.js"],
      "alwaysLoaded": ["query"]
    }
  ],
  "channels": [
    {
      "channelId": "example-personal",
      "manifest": { "name": "example", "version": "0.1.0" },
      "config": {}
    }
  ],
  "extensions": ["@taco/extension-foo"],
  "disabledExtensions": ["@taco/extension-bar"],
  "instructions": {
    "enabled": true,
    "files": { "claudeMd": true, "agentsMd": true, "designMd": false },
    "inheritToSubagents": true
  }
}
```

在插件页保存输出脱敏开关后，下一轮任务会使用新设置；正在运行的任务沿用开始时的状态。其他插件的启停仍需重启后台服务。

本地会话的自动审批模式在未配置 `commandPermissions.deny` 时，支持简单 Bash
`ls` 路径通配符，例如 `ls src/*.ts`、`ls src/*/`、`ls ./*`；裸通配符需放在
`--` 后，例如 `ls -- *`，以免文件名被解释成选项。仅支持普通 `*`、`?` 和字符集合，
不包括 `**`、花括号、扩展通配符或重定向。循环、变量展开、命令替换及 `xargs`
仍需审批；手动模式、IM、Plan 模式和只读子 agent 保持原有限制。
为防止通配符隐藏黑名单中的具体路径，配置了任何 deny 规则时，此项自动放行不生效。

Windows 上规则匹配遵循命令解析语义：裸名规则（如 `mycli *`）同样
匹配带可执行扩展名的调用（`mycli.cmd`、`.ps1`、`.exe`、`.bat`），
带扩展名的规则也反向匹配裸名调用。`cmd /c "…"` 包装内的命令行按同样规则
评估；deny 规则对称放宽。

`commandPermissions.mode` 支持 `"ask"`（手动审批）、`"auto"`（自动审批）与
`"full"`（完全访问；仅限本地桌面设置面板，IM 频道策略与 `config.patch` 工具仅支持
`"ask"` / `"auto"`，`decisionModel` 也仅支持在桌面设置中配置）。
在 `"auto"` 模式下，静态分析判定为需询问的命令（用户 `deny` 黑名单、提权拦截、
受保护 Taco 配置与凭据路径如 `taco.json` / `channels/` / `signing/` / `desktop.json`
以及只读执行上下文除外）会先按
`commandPermissions.decisionModel`（从已配置的 `pi-ai` 原生决策分类模型中选择，
如 TypeSafe Jev、OpenAI Decisions、OpenRouter System One、Cloudflare Workers AI、
Baseten、Vercel AI Gateway）→ `liteModel` → 当前会话模型 → 默认模型
的优先级交给模型评估；未配置或不可用时直接降级到 `liteModel` → 当前会话模型 → 默认模型。若原生分类模型返回有效的 `"ask"` 裁决，该结果视为权威结论，
不再继续向下回退；仅当该层未配置、不可用或调用失败/返回畸形结果时才沿链回退，且仅
当模型明确判定放行时才自动执行，否则仍保留确认流程。在 `"full"`
模式下，除命中用户 `deny` 黑名单会询问、提权命令仍硬拒绝外，其余命令全部放行。

#### 命令沙箱（`sandbox`）

OS 级命令沙箱独立于 `commandPermissions.mode` 生效（即使开启 `"full"` 完全访问模式，沙箱仍默认保持开启，必须显式关闭）：

```json
{
  "sandbox": {
    "enabled": true,
    "network": "allow",
    "allowToolchainCaches": true
  }
}
```

- `enabled` 未配置时默认开启（`true`）。修改后对下一条 `shell` 命令即时生效，无需重启 sidecar。
- `network`（`"allow"` | `"deny"`，默认 `"allow"`）：控制沙箱内出站网络访问（macOS Seatbelt 使用 `(deny network*)`，Linux `bwrap` 使用 `--unshare-net`）。IM 策略支持按渠道或会话覆盖。
- `allowToolchainCaches`（默认 `true`）：开启时，本地（非 IM）会话放行常见多语言纯包/构建缓存目录（通用：`~/.cache`、`~/.npm`、`~/.bun/install/cache`、`~/.yarn/berry/cache`、`~/go/pkg`、`~/.cargo/{registry,git}`、`~/.m2/repository`、`~/.gradle/{caches,wrapper,daemon}`、`~/.ivy2/cache`、`~/.sbt/boot`、`~/.nuget/packages`、`~/.bundle/cache`、`~/.composer/cache`、`~/.conda/pkgs`；macOS 额外：`~/Library/Caches`、`~/Library/pnpm`、`~/.matplotlib`；Linux 额外：`~/.local/share/pnpm`），同时保持可执行与配置/钩子目录（`~/.config`、`~/.local/bin`、`~/go/bin`、`~/.cargo/bin`、`~/.cargo/config.toml`、`~/.gradle/init.d`）只读。
- **分层凭据保护**：`$TACO_HOME/{taco.json,desktop.json,channels,signing}` 始终禁止读写；宿主敏感凭据目录（`~/.ssh`、`~/.aws`、`~/.gnupg`、`~/.kube`）在所有会话中均禁止写入（即使授权了 `$HOME`），本地交互会话允许读取（如 SSH git），IM 与无人值守非交互 Bot 回合同时禁止读取。
- **单次无沙箱重试逃生舱**：仅限交互会话；当命令因沙箱限制失败（且非只读、非无人值守、非 `requireSandbox`）时，可向用户发起仅本次有效的无沙箱重试审批，不会写入持久白名单。
- **IM 强制沙箱（Fail-closed）**：IM 渠道或会话策略可配置 `sandbox.requireSandbox: true`，当沙箱被关闭或平台不可用时直接拒绝执行 shell 命令。
- **Codex 子代理**：使用 Codex 原生沙箱（默认 `"read-only"`），不嵌套外层 OS 沙箱包装器。
- **macOS**：基于 `/usr/bin/sandbox-exec`（Seatbelt）将写入限制在工作区、关联/授权目录、临时目录与本地工具链缓存内，并阻止读写 `$TACO_HOME/{taco.json,desktop.json,channels,signing}`。
- **Linux**：基于 `bwrap`（bubblewrap）隔离 PID/IPC/UTS 命名空间并只读挂载根目录，仅对已存在的授权目录和本地工具链缓存开启可写 `--bind`；当祖先目录可写时先对 `$TACO_HOME` 做 `--ro-bind` 锁定以防抢先创建未生成凭据文件，最后遮蔽凭据路径；不可用时上报 `bwrap_not_found` 或 `bwrap_userns_blocked`（失败探针短 TTL 后自动重试）。
- **Windows**：通过内置 `taco-win-sandbox.exe`（`windows-restricted`，`isolationLevel: "basic"`）提供 Job Object 进程树清理、Restricted Token 降权与 Low-IL 只读保护（零 NTFS ACL 改动）。AppContainer 工作区写边界、凭据隔离与断网尚未启用，因此 `requireSandbox: true` 仍保持 fail-closed，`full` 模式仍显示强风险警告；助手缺失或初始化失败时上报 `windows_helper_missing` / `windows_sandbox_failed`。
- 仅限桌面设置修改：`configPatch` 工具与 `config.patch` RPC 会拒绝修改 `sandbox`，防止模型自行关闭沙箱边界。

支持的 key：

| Key               | 类型     | 说明                                             |
| ----------------- | ------ | ---------------------------------------------- |
| `defaultModel`    | string | 内置 catalog 里的 model id，例如 `claude-sonnet-4-5`  |
| `defaultProvider` | string | 例如 `anthropic` / `openai` / `groq`             |
| `sessionsRoot`    | string | `.jsonl` 持久化目录，默认 `~/.taco/sessions`       |
| `systemPrompt`    | string | 默认 system prompt                               |
| `apiKeys`         | object | provider id → key，注入到 `<PROVIDER>_API_KEY` env |
| `providerExtraModels`  | object | 内置 provider id → 追加模型列表，见下方「内置供应商的模型列表」 |
| `providerHiddenModels` | object | 内置 provider id → 从静态列表移除的模型 id         |
| `userAgent`        | string | 发往模型服务的自定义 User-Agent，见下方「自定义请求标识」  |
| `artifactRetentionDays` | 正整数 | 产物快照及受管 IM 原件的保留天数，默认 60，详见下方「产物保留期限」 |
| `productName`     | string | 助手在 system prompt 里自称的名字，见下方「助手身份」  |
| `extra`           | object | 兜底，未来扩展用                                       |

#### 自定义请求标识（`userAgent`）

默认情况下，发往模型服务的请求会带上 taco 的身份标识：

```
user-agent: taco/<sidecar 版本>
x-taco-sidecar-version: <sidecar 版本>
```

设置 `userAgent` 后：

- `user-agent` 换成你填写的值；
- **不再发送** `x-taco-sidecar-version` —— 这个头直接写明了 taco，保留它就
  等于没有伪装。

主对话路径上的 Anthropic OAuth 是例外：pi-ai 对这类请求硬编码
`claude-cli/<版本>` 身份（覆盖它会丢掉 Claude Code 的 OAuth beta 能力），
所以自定义 `userAgent` 不会应用到这些请求上。绕过 harness 的辅助调用
（会话标题、记忆抽取、`/v1/models` 与 provider 测试探针）没有这层 SDK 身份，
始终发送你配置的值。

取值必须是可见 ASCII（0x20–0x7E）、不超过 256 个字符 —— 这个值会直接进
HTTP 头，写入时会拒绝换行等控制字符。留空即恢复默认标识。

设置项在桌面端「设置 → 供应商与模型 → 请求标识」。改完对新聊天立即生效；
已经打开的聊天在下次重新连接后生效。

这个字段需要协议 2.21；2.20 的后台服务会在 `settings.write` 时丢掉它。

#### 助手身份（`productName`）

`productName` 是助手在 system prompt 身份行里自称的名字：

```
You are the Acme assistant, an AI coding assistant.
```

要修改名字，请编辑 `$TACO_HOME/taco.json`，然后重启 sidecar。桌面端没有这个
设置项。程序化客户端可通过 `settings.write` 保存；`config.patch` 不能修改它。
默认名是 `Taco`。sidecar 启动时读取名字，所有使用
标准引擎的会话和子代理共用该值，直到下次重启。

名称可以包含字母、组合标记、数字、普通空格、标点和符号。去除首尾空白并做
Unicode NFC 规范化后，最多允许 80 个 Unicode 码点。控制字符、格式字符、换行
以及 `<`、`>`、`{`、`}` 会被拒绝。patch 中传空字符串或 `null` 表示清除覆盖；
省略字段则保留已存的值。

如果 `taco.json` 的 JSON 语法正确，但 `productName` 的值不合法，sidecar
会记录警告并回落到默认名。在其他字段前添加 `productName` 时，别漏掉值后的
逗号。如果启动时报 JSON 解析错误，请检查提示行及其上一行，修正语法后再重启 sidecar。

这是助手自称的名字，不是产品对外的请求标识（那是上面的 `userAgent`），
也不会重命名应用本身：磁盘路径（`.taco`、`taco.json`）、`TACO_HOME`
以及内置 skill 名称都保持原样。

### 3.3 safe view（`settings.get` / `settings.write` 返回的那份）

`TacoGlobalConfigView` 在跨过 IPC 边界之前会剥掉所有带秘密的字段：

- `apiKeys` → `MaskedKey`（provider
  前缀 + 末 4 位）
- `mcpServers[i]` → 丢弃 `env`、`headers`、`command`、`args`、`url`、`cwd`
- `channels[i]` → 丢弃 `config`

单个 provider 的 key 可以通过 `providers.revealKey`（协议 2.2+）读回明文。
这是与磁盘上的信任边界保持一致，而不是放宽它：key 本来就以明文存在本机的
`taco.json` 里，能连上 sidecar socket 的进程也能读到这个文件。该方法每次只
返回一个 key 且不落日志；`settings.*` 的整体视图仍然脱敏。`mcpServers` /
`channels` 里的秘密没有明文出口，需要请用户重新输入。

### 测试供应商连接

`providers.testConnection`（协议 2.2+）通过与会话完全相同的 pi 流式路径发送
一条极短的对话请求，所以「通过」意味着 key、端点、协议、模型 id 四者一起可用
——这是 `providers.listModels` 做不到的：不少中转站能应答 `/models` 却拒绝对话，
或反过来。

两种参数形态：`{ providerId, modelId, apiKey? }` 用于已保存的供应商（key 默认取自
sidecar 内部存储，`apiKey` 可覆盖，因此在详情面板里输入但还没保存的 key 也能先测）；
`{ baseUrl, api, apiKey, modelId }` 用于新建自定义供应商。探测失败属于正常返回值而非
RPC 错误——`reason` 取值为 `auth` / `not-found` / `rate-limited` / `timeout` /
`network` / `error`，`message` 里带上游原文。

探测本身刻意压得很轻（一条极短请求、输出上限 16 token、不重试、20 秒预算），
但它是一次真实请求，会消耗 token。每次探测使用独立的 provider 集合，不会读写
workspace 的 catalog。

### 内置供应商的模型列表

内置 provider 自带 pi 的静态模型列表。下面两个字段在不分叉 provider 的前提下
编辑这份列表；两者都以内置 provider id 为 key（`custom:` 前缀的 id 会被拒绝
——自定义 provider 的列表在 `customProviders[].models` 里），写入时整对象替换：

| Key | 类型 | 说明 |
|---|---|---|
| `providerExtraModels` | `Record<id, { id, name?, contextWindow?, maxTokens?, input? }[]>` | 追加在静态列表之后，沿用该 provider 自身的协议与端点 |
| `providerHiddenModels` | `Record<id, string[]>` | 从 catalog 中移除的静态模型 id。设置界面仍以 `origin: "hidden"` 列出，方便恢复 |

两者相互独立：隐藏某个静态 id 不会连带删除同名的用户追加项。空数组会被拒绝
——请直接删掉该 key。这两个字段需要协议 2.2；旧版 daemon 写入时会丢弃它们。

`input` 若出现，取值为 `"text"` 和/或 `"image"`（省略表示仅文本）。
`customProviders[].models` 上有同一个可选字段。它需要协议 2.6；2.5 的 daemon
在 `settings.write` 时会丢掉该字段却仍然返回成功，保存的图片开关因此不会生效。

`anthropicCompatibility` 是自定义 Anthropic 网关的能力声明，可写在
`customProviders[]` 上作为默认值，也可写在单个 model 上覆盖。三个字段都是可选
布尔值；不写则保持当前请求形态。模型字段按字段覆盖 provider，`false` 可以关掉
provider 上的 `true`。

| 字段 | `true` 的含义 |
|---|---|
| `forceAdaptiveThinking` | 发送 `thinking.type: "adaptive"`，不再发送 `budget_tokens` |
| `allowEmptySignature` | 回放无签名 thinking 时保留 thinking block，签名留空。仅当网关接受 `signature: ""` 时开启 |
| `supportsThinkingOff` | `false` 时不为 `off` 发送 `thinking.type: "disabled"`。这避免部分网关 400，但不保证模型停止思考 |


### 3.4 全局设置与配置来源

`taco.json` 仍为全局文件，没有工作区级 `taco.json`；工作区仍可在 `.taco` 目录下
保存 agents、skills 和指令文件。Agents 与 Skills 面板区分以下来源：

| 视图 | 来源 |
|---|---|
| 生效 | 选定目标的合并运行时目录，包含兼容的 Claude/Pi 来源。 |
| 全局 | Taco 管理的 `$TACO_HOME/agents` 或 `$TACO_HOME/skills`。 |
| 工作区 | 执行目录下的 `.taco/agents` 或 `.taco/skills`。 |
| 内置 | 安装包中的原始定义，包含已启用扩展提供的 skills。 |

选择配置目标不会切换当前聊天；显式来源视图可查看被其他层遮蔽的定义。Agent 编辑器
支持创建、编辑、移动、重命名和删除 Taco 管理的全局／工作区定义；内置与外部兼容
来源保持只读。工作区代理覆盖同名全局代理。兼容目录中的 skill 可出现在生效视图，
但不会因此进入 Taco 管理的来源视图。

关联目录按策略授予执行和文件访问范围，默认不合并其中的 agents、skills 或 MCP 配置。
每个关联目录可以单独勾选「授权子代理」和「授权技能」：勾选后，该目录的
`.taco/agents` / `.taco/skills` 成为当前工作区的一层配置，可读、可调用、可就地编辑。
优先级为工作区自身 > 关联目录 > 全局 > 兼容目录 > 内置。IM 对话没有可编辑的工作区
Agent 层。RPC 作用域及记忆继承规则见[配置来源协议](sidecar-protocol.md)。

### 3.5 定时任务

定时任务位于配置弹框第一组，与工作区、渠道会话或 Bot 的实际执行目标关联。任务通过 `args.workspace` 精确匹配目标，不从关联目录、主仓库或其他会话继承，也不会自动扩散到新目标。

「当前目标」显示目标专属任务与全局内置任务；「目标专属」只显示当前目录、IM 会话或 Bot 的任务；「系统内置」显示全应用单例 `memory-dream`。内置任务不可删除，停用前会提示它对所有目标的影响。

「全机总览」保留跨目标管理入口，可按工作区、渠道、Bot、系统内置及运行状态筛选，支持停用、删除和定位。已移除目录或失效会话的孤儿任务仍可就地停用或删除，但不会定位到其他工作区。

任务详情内联展示最近运行记录、下次运行时间、Work 结果和会话入口（含 `agent.invoke` 固定会话快捷跳转与执行选项摘要）；列表以自然语言展示周期（秒／分／时／天精确单位，原始 Cron 悬停或详情可见），存在下次触发时间时显示「周期 · 下次 …」，否则回退显示上次运行。编辑 `agent.invoke` 任务使用结构化表单（名称、执行指令、常用周期／固定间隔／自定义 Cron、会话策略，以及折叠的「高级选项」：启用、启动时补跑、不限／单次 1／自定义 `max_runs` 与失败熔断阈值），不再要求手写命令或参数 JSON；已有额外 `args` 字段在保存时保留。常用周期与自定义 Cron 互切时会同步保留修改，固定间隔上限受 Node 32 位定时器限制（约 24.85 天）。内置 `memory-dream` 详情直接以结构化表格展示整理参数（DreamOptions）并提供跳转当前目标记忆整理的入口，编辑表单可调整触发计划、DreamOptions 与启用状态（`run_on_startup` 只读），保存后作用于全应用所有目标（编辑弹窗内关闭同样弹出全局停用确认）。被自动停用的任务会区分「熔断」（重新启用并清零失败计数）与「次数上限完成」（调高上限后继续）。旧版非 `agent.invoke` 命令任务保留只读参数查看与删除（启停或修改会被服务端拒绝）。

侧边栏底部配置 Dock 的定时任务通栏显示当前目标已启用的非内置任务数与熔断异常提示；顶栏「后台任务」浮层底部也可一键打开「全机总览」。定时任务停用确认在配置弹框和记忆整理页一致生效（手动即时整理不需要确认）。任务文件存放在 `$TACO_HOME/jobs/<id>.json`（下次触发时间由运行中的定时器实时派生，不写入任务文件）。

### 3.6 验证 config 链路

跑一次 sidecar 看 stderr 中暴露的路径：

```bash
cd packages/sidecar
echo '{"id":"1","method":"workspace.ensure","params":{"cwd":"/tmp/x"}}' | npx tsx src/index.ts
```

预期 stderr：

```
[sidecar] listening on stdio. sessionsRoot=~/.taco/sessions, agentConfig=~/.taco/taco.json
```

如果看到 `sessionsRoot=...~/.taco/sessions`、`agentConfig=.../taco.json`，说明
走的是默认路径。

## 4. CLI flags

```
taco-sidecar [--default-model <model>] [--sessions-root <path>]
             [--system-prompt <text>] [--thinking-level <level>]
             [--anthropic-api-key <key>] [--openai-api-key <key>]
```

| Flag | 对应的环境变量 | 默认值 |
|------|----------------|---------|
| `--default-model` | `TACO_DEFAULT_MODEL` | 无 |
| `--sessions-root` | `TACO_SESSIONS_ROOT` | `~/.taco/sessions` |
| `--system-prompt` | — | 无 |
| `--thinking-level` | — | `off` |
| `--anthropic-api-key` | `ANTHROPIC_API_KEY` | `process.env` |
| `--openai-api-key` | `OPENAI_API_KEY` | `process.env` |

## 5. 长期记忆

项目记忆以 Markdown 主题文件保存在 `$TACO_HOME/memory/projects/<workspace-key>/`；
用户级 `MEMORY.md` 提供共享上下文。项目主题的摘要会进入模型上下文，需要时再读取完整正文。

可以在记忆面板查看和编辑主题、检查已记录的来源会话，以及预览整理结果。
旧主题可能没有来源信息；删除来源会话会使该会话无法再打开，但不会删除记忆本身。
记忆整理支持归档和恢复，清空归档会永久删除对应的归档副本。

自动提取采取保守策略：对话没有包含有依据、值得长期保留的信息时，记忆可以不发生变化。
记忆更新与聊天历史独立，因此未提取新记忆不代表聊天记录丢失。

### IM 记忆来源

每个完整 `im://<channelId>/<peerId>/<chatId>` 身份都有独立主题分区，改变执行目录
不会把它与其他对话的记忆合并。IM 自动以只读方式继承关联工作区主题；渠道／对话
策略的 `memory.inheritManagedGlobal` 开关还可继承当前 sidecar 进程已注册的本地
工作区主题，排除已关联来源和其他 IM 分区。人工维护的 `MEMORY.md` 仍共享。

记忆面板会标记只读主题。模型上下文摘要包含 `memoryLayer`、不透明 `sourceId`
和 `id`，可通过 `memory` 工具的 `read` 动作或 `memory.read` RPC 获取完整正文。
来源引用不是文件路径，也不是授权；每次读取都会重新检查关联与继承开关。写入和
整理始终面向当前分区。旧共享 IM scratch 身份下的主题不会自动复制，请审阅后再
选择需要的笔记迁入对话分区。

## 6. 外部子代理配置

| 运行时 | 前置条件 | 运行配置 |
|---|---|---|
| Claude Code | 单独安装本地 `claude` CLI 和可选 Agent SDK，并配置可用凭据。 | 沿用用户 Claude 设置；Taco 暂无对应的应用内安装卡片。 |
| Codex | 在 Agents 页面安装固定版本 SDK；应用内安装需要 npm，找不到时按页面说明手动安装。 | 沿用 `$CODEX_HOME`（默认 `~/.codex`）下的配置；模型覆盖留空即继承。 |
| ACP | 任意通过 stdio 提供 Agent Client Protocol 服务的可执行程序（如命令 `your-agent` 配合参数 `["--acp"]`）。 | 定义自带的 `acp:` 块：command、args、env、cwd、model 与权限配置。 |

Codex 状态区分安装与认证，自带凭据的第三方 provider 不需要 OpenAI 登录。沙箱、
审批策略和 cwd 属于代理定义；Taco 根据工作区和关联目录检查 cwd。编辑器会保留
Codex 定义中的通信 `tools`：`[]` 关闭 bridge 工具，省略则允许 `chatToAgent`
和 `listAgentSessions`。

ACP 代理定义里写的是任意命令，因此只能放在全局层（`$TACO_HOME/agents`）——工作区
与关联目录不允许携带。代理的工具、模型与凭据由其自行管理，Taco 不为其声明工具白名单。
`acp.permissions`（`read-only` / `workspace-write` / `danger-full-access`）是协作边界：
它按工具类别应答代理的 `session/request_permission` 回调，代理委托给 Taco 的文件读写
则被围栏在工作区与已授权的关联目录内；从不发起请求的代理不受约束。`acp.model` 仅当
代理在会话配置中暴露模型选项时生效，否则保留其默认模型。`acp.mcpServers`
（http/sse/stdio）在会话创建时转发给代理。

三种运行时均保留原生会话身份用于续聊，和 Taco 显示历史分别管理。SDK 原生会话不
保证出现在原应用的聊天列表中，可见性可能受来源与工作目录影响。ACP 续聊会重新拉起命令并调用 `session/load`（代理声明支持时用 `session/resume`）；
两者都不支持的代理会将该会话标记为不可续聊（`canResume: false`），需要显式新开子代理。安装命令与保留
规则见 [Sidecar 运行时指南](../packages/sidecar/README.md#optional-dependencies)。

<a id="channel-artifacts"></a>

## 渠道产出物（实验）

在桌面端「设置 → 渠道」中，可为每个支持附件的渠道开启「发送产出物附件」，设置立即保存并生效，无需重启。`TACO_ARTIFACT_CHANNELS=<channel-id>` 仍可作为启动时的默认开关（多个 ID 用逗号分隔），界面中的显式选择优先于环境变量。目标会话的 IM 策略还需启用 `tools.fsTools: "allow"` 和 `executionDir.mode: "per-chat"`。

只有来自已核验渠道消息、且位于该请求专用输出目录的产出物才会发回原会话。目录发为 ZIP；从桌面发布、预览或另存不会触发外发。工具成功只表示已保存快照，不代表已发送。企业微信和个人微信附件均使用 Taco 侧的 48 MB 大小限制。开启个人微信附件时，将其渠道实例 ID（默认为 `wechat`）加入 `TACO_ARTIFACT_CHANNELS`；接收人需要先给机器人发过消息，以便 SDK 获取会话上下文。上线前请使用目标账号验证附件收发。

停止或插话会阻止新的附件投递登记，但不会撤回已排队的附件。切换附件开关不会中断进行中的轮次；下轮刷新工具，真正发送前仍会核对开关和该聊天的有效策略。

### 产物保留期限

在全局 `taco.json` 中设置 `artifactRetentionDays`（正整数，默认 **60 天**）。通过 `settings.write` 修改无需重启，传 `null` 恢复默认值。Sidecar 启动时清理一次，之后每 24 小时清理一次。提高天数无法恢复旧版按 7 天期限已删除的快照；原有存储配额仍生效。

- **历史快照**从发布时起算，预览、下载不会续期；等待投递或正在发送的快照，在投递结束前不清理。
- **IM 本地原件**按已发布的产物分别计时。同一轮可共用一个外层目录，单文件看最后修改时间，目录型产物看整棵目录树中最新的修改时间。外层目录本身的年龄不参与判断，仅在空时移除。清理跳过进行中的轮次、未发布草稿、未登记的旧产物、链接或被替换的路径，不动项目文件和另存副本。编辑本地原件不延长历史快照的期限。
