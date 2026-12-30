/**
 * botClusterTools — directory-scoped bot:// communication tools (botListPeers, botSendMessage, botSendToGroup, groupReadHistory, groupNoReply, botUpdateSelf, botDelegateToWorkspace, botWorkStatus, botWorkCancel).
 * Mount-time surface facts (delegatable workspace, group membership, work ledger access) from bridge omit unusable tools at registration; per-turn policies (read-only, trust origin) enforced by mutation gate/governance context, not per-turn tool hiding.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import type {
    BotGroupHandoff,
    BotGroupMessage,
    ImRoute,
    SessionId,
    SupportedLocale,
    WorktreeBase,
} from "@taco-ai/protocol";
import { Type } from "typebox";
import { currentBotTurnGovernance } from "../bots/botTurnContext.ts";
import {
    currentBotGroupTurnContext,
    markBotGroupTurnNoReply,
    mergeBotGroupTurnHandoffs,
} from "../tags/botGroupContext.ts";
import { jsonResult } from "./defineTool.ts";
import type { TacoTool } from "./index.ts";

const dmRelayDepthStore = new AsyncLocalStorage<number>();

interface BotDirectReplyTracker {
    readonly senderBotId: string;
    replied: boolean;
}

const dmReplyTrackerStore = new AsyncLocalStorage<BotDirectReplyTracker>();

/** Propagate host-enforced relay depth during a bot-to-bot direct message turn. */
export function withBotDirectRelayDepth<T>(relayDepth: number, run: () => Promise<T>): Promise<T> {
    return dmRelayDepthStore.run(relayDepth, run);
}

/** Track whether a peer-DM target explicitly called `botSendMessage` back to its sender. */
export async function withBotDirectReplyTracker<T>(
    senderBotId: string,
    run: () => Promise<T>,
): Promise<{ readonly value: T; readonly repliedToSender: boolean }> {
    const tracker: BotDirectReplyTracker = { senderBotId, replied: false };
    const value = await dmReplyTrackerStore.run(tracker, run);
    return { value, repliedToSender: tracker.replied };
}

function markDirectReplySent(toBotId: string): void {
    const tracker = dmReplyTrackerStore.getStore();
    if (tracker && tracker.senderBotId === toBotId) {
        tracker.replied = true;
    }
}

function currentRelayDepth(): number {
    return currentBotGroupTurnContext()?.relayDepth ?? dmRelayDepthStore.getStore() ?? 0;
}

/** Compact, model-facing view of one Work-ledger record. */
export interface BotWorkStatusSnapshot {
    readonly workId: string;
    readonly title?: string;
    readonly status: string;
    readonly kind?: string;
    readonly workspace?: string;
    readonly resultText?: string;
    readonly error?: string;
    readonly updatedAt?: number;
}

