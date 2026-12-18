/**
 * Catalog RPC types — tools.list, skills.list, skills.content, agents.*,
 * askUser payload, subagent.spawned push. All workspace-scoped.
 */

import type { Static } from "typebox";
import type { SessionId } from "./frames.js";
import type { ParamsOf } from "./rpcContract/types.js";
import type { subagentStartedSchema } from "./schemas/push.js";
import type { sessionSubmitAnswersSchema } from "./schemas/session.js";
import type {
    agentsContentSchema,
    agentsDeleteSchema,
    agentsInstallRuntimeSchema,
    agentsListSchema,
    agentsRuntimeStatusSchema,
    agentsWriteSchema,
    editableLayerRefSchema,
    layerFilterSchema,
    layerRefSchema,
    skillContentSchema,
    skillsDeleteSchema,
    skillsListSchema,
    skillsWriteSchema,
    toolsListSchema,
} from "./schemas/tools.js";

/**
 * First line of a `read` result that replaced undecoded bytes. The desktop
 * card matches this instead of counting those lines as file content.
 */
export const BINARY_READ_MARKER = "[binary file not decoded]";

// tools.list

/** `tools.list` RPC params. */
export type ToolsListParams = ParamsOf<typeof toolsListSchema>;

/** One tool entry in the `tools.list` result. */
export interface ToolEntry {
    name: string;
    label: string;
    description: string;
    /**
     * Tool ownership:
     *  - "builtin"  — taco built-in (read/write/edit/grep/glob/bash/memory/taskCreate+taskUpdate+taskList+todoWrite/planEnter+planExit/askUser)
     *  - "external" — registered by an extension; may override a same-named built-in
     *  - "session"  — meta-tools injected only on the main session (currently: agent / skill)
     */
    category: "builtin" | "external" | "session" | "mcp";
    /** JSON Schema for the tool's params (TSchema-serialized as a plain object). */
    inputSchema?: unknown;
    /**
     * Whether depth-1 subagents can reach this tool given the configured
     * agent set:
     *  - true  — allowlisted (including "all")
     *  - false — explicitly excluded, or a recursion-guard target ("agent")
     *  - undefined — no agent configuration in workspace
     *
     * A conservatively optimistic signal for the UI; treat as a hint, not a
     * hard reachability guarantee.
     */
    availableInSubagent?: boolean;
    /** Origin of the tool. Set for tools registered via the deferred-tool
     *  registry, absent for the static workspace/session
     *  surface. Lets the UI distinguish "where this tool came from" without
     *  parsing the `name` prefix. */
    source?: "builtin" | "mcp" | "extension";
    /** Loading mode for deferred-registry tools. "always" candidates are
     *  attached at session start; "deferred" candidates are loaded on demand
     *  via the addTools meta-tool. Set together with `source`. */
    loading?: "always" | "deferred";
    /** True when the workspace's active IM/bot tool policy currently blocks this tool. */
    blocked?: boolean;
    /** Machine-readable reason when `blocked` is true (e.g. `"policy:fs-denied"`). */
    blockedReason?: string;
    /** Cross-dimension availability hint surfaced by ToolsPane. */
    dimensionNote?: "workspace-only" | "bot-only" | "im-unregistered";
}

/** `tools.list` RPC result. */
export interface ToolsListResult {
    tools: ToolEntry[];
}

// skills.list

/** `skills.list` RPC params. */
export type SkillsListParams = ParamsOf<typeof skillsListSchema>;

/** Identity of the configuration layer that supplied a catalog entry. */
export type LayerRef = Static<typeof layerRefSchema>;

/** The layers a write may target — `LayerRef` minus the read-only builtin layer. */
export type EditableLayerRef = Static<typeof editableLayerRefSchema>;

/** List filter over the catalog — a `LayerRef` whose associated directory may stay unpinned. */
export type LayerFilter = Static<typeof layerFilterSchema>;

/** Named configuration layers, independent of the effective catalog view. */
export type ConfigurationLayer = LayerRef["layer"];

/**
 * The configuration layer whose definition shadows a catalog entry.
 *
 * `filePath` points at the effective definition, so a client can explain
 * where the override came from without resolving paths itself.
 * `associatedDir` names the granted associated root when `layer` is
 * "associated" — the same identity `LayerRef` carries.
 */
