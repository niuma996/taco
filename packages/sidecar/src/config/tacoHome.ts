/**
 * Root path for taco's own state — all taco-owned paths are derived from here.
 * Priority: TACO_HOME env > $HOME/.taco
 *
 * Extracted to a leaf module: both config.ts and runtimeResources.ts depend on it,
 * isolating it here avoids a config ↔ runtimeResources circular dependency.
 */

import { resolveTacoHome } from "@taco-ai/shared/daemonPaths";

export function tacoHome(): string {
    return resolveTacoHome();
}
