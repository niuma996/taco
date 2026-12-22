import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import type { SandboxIsolationLevel } from "@taco-ai/protocol";
import { HIDDEN_WINDOWS_SPAWN } from "../../lib/hiddenWindowsSpawn.ts";
import { scrubbedProcessEnv } from "../../runtime/models/providerKeyStore.ts";
import { resourceRoot } from "../../runtime/runtimeResources.ts";
import type { SandboxPolicy, SandboxStrategy, SpawnSpec } from "../types.ts";

const execFileAsync = promisify(execFile);
const PROBE_TIMEOUT_MS = 3_000;
const HELPER_EXE = "taco-win-sandbox.exe";

interface WindowsProbeResult {
    ok: boolean;
    isolationLevel?: SandboxIsolationLevel;
    detail?: string;
}

/**
 * Windows native sandbox strategy backed by `taco-win-sandbox.exe`.
 *
 * In `isolationLevel: "basic"` mode, only Job Object limits, Restricted Token
 * privilege/group stripping, and Low-IL `readOnly` enforcement are active.
 * Policy fields `writableRoots`, `ensureWritableDirs`, `readOnlyDirs`,
 * `denyWriteDirs`, `denyReadFiles`, `denyReadDirs`, and `network` are
 * intentionally ignored until AppContainer support lands.
 */

/** Build `taco-win-sandbox.exe` CLI arguments for a single spawn spec and policy. */
export function buildWindowsSandboxArgs(spec: SpawnSpec, policy: SandboxPolicy): string[] {
    if (spec.args === null) {
        throw new Error("Windows sandbox requires explicit argv (args must not be null)");
    }
    const prefix = policy.readOnly ? ["--read-only"] : [];
    return [...prefix, "--", spec.command, ...spec.args];
}

/**
 * Locate the bundled `taco-win-sandbox.exe` helper:
 * 1. `TACO_WIN_SANDBOX_BIN` explicit override (dev/test)
 * 2. `<resourceRoot>/lib/taco-win-sandbox.exe` (release runtime & Tauri bundle)
 * 3. `<resourceRoot>/bin/taco-win-sandbox.exe` (legacy/manual placement)
 * 4. In-tree cargo release build under `<repo>/crates/taco-win-sandbox/target/release/` (source mode only)
 */
export function resolveWindowsSandboxBinary(deps?: {
    env?: NodeJS.ProcessEnv;
    resourcesDir?: string;
    pathExists?: (p: string) => boolean;
}): string | undefined {
    const env = deps?.env ?? process.env;
    const pathExists = deps?.pathExists ?? existsSync;
    const resources = deps?.resourcesDir ?? resourceRoot();
    const isSourceMode = !env.TACO_SIDECAR_RESOURCES && import.meta.url.endsWith(".ts");
    const candidates = [
        env.TACO_WIN_SANDBOX_BIN,
        join(resources, "lib", HELPER_EXE),
        join(resources, "bin", HELPER_EXE),
        ...(isSourceMode
            ? [
                  resolve(
                      import.meta.dirname,
                      "..",
                      "..",
                      "..",
                      "..",
                      "..",
                      "crates",
                      "taco-win-sandbox",
                      "target",
                      "release",
                      HELPER_EXE,
                  ),
              ]
            : []),
    ];
    for (const candidate of candidates) {
        if (candidate && pathExists(candidate)) return candidate;
    }
    return undefined;
}

function parseProbeOutput(stdout: string): WindowsProbeResult {
    try {
        const parsed = JSON.parse(stdout.trim()) as {
            available?: unknown;
            isolationLevel?: unknown;
            detail?: unknown;
        };
        if (parsed.available === true) {
            return {
                ok: true,
                isolationLevel: parsed.isolationLevel === "full" ? "full" : "basic",
            };
        }
        return {
            ok: false,
            detail:
                typeof parsed.detail === "string" ? parsed.detail : "probe reported unavailable",
        };
    } catch {
        return { ok: false, detail: stdout.trim() || "invalid probe output" };
    }
}

async function defaultRunProbe(bin: string): Promise<WindowsProbeResult> {
    try {
        const { stdout } = await execFileAsync(bin, ["--probe"], {
            timeout: PROBE_TIMEOUT_MS,
            env: scrubbedProcessEnv(),
            ...HIDDEN_WINDOWS_SPAWN,
        });
        return parseProbeOutput(stdout);
    } catch (error) {
        const err = error as { stdout?: string; stderr?: string; message?: string };
        if (typeof err.stdout === "string" && err.stdout.trim().startsWith("{")) {
            return parseProbeOutput(err.stdout);
        }
        const detail =
            (typeof err.stderr === "string" && err.stderr.trim().split("\n")[0]) ||
            (typeof err.message === "string" && err.message.split("\n")[0]) ||
            String(error);
        return { ok: false, detail };
    }
}

export function createWindowsRestrictedStrategy(deps?: {
    resolveBinary?: () => string | undefined;
    runProbe?: (bin: string) => Promise<WindowsProbeResult>;
}): SandboxStrategy {
    const resolveBinary = deps?.resolveBinary ?? (() => resolveWindowsSandboxBinary());
    const runProbe = deps?.runProbe ?? defaultRunProbe;
    let probeState: "unprobed" | "available" | "failed" = "unprobed";
    let cachedBinary: string | undefined;
    let cachedIsolationLevel: SandboxIsolationLevel = "basic";

    const strategy: SandboxStrategy = {
        id: "windows-restricted",
        async probe() {
            const bin = resolveBinary();
            if (!bin) {
                probeState = "failed";
                cachedBinary = undefined;
                return {
                    backend: "windows-restricted",
                    available: false,
                    reason: "windows_helper_missing",
                };
            }
            const result = await runProbe(bin);
            if (result.ok) {
                probeState = "available";
                cachedBinary = bin;
                cachedIsolationLevel = result.isolationLevel ?? "basic";
                return {
                    backend: "windows-restricted",
                    available: true,
                    isolationLevel: cachedIsolationLevel,
                };
            }
            probeState = "failed";
            cachedBinary = undefined;
            return {
                backend: "windows-restricted",
                available: false,
                reason: "windows_sandbox_failed",
                ...(result.detail ? { detail: result.detail } : {}),
            };
        },
        async wrap(spec: SpawnSpec, policy: SandboxPolicy) {
            if (probeState === "unprobed") {
                await strategy.probe();
            }
            if (probeState !== "available" || !cachedBinary) {
                return { applied: false, backend: "none", spec };
            }
            return {
                applied: true,
                backend: "windows-restricted",
                isolationLevel: cachedIsolationLevel,
                spec: {
                    command: cachedBinary,
                    args: buildWindowsSandboxArgs(spec, policy),
                    cwd: spec.cwd,
                    env: spec.env,
                },
            };
        },
    };
    return strategy;
}
