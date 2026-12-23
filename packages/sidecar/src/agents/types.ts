/**
 * Subagent definition and spawn context types.
 * AgentDefinition is parsed from md frontmatter by loadAgents.
 * SubagentSpawnContext is the narrow interface WorkspaceRuntime injects into the agent tool.
 */

import type { AgentToolDetails, SessionId } from "@taco-ai/protocol";
import type { AgentHarnessToolUpdateCallback } from "../runtime/pi/types.ts";

/**
 * SubagentProgressSink — progress sink from tool to subagent runner typed over never: agent/chatToAgent/skill-subagent share one payload shape not assignable to each tool's own details type, so contravariance over never makes all callbacks assignable (runner asserts published payload).
 */
export type SubagentProgressSink = AgentHarnessToolUpdateCallback<never>;

/**
 * SubagentContextMode: independent (fresh session, no parent history; default; clean view for explorer/verification) vs fork (includes parent transcript up to fork point for intent-aware roles like reviewer).
 * Fork passes context, not authority: child toolset, permissions, plan state, task store all built fresh.
 */
export type SubagentContextMode = "independent" | "fork";

/**
 * SubagentRuntime engine (model never sees it; model picks agent name, spawner dispatches by definition runtime):
 * standard — taco harness (default when frontmatter omits).
 * claude-code — whole run via local Claude Code CLI Agent SDK (own tools/permissions, always independent); chatToAgent native resume when native session state saved (display-only history not restorable).
 * codex — Codex SDK (pinned, lazy @openai/codex-sdk; missing SDK → install/recovery path); chatToAgent during active run queued durably and drained after turn settles (never concurrent runs on same thread).
 * acp — external stdio ACP command per run, gated only via session/request_permission and fs handlers (cooperative, not sandbox); restricted to global $TACO_HOME/agents scope (arbitrary command must not come from workspace-cloned file); chatToAgent via session/load when loadSession advertised and mapping saved.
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
 * ACP agent permission gate (session/request_permission by reported tool kind; cooperative, not sandbox). Default read-only (read/search/fetch/think; no shell/edits/unclassified); workspace-write (+edit/move/delete/unclassified, still no shell); danger-full-access (all incl shell).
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
         * background option: default false (await child to completion). When true, spawn resolves once child session exists (resultText empty; real result later as injected parent message via subagentDelivery.ts); caller signal not used to cancel child (gets own timeout AbortController so background run outlives parent turn).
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
