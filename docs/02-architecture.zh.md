# 架构与实现

> 本文深入解释 Taco sidecar 的协议层、运行时、客户端设计，以及为什么这样拆。

## 0. 项目要点

Taco 在 Pi 的 harness 之上补了什么，从代码里能看到的：

- **子代理会话。** `agent` 创建子 session，按类型配工具白名单、深度受限的递归；`chatToAgent` 发消息或续聊；`listAgentSessions` 发现可通信实例及其状态、可续聊性与投递能力。父会话看得见自己的子会话，子会话只看得见同父兄弟（不含自己）。
- **`skill` 工具 —— inline 或 subagent 两种形态。** 按名字加载；inline 形态入队一条由 `skillReinjector` 保护的 `<skill_body name="NAME">` 消息，subagent 形态则经 `spawnSkillSubagent` 开一个新 session。
- **带硬闸门的 Plan 模式。** `planEnter` 打开 `.taco/plans/<slug>.md`；期间可读取和写计划；工作区或关联目录内的其他文件写入需单独审批，shell 写入仍被阻止。`planExit` 把计划交回审批。
- **Prompt tag 体系。** 每个 `<tag>` 块带 `compression` 策略（`pin` / `pinOnce` / `summarize` / `drop`）与 `tuiVisibility`（`visible` / `hidden` / `ephemeral` / `quote`）；感知 pin 的 compact hook 直接读这张注册表。
- **扩展系统。** 新能力以扩展的形式接入，而不是写死进运行时；workspace 激活时把进程级与 workspace 级贡献合并为一个冻结的 `WorkspaceExtensionSet`，扩展可自带 tag。
- **JSONL 存储。** session / history / event log 全部走 pi-harness 的 `JsonlSessionRepo` + `StorageBackedSession` —— 只追加、可回放、无 schema 迁移。
- **Pi 作为依赖。** `@taco-ai/pi-harness` `0.5.0` 与 `pi-ai` `1.12.0`；直接消费上游 API。`pi-harness` 承载了 Pi 1.0 从 `pi-agent-core` 移除的 `AgentHarness` API，接口面冻结在 `0.99.2`，运行在当前 `pi-ai` 版本线上。
- **独立部署。** `@taco-ai/sidecar` 是带自己 bin 的独立 npm 包，支持两种运行模式 —— 直接的 `NDJSON over stdio`（任何语言都能这么驱动它）与 `taco start` 及 Tauri 桌面端所用的常驻 daemon 模式。见 §2.8。
- **单 daemon 多 workspace。** 一个 daemon 服务 UI 打开的每一个 workspace，按 `cwd` 路由；同一条 NDJSON socket 还能并发承载多个客户端的流量。

## 0.1 接下来在做什么

harness 这层仍在建设：

- **Plan / Tasks / Memory 继续打磨。** 提醒节奏、hook 顺序、抽取 prompt 的质量都还在演进。
- **编码能力以扩展的形式落地。** 打补丁 / 重构 / 跑测试都走扩展系统。
- **加固安全边界。** `PermissionBroker` 已经能隔离只读 subagent、支持按 workspace 的 IM 策略；沙箱与更细粒度的 IM 策略是下一步。

## 1. 协议层

### 1.1 物理层：NDJSON over stdio 或 daemon socket

协议 3.0 的每一帧都使用 JSON-RPC 2.0 envelope（每行一个 JSON）：

```
请求:  {"jsonrpc":"2.0","id":"r1","method":"workspace.ensure","params":{"cwd":"/tmp/x"}}
响应:  {"jsonrpc":"2.0","id":"r1","result":{"cwd":"/tmp/x"}}
错误:  {"jsonrpc":"2.0","id":"r1","error":{"code":-32602,"message":"Invalid params","data":{"code":"invalid_params"}}}
推送:  {"jsonrpc":"2.0","method":"session.event","workspace":"/tmp/x","session":"<id>","seq":1,"sessionKind":"main","params":{"event":<AgentHarnessEvent>}}
```

请求携带字符串或数字 `id`；响应按同一个 `id` 配对，二选一返回 `result` 或
`error`（**没有** `ok` 布尔字段），其中 `error.code` 是 JSON-RPC 数字错误码，
稳定的 Taco 字符串错误码放在 `error.data.code`。推送是 JSON-RPC
notification，**不得**携带 `id`（带 `method` 又带 `id` 的帧会被
`FrameDispatcher` 判为 unknown frame 并丢弃告警）。

Taco 在同一 NDJSON `line` 抽象上支持两种传输模式：

- **stdio 模式** —— 父子进程管道（`process.stdin` / `process.stdout`）。
  每个客户端独占一个 sidecar 进程，生命周期跟父进程绑定。`@taco-ai/shared`
  的 typed client 与各集成示例走的就是这条路径（见 §3.2）。
- **daemon 模式** —— sidecar 作为常驻进程运行，通过 Unix domain socket
  (`<runtime>/sidecar.sock`，Windows: `\\.\pipe\taco-sidecar-<slug>`) 承载 NDJSON 流量，
  并用独立的 control socket (`<runtime>/sidecar-ctl.sock`,
  Windows: `\\.\pipe\taco-sidecar-ctl-<slug>`) 处理 `start` / `status` / `stop`。
  Tauri 桌面端和 `taco start` 走这条路径；详见 §3.3 与 §2.8。

两种模式对调用方是透明的 —— typed client 不需要知道自己在哪条 transport 上。模式由启动方式决定（CLI 通过环境变量、桌面端通过 Tauri 配置）。

为什么选 NDJSON：

- **零依赖** —— stdio 模式只需 Node 自带 `readline` + `process.stdout`/`process.stdin`；daemon 模式只需一个 Unix socket reader。
- **父子进程管道天然**——subprocess.stdin/.stdout 直接拿来用，不需要别的协议层
- **人类可读** —— 调试时直接 `cat` 流能看到发生了什么（stdio 模式）
- **可换 transport**——HTTP / WebSocket 是另外的 transport，NDJSON 的 `line` 抽象可以不变

### 1.2 帧类型

#### Pull 请求 / 响应（JSON-RPC 2.0）

