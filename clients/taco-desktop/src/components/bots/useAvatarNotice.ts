/**
 * Plays one procedural expression when a non-running bot row is hovered or
 * focused, then eases back to the still face. Image avatars do not use this.
 */

import type { BotLiveState } from "@taco-ai/protocol";
import { type RefObject, useEffect, useRef, useState } from "react";
import {
    NOTICE_PLAY_MS,
    NOTICE_SETTLE_MS,
    type NoticeLook,
    pickNoticeLook,
} from "../../lib/botAvatar/noticeLooks";

const NOTICE_ROW = ".bots-sidebar__item, .bot-config-drawer__member-row";

interface NoticeLease {
    setNotice(active: boolean): void;
}

function prefersReducedMotion(): boolean {
    return (
        typeof window.matchMedia === "function" &&
        window.matchMedia("(prefers-reduced-motion: reduce)").matches
    );
}

function isRunning(state: BotLiveState | undefined): boolean {
    return state === "thinking" || state === "speaking" || state === "error";
}

export function useAvatarNotice(
    hostRef: RefObject<HTMLElement | null>,
    liveState: BotLiveState | undefined,
    leaseRef: RefObject<NoticeLease | null>,
): NoticeLook | null {
    const [look, setLook] = useState<NoticeLook | null>(null);
    const liveStateRef = useRef(liveState);
    const releaseRef = useRef<(() => void) | null>(null);
    liveStateRef.current = liveState;

    useEffect(() => {
        const host = hostRef.current;
        const row = host?.closest(NOTICE_ROW);
        if (!row) return;

        let playTimer = 0;
        let settleTimer = 0;
        let playing = false;

        const release = () => {
            window.clearTimeout(playTimer);
            window.clearTimeout(settleTimer);
            playing = false;
            setLook(null);
            leaseRef.current?.setNotice(false);
        };
        releaseRef.current = release;

        const play = () => {
            if (playing) return;
            if (row.classList.contains("is-live")) return;
            if (isRunning(liveStateRef.current)) return;
            if (prefersReducedMotion()) return;
            playing = true;
            setLook(pickNoticeLook());
            leaseRef.current?.setNotice(true);
            playTimer = window.setTimeout(() => {
                setLook(null);
                settleTimer = window.setTimeout(() => {
                    playing = false;
                    leaseRef.current?.setNotice(false);
                }, NOTICE_SETTLE_MS);
            }, NOTICE_PLAY_MS);
        };

        const onFocusIn = (event: Event) => {
            const related = event instanceof FocusEvent ? event.relatedTarget : null;
            if (related instanceof Node && row.contains(related)) return;
            play();
        };

        row.addEventListener("pointerenter", play);
        row.addEventListener("focusin", onFocusIn);
        return () => {
            row.removeEventListener("pointerenter", play);
            row.removeEventListener("focusin", onFocusIn);
            releaseRef.current = null;
            release();
        };
    }, [hostRef, leaseRef]);

    useEffect(() => {
        if (!isRunning(liveState)) return;
        releaseRef.current?.();
    }, [liveState]);

    return look;
}
