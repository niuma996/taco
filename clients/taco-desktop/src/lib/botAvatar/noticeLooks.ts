/**
 * Short hover expressions for a still procedural avatar.
 *
 * Status poses (thinking, working, blocked) stay reserved for live state, so a
 * hover never looks like the bot started a turn. These borrow that motion
 * language — a hop, a glance, a wink, a reply bob — and end back at rest.
 */

import type {
    AvatarMood,
    AvatarState,
    AvatarStateDefinition,
    Pose,
    StateContext,
} from "open-bot-avatar";

export const NOTICE_PLAY_MS = 980;
export const NOTICE_SETTLE_MS = 420;

const PLAY_S = NOTICE_PLAY_MS / 1000;

export interface NoticeLook {
    readonly id: string;
    readonly state: AvatarState | AvatarStateDefinition;
    readonly mood: AvatarMood;
}

function humpAt(ctx: StateContext): number {
    const age = Math.max(0, ctx.stateAge ?? 0);
    const p = Math.min(age / PLAY_S, 1);
    return Math.sin(Math.PI * p);
}

function glance(ctx: StateContext): Partial<Pose> {
    const pose = ctx.rest();
    if (ctx.reducedMotion) return pose;
    const hump = humpAt(ctx);
    const side = Math.abs(ctx.seed) % 2 < 1 ? 1 : -1;
    pose.gazeX = 0.65 * hump * side;
    pose.roll = 5 * hump * side;
    pose.yaw += 0.08 * hump * side;
    return pose;
}

function wink(ctx: StateContext): Partial<Pose> {
    const pose = ctx.rest();
    if (ctx.reducedMotion) return pose;
    const hump = humpAt(ctx);
    pose.eyes = { arc: 0.85 * hump, slit: 0 };
    pose.squintL = hump;
    pose.blink = 0;
    return pose;
}

function bob(ctx: StateContext): Partial<Pose> {
    const pose = ctx.rest();
    if (ctx.reducedMotion) return pose;
    const age = Math.max(0, ctx.stateAge ?? 0);
    const fade = humpAt(ctx);
    const beat = Math.sin((Math.PI * 2 * age) / 0.45);
    pose.lift = -0.7 * Math.abs(beat) * fade;
    pose.roll = 2.5 * beat * fade;
    pose.gazeX = 0.45 * Math.sin(Math.PI * Math.min(age / PLAY_S, 1));
    pose.squintL = 0.18;
    pose.squintR = 0.18;
    return pose;
}

function custom(id: string, pose: AvatarStateDefinition["pose"]): NoticeLook {
    return { id, state: { id: `notice-${id}`, pose }, mood: "neutral" };
}

export const NOTICE_LOOKS: readonly NoticeLook[] = [
    { id: "hop", state: "idle", mood: "happy" },
    custom("glance", glance),
    custom("wink", wink),
    custom("bob", bob),
];

export function pickNoticeLook(random: () => number = Math.random): NoticeLook {
    const index = Math.min(NOTICE_LOOKS.length - 1, Math.floor(random() * NOTICE_LOOKS.length));
    return NOTICE_LOOKS[index] ?? NOTICE_LOOKS[0];
}
