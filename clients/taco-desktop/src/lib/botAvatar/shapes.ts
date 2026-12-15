/**
 * Taco-authored geometric avatar silhouettes conforming to the `open-bot-avatar` v1
 * contract (single clockwise filled path in `0 0 100 100` + face-first eye placement).
 */

import type { AvatarDefinition } from "open-bot-avatar";

export const AVATAR_SHAPE_IDS = [
    "orb",
    "squircle",
    "pebble",
    "capsule",
    "triangle",
    "hexagon",
    "cloud",
    "droplet",
] as const;

export type AvatarShapeId = (typeof AVATAR_SHAPE_IDS)[number];

export const DEFAULT_AVATAR_SHAPE: AvatarShapeId = "orb";

export const AVATAR_SHAPES: readonly (AvatarDefinition & { readonly id: AvatarShapeId })[] = [
    {
        version: 1,
        id: "orb",
        name: "Orb",
        body: {
            path: "M50 14A36 36 0 1 1 50 86A36 36 0 1 1 50 14Z",
        },
        eyes: { x: 50, y: 49, spacing: 18, scale: 1.2 },
    },
    {
        version: 1,
        id: "squircle",
        name: "Squircle",
        body: {
            path: "M30 14H70C81 14 86 19 86 30V70C86 81 81 86 70 86H30C19 86 14 81 14 70V30C14 19 19 14 30 14Z",
        },
        eyes: { x: 50, y: 49, spacing: 18, scale: 1.2 },
    },
    {
        version: 1,
        id: "pebble",
        name: "Pebble",
        body: {
            path: "M48 15C68 15 86 27 87 48C88 69 73 85 51 86C29 87 13 73 13 52C13 30 28 15 48 15Z",
        },
        eyes: { x: 50, y: 50, spacing: 18, scale: 1.2 },
    },
    {
        version: 1,
        id: "capsule",
        name: "Capsule",
        body: {
            path: "M50 12C68 12 78 22 78 38V62C78 78 68 88 50 88C32 88 22 78 22 62V38C22 22 32 12 50 12Z",
        },
        eyes: { x: 50, y: 46, spacing: 16, scale: 1.15 },
    },
    {
        version: 1,
        id: "triangle",
        name: "Triangle",
        body: {
            path: "M42 20C46 13 54 13 58 20L83 66C87 74 82 84 73 84H27C18 84 13 74 17 66Z",
        },
        eyes: { x: 50, y: 57, spacing: 16, scale: 1.1 },
    },
    {
        version: 1,
        id: "hexagon",
        name: "Hexagon",
        body: {
            path: "M45 14C48 12 52 12 55 14L81 29C84 31 86 34 86 38V62C86 66 84 69 81 71L55 86C52 88 48 88 45 86L19 71C16 69 14 66 14 62V38C14 34 16 31 19 29Z",
        },
        eyes: { x: 50, y: 50, spacing: 18, scale: 1.2 },
    },
    {
        version: 1,
        id: "cloud",
        name: "Cloud",
        body: {
            path: "M34 26C40 16 56 15 65 23C76 23 86 32 86 44C90 54 84 68 74 72C68 80 56 83 46 80C34 83 21 76 17 64C10 56 12 40 22 34C24 29 29 26 34 26Z",
        },
        eyes: { x: 50, y: 51, spacing: 17, scale: 1.15 },
    },
    {
        version: 1,
        id: "droplet",
        name: "Droplet",
        body: {
            path: "M50 13C57 22 80 42 80 58C80 75 67 87 50 87C33 87 20 75 20 58C20 42 43 22 50 13Z",
        },
        eyes: { x: 50, y: 57, spacing: 16, scale: 1.15 },
    },
];

export const AVATAR_SHAPE_BY_ID: ReadonlyMap<string, AvatarDefinition> = new Map(
    AVATAR_SHAPES.map((shape) => [shape.id, shape]),
);

const DEFAULT_SHAPE_DEF = AVATAR_SHAPES[0] as AvatarDefinition;

export function resolveAvatarShape(shapeId: string): AvatarDefinition {
    return AVATAR_SHAPE_BY_ID.get(shapeId) ?? DEFAULT_SHAPE_DEF;
}
