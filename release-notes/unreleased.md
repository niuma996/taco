# Unreleased Release Notes

Draft for the next release; no version or release date has been assigned.

## English

### Features

- **An associated directory can hand over its agents and skills** — the
  associated-directories dialog gains two switches per directory, both off by
  default: turn on "Allow agents" or "Allow skills" and that directory's
  `.taco/agents` / `.taco/skills` become a configuration layer of the current
  workspace, so the model can use them and you can edit them in place. The
  skills and subagents panes list them under a new "Associated" layer, and the
  dialog opens straight into it — `desktop` + `sidecar`
- **Skills can be edited in the app** — the skills pane gains a skill editor
  for the name, description, when-to-use hint, inline/subagent mode, tool
  whitelist, model and body. The name is the skill's folder name, so it is
  also how a skill is addressed — `desktop` + `sidecar`

### Fixes

- **A channel-directory association can be saved again** — the desktop offered
  "This channel directory" as the scope for an associated directory, but the
  daemon refused that scope, so saving it always failed — `desktop` + `sidecar`

### Breaking changes

- **Wire protocol 2.30 → 2.31** — a 2.31 client refuses a 2.30 daemon at
  handshake instead of failing later on one particular RPC. The association
  results gain an `entries` list carrying the per-directory grants beside the
  existing `roots`; `associated` joins the catalog scopes; `skills.write` and
  `skills.delete` are new; `skills.list` reports which skills are editable and
  which associated directories are granted; `agents.write` / `agents.delete`
  take the directory to write into. A 2.30 daemon still accepts the handshake
  but ignores the grants and lacks the two new skill methods — keep the desktop
  and the sidecar on the same release line — `sidecar` + `desktop`

## 中文

### 新功能

- **关联目录可以把自己的子代理和技能交出来**：关联目录对话框里每个目录多了两个
  开关，默认都是关的；打开「授权子代理」或「授权技能」之后，该目录的
  `.taco/agents` / `.taco/skills` 就成为当前工作区的一层配置，模型可以直接用，
  你也能就地编辑。技能和子代理面板会把它们列在新增的「关联目录」层里，对话框
  里可以直接跳过去。— `desktop` + `sidecar`
- **技能可以在应用里编辑**：技能面板新增技能编辑器，可以改名称、描述、使用时机、
  内联/子代理模式、工具白名单、模型和正文。名称即技能的目录名，也就是调用它时
  用的名字。— `desktop` + `sidecar`

### 修复

- **渠道子目录的关联目录又能保存了**：桌面端一直提供「当前渠道子目录」作为关联
  目录的作用范围，但 daemon 拒绝这个范围，导致保存必然失败。— `desktop` +
  `sidecar`

### 破坏性变更

- **线路协议 2.30 → 2.31**：2.31 的客户端会在握手阶段直接拒绝 2.30 的 daemon，
  而不是等到某一个 RPC 才失败。关联目录的结果新增 `entries` 列表，在原有 `roots`
  之外带上每个目录的授权；目录作用域新增 `associated`；`skills.write` 和
  `skills.delete` 是新方法；`skills.list` 会报告哪些技能可编辑、哪些关联目录被
  授权；`agents.write` / `agents.delete` 会带上写入的目录。2.30 的 daemon 仍会
  接受握手，但会忽略这些授权，也没有那两个新的技能方法 —— 桌面端和 sidecar 请
  保持在同一条发布线上。— `sidecar` + `desktop`
