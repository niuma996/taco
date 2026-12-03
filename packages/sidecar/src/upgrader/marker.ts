/**
 * Upgrade-marker read/write helpers backed by `@taco-ai/shared/daemonPaths`,
 * attaching the sidecar's structured logger for tolerant-read warnings.
 */

import {
    clearUpgradeMarker,
    readUpgradeMarker as readSharedUpgradeMarker,
    sameInstallPath,
    writeUpgradeMarker,
} from "@taco-ai/shared/daemonPaths";
import { createLogger } from "../lib/logger.ts";
import type { UpgradeMarker } from "./types.ts";

const log = createLogger("sidecar.upgrader.marker");

export { clearUpgradeMarker, sameInstallPath, writeUpgradeMarker };

/** Read + parse the upgrade marker. Missing / malformed → null. */
export function readUpgradeMarker(path: string): Promise<UpgradeMarker | null> {
    return readSharedUpgradeMarker(path, (msg) => log.warn(msg));
}
