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
 * Chooses sidebar conversation list mode (workspace vs channel).
 * Startup preference applied once as soon as known (not delayed by channel handshake), falling back to workspace list only if named channel unusable.
 * After start, mode follows active conversation (opening IM chat → channel list, workspace → workspace list).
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