```typescript
type RpcId = string | number; // Taco 客户端生成字符串 id；兼容数字 id

interface RpcRequest<TParams = unknown> {
    jsonrpc: "2.0";
    id: RpcId;
    commandId?: string; // 调用方生成的稳定重试标识，用于去重变更命令
    method: string;     // 形如 "workspace.ensure" / "session.prompt"
    params: TParams;
}

interface RpcError {
    code: number; // JSON-RPC 数字错误码（-32700..-32603，Taco -32001..-32099）
    message: string;
    data?: { code: string; [key: string]: unknown }; // Taco 字符串错误码 + 附加信息
}

type RpcResponse<TResult = unknown> =
    | { jsonrpc: "2.0"; id: RpcId; result: TResult }
    | { jsonrpc: "2.0"; id: RpcId | null; error: RpcError }; // 仅请求无法解析时 id 为 null
```

#### Push 帧（服务端 JSON-RPC notification）

```typescript
interface ServerPush<TParams = unknown> {
    jsonrpc: "2.0";
    // 无 id：notification 不会有响应
    method: string;               // "session.event" / "session.attached" …
    workspace: WorkspaceId;       // 一级路由（进程级 push 为 "*"）
    session?: SessionId;          // 二级路由(可选)
    seq?: number;                 // 按 (workspace, session) 单调递增的回放游标
    sessionKind?: "main" | "subagent";
    params: TParams;
}
```

push 帧**自己带 method**——客户端靠 `method` 识别事件类型、靠 `params`（如
`params.toolCallId`）关联载荷，**绝不**用 `id` 配对。push 帧没有 `id`；pull
响应按 `id` 配对，`seq` 用于会话 push 流的排序与回放。

### 1.3 契约与校验

RPC 与 push 清单位于 `docs/sidecar-protocol.md`，由 `pnpm sidecar:docs`
生成。请求形状只在 `packages/protocol/src/schemas/<domain>.ts` 定义一次，
params 类型从 schema 推导。`rpcContract/<domain>.ts` 的一行声明绑定方法名、
客户端路由 scope、schema 与结果类型，派生 `RPC`、`rpcContract` 和
`rpcSchemas`。Push 名称与 payload DTO 定义在 `push.ts`。

`registerMethod` 将 handler 类型绑定到契约行。服务端先校验 params，再解析
workspace、调用 handler；schema 失败返回 `invalid_params` 与
`data.issues` 字段路径，不转换输入、不删除字段。权限、状态、冲突和跨字段
规则由 handler 检查。`initialize` 刻意交给握手 handler 校验，配置 patch
内部保持开放。结果与 push payload 目前只有类型，没有运行时 schema。

shared facade 与进程内 self-RPC 使用同一契约。编译期守卫检查方法覆盖、
params 类型和路由 scope；JSON 往返测试检查 facade 实际发出的 payload。

### 1.3.1 协议边界

- 主数据通道使用上述契约，通过 stdio 或 daemon socket 传输。
- daemon control socket 使用独立请求/响应格式处理 `control.ping` 与
  `control.shutdown`，由 `controlChannel.ts` 和 `shared/controlNode.ts`
  实现，不属于主数据通道契约。
- 桌面 React ↔ Rust commands/events 属于 Tauri IPC。`workspace_send` 的 Rust
  签名是 `(state, line: String)`，前端调用 `invoke("workspace_send", { line:
  JSON.stringify(frame) })`，Rust 原样转发 line、不解析 RPC。workspace 路由
  key 随这条 JSON-RPC 帧的 `params`（`workspace`，`workspace.ensure` 则为
  `cwd`）一起传递，不存在额外的 `{ cwd, line }` 命令包装。
  `desktop_config_*`、文件授权与升级命令是桌面接口，不加入主 RPC 表。

桌面收到 `settings.get` 的 `{ global }` 后，才组合 `{ global, client, loaded }`。
客户端偏好与 `desktop.json` 由桌面层拥有。主 RPC 的额外字段由各自 schema
决定；无参 envelope 和 `settings.write` envelope 会拒绝未知键。

### 1.4 路由 key

- **`workspace`（一级 key）** = 本地工作区的规范化绝对 cwd、IM 工作区的 `im://<channelId>/<peerId>/<chatId>`（见 `protocol/src/channels.ts`），或一等 Bot 工作区的 `bot://<botId>`（`protocol/src/bots.ts` 的 `BOT_CWD_PREFIX`）。Bot 群另用虚拟 key `botgroup://<groupId>`（`sidecar/src/bots/botGroupPaths.ts` 的 `BOT_GROUP_CWD_PREFIX`）做 inbox 路由、附件暂存与群 push。无 workspace 维度的进程级 RPC / push 使用哨兵值 `"*"`（`protocol/src/frames.ts` 的 `WORKSPACE_ANY`）。
- **`session`（二级 key）** = 由 server 端生成的 `uuidv7`（也可以 client 指定复用）

**为什么用 cwd 而不是 workspace name？**

cwd 是文件系统层面的"项目目录"标识，pi 的现有 model（`pi-coding-agent` 私有）
也用 cwd 隔离 sessions；避免引入额外命名空间导致跟其它工具冲突。

一等 Bot（`bot://<botId>`）是常驻 agent，拥有独立 home workspace
（`$TACO_HOME/bots/<botId>/workspace`）、人设文件 `AGENTS.md`，以及控制无人值守
执行的 `toolsPolicy.unattendedPolicy`。`botStore.ts` 在创建 Bot 未指定该策略时
默认取 `"read-only"`；内置模板 General Assistant 与 Software Engineer 将其覆盖为
`"allow-scoped"`。Bot 群通过 `botGroups.*` RPC 与 `botGroups.updated` /
`botGroups.message` / `botGroups.memberStatus` push 协调成员 Bot。workspace 和 IM
会话可通过 `botListPeers` / `botSendMessage` / `botSendToGroup` 向 Bot 或 Bot 群
派发任务；来自外部 IM 群聊的调用方被视为不可信（`untrusted: true`），派发任务会被
限制为只读，且不开放群历史、Work 状态查询/取消及 Bot 工作区/能力详情。