export interface BotClusterToolBridge {
    readonly selfBotId?: string;
    /** True when mounted in a local workspace or IM channel session (non-bot caller). */
    readonly isExternalCaller?: boolean;
    /** False when cross-group history reads are disallowed (e.g. external IM group chats). */
    allowGroupHistory?(): boolean;
    /** False when Work ledger inspection/cancel tools are disallowed (e.g. external IM group chats). */
    allowWorkTools?(): boolean;
    /** False when bot capabilities and workspace names are redacted from `botListPeers`. */
    allowPeerDetails?(): boolean;
    listPeers(): {
        readonly bots: readonly {
            readonly id: string;
            readonly name: string;
            readonly handle: string;
            readonly description: string;
            /** Live activity state when the host tracks it (idle/thinking/…). */
            readonly liveState?: string;
            /** Tool-policy summary so coordinators can route without probing. */
            readonly capabilities?: {
                readonly fsTools: string;
                readonly shell: "allow" | "deny";
                readonly subagents: "allow" | "deny";
            };
            /** Names of the local workspaces associated with this bot. */
            readonly workspaces?: readonly string[];
        }[];
        readonly groups: readonly {
            readonly id: string;
            readonly name: string;
            readonly description: string;
            readonly memberBotIds: readonly string[];
        }[];
    };
    sendDirectMessage(params: {
        toBotId: string;
        text: string;
        relayDepth: number;
        title?: string;
        waitForReply?: boolean;
        sourceSessionId?: SessionId;
        signal?: AbortSignal;
    }): Promise<{
        readonly delivered: boolean;
        readonly sessionId: string;
        readonly workId?: string;
        readonly async?: boolean;
        readonly status?: "running" | "completed" | "failed" | "cancelled";
        readonly replyText?: string;
        readonly error?: string;
        readonly relayTruncated?: boolean;
    }>;
    sendToGroup(params: {
        groupId: string;
        text: string;
        relayDepth: number;
        sourceGroupId?: string;
        sourceSessionId?: SessionId;
        uiLocale?: SupportedLocale;
    }): Promise<{
        readonly msgId: string;
        readonly groupId: string;
        readonly relayTruncated?: boolean;
    }>;
    readGroupHistory(params: { groupId: string; beforeMsgId?: string; limit?: number }): {
        readonly groupId: string;
        readonly messages: readonly BotGroupMessage[];
        readonly hasMore: boolean;
    };
    /** Update the calling bot's own profile (`description`, `agentsMd`, `name`, `avatar`). */
    updateSelf?(params: {
        readonly name?: string;
        readonly description?: string;
        readonly agentsMd?: string;
        /**
         * `replace` (default) overwrites AGENTS.md wholesale; `append` adds the
         * text at the end, which keeps small preference updates from
         * clobbering hand-written instructions.
         */
        readonly agentsMdMode?: "replace" | "append";
        readonly avatar?: string;
    }): Promise<{
        readonly id: string;
        readonly name: string;
        readonly handle: string;
        readonly description: string;
        readonly updatedAt: number;
    }>;
    /** Delegate a self-contained task to an authorized local workspace (tracked in Work). */
    delegateToWorkspace?(params: {
        readonly sourceSessionId?: SessionId;
        readonly workspace: string;
        readonly title: string;
        readonly task: string;
        readonly background?: boolean;
        readonly isolateWorktree?: boolean;
        readonly worktreeName?: string;
        readonly worktreeBase?: WorktreeBase;
        readonly signal?: AbortSignal;
    }): Promise<{
        readonly workId: string;
        readonly status:
            | "running"
            | "waiting"
            | "completed"
            | "failed"
            | "cancelled"
            | "interrupted";
        readonly workspace: string;
        readonly sessionId: SessionId;
        readonly worktreeBranch?: string;
        readonly background: boolean;
        readonly output?: string;
        readonly error?: string;
    }>;
    /** Whether outbound IM channel tools should be exposed for this bot's current policy. */
    isChannelOutboundAllowed?(): boolean;
    /** True when the bot has at least one associated local workspace to delegate into. */
    hasDelegatableWorkspaces?(): boolean;
    /** Number of groups the bot belongs to (0 hides the group tools). */
    groupCount?(): number;
    /** Read one Work-ledger record (for `botWorkStatus`). */
    getWorkStatus?(workId: string): Promise<BotWorkStatusSnapshot | undefined>;
    /** Cancel one Work-ledger record (for `botWorkCancel`). */
    cancelWork?(
        workId: string,
    ): Promise<
        | { readonly workId: string; readonly cancelled: boolean; readonly status?: string }
        | undefined
    >;
    /** List allowlisted IM channels and routes for this bot. */
    listAllowedChannelTargets?(): {
        readonly mode: "deny" | "allowlist";
        readonly allowedChannels: readonly string[];
        readonly routes: readonly (ImRoute & { readonly title?: string })[];
    };
    /** Send text to an allowlisted external IM route on behalf of this bot. */
    sendToChannel?(params: {
        readonly channelId: string;
        readonly peerId: string;
        readonly chatId: string;
        readonly text: string;
    }): Promise<{
        readonly delivered: boolean;
        readonly chunksSent: number;
        readonly status: string;
        readonly error?: string;
    }>;
}

