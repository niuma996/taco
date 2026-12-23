#!/usr/bin/env node
/**
 * Runs node:test package suite: parallel batch on 10 cores uses 8 workers (--test-concurrency min(cores-2, 8)) in LPT longest-file-first order (SLOW_FILE_WEIGHTS spreads heavy builds/subprocesses first to avoid tail idle workers).
 * Real chokidar watcher files (workspace.policies, associationFileWatcher) run serially AFTER parallel batch with --test-concurrency=1 and skill-watcher env override on an idle machine.
 * Real-Git/daemon integration lane excluded by default (--integration runs it; --shard CI covers all). --shard N/M splits parallel batch; serial slot runs only on shard 1.
 */
import { spawn } from "node:child_process";
import { readdirSync } from "node:fs";
import { availableParallelism } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// Resolve the repo root from this script's own location, not the cwd — the
// suite must run against the repo no matter where the command was invoked.
const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const cores = availableParallelism();
const concurrency = Math.max(2, Math.min(cores - 2, 8));

// LPT scheduling weights (seconds, measured on a 10-core host): starting slow
// files first and filling tail slots with small files avoids end-of-run idle
// workers. Only affects scheduling order — each file still runs isolated.
const SLOW_FILE_WEIGHTS = {
    "packages/sidecar/tests/packaging/bundles.test.ts": 12.9,
    "packages/sidecar/tests/config/config.transactions.test.ts": 10.1,
    "packages/sidecar/tests/runtime/codexCommunication.test.ts": 7.9,
    "packages/sidecar/tests/channels/channels.routing.test.ts": 7.2,
    "packages/sidecar/tests/server/handlers/handlers.settings.test.ts": 6.7,
    "packages/sidecar/tests/work/workController.test.ts": 6.6,
    "packages/sidecar/tests/channels/channels.lifecycle.test.ts": 6.6,
    "packages/sidecar/tests/tools/tools.shell.test.ts": 6.4,
    "packages/sidecar/tests/artifacts/artifactIntegration.test.ts": 6.3,
    "packages/sidecar/tests/server/configurationRefresh.test.ts": 6.2,
    "packages/sidecar/tests/server/handlers/handlers.agents.test.ts": 6.2,
    "packages/sidecar/tests/memory/dream.test.ts": 6.1,
    "packages/sidecar/tests/runtime/workExecution.test.ts": 5.8,
    "packages/sidecar/tests/server/workspaceScope.test.ts": 5.6,
    "packages/sidecar/tests/server/connectionServer.test.ts": 5.6,
    "packages/sidecar/tests/server/productIdentity.test.ts": 5.5,
    "packages/sidecar/tests/server/handlers/configurationLayers.test.ts": 5.4,
    "packages/sidecar/tests/channels/channels.platform.test.ts": 5.3,
    "packages/sidecar/tests/attachments/attachments.compose.test.ts": 5.0,
    "packages/sidecar/tests/attachments/agentMessageView.test.ts": 4.9,
    "packages/sidecar/tests/server/handlers/handlers.settingsModels.test.ts": 4.9,
    "packages/sidecar/tests/permissions/permissions.policy.test.ts": 4.9,
    "packages/sidecar/tests/server/submitAnswers.retry.integration.test.ts": 4.8,
    "packages/sidecar/tests/permissions/permissions.pathGlobs.test.ts": 4.7,
    "packages/sidecar/tests/channels/channels.transport.test.ts": 4.7,
    "packages/sidecar/tests/permissions/permissions.shell.test.ts": 4.7,
    "packages/sidecar/tests/runtime/agentSpawner.test.ts": 4.6,
    "packages/sidecar/tests/lib/lib.test.ts": 4.5,
    "packages/sidecar/tests/runtime/agentConversationRuntime.test.ts": 4.4,
    "packages/sidecar/tests/runtime/sessionRegistry.test.ts": 4.4,
    "packages/sidecar/tests/bots/botDelegationAndGovernance.test.ts": 4.4,
    "packages/sidecar/tests/extensions/extensions.activation.test.ts": 4.3,
    "packages/sidecar/tests/runtime/attachedSession.core.test.ts": 4.3,
    "packages/sidecar/tests/sandbox/sandbox.test.ts": 4.1,
    "packages/sidecar/tests/runtime/workspace.core.test.ts": 4.1,
    "packages/sidecar/tests/bots/botRuntime.test.ts": 4.0,
    "packages/sidecar/tests/runtime/agentChat.faux.test.ts": 4.0,
    "packages/sidecar/tests/git/gitRpc.test.ts": 4.0,
    "packages/sidecar/tests/runtime/subagentBookkeeping.test.ts": 3.9,
    "packages/sidecar/tests/work/workBackground.test.ts": 3.9,
    "packages/sidecar/tests/server/server.multiSession.test.ts": 3.8,
    "packages/sidecar/tests/runtime/codexSpawner.integration.test.ts": 3.8,
    "packages/sidecar/tests/server/handlers/effectiveViewShadowing.test.ts": 3.8,
    "packages/sidecar/tests/server/handlers/compatibilityImport.test.ts": 3.8,
    "packages/sidecar/tests/runtime/agentChat.integration.test.ts": 3.7,
    "packages/sidecar/tests/tools/configPatch.test.ts": 3.7,
    "packages/sidecar/tests/server/server.push.test.ts": 3.6,
    "packages/sidecar/tests/permissions/permissions.decision.test.ts": 3.5,
    "packages/sidecar/tests/work/workInbound.test.ts": 3.5,
    "packages/sidecar/tests/server/workspaceFactory.test.ts": 3.4,
    "packages/sidecar/tests/server/handlers/handlers.workspace.test.ts": 3.4,
    "packages/sidecar/tests/channels/inboxCleanupAdmission.test.ts": 3.4,
    "packages/sidecar/tests/server/handlers/handlers.bots.test.ts": 3.4,
    "packages/sidecar/tests/permissions/permissions.broker.test.ts": 3.4,
    "packages/sidecar/tests/bots/botTemplatesAndGroupAttachments.test.ts": 3.3,
    "packages/sidecar/tests/runtime/subagentStartup.test.ts": 3.2,
    "packages/sidecar/tests/server/conversationActivity.test.ts": 3.2,
    "packages/sidecar/tests/server/clientContract.test.ts": 3.2,
    "packages/sidecar/tests/bots/botChannelBridge.test.ts": 3.2,
    "packages/sidecar/tests/server/handlers/handlers.work.test.ts": 3.2,
    "packages/sidecar/tests/memory/memory.test.ts": 3.2,
    "packages/sidecar/tests/channels/channels.policy.test.ts": 3.2,
    "packages/sidecar/tests/server/handlers/handlers.extensions.test.ts": 3.1,
    "packages/sidecar/tests/server/handlers/handlers.config.test.ts": 3.1,
    "packages/sidecar/tests/server/server.misc.test.ts": 3.1,
    "packages/sidecar/tests/runtime/sessionMetadataIndex.test.ts": 3.1,
    "packages/sidecar/tests/runtime/claudeCode.worktree.test.ts": 3.1,
    "packages/sidecar/tests/tools/grep.test.ts": 3.0,
    "packages/sidecar/tests/mcp/mcp.test.ts": 3.0,
    "packages/sidecar/tests/server/handlers/handlers.extensionConfig.test.ts": 3.0,
    "packages/sidecar/tests/server/server.core.test.ts": 3.0,
    "packages/sidecar/tests/server/server.methods.test.ts": 3.0,
    "packages/sidecar/tests/channels/channelExtensions.test.ts": 3.0,
    "packages/sidecar/tests/server/handlers/agents.worktree.test.ts": 3.0,
    "packages/sidecar/tests/runtime/subagentConcurrentStartup.test.ts": 3.0,
    "packages/sidecar/tests/server/workWaiting.integration.test.ts": 3.0,
    "packages/sidecar/tests/scheduler/runner.test.ts": 2.9,
    "packages/sidecar/tests/runtime/agentToolFailure.persistence.test.ts": 2.9,
    "packages/sidecar/tests/server/handlers/handlers.channels.test.ts": 2.9,
    "packages/sidecar/tests/server/worktreeAdmission.test.ts": 2.9,
    "packages/sidecar/tests/server/handlers/handlers.tools.test.ts": 2.9,
    "packages/sidecar/tests/runtime/backgroundSettlementRecovery.test.ts": 2.8,
    "packages/sidecar/tests/server/sessionSnapshot.test.ts": 2.8,
    "packages/sidecar/tests/memory/scopedRead.test.ts": 2.8,
    "packages/sidecar/tests/runtime/workspace.worktree.test.ts": 2.7,
    "packages/sidecar/tests/server/subagentPush.test.ts": 2.6,
    "packages/sidecar/tests/tools/pdfIntercept.test.ts": 2.6,
    "packages/sidecar/tests/runtime/worktreeCapability.test.ts": 2.6,
    "packages/sidecar/tests/tools/binaryRead.test.ts": 2.6,
    "packages/sidecar/tests/workspace/associatedConfigSources.test.ts": 2.6,
    "packages/sidecar/tests/work/workCrash.integration.test.ts": 2.4,
    "packages/sidecar/tests/runtime/backgroundSubagentCoordinator.test.ts": 2.3,
    "packages/sidecar/tests/memory/memory.write-contract.test.ts": 2.3,
    "packages/sidecar/tests/server/workspaceCleanup.test.ts": 2.2,
    "packages/sidecar/tests/runtime/modelRegistry.test.ts": 2.2,
    "packages/sidecar/tests/server/handlers/skills.diagnostics.test.ts": 2.2,
    "packages/sidecar/tests/server/handlers/handlers.sessions.test.ts": 2.1,
    "packages/sidecar/tests/workspace/worktreeLock.test.ts": 2.1,
    "packages/sidecar/tests/tools/pdfTools.test.ts": 2.1,
    "packages/sidecar/tests/scheduler/scheduler.dispatcher.test.ts": 2.0,
};

