/** Consolidated from 7 test files; behaviour unchanged. */

import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import type { ServerPush, WorkspaceAssociationKey } from "@taco-ai/protocol";
import { asSessionId, asWorkspaceId, makeImPeerAssociationId } from "@taco-ai/protocol";
import { ProviderKeyStore } from "../../src/runtime/models/providerKeyStore.ts";
import { ClientSinkRegistry } from "../../src/server/clientSinkRegistry.ts";
import { CompactionPushAdapter } from "../../src/server/compactionPushAdapter.ts";
import { DurablePushLog } from "../../src/server/durablePushLog.ts";
import { NullTransport } from "../../src/server/nullTransport.ts";
import {
    normalizeMessageUpdate,
    redactCommandPermissionRequest,
    toToolCallPush,
} from "../../src/server/push.ts";
import type { EmitPushFn } from "../../src/server/pushTypes.ts";
import { SidecarServer } from "../../src/server/server.ts";
import { SessionEventLog } from "../../src/server/sessionEventLog.ts";
import type { Transport } from "../../src/server/transport.ts";
import { WorkspaceRegistry } from "../../src/server/workspaceRegistry.ts";
import { InMemoryTransport } from "../_helpers/inMemoryTransport.ts";
import { useTempTacoHome } from "../_helpers/tempTacoHome.ts";

describe("push.commandPermission", () => {
    describe("redactCommandPermissionRequest", () => {
        it("redacts API keys in the command string", () => {
            const request = {
                requestId: "req-1",
                sessionId: "session-1",
                toolCallId: "call-1",
                command:
                    "curl -H 'Authorization: Bearer sk-ant-api03-abc123def456789012345xyz' https://api.example.com",
                evaluation: {
                    behavior: "ask",
                    risk: "externalSideEffect",
                    reason: "network request",
                },
            };

            const [redacted, wasModified] = redactCommandPermissionRequest(request);
            assert.equal(wasModified, true);
            const redactedObj = redacted as typeof request;
            assert.ok(
                !redactedObj.command.includes("sk-ant-api03-abc123def456789012345xyz"),
                "API key must not appear in redacted command",
            );
            assert.match(redactedObj.command, /\[REDACTED:API_KEY\]/);
        });

        it("redacts bearer tokens outside headers", () => {
            const request = {
                requestId: "req-2",
                sessionId: "session-1",
                toolCallId: "call-2",
                command: "echo Bearer abc123def45678901234567890xyz",
                evaluation: {
                    behavior: "ask",
                    risk: "readOnly",
                    reason: "echo",
                },
            };

            const [redacted, wasModified] = redactCommandPermissionRequest(request);
            assert.equal(wasModified, true);
            const redactedObj = redacted as typeof request;
            assert.ok(
                !redactedObj.command.includes("abc123def45678901234567890xyz"),
                "bearer token must not appear in redacted command",
            );
            assert.match(redactedObj.command, /\[REDACTED:BEARER_TOKEN\]/);
        });

        it("leaves safe commands untouched", () => {
            const request = {
                requestId: "req-3",
                sessionId: "session-1",
                toolCallId: "call-3",
                command: "git status",
                evaluation: {
                    behavior: "ask",
                    risk: "readOnly",
                    reason: "git status",
                },
            };

            const [redacted, wasModified] = redactCommandPermissionRequest(request);
            assert.equal(wasModified, false);
            const redactedObj = redacted as typeof request;
            assert.equal(redactedObj.command, "git status");
        });
    });
});

describe("push.messageUpdate", () => {
    /**
     * normalizeMessageUpdate — copies runtime `event` field to `assistantMessageEvent` read by clients (pi 0.85 .d.ts says assistantMessageEvent but JS emits event — TS can't catch mismatch; un-normalized frame drops deltas). E2E pinned in attachedSession.core.test.ts; here pure transform incl pass-through.
     */

    describe("normalizeMessageUpdate", () => {
        it("copies the runtime `event` field onto `assistantMessageEvent` and drops pi fields", () => {
            const sub = { type: "text_delta", contentIndex: 0, delta: "hi" };
            const normalized = normalizeMessageUpdate({
                type: "message_update",
                message: { role: "assistant", timestamp: 1 },
                event: sub,
                frame: { kind: "delta" },
            }) as { assistantMessageEvent?: unknown; event?: unknown; frame?: unknown };

            assert.deepEqual(
                normalized.assistantMessageEvent,
                sub,
                "clients read assistantMessageEvent; without it every delta is dropped",
            );
            assert.equal(normalized.event, undefined);
            assert.equal(normalized.frame, undefined);
        });

        it("strips pi fields without overwriting an existing assistantMessageEvent", () => {
            const declared = { type: "text_delta", delta: "declared" };
            const normalized = normalizeMessageUpdate({
                type: "message_update",
                assistantMessageEvent: declared,
                event: { type: "text_delta", delta: "runtime" },
                frame: { kind: "delta" },
            }) as { assistantMessageEvent?: unknown; event?: unknown; frame?: unknown };

            assert.equal(normalized.assistantMessageEvent, declared);
            assert.equal("event" in normalized, false);
            assert.equal("frame" in normalized, false);
        });

        it("leaves an already-conforming event untouched", () => {
            const sub = { type: "text_delta", delta: "hi" };
            const input = {
                type: "message_update",
                message: { role: "assistant" },
                assistantMessageEvent: sub,
            };
            assert.equal(
                normalizeMessageUpdate(input),
                input,
                "same reference — no needless copy when pi honours its declaration",
            );
        });

        it("passes through other event types and non-objects", () => {
            for (const input of [
                { type: "message_end", message: { role: "assistant" } },
                { type: "tool_start", toolCallId: "tc-1" },
                undefined,
                null,
                "not-an-object",
            ]) {
                assert.equal(normalizeMessageUpdate(input), input);
            }
        });

        it("does not invent the field when the runtime omits both names", () => {
            const input = { type: "message_update", message: { role: "assistant" } };
            assert.equal(normalizeMessageUpdate(input), input);
            assert.equal(
                (input as { assistantMessageEvent?: unknown }).assistantMessageEvent,
                undefined,
            );
        });
    });
});

describe("toToolCallPush", () => {
    it("omits toolName when the harness event does not name the tool", () => {
        const start = toToolCallPush({ type: "tool_start", toolCallId: "tc-1", args: {} });
        const end = toToolCallPush({ type: "tool_end", toolCallId: "tc-1", isError: false });
        assert.ok(start);
        assert.ok(end);
        assert.equal("toolName" in start.params, false);
        assert.equal("toolName" in end.params, false);
    });

    it("keeps a harness-supplied tool name", () => {
        const start = toToolCallPush({
            type: "tool_start",
            toolCallId: "tc-1",
            toolName: "bash",
        });
        assert.equal(
            start && "toolName" in start.params ? start.params.toolName : undefined,
            "bash",
        );
    });
});

describe("clientSinkRegistry", () => {
    describe("ClientSinkRegistry.hasClient", () => {
        it("ignores non-interactive sinks such as the resident host's NullTransport", () => {
            const registry = new ClientSinkRegistry();
            registry.add(new NullTransport());
            assert.equal(registry.hasClient(), false);
            const desktop: Transport = {
                open: async () => {},
                close: async () => {},
                send: async () => {},
                onRequest: () => {},
            };
            registry.add(desktop);
            assert.equal(registry.hasClient(), true);
            registry.remove(desktop);
            assert.equal(registry.hasClient(), false);
        });
    });
});

