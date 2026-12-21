import type { SandboxStatus, SandboxUnavailableReason } from "@taco-ai/protocol";
import type { SandboxStrategy } from "../types.ts";

export function createNoopStrategy(
    reason: SandboxUnavailableReason = "disabled",
    detail?: string,
): SandboxStrategy {
    const status: SandboxStatus = {
        backend: "none",
        available: false,
        reason,
        ...(detail ? { detail } : {}),
    };
    return {
        id: "none",
        async probe() {
            return status;
        },
        async wrap(spec) {
            return { applied: false, backend: "none", spec };
        },
    };
}
