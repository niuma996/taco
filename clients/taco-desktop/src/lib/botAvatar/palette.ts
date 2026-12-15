/**
 * Token-driven palette registry for procedural bot avatars.
 * Stores only CSS custom property names — concrete values live in `theme.css`.
 */

export const AVATAR_COLOR_IDS = [
    "ink",
    "frost",
    "aurora",
    "amber",
    "ember",
    "plum",
    "slate",
    "snow",
] as const;

export type AvatarColorId = (typeof AVATAR_COLOR_IDS)[number];

export const DEFAULT_AVATAR_COLOR: AvatarColorId = "ink";

export interface AvatarColorEntry {
    readonly id: AvatarColorId;
    readonly token: `--avatar-palette-${AvatarColorId}`;
}

export const AVATAR_COLORS: readonly AvatarColorEntry[] = AVATAR_COLOR_IDS.map((id) => ({
    id,
    token: `--avatar-palette-${id}`,
}));

const COLOR_SET: ReadonlySet<string> = new Set(AVATAR_COLOR_IDS);

export function resolveAvatarColorId(colorId: string): AvatarColorId {
    return COLOR_SET.has(colorId) ? (colorId as AvatarColorId) : DEFAULT_AVATAR_COLOR;
}

export function avatarColorVar(colorId: AvatarColorId): string {
    return `var(--avatar-palette-${colorId})`;
}
