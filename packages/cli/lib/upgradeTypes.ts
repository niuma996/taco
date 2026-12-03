/**
 * Shared types for the upgrade flow. `UpgradeMarker` is defined in
 * `@taco-ai/shared/daemonPaths` so CLI and sidecar share the on-disk contract.
 */

export type { UpgradeMarker } from "@taco-ai/shared/daemonPaths";

export interface PackageMetadata {
    name: string;
    version: string;
    dist: {
        tarball: string;
        /** `sha512-<base64>` integrity string, verified against the downloaded bytes. */
        integrity: string;
    };
}

export interface UpgradeResult {
    /** The version that was staged (e.g. "0.2.0"). */
    version: string;
    /** Absolute path to the staging dir. */
    stagingDir: string;
    /** Absolute path the `upgrade --apply` step will swap into. */
    liveDir: string;
}

export interface UpgradeApplyResult {
    /** Version that was just swapped in. */
    version: string;
}
