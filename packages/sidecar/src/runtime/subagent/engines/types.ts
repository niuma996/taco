import { realpath, stat } from "node:fs/promises";
import type { AgentSessionDescriptor, SessionId } from "@taco-ai/protocol";
import type { AgentChatArgs, AgentChatResult } from "../../../agents/agentConversationTypes.ts";
import type { AgentDefinition, SubagentRuntime } from "../../../agents/types.ts";
import { containsWorkspacePath } from "../../../workspace/pathIdentity.ts";
import type { AgentMessage } from "../../pi/types.ts";
import type { SessionRegistry } from "../../session/sessionRegistry.ts";
import type { ClaudeCodeInputHandle } from "../claudeCode/claudeCodeInput.ts";
import type { SubagentRunResult } from "../subagentRunner.ts";
import type { SubagentSessionArgs } from "../subagentTypes.ts";

export type EngineRunRequest = SubagentSessionArgs & {
    childSessionId: SessionId;
    abortController: AbortController;
};

export interface AgentEngine {
    readonly runtime: SubagentRuntime;
    readonly capabilities: {
        readonly forkContext: boolean;
        readonly delivery: "nativeQueue" | "nextTurn" | "afterRun";
        readonly workLane: boolean;
    };
    preflight(def: AgentDefinition): Promise<void>;
    run(args: EngineRunRequest): Promise<SubagentRunResult>;
}

export interface NativeEngineDeps {
    readonly registry: Pick<SessionRegistry, "withSession">;
    readonly executionCwd: () => string;
    readonly conversation: {
        setInput(id: SessionId, input: ClaudeCodeInputHandle): void;
        markRunning(id: SessionId, runId?: string): void;
        chat(callerSessionId: SessionId, args: AgentChatArgs): Promise<AgentChatResult>;
        list(callerSessionId: SessionId): Promise<AgentSessionDescriptor[]>;
    };
    /** Persist in order and push each message only after it has been appended. */
    readonly appendMessages: (childId: SessionId, messages: AgentMessage[]) => Promise<void>;
}

/** Preserve the standard-engine fallback for persisted and legacy runtime values. */
export function normalizeSubagentRuntime(runtime?: string): SubagentRuntime {
    return runtime === "claude-code" || runtime === "codex" || runtime === "acp"
        ? runtime
        : "standard";
}

export function sameSubagentRuntime(left?: string, right?: string): boolean {
    return normalizeSubagentRuntime(left) === normalizeSubagentRuntime(right);
}

/**
 * Whether an already canonicalized directory is one of the granted roots or
 * lives inside one. A root that no longer resolves is skipped, so a deleted
 * association can never widen the answer.
 */
export async function isInsideAllowedRoots(
    candidate: string,
    roots: readonly string[],
): Promise<boolean> {
    const realRoots = await Promise.all(roots.map((root) => realpath(root).catch(() => undefined)));
    return realRoots.some((root) => root !== undefined && containsWorkspacePath(root, candidate));
}

export type SubagentCommunicationToolName = "chatToAgent" | "listAgentSessions";

const COMMUNICATION_TOOL_NAMES: readonly SubagentCommunicationToolName[] = [
    "chatToAgent",
    "listAgentSessions",
];

/** Return which agent-to-agent communication tools are enabled by an engine's tool allowlist. */
export function filterCommunicationToolNames(
    configuredTools: readonly string[] | undefined,
): SubagentCommunicationToolName[] {
    return COMMUNICATION_TOOL_NAMES.filter(
        (name) =>
            configuredTools === undefined ||
            configuredTools.includes(name) ||
            configuredTools.includes(`mcp__taco__${name}`),
    );
}

/** Canonicalize and validate an external engine's working directory against granted workspace roots. */
export async function resolveAllowedEngineCwd(
    requested: string | undefined,
    fallback: string,
    allowedCwds: readonly string[],
    errors: {
        readonly notDirectory: (path: string) => string;
        readonly outsideAllowedRoots: (candidate: string) => string;
    },
): Promise<string> {
    const target = requested ?? fallback;
    const candidate = await realpath(target).catch(() => undefined);
    const isDir =
        candidate !== undefined &&
        (await stat(candidate)
            .then((entry) => entry.isDirectory())
            .catch(() => false));
    if (!isDir) {
        throw new Error(errors.notDirectory(candidate ?? target));
    }
    if (!(await isInsideAllowedRoots(candidate, allowedCwds))) {
        throw new Error(errors.outsideAllowedRoots(candidate));
    }
    return candidate;
}
