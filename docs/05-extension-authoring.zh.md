# 编写 Taco 插件

Taco 插件是运行在 Sidecar 进程里的受信 JavaScript 模块。TypeScript 作者可以从
[`@taco-ai/extension-api`](../packages/extension-api) 导入契约类型。Sidecar 会把 API
传给模块的默认导出；纯 JavaScript 插件不需要安装类型包。

## 运行最小示例

[`examples/extension-minimal`](../examples/extension-minimal) 为本地工作区添加一条回复风格偏好。
它只有一个布尔设置，不注册工具，也不会自行发起网络请求或调用模型。

`@taco-ai/extension-api` 会随 Taco 发布。示例依赖写成 `>=0.4.4`，以免之后的 0.5.0
被排除。该包还没发布到 npm 时，示例里的 `npm install` 解析不到它；先在仓库运行
`pnpm extension-api:build`，并把依赖临时改成 `file:../../packages/extension-api`。

```bash
cd examples/extension-minimal
npm install
npm run build
npm pack
```

使用 npm 发现方式时，把生成的 tarball 安装到 `$TACO_HOME/extensions`（默认 `~/.taco/extensions`）：

```bash
mkdir -p "${TACO_HOME:-$HOME/.taco}/extensions"
cd "${TACO_HOME:-$HOME/.taco}/extensions"
npm install /path/to/taco-extension-minimal-0.1.0.tgz
```

安装后，把包名加入 `$TACO_HOME/taco.json` 的 `extensions`，并合并以下配置：

```json
{
  "extensions": ["taco-extension-minimal"],
  "extensionConfig": {
    "taco-extension-minimal": { "noteEnabled": true }
  }
}
```

使用目录发现方式时，把 `package.json` 和 `dist/` 放进 `$TACO_HOME/extensions` 下名为
`taco-extension-minimal` 的直接子目录。目录插件会自动发现，且以目录名作为身份。测试时选用一种
安装方式即可。重启后台服务，打开工作区，再查看插件详情。也可以调用 `extensions.status`，传入
`{ "workspace": "<工作区 ID>" }` 检查已运行工作区的贡献。

把 `noteEnabled` 改为 `false` 后，插件仍会加载，但不会追加提示词。把 `taco-extension-minimal`
加入 `disabledExtensions` 会禁用整个插件。这两种修改都在重启后生效。

## Manifest 和权限

在 `package.json` 中设置 `name`、`version`、`type: "module"`、指向编译后 JS 的 `main`，以及
`taco` 对象。`taco` 的必填项是 `apiVersion: "1"` 和 `permissions` 数组，可选项包括
`description`、`whenToUse`、`configSchema` 和 `skipOnIm`。如果包用了 `exports`，请显式导出
`"./package.json": "./package.json"` 供 npm 发现，并保留 `main` 供 Taco 定位入口。默认导出可声明为
`ExtensionModule`，例如 `const activate: ExtensionModule = (api) => { … }`。

| 权限 | 可以提供的能力 |
|---|---|
| `context` | 上下文 Hook、工作区激活状态探测 |
| `toolCall` / `toolResult` | 拦截工具调用、修改工具结果 |
| `tools` | 常驻工具与惰性候选；读写文件参数应声明 `fileAccess` |
| `systemPrompt` | 追加或前置系统提示词段落 |
| `tags` | 注册自定义消息 Tag |
| `commandPermissions` | 工作区 Shell 放行规则 |
| `lifecycle` | 会话激活器、运行结束 Hook 与清理函数 |
| `channels` | 通过 `registerChannelType` 注册自定义 IM 渠道类型 |

只声明实际使用的权限。宿主会忽略未经声明的注册或工作区贡献，并在诊断中记录。权限检查只约束
Taco API 的注册行为，不隔离 Node.js 代码，因此只应安装信任的插件。工厂抛错时宿主会回滚本次
注册，无法撤销自行执行的文件写入等外部副作用。启动注册尽量保持同步。

## 生命周期、工具与 IM

- **启动：** 工厂随后台服务启动，用来注册能力或激活器。工作区和会话状态应存放在各自的作用域。
- **工作区：** 激活器收到 `cwd`、`isIm` 和冻结的 `config`，可返回当前工作区适用的贡献，也可以返回
  `undefined`。状态探测应只读，因为设置页可能反复调用。`taco.skipOnIm: true` 只跳过 IM 工作区
  激活器，启动注册和单独注册的会话激活器仍然生效。
- **会话：** 激活器收到 `sessionId`、`sessionKind`、`cwd`、`isIm` 和插件配置。运行结束 Hook 还会收到
  `status`（`completed`、`failed`、`aborted`）。仅适用于本地会话的贡献应显式检查 `isIm`。
- **清理：** 将清理函数放在拥有对应资源的作用域的 `disposers` 中，确保重复调用也安全，并可在短时间内
  完成。异步运行结束 Hook 或清理函数超出作用域的五秒清理预算后，可能继续在后台执行。

工具可使用 `@taco-ai/extension-api` 的 `TacoTool`、`TacoToolContext` 和 `ExtensionToolCandidate`。
调用上下文提供工作区、会话身份和执行环境。内部 self-RPC、任务身份或 worktree 入口不属于公开契约。
客户端列举参数定义时可能调用 candidate 的 `load()`，因此尽量轻量，耗时操作放到 `execute()`。

## 独立配置与诊断

宿主按 `configSchema` 校验 `extensionConfig[插件名]`，然后把冻结值传给工厂和激活器。
schema 的 `default` 用于展示，不会填入运行时配置；插件应像示例一样自行提供默认值。

桌面可为 `boolean`、`string`、`number`、`integer` 和同类型简单值 `enum` 生成表单。用 schema 的
`title` 和 `description` 提供文案，通过 `x-i18n` 添加翻译。敏感字段应标为 `writeOnly: true` 或
`format: "password"`；不要记录配置值。对象、数组和组合 schema 继续在 `taco.json` 修改。
配置或启用状态变更后需要重启。

插件页区分启动注册和实际工作区贡献，也会显示待重启变更和加载失败。工作区激活错误只出现在受影响的
工作区，会话激活错误记录在日志中。
