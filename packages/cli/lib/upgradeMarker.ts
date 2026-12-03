/**
 * CLI-side upgrade-marker helpers backed by `@taco-ai/shared/daemonPaths`,
 * attaching the CLI upgrade logger for tolerant-read warnings.
 */

import {
    clearUpgradeMarker,
    readUpgradeMarker as readSharedUpgradeMarker,
    sameInstallPath,
    writeUpgradeMarker,
} from "@taco-ai/shared/daemonPaths";
import { createLogger } from "./upgradeLogger.ts";
import type { UpgradeMarker } from "./upgradeTypes.ts";

const log = createLogger("taco.cli.upgrade.marker");

export { clearUpgradeMarker, writeUpgradeMarker };

/** True when the marker's live_dir is this CLI's own install root. */
export function markerTargetsInstall(
    marker: UpgradeMarker,
    ownRoot: string | null | undefined,
): boolean {
    if (!ownRoot) return false;
    return sameInstallPath(marker.live_dir, ownRoot);
}

export function readUpgradeMarker(filePath: string): Promise<UpgradeMarker | null> {
    return readSharedUpgradeMarker(filePath, (msg) => log.warn(msg));
}
