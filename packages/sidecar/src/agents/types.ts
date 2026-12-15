/**
 * Subagent definition and spawn context types.
 * AgentDefinition is parsed from md frontmatter by loadAgents.
 * SubagentSpawnContext is the narrow interface WorkspaceRuntime injects into the agent tool.
 */

import type { AgentToolDetails, SessionId } from "@taco-ai/protocol";
import type { AgentHarnessToolUpdateCallback } from "../runtime/pi/types.ts";

/**
 * Progress sink forwarded from a tool down to the subagent runner.
 *
 * Typed over `never`, not over a payload type: pi types a tool's updates as
 * carrying that tool's own result details, but the subagent-backed tools
 * (`agent`, `chatToAgent`, and subagent-mode `skill`) share one
 * payload shape, which is not assignable to each tool's own details type.
 * Contravariance makes every tool callback assignable to this sink; the runner
 * asserts the payload it publishes (see subagentRunner).
 */
export type SubagentProgressSink = AgentHarnessToolUpdateCallback<never>;

/**
 * How a subagent receives context from its parent session.
 *
 * - `independent` — a fresh session with no parent history. The default, and
 *   the only behavior before fork support. Correct for `explorer` /
 *   `verification`, whose value is a clean view uncolored by the parent's
 *   assumptions.
 * - `fork` — the subagent additionally sees a transcript of the parent
 *   conversation up to the fork point. Correct for roles that must judge a
 *   result against the intent that was discussed (e.g. `reviewer`).
 *
 * Fork passes context, not authority: the child's toolset, permissions, plan
 * state, and task store are all still built fresh for the child session.
 */
export type SubagentContextMode = "independent" | "fork";

/**
 * Which engine runs a subagent. Never model-visible: the model picks an agent
 * by name and the spawner dispatches on the definition's runtime.
 *
 * - `standard` — taco's own harness. The default when frontmatter omits it.
 * - `claude-code` — the whole run is delegated to the user's local Claude
 *   Code CLI through the Agent SDK: Claude Code's own tools and permission
 *   system rather than taco's, always `independent`. `chatToAgent` continues
 *   it through native resume when saved native session state is available;
 *   old display-only history without a native mapping cannot be restored.
 * - `codex` — the whole run is delegated to the Codex SDK (a pinned,
 *   lazily installed `@openai/codex-sdk`). Optional at runtime: a missing
 *   SDK surfaces an install/recovery path instead of a replacement session.
 *   `chatToAgent` input sent while a Codex run is active is queued durably
 *   and drained after the current turn settles — never a second concurrent
 *   SDK run on the same native thread.
 * - `acp` — the run is delegated to an external command that speaks Agent
 *   Client Protocol over stdio, spawned per run. taco gates it only through
 *   `session/request_permission` callbacks (see {@link AcpPermissionProfile})
 *   and its own fs handlers — a cooperative boundary, not a sandbox.
 *   Definitions are restricted to the global `$TACO_HOME/agents` scope: the
 *   command is arbitrary, so a workspace-cloned file must not be able to
 *   name one. `chatToAgent` continues it through `session/load` when the
 *   agent advertises `loadSession` and the native mapping was saved.
 */
export type SubagentRuntime = "standard" | "claude-code" | "codex" | "acp";

/** Codex sandbox mode; mirrors the Codex SDK's `sandboxMode`. */
export type CodexSandboxMode = "read-only" | "workspace-write" | "danger-full-access";

/**
 * Codex approval policy; mirrors the Codex SDK's `approvalPolicy`. Deliberately
 * separate from {@link ClaudeCodePermissionMode} — the semantics differ.
 */
export type CodexApprovalPolicy = "untrusted" | "on-failure" | "on-request" | "never";

/**
 * `codex`-only engine settings parsed from the definition's `codex:`
 * frontmatter block. `model` is optional — omitted means the user's own
 * Codex configuration decides; omitted sandbox/approval fields are
 * normalized to read-only/never before the first run and persisted for resume.
 */
