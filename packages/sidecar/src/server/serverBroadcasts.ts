/**
 * Process-level and workspace-fanout push broadcasts owned by `SidecarServer`.
 *
 * Centralizes non-IM workspace fan-out, debounced IM conversation-activity
 * refreshes, and asynchronous memory-consumer notification resolution so
 * `SidecarServer` stays focused on lifecycle and subsystem wiring.
 */

import {
    BOT_CWD_PREFIX,
    type BotChannelBindingsUpdatedParams,
    type BotGroupMemberStatusParams,
    type BotGroupMessagePushParams,
    type BotGroupUpdatedParams,
    type BotStatusParams,
    type BotsUpdatedParams,
    type ChannelStatusEntry,
    IM_CWD_PREFIX,
    type PushMethodName,
    PushMethods,
    type PushParams,
    WORKSPACE_ANY,
} from "@taco-ai/protocol";
import { createLogger } from "../lib/logger.ts";
import { workspaceKey } from "../memory/local/store.ts";
import { resolveMemoryRoot } from "../workspace/memoryRoot.ts";
import { makePushFrame } from "./push.ts";
import type { WorkspacePush } from "./workspacePush.ts";
import type { WorkspaceRegistry } from "./workspaceRegistry.ts";

const log = createLogger("sidecar");

const CONVERSATION_ACTIVITY_DEBOUNCE_MS = 100;

export interface ServerBroadcastsDeps {
    readonly workspaces: WorkspaceRegistry;
    readonly workspacePush: WorkspacePush;
    readonly managedGlobalMemoryRoots: () => string[];
}

export class ServerBroadcasts {
    private conversationActivityTimer: ReturnType<typeof setTimeout> | undefined;

    constructor(private readonly deps: ServerBroadcastsDeps) {}

    /** Notifications never change the result of an already committed memory write. */
    memoryChanged(dirKey?: string): void {
        void this.notifyMemoryConsumers(dirKey).catch((error) =>
            log.warn("memory notification failed", error),
        );
    }

    /** Fans a channel binding transition out to every local workspace. */
    channelStatus(channel: ChannelStatusEntry): void {
        this.emitLocalWorkspaces(PushMethods.ChannelStatusChanged, { channel });
    }

    /** One process-wide refresh reaches clients even with no local runtime. */
    conversationsChanged(): void {
        this.clearConversationActivityTimer();
        const frame = makePushFrame({
            method: PushMethods.ConversationsChanged,
            workspace: WORKSPACE_ANY,
            params: {},
        });
        void this.deps.workspacePush
            .sendToClients(frame)
            .catch((error) => log.warn("conversation refresh failed", error));
    }

    /** Coalesce bursty IM inbound activity inside a bounded 100ms window. */
    scheduleConversationsChanged(): void {
        if (this.conversationActivityTimer !== undefined) return;
        this.conversationActivityTimer = setTimeout(() => {
            this.conversationActivityTimer = undefined;
            this.conversationsChanged();
        }, CONVERSATION_ACTIVITY_DEBOUNCE_MS);
        this.conversationActivityTimer.unref?.();
    }

    modelsChanged(): void {
        // Workspace-dimensioned push (no session) — IM workspaces don't render a model picker.
        this.emitNonImWorkspaces(PushMethods.ModelsChanged, {});
    }

    imPolicyChanged(channelId: string): void {
        // Local workspaces host the Channels pane where the policy editor lives.
        this.emitLocalWorkspaces(PushMethods.ImPolicyChanged, { channelId });
    }

    /** Process-wide notification emitted whenever a bot is created, updated, or deleted. */
    botsUpdated(params: BotsUpdatedParams): void {
        this.emitProcessPush(PushMethods.BotsUpdated, params, "bots.updated");
    }

    /** Process-wide notification emitted when a bot's aggregate live state changes. */
    botStatus(params: BotStatusParams): void {
        this.emitProcessPush(PushMethods.BotStatus, params, "bots.status");
    }

    botChannelBindingsUpdated(params: BotChannelBindingsUpdatedParams): void {
        this.emitProcessPush(PushMethods.BotChannelBindingsUpdated, params, "botChannels.updated");
    }

    botGroupUpdated(params: BotGroupUpdatedParams): void {
        this.emitProcessPush(PushMethods.BotGroupUpdated, params, "botGroups.updated");
    }

    botGroupMessage(params: BotGroupMessagePushParams): void {
        this.emitProcessPush(PushMethods.BotGroupMessage, params, "botGroups.message");
    }

    botGroupMemberStatus(params: BotGroupMemberStatusParams): void {
        this.emitProcessPush(PushMethods.BotGroupMemberStatus, params, "botGroups.memberStatus");
    }

    private emitProcessPush(
        method: (typeof PushMethods)[keyof typeof PushMethods],
        params: unknown,
        label: string,
    ): void {
        const frame = makePushFrame({
            method,
            workspace: WORKSPACE_ANY,
            params,
        });
        void this.deps.workspacePush
            .sendToClients(frame)
            .catch((error) => log.warn(`${label} broadcast failed`, error));
    }

    /** Cancel any pending debounced activity timer during server shutdown. */
    stop(): void {
        this.clearConversationActivityTimer();
    }

    private clearConversationActivityTimer(): void {
        if (this.conversationActivityTimer !== undefined) {
            clearTimeout(this.conversationActivityTimer);
            this.conversationActivityTimer = undefined;
        }
    }

    private emitLocalWorkspaces<M extends PushMethodName>(method: M, params: PushParams<M>): void {
        for (const cwd of this.deps.workspaces.keys()) {
            if (cwd.startsWith(IM_CWD_PREFIX) || cwd.startsWith(BOT_CWD_PREFIX)) continue;
            this.deps.workspacePush.emit(method, cwd, undefined, params);
        }
    }

    private emitNonImWorkspaces<M extends PushMethodName>(method: M, params: PushParams<M>): void {
        for (const cwd of this.deps.workspaces.keys()) {
            if (cwd.startsWith(IM_CWD_PREFIX)) continue;
            this.deps.workspacePush.emit(method, cwd, undefined, params);
        }
    }

    private async notifyMemoryConsumers(dirKey?: string): Promise<void> {
        await Promise.all(
            this.deps.workspaces.list().map(async (workspace) => {
                if (
                    dirKey !== undefined &&
                    workspaceKey(workspace.resourceOwners.memory) !== dirKey
                ) {
                    if (workspace.scope.kind !== "im" && workspace.scope.kind !== "bot") return;
                    const roots = () => [
                        ...workspace.associatedRoots(),
                        ...(workspace.inheritsManagedGlobalMemory()
                            ? this.deps.managedGlobalMemoryRoots()
                            : []),
                    ];
                    const candidates = roots();
                    const owners = await Promise.all(candidates.map(resolveMemoryRoot));
                    const current = new Set(roots());
                    if (
                        !owners.some(
                            (owner, index) =>
                                current.has(candidates[index]) && workspaceKey(owner) === dirKey,
                        )
                    )
                        return;
                }
                if (this.deps.workspaces.get(workspace.workspaceKey) === workspace) {
                    this.deps.workspacePush.emit(
                        PushMethods.MemoryChanged,
                        workspace.workspaceKey,
                        undefined,
                        {},
                    );
                }
            }),
        );
    }
}
