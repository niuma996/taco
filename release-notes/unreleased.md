# Unreleased Release Notes

Draft for the next release; no version or release date has been assigned.

## English

### Breaking changes
- **Sidecar protocol major bumped from `2.33` to `3.0`**: Clients advertising protocol major `2` are rejected at `initialize` with `incompatible_protocol`. Upgrade the Taco desktop app, CLI, and sidecar together. Enum extensions: `PermissionRequestKind` adds `"unattendedWrite"`, `CommandPermissionDenialReason` adds `"unattended_bot"`, and `WorkKind` adds `"delegation"`.
- **Unattended bot turns default to `read-only`**: Bot group chats, scheduled jobs, IM-bridged turns, and workspace delegations now default to `unattendedPolicy: "read-only"`, refusing file mutations, shell writes, out-of-root shell reads, `planEnter`, `publishArtifact`, and mutating bot/extension tools. To restore write capabilities after upgrading, open the bot's profile in the desktop app (or call `bots.update`) and set `toolsPolicy.unattendedPolicy` to `"queue-approval"` (queues file/shell mutations for desktop approval on work-tracked runs) or `"allow-scoped"` (allows scoped file writes while still refusing shell commands that require approval).
- **Extensions no longer set their own source**: `WorkspaceContribution.source` is gone, and the host assigns the source now. Stop setting the field, and rebuild an extension that still sends it. — `extension-api`
- **Older work records are left alone**: A work snapshot written before 2.11 is not adopted and is not merged into the current id. An IM work that was already stored without a workspace in its id stays as it is, and the next launch creates a second record for the same source; the old record is not deleted. — `sidecar`
- **Older session files report less**: A session file written before Pi 0.85 that has not been opened no longer says whether it was a subagent or which session it belonged to, and it can show up in the normal session list. An install that already scanned the file gets the same result. The activity time and your questions still show. — `sidecar`
- **An IM policy that is not version 2 is ignored**: A policy file whose `version` is missing or below 2 is not loaded, and commands fall back to asking. The file stays on disk until you save the policy again; that save starts from the defaults and replaces the old file. — `sidecar`
- **A working directory stored only on the old channel binding is dropped**: A policy file that still has `binding.executionCwd` or `perChatScratch` is read without those fields, including when `version` is already 2. The working directory falls back to the default and is no longer protected from cleanup. Open the channel policy and save it again if you still want that directory. — `sidecar`
- **A memory topic file without `topicCodec: 1` is skipped**: The file is left on disk, the topic is not listed, and the topic is not updated. — `sidecar`
- **Memory topic ids are no longer matched without their underscores**: A topic whose id contains underscores is not also known by the id with the underscores removed. Adding it creates a second topic with the underscores removed, while an update that uses the exact id still applies. — `sidecar`
- **A `workspace-associations.json` that is not version 4 is ignored**: The file is left on disk, and saving an association against it fails until you move the file aside and add the directories again. The directories and grants in the old file are not copied over. — `sidecar`
- **Provider API keys move into `apiKeys`**: Move `anthropicApiKey` and `openaiApiKey` under it. The old fields stay in the file but are no longer applied, so those keys are not used until you move them. — `sidecar`
- **`commandPermissions.rules` is now `commandPermissions.allow`**: Rename it in your config. The old field stays in the file but is not applied, so a config that only has `rules` ends up with an empty allow list. — `sidecar`
- **Unsupported scheduled jobs no longer start**: A job whose command is not `agent.invoke`, and a job on an IM workspace whose session strategy is set to something other than `reuse`, are not started. Built-in jobs still run. The job file is kept and still listed, so you can edit or delete it. — `sidecar`
- **A bot avatar cannot be an emoji or a short word**: Saving a bot with one is rejected. Existing bots still load, and the avatar shows the first character of the name. Because the save sends the stored avatar back, saving any other field of the profile fails too, until you clear the avatar or pick a new one. — `desktop` + `sidecar`
- **A task list file without `schemaVersion` is not loaded**: It is not deleted either. A file with `schemaVersion` 1 still loads. — `sidecar`
- **A checkpoint index that is a plain JSON array is not loaded**: A later edit does not replace that file and does not record a new checkpoint there, but the edit itself still goes through. — `sidecar`
- **A failed subagent run from an older version no longer shows in the subagent list**: A run that wrote its session id only as `[subagent session: …]` in the result text is not picked up any more. — `desktop`
- **Directory artifacts need an HTML entry**: One that has a preview path but no HTML entry is no longer shown as an HTML directory. — `desktop`

### Highlights
- **First-class Bots & Bot Groups (`bot://`)**: Create named bots with isolated workspaces, personas (`AGENTS.md`), avatars, templates (including bundled `defaultJobs`), proactive onboarding, and multi-bot group chats with `@mention` routing, relay cutoffs, message quotes, and file attachments.
- **Managed Workspace Delegation (`botDelegateToWorkspace`)**: Bots can delegate tasks into authorized local project workspaces with optional Git worktree isolation and Work ledger tracking (`WorkKind = "delegation"`).
- **Bidirectional IM Channel Bridge (`botChannels.*`)**: Route external IM channels or chats to bots or bot groups with peer allowlists, echo-loop protection, rate limiting, and allowlisted outbound channel tools (`botListChannelTargets` / `botSendToChannel`).
- **Right-Side Bot & Group Configuration Drawer**: Inspect policies, manage bot scheduled jobs inline, and jump between group members and IM bindings without leaving the chat.

## 中文

