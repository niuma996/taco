import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { MASTER_BOT_ID } from "@taco-ai/protocol";
import { BotStore } from "../../src/bots/botStore.ts";
import {
    commandTouchesMasterDeniedPath,
    isMasterBot,
    resolveMasterTacoHomeAccess,
} from "../../src/bots/masterAccessPolicy.ts";
import { checkGrantRootSafety } from "../../src/permissions/grantRootSafety.ts";
import { createMutationGateHook } from "../../src/permissions/mutationGate.ts";
import { PermissionBroker } from "../../src/permissions/permissionBroker.ts";
import { createPlanModeState } from "../../src/plan/planMode.ts";
import { createWorkspaceCommandPermissionResolver } from "../../src/runtime/workspaceAssembly.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
}

afterEach(() => {
    while (tempDirs.length > 0) {
        const dir = tempDirs.pop();
        if (dir) rmSync(dir, { recursive: true, force: true });
    }
});

describe("Master Bot uniqueness & tiered access policy", () => {
    it("reserves MASTER_BOT_ID on create, strips spoofed isMaster flags, and defaults Master unattendedPolicy to allow-scoped", async () => {
        const home = makeTempDir("taco-master-uniq-");
        const store = new BotStore({ home });

        // Creating a bot named "Master" before ensureMasterSync must never claim `master`.
        const decoy = await store.create({ name: "Master" });
        assert.notEqual(decoy.bot.id, MASTER_BOT_ID);
        assert.equal(isMasterBot(decoy.bot), false);

        // Hand-editing `isMaster: true` onto a non-master bot.json is stripped on read.
        const decoyConfigPath = join(home, "bots", decoy.bot.id, "bot.json");
        writeFileSync(
            decoyConfigPath,
            JSON.stringify({ ...decoy.bot, isMaster: true }, null, 2),
            "utf8",
        );
        const reloaded = store.getProfileSync(decoy.bot.id);
        assert.ok(reloaded);
        assert.equal(reloaded.isMaster, undefined);
        assert.equal(isMasterBot(reloaded), false);

        // Master itself is initialized with allow-scoped unattended policy.
        const master = store.ensureMasterSync();
        assert.equal(master.id, MASTER_BOT_ID);
        assert.equal(master.isMaster, true);
        assert.equal(isMasterBot(master), true);
        assert.equal(master.toolsPolicy.unattendedPolicy, "allow-scoped");
    });

    it("allows $TACO_HOME/workspace in grantRootSafety while still rejecting $TACO_HOME and internal dirs", () => {
        const home = makeTempDir("taco-master-safety-");
        const prevHome = process.env.TACO_HOME;
        process.env.TACO_HOME = home;
        try {
            const defaultWs = join(home, "workspace");
            const sessionsDir = join(home, "sessions");
            const channelsDir = join(home, "channels");
            mkdirSync(defaultWs, { recursive: true });
            mkdirSync(sessionsDir, { recursive: true });
            mkdirSync(channelsDir, { recursive: true });

            assert.equal(checkGrantRootSafety(defaultWs).ok, true);
            assert.equal(checkGrantRootSafety(home).ok, false);
            assert.equal(checkGrantRootSafety(sessionsDir).ok, false);
            assert.equal(checkGrantRootSafety(channelsDir).ok, false);
        } finally {
            if (prevHome === undefined) delete process.env.TACO_HOME;
            else process.env.TACO_HOME = prevHome;
        }
    });

    it("grants Master read access to Tier 2 dirs (sessions/im, bots), write access to Tier 1, and blocks Tier 3", async () => {
        const home = makeTempDir("taco-master-gate-");
        const masterWs = join(home, "bots", "master", "workspace");
        const defaultWs = join(home, "workspace");
        const imSessionDir = join(home, "sessions", "im", "wecom");
        const channelsDir = join(home, "channels");
        mkdirSync(masterWs, { recursive: true });
        mkdirSync(defaultWs, { recursive: true });
        mkdirSync(imSessionDir, { recursive: true });
        mkdirSync(channelsDir, { recursive: true });

        const imLog = join(imSessionDir, "routing.json");
        const secretConfig = join(home, "taco.json");
        const channelSecret = join(channelsDir, "wecom.json");
        writeFileSync(imLog, "{}", "utf8");
        writeFileSync(secretConfig, "{}", "utf8");
        writeFileSync(channelSecret, "{}", "utf8");

        const access = resolveMasterTacoHomeAccess(home);
        const gate = createMutationGateHook({
            root: masterWs,
            extraWriteRoots: access.writableRoots,
            readRoots: {
                primary: masterWs,
                extra: [...access.writableRoots, ...access.readOnlyPaths],
            },
            getPlanState: () => createPlanModeState(),
            isKnownReadOnly: (name) => name === "read",
        });

        // Tier 2: reading IM session files is allowed; writing them is blocked.
        assert.equal(await gate({ toolName: "read", input: { path: imLog } }), undefined);
        const writeIm = await gate({ toolName: "write", input: { path: imLog } });
        assert.equal(writeIm?.block, true);

        // Tier 1: writing inside `$TACO_HOME/workspace` is allowed.
        assert.equal(
            await gate({ toolName: "write", input: { path: join(defaultWs, "brief.md") } }),
            undefined,
        );

        // Tier 3: reading or writing `taco.json` and `channels/` is blocked.
        const readConfig = await gate({ toolName: "read", input: { path: secretConfig } });
        assert.equal(readConfig?.block, true);
        const readChannel = await gate({ toolName: "read", input: { path: channelSecret } });
        assert.equal(readChannel?.block, true);
    });

    it("forces ask (no auto-allow) when a Master auto-mode shell command touches Tier 3 paths", async () => {
        const home = makeTempDir("taco-master-broker-");
        const masterWs = join(home, "bots", "master", "workspace");
        mkdirSync(masterWs, { recursive: true });

        const broker = new PermissionBroker(() => ({ mode: "auto", allow: [], deny: [] }), {
            commandContext: () => ({ cwd: masterWs, allowedRoots: [masterWs] }),
            hasApprover: () => false,
            shouldForceAsk: (cmd) => commandTouchesMasterDeniedPath(cmd, home),
        });

        const safeRead = await broker.evaluateAndRequest({
            sessionId: "s1",
            toolCallId: "tc1",
            command: "ls -la",
        });
        assert.equal(safeRead.approved, true);

        const sensitiveRead = await broker.evaluateAndRequest({
            sessionId: "s1",
            toolCallId: "tc2",
            command: `cat ${join(home, "taco.json")}`,
        });
        assert.equal(sensitiveRead.approved, false);
        assert.equal(sensitiveRead.evaluation.behavior, "ask");
        assert.equal(sensitiveRead.evaluation.persistentAllowed, false);

        const channelRead = await broker.evaluateAndRequest({
            sessionId: "s1",
            toolCallId: "tc3",
            command: "ls ~/.taco/channels",
        });
        assert.equal(channelRead.approved, false);
        assert.equal(channelRead.evaluation.behavior, "ask");
    });

    it("allows exempted internal bot communication and inline skills under unattended read-only while still blocking outbound/mutating tools", async () => {
        const root = makeTempDir("taco-ro-exempt-");
        const gate = createMutationGateHook({
            root,
            getPlanState: () => createPlanModeState(),
            resolveUnattendedMode: () => "read-only",
            isKnownReadOnly: (name) => name === "read" || name === "botListPeers",
            isAllowedInReadOnlyTurn: (name) =>
                name === "botSendMessage" || name === "botSendToGroup" || name === "skill",
        });

        assert.equal(
            await gate({ toolName: "botSendMessage", input: { toBotId: "master", text: "ok" } }),
            undefined,
        );
        assert.equal(
            await gate({ toolName: "botSendToGroup", input: { groupId: "g1", text: "hi" } }),
            undefined,
        );
        assert.equal(await gate({ toolName: "skill", input: { skill: "mmx-cli" } }), undefined);
        const outbound = await gate({
            toolName: "botSendToChannel",
            input: { channelId: "wecom", peerId: "p", chatId: "c", text: "hi" },
        });
        assert.equal(outbound?.block, true);
        const updateSelf = await gate({
            toolName: "botUpdateSelf",
            input: { description: "x" },
        });
        assert.equal(updateSelf?.block, true);
    });
});

describe("Master auto shell governance gating", () => {
    it("grants auto mode only on the owner's interactive desktop DM", () => {
        const resolver = createWorkspaceCommandPermissionResolver(
            () => undefined,
            () => true,
            () => ({ origin: "desktop-dm" }),
        );
        assert.equal(resolver().mode, "auto");

        for (const origin of ["bot-group", "bot-dm", "im-bridge", "scheduled-job"] as const) {
            const unattended = createWorkspaceCommandPermissionResolver(
                () => undefined,
                () => true,
                () => ({ origin }),
            );
            assert.notEqual(unattended().mode, "auto", `${origin} must not get auto shell`);
        }

        const notMaster = createWorkspaceCommandPermissionResolver(
            () => undefined,
            () => false,
            () => ({ origin: "desktop-dm" }),
        );
        assert.notEqual(notMaster().mode, "auto");
    });
});
