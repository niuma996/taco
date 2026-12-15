/** Consolidated from 3 test files; behaviour unchanged. */

import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, before, beforeEach, describe, it } from "node:test";
import type { AgentsWriteParams } from "@taco-ai/protocol";
import { asSessionId, asWorkspaceId } from "@taco-ai/protocol";
import { parseAgentMarkdown } from "../../../src/agents/loadAgents.ts";
import type { AgentDefinition } from "../../../src/agents/types.ts";
import { readGlobalConfig, saveGlobalConfig } from "../../../src/config/config.ts";
import { PermissionBroker } from "../../../src/permissions/permissionBroker.ts";
import { ProviderKeyStore } from "../../../src/runtime/models/providerKeyStore.ts";
import {
    AgentWriteError,
    agentScopeOf,
    deleteUserAgent,
    isEditableAgent,
    userAgentsDir,
    writeUserAgent,
} from "../../../src/server/handlers/agentsWrite.ts";
import { ensureAttached, requireAttached } from "../../../src/server/handlers/attachGuard.ts";
import { RpcHandlerError } from "../../../src/server/methodRegistry.ts";
import { registerBuiltinMethods } from "../../../src/server/methods.ts";
import { SidecarServer } from "../../../src/server/server.ts";
import { callMethod } from "../../_helpers/handlerCall.ts";
import { useTempTacoHome } from "../../_helpers/tempTacoHome.ts";