## 2. 运行时

### 2.1 三层结构

```
┌────────────────────────────────────────────────────────────────┐
│ SidecarServer  (单例,持 Map<cwd, WorkspaceRuntime>)             │
│  ├─ 处理 RPC dispatch (RPC[key] → handler)                     │
│  ├─ 维护 workspaceMap                                            │
│  └─ 转发 session.event (push 帧 → stdout)                        │
└─────────────┬──────────────────────────────────────────────────┘
              │ 1:N
┌─────────────▼──────────────────────────────────────────────────┐
│ WorkspaceRuntime  (按 cwd 实例化,持 NodeExecutionEnv + Repo)    │
│  ├─ 持有 JsonlSessionRepo (跨 session 浏览 .jsonl)              │
│  ├─ 持有 Models (createModels())                                 │
│  ├─ 缓存 metadataList (workspace 维度的 list)                   │
│  └─ 维护 attached: Map<sessionId, AttachedSession>             │
└─────────────┬──────────────────────────────────────────────────┘
              │ 1:N
┌─────────────▼──────────────────────────────────────────────────┐
│ AttachedSession  (一个 Session + 一个 AgentHarness)              │
│  ├─ 持有 Session (JsonlSessionRepo.open 的结果)                 │
│  ├─ 持有 AgentHarness (harness.subscribe 转发 event)            │
│  └─ 提供 prompt / steer / abort / setModel 转发到 harness       │
└────────────────────────────────────────────────────────────────┘
```

`SidecarServer` 的 runtime 表同样容纳本地 cwd、`im://` 与 `bot://` key：
`bot://` 工作区会和本地 / IM 工作区一样获得一个 `WorkspaceRuntime`（附带 Bot
profile、人设与 `unattendedPolicy`）。`botgroup://` 是群 inbox / 附件路由用的
虚拟 key，不对应独立的 `WorkspaceRuntime`；Bot 群任务跑在成员 Bot 的会话上。

### 2.2 WorkspaceRuntime

**职责**

- 持有 `NodeExecutionEnv`（cwd-bound file system + shell）
- 持有一个 `JsonlSessionRepo`，按 cwd 列出历史 `.jsonl`
- 管理该 cwd 下所有 attached sessions
- 提供 listAvailableModels(provider?) 给客户端拉可用 model 列表

`AgentSpawner` 是子代理 API 的公开门面和依赖装配点。三个 coordinator 分别拥有
状态机：`SubagentSpawnCoordinator` 负责子会话 facts、工具过滤和 engine 选择；
`BackgroundSubagentCoordinator` 负责超时、Work 结算、结果文件、pending 通知、
补投和清理；`AgentConversationRunner` 负责 `chatToAgent` 的续跑准入与完成回执。
`engines/` 适配器负责标准 harness 挂载和原生 Claude Code/Codex 执行，包括原生会话
映射与桥接清理；新建和续跑共用引擎入口。`SubagentRunLifecycle` 统一管理取消作用域：
后台嵌套执行共享同一 controller，直到结算完成才释放；父会话停止操作会等待最后一个
作用域释放。

coordinator 通过窄 execution/event 接口协作，runtime 别名统一在 `engines/types.ts`
解析。`SubagentNoticeDelivery` 从已提交的 Work 快照领取父会话通知；
`SubagentPendingStore` 串行管理兼容及重试记录，并按 run 身份删除。父会话重新挂载时，
即使 pending 尚未写入，也可从 Work 恢复未领取的结果。后台结果提交前，Work 会先将
attempt、outcome、正文和结果路径持久化到 `settlement.json`；启动和维护优先重放它，
再恢复 operation 或判定孤儿中断。写盘仍失败时保留重试记录，提交完成或 attempt 被
替换后清理。直接续跑则把已通知状态与终态结果一起提交。

**关键 API**

```typescript
class WorkspaceRuntime {
    async listSessions(): Promise<JsonlSessionMetadata[]>   // 拉 .jsonl list
    async getHistory(sessionId): { leafEntryId, entries }   // 拉 chat tree

    async attach(sessionId): Promise<AttachedSession>       // 懒创建 harness
    async detach(sessionId): void
    getAttached(sessionId): AttachedSession

    listAvailableModels(provider?: string): ModelInfo[]
    async setSessionModel(sessionId, provider, modelId): Promise<void>
}
```

**Cache 策略**

`_metadataCache` 存 workspace 下的 metadata list。**只在显式 mutate（create/import）后 invalidate**：

```typescript
this.invalidateListCache();   // 写操作后调
```

读操作（`session.list`）相对昂贵（要走 `listDir` + 每个 `.jsonl` 读 header），所以缓存是值得的。

### 2.3 AgentHarness 事件流（push 通道）

AgentHarness 自带事件总线（`AgentHarnessEvent` 包含 `message_start`/`message_update`/`message_end`/`turn_end`/`agent_end` 等）。

AttachedSession 通过 `harness.subscribe(listener)` 拿到事件流，再 emit 成 EventEmitter 上的 `"event"`：

```typescript
// runtime/workspace.ts
const unsubscribe = harness.subscribe((event: AgentHarnessEvent) => {
    attached.emit("event", event);
});
```

WorkspaceRuntime 再转发成 `"session.event"` 事件：

```typescript
attached.on("event", (e) => this.emit("session.event", { sessionId, event: e }));
```

最终 SidecarServer 把这些事件序列化成 JSON-RPC notification 帧发出（`makePushFrame` 统一加上 `jsonrpc: "2.0"` 等顶层字段）：

```typescript
ws.on("session.event", (e) => {
    // tool_start/update/end 先被拆成 session.tool_call_* 命名 push
    this.emit(PushMethods.Event, workspaceKey, e.sessionId, { event: e.event });
});
// wire 帧形状：{ jsonrpc: "2.0", method, workspace, session, seq, sessionKind, params }
```

**关键设计**：

