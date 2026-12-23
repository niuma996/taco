/**
 * @taco-ai/shared — RPC method names and the fast-method set.
 *
 * The method names come from the contract table in `@taco-ai/protocol`,
 * which is the single source of truth for every wire method: its name, its
 * params type, its result type and its client routing scope. This module
 * re-exports the names so existing importers keep working, and adds the
 * timeout policy that is a client concern rather than a wire contract.
 */

export { RPC, type RpcMethodName } from "@taco-ai/protocol";

import { RPC } from "@taco-ai/protocol";

/**
 * FAST_RPC_METHODS — read-only RPCs that must answer promptly from disk/memory/bounded local git (wedged daemon should fail fast for retry rather than hang sidebar under huge prompt ceiling).
 * Excludes model/network-bound calls (session.prompt/compact/submitAnswers, providers.listModels, bind/verify human waits), potentially unbounded steers/followUps, and mutations (timeout ambiguous).
 */
export const FAST_RPC_METHODS: ReadonlySet<string> = new Set<string>([
    RPC.workspaceList,
    RPC.gitInspect,
    RPC.worktreeList,
    RPC.workspaceAssociationsGet,
    RPC.workspaceAssociationsResolve,
    RPC.sessionList,
    RPC.sessionHistory,
    RPC.sessionEventsGet,
    RPC.sessionSnapshotGet,
    RPC.sessionTasksGet,
    RPC.sessionTaskHistoryGet,
    RPC.sessionPlanStateGet,
    RPC.sessionListModels,
    RPC.sessionContextInfo,
    RPC.providersList,
    RPC.providersRevealKey,
    RPC.settingsGet,
    RPC.extensionsStatus,
    RPC.channelsList,
    RPC.channelsListConversations,
    RPC.botsList,
    RPC.botsGet,
    RPC.botChannelsListBindings,
    RPC.botGroupsList,
    RPC.botGroupsGet,
    RPC.botGroupsHistory,
    RPC.botTemplatesList,
    RPC.imPolicyGet,
    RPC.toolsList,
    RPC.agentsList,
    RPC.agentsContent,
    RPC.skillsList,
    RPC.skillContent,
    RPC.checkpointsList,
    RPC.memoryList,
    RPC.mcpListServers,
    RPC.mcpGetConfig,
]);

/**
 * Ceiling for `FAST_RPC_METHODS`. 15s is far above any healthy local read
 * (measured: a 31MB / 262-file session store answers `session.list` in
 * milliseconds) while still leaving room for a loaded machine mid-cold-start,
 * where the daemon may be competing with the app's own startup for CPU.
 */
export const FAST_RPC_TIMEOUT_MS = 15_000;

/**
 * Methods whose response legitimately spans an entire agent turn (tool calls,
 * subagents, human approval waits) and therefore must not be cut off by a
 * fixed wall-clock client RPC timeout.
 *
 * Transport liveness is enforced by sidecar exit/disconnect rejection
 * (`rejectAllPending`) and server-side turn budgets; callers passing an
 * explicit `rpcTimeoutMs` still override this for bounded tests.
 */
export const UNBOUNDED_RPC_METHODS: ReadonlySet<string> = new Set<string>([RPC.sessionPrompt]);