describe("agents.write", () => {
    /**
     * agents.write / agents.delete file ops against a temp $TACO_HOME.
     * No RPC server — the handlers are thin wrappers over these functions.
     */

    function def(over: Partial<AgentDefinition> = {}): AgentDefinition {
        return {
            agentType: "x",
            description: "d",
            systemPrompt: "body",
            source: "user",
            filePath: join(userAgentsDir(), "x.md"),
            ...over,
        };
    }

    function params(over: Partial<AgentsWriteParams> = {}): AgentsWriteParams {
        return {
            workspace: "/w" as AgentsWriteParams["workspace"],
            agentType: "my-cc",
            description: "reads things",
            runtime: "claude-code",
            maxTurns: 30,
            systemPrompt: "You read files.",
            ...over,
        };
    }

    describe("scoped agent deletion", () => {
        it("deletes the selected global definition without touching a workspace override", async () => {
            const project = mkdtempSync(join(tmpdir(), "taco-agent-scope-"));
            const global = def({
                agentType: "shared",
                filePath: join(userAgentsDir(), "shared.md"),
            });
            const local = def({
                agentType: "shared",
                filePath: join(project, ".taco", "agents", "shared.md"),
            });
            await import("node:fs/promises").then(({ mkdir, writeFile }) =>
                Promise.all([
                    mkdir(join(project, ".taco", "agents"), { recursive: true }),
                    mkdir(userAgentsDir(), { recursive: true }),
                ]).then(() =>
                    Promise.all([
                        writeFile(
                            local.filePath,
                            "---\nname: shared\ndescription: local\n---\nlocal\n",
                        ),
                        writeFile(
                            global.filePath,
                            "---\nname: shared\ndescription: global\n---\nglobal\n",
                        ),
                    ]),
                ),
            );
            try {
                await deleteUserAgent(
                    "shared",
                    [local, global],
                    { workspaceDir: project },
                    "global",
                );
                assert.equal(existsSync(global.filePath), false);
                assert.equal(existsSync(local.filePath), true);
            } finally {
                rmSync(project, { recursive: true, force: true });
                rmSync(global.filePath, { force: true });
            }
        });
    });

    describe("agentsWrite", () => {
        let home: string;
        let prevHome: string | undefined;

        beforeEach(() => {
            home = mkdtempSync(join(tmpdir(), "taco-agents-"));
            prevHome = process.env.TACO_HOME;
            process.env.TACO_HOME = home;
        });
        afterEach(() => {
            if (prevHome === undefined) delete process.env.TACO_HOME;
            else process.env.TACO_HOME = prevHome;
            rmSync(home, { recursive: true, force: true });
        });

        it("keeps a hand-written timeoutMinutes, and omits it when unset", async () => {
            await writeUserAgent(params({ timeoutMinutes: 45 }), []);
            const text = readFileSync(join(userAgentsDir(), "my-cc.md"), "utf-8");
            assert.match(text, /timeoutMinutes: 45/);
            // Round-trip through the real loader's parser.
            assert.equal(parseAgentMarkdown(text, "x", "user")?.timeoutMinutes, 45);

            await writeUserAgent(
                params({ timeoutMinutes: undefined, previousAgentType: "my-cc" }),
                [
                    {
                        agentType: "my-cc",
                        description: "reads things",
                        systemPrompt: "You read files.",
                        runtime: "claude-code",
                        source: "user",
                        filePath: join(userAgentsDir(), "my-cc.md"),
                    },
                ],
            );
            const plain = readFileSync(join(userAgentsDir(), "my-cc.md"), "utf-8");
            assert.equal(
                plain.includes("timeoutMinutes"),
                false,
                "unset means the daemon derives it, so the file stays free of a stale number",
            );
        });

        it("rejects a timeoutMinutes outside the allowed range", async () => {
            await assert.rejects(
                () => writeUserAgent(params({ timeoutMinutes: 0 }), []),
                /timeoutMinutes/,
            );
            await assert.rejects(
                () => writeUserAgent(params({ timeoutMinutes: 601 }), []),
                /timeoutMinutes/,
            );
        });

        it("creates <agentType>.md under $TACO_HOME/agents with parseable frontmatter", async () => {
            await writeUserAgent(
                params({ description: "reads: things", whenToUse: "for reads" }),
                [],
            );
            const files = readdirSync(userAgentsDir());
            assert.deepEqual(files, ["my-cc.md"]);
            const text = readFileSync(join(userAgentsDir(), "my-cc.md"), "utf-8");
            assert.match(text, /runtime: claude-code/);
            assert.match(text, /maxTurns: 30/);
            // Round-trip through the real loader's parser.
            const parsed = parseAgentMarkdown(text, "x", "user");
            assert.equal(parsed?.agentType, "my-cc");
            assert.equal(parsed?.description, "reads: things");
            assert.equal(parsed?.runtime, "claude-code");
            assert.equal(parsed?.systemPrompt, "You read files.");
        });

        it("writes a standard agent with no runtime line, so it parses as the default", async () => {
            await writeUserAgent(params({ agentType: "plain", runtime: undefined }), []);
            const text = readFileSync(join(userAgentsDir(), "plain.md"), "utf-8");
            assert.doesNotMatch(text, /runtime:/);
            assert.equal(parseAgentMarkdown(text, "x", "user")?.runtime, undefined);

            await writeUserAgent(params({ agentType: "plain2", runtime: "standard" }), []);
            assert.doesNotMatch(
                readFileSync(join(userAgentsDir(), "plain2.md"), "utf-8"),
                /runtime:/,
            );
        });

        it("round-trips claude-code tools and permission mode; defaults stay implicit", async () => {
            await writeUserAgent(
                params({
                    agentType: "cc-a",
                    tools: ["Read", "Edit"],
                    permissionMode: "acceptEdits",
                }),
                [],
            );
            const a = parseAgentMarkdown(
                readFileSync(join(userAgentsDir(), "cc-a.md"), "utf-8"),
                "x",
                "user",
            );
            assert.deepEqual(a?.tools, ["Read", "Edit"]);
            assert.equal(a?.permissionMode, "acceptEdits");

            await writeUserAgent(
                params({ agentType: "cc-b", tools: [], permissionMode: "auto" }),
                [],
            );
            const text = readFileSync(join(userAgentsDir(), "cc-b.md"), "utf-8");
            assert.doesNotMatch(text, /tools:|permissionMode:/);
        });

        it("never writes Claude Code settings for a standard agent", async () => {
            await writeUserAgent(
                params({
                    agentType: "std",
                    runtime: "standard",
                    tools: ["Read"],
                    permissionMode: "bypassPermissions",
                }),
                [],
            );
            const text = readFileSync(join(userAgentsDir(), "std.md"), "utf-8");
            assert.doesNotMatch(text, /tools:|permissionMode:/);
        });

        it("round-trips a codex agent's engine fields; defaults stay implicit", async () => {
            await writeUserAgent(
                params({
                    agentType: "cx-a",
                    runtime: "codex",
                    codex: {
                        model: "gpt-6",
                        sandbox: "read-only",
                        approvalPolicy: "never",
                    },
                }),
                [],
            );
            const text = readFileSync(join(userAgentsDir(), "cx-a.md"), "utf-8");
            assert.match(text, /runtime: codex/);
            assert.match(text, /codex:/);
            const a = parseAgentMarkdown(text, "x", "user");
            assert.equal(a?.runtime, "codex");
            assert.deepEqual(a?.codex, {
                model: "gpt-6",
                sandbox: "read-only",
                approvalPolicy: "never",
            });

            await writeUserAgent(
                params({ agentType: "cx-b", runtime: "codex", codex: { model: "gpt-6" } }),
                [],
            );
            const textB = readFileSync(join(userAgentsDir(), "cx-b.md"), "utf-8");
            assert.match(textB, /runtime: codex/);
            assert.match(textB, /codex:/);
            assert.deepEqual(parseAgentMarkdown(textB, "x", "user")?.codex, { model: "gpt-6" });
        });

        it("rejects Claude Code settings on a codex agent with a readable error", async () => {
            await assert.rejects(
                writeUserAgent(
                    params({ agentType: "cx-c", runtime: "codex", permissionMode: "acceptEdits" }),
                    [],
                ),
                /Claude Code settings/,
            );
            await assert.rejects(
                writeUserAgent(
                    params({ agentType: "cx-d", runtime: "codex", cwd: process.cwd() }),
                    [],
                ),
                /Claude Code settings/,
            );
        });

        it("rejects codex settings on a non-codex runtime", async () => {
            await assert.rejects(
                writeUserAgent(
                    params({
                        agentType: "cx-e",
                        runtime: "standard",
                        codex: { model: "gpt-6" },
                    }),
                    [],
                ),
                /codex settings require runtime/,
            );
        });

        it("rejects AskUserQuestion, which the runner always blocks", async () => {
            await assert.rejects(
                writeUserAgent(params({ tools: ["Read", "AskUserQuestion"] }), []),
                /AskUserQuestion is not available/,
            );
        });

        it("rejects tool names that are not plain identifiers", async () => {
            await assert.rejects(
                writeUserAgent(params({ tools: ["Read", "x\nrm"] }), []),
                AgentWriteError,
            );
        });

        it("rejects names that would escape the agents dir or break tooling", async () => {
            for (const bad of ["../evil", "My-Agent", "a b", "x".repeat(70)]) {
                await assert.rejects(
                    writeUserAgent(params({ agentType: bad }), []),
                    AgentWriteError,
                );
            }
            assert.ok(!readdirSync(home).includes("agents"));
        });

        it("rejects a create whose agentType already exists in any source", async () => {
            await assert.rejects(
                writeUserAgent(params({ agentType: "explorer" }), [
                    def({
                        agentType: "explorer",
                        source: "builtin",
                        filePath: "/pkg/builtin/explorer.md",
                    }),
                ]),
                /already exists/,
            );
        });

        it("rejects editing a definition outside $TACO_HOME/agents", async () => {
            const ro = def({ agentType: "ro", filePath: "/Users/x/.claude/agents/ro.md" });
            await assert.rejects(
                writeUserAgent(params({ agentType: "ro", previousAgentType: "ro" }), [ro]),
                /not editable/,
            );
            await assert.rejects(deleteUserAgent("ro", [ro]), /not editable/);
        });

        it("renames on edit: writes the new file and removes the old one", async () => {
            await writeUserAgent(params({ agentType: "old-name" }), []);
            await writeUserAgent(
                params({ agentType: "new-name", previousAgentType: "old-name", description: "v2" }),
                [def({ agentType: "old-name" })],
            );
            assert.deepEqual(readdirSync(userAgentsDir()), ["new-name.md"]);
            assert.match(
                readFileSync(join(userAgentsDir(), "new-name.md"), "utf-8"),
                /name: "new-name"/,
            );
        });

        it("rejects a rename onto an existing agentType", async () => {
            await writeUserAgent(params({ agentType: "taken" }), []);
            await writeUserAgent(params({ agentType: "mine" }), []);
            await assert.rejects(
                writeUserAgent(params({ agentType: "taken", previousAgentType: "mine" }), [
                    def({ agentType: "mine" }),
                    def({ agentType: "taken" }),
                ]),
                /already exists/,
            );
        });

        it("deletes only editable definitions", async () => {
            await writeUserAgent(params(), []);
            await deleteUserAgent("my-cc", [def({ agentType: "my-cc" })]);
            assert.equal(readdirSync(userAgentsDir()).includes("my-cc.md"), false);
            await assert.rejects(deleteUserAgent("ghost", []), /not found/);
        });

        it("并发写同一个 agent 不互相踩临时文件", async () => {
            // The write goes to `<target>.tmp-*` then renames. If the temp name were
            // derived from the pid alone, two writes in one process would share it:
            // one rename would win and the other would fail with ENOENT.
            await Promise.all([
                writeUserAgent(params({ agentType: "race", description: "v1" }), []),
                writeUserAgent(params({ agentType: "race", description: "v2" }), []),
            ]);
            const parsed = parseAgentMarkdown(
                readFileSync(join(userAgentsDir(), "race.md"), "utf-8"),
                "race",
                "user",
            );
            assert.ok(["v1", "v2"].includes(parsed?.description ?? ""));
            assert.deepEqual(
                readdirSync(userAgentsDir()).filter((f) => f.includes(".tmp-")),
                [],
                "no temp file may survive the rename",
            );
        });

        it("marks only $TACO_HOME/agents definitions as editable", () => {
            assert.equal(isEditableAgent(def()), true);
            assert.equal(isEditableAgent(def({ filePath: "/pkg/builtin/explorer.md" })), false);
            assert.equal(isEditableAgent(def({ filePath: `${userAgentsDir()}-evil/x.md` })), false);
        });
    });

    describe("agentsWrite scope", () => {
        let home: string;
        let project: string;
        let prevHome: string | undefined;

        beforeEach(() => {
            home = mkdtempSync(join(tmpdir(), "taco-agents-home-"));
            project = mkdtempSync(join(tmpdir(), "taco-agents-project-"));
            prevHome = process.env.TACO_HOME;
            process.env.TACO_HOME = home;
        });
        afterEach(() => {
            if (prevHome === undefined) delete process.env.TACO_HOME;
            else process.env.TACO_HOME = prevHome;
            rmSync(home, { recursive: true, force: true });
            rmSync(project, { recursive: true, force: true });
        });

        const projectAgentsDir = () => join(project, ".taco", "agents");
        const ctx = () => ({ workspaceDir: project });
        const inProject = (agentType: string) =>
            def({ agentType, filePath: join(projectAgentsDir(), `${agentType}.md`) });

        it("defaults to the global directory", async () => {
            await writeUserAgent(params(), [], ctx());
            assert.deepEqual(readdirSync(userAgentsDir()), ["my-cc.md"]);
            assert.equal(existsSync(projectAgentsDir()), false);
        });

        it("writes a workspace-scoped agent under <workspace>/.taco/agents", async () => {
            await writeUserAgent(params({ layer: { layer: "workspace" } }), [], ctx());
            assert.deepEqual(readdirSync(projectAgentsDir()), ["my-cc.md"]);
            assert.equal(existsSync(userAgentsDir()), false);
        });

        it("refuses a workspace scope when the conversation has no project directory", async () => {
            await assert.rejects(
                writeUserAgent(params({ layer: { layer: "workspace" } }), [], {}),
                /project directory/,
            );
            assert.equal(existsSync(projectAgentsDir()), false);
        });

        it("lets a workspace agent shadow a global one but not the reverse", async () => {
            const global = def({
                agentType: "shared",
                filePath: join(userAgentsDir(), "shared.md"),
            });
            await writeUserAgent(
                params({ agentType: "shared", layer: { layer: "workspace" } }),
                [global],
                ctx(),
            );
            assert.deepEqual(readdirSync(projectAgentsDir()), ["shared.md"]);

            await assert.rejects(
                writeUserAgent(
                    params({ agentType: "shared", layer: { layer: "global" } }),
                    [inProject("shared")],
                    ctx(),
                ),
                /already exists/,
            );
        });

        it("lets higher-priority layers shadow associated and global agents", async () => {
            const associatedRoot = mkdtempSync(join(tmpdir(), "taco-agent-associated-"));
            const associatedDir = join(associatedRoot, ".taco", "agents");
            const associatedCtx = () => ({
                ...ctx(),
                associatedAgentDirs: [{ root: associatedRoot, dir: associatedDir }],
            });
            try {
                const associated = def({
                    agentType: "shared-associated",
                    filePath: join(associatedDir, "shared-associated.md"),
                });
                await writeUserAgent(
                    params({ agentType: "shared-associated", layer: { layer: "workspace" } }),
                    [associated],
                    associatedCtx(),
                );
                assert.equal(existsSync(join(projectAgentsDir(), "shared-associated.md")), true);

                const global = def({ agentType: "shared-global" });
                await writeUserAgent(
                    params({
                        agentType: "shared-global",
                        layer: { layer: "associated", associatedDir: associatedRoot },
                    }),
                    [global],
                    associatedCtx(),
                );
                assert.equal(existsSync(join(associatedDir, "shared-global.md")), true);
            } finally {
                rmSync(associatedRoot, { recursive: true, force: true });
            }
        });

        it("still rejects shadowing a builtin or a hand-managed directory", async () => {
            for (const filePath of [
                "/pkg/builtin/explorer.md",
                "/Users/x/.claude/agents/explorer.md",
            ]) {
                await assert.rejects(
                    writeUserAgent(
                        params({ agentType: "explorer", layer: { layer: "workspace" } }),
                        [def({ agentType: "explorer", filePath })],
                        ctx(),
                    ),
                    /already exists/,
                );
            }
        });

        it("rejects a create that would overwrite a file the catalog does not show", async () => {
            // The global copy is hidden behind a workspace one of the same name.
            await writeUserAgent(
                params({ agentType: "hidden", layer: { layer: "global" } }),
                [],
                ctx(),
            );
            await writeUserAgent(
                params({ agentType: "hidden", layer: { layer: "workspace" } }),
                [def({ agentType: "hidden" })],
                ctx(),
            );
            await assert.rejects(
                writeUserAgent(
                    params({ agentType: "hidden", layer: { layer: "global" } }),
                    [inProject("hidden")],
                    ctx(),
                ),
                /already exists/,
            );
        });

        it("moves a definition between scopes: writes the new file, removes the old", async () => {
            await writeUserAgent(params({ agentType: "mover" }), [], ctx());
            await writeUserAgent(
                params({
                    agentType: "mover",
                    layer: { layer: "workspace" },
                    previousAgentType: "mover",
                }),
                [def({ agentType: "mover" })],
                ctx(),
            );
            assert.deepEqual(readdirSync(projectAgentsDir()), ["mover.md"]);
            assert.deepEqual(readdirSync(userAgentsDir()), []);
        });

        it("edits in place when scope is omitted", async () => {
            await writeUserAgent(
                params({ agentType: "stay", layer: { layer: "workspace" } }),
                [],
                ctx(),
            );
            await writeUserAgent(
                params({ agentType: "stay", previousAgentType: "stay", description: "v2" }),
                [inProject("stay")],
                ctx(),
            );
            assert.match(readFileSync(join(projectAgentsDir(), "stay.md"), "utf-8"), /v2/);
            assert.equal(existsSync(userAgentsDir()), false);
        });

        it("deletes from the scope the definition lives in", async () => {
            await writeUserAgent(
                params({ agentType: "gone", layer: { layer: "workspace" } }),
                [],
                ctx(),
            );
            await writeUserAgent(
                params({ agentType: "gone", layer: { layer: "global" } }),
                [],
                ctx(),
            ).catch(() => undefined);
            await deleteUserAgent("gone", [inProject("gone")], ctx());
            assert.equal(existsSync(join(projectAgentsDir(), "gone.md")), false);
        });

        it("classifies scope by file location and ignores the project dir without a context", () => {
            assert.equal(agentScopeOf(def(), ctx()), "global");
            assert.equal(agentScopeOf(inProject("p"), ctx()), "workspace");
            assert.equal(agentScopeOf(inProject("p")), undefined);
            assert.equal(
                agentScopeOf(def({ filePath: join(project, "elsewhere", "x.md") }), ctx()),
                undefined,
            );
            assert.equal(
                agentScopeOf(def({ filePath: `${projectAgentsDir()}-evil/x.md` }), ctx()),
                undefined,
            );
        });
    });

    describe("agentsWrite claude-code cwd", () => {
        let home: string;
        let workspaceDir: string;
        let associated: string;
        let outside: string;
        let prevHome: string | undefined;

        beforeEach(() => {
            home = mkdtempSync(join(tmpdir(), "taco-agents-cwd-home-"));
            workspaceDir = mkdtempSync(join(tmpdir(), "taco-agents-cwd-ws-"));
            associated = mkdtempSync(join(tmpdir(), "taco-agents-cwd-assoc-"));
            outside = mkdtempSync(join(tmpdir(), "taco-agents-cwd-out-"));
            prevHome = process.env.TACO_HOME;
            process.env.TACO_HOME = home;
        });
        afterEach(() => {
            if (prevHome === undefined) delete process.env.TACO_HOME;
            else process.env.TACO_HOME = prevHome;
            for (const d of [home, workspaceDir, associated, outside]) {
                rmSync(d, { recursive: true, force: true });
            }
        });

        const ctx = () => ({ workspaceDir, allowedCwds: [workspaceDir, associated] });
        const read = (name: string) => readFileSync(join(userAgentsDir(), `${name}.md`), "utf-8");

        it("writes the chosen directory and the loader reads it back", async () => {
            await writeUserAgent(params({ agentType: "fixed", cwd: associated }), [], ctx());
            const parsed = parseAgentMarkdown(read("fixed"), "x", "user");
            assert.equal(parsed?.cwd, associated);
        });

        it("accepts the workspace directory and rejects anything outside the choices", async () => {
            await writeUserAgent(params({ agentType: "home", cwd: workspaceDir }), [], ctx());
            assert.match(read("home"), /cwd: /);
            await assert.rejects(
                writeUserAgent(params({ agentType: "out", cwd: outside }), [], ctx()),
                /workspace directory or one of its associated directories/,
            );
            await assert.rejects(
                writeUserAgent(
                    params({ agentType: "sub", cwd: join(workspaceDir, "x") }),
                    [],
                    ctx(),
                ),
                /not an existing directory/,
            );
            await assert.rejects(
                writeUserAgent(params({ agentType: "rel", cwd: "relative/dir" }), [], ctx()),
                /absolute path/,
            );
        });

        it("keeps an unchanged directory that is no longer a choice here", async () => {
            // Fixed from another workspace: editing it here must not force a move.
            const existing = def({ agentType: "keep", runtime: "claude-code", cwd: outside });
            await writeUserAgent(params({ agentType: "keep", cwd: outside }), [], {
                ...ctx(),
                allowedCwds: [outside],
            });
            await writeUserAgent(
                params({
                    agentType: "keep",
                    cwd: outside,
                    previousAgentType: "keep",
                    description: "v2",
                }),
                [existing],
                ctx(),
            );
            assert.match(read("keep"), /v2/);
            await assert.rejects(
                writeUserAgent(
                    params({
                        agentType: "keep",
                        cwd: join(outside, ".."),
                        previousAgentType: "keep",
                    }),
                    [def({ agentType: "keep", runtime: "claude-code", cwd: outside })],
                    ctx(),
                ),
                /workspace directory or one of its associated directories/,
            );
        });

        it("never writes a directory for a standard agent", async () => {
            await writeUserAgent(
                params({ agentType: "std", runtime: "standard", cwd: associated }),
                [],
                ctx(),
            );
            assert.doesNotMatch(read("std"), /cwd:/);
        });

        it("omits the line when no directory is given", async () => {
            await writeUserAgent(params({ agentType: "nodir" }), [], ctx());
            assert.doesNotMatch(read("nodir"), /cwd:/);
            assert.equal(parseAgentMarkdown(read("nodir"), "x", "user")?.cwd, undefined);
        });
    });

    describe("agentsWrite codex cwd", () => {
        let home: string;
        let workspaceDir: string;
        let associated: string;
        let outside: string;
        let prevHome: string | undefined;

        beforeEach(() => {
            home = mkdtempSync(join(tmpdir(), "taco-agents-cxhome-"));
            workspaceDir = mkdtempSync(join(tmpdir(), "taco-agents-cxws-"));
            associated = mkdtempSync(join(tmpdir(), "taco-agents-cxassoc-"));
            outside = mkdtempSync(join(tmpdir(), "taco-agents-cxout-"));
            prevHome = process.env.TACO_HOME;
            process.env.TACO_HOME = home;
        });
        afterEach(() => {
            if (prevHome === undefined) delete process.env.TACO_HOME;
            else process.env.TACO_HOME = prevHome;
            for (const d of [home, workspaceDir, associated, outside]) {
                rmSync(d, { recursive: true, force: true });
            }
        });

        const ctx = () => ({ workspaceDir, allowedCwds: [workspaceDir, associated] });
        const read = (name: string) => readFileSync(join(userAgentsDir(), `${name}.md`), "utf-8");

        it("writes codex.cwd inside a codex block and the loader reads it back", async () => {
            await writeUserAgent(
                params({
                    agentType: "cx-fixed",
                    runtime: "codex",
                    codex: { cwd: associated, model: "gpt-6" },
                }),
                [],
                ctx(),
            );
            const text = read("cx-fixed");
            assert.match(text, /codex:/);
            assert.doesNotMatch(text, /^cwd:/m, "codex cwd must not leak into the Claude field");
            const parsed = parseAgentMarkdown(text, "x", "user");
            assert.equal(parsed?.codex?.cwd, associated);
            assert.equal(parsed?.codex?.model, "gpt-6");
            assert.equal(parsed?.cwd, undefined);
        });

        it("accepts the workspace directory and rejects anything outside the choices", async () => {
            await writeUserAgent(
                params({
                    agentType: "cx-home",
                    runtime: "codex",
                    codex: { cwd: workspaceDir, model: "gpt-6" },
                }),
                [],
                ctx(),
            );
            await assert.rejects(
                writeUserAgent(
                    params({
                        agentType: "cx-out",
                        runtime: "codex",
                        codex: { cwd: outside, model: "gpt-6" },
                    }),
                    [],
                    ctx(),
                ),
                /workspace directory or one of its associated directories/,
            );
            await assert.rejects(
                writeUserAgent(
                    params({
                        agentType: "cx-rel",
                        runtime: "codex",
                        codex: { cwd: "relative/dir", model: "gpt-6" },
                    }),
                    [],
                    ctx(),
                ),
                /absolute path/,
            );
        });

        it("keeps an unchanged codex cwd that is no longer a choice here", async () => {
            const existing = def({
                agentType: "cx-keep",
                runtime: "codex",
                codex: { cwd: outside, model: "gpt-6" },
            });
            await writeUserAgent(
                params({ agentType: "cx-keep", runtime: "codex", codex: existing.codex }),
                [],
                { ...ctx(), allowedCwds: [outside] },
            );
            await writeUserAgent(
                params({
                    agentType: "cx-keep",
                    runtime: "codex",
                    codex: { cwd: outside, model: "gpt-6" },
                    previousAgentType: "cx-keep",
                    description: "v2",
                }),
                [existing],
                ctx(),
            );
            assert.match(read("cx-keep"), /v2/);
        });
    });

    describe("agents.write/delete runtime reload", () => {
        const home = useTempTacoHome("agents-runtime");
        let server: SidecarServer;
        beforeEach(() => {
            server = new SidecarServer({ providerKeyStore: new ProviderKeyStore({}) });
        });
        afterEach(async () => {
            await server.stop();
        });
        const workspace = () =>
            server.ensureWorkspace(asWorkspaceId(mkdtempSync(join(home, "workspace-"))));

        it("reloads the real workspace catalog after writing and deleting a definition", async (t) => {
            const ws = await workspace();
            const reload = t.mock.method(server, "reloadAgents");
            await callMethod("agents.write", {
                server,
                workspace: ws,
                params: params({ agentType: "runtime-agent" }),
            });
            assert.equal(ws.findAgent("runtime-agent")?.systemPrompt, "You read files.");
            assert.equal(reload.mock.callCount(), 1);
            await callMethod("agents.delete", {
                server,
                workspace: ws,
                params: { workspace: ws.executionCwd, agentType: "runtime-agent" },
            });
            assert.equal(ws.findAgent("runtime-agent"), undefined);
            assert.equal(existsSync(join(userAgentsDir(), "runtime-agent.md")), false);
            assert.equal(reload.mock.callCount(), 2);
        });

        it("keeps a successful write when catalog reload fails and logs a warning", async (t) => {
            const ws = await workspace();
            t.mock.method(server, "reloadAgents", async () => {
                throw new Error("synthetic reload failure");
            });
            const stderr = t.mock.method(process.stderr, "write", () => true);
            const result = await callMethod("agents.write", {
                server,
                workspace: ws,
                params: params({ agentType: "saved-on-failure" }),
            });
            assert.deepEqual(result, { ok: true });
            assert.match(
                readFileSync(join(userAgentsDir(), "saved-on-failure.md"), "utf8"),
                /You read files/,
            );
            assert.ok(
                stderr.mock.calls.some((call) =>
                    /\[warn\].*agent catalog hot reload failed.*synthetic reload failure/.test(
                        String(call.arguments[0]),
                    ),
                ),
            );
        });

        it("round-trips a codex definition through agents.write and agents.content", async () => {
            const ws = await workspace();
            await callMethod("agents.write", {
                server,
                workspace: ws,
                params: params({
                    agentType: "codex-rpc",
                    runtime: "codex",
                    codex: {
                        model: "gpt-6",
                        sandbox: "workspace-write",
                        approvalPolicy: "on-request",
                    },
                }),
            });
            const content = await callMethod<{
                runtime?: string;
                permissionMode?: string;
                cwd?: string;
                codex?: unknown;
            }>("agents.content", {
                server,
                workspace: ws,
                params: { workspace: ws.executionCwd, agentType: "codex-rpc" },
            });
            assert.equal(content.runtime, "codex");
            assert.deepEqual(content.codex, {
                model: "gpt-6",
                sandbox: "workspace-write",
                approvalPolicy: "on-request",
            });
            assert.equal(content.permissionMode, undefined);
            assert.equal(content.cwd, undefined);
        });

        it("agents.write rejects a codex definition carrying Claude-only fields over RPC", async () => {
            const ws = await workspace();
            await assert.rejects(
                callMethod("agents.write", {
                    server,
                    workspace: ws,
                    params: params({
                        agentType: "codex-bad",
                        runtime: "codex",
                        permissionMode: "acceptEdits",
                    }),
                }),
                /Claude Code settings/,
            );
            assert.equal(existsSync(join(userAgentsDir(), "codex-bad.md")), false);
        });

        it("keeps a successful deletion when catalog reload fails", async (t) => {
            const ws = await workspace();
            await callMethod("agents.write", {
                server,
                workspace: ws,
                params: params({ agentType: "delete-on-failure" }),
            });
            t.mock.method(server, "reloadAgents", async () => {
                throw new Error("synthetic reload failure");
            });
            const stderr = t.mock.method(process.stderr, "write", () => true);
            const result = await callMethod("agents.delete", {
                server,
                workspace: ws,
                params: { workspace: ws.executionCwd, agentType: "delete-on-failure" },
            });
            assert.deepEqual(result, { ok: true });
            assert.equal(existsSync(join(userAgentsDir(), "delete-on-failure.md")), false);
            assert.ok(
                stderr.mock.calls.some((call) =>
                    /\[warn\].*agent catalog hot reload failed/.test(String(call.arguments[0])),
                ),
            );
        });
    });
});

