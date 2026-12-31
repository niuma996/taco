import type { RefObject } from "react";
import { useCallback, useLayoutEffect, useMemo, useRef, useSyncExternalStore } from "react";
import { isScrollbarPress, scrollbarEventTarget } from "../../lib/overlayScrollbars";

const NEAR_BOTTOM_PX = 80;

/** A scroll this soon after wheel / touch / key / scrollbar input counts as the user's. */
const USER_INPUT_WINDOW_MS = 250;

/** Keys that scroll a focused container upward. */
const UPWARD_KEYS = new Set(["ArrowUp", "PageUp", "Home"]);

/** Keys that scroll a focused container downward. */
const DOWNWARD_KEYS = new Set(["ArrowDown", "PageDown", "End", " ", "Spacebar"]);

function isEditableTarget(target: EventTarget | null): boolean {
    if (!(target instanceof HTMLElement)) return false;
    return (
        target.tagName === "TEXTAREA" ||
        target.tagName === "INPUT" ||
        target.tagName === "SELECT" ||
        target.isContentEditable
    );
}

/**
 * Keeps scroll container pinned to bottom while content grows unless user scrolled up; snaps on mount and resetKey change before paint. Ref must stay on element (observers attach to node).
 * Re-arms at bottom or within 80px only after near-bottom user input; unpins only on upward user move (wheel/touch/key/scrollbar window).
 * pin re-sticks/snaps immediately and clears unpin; unpin stops follow regardless of near-bottom so programmatic scroll doesn't re-arm.
 */
interface StickToBottomSnapshot {
    readonly isPinned: boolean;
    readonly isScrollable: boolean;
}

export interface StickToBottomController {
    readonly pin: () => void;
    readonly unpin: () => void;
    readonly subscribe: (listener: () => void) => () => void;
    readonly getSnapshot: () => StickToBottomSnapshot;
}

const INITIAL_STICK_SNAPSHOT: StickToBottomSnapshot = {
    isPinned: true,
    isScrollable: false,
};

/**
 * External-store controller for bottom-pin state so scroll threshold crossings
 * only re-render the tiny leaf components that subscribe (e.g. the scroll-to-
 * bottom pill) instead of the entire message list host.
 */