- push 帧是 JSON-RPC notification，**没有**帧级 `id`（带 `id` 的 push 会被 `FrameDispatcher` 判为 unknown frame）；客户端靠顶层 `method` 路由，**绝不能**用 `id` 配对 pull 请求
- 工具事件拆分为 `session.tool_call_start` / `_update` / `_end` 命名 push；客户端通过 `params.toolCallId`（对应 `AssistantMessage.content[].id`）关联同一次工具调用的开始、进度与结束
- 会话相关的 push 都在顶层 `session` 字段带 `SessionId`，客户端可按 session 维度聚合；`seq` 用于会话事件流回放游标
- WorkspaceRuntime 也用 EventEmitter，所以 `server.on("session.attached" / "session.detached" / "session.error")` 直接订阅即可

### 2.4 AttachedSession — 并发模型

每个 AttachedSession 独占一个 AgentHarness 实例及其主会话 lane（`lane: AgentLane`，通过 `harness.lane(...)` 打开）。`pi-harness` 0.5.0 已没有 `harness.phase` 字段；`AttachedSession.prompt()` 把任务提交到 `this.lane`（`this.lane.prompt(...)` 或基于 operation 的 lane 执行器）。lane 已有活跃 operation 时再调用会失败并抛出 pi 的 `LaneBusy`（`harnessErrors.ts` 识别该错误），sidecar 的 `sessionTurn` handler 会将其映射为 wire 上的 `session_busy` RPC 错误。

因此并发粒度是 **session**，不是 workspace：

- **同一 workspace 内的多个 session 完全并行**——各自持有独立的 AgentHarness 与 lane，执行互不干扰
- **多 workspace 同样完全并行**
- 唯一被串行化的是**对同一个 session 的并发 turn**：sidecar 在 RPC 层按 `(workspace, sessionId)` 拒绝，返回 `session_busy`（见 2.8）。这是为了避免用户消息在同一对话分支上交错
- Subagent 跑在**自己的子 session** 中，同样是独立 harness，与父 session 并行

```typescript
class AttachedSession {
    async prompt(text: string, images?: any[]): Promise<AgentMessage> {
        return await this.harness.prompt(text, images ? { images } : undefined);
    }
    async steer(text: string): Promise<void>       { return this.harness.steer(text); }
    async abort(): Promise<AbortResult>            { return this.harness.abort(); }
    async setModel(model: Model<any>): Promise<void> { return this.harness.setModel(model); }
    async dispose(): Promise<void> { /* unsubscribe + harness.abort() */ }
}
```

### 2.5 Channel layer (IM)

```
┌─────────────────────────────────────────────────────┐
│ ChannelRegistry  (已加载的 channel 实例)              │
│  ├─ 每个 channelId 一个 Channel / ChannelHandle      │
│  ├─ ChannelBindBroker（状态 / 待验证的验证码）        │
│  └─ 每 channel 的 OutboundSink + 串行 push 链         │
└─────────────────┬───────────────────────────────────┘
                  │ 1:N 跟踪
┌─────────────────▼───────────────────────────────────┐
│ WorkspaceRuntime (im:// 路径)                         │
│  ├─ NodeExecutionEnv 位于 $TACO_HOME/sessions/im/…/   │
│  ├─ ConversationRouter（peer/chat → session）         │
│  ├─ ImWorkspacePolicy（per-channel 默认值 + chat 覆盖）│
│  └─ fs 工具被禁用（IM_DISABLED_FS_TOOLS）              │
└─────────────────────────────────────────────────────┘
```

channel 层与常规 workspace 层是**相互独立**的：IM workspace 使用虚拟的
`im://` cwd，共用同一个 `SidecarServer`，但拿到的是一个单独且关掉了 FS
工具的 `WorkspaceRuntime`。IM 策略叠加在全局 command permission broker
与 per-channel 默认值之上：`commands.mode` 与全局同为手动 / 自动审批并替换全局模式，
`commands.allow` / `commands.deny` 追加到全局白名单 / 黑名单之后。

### 2.6 配置加载

加载顺序（后者覆盖前者）：

```
env (TACO_*, ANTHROPIC_API_KEY, ...)
  → $TACO_HOME/taco.json
  → CLI 参数
```

`$TACO_HOME` 默认 `~/.taco/`（可用 `TACO_HOME` 环境变量覆盖）。

`taco.json` 的 on-disk shape 是
[`packages/protocol/src/config.ts`](../packages/protocol/src/config.ts) 里
的 `TacoGlobalConfigShape`。字段：

- `defaultModel` / `defaultProvider` — 模型选择
- `systemPrompt` — 全局系统提示前缀
- `thinkingLevel` — 新会话默认 thinking level
- `liteModel` / `liteThinkingLevel` — 有界辅助调用（会话标题、记忆抽取等）可选的模型（`provider/id` 或裸 id）与思考级别；`liteModel` 也是命令审批模型的中间回退（`decisionModel` → `liteModel` → 会话/默认模型）
- `apiKeys` — provider 凭证，经
  `ProviderKeyStore` 镜像到 `process.env`
- `sessionsRoot` — `.jsonl` 存储目录，默认 `$TACO_HOME/sessions/`
- `compaction` — `{ enabled, threshold }`（默认 `true` / `0.7`）
- `commandPermissions` — `{ mode: "ask" | "auto" | "full", allow?: string[], deny?: string[], allowedDirectories?: string[], decisionModel?: string }`；黑名单命中需要审批且优先于白名单，未命中在 `ask` 模式审批、在 `auto` 模式自动通过（`auto` 模式下静态分析无法放行的项还会交给 `decisionModel` 复核，依次回退到 `liteModel` 和会话/默认模型）。`full` 模式会自动放行原本需要审批的命令（跳过内置风险底线），但仍硬拒绝提权命令、仍对用户黑名单命中要求审批。内置黑名单（递归强制删除、`git reset --hard`、强推、发布、上传、基础设施销毁）在非 `full` 模式下都要单次审批，白名单无法覆盖。白名单通配符按复合命令中的每条命令分别匹配，只有完全相同的规则才能放行整段文本。执行其他命令的命令（`eval`、`xargs`、`nohup` 等）除非被完全匹配放行，否则需要审批。`ask` 模式下严格只读的 Git 查看命令免审批。旧 `rules` 会被忽略，绝不按白名单读取，并在日志里给出告警。`allowedDirectories` 在工作目录之外追加 `cd` 可进入的绝对路径根。
- `customProviders` — 第三方 OpenAI / Anthropic 兼容端点（id 必须
  带 `custom:` 前缀）
