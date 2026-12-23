import type { RefObject } from "react";
import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { turnStartAtOrBefore, type UiMessage } from "../lib/chat/chatUtils";

/** Rows mounted on open and added per "show earlier" click, before snapping to a turn start. */
const WINDOW_STEP = 40;

/** How long the expand keeps compensating for rows above the viewport that finish rendering late. */
const ANCHOR_HOLD_MS = 2000;

/**
 * Render only tail WINDOW_STEP rows (snapped to turn start) of long chats; resets on sessionId change, start index fixed while appending so streaming never unmounts above-viewport rows.
 * Avoids seconds of main-thread remark→shiki mount cost on session open.
 * Expanding re-pins distance from bottom on DOM mutations until user scrolls or ANCHOR_HOLD_MS elapses (markdown grows after mount).
 */
export function useMessageWindow(
    messages: readonly UiMessage[],
    sessionId: string | undefined,
    scrollRef: RefObject<HTMLElement | null>,
): { start: number; showEarlier: () => void; revealTo: (index: number) => void } {
    const [state, setState] = useState(() => ({
        sessionId,
        start: initialStart(messages),
        seeded: messages.length > 0,
    }));
    // Re-seed during render (not in an effect) so the first paint of a newly
    // attached session already uses its own window. `seeded` covers a session
    // whose rows arrive after it became active.
    let current = state;
    if (state.sessionId !== sessionId || (!state.seeded && messages.length > 0)) {
        current = { sessionId, start: initialStart(messages), seeded: messages.length > 0 };
        setState(current);
    }
    const start = Math.min(current.start, messages.length);

    // The callbacks read the messages when they are called, so their identity
    // never has to change: a stable navigation callback is what keeps the
    // memoized guide from re-rendering on every streaming token.
    const messagesRef = useRef(messages);
    useLayoutEffect(() => {
        messagesRef.current = messages;
    }, [messages]);

    // The installed anchor's release, so a reveal can cancel it: clearing
    // the pending anchor is not enough once its observer is watching.
    const releaseAnchorRef = useRef<(() => void) | null>(null);

    const pendingAnchor = useRef<number | null>(null);
    const showEarlier = useCallback(() => {
        const el = scrollRef.current;
        if (el) pendingAnchor.current = el.scrollHeight - el.scrollTop;
        setState((s) => ({
            ...s,
            start: turnStartAtOrBefore(messagesRef.current, s.start - WINDOW_STEP),
        }));
    }, [scrollRef]);

    // Reveal an arbitrary row: the window start moves to the turn that holds
    // it, never past the current start. Drops any pending show-earlier anchor,
    // so expanding for a jump does not compensate the scroll position and pull
    // the viewport off the revealed row.
    const revealTo = useCallback((index: number) => {
        releaseAnchorRef.current?.();
        releaseAnchorRef.current = null;
        pendingAnchor.current = null;
        setState((s) => ({
            ...s,
            start: turnStartAtOrBefore(messagesRef.current, Math.max(0, Math.min(index, s.start))),
        }));
    }, []);

    // biome-ignore lint/correctness/useExhaustiveDependencies: start is the trigger — the anchor applies once the expanded rows are in the DOM.
    useLayoutEffect(() => {
        releaseAnchorRef.current = null;
        const el = scrollRef.current;
        const fromBottom = pendingAnchor.current;
        pendingAnchor.current = null;
        if (!el || fromBottom === null) return;
        const pin = (): void => {
            el.scrollTop = el.scrollHeight - fromBottom;
        };
        pin();
        const mo = new MutationObserver(pin);
        mo.observe(el, { childList: true, subtree: true });
        const release = (): void => {
            mo.disconnect();
            clearTimeout(timer);
            for (const type of USER_SCROLL_EVENTS) el.removeEventListener(type, release);
        };
        const timer = setTimeout(release, ANCHOR_HOLD_MS);
        for (const type of USER_SCROLL_EVENTS) {
            el.addEventListener(type, release, { passive: true });
        }
        releaseAnchorRef.current = release;
        return () => {
            release();
            if (releaseAnchorRef.current === release) releaseAnchorRef.current = null;
        };
    }, [start, scrollRef]);

    return { start, showEarlier, revealTo };
}

// Input events rather than `scroll`: the pin itself fires scroll events.
const USER_SCROLL_EVENTS = ["wheel", "touchstart", "keydown", "pointerdown"] as const;

function initialStart(messages: readonly UiMessage[]): number {
    if (messages.length <= WINDOW_STEP) return 0;
    return turnStartAtOrBefore(messages, messages.length - WINDOW_STEP);
}
