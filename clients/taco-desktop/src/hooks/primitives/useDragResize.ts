/**
 * useDragResize — pointer resize for right-anchored panel in caller units (pixelsPerUnit scales delta).
 * Persists unclamped requested; exposed width is clamp(requested) derived during render (survives temporary squeeze).
 * Listeners attach on pointerdown, removed by stop (fresh clamp/onCommit closure), handling pointercancel/blur so cursor never sticks.
 */
import { useCallback, useMemo, useRef, useState } from "react";

import { applyWithoutTransition, holdTransitionSuppressed } from "./resizeTransition";
import { useStableCallback } from "./useStableCallback";

export interface DragHandleProps {
    role: "separator";
    "aria-orientation": "vertical";
    "aria-valuenow": number;
    "aria-valuemin": number;
    "aria-valuemax": number;
    tabIndex: 0;
    onPointerDown: (e: React.PointerEvent) => void;
    onDoubleClick: () => void;
    onKeyDown: (e: React.KeyboardEvent) => void;
}

export function useDragResize({
    initial,
    min,
    max,
    clamp,
    pixelsPerUnit = 1,
    step = 16,
    stepFast = 64,
    ariaValue = (value) => value,
    ariaMin,
    resetTo,
    onCommit,
}: {
    initial: number;
    /** Hard lower bound of the requested value. */
    min: number;
    /** Hard upper bound of the requested value. */
    max: number;
    /** Applied to the request while rendering; owns the layout-aware bound. */
    clamp: (raw: number) => number;
    /** Pixels per unit of the value domain — a share's base width. */
    pixelsPerUnit?: number;
    /** Keyboard step, in value units. */
    step?: number;
    /** Keyboard step with Shift held. */
    stepFast?: number;
    /** Formats the exposed aria values (a share as a percentage, say). */
    ariaValue?: (value: number) => number;
    /**
     * Reachable lower bound to announce, when it is narrower than `min`.
     * The hard bound can be wider than anything the layout allows — a share
     * whose floor is 30% of the chat area, say — and announcing a range the
     * user cannot reach is a lie to a screen reader.
     */
    ariaMin?: number;
    /** Double-click target; defaults to `initial`. */
    resetTo?: number;
    /** Receives the user's request, not the clamped value. */
    onCommit: (value: number) => void;
}): { width: number; handleProps: DragHandleProps; reset: () => void } {
    const [requested, setRequested] = useState(initial);
    // Mirrors the request for synchronous reads inside closures (the drag
    // handlers, onKeyDown) without pulling it into their deps.
    const requestedRef = useRef(requested);
    requestedRef.current = requested;

    // Derived, not stored: the bound moves with the layout (window resize,
    // sidebar collapse), so clamping on every render keeps the value and the
    // bound in step without an effect that lags a frame behind the layout.
    const width = clamp(requested);
    const widthRef = useRef(width);
    widthRef.current = width;

    // The reset target is fixed at mount: the caller's `initial` may follow
    // the persisted preference, and a reset that followed it would be a no-op.
    const resetTarget = useRef(resetTo ?? initial).current;

    const onCommitStable = useStableCallback(onCommit);
    const hardClamp = useCallback(
        (value: number) => Math.min(max, Math.max(min, value)),
        [max, min],
    );

    const commit = useCallback(
        (next: number) => {
            const bounded = hardClamp(next);
            setRequested(bounded);
            requestedRef.current = bounded;
            onCommitStable(bounded);
        },
        [hardClamp, onCommitStable],
    );

    const onPointerDown = useCallback(
        (e: React.PointerEvent) => {
            const startX = e.clientX;
            const startValue = widthRef.current;
            const unit = Math.max(1, pixelsPerUnit);
            document.body.style.setProperty("user-select", "none");
            document.body.style.setProperty("cursor", "col-resize");
            const release = holdTransitionSuppressed();

            const onMove = (ev: PointerEvent) => {
                // Panel is right-anchored: moving the pointer left must widen it.
                const next = hardClamp(startValue + (startX - ev.clientX) / unit);
                setRequested(next);
                requestedRef.current = next;
            };

            const stop = () => {
                window.removeEventListener("pointermove", onMove);
                window.removeEventListener("pointerup", stop);
                window.removeEventListener("pointercancel", stop);
                window.removeEventListener("blur", stop);
                document.body.style.removeProperty("user-select");
                document.body.style.removeProperty("cursor");
                release();
                onCommitStable(requestedRef.current);
            };

            window.addEventListener("pointermove", onMove);
            window.addEventListener("pointerup", stop);
            window.addEventListener("pointercancel", stop);
            window.addEventListener("blur", stop);
        },
        [hardClamp, onCommitStable, pixelsPerUnit],
    );

    const reset = useCallback(() => commit(resetTarget), [commit, resetTarget]);

    const onKeyDown = useCallback(
        (e: React.KeyboardEvent) => {
            const delta = e.shiftKey ? stepFast : step;
            if (e.key === "ArrowLeft") {
                e.preventDefault();
                // The width lands at once: animating it makes the panel crawl
                // behind the key press. The drag path suppresses the
                // transition for the whole gesture instead.
                applyWithoutTransition(() => commit(widthRef.current + delta));
            } else if (e.key === "ArrowRight") {
                e.preventDefault();
                applyWithoutTransition(() => commit(widthRef.current - delta));
            }
        },
        [commit, step, stepFast],
    );

    const ariaNow = ariaValue(width);
    const ariaMinVal = ariaValue(ariaMin ?? min);
    const ariaMaxVal = ariaValue(max);
    const handleProps = useMemo<DragHandleProps>(
        () => ({
            role: "separator",
            "aria-orientation": "vertical",
            "aria-valuenow": ariaNow,
            "aria-valuemin": ariaMinVal,
            "aria-valuemax": ariaMaxVal,
            tabIndex: 0,
            onPointerDown,
            onDoubleClick: reset,
            onKeyDown,
        }),
        [ariaNow, ariaMinVal, ariaMaxVal, onPointerDown, reset, onKeyDown],
    );

    return { width, reset, handleProps };
}