export interface CodexAgentConfig {
    /**
     * Absolute directory the Codex run works in; the spawner rejects paths
     * outside the workspace/associated set. Omitted = the workspace's
     * execution cwd at spawn time.
     */
    cwd?: string;
    /** Model fixed for this native conversation, e.g. "gpt-6". */
    model?: string;
    sandbox?: CodexSandboxMode;
    approvalPolicy?: CodexApprovalPolicy;
}

/**
 * taco's gate over an ACP agent's `session/request_permission` callbacks,
 * keyed by the reported tool-call kind. Cooperative, not a sandbox: an agent
 * that never asks is never gated.
 *
 * - `read-only` (default) — allow read/search/fetch/think; deny everything
 *   else, including shell execution and unclassified tools.
 * - `workspace-write` — additionally allow edit/move/delete and unclassified
 *   tools (e.g. MCP-provided ones); still deny shell execution.
 * - `danger-full-access` — allow everything, including shell execution.
 */
export type AcpPermissionProfile = "read-only" | "workspace-write" | "danger-full-access";

/**
 * MCP server handed to the ACP agent in `session/new`. Records stay in
 * YAML-friendly map form; the runner converts env/headers to ACP's
 * name/value arrays.
 */
export type AcpMcpServerConfig =
    | { type: "http"; name: string; url: string; headers?: Record<string, string> }
    | { type: "sse"; name: string; url: string; headers?: Record<string, string> }
    | { name: string; command: string; args?: string[]; env?: Record<string, string> };

/**
 * `acp`-only engine settings parsed from the definition's `acp:` frontmatter
 * block: which external command to spawn per run and how to reach it. The
 * command must already be installed and signed in — taco neither installs
 * nor authenticates external ACP agents. Omitted permissions normalize to
 * read-only before the first run and persist for resume.
 */
export interface AcpAgentConfig {
    /** Executable to spawn, resolved against PATH at run time, e.g. "your-agent". */
    command: string;
    args?: string[];
    env?: Record<string, string>;
    /**
     * Absolute directory the agent runs in; the spawner rejects paths
     * outside the workspace/associated set. Omitted = the workspace's
     * execution cwd at spawn time.
     */
    cwd?: string;
    /**
     * Model preference, applied via `session/set_config_option` only when the
     * agent advertises a model option; inert otherwise.
     */
    model?: string;
    permissions?: AcpPermissionProfile;
    mcpServers?: AcpMcpServerConfig[];
}

/**
 * Claude Code permission mode for a `claude-code` agent. `inherit` passes no
 * mode, so Claude Code picks its own (the user's `permissions.defaultMode`,
 * else its default). Omitted in frontmatter = `auto`.
 */
export type ClaudeCodePermissionMode =
    | "auto"
    | "default"
    | "acceptEdits"
    | "plan"
    | "dontAsk"
    | "bypassPermissions"
    | "inherit";

/** Runtime assumed when a definition does not name one. */
export const DEFAULT_SUBAGENT_RUNTIME: SubagentRuntime = "standard";

/** A single example conversation turn injected ahead of the profile body. */
export interface AgentFewShot {
    /** The example user message. */
    readonly user: string;
    /** The example assistant message — must demonstrate the contract the
     *  profile is supposed to enforce (e.g. cite, return-only-text). */
    readonly assistant: string;
}

