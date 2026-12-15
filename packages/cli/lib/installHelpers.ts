/**
 * Helpers shared by `taco install` / `taco uninstall` — platform-pkg discovery
 * and a small `execFile` wrapper. Platform-specific dispatch (plist rendering,
 * schtasks invocation) lives in `install.ts` / `uninstall.ts` so each file
 * stays under the 1000-line cap.
 *
 * Resolution order, first match wins:
 *   1. TACO_SIDECAR_NODE / _BUNDLE / _RESOURCES env triple — explicit override.
 *   2. An installed `@taco-ai/sidecar-<platform>` package, located via
 *      `createRequire` and validated against its `manifest.json`.
 *   3. Dev checkout: `packages/sidecar/dist/runtime/<triple>/`, which
 *      `buildRuntime.mjs` emits with the platform package's layout.
 *
 * The resolved tree is used in place — the launchd / schtasks wrapper points
 * at its existing location, so a `pnpm update` or a runtime rebuild
 * propagates without re-running `taco install`. Deleting that tree (for
 * example node_modules or dist) leaves the service wrapper dangling until
 * `taco install` runs again.
 */

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { bundleHasDaemonMode, type PlatformPkgPaths, probePkgDir } from "./platformPkg.ts";
import { findRepoRoot } from "./sidecarLauncher.ts";
import { currentTriple, PLATFORM_KEYS } from "./upgradePlatform.ts";

export { bundleHasDaemonMode, type PlatformPkgPaths, probePkgDir } from "./platformPkg.ts";

/** Locate the @taco-ai/sidecar-<platform>/lib/index.mjs + bundled node binary.
 *  Returns null when no matching pkg is installed (the caller surfaces a
 *  clear error — install needs the bundle, dev mode does not). */
export function findPlatformPkg(): PlatformPkgPaths | null {
    const configured = [
        process.env.TACO_SIDECAR_NODE,
        process.env.TACO_SIDECAR_BUNDLE,
        process.env.TACO_SIDECAR_RESOURCES,
    ];
    if (configured.every((value) => value !== undefined)) {
        const [nodeBin, bundle, resources] = configured as [string, string, string];
        if (existsSync(nodeBin) && existsSync(bundle)) {
            // Env override: no manifest to consult, so grep the bundle
            // directly. Slow (~4MB read) but install is not hot-path.
            return {
                pkgDir: resources,
                nodeBin,
                bundle,
                resources,
                sidecarVersion: null,
                daemonMode: bundleHasDaemonMode(bundle),
            };
        }
    }

    const req = createRequire(import.meta.url);
    for (const key of PLATFORM_KEYS) {
        let pkgDir: string;
        try {
            pkgDir = dirname(req.resolve(`@taco-ai/sidecar-${key}/package.json`));
        } catch {
            continue; // not installed / wrong platform — try next
        }
        const probed = probePkgDir(pkgDir);
        if (probed) return probed;
    }

    // Dev checkout fallback. `buildRuntime.mjs` emits dist/runtime/<triple>/ with
    // the same layout the platform package ships, so the wrapper can point
    // straight at it and skip the staging copy entirely.
    const repoRoot = findRepoRoot();
    if (repoRoot !== null) {
        const distDir = join(repoRoot, "packages", "sidecar", "dist", "runtime", currentTriple());
        const probed = probePkgDir(distDir);
        if (probed) return probed;
    }
    return null;
}

export interface ExecResult {
    code: number;
    stdout: string;
    stderr: string;
}

/** Run an external command and capture its output. Rejects on non-zero exit
 *  unless `opts.allowFailure` is true (used by `uninstall` for `launchctl
 *  unload` — it returns non-zero when the agent isn't loaded, which is fine). */
export function execFile(
    program: string,
    args: readonly string[],
    opts: { allowFailure?: boolean } = {},
): Promise<ExecResult> {
    return new Promise((resolve, reject) => {
        const child = spawn(program, args, {
            stdio: ["ignore", "pipe", "pipe"],
            // Windows: schtasks.exe is a console binary. Hide its window so
            // `taco install` / `taco uninstall` don't flash a cmd while
            // registering the logon task. Ignored on POSIX.
            windowsHide: true,
        });
        const chunks: Buffer[] = [];
        const errChunks: Buffer[] = [];
        child.stdout.on("data", (c: Buffer) => chunks.push(c));
        child.stderr.on("data", (c: Buffer) => errChunks.push(c));
        child.once("error", (err) => reject(err));
        child.once("close", (code) => {
            const stdout = Buffer.concat(chunks).toString("utf8");
            const stderr = Buffer.concat(errChunks).toString("utf8");
            const result: ExecResult = { code: code ?? -1, stdout, stderr };
            if (code === 0 || opts.allowFailure === true) {
                resolve(result);
            } else {
                reject(new Error(`${program} ${args.join(" ")} exited ${code}: ${stderr.trim()}`));
            }
        });
    });
}
