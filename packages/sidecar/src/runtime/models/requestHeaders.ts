/**
 * withTacoUserAgent — pure helper tagging AgentHarness streamOptions headers with sidecar version (extracted from AttachedSession; non-stream callers share vocabulary via runtime/requestIdentity.buildRequestHeaders()).
 */

import type { AgentHarnessStreamOptions, Models } from "../pi/types.ts";
import { buildRequestHeaders } from "../requestIdentity.ts";

/**
 * withTacoUserAgent — sets user-agent taco/<version> on NON-OAuth providers (OAuth keeps pi-ai claude-cli/<version> identity for Claude Code beta features; uses checkAuth never getAuth so no token refresh triggered) and x-taco-sidecar-version on all providers unless custom UA configured.
 * If checkAuth cannot classify provider, skips UA override (identity-sensitive) but still attaches safe version header.
 */
export async function withTacoUserAgent(
    streamOptions: AgentHarnessStreamOptions,
    models: Models,
    provider: string,
): Promise<AgentHarnessStreamOptions> {
    let skipUserAgent = false;
    try {
        const authCheck = await models.checkAuth(provider);
        skipUserAgent = authCheck?.type === "oauth";
    } catch {
        // Credential-store failures must not block attach; safe to drop
        // the UA override (we don't know if it would override an OAuth
        // identity) but keep the version header — it's metadata only.
        skipUserAgent = true;
    }

    // Strip any caller-supplied `user-agent` on the OAuth path. pi-ai
    // hardcodes `claude-cli/<version>` for Anthropic OAuth to keep Claude
    // Code's OAuth beta features enabled, and a caller's UA in
    // `streamOptions.headers` would otherwise survive the spread and
    // override it (we are the last merge layer before pi-ai's defaults).
    const callerHeaders = { ...streamOptions.headers };
    if (skipUserAgent) delete callerHeaders["user-agent"];

    return {
        ...streamOptions,
        headers: {
            ...callerHeaders,
            ...buildRequestHeaders({ oauth: skipUserAgent }),
        },
    };
}
