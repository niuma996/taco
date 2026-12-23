/**
 * Process-wide test preload (node --import): sets TACO_HOME to fresh temp dir BEFORE module imports because some modules resolve tacoHome() at import time (before() hooks run too late); restored/cleaned on exit.
 * Also sets test-friendly defaults (wider git timeouts, TACO_DISABLE_SKILL_HOT_RELOAD=1 to skip chokidar skill watchers, 200ms config lock timeout); files can override TACO_HOME.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after } from "node:test";

const home = mkdtempSync(join(tmpdir(), "taco-test-home-"));
process.env.TACO_HOME = home;

// Git commands and RPC waits can exceed the production budgets when many test
// workers share the machine; widening here keeps real slowness from surfacing
// as aborted-request flakes. Production values stay 5s/10s.
process.env.TACO_GIT_COMMAND_TIMEOUT_MS ??= "30000";
process.env.TACO_GIT_REQUEST_TIMEOUT_MS ??= "30000";

// Skip per-workspace chokidar skill watchers (FSWatcher.close dominates server
// test teardown); manual reloadNow still runs. The serial slot in
// test-packages.mjs overrides this to "0" for the real skill-watcher test.
process.env.TACO_DISABLE_SKILL_HOT_RELOAD ??= "1";

// Lock-timeout tests release contended locks after ~60ms; 200ms timeout still passes them.
process.env.TACO_CONFIG_LOCK_TIMEOUT_MS ??= "200";

process.on("exit", () => {
    rmSync(home, { recursive: true, force: true });
});

// Keep the process alive while tests await work driven by an unref'd daemon
// timer, then release the handle when the test runner has finished.
const keepalive = setInterval(() => {}, 60_000);
after(() => clearInterval(keepalive));