function scheduleLongestFirst(files) {
    return [...files].sort((a, b) => {
        const wa = SLOW_FILE_WEIGHTS[a] ?? 0.4;
        const wb = SLOW_FILE_WEIGHTS[b] ?? 0.4;
        return wb - wa || a.localeCompare(b);
    });
}

// Real chokidar watcher files: need an idle machine to receive fs events
// reliably, so they run serially in their own slot after the parallel batch.
const SERIAL_FILES = [
    "packages/sidecar/tests/runtime/workspace.policies.test.ts",
    "packages/sidecar/tests/workspace/associationFileWatcher.test.ts",
];

// Real-Git / real-socket integration lane, excluded from the default run.
const INTEGRATION_FILES = [
    "packages/sidecar/tests/git/gitService.test.ts",
    "packages/sidecar/tests/workspace/worktreeService.test.ts",
    "packages/sidecar/tests/workspace/worktreeReconciliation.test.ts",
    "packages/sidecar/tests/server/worktreeLifecycle.test.ts",
    "packages/sidecar/tests/server/worktreeAvailability.test.ts",
    "packages/sidecar/tests/memory/worktreeSources.test.ts",
    "packages/sidecar/tests/server/daemonStartup.test.ts",
    "packages/sidecar/tests/server/daemonRuntime.test.ts",
];

