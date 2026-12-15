import { BOT_CWD_PREFIX, IM_CWD_PREFIX } from "@taco-ai/protocol";
import { useCallback, useEffect, useRef, useState } from "react";
import { modeForCwd, type WorkspaceMode } from "../lib/conversationMode.ts";

export interface UseConversationModeOptions {
    /** The active workspace, or the active IM conversation (`im://…`). */
    activeCwd: string;
    /** Preference read from disk; undefined means the default. */
    startupMode: WorkspaceMode | undefined;
    /** True once the preference has been read, even when it is undefined. */
    startupReady: boolean;
    /** True once the channel list settled, so the preference can be checked. */
    channelsSettled: boolean;
    /** True when at least one channel instance has credentials stored. */
    canUseChannels: boolean;
}

export interface ConversationModeController {
    mode: WorkspaceMode;
    /** A user-driven switch; it also cancels a pending startup decision. */
    selectMode: (mode: WorkspaceMode) => void;
}

/**
 * Which conversation list the sidebar shows.
 *
 * The startup preference decides the mode once, before any user has
 * interacted. It is applied as soon as it is known rather than after the
 * channel list arrives — a preference the user set should not be delayed by
 * a sidecar handshake — and falls back to the workspace list only if the
 * channel it names turns out to be unusable.
 *
 * After the start, the mode follows the active conversation: opening an IM
 * chat switches to the channel list, moving to a workspace switches back.
 */
export function useConversationMode(
    options: UseConversationModeOptions,
): ConversationModeController {
    const { activeCwd, startupMode, startupReady, channelsSettled, canUseChannels } = options;
    const [mode, setMode] = useState<WorkspaceMode>(() => modeForCwd(activeCwd));
    const startupAppliedRef = useRef(false);
    const userChoseRef = useRef(false);
    const downgradedRef = useRef(false);
    const sawCwdRef = useRef(false);

    // The follow rule runs first so the startup rule wins a shared flush.
    useEffect(() => {
        // The first resolved cwd is the cold start, not a navigation.
        const firstResolve = Boolean(activeCwd) && !sawCwdRef.current;
        if (firstResolve) sawCwdRef.current = true;
        if (!startupAppliedRef.current) return;
        if (!activeCwd) return;
        if (firstResolve) return;
        setMode(modeForCwd(activeCwd));
    }, [activeCwd]);

    useEffect(() => {
        if (startupAppliedRef.current) return;
        if (!startupReady) return;
        startupAppliedRef.current = true;
        if (activeCwd.startsWith(IM_CWD_PREFIX) || activeCwd.startsWith(BOT_CWD_PREFIX)) {
            setMode(modeForCwd(activeCwd));
            return;
        }
        setMode(startupMode ?? "workspace");
    }, [activeCwd, startupMode, startupReady]);

    // A channel preference without a usable channel falls back to the
    // workspace list — the channel may have been unbound after the
    // preference was stored.
    useEffect(() => {
        if (!startupAppliedRef.current) return;
        if (userChoseRef.current || downgradedRef.current) return;
        if (!channelsSettled) return;
        if (startupMode !== "im" || canUseChannels) return;
        downgradedRef.current = true;
        setMode("workspace");
    }, [canUseChannels, channelsSettled, startupMode]);

    const selectMode = useCallback((next: WorkspaceMode) => {
        // A user choice outranks a preference that has not been applied yet.
        startupAppliedRef.current = true;
        userChoseRef.current = true;
        setMode(next);
    }, []);

    return { mode, selectMode };
}
