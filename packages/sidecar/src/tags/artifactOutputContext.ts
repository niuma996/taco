/**
 * `artifact_output` tag — context hook.
 *
 * Injects a hidden `<artifact_output>` tag naming the current turn's private
 * deliverable directory into every LLM context while an authorized IM artifact
 * execution is active. Transient by design: never persisted into session
 * history, and stops injecting immediately once the turn ends or is revoked.
 */

import type { AgentMessage } from "../runtime/pi/types.ts";

import { appendUserTag } from "./appendUserTag.ts";
import { tagWrap } from "./builder.ts";

/**
 * Build a `context` hook that appends an `<artifact_output>` tag to the tail of
 * every LLM context when `getOutputDir()` yields a relative directory path.
 * `undefined` (non-IM turn, disallowed policy, or revoked execution) → no-op.
 */
export function buildArtifactOutputContextHook(
    getOutputDir: () => string | undefined,
): (event: { messages: AgentMessage[] }) => { messages: AgentMessage[] } | undefined {
    return (event: { messages: AgentMessage[] }): { messages: AgentMessage[] } | undefined => {
        const dir = getOutputDir();
        if (!dir) return undefined;
        const body = `For files the user requested you to deliver to this chat, create final files only in ${dir}/ and call publishArtifact with a path inside it. Never copy unrelated or confidential files into this directory.`;
        appendUserTag(event.messages, tagWrap("artifact_output", body));
        return { messages: event.messages };
    };
}