describe("attachGuard", () => {
    /**
     * attachGuard — ensureAttached / requireAttached failure semantics.
     *
     * ensureAttached must propagate whatever workspace.attach throws (so the
     * dispatcher's normalizeError surfaces it as an RPC error). requireAttached
     * must throw RpcHandlerError("invalid_state") for a missing attached session.
     *
     * Run: cd packages/sidecar && pnpm exec tsx --test tests/server/handlers/attachGuard.test.ts
     */

    describe("requireAttached", () => {
        it("throws invalid_state when no attached session exists", () => {
            const workspace = {
                getAttached: () => undefined,
            };
            assert.throws(
                () => requireAttached(workspace as never, asSessionId("sess-1")),
                (e: unknown) =>
                    e instanceof RpcHandlerError &&
                    e.code === "invalid_state" &&
                    /not attached/i.test(e.message),
            );
        });

        it("returns the attached session when one exists", () => {
            const attached = { session: "stub" };
            const workspace = {
                getAttached: () => attached,
            };
            assert.equal(requireAttached(workspace as never, asSessionId("sess-1")), attached);
        });
    });

    describe("ensureAttached", () => {
        it("attaches lazily when no attached session exists", async () => {
            let attached: { id: string } | undefined;
            const workspace = {
                getAttached: () => attached,
                async attach(id: string) {
                    attached = { id };
                    return attached;
                },
            };
            const result = await ensureAttached(workspace as never, asSessionId("sess-2"));
            assert.deepEqual(result, { id: "sess-2" });
        });

        it("returns the existing attached session without re-attaching", async () => {
            let attachCalls = 0;
            const existing = { id: "sess-3" };
            let validationCalls = 0;
            const workspace = {
                async assertExecutionAvailable() {
                    validationCalls++;
                },
                getAttached: () => existing,
                async attach() {
                    attachCalls++;
                    return existing;
                },
            };
            const result = await ensureAttached(workspace as never, asSessionId("sess-3"));
            assert.equal(result, existing);
            assert.equal(attachCalls, 0, "attach must not be called when already attached");
            assert.equal(validationCalls, 1);
        });

        it("propagates workspace.attach failures as-is", async () => {
            const workspace = {
                getAttached: () => undefined,
                async attach() {
                    throw new Error("disk full");
                },
            };
            await assert.rejects(
                () => ensureAttached(workspace as never, asSessionId("sess-4")),
                (e: unknown) => e instanceof Error && e.message === "disk full",
            );
        });
    });
});

