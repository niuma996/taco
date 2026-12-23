/**
 * useStableCallback — ref-backed reference-stable callback wrapper so effects/memo deps stay stable without rebuilding listeners per render (pre-useEvent pattern).
 */
import { useCallback, useRef } from "react";

export function useStableCallback<T extends (...args: never[]) => unknown>(fn: T): T {
    const ref = useRef(fn);
    ref.current = fn;
    return useCallback((...args: Parameters<T>) => ref.current(...args), []) as T;
}
