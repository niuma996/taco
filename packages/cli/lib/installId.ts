/** Mirror of `packages/sidecar/src/lib/installId.ts::computeInstallId`.
 *
 *  The CLI cannot import from `@taco-ai/sidecar` (only the bundled platform
 *  pkg ships at runtime, not the TS source), so we duplicate the algorithm.
 *  Both sides MUST stay byte-for-byte identical — any drift means the
 *  desktop reap path will skip a daemon it owns (or kill one it doesn't).
 *  The unit test in `tests/installId.test.ts` enforces identical output
 *  against a fixed corpus of inputs.
 */
import { createHash } from "node:crypto";

export function computeInstallId(resourcesRoot: string, tacoHome: string): string {
    const h = createHash("sha256");
    h.update(resourcesRoot);
    h.update("\0");
    h.update(tacoHome);
    return h.digest("hex").slice(0, 16);
}

/** Parse the JSON record in $TACO_HOME/run/sidecar.pid.
 *
 *  Returns null when the file is absent, unparseable, has an unknown schema
 *  version, or yields a non-finite/non-positive pid. Callers must treat null
 *  as "no claim to ownership" and not signal/kill anything. */
export interface ParsedPidFile {
    pid: number;
    installId: string | null;
    startedAt: string | null;
    version: number;
    /** `sidecar_version` from the JSON record; null when absent. */
    sidecarVersion: string | null;
}

export function parsePidFile(contents: string): ParsedPidFile | null {
    const trimmed = contents.trim();
    if (!trimmed.startsWith("{")) return null;
    try {
        const parsed = JSON.parse(trimmed) as Record<string, unknown>;
        if (parsed.version !== 1) return null;
        const pid = typeof parsed.pid === "number" ? parsed.pid : Number.NaN;
        const installId = typeof parsed.install_id === "string" ? parsed.install_id : null;
        const startedAt = typeof parsed.started_at === "string" ? parsed.started_at : null;
        const sidecarVersion =
            typeof parsed.sidecar_version === "string" ? parsed.sidecar_version : null;
        if (!Number.isFinite(pid) || pid <= 0) return null;
        return { pid, installId, startedAt, version: 1, sidecarVersion };
    } catch {
        return null;
    }
}

/** Decide whether a serving daemon should be reaped for running stale code.
 *
 *  Ownership comes first: a record whose install_id names a DIFFERENT
 *  install is never ours to kill (sibling installs share $TACO_HOME by
 *  design), and an absent/unparseable record gives no ownership claim at
 *  all — killing on that basis could hit a daemon we don't own. */
export function pidRecordIsStale(
    parsed: ParsedPidFile | null,
    ownInstallId: string,
    expectedVersion: string,
): boolean {
    if (parsed === null) return false;
    if (parsed.installId !== null && parsed.installId !== ownInstallId) return false;
    return parsed.sidecarVersion !== expectedVersion;
}