describe("associationsFanout", () => {
    /**
     * workspace.associations_changed fan-out: client spelling vs writer spelling of directory matched by normalizing both, pushed key keeps caller raw spelling (wire contract raw strings matched client-side).
     * Run: cd packages/sidecar && pnpm exec tsx --test tests/server/associationsFanout.test.ts
     */

    const associationHome = useTempTacoHome("associations-fanout");

    interface CapturedPush {
        method: string;
        workspace: string;
        key: WorkspaceAssociationKey;
    }

    async function makeFanoutRecorder(
        cwds: string[],
    ): Promise<{ server: SidecarServer; pushes: CapturedPush[] }> {
        const registry = new WorkspaceRegistry(async () =>
            assert.fail("must not build a workspace"),
        );
        for (const cwd of cwds)
            registry.publish(asWorkspaceId(cwd), {
                dispose: async () => {},
                releaseAttachRefs: () => {},
                // The association refresh re-scans the catalogs of every
                // affected workspace; the stub records the calls instead of
                // rescanning.
                reloadSkillsNow: async () => {},
                reloadAgentsNow: () => {},
                configSources: { agentDirs: [], skillDirs: [], workspaceAgentDirs: [] },
            } as never);
        const pushes: CapturedPush[] = [];
        const sinks = new ClientSinkRegistry();
        const transport = new InMemoryTransport();
        transport.send = async (frame) => {
            if ("method" in frame && frame.method === "workspace.associations_changed") {
                pushes.push({
                    method: frame.method,
                    workspace: frame.workspace,
                    key: (frame.params as { key: WorkspaceAssociationKey }).key,
                });
            }
        };
        sinks.add(transport);
        const server = new SidecarServer({
            providerKeyStore: new ProviderKeyStore({}),
            workspaceRegistry: registry,
            clientSinkRegistry: sinks,
        });
        await server.start(new NullTransport(), []);
        return { server, pushes };
    }

    describe("external association changes", () => {
        it("refreshes a workspace opened after startup on external revoke", async (t) => {
            const home = associationHome;
            const project = await mkdtemp(join(tmpdir(), "association-project-"));
            const shared = await mkdtemp(join(tmpdir(), "association-shared-"));
            const associationFile = join(home, "workspace-associations.json");
            await writeFile(
                associationFile,
                JSON.stringify({
                    version: 4,
                    workspaces: { [project]: [{ path: shared, grants: { skills: true } }] },
                }),
            );
            const reloads = { skills: 0, agents: 0 };
            const registry = new WorkspaceRegistry(
                async () =>
                    ({
                        reloadSkillsNow: async () => {
                            reloads.skills += 1;
                        },
                        reloadAgentsNow: () => {
                            reloads.agents += 1;
                        },
                        configSources: { agentDirs: [], skillDirs: [], workspaceAgentDirs: [] },
                        executionCwd: project,
                        associatedRoots: () => [shared],
                        releaseAttachRefs: () => {},
                        dispose: async () => {},
                    }) as never,
            );
            const pushes: ServerPush[] = [];
            const sinks = new ClientSinkRegistry();
            const transport = new InMemoryTransport();
            transport.send = async (frame) => {
                if ("method" in frame && frame.method === "workspace.associations_changed")
                    pushes.push(frame);
            };
            sinks.add(transport);
            const server = new SidecarServer({
                providerKeyStore: new ProviderKeyStore({}),
                workspaceRegistry: registry,
                clientSinkRegistry: sinks,
            });
            await server.start(new NullTransport(), []);
            await server.ensureWorkspace(asWorkspaceId(project));
            t.after(async () => {
                await server.stop();
                await rm(project, { recursive: true, force: true });
                await rm(shared, { recursive: true, force: true });
            });
            const replacement = `${associationFile}.tmp`;
            await writeFile(replacement, JSON.stringify({ version: 4, workspaces: {} }));
            await (await import("node:fs/promises")).rename(replacement, associationFile);
            await server.ensureWorkspace(asWorkspaceId(project));
            const deadline = Date.now() + 2_000;
            while (reloads.skills === 0 && Date.now() < deadline) {
                await new Promise((resolve) => setTimeout(resolve, 10));
            }
            assert.equal(reloads.skills, 1);
            assert.equal(reloads.agents, 0);
            assert.equal(pushes.length, 1);
        });
    });

    describe("workspace.associations_changed fan-out", () => {
        it("reaches a workspace whose registry spelling differs from the writer's, with the raw key", async (t) => {
            const root = mkdtempSync(join(tmpdir(), "assoc-root-"));
            const { server, pushes } = await makeFanoutRecorder(["/tmp/a/../proj", "/tmp/other"]);

            t.after(() => server.stop());
            t.after(() => rm(root, { recursive: true, force: true }));
            await server.associations.set(
                { scope: "workspace", id: "/tmp/proj" },
                { entries: [{ path: root }] },
            );

            assert.equal(pushes.length, 1);
            assert.equal(pushes[0].method, "workspace.associations_changed");
            assert.equal(pushes[0].workspace, "/tmp/a/../proj");
            assert.deepEqual(pushes[0].key, { scope: "workspace", id: "/tmp/proj" });
        });

        it("fans a channel-scope change to that channel's IM conversations only", async (t) => {
            const root = mkdtempSync(join(tmpdir(), "assoc-root-"));
            const { server, pushes } = await makeFanoutRecorder([
                "im://chan-1/peer-1/chat-1",
                "im://chan-2/peer-1/chat-1",
                "/tmp/local",
            ]);

            t.after(() => server.stop());
            t.after(() => rm(root, { recursive: true, force: true }));
            await server.associations.set(
                { scope: "channel", id: "chan-1" },
                { entries: [{ path: root }] },
            );

            assert.equal(pushes.length, 1);
            assert.equal(pushes[0].workspace, "im://chan-1/peer-1/chat-1");
        });

        it("fans a peer-scope change to conversations under that peer only", async (t) => {
            const root = mkdtempSync(join(tmpdir(), "assoc-root-"));
            const { server, pushes } = await makeFanoutRecorder([
                "im://chan-1/peer-1/chat-1",
                "im://chan-1/peer-2/chat-1",
                "im://chan-2/peer-1/chat-1",
            ]);

            t.after(() => server.stop());
            t.after(() => rm(root, { recursive: true, force: true }));
            await server.associations.set(
                { scope: "peer", id: makeImPeerAssociationId("chan-1", "peer-1") },
                { entries: [{ path: root }] },
            );

            assert.equal(pushes.length, 1);
            assert.equal(pushes[0].workspace, "im://chan-1/peer-1/chat-1");
        });
    });
});