export interface ShadowedBy {
    layer: ConfigurationLayer;
    filePath?: string;
    associatedDir?: string;
}

/** One skill entry in the `skills.list` result. */
export interface SkillEntry {
    name: string;
    description: string;
    filePath: string;
    /**
     * The configuration layer that supplied this skill. Absent for
     * compatibility imports (~/.claude/skills, ~/.pi/skills), which live
     * outside every configuration layer.
     */
    layer?: LayerRef;
    /**
     * When true, `formatSkillsForSystemPrompt` filters this skill out of
     * the system prompt, but the skill is still invokable explicitly.
     * UI uses this to flag "invisible to the model" so users aren't
     * confused by a list entry that the model never seems to call.
     */
    disableModelInvocation?: boolean;
    /**
     * Mirrors `SkillFrontmatter.inlineOnly`. When true, the skill cannot
     * run inside a subagent — `skillTool` and `agentSpawner.spawnSkillSubagent`
     * both refuse subagent-mode invocation. UI surfaces this so users see
     * the constraint, not a confusing tool error on first try.
     */
    inlineOnly?: boolean;
    /**
     * Whether `skills.write` / `skills.delete` may modify this skill.
     *
     * True for skills living in a directory the editor owns: `$TACO_HOME/skills`,
     * the workspace's own `.taco/skills`, or an associated directory the user
     * granted the `skills` layer to.
     */
    editable?: boolean;
    /** True when a higher-priority layer overrides this skill with the same name. */
    shadowed?: boolean;
    /** The layer and file that shadow this skill. */
    shadowedBy?: ShadowedBy;
}

/**
 * Why a skill file failed to load, or loaded but is malformed or shadowed.
 *
 * The first five mirror pi-agent-core's `SkillDiagnosticCode` exactly (it does
 * not export a wire-safe copy). The rest are taco-added:
 *  - `duplicate_name`: pi's loader does not dedupe, so same-name collisions
 *    across the five search dirs are detected by `dedupeSkillsByName` and have
 *    no pi counterpart.
 *  - the `runAs` / `inlineOnly` / `allowedTools` / `whenToUse` codes: pi
 *    ignores these taco-private frontmatter keys entirely, so a bad value
 *    loads cleanly and only surfaces at call time. taco re-parses frontmatter
 *    at load (see checkSkillFrontmatter) and reports them here.
 */
export type SkillDiagnosticCode =
    | "file_info_failed"
    | "list_failed"
    | "read_failed"
    | "parse_failed"
    | "invalid_metadata"
    | "duplicate_name"
    | "unknown_run_as"
    | "invalid_inline_only"
    | "inline_only_conflict"
    | "invalid_allowed_tools"
    | "empty_allowed_tools"
    | "invalid_when_to_use";

/** One skill load-time warning, surfaced through `skills.list`. */
export interface SkillDiagnosticEntry {
    code: SkillDiagnosticCode;
    message: string;
    /** Absolute path of the offending file or directory. */
    path: string;
    /** Which search root it came from. Absent when taco synthesized the entry. */
    source?: "builtin" | "user";
    /** Set on `duplicate_name`: the colliding skill name. */
    skillName?: string;
    /** Set on `duplicate_name`: path of the entry that won, i.e. what shadowed `path`. */
    shadowedBy?: string;
}

/** `skills.list` RPC result. */
export interface SkillsListResult {
    skills: SkillEntry[];
    /**
     * Load-time warnings for files that failed to parse or were shadowed.
     * Omitted (not `[]`) when there are none.
     */
    diagnostics?: SkillDiagnosticEntry[];
    /**
     * Associated directories that carry the `skills` grant — the roots whose
     * `.taco/skills` this workspace may read and write. Omitted when there
     * are none.
     */
    associatedDirs?: string[];
}

// skills.content

/** `skills.content` RPC params — `filePath` comes from the `skills.list` result. */
export type SkillContentParams = ParamsOf<typeof skillContentSchema>;

/** `skills.content` RPC result. */
export interface SkillContentResult {
    /** The whole file, frontmatter included — what the viewer displays. */
    content: string;
    /** The parsed top-level frontmatter, using pi's YAML parser. */
    frontmatter: Record<string, unknown>;
    /** The body after the frontmatter — what the editor puts in its body field. */
    body: string;
    /** Server-resolved source layer and editor provenance. */
    layer?: LayerRef;
    editable?: boolean;
}

