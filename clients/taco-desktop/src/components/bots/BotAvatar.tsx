/**
 * Bot avatar: renders uploaded `data:image/*` thumbnails, procedural
 * `morph:<shape>:<color>` live avatars (`BotAvatarAnimated`), or falls back to
 * a display-name initial.
 */

import type { BotLiveState, BotProfile } from "@taco-ai/protocol";
import { parseBotAvatarIdentity } from "../../lib/botAvatar";
import { BotAvatarAnimated } from "./BotAvatarAnimated";

export interface BotAvatarProps {
    readonly bot: Pick<BotProfile, "name" | "avatar" | "isMaster"> | undefined;
    readonly size?: "sm" | "md" | "lg";
    readonly fallbackName?: string;
    /** Runtime live state; absent or "idle" renders a static pose. */
    readonly liveState?: BotLiveState;
    /** Force live animation even when idle (used by BotAvatarPicker preview). */
    readonly forceAnimate?: boolean;
}

export function isBotAvatarImage(value: string | undefined): boolean {
    if (!value) return false;
    return /^data:image\/(?:png|jpeg|jpg|webp|gif);base64,/i.test(value.trim());
}

let graphemeSegmenter: Intl.Segmenter | null | undefined;

function getGraphemeSegmenter(): Intl.Segmenter | null {
    if (graphemeSegmenter === undefined) {
        graphemeSegmenter =
            typeof Intl !== "undefined" && typeof Intl.Segmenter === "function"
                ? new Intl.Segmenter(undefined, { granularity: "grapheme" })
                : null;
    }
    return graphemeSegmenter;
}

function firstGrapheme(raw: string): string {
    const trimmed = raw.trim();
    if (!trimmed) return "";
    const segmenter = getGraphemeSegmenter();
    if (segmenter) {
        const first = segmenter.segment(trimmed)[Symbol.iterator]().next();
        if (!first.done && first.value?.segment) return first.value.segment;
    }
    return Array.from(trimmed)[0] ?? "";
}

export function BotAvatar({
    bot,
    size = "md",
    fallbackName,
    liveState,
    forceAnimate = false,
}: BotAvatarProps) {
    const rawAvatar = bot?.avatar?.trim() ?? "";
    const isImage = isBotAvatarImage(rawAvatar);
    const identity = !isImage ? parseBotAvatarIdentity(rawAvatar) : undefined;
    const label = (bot?.name ?? fallbackName ?? "?").trim();
    // Any stored value that is neither an image nor a procedural identity is
    // drawn as the display-name initial — a stored short string is not a glyph.
    const glyph = isImage || identity ? null : (firstGrapheme(label) || "?").toUpperCase();

    return (
        <span
            className={`bot-avatar bot-avatar--${size}${bot?.isMaster ? " bot-avatar--master" : ""}${
                isImage ? " bot-avatar--image" : ""
            }${identity ? " bot-avatar--animated" : ""}`}
            aria-hidden="true"
        >
            {isImage ? (
                <img className="bot-avatar__img" src={rawAvatar} alt="" />
            ) : identity ? (
                <BotAvatarAnimated
                    identity={identity}
                    liveState={liveState}
                    forceAnimate={forceAnimate}
                />
            ) : (
                glyph
            )}
        </span>
    );
}
