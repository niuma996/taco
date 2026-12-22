/**
 * Supplies ContextIndicator data from session.contextInfo.
 * Refreshes on session changes and token-affecting events. Compaction start
 * freezes the indicator; completion exposes a toast result before the parent
 * refreshes the post-compaction ratio. Missing sessions return null, and RPC
 * failures retain the previous indicator value.
 */

import {
    asSessionId,
    asWorkspaceId,
    type CompactionFailureReason,
    ErrorCodes,
    PushMethods,
    type SessionCompactionFinishedParams,
    type SessionContextInfoResult,
} from "@taco-ai/protocol";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useRef, useState } from "react";
import type { TacoClient } from "../lib/clients/tacoClient.ts";
import { refreshQueries, resourceQueryKey } from "../lib/queries/queryClient";

/**
 * Generic `session.event` types that require a fresh indicator snapshot.
 *
 * Only `turn_end` qualifies. A compaction refreshes through its own
 * CompactionFinished push frame, and a model switch refreshes explicitly at its
 * RPC call site — so the pre-0.85 `session_compact` / `model_update` names,
 * which pi 0.85 no longer emits and the sidecar never re-emits, are gone.
 */
const REFRESH_EVENT_TYPES = new Set<string>(["turn_end"]);

/** Watchdog window for a CompactionFinished frame. If the frame is lost
 *  (sidecar restart, push gap not recovered, bug), the input must not stay
 *  disabled forever. 40s is ~1.3× the 30s RPC compact timeout. */
const COMPACTION_WATCHDOG_MS = 40_000;

/** Latest compaction result for the parent to toast before refreshing. */
type CompactionResultForToast =
    | {
          failed: true;
          durationMs: number;
          /** True for normal non-fatal endings that should not trigger an error toast. */
          silent?: boolean;
          /** Machine-readable classification — drives the localized toast copy. */
          reason?: CompactionFailureReason;
          /** English-only diagnostic detail; rendered as-is when present. */
          failureMessage?: string;
      }
    | {
          failed: false;
          durationMs: number;
          summaryChars: number;
          tokensBefore: number;
          fromHook?: boolean;
      };

/** One-shot payload tagged with a monotonic id so the consumer can tell a new
 *  event from a stale effect re-run. */
type TaggedCompactionResult = {
    id: number;
    result: CompactionResultForToast;
};

export interface UseSessionContextInfoApi {
    info: SessionContextInfoResult | null;
    loading: boolean;
    /** True while auto-compaction is in flight until session.compaction_finished arrives. */
    compacting: boolean;
    /** Most recent compaction result (success or failure), surfaced for the top-level toast. */
    lastCompactionFinished: TaggedCompactionResult | null;
    /** Dismiss the one-shot toast payload after the parent has consumed it. */
    clearCompactionToast: () => void;
    refresh: () => Promise<void>;
}

