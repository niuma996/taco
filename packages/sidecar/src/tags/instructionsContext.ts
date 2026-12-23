/**
 * instructions context tag — wraps CLAUDE.md/AGENTS.md/DESIGN.md by priority chain as separate <instructions source="…"> blocks, appended when missing or changed on disk.
 * Config lazy via getConfig() each call (settings.write applies next turn without restart); compaction drops tag so re-injected after compact; unchanged window content not re-appended (old throttleByContent skip deleted messages[0] and broke prefix cache).
 * Subagent inheritance handled separately at system-prompt level by WorkspaceRuntime/AgentSpawner.
 */

import type { ContextEvent, ContextResult } from "@taco-ai/extension-api";
import type { InstructionsConfig } from "@taco-ai/protocol";
import {
    type InstructionsResolution,
    instructionBody,
    renderInstructionBlock,
    resolveInstructions,
} from "../config/instructions.ts";
import type { WorkspaceConfigSources } from "../config/workspaceConfigSources.ts";
import { createLogger } from "../lib/logger.ts";
import type { AgentMessage } from "../runtime/pi/types.ts";
import { appendUserTag } from "./appendUserTag.ts";
import { findBalancedTagsSkippingFences } from "./fenceAware.ts";

const log = createLogger("tags/instructionsContext");

export interface BuildInstructionsContextHookOptions {
    /** Workspace cwd. The priority chain is rooted here. */
    cwd: string;
    /** Lazy config accessor — invoked on each hook call so hot-reload works. */
    getConfig: () => InstructionsConfig | undefined;
    sources?: WorkspaceConfigSources;
}

/**
 * buildInstructionsContextHook — appends <instructions> blocks when missing/changed, returns undefined when nothing to add (compression kind drop → re-injected after compact).
 * Deliberately synchronous: resolveInstructions sync disk read; contextHookStack test relies on synchronous emitHook loop seeing immediate event.messages mutation.
 */
export function buildInstructionsContextHook(
    opts: BuildInstructionsContextHookOptions,
): (event: ContextEvent) => ContextResult | undefined {
    const { cwd, getConfig } = opts;
    return (event: ContextEvent): ContextResult | undefined => {
        const resolution = resolveInstructions({ cwd, config: getConfig(), sources: opts.sources });
        logResolutionErrors(resolution);
        if (!resolution.enabled || resolution.blocks.length === 0) {
            return undefined;
        }
        const existing = collectExistingInstructionKeys(event.messages);
        let appended = false;
        for (const block of resolution.blocks) {
            const rendered = renderInstructionBlock(block);
            // Key on the rendered body: the window stores the escaped form, so a
            // raw-content key would never match and the block would grow every turn.
            if (existing.has(instructionKey(block.source, instructionBody(block.content))))
                continue;
            appendUserTag(event.messages, rendered);
            appended = true;
        }
        return appended ? { messages: event.messages } : undefined;
    };
}

function instructionKey(source: string, body: string): string {
    return `${source}\u0000${body.trim()}`;
}

/** Keys of `<instructions>` blocks already in the window (source + trimmed body). */
function collectExistingInstructionKeys(messages: ReadonlyArray<AgentMessage>): Set<string> {
    const found = new Set<string>();
    for (const msg of messages) {
        const content = (msg as { content?: unknown }).content;
        if (typeof content === "string") {
            if (!content.includes("<instructions")) continue;
            for (const match of findBalancedTagsSkippingFences(content, "instructions")) {
                found.add(instructionKey(match.attrs.source ?? "", match.inner));
            }
            continue;
        }
        if (!Array.isArray(content)) continue;
        // Scan block-by-block without allocating a joined string when no block
        // contains `<instructions` (the common case right after `dropPolicy`).
        let hasTag = false;
        for (const block of content as Array<{ text?: string }>) {
            if (block.text?.includes("<instructions")) {
                hasTag = true;
                break;
            }
        }
        if (!hasTag) continue;
        const text = (content as Array<{ text?: string }>).map((b) => b.text ?? "").join("");
        for (const match of findBalancedTagsSkippingFences(text, "instructions")) {
            found.add(instructionKey(match.attrs.source ?? "", match.inner));
        }
    }
    return found;
}

function logResolutionErrors(resolution: InstructionsResolution): void {
    for (const { name, message } of resolution.errors) {
        log.warn(`failed to read ${name}: ${message}`);
    }
}