// skills.write / skills.delete

/** `skills.write` RPC params. */
export type SkillsWriteParams = ParamsOf<typeof skillsWriteSchema>;

/** `skills.write` RPC result — the skill was written and re-parsed cleanly. */
export interface SkillsWriteResult {
    /** The skill's path relative to its skills directory (`<name>/SKILL.md`). */
    filePath: string;
    /** Absolute path of the written SKILL.md. */
    absolutePath: string;
}

/** `skills.delete` RPC params. */
export type SkillsDeleteParams = ParamsOf<typeof skillsDeleteSchema>;

/** `skills.delete` RPC result. */
export interface SkillsDeleteResult {
    /** Absolute path of the removed skill directory. */
    absolutePath: string;
}

// agents.list / subagent.spawned

/** `agents.list` RPC params. */
export type AgentsListParams = ParamsOf<typeof agentsListSchema>;

/**
 * Engine that runs an agent. UI/config only — the model always delegates by
 * agent name and never sees this. Absent = "standard" (taco's own harness).
 */
export type AgentRuntime = "standard" | "claude-code" | "codex" | "acp";

/**
 * Codex sandbox mode for a `codex` agent — how much of the filesystem and
 * network the Codex run may touch. Mirrors the Codex SDK's `sandboxMode`.
 */
export type CodexSandboxMode = "read-only" | "workspace-write" | "danger-full-access";

/**
 * Codex approval policy for a `codex` agent — when the run must stop and ask
 * before acting. Mirrors the Codex SDK's `approvalPolicy`; deliberately NOT
 * named after Claude Code's `permissionMode`, whose semantics differ.
 */
export type CodexApprovalPolicy = "untrusted" | "on-failure" | "on-request" | "never";

/**
 * `codex`-only engine settings of an agent definition. `model` is required so
 * native resume stays reproducible; omitted sandbox/approval fields normalize
 * to Taco's read-only/never defaults. `cwd` shares the claude-code allow-list
 * (the workspace directory or one of its associated directories); omitted =
 * the calling workspace.
 */
export interface CodexAgentConfig {
    /** Absolute directory the Codex run works in. */
    cwd?: string;
    /**
     * Model override for this conversation, e.g. "gpt-6". Omitted means the
     * user's own Codex configuration decides, the same way a Claude Code
     * agent inherits the user's Claude settings.
     */
    model?: string;
    sandbox?: CodexSandboxMode;
    approvalPolicy?: CodexApprovalPolicy;
}

/**
 * taco's gate over an ACP agent's `session/request_permission` callbacks,
 * keyed by the tool-call kind the agent reports. Cooperative, not a sandbox:
 * an agent that never asks is never gated. Deliberately NOT named after the
 * Codex sandbox modes — there is no sandbox here.
 *
 * - `read-only` — allow read/search/fetch/think; deny edits, moves, deletes,
 *   shell execution and anything else.
 * - `workspace-write` — additionally allow edit/move/delete and unclassified
 *   tools (e.g. MCP-provided ones); still deny shell execution.
 * - `danger-full-access` — allow everything, including shell execution.
 */
export type AcpPermissionProfile = "read-only" | "workspace-write" | "danger-full-access";

/** MCP server handed to the ACP agent in `session/new`. Maps use record form; the runner converts to ACP's name/value arrays. */
export type AcpMcpServerConfig =
    | { type: "http"; name: string; url: string; headers?: Record<string, string> }
    | { type: "sse"; name: string; url: string; headers?: Record<string, string> }
    | { name: string; command: string; args?: string[]; env?: Record<string, string> };

/**
 * `acp`-only engine settings of an agent definition: which external command
 * to spawn per run and how to talk to it. The command must already be
 * installed and signed in — taco neither installs nor authenticates external
 * ACP agents. `cwd` shares the claude-code allow-list (the workspace
 * directory or one of its associated directories); omitted = the calling
 * workspace.
 */
export interface AcpAgentConfig {
    /** The executable to spawn, e.g. "your-agent". Resolved against PATH at run time. */
    command: string;
    args?: string[];
    env?: Record<string, string>;
    /** Absolute directory the agent runs in. */
    cwd?: string;
    /**
     * Model preference, applied via `session/set_config_option` only when the
     * agent advertises such an option; otherwise inert.
     */
    model?: string;
    /** taco's permission gate over the agent's permission requests. Absent = "read-only". */
    permissions?: AcpPermissionProfile;
    mcpServers?: AcpMcpServerConfig[];
}