describe("sessionEventLog", () => {
    describe("SessionEventLog", () => {
        it("replays all frames after the supplied cursor in sequence order", () => {
            const log = new SessionEventLog(3);
            log.append(asWorkspaceId("/workspace"), asSessionId("session"), (seq) => ({
                jsonrpc: "2.0",
                method: "session.event",
                workspace: asWorkspaceId("/workspace"),
                session: asSessionId("session"),
                seq,
                params: { seq },
            }));
            log.append(asWorkspaceId("/workspace"), asSessionId("session"), (seq) => ({
                jsonrpc: "2.0",
                method: "session.event",
                workspace: asWorkspaceId("/workspace"),
                session: asSessionId("session"),
                seq,
                params: { seq },
            }));

            const replay = log.replay(asWorkspaceId("/workspace"), asSessionId("session"), 0);

            assert.equal(replay.resetRequired, false);
            assert.deepEqual(
                replay.events.map((event) => event.seq),
                [1, 2],
            );
            assert.equal(replay.lastSeq, 2);
        });

        it("requires a snapshot when the requested cursor predates retained frames", () => {
            const log = new SessionEventLog(2);
            for (let index = 0; index < 3; index++) {
                log.append(asWorkspaceId("/workspace"), asSessionId("session"), (seq) => ({
                    jsonrpc: "2.0",
                    method: "session.event",
                    workspace: asWorkspaceId("/workspace"),
                    session: asSessionId("session"),
                    seq,
                    params: { seq },
                }));
            }

            const replay = log.replay(asWorkspaceId("/workspace"), asSessionId("session"), 0);

            assert.equal(replay.resetRequired, true);
            assert.equal(replay.firstSeq, 2);
            assert.equal(replay.lastSeq, 3);
            assert.deepEqual(replay.events, []);
            assert.equal(log.lastSeq(asWorkspaceId("/workspace"), asSessionId("session")), 3);
        });

        it("releases one session without disturbing other streams", () => {
            const log = new SessionEventLog();
            log.append(asWorkspaceId("/workspace"), asSessionId("drop"), (seq) => ({
                jsonrpc: "2.0",
                method: "session.event",
                workspace: asWorkspaceId("/workspace"),
                session: asSessionId("drop"),
                seq,
                params: {},
            }));
            log.append(asWorkspaceId("/workspace"), asSessionId("keep"), (seq) => ({
                jsonrpc: "2.0",
                method: "session.event",
                workspace: asWorkspaceId("/workspace"),
                session: asSessionId("keep"),
                seq,
                params: {},
            }));

            log.clearSession(asWorkspaceId("/workspace"), asSessionId("drop"));

            assert.deepEqual(log.replay(asWorkspaceId("/workspace"), asSessionId("drop"), 0), {
                events: [],
                firstSeq: 1,
                lastSeq: 0,
                resetRequired: false,
            });
            assert.deepEqual(
                log
                    .replay(asWorkspaceId("/workspace"), asSessionId("keep"), 0)
                    .events.map((event) => event.seq),
                [1],
            );
        });

        it("releases every stream for a disposed workspace", () => {
            const log = new SessionEventLog();
            for (const workspace of [asWorkspaceId("/dispose"), asWorkspaceId("/keep")]) {
                log.append(asWorkspaceId(workspace), asSessionId("session"), (seq) => ({
                    jsonrpc: "2.0",
                    method: "session.event",
                    workspace,
                    session: asSessionId("session"),
                    seq,
                    params: {},
                }));
            }

            log.clearWorkspace(asWorkspaceId("/dispose"));

            assert.equal(
                log.replay(asWorkspaceId("/dispose"), asSessionId("session"), 0).lastSeq,
                0,
            );
            assert.equal(log.replay(asWorkspaceId("/keep"), asSessionId("session"), 0).lastSeq, 1);
        });
    });

    describe("SessionEventLog — terminal tombstone (session.deleted)", () => {
        it("appended after N events continues seq (not reset to 1)", () => {
            const log = new SessionEventLog();
            const ws = asWorkspaceId("/workspace");
            const sid = asSessionId("session");
            for (let i = 0; i < 5; i++) {
                log.append(ws, sid, (seq) => ({
                    jsonrpc: "2.0",
                    method: "session.event",
                    workspace: ws,
                    session: sid,
                    seq,
                    params: {},
                }));
            }
            const tombstone = log.append(ws, sid, (seq) => ({
                jsonrpc: "2.0",
                method: "session.deleted",
                workspace: ws,
                session: sid,
                seq,
                params: {},
            }));
            assert.equal(tombstone.seq, 6);
            assert.notEqual(tombstone.seq, 1);
            const replay = log.replay(ws, sid, 5);
            assert.equal(replay.events.length, 1);
            assert.equal(replay.events[0]?.method, "session.deleted");
            assert.equal(replay.events[0]?.seq, 6);
        });

        it("clearSession before append resets seq to 1 (the anti-pattern)", () => {
            // Regression contrast: clearing first creates a fresh stream whose
            // seq starts at 1 — a client that consumed seq=N discards it as a
            // duplicate. The session.deleted listener must NOT clear first.
            const log = new SessionEventLog();
            const ws = asWorkspaceId("/workspace");
            const sid = asSessionId("session");
            for (let i = 0; i < 5; i++) {
                log.append(ws, sid, (seq) => ({
                    jsonrpc: "2.0",
                    method: "session.event",
                    workspace: ws,
                    session: sid,
                    seq,
                    params: {},
                }));
            }
            log.clearSession(ws, sid);
            const after = log.append(ws, sid, (seq) => ({
                jsonrpc: "2.0",
                method: "session.deleted",
                workspace: ws,
                session: sid,
                seq,
                params: {},
            }));
            assert.equal(after.seq, 1);
        });
    });

    describe("SessionEventLog — hydrate from disk tail", () => {
        let root: string;
        before(async () => {
            root = await mkdtemp(join(tmpdir(), "taco-event-log-"));
        });
        after(async () => {
            await rm(root, { recursive: true, force: true });
        });

        function emit(
            log: SessionEventLog,
            ws: ReturnType<typeof asWorkspaceId>,
            sid: ReturnType<typeof asSessionId>,
        ) {
            return log.append(ws, sid, (seq) => ({
                jsonrpc: "2.0",
                method: "session.event" as const,
                workspace: ws,
                session: sid,
                seq,
                params: {},
            }));
        }

        it("continues seq across a simulated process restart", async () => {
            const ws = asWorkspaceId("/ws");
            const sid = asSessionId("restart");
            const disk = new DurablePushLog(root, { flushDelayMs: 1 });
            const first = new SessionEventLog(4, disk);
            for (let i = 0; i < 3; i++) emit(first, ws, sid);
            // Graceful shutdown: drains the buffer and releases the stream claim so
            // the next ring can take it over (see DurablePushLog.claim).
            await first.flushDurable();

            // New process: fresh ring over the same disk tail.
            const restarted = new SessionEventLog(4, disk);
            await restarted.hydrate(ws, sid);
            const next = emit(restarted, ws, sid);

            assert.equal(next.seq, 4);
            assert.equal(restarted.lastSeq(ws, sid), 4);
            const replay = restarted.replay(ws, sid, 2);
            assert.equal(replay.resetRequired, false);
            assert.deepEqual(
                replay.events.map((event) => event.seq),
                [3, 4],
            );
        });

        it("is a no-op while the in-memory ring is live", async () => {
            const ws = asWorkspaceId("/ws");
            const sid = asSessionId("live");
            const disk = new DurablePushLog(root, { flushDelayMs: 1 });
            const log = new SessionEventLog(4, disk);
            emit(log, ws, sid);
            emit(log, ws, sid);
            await log.hydrate(ws, sid);
            const next = emit(log, ws, sid);

            assert.equal(next.seq, 3);
        });

        it("leaves a brand-new session untouched (first frame stays seq 1)", async () => {
            const ws = asWorkspaceId("/ws");
            const sid = asSessionId("fresh");
            const disk = new DurablePushLog(root, { flushDelayMs: 1 });
            const log = new SessionEventLog(4, disk);
            await log.hydrate(ws, sid);
            const first = emit(log, ws, sid);

            assert.equal(first.seq, 1);
        });

        // Two live rings over one tail is the two-connections-one-session case.
        // Each numbers seqs independently, so the tail must follow exactly one of
        // them; the other degrades to snapshot recovery.
        it("does not interleave two live rings sharing one tail", async () => {
            const ws = asWorkspaceId("/ws");
            const sid = asSessionId("contended");
            const disk = new DurablePushLog(root, { flushDelayMs: 1 });
            const owner = new SessionEventLog(8, disk);
            const other = new SessionEventLog(8, disk);

            emit(owner, ws, sid);
            emit(owner, ws, sid);
            emit(other, ws, sid); // seq 1 again, from its own ring
            await owner.flushDurable();

            const restarted = new SessionEventLog(8, disk);
            await restarted.hydrate(ws, sid);
            // 2 from the owner, not 1 from the loser or a 1,2,1 mixture.
            assert.equal(restarted.lastSeq(ws, sid), 2);
            assert.equal(emit(restarted, ws, sid).seq, 3);
        });

        it("heals a non-monotonic disk tail so replay never deadlocks with firstSeq > lastSeq", async () => {
            const ws = asWorkspaceId("/ws");
            const sid = asSessionId("non-monotonic-hydrate");
            const dir = await mkdtemp(join(tmpdir(), "taco-event-log-corrupt-"));
            try {
                const seed = new DurablePushLog(dir, { flushDelayMs: 60_000 });
                const seedOwner = {};
                seed.scheduleAppend(
                    {
                        jsonrpc: "2.0",
                        method: "session.detached",
                        workspace: ws,
                        session: sid,
                        seq: 578,
                        params: {},
                    },
                    seedOwner,
                );
                await seed.flush();
                const files = await readdir(dir);
                const path = join(dir, files[0] as string);
                const corruptTail =
                    (await readFile(path, "utf8")) +
                    `${JSON.stringify({ jsonrpc: "2.0", method: "session.attached", workspace: ws, session: sid, seq: 1, params: {} })}\n` +
                    `${JSON.stringify({ jsonrpc: "2.0", method: "session.attached", workspace: ws, session: sid, seq: 2, params: {} })}\n`;
                await writeFile(path, corruptTail, "utf8");

                const disk = new DurablePushLog(dir, { flushDelayMs: 1 });
                const log = new SessionEventLog(512, disk);
                await log.hydrate(ws, sid);

                assert.equal(log.lastSeq(ws, sid), 2);
                const atTip = log.replay(ws, sid, 2);
                assert.equal(atTip.resetRequired, false);
                assert.equal(atTip.firstSeq, 1);
                assert.equal(atTip.lastSeq, 2);
                assert.deepEqual(atTip.events, []);
                // A client holding a stale high cursor from the old epoch must be told to reset.
                const ahead = log.replay(ws, sid, 578);
                assert.equal(ahead.resetRequired, true);
                assert.equal(ahead.firstSeq, 1);
                assert.equal(ahead.lastSeq, 2);
                assert.deepEqual(ahead.events, []);

                assert.equal(emit(log, ws, sid).seq, 3);
                await log.flushDurable();
            } finally {
                await rm(dir, { recursive: true, force: true });
            }
        });

        it("truncates interior sequence gaps on hydrate so clients reset instead of stalling", async () => {
            const ws = asWorkspaceId("/ws");
            const sid = asSessionId("gapped-hydrate");
            const dir = await mkdtemp(join(tmpdir(), "taco-event-log-gap-"));
            try {
                const seed = new DurablePushLog(dir, { flushDelayMs: 60_000 });
                seed.scheduleAppend(
                    {
                        jsonrpc: "2.0",
                        method: "session.event",
                        workspace: ws,
                        session: sid,
                        seq: 1,
                        params: {},
                    },
                    {},
                );
                await seed.flush();
                const files = await readdir(dir);
                const path = join(dir, files[0] as string);
                await writeFile(
                    path,
                    `${await readFile(path, "utf8")}${JSON.stringify({ jsonrpc: "2.0", method: "session.event", workspace: ws, session: sid, seq: 2, params: {} })}\n${JSON.stringify({ jsonrpc: "2.0", method: "session.event", workspace: ws, session: sid, seq: 4, params: {} })}\n`,
                    "utf8",
                );

                const disk = new DurablePushLog(dir, { flushDelayMs: 60_000 });
                const log = new SessionEventLog(512, disk);
                await log.hydrate(ws, sid);

                assert.equal(log.lastSeq(ws, sid), 4);
                const fromTwo = log.replay(ws, sid, 2);
                assert.equal(fromTwo.resetRequired, true);
                assert.equal(fromTwo.firstSeq, 4);
                assert.equal(fromTwo.lastSeq, 4);
                const fromThree = log.replay(ws, sid, 3);
                assert.equal(fromThree.resetRequired, false);
                assert.deepEqual(
                    fromThree.events.map((e) => e.seq),
                    [4],
                );
                await log.flushDurable();
            } finally {
                await rm(dir, { recursive: true, force: true });
            }
        });

        it("deduplicates concurrent hydrate calls and never overwrites live events arriving mid-read", async () => {
            const ws = asWorkspaceId("/ws");
            const sid = asSessionId("hydrate-race");
            let loadCalls = 0;
            let releaseRead!: () => void;
            const gate = new Promise<void>((resolve) => {
                releaseRead = resolve;
            });
            const slowDisk = {
                loadTail: async () => {
                    loadCalls++;
                    await gate;
                    return [
                        {
                            jsonrpc: "2.0" as const,
                            method: "session.event" as const,
                            workspace: ws,
                            session: sid,
                            seq: 578,
                            params: {},
                        },
                    ];
                },
                scheduleAppend: () => {},
                remove: () => {},
                flush: async () => {},
                releaseOwner: () => {},
            } as unknown as DurablePushLog;

            const log = new SessionEventLog(512, slowDisk);
            const h1 = log.hydrate(ws, sid);
            const h2 = log.hydrate(ws, sid);
            assert.equal(
                loadCalls,
                1,
                "concurrent hydrate calls for the same stream share one read",
            );

            // A live event arrives while loadTail is still pending.
            const live = emit(log, ws, sid);
            assert.equal(live.seq, 1);

            releaseRead();
            await Promise.all([h1, h2]);

            // Hydrate must not clobber the live stream with seq 578.
            assert.equal(log.lastSeq(ws, sid), 1);
            const next = emit(log, ws, sid);
            assert.equal(next.seq, 2);
        });

        it("clearing an unrelated session or workspace does not invalidate another session's in-flight hydrate", async () => {
            const wsA = asWorkspaceId("/ws-a");
            const wsB = asWorkspaceId("/ws-b");
            const sidA = asSessionId("sess-a");
            const sidB = asSessionId("sess-b");
            const sidC = asSessionId("sess-c");
            let releaseB!: () => void;
            let releaseC!: () => void;
            const gateB = new Promise<void>((resolve) => {
                releaseB = resolve;
            });
            const gateC = new Promise<void>((resolve) => {
                releaseC = resolve;
            });
            const slowDisk = {
                loadTail: async (_ws: unknown, sid: unknown) => {
                    if (sid === sidB) {
                        await gateB;
                        return [
                            {
                                jsonrpc: "2.0" as const,
                                method: "session.event" as const,
                                workspace: wsB,
                                session: sidB,
                                seq: 578,
                                params: {},
                            },
                        ];
                    }
                    await gateC;
                    return [
                        {
                            jsonrpc: "2.0" as const,
                            method: "session.event" as const,
                            workspace: wsA,
                            session: sidC,
                            seq: 99,
                            params: {},
                        },
                    ];
                },
                scheduleAppend: () => {},
                remove: () => {},
                flush: async () => {},
                releaseOwner: () => {},
            } as unknown as DurablePushLog;

            const log = new SessionEventLog(512, slowDisk);
            const hydrateB = log.hydrate(wsB, sidB);
            const hydrateC = log.hydrate(wsA, sidC);

            // Clearing unrelated session A and workspace A must not affect B,
            // while C (in workspace A) must be invalidated.
            log.clearSession(wsB, sidA);
            log.clearWorkspace(wsA);

            releaseB();
            releaseC();
            await Promise.all([hydrateB, hydrateC]);

            assert.equal(log.lastSeq(wsB, sidB), 578);
            assert.equal(emit(log, wsB, sidB).seq, 579);
            assert.equal(log.lastSeq(wsA, sidC), 0);
        });

        it("without a DurablePushLog hydrate is a no-op", async () => {
            const ws = asWorkspaceId("/ws");
            const sid = asSessionId("nodisk");
            const log = new SessionEventLog();
            await log.hydrate(ws, sid);
            assert.equal(log.lastSeq(ws, sid), 0);
            const first = emit(log, ws, sid);
            assert.equal(first.seq, 1);
        });

        it("clearSession drops the disk tail; clear() keeps it", async () => {
            const ws = asWorkspaceId("/ws");
            const sid = asSessionId("gone");
            const disk = new DurablePushLog(root, { flushDelayMs: 1 });
            const log = new SessionEventLog(4, disk);
            emit(log, ws, sid);
            await log.flushDurable();

            log.clearSession(ws, sid);
            const freshLog = new SessionEventLog(4, disk);
            await freshLog.hydrate(ws, sid);
            assert.equal(freshLog.lastSeq(ws, sid), 0);

            // Process-level clear() is the restart path — disk must survive it.
            const survivor = asSessionId("survivor");
            const keepLog = new SessionEventLog(4, disk);
            emit(keepLog, ws, survivor);
            await keepLog.flushDurable();
            keepLog.clear();
            const restarted = new SessionEventLog(4, disk);
            await restarted.hydrate(ws, survivor);
            assert.equal(restarted.lastSeq(ws, survivor), 1);
        });
    });
});