describe("commandPermission.persistence", () => {
    useTempTacoHome("permission-persistence");
    before(registerBuiltinMethods);
    it("ignores forged persistent approval for unsupported syntax", async () => {
        saveGlobalConfig({ commandPermissions: { mode: "auto", allow: [], deny: [] } });
        const broker = new PermissionBroker(
            () => readGlobalConfig().commandPermissions ?? { mode: "ask", allow: [], deny: [] },
        );
        const requested = new Promise<string>((resolve) =>
            broker.once("requested", (request) => resolve(request.requestId)),
        );
        const pending = broker.evaluateAndRequest({
            sessionId: "s1",
            toolCallId: "t1",
            command: "echo $(pwd)",
        });
        await callMethod("commandPermission.resolve", {
            workspace: { permissionBroker: broker },
            params: {
                workspace: "/tmp/ws",
                requestId: await requested,
                approved: true,
                scope: "global",
            },
        });
        assert.equal((await pending).scope, "once");
        assert.deepEqual(readGlobalConfig().commandPermissions?.allow, []);
    });
    it("persists a static path approval without replacing newer rules", async () => {
        saveGlobalConfig({ commandPermissions: { mode: "ask", allow: [], deny: [] } });
        const broker = new PermissionBroker(
            () => readGlobalConfig().commandPermissions ?? { mode: "ask", allow: [], deny: [] },
        );
        const requested = new Promise<string>((resolve) =>
            broker.once("requested", (request) => resolve(request.requestId)),
        );
        const command = "./gradlew build -x test";
        const pending = broker.evaluateAndRequest({ sessionId: "s1", toolCallId: "t1", command });
        const requestId = await requested;
        saveGlobalConfig({
            commandPermissionsEdit: { addAllow: ["pnpm test"], addDeny: ["git push *"] },
        });
        await callMethod("commandPermission.resolve", {
            workspace: { permissionBroker: broker },
            params: { workspace: "/tmp/ws", requestId, approved: true, scope: "global" },
        });
        assert.equal((await pending).approved, true);
        assert.deepEqual(readGlobalConfig().commandPermissions?.allow, ["pnpm test", command]);
        assert.deepEqual(readGlobalConfig().commandPermissions?.deny, ["git push *"]);
        assert.equal(
            (await broker.evaluateAndRequest({ sessionId: "s1", toolCallId: "t2", command }))
                .approved,
            true,
        );
    });
});
