/**
 * useBotCluster — manages first-class bots, bot templates, bot groups,
 * active group message timeline, and real-time Push synchronization
 * (`bots.updated`, `botGroups.updated`, `botGroups.message`, `botGroups.memberStatus`).
 */

import {
    asWorkspaceId,
    type BotGroupMemberStatusParams,
    type BotGroupMessage,
    type BotGroupProfile,
    type BotGroupsCreateParams,
    type BotGroupsUpdateParams,
    type BotLiveState,
    type BotProfile,
    type BotStatusParams,
    type BotsCreateParams,
    type BotsDeleteParams,
    type BotsGetResult,
    type BotsUpdateParams,
    type BotTemplateSummary,
    type MessageQuoteInput,
    PushMethods,
    type ServerPush,
    type SupportedLocale,
} from "@taco-ai/protocol";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { BotGroupDraftStore } from "../lib/botGroupDraftStore";
import type { TacoClient } from "../lib/clients/tacoClient";
import { sidecarLogListenerReady } from "./useSidecarStream";

export interface BotGroupMemberLiveState {
    readonly state: BotGroupMemberStatusParams["state"];
    readonly attention?: BotGroupMemberStatusParams["attention"];
    readonly draftText: string;
    readonly error?: string;
    /** Tool the member is currently executing (group turns only). */
    readonly activeTool?: BotGroupMemberStatusParams["activeTool"];
}

export interface BotDmActivitySnapshot {
    readonly bots: readonly BotProfile[];
    readonly dmActivityByBotId: Readonly<Record<string, number>> | undefined;
}

export interface UseBotClusterResult {
    readonly bots: readonly BotProfile[];
    readonly groups: readonly BotGroupProfile[];
    readonly templates: readonly BotTemplateSummary[];
    readonly loading: boolean;
    /** True once the initial `refresh()` or `refreshBots()` settled against a live transport. */
    readonly settled: boolean;
    readonly dmActivityByBotId: Readonly<Record<string, number>> | undefined;
    readonly error: string | null;
    readonly activeGroupId: string | null;
    readonly setActiveGroupId: (groupId: string | null) => void;
    readonly messagesByGroup: Readonly<Record<string, readonly BotGroupMessage[]>>;
    readonly hasMoreByGroup: Readonly<Record<string, boolean>>;
    readonly loadingHistoryByGroup: Readonly<Record<string, boolean>>;
    readonly memberStatusByGroup: Readonly<
        Record<string, Readonly<Record<string, BotGroupMemberLiveState>>>
    >;
    /** External store for high-frequency streaming `draftText` updates (isolated from App state). */
    readonly draftStore: BotGroupDraftStore;
    readonly botStatusById: Readonly<Record<string, BotLiveState>>;
    readonly peerDmUnreadByBotId: Readonly<Record<string, true>>;
    readonly clearPeerDmUnread: (botId: string) => void;
    readonly refresh: () => Promise<void>;
    readonly refreshBots: () => Promise<BotDmActivitySnapshot>;
    readonly loadGroupHistory: (groupId: string, beforeMsgId?: string) => Promise<void>;
    readonly getBotDetail: (botId: string) => Promise<BotsGetResult>;
    readonly createBot: (params: BotsCreateParams) => Promise<BotsGetResult>;
    readonly updateBot: (params: BotsUpdateParams) => Promise<BotsGetResult>;
    readonly deleteBot: (params: BotsDeleteParams) => Promise<void>;
    readonly saveTemplateFromBot: (botId: string, name?: string) => Promise<BotTemplateSummary>;
    readonly createGroup: (params: BotGroupsCreateParams) => Promise<BotGroupProfile>;
    readonly updateGroup: (params: BotGroupsUpdateParams) => Promise<BotGroupProfile>;
    readonly deleteGroup: (groupId: string) => Promise<void>;
    readonly sendGroupMessage: (
        groupId: string,
        text: string,
        options?:
            | SupportedLocale
            | {
                  readonly uiLocale?: SupportedLocale;
                  readonly attachments?: string[];
                  readonly quotes?: MessageQuoteInput[];
              },
    ) => Promise<void>;
    readonly abortGroup: (groupId: string, botId?: string) => Promise<void>;
    readonly clearGroupErrors: (groupId: string) => void;
}

