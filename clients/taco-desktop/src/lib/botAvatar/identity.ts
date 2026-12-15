/**
 * Procedural bot avatar identity parsing and serialization (`morph:<shape>:<color>`).
 * Forward-compatible: unknown shape or color ids fall back to defaults instead of breaking.
 */

import { BOT_AVATAR_PREFIX, parseBotAvatar } from "@taco-ai/protocol";
import {
    AVATAR_COLOR_IDS,
    type AvatarColorId,
    DEFAULT_AVATAR_COLOR,
    resolveAvatarColorId,
} from "./palette";
import {
    AVATAR_SHAPE_BY_ID,
    AVATAR_SHAPE_IDS,
    type AvatarShapeId,
    DEFAULT_AVATAR_SHAPE,
} from "./shapes";

export interface BotAvatarIdentity {
    readonly shape: AvatarShapeId;
    readonly color: AvatarColorId;
}

export const DEFAULT_BOT_AVATAR_IDENTITY: BotAvatarIdentity = {
    shape: DEFAULT_AVATAR_SHAPE,
    color: DEFAULT_AVATAR_COLOR,
};

export function serializeBotAvatarIdentity(identity: BotAvatarIdentity): string {
    return `${BOT_AVATAR_PREFIX}${identity.shape}:${identity.color}`;
}

/** Parse a `morph:<shape>:<color>` string into a resolved desktop identity, or undefined if not procedural. */
export function parseBotAvatarIdentity(value: string | undefined): BotAvatarIdentity | undefined {
    if (!value) return undefined;
    const spec = parseBotAvatar(value.trim());
    if (!spec) return undefined;
    const shape: AvatarShapeId = AVATAR_SHAPE_BY_ID.has(spec.shape)
        ? (spec.shape as AvatarShapeId)
        : DEFAULT_AVATAR_SHAPE;
    const color = resolveAvatarColorId(spec.color);
    return { shape, color };
}

/** Pick a deterministic procedural identity for a newly created blank bot. */
export function pickDefaultBotAvatar(seed?: string): string {
    if (!seed) {
        const shape =
            AVATAR_SHAPE_IDS[Math.floor(Math.random() * AVATAR_SHAPE_IDS.length)] ??
            DEFAULT_AVATAR_SHAPE;
        const color =
            AVATAR_COLOR_IDS[Math.floor(Math.random() * AVATAR_COLOR_IDS.length)] ??
            DEFAULT_AVATAR_COLOR;
        return serializeBotAvatarIdentity({ shape, color });
    }
    let hash = 0;
    for (let i = 0; i < seed.length; i++) {
        hash = (hash * 31 + seed.charCodeAt(i)) >>> 0;
    }
    const shape = AVATAR_SHAPE_IDS[hash % AVATAR_SHAPE_IDS.length] ?? DEFAULT_AVATAR_SHAPE;
    const color = AVATAR_COLOR_IDS[(hash >>> 4) % AVATAR_COLOR_IDS.length] ?? DEFAULT_AVATAR_COLOR;
    return serializeBotAvatarIdentity({ shape, color });
}