const modeArg = process.argv[2] === "--integration" ? "--integration" : undefined;
const shardIndex = process.argv.indexOf("--shard");
const shard = shardIndex >= 0 ? process.argv[shardIndex + 1] : undefined;
if (shardIndex >= 0 && !shard) {
    console.error("--shard needs a value like 1/2");
    process.exit(2);
}
if (modeArg && shard) {
    console.error("--integration and --shard are mutually exclusive");
    process.exit(2);
}

/** Every `*.test.ts` under a `tests/` directory, matching the old glob. */
function collectTests(dir, out = []) {
    let entries;
    try {
        entries = readdirSync(dir, { withFileTypes: true });
    } catch {
        return out;
    }
    for (const entry of entries) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) {
            if (entry.name === "node_modules") continue;
            collectTests(full, out);
        } else if (entry.name.endsWith(".test.ts")) {
            out.push(full);
        }
    }
    return out;
}

function findTestDirs(root, out = []) {
    for (const entry of readdirSync(root, { withFileTypes: true })) {
        if (!entry.isDirectory() || entry.name === "node_modules") continue;
        const full = join(root, entry.name);
        if (entry.name === "tests") out.push(full);
        else findTestDirs(full, out);
    }
    return out;
}

const packagesDir = join(repo, "packages");
const allFiles = findTestDirs(packagesDir)
    .flatMap((dir) => collectTests(dir))
    .map((f) => relative(repo, f))
    .sort();