- `mcpServers` — 每服务器 stdio / Streamable HTTP / SSE MCP 配置
- `channels` — IM 渠道实例（manifest + 渠道专属 config）
- `extensions` / `disabledExtensions` / `extensionConfig` — npm 扩展白名单、作用于所有来源的禁用列表，以及按插件 manifest 的 `taco.configSchema` 校验的独立配置（只校验，不填充 schema 默认值；配置值不会进入安全 RPC 视图）
- `instructions` — 项目上下文指令开关（CLAUDE.md / AGENTS.md /
  DESIGN.md）

扩展的完成事件携带所属扩展的冻结配置。会话清理先停止新事件，等待在途监听器，再按注册反序调用 disposer。每个作用域共用五秒的异步清理等待预算；超时回调可继续在后台执行，剩余 disposer 仍会被调用。同进程内无法中断同步阻塞代码。诊断中的贡献数为进程级注册数，工作区／会话激活器还可能按条件返回额外 Hook。待重启状态由启动时的启用状态、npm 白名单及配置与当前保存值的差异计算。

内置插件与目录／npm 插件共用配置校验和冻结规则。在 `taco.json` 的 `extensionConfig` 下设置，重启后台服务后生效：

```json
{
  "extensionConfig": {
    "@taco/builtin-git-context": {
      "commitLimit": 5,
      "fileLimit": 50,
      "includeCommits": true,
      "includeWorkingTree": true
    },
    "@taco/builtin-officecli": {
      "bundledSkill": true,
      "autoApprove": false
    }
  }
}
```

Git 默认注入五条提交，并在已暂存／未暂存／未跟踪三组中各展示最多五十个文件名。`commitLimit` 范围为 0–50，`0` 表示关闭提交历史；`fileLimit` 范围为 1–200。两个注入开关默认均为 `true`。OfficeCLI 的 `bundledSkill` 和 `autoApprove` 默认也均为 `true`，分别控制内置技能和内存中的 `officecli *` 放行规则；整个插件禁用时两者都移除。`@taco/builtin-pdf-edit` 默认启用，贡献延迟加载的 `pdfMerge`、`pdfSplit`、`pdfFill`、`pdfFields` 和 `pdf-edit` 技能。禁用它只移除这些编辑能力和技能；通过 `read` 读取 PDF 仍是内置能力。项目清单、输出脱敏和 PDF 编辑目前只接受空配置对象。配置无效会在注册前隔离该插件。

内置插件的 manifest、工具、配置文案和随附技能位于私有子包 `packages/builtin-extensions`。Sidecar 负责内置注册、宿主接口和资源打包，保留内置工具的文件访问声明及 PDF 读取能力。第三方作者使用独立的 `@taco-ai/extension-api`；用法见[插件作者指南](05-extension-authoring.zh.md)。

Git 和项目清单在每次构建上下文时重新读取，支持工作区打开后初始化仓库、新增或删除清单文件。不使用文件监听器或进程级探测缓存。尚无提交的仓库即使读取提交历史失败，也不会丢失工作区变更。项目清单追加到上下文，保留原始消息前缀。

`extensions.status` 保留无参数的进程级报告，可选传入 `{ "workspace": "<workspace-id>" }` 查询已有运行时，不创建工作区或重新执行激活器。工作区诊断区分生效、未生效（非 Git、无项目清单、IM 排除或配置关闭）和失败状态；进程级注册与工作区实际 Hook、技能及命令规则分开展示。条件状态探测只读。仅在启动时注册能力的插件没有工作区激活记录。全局失败列表仅显示加载错误，工作区激活错误只出现在受影响的工作区，会话激活错误写入日志。响应仍不包含插件配置值。

工作区激活器收到 `cwd`、`isIm` 和对应插件的冻结配置 `config`。内置 manifest 声明 `skipOnIm: true`，或外部插件在 `package.json` 中声明 `taco.skipOnIm: true`，即可在 IM 中跳过工作区激活器。启动时的注册不受影响。内置插件的名称保留使用，外部插件重名时会被跳过并记录警告。`registerTag` 遇到名称冲突或无效定义时会抛出异常；如果工厂没有捕获该异常，加载器会回滚已注册的贡献并报告加载失败。

插件卡片通过“详情与配置”打开独立弹窗，查看详情不改变网格卡片高度。前端按根对象 `configSchema.properties` 动态生成控件：布尔使用开关，字符串使用文本框，整数／数字使用数字框，同类型简单值的 `enum` 使用下拉选择。对象、数组及条件／组合 schema 继续在 `taco.json` 中编辑，保存表单时保留原值。`readOnly` 禁止编辑；`writeOnly: true` 或 `format: "password"` 标记敏感字段，只返回是否已配置。密码留空保留原值；“恢复默认”显式删除可选字段的覆盖值，清空可选的非枚举输入也会删除覆盖值。必填字段不能删除。schema 默认值用于控件初始展示，不自动写入配置或由 loader 填充。

配置文案归插件所有。字段支持 `title`、`description`、`enumNames`，以及 `"x-i18n": { "zh": { "title": "最近提交数量", "description": "注入的最近提交条数" } }`。前端按当前地区语言、基础语言、英文、默认注解／字段名依次回退。Git 和 OfficeCLI 的中英文配置文案与插件 manifest 放在一起，不进入桌面翻译目录。

`extensions.configGet({ name })` 返回保留的 schema、已声明的非敏感简单配置值、敏感字段是否存在及待重启状态。`extensions.configUpdate({ name, values, unset? })` 在磁盘配置事务内只修改编辑过的字段，校验合并后的完整插件配置，保留其他插件、未知字段、复杂结构与未修改的敏感值。配置只在弹窗打开时读取，不写入进程状态报告或全局设置缓存。禁用外部插件只读取 manifest 而不执行代码；配置错误导致加载失败的插件也保留 schema，便于修正后重启。