export function useSessionContextInfo(
    client: TacoClient,
    activeCwd: string | undefined,
    sessionId: string | undefined,
): UseSessionContextInfoApi {
    const queryClient = useQueryClient();
    const enabled = Boolean(activeCwd && sessionId);
    const contextQuery = useQuery({
        queryKey: resourceQueryKey(client, "session-context-info", activeCwd, sessionId),
        enabled,
        retry: false,
        gcTime: 0,
        queryFn: async ({ signal }) => {
            signal.throwIfAborted();
            try {
                return await client.sessionContextInfo({
                    workspace: asWorkspaceId(activeCwd as string),
                    sessionId: asSessionId(sessionId as string),
                });
            } catch (e) {
                // Not-attached is an expected race, not a failure: refresh fires on
                // mount and on turn_end pushes before session.attach lands, and
                // after a sidecar restart or scheduler detach the session stays
                // un-attached until something re-attaches it. The indicator is
                // auxiliary — retain the last value and stay quiet.
                if ((e as { code?: string } | null)?.code !== ErrorCodes.InvalidState) {
                    console.error("[taco] sessionContextInfo failed:", e);
                }
                throw e;
            }
        },
    });

    const [compacting, setCompacting] = useState<boolean>(false);
    const [lastCompactionFinished, setLastCompactionFinished] =
        useState<TaggedCompactionResult | null>(null);
    const nextResultIdRef = useRef(1);
    const watchdogRef = useRef<number | undefined>(undefined);

    const clearCompactionToast = useCallback(() => {
        setLastCompactionFinished(null);
    }, []);

    const stopWatchdog = useCallback(() => {
        if (watchdogRef.current !== undefined) {
            clearTimeout(watchdogRef.current);
            watchdogRef.current = undefined;
        }
    }, []);

    const startWatchdog = useCallback(() => {
        stopWatchdog();
        watchdogRef.current = window.setTimeout(() => {
            // Frame was lost (sidecar restart, push gap, bug). Recover input.
            setCompacting(false);
        }, COMPACTION_WATCHDOG_MS);
    }, [stopWatchdog]);

    const refresh = useCallback(async (): Promise<void> => {
        if (!activeCwd || !sessionId) return;
        await refreshQueries(queryClient, {
            queryKey: resourceQueryKey(client, "session-context-info", activeCwd, sessionId),
            exact: true,
        });
    }, [activeCwd, sessionId, client, queryClient]);

    // Drop compaction state and evict the previous session's cached snapshot when
    // the target session changes, so revisiting a session never flashes stale
    // model/token counts while its fresh snapshot is still in flight.
    const prevTargetRef = useRef<{ cwd?: string; sid?: string } | null>(null);
    useEffect(() => {
        const prev = prevTargetRef.current;
        if (prev && (prev.cwd !== activeCwd || prev.sid !== sessionId)) {
            if (prev.cwd && prev.sid) {
                queryClient.removeQueries({
                    queryKey: resourceQueryKey(client, "session-context-info", prev.cwd, prev.sid),
                    exact: true,
                });
            }
        }
        prevTargetRef.current = { cwd: activeCwd, sid: sessionId };
        setCompacting(false);
        setLastCompactionFinished(null);
        stopWatchdog();
    }, [activeCwd, sessionId, client, queryClient, stopWatchdog]);

    // Clear compaction state when the sidecar for this workspace restarts.
    // A restart mid-compaction means the CompactionFinished frame will never
    // arrive for the old process, and the same (cwd, sessionId) after restart
    // would otherwise keep the input frozen.
    useEffect(() => {
        if (!activeCwd || !sessionId) return undefined;
        const off = client.onWorkspaceEpochChanged((workspace) => {
            if (workspace !== activeCwd) return;
            setCompacting(false);
            setLastCompactionFinished(null);
            stopWatchdog();
        });
        return off;
    }, [activeCwd, sessionId, client, stopWatchdog]);

    // Push events drive compaction state and incremental refresh.
    useEffect(() => {
        if (!activeCwd || !sessionId) return undefined;
        const off = client.onPush((frame) => {
            if (frame.workspace !== activeCwd || frame.session !== sessionId) return;

            // Compaction events use dedicated push methods, not the generic session.event channel.
            if (frame.method === PushMethods.CompactionStarted) {
                setCompacting(true);
                startWatchdog();
                return;
            }
            if (frame.method === PushMethods.CompactionFinished) {
                const params = frame.params as SessionCompactionFinishedParams;
                stopWatchdog();
                const result: CompactionResultForToast = params.failed
                    ? {
                          failed: true,
                          durationMs: params.durationMs,
                          ...(params.silent ? { silent: true } : {}),
                          ...(params.reason ? { reason: params.reason } : {}),
                          ...(params.failureMessage
                              ? { failureMessage: params.failureMessage }
                              : {}),
                      }
                    : {
                          failed: false,
                          durationMs: params.durationMs,
                          summaryChars: params.summaryChars,
                          tokensBefore: params.tokensBefore,
                          ...(params.fromHook !== undefined ? { fromHook: params.fromHook } : {}),
                      };
                setLastCompactionFinished({ id: nextResultIdRef.current++, result });
                setCompacting(false);
                // Defer refresh: the parent toasts first, then refreshes the post-compaction ratio.
                return;
            }

            // Generic session.event: refresh whenever REFRESH_EVENT_TYPES matches.
            if (frame.method !== "session.event") return;
            const params = frame.params as { event?: { type?: string } } | undefined;
            if (!params) return;
            if (params.event?.type && REFRESH_EVENT_TYPES.has(params.event.type)) {
                void refresh();
            }
        });
        return () => {
            off();
            stopWatchdog();
        };
    }, [activeCwd, sessionId, client, refresh, startWatchdog, stopWatchdog]);

    return {
        info: enabled ? (contextQuery.data ?? null) : null,
        loading: enabled && contextQuery.isFetching,
        compacting,
        lastCompactionFinished,
        clearCompactionToast,
        refresh,
    };
}