export function useStickToBottomController(
    ref: RefObject<HTMLElement | null>,
    resetKey?: unknown,
): StickToBottomController {
    const pinRef = useRef<() => void>(() => {});
    const unpinRef = useRef<() => void>(() => {});
    const snapshotRef = useRef<StickToBottomSnapshot>(INITIAL_STICK_SNAPSHOT);
    const listenersRef = useRef(new Set<() => void>());

    const updateSnapshot = useCallback((isPinned: boolean, isScrollable: boolean) => {
        const prev = snapshotRef.current;
        if (prev.isPinned === isPinned && prev.isScrollable === isScrollable) return;
        snapshotRef.current = { isPinned, isScrollable };
        for (const listener of listenersRef.current) listener();
    }, []);

    // biome-ignore lint/correctness/useExhaustiveDependencies: resetKey is the trigger only; it is not read inside the effect.
    useLayoutEffect(() => {
        const el = ref.current;
        if (!el) return;
        let rafId: number | null = null;
        let stick = true;
        let lastReportedPinned = true;
        const setStick = (next: boolean): void => {
            stick = next;
            if (lastReportedPinned !== next) {
                lastReportedPinned = next;
                updateSnapshot(next, lastReportedScrollable);
            }
        };
        // An explicit unpin outranks the proximity heuristic: the caller took
        // over the scroll position, so no scroll event may re-arm the follow.
        let explicitlyUnpinned = false;
        let lastUserInputAt = Number.NEGATIVE_INFINITY;
        let draggingScrollbar = false;

        const hasOverflow = (): boolean => el.scrollHeight - el.clientHeight > 1;
        let lastReportedScrollable = hasOverflow();
        updateSnapshot(true, lastReportedScrollable);
        const syncScrollable = (): boolean => {
            const next = hasOverflow();
            if (lastReportedScrollable !== next) {
                lastReportedScrollable = next;
                updateSnapshot(lastReportedPinned, next);
            }
            if (!next && !explicitlyUnpinned) {
                setStick(true);
            }
            return next;
        };

        const snap = (): void => {
            el.scrollTo({ top: el.scrollHeight });
            lastTop = el.scrollTop;
        };
        let lastTop = 0;
        snap();

        const userActive = (): boolean =>
            draggingScrollbar || performance.now() - lastUserInputAt < USER_INPUT_WINDOW_MS;

        const onScroll = (): void => {
            syncScrollable();
            const top = el.scrollTop;
            const distance = el.scrollHeight - top - el.clientHeight;
            // At the very bottom first: content shrinking clamps scrollTop
            // down, which must not read as the user scrolling up.
            if (distance <= 1) {
                if (explicitlyUnpinned) {
                    // The user came back to the bottom on their own: the
                    // follow is armed again. A programmatic scroll must not
                    // re-arm it, so the user input decides.
                    if (userActive()) {
                        explicitlyUnpinned = false;
                        setStick(true);
                    }
                } else {
                    setStick(true);
                }
            } else if (top < lastTop) {
                if (userActive()) setStick(false);
            } else if (distance <= NEAR_BOTTOM_PX) {
                if (!explicitlyUnpinned) setStick(true);
            }
            lastTop = top;
        };
        const markInput = (): void => {
            lastUserInputAt = performance.now();
        };
        const onWheel = (e: WheelEvent): void => {
            markInput();
            // Unpin on the gesture itself: at the bottom, the first notch can
            // land before the scroll it causes, and the follow-up snap would
            // otherwise eat it.
            if (e.deltaY < 0 && syncScrollable()) setStick(false);
        };
        const onKeyDown = (e: KeyboardEvent): void => {
            if (isEditableTarget(e.target)) return;
            if (UPWARD_KEYS.has(e.key)) {
                markInput();
                if (syncScrollable()) setStick(false);
                return;
            }
            // A downward key is user activity too: it must be able to bring
            // the follow back.
            if (DOWNWARD_KEYS.has(e.key)) markInput();
        };
        const onPointerDown = (e: PointerEvent): void => {
            if (!isScrollbarPress(e, el)) return;
            draggingScrollbar = true;
            markInput();
        };
        const onPointerUp = (): void => {
            if (!draggingScrollbar) return;
            draggingScrollbar = false;
            markInput();
        };

        el.addEventListener("scroll", onScroll, { passive: true });
        el.addEventListener("wheel", onWheel, { passive: true });
        el.addEventListener("touchmove", markInput, { passive: true });
        el.addEventListener("keydown", onKeyDown);
        const pointerTarget = scrollbarEventTarget(el);
        pointerTarget.addEventListener("pointerdown", onPointerDown);
        window.addEventListener("pointerup", onPointerUp);
        window.addEventListener("pointercancel", onPointerUp);

        const schedule = (): void => {
            syncScrollable();
            if (!stick || draggingScrollbar) return;
            if (rafId !== null) return;
            rafId = requestAnimationFrame(() => {
                rafId = null;
                syncScrollable();
                if (stick && !draggingScrollbar) snap();
            });
        };
        const ro = new ResizeObserver(schedule);
        ro.observe(el);
        const observeChildren = (): void => {
            // observe() on an already-observed node is a no-op, and removed
            // nodes drop out of a ResizeObserver on their own.
            for (const child of el.children) {
                // The thumb changes size with the viewport and never adds content.
                if (!child.hasAttribute("data-taco-scrollbar")) ro.observe(child);
            }
        };
        observeChildren();
        const mo = new MutationObserver(() => {
            observeChildren();
            schedule();
        });
        mo.observe(el, { childList: true, subtree: true, characterData: true });

        pinRef.current = () => {
            syncScrollable();
            setStick(true);
            explicitlyUnpinned = false;
            snap();
        };
        // Explicit unpin: no user input involved, so the follow has to stop
        // on request. The queued follow is cancelled too, or it would snap
        // once more before the caller could take over the scroll position.
        unpinRef.current = () => {
            syncScrollable();
            setStick(false);
            explicitlyUnpinned = true;
            if (rafId !== null) {
                cancelAnimationFrame(rafId);
                rafId = null;
            }
        };

        return () => {
            el.removeEventListener("scroll", onScroll);
            el.removeEventListener("wheel", onWheel);
            el.removeEventListener("touchmove", markInput);
            el.removeEventListener("keydown", onKeyDown);
            pointerTarget.removeEventListener("pointerdown", onPointerDown);
            window.removeEventListener("pointerup", onPointerUp);
            window.removeEventListener("pointercancel", onPointerUp);
            mo.disconnect();
            ro.disconnect();
            if (rafId !== null) cancelAnimationFrame(rafId);
            pinRef.current = () => {};
            unpinRef.current = () => {};
        };
    }, [ref, resetKey, updateSnapshot]);

    const pin = useCallback(() => pinRef.current(), []);
    const unpin = useCallback(() => unpinRef.current(), []);
    const subscribe = useCallback((listener: () => void) => {
        listenersRef.current.add(listener);
        return () => {
            listenersRef.current.delete(listener);
        };
    }, []);
    const getSnapshot = useCallback(() => snapshotRef.current, []);

    return useMemo(
        () => ({ pin, unpin, subscribe, getSnapshot }),
        [pin, unpin, subscribe, getSnapshot],
    );
}

export function useStickToBottom(
    ref: RefObject<HTMLElement | null>,
    resetKey?: unknown,
): { pin: () => void; unpin: () => void; isPinned: boolean; isScrollable: boolean } {
    const controller = useStickToBottomController(ref, resetKey);
    const snapshot = useSyncExternalStore(controller.subscribe, controller.getSnapshot);
    return {
        pin: controller.pin,
        unpin: controller.unpin,
        isPinned: snapshot.isPinned,
        isScrollable: snapshot.isScrollable,
    };
}
