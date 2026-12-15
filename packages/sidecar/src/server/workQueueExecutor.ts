/**
 * Work-queue execution & recovery adapter: translates persisted `WorkQueueEntry`
 * items (scheduled fires and IM inbound turns) into internal RPC calls with
 * media staging, inbound message metadata, and artifact-origin context.
 */

import {
    type AgentMessage,
    asSessionId,
    asWorkspaceId,
    createRpcRequest,
    ErrorCodes,
    parseBotCwd,
    parseImCwd,
    RPC,
    type RpcCall,
} from "@taco-ai/protocol";
import { withArtifactOrigin } from "../artifacts/artifactOrigin.ts";
import { withBotTurnGovernance } from "../bots/botTurnContext.ts";
import { stageMedia, withUndeliveredNote } from "../channels/ingress.ts";
import { withInboundMessageMeta } from "../tags/messageMeta.ts";
import type { WorkQueueEntry } from "../work/workQueueTypes.ts";
import type { CommandResponse } from "./rpcTypes.ts";

export interface WorkQueueExecutorDeps {
    dispatchRpc(req: RpcCall): Promise<CommandResponse>;
}

export class WorkQueueExecutor {
    constructor(private readonly deps: WorkQueueExecutorDeps) {}

    async execute(entry: WorkQueueEntry): Promise<AgentMessage> {
        const botScope = parseBotCwd(entry.workspace);
        if (botScope) {
            return withBotTurnGovernance(
                {
                    origin: entry.kind === "inbound" ? "im-bridge" : "scheduled-job",
                    botId: botScope.botId,
                    workTracked: true,
                },
                () => this.executeEntry(entry),
            );
        }
        return this.executeEntry(entry);
    }

    private async executeEntry(entry: WorkQueueEntry): Promise<AgentMessage> {
        let createSession = entry.createSession === true;
        if (entry.kind === "scheduled" && createSession) {
            const existing = await this.deps.dispatchRpc(
                createRpcRequest(`${entry.queueId}:probe`, RPC.sessionHistory, {
                    workspace: asWorkspaceId(entry.workspace),
                    sessionId: asSessionId(entry.sessionId),
                }),
            );
            if (existing.ok) createSession = false;
            else if (existing.error.code !== ErrorCodes.NotFound)
                throw Object.assign(new Error(existing.error.message), {
                    code: existing.error.code,
                });
        }
        if (entry.kind === "scheduled" && createSession) {
            const result = await this.dispatchQueueRpc(
                createRpcRequest(entry.queueId, RPC.sessionCreate, {
                    workspace: asWorkspaceId(entry.workspace),
                    sessionId: asSessionId(entry.sessionId),
                    initialPrompt: entry.payload.text,
                }),
            );
            return this.queuedReply(result);
        }
        if (!createSession)
            await this.dispatchQueueRpc(
                createRpcRequest(`${entry.queueId}:attach`, RPC.sessionAttach, {
                    workspace: asWorkspaceId(entry.workspace),
                    sessionId: asSessionId(entry.sessionId),
                }),
            );
        let text = entry.payload.text;
        let attachments: string[] | undefined;
        if (entry.kind === "inbound") {
            const staged = await stageMedia(entry.payload.media, entry.workspace);
            text = withUndeliveredNote(text, staged);
            attachments = staged.ids;
        }
        const target = entry.deliveryTarget;
        const inboundPeerId =
            entry.kind === "inbound"
                ? (target?.peerId ?? parseImCwd(entry.workspace)?.peerId)
                : undefined;
        const dispatch = () => {
            const run = () =>
                this.dispatchQueueRpc(
                    createRpcRequest(entry.queueId, RPC.sessionPrompt, {
                        workspace: asWorkspaceId(entry.workspace),
                        sessionId: asSessionId(entry.sessionId),
                        text,
                        ...(attachments ? { attachments } : {}),
                    }),
                );
            return withInboundMessageMeta(
                entry.workspace,
                entry.sessionId,
                { sender: inboundPeerId, sentAt: entry.enqueuedAt },
                run,
            );
        };
        const result =
            entry.kind === "inbound" && target?.bindingId
                ? await withArtifactOrigin(
                      {
                          workspace: entry.workspace,
                          sessionId: entry.sessionId,
                          target: { ...target, bindingId: target.bindingId },
                      },
                      dispatch,
                  )
                : await dispatch();
        return this.queuedReply(result);
    }

    async recover(entry: WorkQueueEntry): Promise<void> {
        await this.dispatchQueueRpc(
            createRpcRequest(`${entry.queueId}:recover`, RPC.sessionAttach, {
                workspace: asWorkspaceId(entry.workspace),
                sessionId: asSessionId(entry.sessionId),
            }),
        );
    }

    private async dispatchQueueRpc(request: RpcCall): Promise<CommandResponse> {
        // The persisted operation id already supplies getResult/accept/drive
        // recovery. A commandId would additionally cache session_busy and
        // replay that transient failure instead of admitting the retry.
        const response = await this.deps.dispatchRpc(request);
        if (!response.ok)
            throw Object.assign(new Error(response.error.message), { code: response.error.code });
        return response;
    }

    private queuedReply(response: CommandResponse): AgentMessage {
        if (!response.ok) throw new Error("queue response changed after validation");
        const message = (response.result as { assistantMessage?: AgentMessage } | undefined)
            ?.assistantMessage;
        if (!message) throw new Error("queued session returned no assistant message");
        return message;
    }
}
