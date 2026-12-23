/**
 * useAutoClearError — one auto-expiring transient error slot per pane.
 * Normalizes unknown thrown values via instanceof Error (never renders 'undefined' for rejected strings/objects), restarts single pending timer on new error so old timer can't clear newer message, and cleans timer on unmount.
 */

import { useCallback, useEffect, useRef, useState } from "react";

/** How long a transient pane error stays on screen. */
const PANE_ERROR_CLEAR_MS = 4000;

export interface UseAutoClearErrorResult {
    error: string | null;
    /** Record a failure; clears itself after PANE_ERROR_CLEAR_MS. */
    fail: (e: unknown) => void;
    /** Clear now — call before starting a request so stale text doesn't linger. */
    clearError: () => void;
}

export function useAutoClearError(): UseAutoClearErrorResult {
    const [error, setError] = useState<string | null>(null);
    const timerRef = useRef<number | undefined>(undefined);

    const cancelTimer = useCallback(() => {
        if (timerRef.current !== undefined) {
            window.clearTimeout(timerRef.current);
            timerRef.current = undefined;
        }
    }, []);

    // Unmount only: a pending timer must not fire into a dead component.
    useEffect(() => cancelTimer, [cancelTimer]);

    const clearError = useCallback(() => {
        cancelTimer();
        setError(null);
    }, [cancelTimer]);

    const fail = useCallback(
        (e: unknown) => {
            cancelTimer();
            setError(e instanceof Error ? e.message : String(e));
            timerRef.current = window.setTimeout(() => {
                timerRef.current = undefined;
                setError(null);
            }, PANE_ERROR_CLEAR_MS);
        },
        [cancelTimer],
    );

    return { error, fail, clearError };
}