### 破坏性变更（Breaking changes）
- **Sidecar 协议主版本由 `2.33` 升至 `3.0`**：协议主版本为 `2` 的旧客户端将在 `initialize` 握手阶段收到 `incompatible_protocol` 拒绝，请同步升级桌面端、CLI 与 sidecar。协议枚举扩展：`PermissionRequestKind` 新增 `"unattendedWrite"`，`CommandPermissionDenialReason` 新增 `"unattended_bot"`，`WorkKind` 新增 `"delegation"`。
- **无人值守机器人回合默认采用 `read-only` 策略**：机器人群聊、定时任务、外部 IM 桥接与工作区委托默认处于 `unattendedPolicy: "read-only"`，拒绝文件写入、写命令、越界 shell 读路径、`planEnter`、`publishArtifact` 及有副作用的工具调用。升级后如需恢复写能力，请在桌面端打开机器人档案（或调用 `bots.update`）将 `toolsPolicy.unattendedPolicy` 切换为 `"queue-approval"`（在可追踪的 Work 回合中将写入/命令挂起等待桌面审批）或 `"allow-scoped"`（允许工作区围栏内的文件写入，但仍拒绝需要审批的 shell 命令）。
- **扩展不再自己指定来源**：`WorkspaceContribution.source` 已移除，来源改由宿主分配。仍在设置该字段的扩展请不要再设置，并重新构建。— `extension-api`
- **旧的工作记录不再被接管**：2.11 之前写入的工作快照既不会被接管，也不会并入当前 id。已经以不含工作区的 id 存下来的 IM 工作保持原样，下次启动会为同一个来源再建一条记录，旧记录不会被删除。— `sidecar`
- **Pi 0.85 之前写下的会话文件信息变少**：尚未打开过的这类文件不再说明自己是不是子代理、属于哪个会话，也可能出现在普通会话列表里；已经扫描过该文件的安装得到的结果相同。活动时间和你的提问仍然看得见。— `sidecar`
- **`version` 缺失或低于 2 的 IM 策略不再加载**：命令会回退为逐条询问。文件会留在磁盘上，直到你再次保存策略；这次保存从默认值开始，并覆盖旧文件。— `sidecar`
- **只写在旧渠道绑定里的工作目录不再生效**：策略文件里如果还留着 `binding.executionCwd` 或 `perChatScratch`，即使 `version` 已经是 2，这两个字段也不会被读取。工作目录会回到默认值，也不再受清理保护。若还想用这个目录，请打开渠道策略再保存一次。— `sidecar`
- **未标记 `topicCodec: 1` 的记忆主题文件会被跳过**：文件留在磁盘上，主题既不出现在列表里，也不会被更新。— `sidecar`
- **记忆主题的 id 不再忽略下划线**：id 中含下划线的主题，不再同时可以用去掉下划线的 id 找到。新增它会在旁边多出一个去掉下划线的主题，而用完全一致的 id 更新仍然有效。— `sidecar`
- **不是版本 4 的 `workspace-associations.json` 会被忽略**：文件留在磁盘上，在它之上保存关联会失败，需要先把文件移开，再重新添加目录。旧文件里的目录与授权不会被复制过来。— `sidecar`
- **服务商密钥统一放进 `apiKeys`**：请把 `anthropicApiKey` 与 `openaiApiKey` 移进去。旧字段会留在文件里，但不再生效，在移动之前这些密钥不会被使用。— `sidecar`
- **`commandPermissions.rules` 改名为 `commandPermissions.allow`**：请在配置里改名。旧字段留在文件中不再生效，只写了 `rules` 的配置会得到一张空的允许列表。— `sidecar`
- **不受支持的计划任务不再启动**：命令不是 `agent.invoke` 的任务，以及位于 IM 工作区、且会话策略不设为 `reuse` 的任务，都不会被启动。内置任务照常运行。任务文件会保留并照常列出，你可以编辑或删除它。— `sidecar`
- **机器人头像不再接受 emoji 或短词**：保存机器人时会被拒绝。已有机器人仍能加载，头像显示名称的第一个字符。由于保存会把存下来的头像一并回传，档案里的其他字段也要先清空头像或换一张新头像才能保存成功。— `desktop` + `sidecar`
- **没有 `schemaVersion` 的任务清单文件不会被加载**：它也不会被删除。`schemaVersion` 为 1 的文件仍能正常加载。— `sidecar`
- **以 JSON 数组存放的检查点索引不会被加载**：之后的编辑不会覆盖该文件，也不会在那里记录新的检查点，但编辑本身照常进行。— `sidecar`
- **旧版失败的子代理运行不再出现在子代理列表里**：只在结果文本里写下 `[subagent session: …]` 会话 id 的运行，已经无法被识别。— `desktop`
- **目录产物需要 HTML 入口**：只有预览路径、没有 HTML 入口的目录产物，不再显示为 HTML 目录。— `desktop`

### 主要更新
- **一等公民机器人与机器人群（`bot://`）**：支持独立工作区与人设（`AGENTS.md`）、自定义与上传头像、模板库（含 `defaultJobs` 自动实例化）、首次主动引导，以及支持 `@mention` 唤醒、接力上限、消息引用与附件的机器人群聊。
- **工作区托管委托（`botDelegateToWorkspace`）**：机器人可将任务委托到已授权的本地项目工作区执行，支持可选 Git worktree 隔离并在 Work 面板追踪（`WorkKind = "delegation"`）。
- **外部 IM 渠道双向桥接（`botChannels.*`）**：支持将外部 IM 渠道/会话路由至指定机器人或机器人群（含成员白名单、自消息回环抑制与限流），并通过白名单控制机器人出站工具（`botListChannelTargets` / `botSendToChannel`）。
- **右侧机器人 / 群聊配置抽屉**：在对话侧直接查看能力策略、启停与触发机器人定时任务、查看群成员状态及外部 IM 绑定。