输出脱敏插件开关控制发给模型的工具结果。Sidecar 刷新配置后，现有及新会话从下一轮任务开始使用新状态；任务开始时锁定该状态。`extensions.status.runScopedToggles` 列出支持此行为的内置插件。核心工具参数／权限事件、运行时快照和调试载荷继续通过公共脱敏模块处理，不随插件关闭。

**safe view**：`settings.get` / `settings.write` 返回的是
`TacoGlobalConfigView`，跨 IPC 边界前剥离所有秘密字段：

- `apiKeys` → `MaskedKey`
- `mcpServers[i].{env,headers,command,args,url,cwd}` → 丢弃
- `channels[i].config` → 丢弃

加载顺序的 `merge` 语义详见
[`packages/sidecar/src/config/config.ts`](../packages/sidecar/src/config.ts)。

### 2.7 MCP 工具动态接入

`mcpServers` 数组是 `TacoGlobalConfigShape` 的可选字段，每项是一份独立的 stdio / Streamable HTTP / SSE MCP server 配置。接入路径：

1. **发现**：每个 workspace attach 时由 `discoverMcpTools` 并行 connect + listTools，把每把工具映射为 `ToolCandidate`，按 `mcp__<serverId>__<toolName>` 命名（sanitize + dedupe）后挂到 `DeferredToolRegistry`。
2. **调用**：`McpToolAdapter` 把 `McpToolInfo` 转成 `AgentHarnessTool`。`inputSchema` 直接透传为 pi 的 `parameters`（Anthropic provider 只读 `schema.properties` / `schema.required`，typebox `Value.Check` 对裸 JSON Schema 也工作）。调用走 `McpClientHandle.callTool` 复用已开的连接。
3. **生命周期**：`WorkspaceRuntime.dispose()` 释放 `toolRegistry`，最终 `McpClientHandle.close()` 关闭所有 MCP 子进程 / HTTP 连接。

`alwaysLoaded` 命中的工具标记为 `loading: "always"`。在 `AttachedSession.create` 中，先于 harness 构造并行 `load()` 这些 always 候选并并入 `initialTools`，attach 即生效——失败视为 fatal（attach 中断，UI 显式提示重启后重试）。其余工具仍走 addTools 的 deferred 流程。

**安全语义**：

- MCP 工具执行 **不**经过 `PermissionBroker`。在 `McpServerConfig` 字段注释和 sidecar-protocol.md 中显式标注：配置一个 server 等于对其中每一把工具的隐式授权。
- 失败隔离：单个 server 在 discover / call 时抛错只产生 `log.warn`，不中断其他 server 也不打断 turn。`details.isError` 在 `McpToolExecDetails` 上传递。
- 跨 SDK 版本的 `callTool` 返回类型用 `unknown[]` + adapter 窄化，避免锁定 SDK 版本。

**重启是必须代价**：toolset 在 attach 时一次性构建，settings.write 改 `mcpServers` 只会落盘 + 影响 `mcp.listServers` 的实时输出，新工具要等到下次 workspace attach 才可见（通常通过 sidecar 重启触发）。desktop MCP 设置面板提供「应用并重启」按钮明说这个事实。

### 2.8 Daemon 作用域与租户隔离

sidecar 两种运行模式的隔离语义不同：

- **stdio 模式** —— 每个客户端独占一个 sidecar 进程，生命周期跟父进程绑定。
  租户隔离 = 再起一个进程。
- **daemon 模式** —— sidecar 作为常驻进程绑定到唯一的 control socket
  （Unix: `<runtime>/sidecar-ctl.sock`，Windows: `\\.\pipe\taco-sidecar-ctl-<slug>`）。
  control socket 同时也是单实例锁：在同一 control endpoint 上重复
  `taco start` 会复用既有 daemon，不会拉新进程。
  因此 daemon 模式下的租户隔离是「换 control endpoint」，不是「再起一个进程」。
  每次 `taco start` 之前 export 不同的 `TACO_RUNTIME_DIR`，
  Unix 上 data + control socket 落在不同目录，Windows 上 pipe slug
  从该目录派生，debug / release 不会抢同一条全局 pipe。

一个 daemon 内只有一个 `SidecarServer`，统一持有工作区注册表、会话、
命令去重闸门、渠道和带序号的事件日志。调度器也调用同一个运行时。
`ConnectionServer` 只持有传输、初始化状态和客户端能力，stdio 和 socket 共用
这一实现，统一握手、请求语言及关闭后丢弃响应的行为；进程内 RPC 不需要握手。
RPC 响应仅返回
发起连接；普通文件系统和 IM 工作区的 push（包括会话事件和权限请求）均广播给
所有已初始化的客户端。定时任务在桌面连接时也可以等待桌面审批；没有交互客户端
时直接拒绝审批请求。断开连接不会终止会话或销毁工作区。

`WorkspaceScope` 统一保存公开路由 key、本地/IM 类型、IM route、固定的会话存储
目录及工具执行目录。IM 策略改变执行目录时，已有会话仍使用原来的 channel scratch
存储分区。技能、agent、扩展激活、shell/文件工具及默认 stdio MCP cwd 均使用执行
目录；显式 MCP cwd 优先。提示词路径隐藏和渠道上下文根据 scope 的 IM 身份确定。
本地 runtime 构造保留 cwd 简写；IM 构造必须显式传入含文件系统路径的 scope。

`WorkspaceRegistry` 按 key 管理 starting、ready、closing 状态。并发构建
共享结果；关闭中的实例不再对新请求可见，新请求等待关闭完成后重建。
构建期间被失效的实例会释放资源；关闭 daemon 时禁止新建，并尝试关闭所有
资源，即使其中一个失败也继续清理。

