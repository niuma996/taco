export type {
    CompressionPolicy,
    ParserKind,
    TagName,
    TagScope,
    TagSpec,
} from "@taco-ai/extension-api";

import type { TagName } from "@taco-ai/extension-api";

/** A pinned segment extracted from a message during compression. */
export interface PinnedSegment {
    readonly name: TagName;
    readonly content: string;
    readonly attrs: Readonly<Record<string, string>>;
    /** Unique instance identifier — used to track pinOnce consumption across compressions. */
    readonly instanceId: string;
}

/**
 * Result of parsing a balanced XML tag from a string.
 * `range` is the half-open interval [start, end) in the original string.
 */
export interface BalancedTag {
    readonly inner: string;
    readonly attrs: Readonly<Record<string, string>>;
    readonly range: readonly [number, number];
}
