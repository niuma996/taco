/**
 * Procedural animated bot avatar backed by `open-bot-avatar`.
 *
 * Uses `still: true` (single static SVG, zero rAF) whenever the bot is idle
 * or exceeds the global concurrency cap, and mounts a live flat Canvas 2D
 * instance only for active states (`thinking` / `speaking` / `error`), a
 * one-shot hover expression, or an explicit picker preview (`forceAnimate`).
 */

import type { BotLiveState } from "@taco-ai/protocol";
import type { AvatarMood, AvatarState } from "open-bot-avatar";
import { type MountedAvatar, mountAvatar } from "open-bot-avatar/dom";
import { useEffect, useRef, useState } from "react";
import {
    avatarAnimationScheduler,
    type BotAvatarIdentity,
    resolveAvatarShape,
    resolveAvatarThemeColors,
    subscribeAvatarThemeChange,
} from "../../lib/botAvatar";
import { useAvatarNotice } from "./useAvatarNotice";

export interface BotAvatarAnimatedProps {
    readonly identity: BotAvatarIdentity;
    readonly liveState?: BotLiveState;
    readonly forceAnimate?: boolean;
}

function mapLiveState(liveState: BotLiveState | undefined): {
    state: AvatarState;
    mood: AvatarMood;
} {
    switch (liveState) {
        case "thinking":
            return { state: "thinking", mood: "neutral" };
        case "speaking":
            return { state: "working", mood: "happy" };
        case "error":
            return { state: "blocked", mood: "neutral" };
        default:
            return { state: "idle", mood: "neutral" };
    }
}

export function BotAvatarAnimated({
    identity,
    liveState,
    forceAnimate = false,
}: BotAvatarAnimatedProps) {
    const hostRef = useRef<HTMLSpanElement | null>(null);
    const mountedRef = useRef<MountedAvatar | null>(null);
    const leaseRef = useRef<ReturnType<typeof avatarAnimationScheduler.acquire> | null>(null);
    const [granted, setGranted] = useState(false);
    const [themeTick, setThemeTick] = useState(0);

    const definition = resolveAvatarShape(identity.shape);
    // Re-resolve CSS tokens to `#rrggbb` whenever color or `data-theme` changes
    // because `open-bot-avatar`'s `still` SVG renderer requires hex colors.
    void themeTick;
    const { color, eyeColor } = resolveAvatarThemeColors(identity.color);
    const { state, mood } = mapLiveState(liveState);
    const noticeLook = useAvatarNotice(hostRef, liveState, leaseRef);
    const showingNotice = noticeLook !== null && granted && state === "idle";
    const shownState = showingNotice ? noticeLook.state : state;
    const shownMood = showingNotice ? noticeLook.mood : mood;
    const still = !granted;

    const initialMountRef = useRef({
        liveState,
        forceAnimate,
        definition,
        color,
        eyeColor,
        state,
        mood,
        still,
    });

    useEffect(() => {
        const init = initialMountRef.current;
        const lease = avatarAnimationScheduler.acquire(
            init.liveState,
            init.forceAnimate,
            setGranted,
        );
        leaseRef.current = lease;
        return () => {
            lease.release();
            leaseRef.current = null;
        };
    }, []);

    useEffect(() => {
        leaseRef.current?.update(liveState, forceAnimate);
    }, [liveState, forceAnimate]);

    useEffect(() => {
        const host = hostRef.current;
        if (!host) return;
        const init = initialMountRef.current;
        const mounted = mountAvatar(host, {
            definition: init.definition,
            color: init.color,
            eyeColor: init.eyeColor,
            state: init.state,
            mood: init.mood,
            still: init.still,
            reducedMotion: "system",
            renderer: "canvas",
            label: "",
        });
        mountedRef.current = mounted;
        const unsubscribeTheme = subscribeAvatarThemeChange(() => {
            setThemeTick((tick) => tick + 1);
        });
        return () => {
            unsubscribeTheme();
            mounted.destroy();
            mountedRef.current = null;
        };
    }, []);

    useEffect(() => {
        mountedRef.current?.update({
            definition,
            color,
            eyeColor,
            state: shownState,
            mood: shownMood,
            still,
        });
    }, [definition, color, eyeColor, shownState, shownMood, still]);

    return (
        <span
            ref={hostRef}
            className="bot-avatar-animated-host"
            data-avatar-shape={identity.shape}
            data-avatar-color={identity.color}
            data-avatar-state={typeof shownState === "string" ? shownState : shownState.id}
            data-avatar-notice={showingNotice ? noticeLook.id : undefined}
            data-avatar-still={still ? "true" : "false"}
        />
    );
}
