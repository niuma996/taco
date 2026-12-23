/**
 * stubModelFetch — fails model network calls immediately instead of reaching developer's real provider key (routing/push tests would otherwise wait real connection timeouts for minutes). Registers own before/after hooks; call once at module top level.
 */
import { after, before } from "node:test";

export function stubModelFetch(): void {
    const original = globalThis.fetch;
    before(() => {
        globalThis.fetch = (async () =>
            new Response(
                JSON.stringify({
                    type: "error",
                    error: { type: "authentication_error", message: "disabled in unit tests" },
                }),
                { status: 401, headers: { "content-type": "application/json" } },
            )) as typeof fetch;
    });
    after(() => {
        globalThis.fetch = original;
    });
}