/**
 * Where an editable definition lives:
 *
 *  - `global`     — `$TACO_HOME/agents` / `$TACO_HOME/skills` (every workspace sees it)
 *  - `workspace`  — the workspace's own `.taco/agents` / `.taco/skills`
 *  - `associated` — an associated directory's `.taco/agents` / `.taco/skills`,
 *                   usable because the user granted that directory the layer
 *
 * Read-only sources (`~/.claude/agents`, builtins) have none.
 */
export type AgentScope = Exclude<ConfigurationLayer, "builtin">;

/** Read-only source selection; builtins are never editable scopes. */
export type CatalogScope = ConfigurationLayer;

/**
 * Claude Code permission mode of a `claude-code` agent. `inherit` = pass none
 * and let Claude Code pick its own. Absent = "auto".
 */
export type ClaudeCodePermissionMode =
    | "auto"
    | "default"
    | "acceptEdits"
    | "plan"
    | "dontAsk"
    | "bypassPermissions"
    | "inherit";

/** Available agent type entry. */
export interface AgentEntry {
    agentType: string;
    description: string;
    whenToUse?: string;
    /** Context mode from the definition's frontmatter; absent = "independent". */
    context?: "independent" | "fork";
    /** Engine from the definition's frontmatter; absent = "standard". UI-only, never model-visible. */
    runtime?: AgentRuntime;
    /**
     * The configuration layer that supplied this definition. Absent for
     * compatibility imports (~/.claude/agents, ~/.pi/agents), which live
     * outside every configuration layer.
     */
    layer?: LayerRef;
    /** Where the definition lives on disk. Layer identity comes from `layer`. */
    filePath?: string;
    /** Whether `agents.write` / `agents.delete` may modify this definition. */
    editable: boolean;
    /** True when a higher-priority layer overrides this agent with the same name. */
    shadowed?: boolean;
    /** The layer and file that shadow this agent. */
    shadowedBy?: ShadowedBy;
}

/** `agents.list` RPC result. */
export interface AgentsListResult {
    agents: AgentEntry[];
    /**
     * Directories a claude-code agent may be fixed to from this workspace: the
     * workspace's own directory first (the default), then its associated
     * directories.
     */
    cwdChoices?: string[];
    /**
     * Associated directories that carry the `agents` grant — the roots whose
     * `.taco/agents` this workspace may read and write.
     *
     * Distinct from `cwdChoices`: that list is where a claude-code agent may
     * *run*, this one is where a definition may be *stored*.
     */
    associatedDirs?: string[];
}

/** `agents.content` RPC params — only `agentType` is required. */
export type AgentsContentParams = ParamsOf<typeof agentsContentSchema>;

/** `agents.content` RPC result — the agent's system prompt (md body, frontmatter stripped). */
export interface AgentsContentResult {
    agentType: string;
    systemPrompt: string;
    description: string;
    whenToUse?: string;
    /** Context mode from the definition's frontmatter; absent = "independent". */
    context?: "independent" | "fork";
    runtime?: AgentRuntime;
    maxTurns?: number;
    /**
     * Wall-clock budget for a background spawn, in minutes. Absent = derived
     * from the turn budget rather than fixed.
     */
    timeoutMinutes?: number;
    /** Tool names from frontmatter; absent = default toolset (Claude Code's preset for `claude-code`). */
    tools?: string[];
    /** `claude-code` only. */
    permissionMode?: ClaudeCodePermissionMode;
    /** `claude-code` only: the directory it runs in. Absent = the calling workspace's directory. */
    cwd?: string;
    /** `codex` only: engine-specific settings from the definition's `codex:` frontmatter block. */
    codex?: CodexAgentConfig;
    /** `acp` only: engine-specific settings from the definition's `acp:` frontmatter block. */
    acp?: AcpAgentConfig;
    /** The configuration layer the definition was read from. */
    layer?: LayerRef;
    editable: boolean;
}

/**
 * `agents.write` RPC params — create or overwrite one agent definition as
 * `<agentType>.md` in the directory `layer` names.
 */
