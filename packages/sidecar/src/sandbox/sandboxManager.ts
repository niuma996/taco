import type { SandboxStatus } from "@taco-ai/protocol";
import { createLinuxBwrapStrategy } from "./strategies/linuxBwrap.ts";
import { createMacOsSeatbeltStrategy } from "./strategies/macosSeatbelt.ts";
import { createNoopStrategy } from "./strategies/noop.ts";
import { createWindowsFallbackStrategy } from "./strategies/windowsFallback.ts";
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
        this.strategies.set("win32", createWindowsFallbackStrategy());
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

    async wrap(spec: SpawnSpec, policy: SandboxPolicy): Promise<SandboxWrapResult> {
        if (!policy.enabled) {
            return { applied: false, backend: "none", spec };
        }
        const status = await this.getStatus();
        if (!status.available) {
            return { applied: false, backend: "none", spec };
        }
        return this.activeStrategy().wrap(spec, policy);
    }
}

export const defaultSandboxManager = new SandboxManager();
