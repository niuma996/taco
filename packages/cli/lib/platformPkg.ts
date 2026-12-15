/** Locate and validate one sidecar runtime tree. Leaf module: `installHelpers.ts`
 *  and `sidecarLauncher.ts` both need this, and pointing either at the other
 *  would form a cycle. */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

export interface PkgPaths {
    /** Absolute path to the runtime-tree directory. */
    pkgDir: string;
    /** Absolute path to the bundled `taco-sidecar-node` (or .exe on Windows). */
    nodeBin: string;
    /** Absolute path to the bundled sidecar entry (`lib/index.mjs`). */
    bundle: string;
    /** Absolute path exported as TACO_SIDECAR_RESOURCES — currently pkgDir. */
    resources: string;
    /** `sidecarVersion` from the manifest; null when absent or not a string. */
    sidecarVersion: string | null;
}

export interface PlatformPkgPaths extends PkgPaths {
    /** True when the bundle ships daemon-mode support. A forced manifest flag
     *  wins; otherwise the bundle is grepped. */
    daemonMode: boolean;
}

export interface ProbeOptions {
    /** Grep the bundle when the manifest does not set `daemonMode`. Default
     *  true; callers that only need paths turn it off to skip the ~4MB read. */
    scanBundle?: boolean;
}

/** Validate a directory that claims to hold a sidecar runtime. Returns null
 *  when any required artifact is missing or the manifest is unreadable, so
 *  callers can fall through to the next resolution strategy. */
export function probePkgDir(pkgDir: string, opts?: { scanBundle?: true }): PlatformPkgPaths | null;
export function probePkgDir(pkgDir: string, opts: { scanBundle: false }): PkgPaths | null;
export function probePkgDir(
    pkgDir: string,
    opts: ProbeOptions = {},
): PlatformPkgPaths | PkgPaths | null {
    const manifestPath = join(pkgDir, "manifest.json");
    if (!existsSync(manifestPath)) return null;
    let parsed: unknown;
    try {
        parsed = JSON.parse(readFileSync(manifestPath, "utf8"));
    } catch {
        return null;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return null;
    }
    const manifest = parsed as { target?: string; daemonMode?: boolean; sidecarVersion?: string };
    const nodeBin = join(
        pkgDir,
        "bin",
        manifest.target?.endsWith("-pc-windows-msvc")
            ? "taco-sidecar-node.exe"
            : "taco-sidecar-node",
    );
    if (!existsSync(nodeBin)) return null;
    const bundle = join(pkgDir, "lib", "index.mjs");
    if (!existsSync(bundle)) return null;
    const paths: PkgPaths = {
        pkgDir,
        nodeBin,
        bundle,
        resources: pkgDir,
        sidecarVersion:
            typeof manifest.sidecarVersion === "string" ? manifest.sidecarVersion : null,
    };
    if (opts.scanBundle === false) return paths;
    return {
        ...paths,
        daemonMode: manifest.daemonMode === true ? true : bundleHasDaemonMode(bundle),
    };
}

/** Cheap daemon-mode probe: read the bundle and look for the env var the
 *  runtime gates on. Older manifests lack the `daemonMode` field, so existing
 *  installs must fall back to this rather than reject. */
export function bundleHasDaemonMode(bundlePath: string): boolean {
    try {
        return readFileSync(bundlePath, "utf8").includes("TACO_DAEMON_MODE");
    } catch {
        return false;
    }
}