export type AgentsWriteParams = ParamsOf<typeof agentsWriteSchema>;

export interface AgentsWriteResult {
    ok: true;
}

/** `agents.delete` RPC params — only editable (global or workspace scope) definitions. */
export type AgentsDeleteParams = ParamsOf<typeof agentsDeleteSchema>;

export interface AgentsDeleteResult {
    ok: true;
}

/** `agents.runtimeStatus` RPC params — process-scoped; only the Codex runtime is queryable. */
export type AgentsRuntimeStatusParams = ParamsOf<typeof agentsRuntimeStatusSchema>;

/**
 * `agents.runtimeStatus` RPC result — installation/authentication facts about
 * the managed Codex runtime. Reported without executing a paid model turn:
 * version comes from the resolved SDK package, auth from `codex login status`
 * when the managed binary resolves, else "unknown".
 */
export interface AgentsRuntimeStatusResult {
    runtime: "codex";
    /** Whether the pinned managed SDK resolves in this installation. */
    installed: boolean;
    /** Installed managed SDK version (e.g. "0.167.2"). Absent when not installed. */
    version?: string;
    /** Managed CLI sign-in state; "unknown" when it cannot be determined safely. */
    auth: "signed-in" | "signed-out" | "unknown";
    /** Exact managed CLI command to run when sign-in is required. Not a global `codex` binary. */
    loginCommand?: string;
    /**
     * Whether this process can run the in-app installer. "missing" means the
     * desktop must show the terminal command instead of a button that cannot
     * succeed.
     */
    installer?: "available" | "missing";
    /** Exact npm command for a terminal that has npm. Present even when the in-app installer cannot run. */
    installCommand?: string;
    /** Model the user's Codex config selects; absent when Codex picks it at run time. */
    model?: string;
    /** Provider the user's Codex config selects (e.g. "openai", or a custom one). */
    provider?: string;
}

/**
 * `agents.installRuntime` RPC params — process-scoped. Deliberately names no
 * package or version: the sidecar installs exactly the pinned managed SDK and
 * never accepts an arbitrary specifier from a caller.
 */
export type AgentsInstallRuntimeParams = ParamsOf<typeof agentsInstallRuntimeSchema>;

/** `agents.installRuntime` RPC result — the runtime is installed at this version. */
export interface AgentsInstallRuntimeResult {
    runtime: "codex";
    ok: true;
    /** Version of the SDK just installed (e.g. "0.167.2"). */
    version: string;
}

/** `subagent.spawned` push params. */
export interface SubagentSpawnedPayload {
    parentSessionId: SessionId;
    parentToolCallId: string;
    subSessionId: SessionId;
    agentType: string;
    runId?: string;
    /** Epoch millis the child session run was started. */
    startedAt: number;
}

/** An existing child starts another execution under its original spawn owner. */
export type SubagentStartedPayload = Static<typeof subagentStartedSchema>;

/**
 * `subagent.settled` push params — a `background: true` subagent reached a
 * terminal state.
 *
 * Needed because a background spawn's `tool_call_end` fires at *launch*, not
 * at completion: consumers that treated that event as "the child is done"
 * (the pre-background invariant) have no other signal that it stopped.
 */
export interface SubagentSettledPayload {
    parentSessionId: SessionId;
    parentToolCallId: string;
    subSessionId: SessionId;
    agentType: string;
    /**
     * `aborted` — the run was stopped deliberately (user stop via the panel /
     * `agentAbort`, or its own wall-clock timeout), which is not a failure.
     */
    outcome: "completed" | "error" | "aborted";
    runId?: string;
    /** Epoch millis the run began. */
    startedAt: number;
    /** Epoch millis the run reached its terminal state. */
    settledAt: number;
}

/**
 * Run timing persisted on subagent tool details so history replay can show a
 * duration after the live push frames are gone.
 */
export interface SubagentToolTiming {
    startedAt?: number;
    settledAt?: number;
}