describe("durablePushLog", () => {
    const WS = asWorkspaceId("/ws");

    // Stand-in for a SessionEventLog: the append claim is identity-based, so tests
    // only need a distinct object per notional ring.
    const ring = (): object => ({});

    function frame(session: string, seq: number, params: Record<string, unknown> = {}): ServerPush {
        return {
            jsonrpc: "2.0",
            method: "session.event",
            workspace: WS,
            session: asSessionId(session),
            seq,
            params,
        };
    }

    /** Resolve the on-disk filename for a stream without duplicating the hash. */
    async function soleFile(dir: string): Promise<string> {
        const names = await readdir(dir);
        assert.equal(names.length, 1, `expected exactly one tail file, got ${names.join(", ")}`);
        return join(dir, names[0] as string);
    }

    describe("DurablePushLog", () => {
        let root: string;
        before(async () => {
            root = await mkdtemp(join(tmpdir(), "taco-push-log-"));
        });
        after(async () => {
            await rm(root, { recursive: true, force: true });
        });

        it("round-trips buffered frames through flush and loadTail", async () => {
            const disk = new DurablePushLog(root, { flushDelayMs: 1 });
            const owner = ring();
            const sid = asSessionId("roundtrip");
            disk.scheduleAppend(frame(sid, 1), owner);
            disk.scheduleAppend(frame(sid, 2, { delta: "x" }), owner);

            const tail = await disk.loadTail(WS, sid, 512, owner);

            assert.deepEqual(
                tail.map((event) => event.seq),
                [1, 2],
            );
            assert.equal((tail[1]?.params as { delta?: string }).delta, "x");
        });

        it("respects the limit and returns the most recent frames", async () => {
            const disk = new DurablePushLog(root, { flushDelayMs: 1 });
            const owner = ring();
            const sid = asSessionId("limit");
            for (let seq = 1; seq <= 5; seq++) disk.scheduleAppend(frame(sid, seq), owner);

            const tail = await disk.loadTail(WS, sid, 2, owner);

            assert.deepEqual(
                tail.map((event) => event.seq),
                [4, 5],
            );
        });

        it("repairs a torn final line instead of returning or propagating it", async () => {
            const sid = asSessionId("torn");
            const dir = await mkdtemp(join(tmpdir(), "taco-push-log-"));
            try {
                const owner = ring();
                // Seed the file through the log itself so the name matches the
                // (workspace, session) key the reader will derive.
                const seed = new DurablePushLog(dir, { flushDelayMs: 1 });
                seed.scheduleAppend(frame(sid, 1), owner);
                await seed.flush();
                const path = await soleFile(dir);
                const good = await readFile(path, "utf8");
                const torn = `${JSON.stringify(frame(sid, 2)).slice(0, 12)}{"seq":3`;
                await writeFile(path, `${good}${torn}`, "utf8");

                const disk = new DurablePushLog(dir, { flushDelayMs: 1 });
                const reader = ring();
                const tail = await disk.loadTail(WS, sid, 512, reader);

                assert.deepEqual(
                    tail.map((event) => event.seq),
                    [1],
                );
                // The file is repaired: a later append cannot weld onto the torn line.
                disk.scheduleAppend(frame(sid, 2), reader);
                await disk.loadTail(WS, sid, 512, reader);
                const raw = await readFile(path, "utf8");
                const parsedLines = raw
                    .split("\n")
                    .filter((line) => line !== "")
                    .map((line) => JSON.parse(line) as { seq: number });
                assert.deepEqual(
                    parsedLines.map((entry) => entry.seq),
                    [1, 2],
                );
            } finally {
                await rm(dir, { recursive: true, force: true });
            }
        });

        it("compacts a file that exceeds maxFileBytes to the newest keep lines", async () => {
            const sid = asSessionId("compact");
            const dir = await mkdtemp(join(tmpdir(), "taco-push-log-"));
            try {
                const owner = ring();
                const disk = new DurablePushLog(dir, {
                    flushDelayMs: 1,
                    maxFileBytes: 200,
                    keep: 3,
                });
                for (let seq = 1; seq <= 10; seq++) {
                    disk.scheduleAppend(frame(sid, seq, { pad: "0123456789".repeat(2) }), owner);
                    await disk.loadTail(WS, sid, 1, owner); // forces a flush through the chain
                }

                // Amortized compaction keeps between `keep` and `2 × keep` newest lines.
                const seqs = (await disk.loadTail(WS, sid, 512, owner)).map((event) => event.seq);
                assert.equal(seqs.at(-1), 10);
                assert.ok(seqs.length >= 3 && seqs.length <= 6, `kept ${seqs.join(",")}`);
                assert.deepEqual(
                    seqs,
                    seqs.map((_, i) => 10 - seqs.length + 1 + i),
                );
                const raw = await readFile(await soleFile(dir), "utf8");
                assert.ok(raw.length < 200 * 10);
            } finally {
                await rm(dir, { recursive: true, force: true });
            }
        });

        // Regression: a compacted tail of large frames is itself above the byte
        // budget, so a size-only trigger rewrote the whole file on every flush
        // and saturated the daemon's event loop during streaming.
        it("amortizes compaction when the kept tail outgrows maxFileBytes", async () => {
            const sid = asSessionId("large-frames");
            const dir = await mkdtemp(join(tmpdir(), "taco-push-log-"));
            try {
                const owner = ring();
                const keep = 8;
                const disk = new DurablePushLog(dir, {
                    flushDelayMs: 60_000,
                    maxFileBytes: 1024,
                    keep,
                });
                const pad = "x".repeat(4096);
                let compactions = 0;
                let previous = 0;
                for (let seq = 1; seq <= 200; seq++) {
                    disk.scheduleAppend(frame(sid, seq, { pad }), owner);
                    await disk.flush();
                    const size = (await readFile(await soleFile(dir), "utf8")).length;
                    if (size < previous) compactions++;
                    previous = size;
                }

                // One compaction per `keep` flushes at most, not one per flush.
                assert.ok(compactions > 0);
                assert.ok(compactions <= 200 / keep, `compacted ${compactions} times`);
                const tail = await disk.loadTail(WS, sid, 512, owner);
                assert.equal(tail.at(-1)?.seq, 200);
                assert.ok(tail.length >= keep && tail.length <= 2 * keep);
            } finally {
                await rm(dir, { recursive: true, force: true });
            }
        });

        it("heals non-monotonic and gapped prefixes on loadTail and rewrites the file", async () => {
            const sid = asSessionId("non-monotonic-load");
            const dir = await mkdtemp(join(tmpdir(), "taco-push-log-"));
            try {
                const seed = new DurablePushLog(dir, { flushDelayMs: 60_000 });
                seed.scheduleAppend(frame(sid, 578), ring());
                await seed.flush();
                const path = await soleFile(dir);
                await writeFile(
                    path,
                    `${await readFile(path, "utf8")}${JSON.stringify(frame(sid, 1))}\n${JSON.stringify(frame(sid, 2))}\n`,
                    "utf8",
                );

                const disk = new DurablePushLog(dir, { flushDelayMs: 60_000 });
                const reader = ring();
                const tail = await disk.loadTail(WS, sid, 512, reader);
                assert.deepEqual(
                    tail.map((e) => e.seq),
                    [1, 2],
                );
                // Rewritten on disk so subsequent appends stay contiguous.
                disk.scheduleAppend(frame(sid, 3), reader);
                await disk.flush();
                const persisted = (await readFile(path, "utf8"))
                    .split("\n")
                    .filter((l) => l !== "")
                    .map((l) => (JSON.parse(l) as { seq: number }).seq);
                assert.deepEqual(persisted, [1, 2, 3]);
            } finally {
                await rm(dir, { recursive: true, force: true });
            }
        });

        it("drops a torn tail left by a crash before appending to it", async () => {
            const sid = asSessionId("torn-append");
            const dir = await mkdtemp(join(tmpdir(), "taco-push-log-"));
            try {
                const owner = ring();
                const first = new DurablePushLog(dir, { flushDelayMs: 60_000 });
                first.scheduleAppend(frame(sid, 1), owner);
                await first.flush();
                const path = await soleFile(dir);
                await writeFile(path, `${await readFile(path, "utf8")}{"seq":2,"tor`);

                // Contiguous continuation after the torn line keeps [1, 2].
                const second = new DurablePushLog(dir, { flushDelayMs: 60_000 });
                second.scheduleAppend(frame(sid, 2), owner);
                await second.flush();

                const seqs = (await readFile(path, "utf8"))
                    .split("\n")
                    .filter((line) => line !== "")
                    .map((line) => (JSON.parse(line) as { seq: number }).seq);
                assert.deepEqual(seqs, [1, 2]);

                // A torn line that leaves a sequence gap trims to the latest contiguous suffix.
                await writeFile(path, `${await readFile(path, "utf8")}{"seq":3,"tor`);
                const third = new DurablePushLog(dir, { flushDelayMs: 60_000 });
                third.scheduleAppend(frame(sid, 4), owner);
                await third.flush();
                const afterGap = (await readFile(path, "utf8"))
                    .split("\n")
                    .filter((line) => line !== "")
                    .map((line) => (JSON.parse(line) as { seq: number }).seq);
                assert.deepEqual(afterGap, [4]);
            } finally {
                await rm(dir, { recursive: true, force: true });
            }
        });

        it("prune removes tails older than maxAge and keeps fresh or active ones", async () => {
            const dir = await mkdtemp(join(tmpdir(), "taco-push-log-"));
            try {
                const writer = new DurablePushLog(dir, { flushDelayMs: 60_000 });
                const owner = ring();
                for (const sid of ["stale", "fresh", "active"]) {
                    writer.scheduleAppend(frame(sid, 1), owner);
                }
                await writer.flush();
                const names = await readdir(dir);
                assert.equal(names.length, 3);
                await writeFile(join(dir, "leftover.jsonl.tmp"), "");
                await writeFile(join(dir, "unrelated.txt"), "");
                const old = new Date(Date.now() - 2 * 60 * 60 * 1000);
                const byStream = async (sid: string) =>
                    join(dir, (await readdir(dir)).find((n) => n.startsWith(`${sid}-`)) as string);
                for (const path of [
                    await byStream("stale"),
                    await byStream("active"),
                    join(dir, "leftover.jsonl.tmp"),
                    join(dir, "unrelated.txt"),
                ]) {
                    await utimes(path, old, old);
                }

                // A restarted process touches "active" before pruning runs.
                const restarted = new DurablePushLog(dir, { flushDelayMs: 60_000 });
                await restarted.loadTail(WS, asSessionId("active"), 512, ring());
                const removed = await restarted.prune(60 * 60 * 1000);

                assert.equal(removed, 2);
                const left = (await readdir(dir)).sort();
                assert.equal(left.length, 3);
                assert.ok(left.some((n) => n.startsWith("fresh-")));
                assert.ok(left.some((n) => n.startsWith("active-")));
                assert.ok(left.includes("unrelated.txt"), "non-tail files are left alone");
            } finally {
                await rm(dir, { recursive: true, force: true });
            }
        });

        it("prune tolerates a missing root", async () => {
            const disk = new DurablePushLog(join(tmpdir(), `taco-push-log-missing-${Date.now()}`));
            assert.equal(await disk.prune(0), 0);
        });

        it("remove deletes the file and drops buffered frames", async () => {
            const sid = asSessionId("removed");
            const dir = await mkdtemp(join(tmpdir(), "taco-push-log-"));
            try {
                const owner = ring();
                const disk = new DurablePushLog(dir, { flushDelayMs: 60_000 });
                disk.scheduleAppend(frame(sid, 1), owner);
                disk.remove(WS, sid);
                await disk.flush();

                const tail = await disk.loadTail(WS, sid, 512, owner);
                assert.deepEqual(tail, []);
                assert.equal(await readdir(dir).then((names) => names.length), 0);
            } finally {
                await rm(dir, { recursive: true, force: true });
            }
        });

        it("keeps streams isolated in per-stream files", async () => {
            const dir = await mkdtemp(join(tmpdir(), "taco-push-log-"));
            try {
                const owner = ring();
                const disk = new DurablePushLog(dir, { flushDelayMs: 1 });
                disk.scheduleAppend(frame("iso-a", 1), owner);
                disk.scheduleAppend(frame("iso-b", 1), owner);

                const a = await disk.loadTail(WS, asSessionId("iso-a"), 512, owner);
                const b = await disk.loadTail(WS, asSessionId("iso-b"), 512, owner);
                assert.equal(a.length, 1);
                assert.equal(b.length, 1);
                assert.equal(await readdir(dir).then((names) => names.length), 2);
            } finally {
                await rm(dir, { recursive: true, force: true });
            }
        });

        // The ring key is (workspace, session); a client may supply its own session
        // id to session.create, so two workspaces can legitimately share one.
        it("separates the same session id across two workspaces", async () => {
            const dir = await mkdtemp(join(tmpdir(), "taco-push-log-"));
            try {
                const owner = ring();
                const other = asWorkspaceId("/other-ws");
                const sid = asSessionId("shared-id");
                const disk = new DurablePushLog(dir, { flushDelayMs: 1 });

                disk.scheduleAppend({ ...frame(sid, 1), workspace: WS }, owner);
                disk.scheduleAppend(
                    { ...frame(sid, 7), workspace: other, params: { x: 1 } },
                    owner,
                );

                const a = await disk.loadTail(WS, sid, 512, owner);
                const b = await disk.loadTail(other, sid, 512, owner);
                assert.deepEqual(
                    a.map((e) => e.seq),
                    [1],
                );
                assert.deepEqual(
                    b.map((e) => e.seq),
                    [7],
                );
                assert.equal(await readdir(dir).then((names) => names.length), 2);
            } finally {
                await rm(dir, { recursive: true, force: true });
            }
        });

        describe("append claim", () => {
            it("admits only the first ring to touch a stream", async () => {
                const dir = await mkdtemp(join(tmpdir(), "taco-push-log-"));
                try {
                    const first = ring();
                    const second = ring();
                    const sid = asSessionId("contended");
                    const disk = new DurablePushLog(dir, { flushDelayMs: 1 });

                    disk.scheduleAppend(frame(sid, 1), first);
                    // Second ring restarts numbering at 1; interleaving the two would
                    // make the tail hydrate a sequence that never existed.
                    disk.scheduleAppend(frame(sid, 1, { from: "second" }), second);
                    disk.scheduleAppend(frame(sid, 2), first);

                    const tail = await disk.loadTail(WS, sid, 512, first);
                    assert.deepEqual(
                        tail.map((event) => event.seq),
                        [1, 2],
                    );
                    assert.ok(
                        tail.every(
                            (event) => (event.params as { from?: string }).from === undefined,
                        ),
                        "the losing ring's frame must not be persisted",
                    );
                } finally {
                    await rm(dir, { recursive: true, force: true });
                }
            });

            it("returns an empty tail to a ring that does not hold the claim", async () => {
                const dir = await mkdtemp(join(tmpdir(), "taco-push-log-"));
                try {
                    const first = ring();
                    const sid = asSessionId("claimed");
                    const disk = new DurablePushLog(dir, { flushDelayMs: 1 });
                    disk.scheduleAppend(frame(sid, 1), first);
                    await disk.flush();

                    // A non-owner must not adopt seqs it will then be unable to extend.
                    assert.deepEqual(await disk.loadTail(WS, sid, 512, ring()), []);
                    assert.equal((await disk.loadTail(WS, sid, 512, first)).length, 1);
                } finally {
                    await rm(dir, { recursive: true, force: true });
                }
            });

            it("hands the claim over after releaseOwner", async () => {
                const dir = await mkdtemp(join(tmpdir(), "taco-push-log-"));
                try {
                    const first = ring();
                    const second = ring();
                    const sid = asSessionId("handover");
                    const disk = new DurablePushLog(dir, { flushDelayMs: 1 });

                    disk.scheduleAppend(frame(sid, 1), first);
                    await disk.flush();
                    disk.releaseOwner(first);

                    // A reconnecting client must be able to continue the stream.
                    const tail = await disk.loadTail(WS, sid, 512, second);
                    assert.deepEqual(
                        tail.map((event) => event.seq),
                        [1],
                    );
                    disk.scheduleAppend(frame(sid, 2), second);
                    const extended = await disk.loadTail(WS, sid, 512, second);
                    assert.deepEqual(
                        extended.map((event) => event.seq),
                        [1, 2],
                    );
                } finally {
                    await rm(dir, { recursive: true, force: true });
                }
            });
        });

        describe("flush", () => {
            it("drains frames whose timer has not fired yet", async () => {
                const dir = await mkdtemp(join(tmpdir(), "taco-push-log-"));
                try {
                    const owner = ring();
                    // A window far longer than the test: only an explicit flush can
                    // land these, which is the graceful-shutdown case.
                    const disk = new DurablePushLog(dir, { flushDelayMs: 60_000 });
                    const sid = asSessionId("shutdown");
                    disk.scheduleAppend(frame(sid, 1), owner);
                    disk.scheduleAppend(frame(sid, 2), owner);

                    await disk.flush();

                    const raw = await readFile(await soleFile(dir), "utf8");
                    const seqs = raw
                        .split("\n")
                        .filter((line) => line !== "")
                        .map((line) => (JSON.parse(line) as { seq: number }).seq);
                    assert.deepEqual(seqs, [1, 2]);
                } finally {
                    await rm(dir, { recursive: true, force: true });
                }
            });
        });
    });
});