const GROUP_HISTORY_PAGE_SIZE = 20;

function isValidGroupMessagePayload(value: unknown): value is { message: BotGroupMessage } {
    if (!value || typeof value !== "object") return false;
    const msg = (value as { message?: unknown }).message;
    if (!msg || typeof msg !== "object") return false;
    const record = msg as Record<string, unknown>;
    return typeof record.groupId === "string" && typeof record.msgId === "string";
}

function isValidMemberStatusPayload(value: unknown): value is BotGroupMemberStatusParams {
    if (!value || typeof value !== "object") return false;
    const record = value as Record<string, unknown>;
    return (
        typeof record.groupId === "string" &&
        typeof record.botId === "string" &&
        typeof record.state === "string"
    );
}

function isValidBotStatusPayload(value: unknown): value is BotStatusParams {
    if (!value || typeof value !== "object") return false;
    const record = value as Record<string, unknown>;
    return (
        typeof record.botId === "string" &&
        (record.state === "idle" ||
            record.state === "thinking" ||
            record.state === "speaking" ||
            record.state === "error")
    );
}

export function useBotCluster(
    client: TacoClient,
    transportCwd: string | undefined,
): UseBotClusterResult {
    const [bots, setBots] = useState<BotProfile[]>([]);
    const [groups, setGroups] = useState<BotGroupProfile[]>([]);
    const [templates, setTemplates] = useState<BotTemplateSummary[]>([]);
    const [loading, setLoading] = useState(false);
    const [settled, setSettled] = useState(false);
    const [dmActivityByBotId, setDmActivityByBotId] = useState<
        Readonly<Record<string, number>> | undefined
    >(undefined);
    const [error, setError] = useState<string | null>(null);
    const [activeGroupId, setActiveGroupId] = useState<string | null>(null);
    const [messagesByGroup, setMessagesByGroup] = useState<Record<string, BotGroupMessage[]>>({});
    const [hasMoreByGroup, setHasMoreByGroup] = useState<Record<string, boolean>>({});
    const [loadingHistoryByGroup, setLoadingHistoryByGroup] = useState<Record<string, boolean>>({});
    const [memberStatusByGroup, setMemberStatusByGroup] = useState<
        Record<string, Record<string, BotGroupMemberLiveState>>
    >({});
    const [botStatusById, setBotStatusById] = useState<Record<string, BotLiveState>>({});
    const [peerDmUnreadByBotId, setPeerDmUnreadByBotId] = useState<Record<string, true>>({});
    const botsRef = useRef(bots);
    botsRef.current = bots;
    const draftStoreRef = useRef<BotGroupDraftStore | null>(null);
    if (!draftStoreRef.current) draftStoreRef.current = new BotGroupDraftStore();
    const draftStore = draftStoreRef.current;
    const loadedGroupsRef = useRef(new Set<string>());
    const transportCwdRef = useRef(transportCwd);
    const bootstrappedCwdRef = useRef<string | undefined>(undefined);
    const generationRef = useRef(0);
    const refreshSeqRef = useRef(0);
    const botsPushSeqRef = useRef(0);
    const groupsPushSeqRef = useRef(0);

    const ensureTransport = useCallback(async () => {
        const cwd = transportCwdRef.current;
        if (!cwd) return false;
        await sidecarLogListenerReady;
        await client.start(asWorkspaceId(cwd));
        return true;
    }, [client]);

    const refresh = useCallback(async () => {
        const gen = generationRef.current;
        const seq = ++refreshSeqRef.current;
        let attemptedTransport = false;
        setLoading(true);
        setError(null);
        try {
            if (!(await ensureTransport())) return;
            if (gen !== generationRef.current) return;
            attemptedTransport = true;
            const [botsRes, groupsRes, tplRes] = await Promise.all([
                client.botsList({}),
                client.botGroupsList(),
                client.botTemplatesList(),
            ]);
            if (gen !== generationRef.current || seq !== refreshSeqRef.current) return;
            setBots(botsRes.bots);
            setDmActivityByBotId(botsRes.dmActivityByBotId);
            if (botsRes.liveStates) {
                setBotStatusById({ ...botsRes.liveStates });
            }
            setGroups(groupsRes.groups);
            setTemplates(tplRes.templates);
        } catch (err) {
            if (gen !== generationRef.current || seq !== refreshSeqRef.current) return;
            setError(err instanceof Error ? err.message : String(err));
        } finally {
            if (gen === generationRef.current && seq === refreshSeqRef.current) {
                setLoading(false);
                if (attemptedTransport) setSettled(true);
            }
        }
    }, [client, ensureTransport]);

    const refreshBots = useCallback(async (): Promise<BotDmActivitySnapshot> => {
        const gen = generationRef.current;
        const seq = ++botsPushSeqRef.current;
        if (!(await ensureTransport())) {
            throw new Error("Bot service transport is not ready");
        }
        const botsRes = await client.botsList({});
        if (gen === generationRef.current && seq === botsPushSeqRef.current) {
            setBots(botsRes.bots);
            setDmActivityByBotId(botsRes.dmActivityByBotId);
            if (botsRes.liveStates) {
                setBotStatusById({ ...botsRes.liveStates });
            }
            setError(null);
            setSettled(true);
        }
        return {
            bots: botsRes.bots,
            dmActivityByBotId: botsRes.dmActivityByBotId,
        };
    }, [client, ensureTransport]);

    const loadGroupHistory = useCallback(
        async (groupId: string, beforeMsgId?: string) => {
            const gen = generationRef.current;
            setLoadingHistoryByGroup((prev) => ({ ...prev, [groupId]: true }));
            try {
                if (!(await ensureTransport())) return;
                if (gen !== generationRef.current) return;
                const res = await client.botGroupsHistory({
                    groupId,
                    beforeMsgId,
                    limit: GROUP_HISTORY_PAGE_SIZE,
                });
                if (gen !== generationRef.current) return;
                loadedGroupsRef.current.add(groupId);
                setHasMoreByGroup((prev) => ({ ...prev, [groupId]: res.hasMore }));
                setMessagesByGroup((prev) => {
                    const existing = prev[groupId] ?? [];
                    // Always merge with existing live-pushed messages so items arriving
                    // while the history RPC was in flight are never dropped.
                    const merged = [...res.messages, ...existing];
                    const dedup = new Map<string, BotGroupMessage>();
                    for (const m of merged) dedup.set(m.msgId, m);
                    const sorted = [...dedup.values()].sort(
                        (a, b) => a.createdAt - b.createdAt || a.msgId.localeCompare(b.msgId),
                    );
                    return { ...prev, [groupId]: sorted };
                });
            } finally {
                if (gen === generationRef.current) {
                    setLoadingHistoryByGroup((prev) =>
                        prev[groupId] ? { ...prev, [groupId]: false } : prev,
                    );
                }
            }
        },
        [client, ensureTransport],
    );

    // Bots and groups are server-global resources: their lifecycle matches the
    // sidecar connection, not the active local repository. State initializes
    // once per client and survives workspace switches — resetting here only
    // caused white flashes and history reloads.
    useEffect(() => {
        generationRef.current += 1;
        loadedGroupsRef.current.clear();
        setBots([]);
        setGroups([]);
        setTemplates([]);
        setSettled(false);
        setDmActivityByBotId(undefined);
        setActiveGroupId(null);
        setMessagesByGroup({});
        setHasMoreByGroup({});
        setLoadingHistoryByGroup({});
        setMemberStatusByGroup({});
        draftStore.reset();
        setBotStatusById({});
        setPeerDmUnreadByBotId({});
        setError(null);
        void refresh();
        return () => {
            generationRef.current += 1;
        };
    }, [refresh, draftStore]);

    // transportCwd is only the bootstrap workspace for starting the transport;
    // when it changes, (re)ensure the transport and refresh once. The mount
    // case is already covered by the reset effect above, so skipping it here
    // avoids issuing two identical list requests on first render.
    useEffect(() => {
        transportCwdRef.current = transportCwd;
        if (bootstrappedCwdRef.current === undefined) {
            bootstrappedCwdRef.current = transportCwd ?? "";
            return;
        }
        if (transportCwd === bootstrappedCwdRef.current) return;
        bootstrappedCwdRef.current = transportCwd ?? "";
        if (transportCwd) void refresh();
    }, [transportCwd, refresh]);

    useEffect(() => {
        if (!transportCwd || !activeGroupId) return;
        if (!loadedGroupsRef.current.has(activeGroupId)) {
            void loadGroupHistory(activeGroupId).catch(() => undefined);
        }
    }, [transportCwd, activeGroupId, loadGroupHistory]);

    useEffect(() => {
        return client.onPush((push: ServerPush) => {
            if (!transportCwdRef.current) return;
            const gen = generationRef.current;
            if (push.method === PushMethods.BotsUpdated) {
                const updatedParams = push.params as
                    | { reason?: string; botId?: string }
                    | undefined;
                if (
                    updatedParams?.reason === "deleted" &&
                    typeof updatedParams.botId === "string"
                ) {
                    const deletedId = updatedParams.botId;
                    setBotStatusById((prev) => {
                        if (!(deletedId in prev)) return prev;
                        const next = { ...prev };
                        delete next[deletedId];
                        return next;
                    });
                    setPeerDmUnreadByBotId((prev) => {
                        if (!(deletedId in prev)) return prev;
                        const next = { ...prev };
                        delete next[deletedId];
                        return next;
                    });
                }
                const seq = ++botsPushSeqRef.current;
                void client
                    .botsList({})
                    .then((res) => {
                        if (gen !== generationRef.current || seq !== botsPushSeqRef.current) return;
                        setBots(res.bots);
                        setDmActivityByBotId(res.dmActivityByBotId);
                    })
                    .catch(() => undefined);
                return;
            }
            if (push.method === PushMethods.BotStatus) {
                if (!isValidBotStatusPayload(push.params)) return;
                const status = push.params;
                setBotStatusById((prev) =>
                    prev[status.botId] === status.state
                        ? prev
                        : { ...prev, [status.botId]: status.state },
                );
                if (status.origin === "peer-dm") {
                    setPeerDmUnreadByBotId((prev) =>
                        prev[status.botId] ? prev : { ...prev, [status.botId]: true },
                    );
                    // Refresh bot profiles if this bot's `peerDmSessionId` was just minted.
                    const known = botsRef.current.find((b) => b.id === status.botId);
                    if (known && !known.peerDmSessionId) {
                        const seq = ++botsPushSeqRef.current;
                        void client
                            .botsList({})
                            .then((res) => {
                                if (
                                    gen !== generationRef.current ||
                                    seq !== botsPushSeqRef.current
                                ) {
                                    return;
                                }
                                setBots(res.bots);
                                setDmActivityByBotId(res.dmActivityByBotId);
                            })
                            .catch(() => undefined);
                    }
                }
                return;
            }
            if (push.method === PushMethods.BotGroupUpdated) {
                const seq = ++groupsPushSeqRef.current;
                void client
                    .botGroupsList()
                    .then((res) => {
                        if (gen !== generationRef.current || seq !== groupsPushSeqRef.current)
                            return;
                        setGroups(res.groups);
                    })
                    .catch(() => undefined);
                return;
            }
            if (push.method === PushMethods.BotGroupMessage) {
                if (!isValidGroupMessagePayload(push.params)) return;
                const { message } = push.params;
                setMessagesByGroup((prev) => {
                    const list = prev[message.groupId] ?? [];
                    if (list.some((m) => m.msgId === message.msgId)) return prev;
                    return { ...prev, [message.groupId]: [...list, message] };
                });
                return;
            }
            if (push.method === PushMethods.BotGroupMemberStatus) {
                if (!isValidMemberStatusPayload(push.params)) return;
                const status = push.params;
                if (status.state === "speaking") {
                    if (status.draftDelta) {
                        draftStore.appendDelta(status.groupId, status.botId, status.draftDelta);
                    }
                } else if (status.state === "idle" || status.state === "error") {
                    // Preserve mid-turn streamed draft text across `thinking`
                    // tool-call transitions; only clear once the turn settles.
                    draftStore.clearBot(status.groupId, status.botId);
                }
                setMemberStatusByGroup((prev) => {
                    const existingGroup = prev[status.groupId];
                    const current = existingGroup?.[status.botId];
                    if (status.state === "idle") {
                        if (!current) return prev;
                        const groupMap = { ...existingGroup };
                        delete groupMap[status.botId];
                        return { ...prev, [status.groupId]: groupMap };
                    }
                    const nextAttention = status.attention ?? current?.attention;
                    const nextError = status.error;
                    const nextActiveTool = status.activeTool ?? current?.activeTool;
                    // Short-circuit when only `draftDelta` arrived (already routed to `draftStore`)
                    // so `<App>`, sidebar, and historical message rows do zero re-renders.
                    if (
                        current &&
                        current.state === status.state &&
                        current.attention === nextAttention &&
                        current.error === nextError &&
                        current.activeTool?.name === nextActiveTool?.name &&
                        current.activeTool?.summary === nextActiveTool?.summary
                    ) {
                        return prev;
                    }
                    const groupMap = { ...(existingGroup ?? {}) };
                    groupMap[status.botId] = {
                        state: status.state,
                        attention: nextAttention,
                        draftText: "",
                        error: nextError,
                        activeTool: nextActiveTool,
                    };
                    return { ...prev, [status.groupId]: groupMap };
                });
            }
        });
    }, [client, draftStore]);

    const getBotDetail = useCallback((botId: string) => client.botsGet({ botId }), [client]);

    const createBot = useCallback(
        async (params: BotsCreateParams) => {
            const res = await client.botsCreate(params);
            await refresh();
            return res;
        },
        [client, refresh],
    );

    const updateBot = useCallback(
        async (params: BotsUpdateParams) => {
            const res = await client.botsUpdate(params);
            await refresh();
            return res;
        },
        [client, refresh],
    );

    const deleteBot = useCallback(
        async (params: BotsDeleteParams) => {
            await client.botsDelete(params);
            await refresh();
        },
        [client, refresh],
    );

    const saveTemplateFromBot = useCallback(
        async (botId: string, name?: string) => {
            const res = await client.botTemplatesSaveFromBot({ botId, name });
            const tplRes = await client.botTemplatesList();
            setTemplates(tplRes.templates);
            return res.template;
        },
        [client],
    );

    const createGroup = useCallback(
        async (params: BotGroupsCreateParams) => {
            const res = await client.botGroupsCreate(params);
            await refresh();
            return res.group;
        },
        [client, refresh],
    );

    const updateGroup = useCallback(
        async (params: BotGroupsUpdateParams) => {
            const res = await client.botGroupsUpdate(params);
            await refresh();
            return res.group;
        },
        [client, refresh],
    );

    const deleteGroup = useCallback(
        async (groupId: string) => {
            await client.botGroupsDelete({ groupId });
            setActiveGroupId((prev) => (prev === groupId ? null : prev));
            loadedGroupsRef.current.delete(groupId);
            setMessagesByGroup((prev) => {
                const { [groupId]: _, ...rest } = prev;
                return rest;
            });
            setHasMoreByGroup((prev) => {
                const { [groupId]: _, ...rest } = prev;
                return rest;
            });
            draftStore.clearGroup(groupId);
            setMemberStatusByGroup((prev) => {
                const { [groupId]: _, ...rest } = prev;
                return rest;
            });
            await refresh();
        },
        [client, refresh, draftStore],
    );

    const clearGroupErrors = useCallback((groupId: string) => {
        setMemberStatusByGroup((prev) => {
            const groupMap = prev[groupId];
            if (!groupMap) return prev;
            let changed = false;
            const nextMap: Record<string, BotGroupMemberLiveState> = {};
            for (const [botId, status] of Object.entries(groupMap)) {
                if (status.state === "error") {
                    changed = true;
                } else {
                    nextMap[botId] = status;
                }
            }
            if (!changed) return prev;
            return { ...prev, [groupId]: nextMap };
        });
    }, []);

    const sendGroupMessage = useCallback(
        async (
            groupId: string,
            text: string,
            options?:
                | SupportedLocale
                | {
                      readonly uiLocale?: SupportedLocale;
                      readonly attachments?: string[];
                      readonly quotes?: MessageQuoteInput[];
                  },
        ) => {
            clearGroupErrors(groupId);
            const normalized = typeof options === "string" ? { uiLocale: options } : options;
            await client.botGroupsSend({
                groupId,
                text,
                ...(normalized?.attachments && normalized.attachments.length > 0
                    ? { attachments: normalized.attachments }
                    : {}),
                ...(normalized?.quotes && normalized.quotes.length > 0
                    ? { quotes: normalized.quotes }
                    : {}),
                ...(normalized?.uiLocale ? { uiLocale: normalized.uiLocale } : {}),
            });
        },
        [clearGroupErrors, client],
    );

    const abortGroup = useCallback(
        async (groupId: string, botId?: string) => {
            await client.botGroupsAbort({ groupId, ...(botId ? { botId } : {}) });
        },
        [client],
    );

    const clearPeerDmUnread = useCallback((botId: string) => {
        setPeerDmUnreadByBotId((prev) => {
            if (!(botId in prev)) return prev;
            const next = { ...prev };
            delete next[botId];
            return next;
        });
    }, []);

    return useMemo(
        () => ({
            bots,
            groups,
            templates,
            loading,
            settled,
            dmActivityByBotId,
            error,
            activeGroupId,
            setActiveGroupId,
            messagesByGroup,
            hasMoreByGroup,
            loadingHistoryByGroup,
            memberStatusByGroup,
            draftStore,
            botStatusById,
            peerDmUnreadByBotId,
            clearPeerDmUnread,
            refresh,
            refreshBots,
            loadGroupHistory,
            getBotDetail,
            createBot,
            updateBot,
            deleteBot,
            saveTemplateFromBot,
            createGroup,
            updateGroup,
            deleteGroup,
            sendGroupMessage,
            abortGroup,
            clearGroupErrors,
        }),
        [
            bots,
            groups,
            templates,
            loading,
            settled,
            dmActivityByBotId,
            error,
            activeGroupId,
            messagesByGroup,
            hasMoreByGroup,
            loadingHistoryByGroup,
            memberStatusByGroup,
            draftStore,
            botStatusById,
            peerDmUnreadByBotId,
            clearPeerDmUnread,
            refresh,
            refreshBots,
            loadGroupHistory,
            getBotDetail,
            createBot,
            updateBot,
            deleteBot,
            saveTemplateFromBot,
            createGroup,
            updateGroup,
            deleteGroup,
            sendGroupMessage,
            abortGroup,
            clearGroupErrors,
        ],
    );
}