/**
 * Shape of the `details` field on the `agent` tool's **final** result.
 *
 * Discriminated by `status`:
 *  - `"completed"` — the subagent ran to completion (or failed) synchronously,
 *    and `content` carries its final answer. `subSessionId` is absent when the
 *    spawn failed before a child session existed (e.g. unknown agentType) —
 *    consumers must treat it as optional rather than assuming a string is
 *    always present.
 *  - `"launched"` — `background: true` was requested; the child session was
 *    created and is running, but `content` is a receipt, not an answer. The
 *    real result arrives later as an injected message in the parent session
 *    (see `subagentDelivery.ts`), not through this tool result.
 *
 * A final result never carries `turns`: that field belongs to
 * {@link SubagentProgressDetails} and its absence here is what lets a consumer
 * tell a finished card from a running one.
 */
export type AgentToolDetails = SubagentToolTiming &
    (
        | { status: "completed"; subSessionId?: SessionId; agentType: string }
        | { status: "launched"; subSessionId: SessionId; agentType: string }
        | { status: "aborted"; subSessionId: SessionId; agentType: string }
        | {
              status: "error";
              agentType: string;
              subSessionId?: SessionId;
              /** Startup failed before this attempt submitted a prompt to the child. */
              failurePhase?: "create_session" | "prepare_attach" | "attach";
          }
    );

/**
 * Shape of the `details` field on a subagent tool's **live progress** update
 * (`agent`, `chatToAgent`, and subagent-mode `skill` all publish this).
 *
 * Deliberately separate from {@link AgentToolDetails}: progress and final
 * results travel the same tool card but mean different things, and only
 * progress has a turn counter. Structural compatibility is intentional — the
 * desktop overwrites the card's details on each update, so a progress frame
 * must still satisfy whatever the final shape's consumers read.
 */
export interface SubagentProgressDetails {
    subSessionId: SessionId;
    /** `explorer` / `reviewer` for the agent tool; `skill:<name>` for a skill subagent. */
    agentType: string;
    /** Completed turns so far. Absent on the first (pre-run) update. */
    turns?: number;
}

/**
 * A message receipt; only terminal statuses describe the run's outcome.
 *
 * `effectiveDelivery` reports what the runtime actually did with the message:
 *  - `steer` / `followUp` — the engine accepted the input mid-conversation /
 *    for the next run of the same conversation.
 *  - `nextTurn` — the engine cannot take input mid-run; the message applies
 *    after the current run (Claude Code).
 *  - `queued` — the message was admitted to the child's durable inbox and
 *    starts its own run only after the current one settles (Codex). A queued
 *    receipt omits `runId` until that run starts; `messageId` remains the
 *    durable admission identity either way.
 */
export interface ChatToAgentToolDetails extends SubagentToolTiming {
    subSessionId: SessionId;
    messageId: string;
    status: "queued" | "started" | "completed" | "error" | "aborted";
    effectiveDelivery: "steer" | "followUp" | "nextTurn" | "queued";
    runId?: string;
    resultPath?: string;
}

/** A communicable session instance, without its conversation or runtime internals. */
export interface AgentSessionDescriptor {
    subSessionId: SessionId;
    agentType: string;
    description?: string;
    status: "running" | "idle" | "preparing" | "settling";
    canResume: boolean;
    delivery: "steer" | "nextTurn" | "queued";
}

// askUser tool

/** One option. */
export interface QuestionOption {
    label: string;
    description: string;
    preview?: string;
}

/** One question. */
export interface AskUserQuestion {
    question: string;
    header: string;
    options: QuestionOption[];
    multiSelect: boolean;
}

/** `askUser` tool params. */
export interface AskUserParams {
    questions: AskUserQuestion[];
    /**
     * question text → chosen answer.
     * Single-select: label string. Multi-select: label array.
     * Arrays tolerate labels containing commas / special characters, which
     * CSV-joining would mangle.
     */
    answers?: Record<string, string | string[]>;
    annotations?: Record<string, { preview?: string; notes?: string }>;
    metadata?: { source?: string };
}

/** `askUser` tool result.details shape. */
export interface AskUserToolDetails {
    questions?: AskUserQuestion[];
    answers?: Record<string, string | string[]>;
    waiting?: boolean;
}

/**
 * `session.submitAnswers` RPC params — the client hands the askUser
 * answers directly to the sidecar, which constructs the
 * `<ask_user_context>` tag and injects it into the user message. Clients
 * no longer need to know the wire format of that tag. `toolCallId`
 * verifies the askUser call is still in the waiting state.
 */
export type SubmitAnswersParams = ParamsOf<typeof sessionSubmitAnswersSchema>;