export interface AgentDefinition {
    agentType: string;
    description: string;
    whenToUse?: string;
    /** md body — used as the subagent's system prompt base */
    systemPrompt: string;
    /**
     * Tool whitelist; undefined = inherit all parent tools (agent still removed
     * by depth recursion guard). For `claude-code` the names are Claude Code's
     * own, and undefined = its full default toolset.
     */
    tools?: string[];
    maxTurns?: number;
    /**
     * Wall-clock budget for a `background: true` spawn of this agent type, in
     * minutes. Ignored for synchronous spawns — those are already bounded by
     * the parent turn. Defaults to the turn budget scaled by a per-turn
     * allowance (see `backgroundTimeoutMs` in `backgroundSubagentCoordinator.ts`) when omitted.
     */
    timeoutMinutes?: number;
    /**
     * Context mode for this agent type. Omitted in frontmatter = "independent".
     * The `agent` tool's `context` param overrides this per-spawn.
     */
    context?: SubagentContextMode;
    /** Engine for this agent type. Omitted in frontmatter = "standard". */
    runtime?: SubagentRuntime;
    /** `claude-code` only; ignored for other runtimes. Omitted = "auto". */
    permissionMode?: ClaudeCodePermissionMode;
    /**
     * `claude-code` only: absolute directory the CLI runs in. Omitted (every
     * definition saved before this field existed) = the workspace's execution
     * cwd at spawn time.
     */
    cwd?: string;
    /** `codex` only: engine-specific settings from the `codex:` frontmatter block. */
    codex?: CodexAgentConfig;
    /** `acp` only: engine-specific settings from the `acp:` frontmatter block. */
    acp?: AcpAgentConfig;
    /** Optional in-context examples. Injected into the child's system prompt
     *  ahead of `systemPrompt` (md body) so the examples establish tone and
     *  contract before the role body takes over. Keep total length under a
     *  few hundred tokens — these ship in every subagent prompt. */
    fewShots?: ReadonlyArray<AgentFewShot>;
    source: "builtin" | "user";
    filePath: string;
}

/** Narrow interface WorkspaceRuntime injects into the agent tool. */
export interface SubagentSpawnContext {
    /** `subSessionId` is absent when the spawn failed before a child session existed. */
    spawn(args: {
        parentToolCallId: string;
        agentType: string;
        prompt: string;
        /**
         * The caller's short task summary. Used only on the background path, to
         * label the completion notice — by the time that notice arrives the
         * conversation may have moved on, and compaction may have collapsed the
         * tool call that would otherwise say what the subagent was for.
         */
        description?: string;
        /** Overrides the agent definition's `context` default when present. */
        context?: SubagentContextMode;
        /**
         * Run the child without blocking this call. Defaults to `false`
         * (today's behavior: await the child to completion). When `true`,
         * `spawn` resolves as soon as the child session exists — `resultText`
         * is empty and the real result is delivered later as an injected
         * message in the parent session (see `subagentDelivery.ts`). The
         * `signal` passed in this case is NOT used to cancel the child; the
         * child gets its own timeout-driven `AbortController` instead, since
         * a background run must outlive the parent turn that launched it.
         */
        background?: boolean;
        signal?: AbortSignal;
        /** Tool progress sink — forwarded from the calling tool's own `onUpdate`. */
        onUpdate?: SubagentProgressSink;
    }): Promise<{
        subSessionId?: SessionId;
        resultText: string;
        isError: boolean;
        /** A deliberate interruption; distinct from a failed run. */
        aborted?: boolean;
        failurePhase?: Extract<AgentToolDetails, { status: "error" }>["failurePhase"];
        /** Echoes the effective `background` mode so the tool layer knows which `AgentToolDetails` variant to report. */
        background?: boolean;
        /**
         * Where a background spawn's result will be written. Present only for a
         * launched background spawn, and known before the child produces
         * anything — the receipt carries it so the model can recover the result
         * by reading the file if the completion notice never arrives.
         */
        resultPath?: string;
    }>;
    /**
     * Stop a running subagent by `subSessionId` without aborting the parent
     * turn. Implementations restrict this to the calling session's own
     * children. `stopped: false` means it already settled (or the id is not a
     * running child of this session). The stop is asynchronous — the outcome
     * reaches the subagent's own call through the normal settle path.
     */
    abortSubagent(args: { subSessionId: SessionId }): { stopped: boolean };
}