describe("compactionPushAdapter", () => {
    /**
     * CompactionPushAdapter unit tests — absent in-flight key → true immediately; present + committed → compaction:done push then true; timeout → false. Uses production event names (taco_compaction_start/_end from lifecycle sink; pi 0.85 emits no session_before_compact/session_compact).
     */

    /** No-op frame sink — the interlock tests only care about inflight/await state. */
    const noopEmit: EmitPushFn = () => {};

    function newAdapter(): CompactionPushAdapter {
        return new CompactionPushAdapter(noopEmit);
    }

    /** An adapter plus every push frame it emitted, in order. */
    function newRecordingAdapter(): {
        adapter: CompactionPushAdapter;
        frames: Array<{ method: string; params?: unknown }>;
    } {
        const frames: Array<{ method: string; params?: unknown }> = [];
        const adapter = new CompactionPushAdapter((method, _cwd, _sid, params) => {
            frames.push({ method: String(method), params });
        });
        return { adapter, frames };
    }

    /** Start a compaction the way the controller's lifecycle sink does. */
    function start(
        adapter: CompactionPushAdapter,
        cwd: unknown,
        sessionId: unknown,
        tokensBefore = 100,
    ): void {
        adapter.handleSessionEvent(cwd as never, sessionId as never, {
            type: "taco_compaction_start",
            tokensBefore,
        });
    }

    /** End a compaction the way the controller's lifecycle sink does. */
    function end(
        adapter: CompactionPushAdapter,
        cwd: unknown,
        sessionId: unknown,
        payload: { committed?: { summaryChars: number; fromHook: boolean }; reason?: string },
    ): void {
        adapter.handleSessionEvent(cwd as never, sessionId as never, {
            type: "taco_compaction_end",
            ...payload,
        });
    }

    describe("CompactionPushAdapter.awaitCompactionEnd", () => {
        it("returns true immediately when the session is not compressing", async () => {
            const adapter = newAdapter();
            const cwd = asWorkspaceId("/tmp/ws");
            const sessionId = asSessionId("sess-not-compacting");

            const start = Date.now();
            const ok = await adapter.awaitCompactionEnd(cwd, sessionId, 5000);
            const elapsed = Date.now() - start;

            assert.equal(ok, true);
            assert.ok(elapsed < 50, `should return fast, took ${elapsed}ms`);
        });

        it("resolves true when compaction:done fires before timeout", async () => {
            const adapter = newAdapter();
            const cwd = asWorkspaceId("/tmp/ws");
            const sessionId = asSessionId("sess-compacting-fast");

            start(adapter, cwd, sessionId);
            setTimeout(() => {
                end(adapter, cwd, sessionId, {
                    committed: { summaryChars: 9, fromHook: true },
                });
            }, 50);

            const ok = await adapter.awaitCompactionEnd(cwd, sessionId, 1000);
            assert.equal(ok, true);
            assert.equal(adapter.isCompressing(cwd, sessionId), false);
        });

        it("returns false when timeout elapses before done fires", async () => {
            const adapter = newAdapter();
            const cwd = asWorkspaceId("/tmp/ws");
            const sessionId = asSessionId("sess-compacting-slow");

            // Simulate started, but never finished — let await hit the timeout path.
            start(adapter, cwd, sessionId);

            const before = Date.now();
            const ok = await adapter.awaitCompactionEnd(cwd, sessionId, 100);
            const elapsed = Date.now() - before;

            assert.equal(ok, false);
            assert.ok(elapsed >= 95, `should wait ~100ms, took ${elapsed}ms`);
            // isCompressing still true (compression didn't finish; timeout path doesn't clean up)
            assert.equal(adapter.isCompressing(cwd, sessionId), true);
        });

        it("isCompressing reflects inflight membership", () => {
            const adapter = newAdapter();
            const cwd = asWorkspaceId("/tmp/ws");
            const sessionId = asSessionId("sess-toggle");

            assert.equal(adapter.isCompressing(cwd, sessionId), false);
            start(adapter, cwd, sessionId, 1);
            assert.equal(adapter.isCompressing(cwd, sessionId), true);
            end(adapter, cwd, sessionId, { committed: { summaryChars: 1, fromHook: false } });
            assert.equal(adapter.isCompressing(cwd, sessionId), false);
        });
    });

    describe("CompactionPushAdapter finished-frame outcome", () => {
        /** Pull the CompactionFinished params out of a recorded frame list. */
        function finishedParams(frames: Array<{ method: string; params?: unknown }>): {
            failed?: boolean;
            reason?: string;
            failureMessage?: string;
            summaryChars?: number;
            fromHook?: boolean;
        } {
            const frame = frames.find((f) => f.method === "session.compaction_finished");
            assert.ok(frame, "a CompactionFinished frame must be emitted");
            return frame.params as never;
        }

        it("reports success when the end signal carries a committed summary", () => {
            // Regression: success was previously derived from a `session_compact`
            // event that pi 0.85 never emits, so every successful compaction was
            // pushed to the desktop as a failure.
            const { adapter, frames } = newRecordingAdapter();
            const cwd = asWorkspaceId("/tmp/ws");
            const sessionId = asSessionId("sess-commit");

            start(adapter, cwd, sessionId, 4200);
            end(adapter, cwd, sessionId, {
                committed: { summaryChars: 1234, fromHook: true },
            });

            const finished = finishedParams(frames);
            assert.equal(
                finished.failed,
                false,
                "a committed summary must not be reported as failed",
            );
            assert.equal(finished.summaryChars, 1234);
            assert.equal(finished.fromHook, true);
            assert.equal(
                finished.failureMessage,
                undefined,
                "a successful compaction must not carry failure copy",
            );
        });

        it("reports failure carrying the classification when the end signal has none", () => {
            const { adapter, frames } = newRecordingAdapter();
            const cwd = asWorkspaceId("/tmp/ws");
            const sessionId = asSessionId("sess-nothing");

            start(adapter, cwd, sessionId);
            end(adapter, cwd, sessionId, { reason: "nothing" });

            const finished = finishedParams(frames);
            assert.equal(finished.failed, true);
            assert.equal(finished.reason, "nothing");
            assert.equal(finished.summaryChars, 0);
        });

        it("keeps the generic failure copy when nothing is classified", () => {
            const { adapter, frames } = newRecordingAdapter();
            const cwd = asWorkspaceId("/tmp/ws");
            const sessionId = asSessionId("sess-unclassified");

            start(adapter, cwd, sessionId);
            end(adapter, cwd, sessionId, {});

            const finished = finishedParams(frames);
            assert.equal(finished.failed, true);
            assert.equal(finished.reason, undefined);
            assert.equal(finished.failureMessage, "compaction did not commit a summary");
        });

        it("clearSession closes an open compaction silently and releases waiters", async () => {
            const { adapter, frames } = newRecordingAdapter();
            const cwd = asWorkspaceId("/tmp/ws");
            const sessionId = asSessionId("sess-clear");

            // No-op when nothing is in flight.
            adapter.clearSession(cwd, sessionId);
            assert.equal(frames.length, 0);

            start(adapter, cwd, sessionId);
            assert.equal(adapter.isCompressing(cwd, sessionId), true);
            const wait = adapter.awaitCompactionEnd(cwd, sessionId, 1_000);

            adapter.clearSession(cwd, sessionId);
            assert.equal(adapter.isCompressing(cwd, sessionId), false);
            assert.equal(await wait, true);

            const finished = finishedParams(frames) as {
                failed?: boolean;
                silent?: boolean;
                reason?: string;
                failureMessage?: string;
            };
            assert.equal(finished.failed, true);
            assert.equal(finished.silent, true);
            assert.equal(finished.reason, undefined);
            assert.equal(finished.failureMessage, undefined);
            assert.equal(finished.failureMessage, undefined);
        });
    });
});
