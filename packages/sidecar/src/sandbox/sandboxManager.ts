import type { SandboxBackend, SandboxStatus } from "@taco-ai/protocol";
import { createLinuxBwrapStrategy } from "./strategies/linuxBwrap.ts";
import { createMacOsSeatbeltStrategy } from "./strategies/macosSeatbelt.ts";
import { createNoopStrategy } from "./strategies/noop.ts";
import { createWindowsRestrictedStrategy } from "./strategies/windowsRestricted.ts";
import type { SandboxPolicy, SandboxStrategy, SandboxWrapResult, SpawnSpec } from "./types.ts";

const DEFAULT_FAILED_PROBE_TTL_MS = 5_000;

/**
 * Selects and caches the active OS command sandbox strategy.
 * Successful probes are cached permanently; failed probes expire after a short
 * TTL so installing a backend (e.g. bwrap) recovers without a daemon restart.
 */
export class SandboxManager {
    private readonly strategies = new Map<NodeJS.Platform, SandboxStrategy>();
    private readonly fallback: SandboxStrategy;
    private cachedStatus: { status: SandboxStatus; expiresAt: number } | undefined;
    private inFlightProbe: Promise<SandboxStatus> | undefined;

    constructor(
        private readonly platform: NodeJS.Platform = process.platform,
        strategies?: Partial<Record<NodeJS.Platform, SandboxStrategy>>,
        private readonly failedProbeTtlMs: number = DEFAULT_FAILED_PROBE_TTL_MS,
    ) {
        this.fallback = createNoopStrategy("platform_unsupported");
        this.strategies.set("darwin", createMacOsSeatbeltStrategy());
        this.strategies.set("linux", createLinuxBwrapStrategy());
        this.strategies.set("win32", createWindowsRestrictedStrategy());
        if (strategies) {
            for (const [key, strategy] of Object.entries(strategies)) {
                if (strategy) this.strategies.set(key as NodeJS.Platform, strategy);
            }
        }
    }

    registerStrategy(platform: NodeJS.Platform, strategy: SandboxStrategy): void {
        this.strategies.set(platform, strategy);
        if (platform === this.platform) this.resetProbeCache();
    }

    resetProbeCache(): void {
        this.cachedStatus = undefined;
        this.inFlightProbe = undefined;
    }

    private activeStrategy(): SandboxStrategy {
        return this.strategies.get(this.platform) ?? this.fallback;
    }

    getStatus(): Promise<SandboxStatus> {
        const now = Date.now();
        if (this.cachedStatus && now < this.cachedStatus.expiresAt) {
            return Promise.resolve(this.cachedStatus.status);
        }
        if (this.inFlightProbe) return this.inFlightProbe;
        const strategy = this.activeStrategy();
        const probe = strategy
            .probe()
            .catch(
                (error): SandboxStatus => ({
                    backend: strategy.id,
                    available: false,
                    reason:
                        this.platform === "darwin"
                            ? "seatbelt_unavailable"
                            : this.platform === "linux"
                              ? "bwrap_userns_blocked"
                              : this.platform === "win32"
                                ? "windows_sandbox_failed"
                                : "platform_unsupported",
                    detail: error instanceof Error ? error.message.split("\n")[0] : String(error),
                }),
            )
            .then((status) => {
                if (this.inFlightProbe === probe) {
                    this.inFlightProbe = undefined;
                    this.cachedStatus = {
                        status,
                        expiresAt: status.available
                            ? Number.POSITIVE_INFINITY
                            : Date.now() + this.failedProbeTtlMs,
                    };
                }
                return status;
            });
        this.inFlightProbe = probe;
        return probe;
    }

    /** Check whether a `requireSandbox: true` policy must refuse execution without spawning. */
    async checkRequiredSandbox(
        policy: SandboxPolicy,
    ): Promise<{ backend: SandboxBackend; blockReason: string } | undefined> {
        if (!policy.requireSandbox) return undefined;
        if (!policy.enabled) {
            return {
                backend: "none",
                blockReason:
                    "OS command sandbox is required by channel policy, but sandboxing is disabled in global settings.",
            };
        }
        const status = await this.getStatus();
        if (!status.available) {
            return {
                backend: status.backend,
                blockReason: `OS command sandbox is required by channel policy, but unavailable (${status.reason ?? "unavailable"}${status.detail ? `: ${status.detail}` : ""}).`,
            };
        }
        if (status.isolationLevel === "basic") {
            return {
                backend: status.backend,
                blockReason:
                    "OS command sandbox is required by channel policy, but the active backend only provides basic isolation (Job Object, Restricted Token, and Low-IL read-only) without full write, credential, or network containment.",
            };
        }
        return undefined;
    }

    async wrap(spec: SpawnSpec, policy: SandboxPolicy): Promise<SandboxWrapResult> {
        const requiredBlock = await this.checkRequiredSandbox(policy);
        if (requiredBlock) {
            return {
                applied: false,
                backend: requiredBlock.backend,
                spec,
                blocked: true,
                blockReason: requiredBlock.blockReason,
            };
        }
        if (!policy.enabled) {
            return { applied: false, backend: "none", spec };
        }
        const status = await this.getStatus();
        if (!status.available) {
            return { applied: false, backend: "none", spec };
        }
        const wrapped = await this.activeStrategy().wrap(spec, policy);
        if (!wrapped.applied && policy.requireSandbox) {
            return {
                ...wrapped,
                blocked: true,
                blockReason: "OS command sandbox failed to initialize for this command.",
            };
        }
        return wrapped;
    }
}

export const defaultSandboxManager = new SandboxManager();
