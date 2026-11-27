/**
 * Built-in output redaction extension.
 *
 * Scans every tool result for common secret patterns (API keys, tokens,
 * private keys) and replaces them with `[REDACTED:TYPE]` before the result
 * reaches the LLM. Core display redaction is independent of this plugin.
 * Scans only text; images pass through. On error, preserves the tool result.
 * Zero-overhead on miss: returns `undefined` when nothing was redacted.
 */

import type {
    TextContent,
    ToolResultEvent,
    ToolResultHook,
    ToolResultPatch,
} from "@taco-ai/extension-api";
import type { BuiltinManifest } from "../contract.ts";

export interface OutputRedactionHost {
    redactString(value: string): [string, boolean];
    redactUnknown(value: unknown): [unknown, boolean];
}

/**
 * Redact secrets from a TextContent item.
 * Returns [redacted, wasModified] — the returned item has the same reference
 * when no hit occurred (zero-copy).
 */
function redactTextContent(host: OutputRedactionHost, item: TextContent): [TextContent, boolean] {
    const [redacted, hit] = host.redactString(item.text);
    if (hit) return [{ ...item, text: redacted }, true];
    return [item, false];
}

export function buildOutputRedactionHook(host: OutputRedactionHost): ToolResultHook {
    return async (event: ToolResultEvent): Promise<ToolResultPatch | undefined> => {
        try {
            if (event.content.length === 0 && event.details === undefined) return undefined;

            let hit = false;
            const patched = event.content.map((item) => {
                if (item.type !== "text") return item;
                const [redacted, h] = redactTextContent(host, item);
                if (h) hit = true;
                return redacted;
            });

            const [detailsPatched, detailsHit] = host.redactUnknown(event.details);
            if (detailsHit) hit = true;

            if (!hit) return undefined;
            const patch: ToolResultPatch = { content: patched };
            if (detailsHit) patch.details = detailsPatched;
            return patch;
        } catch {
            // Fail-silent: never block the tool result on redaction error.
            return undefined;
        }
    };
}

/** Builtin manifest — self-describes metadata and registration logic. */
export function createManifest(host: OutputRedactionHost): BuiltinManifest {
    return {
        name: "@taco/builtin-output-redaction",
        version: "0.2.0",
        description:
            "Redacts common secrets (OpenAI keys, AWS access keys, GitHub tokens, bearer tokens, PEM private keys) from tool result content before it reaches the model. Core display redaction stays enabled independently.",
        configSchema: { type: "object", additionalProperties: false },
        whenToUse:
            "Use to remove common credentials from model tool results. Disabling this plugin does not disable redaction in UI events and runtime snapshots.",
        runScopedToolResultHook: buildOutputRedactionHook(host),
    };
}