export interface CreateBotClusterToolsOptions {
    /** Include group-only turn control tools (`groupNoReply`, `groupHandoff`). */
    readonly includeGroupTurnTools?: boolean;
}

/** Build bot cluster tools bound to one bot's directory scope. */
export function createBotClusterTools(
    bridge: BotClusterToolBridge,
    options: CreateBotClusterToolsOptions = {},
): TacoTool[] {
    const isExternal = bridge.isExternalCaller === true;
    const allowPeerDetails = bridge.allowPeerDetails?.() !== false;

    const botListPeers: TacoTool = {
        name: "botListPeers",
        label: "botListPeers",
        taco: { mutates: false },
        description: isExternal
            ? allowPeerDetails
                ? "List active bots (id, name, @handle, description, live status, capabilities) and bot groups available in this Taco instance."
                : "List active bots (id, name, @handle, description, live status) and bot groups available in this Taco instance."
            : "List active peer bots (id, name, @handle, description) and the bot groups you belong to.",
        parameters: Type.Object({}),
        execute: async () => jsonResult(bridge.listPeers()),
    };

    const botSendMessage: TacoTool = {
        name: "botSendMessage",
        label: "botSendMessage",
        taco: { mutates: true },
        description: isExternal
            ? "Send a direct message or task to a bot by botId (tracked in the Work overview). Defaults to async (`waitForReply: false`) and automatically delivers the bot's reply back to this conversation when finished; set `waitForReply: true` to block for an immediate short answer."
            : "Send a direct message or task to another bot by botId and wake it in its peer DM session (tracked in the Work overview). Prefer asynchronous dispatch (`waitForReply: false`, the default) so you stay responsive and do not block; the target bot will reply or its final summary will be delivered back when finished, and you can follow up if it takes too long. Set `waitForReply: true` only when you must block for an immediate short answer.",
        parameters: Type.Object({
            toBotId: Type.String({
                minLength: 1,
                description: "Target bot id (from botListPeers).",
            }),
            text: Type.String({ minLength: 1, description: "Message or task text to deliver." }),
            title: Type.Optional(
                Type.String({
                    minLength: 1,
                    maxLength: 80,
                    description: "Optional short task title shown in the Work overview.",
                }),
            ),
            waitForReply: Type.Optional(
                Type.Boolean({
                    description:
                        "Wait synchronously for the target bot's reply (default false). Prefer false (async) to avoid blocking.",
                }),
            ),
        }),
        execute: async (_toolCallId, rawArgs, _onUpdate, context, _invocation, piContext) => {
            const args = rawArgs as {
                toBotId: string;
                text: string;
                title?: string;
                waitForReply?: boolean;
            };
            if (bridge.selfBotId !== undefined && args.toBotId === bridge.selfBotId) {
                throw new Error("botSendMessage cannot target yourself");
            }
            const res = await bridge.sendDirectMessage({
                toBotId: args.toBotId,
                text: args.text,
                relayDepth: currentRelayDepth() + 1,
                ...(args.title !== undefined ? { title: args.title } : {}),
                ...(args.waitForReply !== undefined ? { waitForReply: args.waitForReply } : {}),
                sourceSessionId: context.sessionId,
                signal: piContext.abortSignal,
            });
            if (res.delivered) {
                markDirectReplySent(args.toBotId);
            }
            return jsonResult(res);
        },
    };

    const botSendToGroup: TacoTool = {
        name: "botSendToGroup",
        label: "botSendToGroup",
        taco: { mutates: true },
        description: isExternal
            ? "Post a message or task to a bot group (supports @handle or @all mentions in text). Group replies are automatically summarized back to this conversation when the discussion settles."
            : "Post a message to ANOTHER bot group you belong to (never the current group — your final reply posts there automatically). Supports @handle mentions in text; @all is not supported for bots.",
        parameters: Type.Object({
            groupId: Type.String({
                minLength: 1,
                description: "Target group id (from botListPeers).",
            }),
            text: Type.String({ minLength: 1, description: "Message text to post to the group." }),
        }),
        execute: async (_toolCallId, rawArgs, _onUpdate, context) => {
            const args = rawArgs as { groupId: string; text: string };
            const groupCtx = currentBotGroupTurnContext();
            if (groupCtx?.groupId === args.groupId) {
                // The turn's final assistant text is published to this group by
                // the coordinator — an explicit botSendToGroup(currentGroupId)
                // would duplicate it.
                throw new Error(
                    "botSendToGroup cannot post to the group that woke you — your final reply is published there automatically. Call groupHandoff to pass a task to another member, or call groupNoReply to stay silent.",
                );
            }
            // Cross-group forwarding resets per-group relayDepth (bounded by
            // crossGroupHops in the coordinator), whereas non-group turns (e.g.
            // peer DM) inherit `currentRelayDepth()` so `group -> DM -> group`
            // cannot launder relayDepth back to 0.
            const nextRelayDepth = groupCtx ? 0 : currentRelayDepth();
            const res = await bridge.sendToGroup({
                groupId: args.groupId,
                text: args.text,
                relayDepth: nextRelayDepth,
                ...(groupCtx ? { sourceGroupId: groupCtx.groupId } : {}),
                sourceSessionId: context.sessionId,
                ...(context.uiLocale !== undefined ? { uiLocale: context.uiLocale } : {}),
            });
            return jsonResult(res);
        },
    };

    const groupReadHistory: TacoTool = {
        name: "groupReadHistory",
        label: "groupReadHistory",
        taco: { mutates: false },
        description: isExternal
            ? "Read paginated message history from a bot group."
            : "Read paginated public history from a bot group you belong to (useful after compaction or from a DM).",
        parameters: Type.Object({
            groupId: Type.String({ minLength: 1, description: "Group id to inspect." }),
            beforeMsgId: Type.Optional(
                Type.String({
                    minLength: 1,
                    description: "Optional cursor to fetch older messages.",
                }),
            ),
            limit: Type.Optional(
                Type.Integer({
                    minimum: 1,
                    maximum: 100,
                    description: "Max messages to return (default 30).",
                }),
            ),
        }),
        execute: async (_toolCallId, rawArgs) => {
            const args = rawArgs as { groupId: string; beforeMsgId?: string; limit?: number };
            const res = bridge.readGroupHistory({
                groupId: args.groupId,
                beforeMsgId: args.beforeMsgId,
                limit: args.limit ?? 30,
            });
            return jsonResult(res);
        },
    };

    const groupNoReply: TacoTool = {
        name: "groupNoReply",
        label: "groupNoReply",
        taco: { mutates: false },
        description:
            "Signal that you intentionally choose to stay silent during a bot group turn (e.g. ambient turn with nothing to add, or a pause/acknowledgement turn where no reply is needed). Host suppresses publishing any message to the group timeline.",
        parameters: Type.Object({
            reason: Type.Optional(
                Type.String({ description: "Optional brief internal reason for staying silent." }),
            ),
        }),
        execute: async (_toolCallId, rawArgs) => {
            const args = rawArgs as { reason?: string };
            const marked = markBotGroupTurnNoReply(args.reason);
            return jsonResult({ silent: marked });
        },
    };

    const groupHandoff: TacoTool = {
        name: "groupHandoff",
        label: "groupHandoff",
        taco: { mutates: false },
        description:
            "Explicitly hand off a concrete next task to 1–2 teammate bots in the current group. Writing @handle in your reply to this group NEVER wakes another bot; only this tool schedules a follow-up bot turn in the current group. Do NOT call it merely to thank, agree, or report completion — omit it and write your reply directly to the user instead.",
        parameters: Type.Object({
            toHandles: Type.Array(Type.String({ minLength: 1 }), {
                minItems: 1,
                maxItems: 2,
                description:
                    "1–2 target teammate @handles (without @, or with leading @; @all is forbidden).",
            }),
            task: Type.String({
                minLength: 1,
                maxLength: 1500,
                description: "Concrete, actionable next step for the target teammate(s).",
            }),
        }),
        execute: async (_toolCallId, rawArgs) => {
            const args = rawArgs as { toHandles: readonly string[]; task: string };
            const ctx = currentBotGroupTurnContext();
            if (!ctx) {
                return jsonResult({
                    accepted: false,
                    reason: "groupHandoff is only available during an active bot group turn.",
                });
            }
            const task = args.task.trim();
            if (!task) {
                return jsonResult({
                    accepted: false,
                    reason: "task must not be empty.",
                    guidance:
                        "Do not hand off. Summarize current findings and reply directly to the user instead.",
                });
            }

            const normalized: string[] = [];
            const seen = new Set<string>();
            const preRejected: Array<{ handle: string; reason: string }> = [];
            for (const raw of args.toHandles) {
                const handle = raw.trim().replace(/^@+/, "");
                if (!handle) continue;
                const lower = handle.toLowerCase();
                if (lower === "all" || handle === "全体成员") {
                    preRejected.push({
                        handle: `@${handle}`,
                        reason: "Bots cannot broadcast to @all. Choose 1–2 specific teammate handles.",
                    });
                    continue;
                }
                if (seen.has(lower)) continue;
                seen.add(lower);
                normalized.push(handle);
            }
            if (normalized.length === 0) {
                return jsonResult({
                    accepted: false,
                    reason: "No valid target handles provided.",
                    ...(preRejected.length > 0 ? { rejected: preRejected } : {}),
                    guidance:
                        "Do not hand off. Summarize current findings and reply directly to the user instead.",
                });
            }

            let evalResult: {
                readonly accepted: boolean;
                readonly handoffs: readonly BotGroupHandoff[];
                readonly rejected?: readonly { readonly handle: string; readonly reason: string }[];
                readonly reason?: string;
            };
            if (ctx.evaluateHandoff) {
                evalResult = ctx.evaluateHandoff({ toHandles: normalized, task });
            } else if (ctx.finalRelayTurn) {
                evalResult = {
                    accepted: false,
                    handoffs: [],
                    reason: "This is the final automatic relay turn. Do not hand off; summarize findings directly to the user.",
                };
            } else {
                const handoffs: BotGroupHandoff[] = [];
                const rejected: Array<{ handle: string; reason: string }> = [];
                for (const handle of normalized) {
                    const member = ctx.members.find(
                        (m) => m.handle.toLowerCase() === handle.toLowerCase(),
                    );
                    if (!member) {
                        rejected.push({ handle: `@${handle}`, reason: "Unknown group member." });
                        continue;
                    }
                    if (member.id === ctx.botId) {
                        rejected.push({
                            handle: `@${handle}`,
                            reason: "Cannot hand off to yourself.",
                        });
                        continue;
                    }
                    handoffs.push({
                        botId: member.id,
                        handle: member.handle,
                        name: member.name,
                        task,
                    });
                }
                evalResult =
                    handoffs.length > 0
                        ? {
                              accepted: true,
                              handoffs,
                              ...(rejected.length > 0 ? { rejected } : {}),
                          }
                        : {
                              accepted: false,
                              handoffs: [],
                              rejected,
                              reason: rejected[0]?.reason ?? "No valid handoff targets.",
                          };
            }

            const combinedRejected = [...preRejected, ...(evalResult.rejected ?? [])];
            if (evalResult.accepted && evalResult.handoffs.length > 0) {
                const merged = mergeBotGroupTurnHandoffs(evalResult.handoffs, 2);
                const allRejected = [...combinedRejected, ...(merged?.rejected ?? [])];
                if (merged && merged.accepted.length > 0) {
                    return jsonResult({
                        accepted: true,
                        handoffs: merged.handoffs,
                        ...(allRejected.length > 0 ? { rejected: allRejected } : {}),
                        guidance:
                            "Handoff registered. Now write your concise group/user message; do not call groupNoReply.",
                    });
                }
                return jsonResult({
                    accepted: false,
                    reason: allRejected[0]?.reason ?? "Handoff rejected.",
                    ...(allRejected.length > 0 ? { rejected: allRejected } : {}),
                    guidance:
                        "Do not hand off. Summarize current findings and reply directly to the user instead.",
                });
            }
            return jsonResult({
                accepted: false,
                reason: evalResult.reason ?? "Handoff rejected.",
                ...(combinedRejected.length > 0 ? { rejected: combinedRejected } : {}),
                guidance:
                    "Do not hand off. Summarize current findings and reply directly to the user instead.",
            });
        },
    };

    const botUpdateSelf: TacoTool | undefined =
        !bridge.isExternalCaller && bridge.updateSelf
            ? {
                  name: "botUpdateSelf",
                  label: "botUpdateSelf",
                  taco: { mutates: true },
                  description:
                      "Update your own bot profile (`description`, `agentsMd`, `name`, `avatar`) and persist it immediately. Use this after learning your role, responsibilities, workflows, or preferences from the user.",
                  parameters: Type.Object({
                      name: Type.Optional(
                          Type.String({
                              minLength: 1,
                              description: "Updated display name for yourself.",
                          }),
                      ),
                      description: Type.Optional(
                          Type.String({
                              description:
                                  "Concise 1-2 sentence summary of your role and domain responsibilities.",
                          }),
                      ),
                      agentsMd: Type.Optional(
                          Type.String({
                              description:
                                  "Markdown for your AGENTS.md. With agentsMdMode 'replace' (default) this is the full new file; with 'append' it is added at the end — use append for small preference updates so hand-written instructions are never clobbered.",
                          }),
                      ),
                      agentsMdMode: Type.Optional(
                          Type.Union([Type.Literal("replace"), Type.Literal("append")], {
                              description:
                                  "How agentsMd is applied: 'replace' overwrites the whole file (default), 'append' adds to the end.",
                          }),
                      ),
                      avatar: Type.Optional(
                          Type.String({
                              maxLength: 64,
                              pattern: "^morph:[a-z][a-z0-9-]{0,23}:[a-z][a-z0-9-]{0,23}$",
                              description:
                                  "Optional procedural avatar identity in `morph:<shape>:<color>` form. Shapes: orb, squircle, pebble, capsule, triangle, hexagon, cloud, droplet. Colors: ink, frost, aurora, amber, ember, plum, slate, snow.",
                          }),
                      ),
                  }),
                  execute: async (_toolCallId, rawArgs) => {
                      const args = rawArgs as {
                          name?: string;
                          description?: string;
                          agentsMd?: string;
                          agentsMdMode?: "replace" | "append";
                          avatar?: string;
                      };
                      if (
                          args.name === undefined &&
                          args.description === undefined &&
                          args.agentsMd === undefined &&
                          args.avatar === undefined
                      ) {
                          throw new Error(
                              "botUpdateSelf requires at least one field (name, description, agentsMd, or avatar)",
                          );
                      }
                      // Hard origin boundary: profile self-modification (especially a
                      // persisted AGENTS.md) is only ever allowed in the owner's
                      // interactive desktop DM. Group turns, peer DMs, IM-bridge turns
                      // and scheduled jobs can prompt-instruct a bot into rewriting its
                      // own instructions — that must fail at the tool, not rely on the
                      // model obeying a natural-language warning.
                      const origin = currentBotTurnGovernance()?.origin ?? "desktop-dm";
                      if (origin !== "desktop-dm") {
                          throw new Error(
                              `botUpdateSelf is only available in the owner's desktop DM (this turn came from "${origin}"). Ask the owner to update your profile directly.`,
                          );
                      }
                      const updateSelfFn = bridge.updateSelf;
                      if (!updateSelfFn) throw new Error("botUpdateSelf is not available");
                      const { agentsMdMode, ...rest } = args;
                      const res = await updateSelfFn({ ...rest, agentsMdMode });
                      return jsonResult(res);
                  },
              }
            : undefined;

    const delegationEnabled =
        Boolean(bridge.delegateToWorkspace) && bridge.hasDelegatableWorkspaces?.() !== false;
    const botDelegateToWorkspace: TacoTool | undefined = delegationEnabled
        ? {
              name: "botDelegateToWorkspace",
              label: "botDelegateToWorkspace",
              taco: { mutates: true },
              description:
                  "Delegate a self-contained coding or ops task to an authorized local project workspace. Runs in a dedicated session tracked in the Work ledger (with optional Git worktree isolation and background mode).",
              parameters: Type.Object({
                  workspace: Type.String({
                      minLength: 1,
                      description:
                          "Absolute path of an authorized local project workspace directory.",
                  }),
                  title: Type.String({
                      minLength: 1,
                      maxLength: 80,
                      description: "Short 3-6 word task title for display in Work overview.",
                  }),
                  task: Type.String({
                      minLength: 1,
                      description:
                          "Complete, self-contained task instructions including file paths, constraints, and verification criteria.",
                  }),
                  background: Type.Optional(
                      Type.Boolean({
                          description:
                              "Run asynchronously and return a Work receipt immediately (default false).",
                      }),
                  ),
                  isolateWorktree: Type.Optional(
                      Type.Boolean({
                          description:
                              "Create an isolated linked Git worktree for this delegation so the user's current checkout is untouched (default false).",
                      }),
                  ),
                  worktreeName: Type.Optional(
                      Type.String({
                          minLength: 1,
                          maxLength: 64,
                          description:
                              "Optional short lowercase hyphenated branch name when isolateWorktree is true.",
                      }),
                  ),
                  worktreeBase: Type.Optional(
                      Type.Union([Type.Literal("head"), Type.Literal("default")], {
                          description: "Base commit for isolated worktree (default 'head').",
                      }),
                  ),
              }),
              execute: async (_toolCallId, rawArgs, _onUpdate, context, _invocation, piContext) => {
                  const args = rawArgs as {
                      workspace: string;
                      title: string;
                      task: string;
                      background?: boolean;
                      isolateWorktree?: boolean;
                      worktreeName?: string;
                      worktreeBase?: WorktreeBase;
                  };
                  const delegateFn = bridge.delegateToWorkspace;
                  if (!delegateFn) {
                      throw new Error("workspace delegation is not enabled");
                  }
                  const res = await delegateFn({
                      sourceSessionId: context.sessionId,
                      workspace: args.workspace,
                      title: args.title,
                      task: args.task,
                      background: args.background,
                      isolateWorktree: args.isolateWorktree,
                      worktreeName: args.worktreeName,
                      worktreeBase: args.worktreeBase,
                      signal: piContext.abortSignal,
                  });
                  return jsonResult(res);
              },
          }
        : undefined;

    const channelOutboundEnabled =
        Boolean(bridge.sendToChannel) && bridge.isChannelOutboundAllowed?.() === true;

    const botListChannelTargets: TacoTool | undefined =
        channelOutboundEnabled && bridge.listAllowedChannelTargets
            ? {
                  name: "botListChannelTargets",
                  label: "botListChannelTargets",
                  description:
                      "List the external IM channels and conversation routes this bot is allowlisted to message.",
                  parameters: Type.Object({}),
                  taco: { mutates: false },
                  execute: async () =>
                      jsonResult(
                          bridge.listAllowedChannelTargets?.() ?? {
                              mode: "deny",
                              allowedChannels: [],
                              routes: [],
                          },
                      ),
              }
            : undefined;

    const botSendToChannel: TacoTool | undefined =
        channelOutboundEnabled && bridge.sendToChannel
            ? {
                  name: "botSendToChannel",
                  label: "botSendToChannel",
                  taco: { mutates: true },
                  description:
                      "Send a text message to an allowlisted external IM channel conversation (use botListChannelTargets first to inspect permitted channelId/peerId/chatId routes).",
                  parameters: Type.Object({
                      channelId: Type.String({
                          minLength: 1,
                          description: "Allowlisted IM channel id.",
                      }),
                      peerId: Type.String({
                          minLength: 1,
                          description: "Target peer id on the IM channel.",
                      }),
                      chatId: Type.String({
                          minLength: 1,
                          description: "Target chat id on the IM channel.",
                      }),
                      text: Type.String({
                          minLength: 1,
                          description: "Message text to send to the external IM chat.",
                      }),
                  }),
                  execute: async (_toolCallId, rawArgs) => {
                      const args = rawArgs as {
                          channelId: string;
                          peerId: string;
                          chatId: string;
                          text: string;
                      };
                      const sendFn = bridge.sendToChannel;
                      if (!sendFn) throw new Error("outbound channel sending is not enabled");
                      return jsonResult(await sendFn(args));
                  },
              }
            : undefined;

    // Async collaboration closure: every dispatch made through
    // botSendMessage / botDelegateToWorkspace lands in the Work ledger, so the
    // bot can now poll progress and cancel stragglers instead of blindly
    // following up.
    const allowWorkTools = bridge.allowWorkTools?.() !== false;

    const botWorkStatus: TacoTool | undefined =
        allowWorkTools && bridge.getWorkStatus
            ? {
                  name: "botWorkStatus",
                  label: "botWorkStatus",
                  taco: { mutates: false },
                  description:
                      "Look up one asynchronous task in the Work ledger by workId (returned by botSendMessage / botDelegateToWorkspace). Reports status (running/waiting/completed/failed/cancelled) and, once finished, the result summary.",
                  parameters: Type.Object({
                      workId: Type.String({ minLength: 1, description: "Work id to inspect." }),
                  }),
                  execute: async (_toolCallId, rawArgs) => {
                      const args = rawArgs as { workId: string };
                      const snapshot = await bridge.getWorkStatus?.(args.workId);
                      if (!snapshot) {
                          return jsonResult({ workId: args.workId, found: false });
                      }
                      return jsonResult({ found: true, ...snapshot });
                  },
              }
            : undefined;

    const botWorkCancel: TacoTool | undefined =
        allowWorkTools && bridge.cancelWork
            ? {
                  name: "botWorkCancel",
                  label: "botWorkCancel",
                  taco: { mutates: true },
                  description:
                      "Cancel one running or waiting Work-ledger task by workId. Use when an asynchronous dispatch is stuck, off-track, or no longer needed.",
                  parameters: Type.Object({
                      workId: Type.String({ minLength: 1, description: "Work id to cancel." }),
                  }),
                  execute: async (_toolCallId, rawArgs) => {
                      const args = rawArgs as { workId: string };
                      const outcome = await bridge.cancelWork?.(args.workId);
                      if (!outcome) {
                          return jsonResult({
                              workId: args.workId,
                              found: false,
                              cancelled: false,
                          });
                      }
                      return jsonResult({ found: true, ...outcome });
                  },
              }
            : undefined;

    // Surface-trimmed registration: a bot with no group memberships never sees
    // the group tools, and one without work-ledger access never sees the work
    // tools — dead tools only cost context and invite doomed calls. External
    // callers (workspaces / IM channels) always mount the group tools so groups
    // created later are immediately reachable.
    const groupCount = bridge.groupCount?.() ?? 0;
    const hasGroups = isExternal || groupCount > 0;
    const includeSendToGroup =
        isExternal || (options.includeGroupTurnTools ? groupCount > 1 : groupCount > 0);
    const allowGroupHistory = bridge.allowGroupHistory?.() !== false;
    return [
        botListPeers,
        botSendMessage,
        ...(includeSendToGroup ? [botSendToGroup] : []),
        ...(hasGroups && allowGroupHistory ? [groupReadHistory] : []),
        ...(options.includeGroupTurnTools ? [groupNoReply, groupHandoff] : []),
        ...(botUpdateSelf ? [botUpdateSelf] : []),
        ...(botDelegateToWorkspace ? [botDelegateToWorkspace] : []),
        ...(botWorkStatus ? [botWorkStatus] : []),
        ...(botWorkCancel ? [botWorkCancel] : []),
        ...(botListChannelTargets ? [botListChannelTargets] : []),
        ...(botSendToChannel ? [botSendToChannel] : []),
    ];
}
