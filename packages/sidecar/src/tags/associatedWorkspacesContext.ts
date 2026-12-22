/**
 * `associated_workspaces` tag — context hook.
 *
 * Tells the model which directories the workspace is associated with, so it
 * can `cd` into them and read files there. The paths are injected per turn
 * rather than baked into the system prompt: the set is user configuration
 * that can change while a session is live, and the system prompt is the
 * model's KV-cache prefix — rewriting it would cost a cache miss on every
 * change.
 *
 * The tag is `drop` at compaction, so the next call after a compact
 * re-injects it. Unchanged content already in the window is not re-appended
 * — the same guard `<instructions>` uses, for the same reason: a re-append
 * rewrites the tail of the context and loses the cache.
 *
 * An empty set injects nothing: a workspace with no associations has
 * nothing to say about it, and a tag naming zero directories is noise.
 */

import { homedir } from "node:os";
import type { ContextEvent, ContextResult } from "@taco-ai/extension-api";
import {
    type DisambiguateWorkspaceNamesOptions,
    disambiguateWorkspaceNames as disambiguateWorkspaceNamesCore,
} from "@taco-ai/protocol";
import type { AgentMessage } from "../runtime/pi/types.ts";
import { appendUserTag } from "./appendUserTag.ts";
import { findBalancedTagsSkippingFences } from "./fenceAware.ts";
import { escapeTagText, tagWrap } from "./xmlTag.ts";

export type AssociatedWorkspacesMode = "paths" | "labeled-paths" | "names-only";

export interface AssociatedWorkspacesContextSnapshot {
    readonly mode: AssociatedWorkspacesMode;
    readonly roots: readonly string[];
}

export interface BuildAssociatedWorkspacesContextHookOptions {
    /**
     * The workspace's associated directories, resolved on every call so a
     * grant added or removed mid-session reaches the next turn.
     */
    getRoots?: () => readonly string[];
    /**
     * Mode-aware snapshot resolver for channel surfaces (`names-only` /
     * `labeled-paths`) and desktop surfaces (`paths`). When omitted, falls
     * back to `getRoots` with mode `"paths"`.
     */
    getContext?: () => AssociatedWorkspacesContextSnapshot;
}

const ASSOCIATED_WORKSPACES_HEADER =
    "Authorized directories associated with this workspace. You may pass their full paths to file, search, or shell tools when relevant to the user's request (check here if a referenced file or topic is not in the current working directory):";

const ASSOCIATED_WORKSPACES_LABELED_HEADER =
    "Authorized directories associated with this workspace. You may pass their full `path` values internally to file, search, shell, or workspace-delegation tools when relevant; when mentioning a workspace to the user, refer to it by `name` (never expose raw host absolute paths):";

const ASSOCIATED_WORKSPACES_NAMES_ONLY_HEADER =
    "Associated workspaces (name only; direct filesystem and shell tools are disabled in this channel):";

function headerForMode(mode: AssociatedWorkspacesMode): string {
    switch (mode) {
        case "paths":
            return ASSOCIATED_WORKSPACES_HEADER;
        case "labeled-paths":
            return ASSOCIATED_WORKSPACES_LABELED_HEADER;
        case "names-only":
            return ASSOCIATED_WORKSPACES_NAMES_ONLY_HEADER;
    }
}

/**
 * Compute minimal unique suffix names for associated workspace paths without
 * exposing `$HOME` or filesystem root prefixes.
 *
 * Delegates to `@taco-ai/protocol`'s shared helper, defaulting `homeDir` to
 * Node's `homedir()`.
 */
export function disambiguateWorkspaceNames(
    roots: readonly string[],
    options?: DisambiguateWorkspaceNamesOptions,
): string[] {
    return disambiguateWorkspaceNamesCore(roots, {
        homeDir: options?.homeDir ?? homedir(),
        stripUserHomePrefix: options?.stripUserHomePrefix ?? true,
    });
}

function renderEntries(mode: AssociatedWorkspacesMode, roots: readonly string[]): string[] {
    if (mode === "paths") {
        return roots.map((r) => `- ${escapeTagText(r)}`);
    }
    const names = disambiguateWorkspaceNames(roots);
    if (mode === "names-only") {
        return names.map((name) => `- ${escapeTagText(name)}`);
    }
    return roots.map(
        (root, idx) =>
            `- name: ${escapeTagText(names[idx] ?? "workspace")} | path: ${escapeTagText(root)}`,
    );
}

function renderTag(header: string, entries: readonly string[]): string {
    return tagWrap("associated_workspaces", [header, ...entries].join("\n"));
}

export function buildAssociatedWorkspacesContextHook(
    opts: BuildAssociatedWorkspacesContextHookOptions,
): (event: ContextEvent) => ContextResult | undefined {
    return (event: ContextEvent): ContextResult | undefined => {
        const snapshot: AssociatedWorkspacesContextSnapshot = opts.getContext
            ? opts.getContext()
            : { mode: "paths", roots: opts.getRoots?.() ?? [] };
        const uniqueRoots = [...new Set(snapshot.roots.filter((r) => r.length > 0))];
        if (uniqueRoots.length === 0) return undefined;
        const header = headerForMode(snapshot.mode);
        const entries = renderEntries(snapshot.mode, uniqueRoots);
        if (hasSameRenderedTag(event.messages, header, entries)) return undefined;
        appendUserTag(event.messages, renderTag(header, entries));
        return { messages: event.messages };
    };
}

/**
 * True when the latest `<associated_workspaces>` tag in the window already
 * matches the current mode header and entry set (order-insensitive on entries,
 * mode-sensitive on header so policy flips re-inject immediately).
 */
function hasSameRenderedTag(
    messages: ReadonlyArray<AgentMessage>,
    expectedHeader: string,
    expectedEntries: readonly string[],
): boolean {
    const expectedSorted = [...expectedEntries].sort();
    for (let i = messages.length - 1; i >= 0; i -= 1) {
        const msg = messages[i];
        const content = (msg as { content?: unknown }).content;
        let text: string;
        if (typeof content === "string") {
            if (!content.includes("<associated_workspaces")) continue;
            text = content;
        } else if (Array.isArray(content)) {
            let hasTag = false;
            for (const block of content as { text?: string }[]) {
                if (block.text?.includes("<associated_workspaces")) {
                    hasTag = true;
                    break;
                }
            }
            if (!hasTag) continue;
            text = (content as { text?: string }[]).map((b) => b.text ?? "").join("");
        } else {
            continue;
        }
        const matches = findBalancedTagsSkippingFences(text, "associated_workspaces");
        if (matches.length === 0) continue;
        const latest = matches[matches.length - 1];
        if (!latest) continue;
        const lines = latest.inner
            .split("\n")
            .map((line) => line.trim())
            .filter((line) => line.length > 0);
        if (lines.length === 0) return false;
        const [header, ...entries] = lines;
        if (header !== expectedHeader) return false;
        if (entries.length !== expectedSorted.length) return false;
        const actualSorted = [...entries].sort();
        return actualSorted.every((entry, idx) => entry === expectedSorted[idx]);
    }
    return false;
}
