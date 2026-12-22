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

// FNV-1a + Murmur3 avalanche: batch tool call ids differ only in their last
// characters, and plain `hash * 31 + c` correlates `hash >>> 4` across them.
function hashSeed(seed: string): number {
    let hash = 0x811c9dc5;
    for (let i = 0; i < seed.length; i++) {
        hash = Math.imul(hash ^ seed.charCodeAt(i), 0x01000193) >>> 0;
    }
    hash = Math.imul(hash ^ (hash >>> 16), 0x85ebca6b) >>> 0;
    hash = Math.imul(hash ^ (hash >>> 13), 0xc2b2ae35) >>> 0;
    return (hash ^ (hash >>> 16)) >>> 0;
}

function seededIdentity(seed: string): BotAvatarIdentity {
    const hash = hashSeed(seed);
    const shape = AVATAR_SHAPE_IDS[hash % AVATAR_SHAPE_IDS.length] ?? DEFAULT_AVATAR_SHAPE;
    const color = AVATAR_COLOR_IDS[(hash >>> 8) % AVATAR_COLOR_IDS.length] ?? DEFAULT_AVATAR_COLOR;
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
    return serializeBotAvatarIdentity(seededIdentity(seed));
}

/**
 * Assign identities in seed order, preferring unused colors and then unused
 * shape+color combinations. Appending seeds never changes earlier assignments.
 */
export function assignDistinctBotAvatars(seeds: readonly string[]): Map<string, string> {
    const assigned = new Map<string, string>();
    const usedColors = new Set<AvatarColorId>();
    const usedAvatars = new Set<string>();
    for (const seed of seeds) {
        if (assigned.has(seed)) continue;
        const preferred = seededIdentity(seed);
        const colorStart = AVATAR_COLOR_IDS.indexOf(preferred.color);
        const shapeStart = AVATAR_SHAPE_IDS.indexOf(preferred.shape);
        let chosen: BotAvatarIdentity | undefined;
        for (let offset = 0; offset < AVATAR_COLOR_IDS.length && !chosen; offset++) {
            const color = AVATAR_COLOR_IDS[(colorStart + offset) % AVATAR_COLOR_IDS.length];
            if (color && !usedColors.has(color)) chosen = { shape: preferred.shape, color };
        }
        for (let i = 0; !chosen && i < AVATAR_SHAPE_IDS.length; i++) {
            const shape = AVATAR_SHAPE_IDS[(shapeStart + i) % AVATAR_SHAPE_IDS.length];
            for (let j = 0; !chosen && shape && j < AVATAR_COLOR_IDS.length; j++) {
                const color = AVATAR_COLOR_IDS[(colorStart + j) % AVATAR_COLOR_IDS.length];
                if (color && !usedAvatars.has(serializeBotAvatarIdentity({ shape, color }))) {
                    chosen = { shape, color };
                }
            }
        }
        const identity = chosen ?? preferred;
        usedColors.add(identity.color);
        usedAvatars.add(serializeBotAvatarIdentity(identity));
        assigned.set(seed, serializeBotAvatarIdentity(identity));
    }
    return assigned;
}
