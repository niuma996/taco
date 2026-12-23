/**
 * Outbound request identity — headers presented to model providers on every LLM request (single decision point for harness streamOptions and bypassing one-shot calls: memory extraction, titles, provider probes).
 * Derived from global config rebuilt on every refreshConfiguration() (not watched).
 */

import { sidecarVersion } from "./runtimeResources.ts";

export interface RequestIdentity {
    /**
     * User-configured User-Agent. `undefined` means "unset" — the default
     * `taco/<version>` identity is used.
     */
    userAgent?: string;
}

let current: RequestIdentity = {};

/** Replace the process-wide identity. Called on every config refresh. */
export function setRequestIdentity(next: RequestIdentity): void {
    current = { userAgent: next.userAgent?.trim() || undefined };
}

/**
 * buildRequestHeaders — custom User-Agent replaces taco/<version> AND suppresses x-taco-sidecar-version (which names taco). Default UA: taco/<version> + version header.
 * OAuth providers get NO user-agent (pi-ai sends claude-cli/<version>; override costs Claude Code beta features), version header still per above rule.
 */
export function buildRequestHeaders(opts?: { oauth?: boolean }): Record<string, string> {
    const version = sidecarVersion();
    const custom = current.userAgent;
    if (opts?.oauth) {
        return custom ? {} : { "x-taco-sidecar-version": version };
    }
    if (custom) return { "user-agent": custom };
    return {
        "user-agent": `taco/${version}`,
        "x-taco-sidecar-version": version,
    };
}