所有配置写入经过 `ConfigStore` 事务。带 owner token 的跨进程锁覆盖读取、
集合修改和原子替换；活进程的锁不会因过期被抢占，竞争等待上限为一秒。
带本进程 PID 但当前没有活事务的 owner token 视为 PID 复用遗留，直接回收。
读取能发现其他进程的原子替换。重连及访问工作区时按 CLI 覆盖优先级重新解析
配置；`settings.write` 与获批的 `config.patch` 写入后等待同一个刷新入口完成。
每次有效变化只应用一次，先更新模型目录，再重算默认模型，最后通知客户端。
可热更新字段保留正在运行的会话；MCP、记忆、
系统提示词和默认思考级别在工作区构建时确定。新建工作区使用更新后的默认值，
现有工作区保留原配置，直到显式释放后重建或重启 daemon。配置刷新和 MCP 配置
写入均不会在请求路径上销毁工作区。渠道和扩展变化仍需要重启 daemon。

服务端提示当前以已渲染文本随共享 push 发送：语言取自触发请求的客户端，IM
入站没有客户端请求上下文时默认使用英文，尚未按每个接收方分别本地化。

不同工作区、不同 session 可并发运行。`CommandIdempotencyGate` 按
`(workspace, sessionId)` 限制同一会话的 turn 命令，并跨连接去重重试。

### 2.9 Codex 子代理运行时

Codex 子代理通过按需安装的固定版本 `@openai/codex-sdk` 运行。安装与登录是
两个独立状态：`agents.runtimeStatus` 查询状态，`agents.installRuntime` 执行安装。
Agents 页面在聊天创建子会话之前展示这两个状态。sidecar 找不到 npm 时，状态携带
终端安装命令，而不是假装应用内安装可以成功。

运行本身使用用户自己的 Codex 配置（`$CODEX_HOME`，默认 `~/.codex`）：provider、
模型和凭据都来自那里。因此登录状态由该配置推导，而不是只看 `codex login status`
——后者会把第三方 provider 的配置判成未登录，从而拒绝一个本可正常运行的会话。
状态里会报告实际生效的模型和 provider；只有当配置指向 OpenAI 且缺少登录时才给
出登录命令。Taco 持久化原生 thread id、规范化 cwd、SDK 版本和不可变 profile 选项；续聊时
任何一项不匹配都必须失败，不能静默创建新线程。

代理的模型覆盖项是可选的。未指定时，新建和续聊都由当前 Codex 配置选择模型；
Taco 不会把继承的模型固定为首轮使用的值。

SDK 没有公开的运行中队列 API，因此 Codex 运行期间收到的消息保存在 Taco 持久
inbox 中，回执为 `effectiveDelivery: "queued"` 且不公开当前 `runId`。当前 turn
正常结束后按 FIFO 启动下一条；用户中止时，未消费消息直接结算为 aborted，不能
在之后自动运行。子代理主动通信使用每次运行独立的 stdio MCP bridge，只暴露
`chatToAgent` 与 `listAgentSessions`，发送者身份由父进程绑定。

Claude Code 同样可获得获准的通信工具，使用 Agent SDK 的进程内 MCP 服务；Codex
使用 stdio bridge。两者都由 Taco 绑定发送者身份并校验目标。工具挂载仅作用于当次
运行，不修改用户的原生配置文件；原生会话记录与 Taco 显示历史分别保留，不保证在
原应用聊天列表中可见。

桌面端的 `chatToAgent` 卡片可跳转到已有子会话，不新增子代理条目。消息通过
`messageId`、`subSessionId` 和 `runId` 关联投递与执行状态；排队回执不表示执行完成。
历史读取会从子会话的持久 inbox 恢复回执状态，子代理面板在打开及续聊状态变化时
补齐完整历史。`agent_message` 的显示策略为 `ephemeral`：界面展示正文和父级／同级
代理来源，隐藏路由标签；模型仍接收原始封装，消息不因此获得新的用户授权。

## 3. 客户端

### 3.1 客户端分层

`@taco-ai/protocol` 提供类型、常量与 TypeBox schema；`@taco-ai/shared`
提供浏览器安全的 facade 和 dispatcher。Node transport 通过 `/node` 单独
导出，桌面 transport 位于 `clients/taco-desktop/src/lib/clients/tacoClient.ts`。

### 3.2 `@taco-ai/shared` 设计要点

`TacoClientBase` 拥有帧缓冲、dispatcher、订阅和 typed facade 注入。
Node `TacoClient` 提供子进程传输、`start()` / `dispose()` 和检查版本的
`handshake()`；桌面 `TacoClient` 提供 Tauri transport 与重连处理。

`createTypedRpc(dispatch)` 将便捷参数组装为 wire envelope，
`createContractDispatch` 根据契约检查方法、参数、结果与路由：

- `call(method, workspace, params)`：workspace scope。
- `callProcess(method, params)`：process scope。

客户端 scope 与服务端 `ensureWorkspace` 独立；生命周期与 association resolve
调用不要求已有 runtime。jobs facade 使用 `createProcessContractDispatch`，
`config.patch` 面向模型/内部调用。

`FrameDispatcher` 先要求 `jsonrpc === "2.0"`。不带字符串 `method` 的帧只有在
携带字符串或数字 `id` 且恰好包含 `result` 或 `error` 之一时才判为 response
（`error.code` 为数字码，稳定的 Taco 字符串码在 `error.data.code`），再按 `id`
配对 pending 请求。带字符串 `method` 的帧是 push，且不得携带 `id`；带 `id` 的
push、非 JSON-RPC 帧以及无匹配请求的 response 都会触发 warning。

### 3.3 `@taco-ai/desktop` Tauri 骨架

桌面端连接的是 **sidecar daemon** 的 NDJSON socket，而不是 UI 持有的 stdio
子进程管道。连上之后复用这条共享 socket 并在断连时自动重连。当
`workspace_ensure` 需要拉起 daemon 时，`resolve_sidecar`（`sidecar_launcher.rs`）
会以 socket 模式启动它（`TACO_DAEMON_MODE=1`，stdin/stdout 置空），随后桌面端
连接其 NDJSON socket：debug 构建走 `@taco-ai/cli` launcher（`taco start`，即
`node packages/cli/bin/taco.cjs start`），由它通过 `tsx` 从仓库源码启动 sidecar；
release 构建跳过 CLI 层，直接用打包的 Node 二进制运行随包 staged 的 sidecar ESM
bundle（`lib/index.mjs`）。