const serial = SERIAL_FILES.filter((f) => allFiles.includes(f));
const integration = INTEGRATION_FILES.filter((f) => allFiles.includes(f));
let parallel = scheduleLongestFirst(allFiles.filter((f) => !serial.includes(f)));
if (modeArg === "--integration") {
    parallel = integration;
} else if (!shard) {
    parallel = scheduleLongestFirst(parallel.filter((f) => !integration.includes(f)));
}

const BASE_ARGS = [
    "--experimental-transform-types",
    "--import",
    "./packages/sidecar/tests/_helpers/tsResolveHooks.ts",
    "--import",
    "./packages/sidecar/tests/_helpers/testSetup.ts",
    // Deliberately NOT --test-force-exit. It makes node exit the process as
    // soon as the root test finishes, which cuts off trailing subtests that
    // are still queued: `memory/dream.test.ts` reported 109 / 82 / 79 tests
    // across three runs with the flag, and a stable 109 without it. The
    // suite still terminates on its own — the keepalive interval in
    // tests/_helpers/testSetup.ts is cleared in the root `after()` hook, so
    // the event loop drains once the last test finishes.
];

function run(fileList, extra = [], env) {
    return new Promise((resolvePromise) => {
        const args = [
            ...BASE_ARGS,
            `--test-concurrency=${concurrency}`,
            ...extra,
            "--test",
            ...fileList,
        ];
        const child = spawn(process.execPath, args, {
            stdio: "inherit",
            cwd: repo,
            ...(env ? { env } : {}),
        });
        child.on("exit", (code, signal) => {
            if (signal) process.kill(process.pid, signal);
            resolvePromise(code ?? 1);
        });
    });
}

const serialRunsHere = modeArg !== "--integration" && serial.length > 0;
console.log(
    `[test:packages] ${cores} cores → --test-concurrency=${concurrency}; ` +
        `${parallel.length} parallel files, ${serialRunsHere ? serial.length : 0} serial` +
        (shard ? `, shard ${shard}` : "") +
        (modeArg ? `, mode ${modeArg}` : ""),
);

// The shard split applies to the parallel batch. The serial slot runs on
// the first shard only, so a sharded CI run still executes it exactly once.
let exitCode = 0;
if (shard) {
    exitCode = await run(parallel, [`--test-shard=${shard}`]);
} else {
    exitCode = await run(parallel);
}

// The integration lane runs only its own files; the serial watcher slot is
// not part of it. Default and shard modes keep the serial slot as before.
const ownsSerial = !shard || shard.startsWith("1/");
if (serialRunsHere && ownsSerial) {
    console.log(`[test:packages] serial slot: ${serial.join(", ")}`);
    const serialCode = await run(serial, [], {
        ...process.env,
        TACO_DISABLE_SKILL_HOT_RELOAD: "0",
    });
    if (exitCode === 0) exitCode = serialCode;
}

process.exit(exitCode);