- **Rust 后端 (`src-tauri/src/lib.rs` + `sidecar_lifecycle.rs`)**：
  - `workspace_ensure(cwd)` — 连接共享 sidecar daemon 的 NDJSON socket
    （尚无已建立的连接槽位时按上述方式拉起 daemon）；连上后幂等。应用启动的
    `.setup(...)`（`lib.rs`）会调用 `prewarm_daemon`，在后台任务里执行
    `workspace_ensure`，让 daemon 启动与 webview 加载重叠进行。桌面端不通过
    stdin/stdout 管道与 sidecar 通信。
  - `workspace_send(line)` — 把单条 NDJSON 帧写到 daemon 的 data socket；
    sidecar 按 JSON-RPC `params` 里的 workspace key（`params.workspace`，
    `workspace.ensure` 则是 `params.cwd`）路由。
  - `workspace_dispose_all()` — 主动通过 `shutdown_sidecar(&app, true)` 关停
    共享 daemon，而不只是断开桌面端 socket：先置 `shutdown_initiated` 阻止并发
    `workspace_ensure`，丢弃桌面端 socket sender，通过 daemon control socket
    发送 `control.shutdown` 并等待 control socket 消失（上限 3 秒），随后回收
    残留进程并等待/结束 launcher 句柄；最后重置 `shutdown_initiated`
    （`allow_reconnect = true`），使后续 `workspace_ensure` 能拉起一个全新的
    daemon。前端 `client.dispose()` / 重启流程走这条路径；应用最终退出则用
    `shutdown_sidecar(&app, false)`，退出桌面进程且不再重连。窗口关闭（隐藏常驻）
    与退出的区别见 `clients/taco-desktop/README.md` 的 **Lifecycle: close ≠ quit**。
  - `set_fs_scope(path)` — 授予 FS plugin 路径访问
  - `desktop_config_read` / `desktop_config_write` — 读写 `~/.taco/desktop.json`
    （桌面端拥有的唯一文件）
  - `default_workspace_dir` — 返回 `$TACO_HOME/workspace/` 并按需 `mkdir -p`
  - `paths_are_dirs` — 批量存在性检查（用于 sidebar 本地存储中
    失效 cwd 的剪枝）
  - 把每条收到的 NDJSON 帧转发为 Tauri 事件 `sidecar-event { line }`
  - socket 断开时发出 `sidecar-exited { code?, reason? }`，让 client
    拒绝所有 pending RPC 并启动有界重连

- **React 前端 (`src/`)**：
  - `lib/clients/tacoClient.ts` — 在 Tauri transport 上的 typed `TacoClient`，
    持有桌面端 README 描述的 reconnect 状态机
  - `App.tsx` — workspace sidebar + session list + chat pane + settings
    + plugins + skills + agents + channels + memory panes；共用一套状态机

**Rust 侧的坑**（值得留意）：

- `#[tauri::command] async fn` 拿到的是 `State<'_, ...>`。持锁跨 `.await`
  会死锁。写法是：在 `lock()` 里把需要的 `mpsc::Sender` clone 出来，
  释放锁，再 `send().await`。

## 4. 数据流示例

### 4.1 一次完整 prompt 的消息流

```
client                    sidecar stdout         sidecar internals
  │                             │                       │
  │── RpcRequest (prompt) ─────>│                       │
  │                             │  dispatch →           │
  │                             │  WorkspaceRuntime.attach      │
  │                             │  AttachedSession.prompt       │
  │                             │      ↓                AgentHarness.prompt
  │                             │      ↓                ├─ message_start (push)
  │<── push: message_start ─────│<─    │                │
  │                             │      ↓                ├─ message_update (push, 多次)
  │<── push: message_update ────│<─    │                │
  │                             │      ↓                ├─ message_end (push)
  │<── push: message_end ───────│<─    │                │
  │                             │      ↓                ├─ turn_end (push)
  │<── push: turn_end ─────────│<─    │                │
  │                             │      ↓                ├─ agent_end (push)
  │<── push: agent_end ────────│<─    │                │
  │                             │                       └─ return assistantMessage
  │<── RpcResponse (assistant)──│                       │
```

### 4.2 为什么 push 优先于 response

prompt() 是同步的（等完整回复才 resolve），但 LLM 流式输出需要实时推。

设计取舍：

- **async streaming**：服务端开始 streaming 后立即开始 push 帧；prompt 还没 resolve，client 已经能拿到增量文本
- **pull 客户端拉历史**：`session.history` 一次性拉完整 chat tree（客户端按 `leafEntryId` + `entries` 自建分支）
- **push 持续增量**：`session.event` 帧持续推 AgentHarness emit 的所有 event

这套组合让客户端可以做到 **"先拉全量 history 还原现场，再订阅 push 持续增量"**。

### 4.3 IM 通道的一次往返

```text
IM 平台 → Channel SDK → InboxIngress.prepare → 持久入站回执
    → 下载媒体／合并消息 → 冻结批次 → ConversationRouter 固定目标
    → WorkService.enqueueInbound → 持久 WorkQueue
    → 原操作接受／执行／恢复 → Work 结果 → WorkDeliverer 分片投递 → IM 平台
                                   └→ 会话 push → 桌面端
```

回执与批次先落盘，Work 队列按 `(workspace, sessionId, lane)` 保持 FIFO，并限制
同时运行的任务数。重启先检查原 operation 的持久状态，不能用新操作替代已经接受的
执行。Work 交接带幂等 batch/source 身份；dispatching 批次只在明确标记为 Work
交接时重放，旧 legacy 交接结果不明时不自动重放。

执行状态、结果完整性和投递状态分别记录。由入站 Work 拥有的回复不再通过旧实时
文本路径重复发送；最终文本由 WorkDeliverer 按平台长度限制分片，并维护投递重试。
平台投递仍为至少一次，不能承诺绝无重复。取消请求在底层操作确认终止前保持有效，
重放同一批次不会取消其自身待回答的问题。

扫码、配对码等绑定请求仍由 `ChannelBindBroker.requestScan` / `requestVerifyCode`
发布 `channels.status_changed`，桌面端据此显示实时绑定状态。
