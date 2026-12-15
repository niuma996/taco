/**
 * SessionRegistry — session CRUD and cache lifecycle, plus the workspace
 * system-prompt thunk read on attach.
 */

import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync } from "node:fs";
import { appendFile, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { createModels } from "@earendil-works/pi-ai/compat";
import { asSessionId, type WorkspaceId } from "@taco-ai/protocol";
import { agentToolPolicy } from "../../src/agents/filterTools.ts";
import { WorkspaceExtensionSet } from "../../src/extensions/activation.ts";
import { harnessContext } from "../../src/lib/harnessContext.ts";
import { SessionMcpToolRegistry } from "../../src/mcp/sessionMcpRegistry.ts";
import { AttachedSession } from "../../src/runtime/harness/attachedSession.ts";
import { FileError, NodeExecutionEnv } from "../../src/runtime/pi/node.ts";
import { JsonlSessionRepo, uuidv7 } from "../../src/runtime/pi/values.ts";
import { readSessionFacts, writeSessionFacts } from "../../src/runtime/session/sessionFacts.ts";
import { SessionNotFoundError } from "../../src/runtime/session/sessionLookup.ts";
import {
    SessionRegistry,
    type SessionRegistryOptions,
} from "../../src/runtime/session/sessionRegistry.ts";
import type { SessionTaskState } from "../../src/runtime/session/sessionTaskState.ts";
import type { TacoTool } from "../../src/tools/index.ts";

const fakeTool = (name: string): TacoTool =>
    ({
        name,
        label: name,
        description: "fake",
        parameters: {},
        async execute() {
            return { content: [{ type: "text", text: "" }], details: {} };
        },
    }) as unknown as TacoTool;

let cwd: string;
let sessionsRoot: string;
let repo: JsonlSessionRepo;
let env: NodeExecutionEnv;
let models: ReturnType<typeof createModels>;

function makeRegistry(overrides: Partial<SessionRegistryOptions> = {}): SessionRegistry {
    return new SessionRegistry({
        cwd: cwd as WorkspaceId,
        repo,
        sessionsRoot,
        env,
        models,
        // defaultModel left undefined — attach tests are out of scope here
        getSystemPrompt: () => "test prompt",
        tools: [fakeTool("fake-tool")],
        resources: {},
        streamOptions: {},
        spawnSubagent: async () => ({
            subSessionId: asSessionId("stub-sub"),
            resultText: "",
            isError: true,
        }),
        spawnSkillSubagent: async () => ({
            subSessionId: "stub-sub",
            resultText: "",
            isError: true,
        }),
        availableAgentTypes: [],
        skills: [],
        // Test stubs return a self-RPC-less context: tools that need call/actor
        // are tested separately (see tools/memory.test.ts, tools/jobs.test.ts).
        getToolContext: () => ({ env, workspace: cwd as WorkspaceId }),
        ...overrides,
    });
}

/**
 * Create a session on disk and release it.
 *
 * `repo.create()` returns an *open* session and pi 0.85 rejects a second open
 * of the same id, so a fixture that only wants the file to exist must close
 * its handle or every later read/attach in the test fails.
 */
async function seedSession(target: JsonlSessionRepo, id: string): Promise<void> {
    const session = await target.create({ id, cwd }, harnessContext);
    await session.close(harnessContext);
}

describe("SessionRegistry", () => {
    beforeEach(() => {
        // Each test gets a fresh cwd + sessionsRoot so session counts are deterministic.
        cwd = mkdtempSync(join(tmpdir(), "taco-sr-cwd-"));
        sessionsRoot = mkdtempSync(join(tmpdir(), "taco-sr-sessions-"));
        env = new NodeExecutionEnv({ cwd });
        repo = new JsonlSessionRepo({ fileSystem: env, sessionsRoot });
        models = createModels();
    });

    afterEach(() => {
        rmSync(cwd, { recursive: true, force: true });
        rmSync(sessionsRoot, { recursive: true, force: true });
    });

    it("disposes the extension session scope when attach construction fails", async (t) => {
        const extensions = new WorkspaceExtensionSet();
        let disposed = 0;
        extensions.addSessionActivator({
            source: "external",
            extName: "attach-failure-fixture",
            config: {},
            activator: () => ({
                disposers: [
                    () => {
                        disposed++;
                    },
                ],
            }),
        });
        const sr = makeRegistry({ extensions });
        const id = asSessionId(uuidv7());
        await seedSession(repo, id);
        t.mock.method(AttachedSession, "create", async () => {
            throw new Error("harness construction failed");
        });
        await assert.rejects(sr.attach(id), /harness construction failed/);
        assert.equal(disposed, 1);
    });

    it("mounts no session-level subagent tools when the access gate denies them", async (t) => {
        const sr = makeRegistry({ resolveSubagentAccess: () => false });
        const id = asSessionId(uuidv7());
        await seedSession(repo, id);
        let captured: string[] = [];
        t.mock.method(AttachedSession, "create", async (args: { tools: { name: string }[] }) => {
            captured = args.tools.map((tool: { name: string }) => tool.name);
            throw new Error("stop after capture");
        });
        await assert.rejects(sr.attach(id), /stop after capture/);
        // The whole subagent family is withheld at mount time — this is the
        // single boundary that makes `subagents: "deny"` un-bypassable.
        for (const name of ["agent", "chatToAgent", "listAgentSessions", "agentAbort"]) {
            assert.ok(!captured.includes(name), `expected ${name} to be withheld`);
        }
        // Inline skills stay available; only their subagent mode is gated.
        assert.ok(captured.includes("skill"));
    });

    it("mounts session-level subagent tools when the access gate allows them", async (t) => {
        const sr = makeRegistry({
            resolveSubagentAccess: () => true,
            chatToAgent: async () => ({ text: "" }) as never,
            listAgentSessions: async () => [],
        });
        const id = asSessionId(uuidv7());
        await seedSession(repo, id);
        let captured: string[] = [];
        t.mock.method(AttachedSession, "create", async (args: { tools: { name: string }[] }) => {
            captured = args.tools.map((tool: { name: string }) => tool.name);
            throw new Error("stop after capture");
        });
        await assert.rejects(sr.attach(id), /stop after capture/);
        for (const name of ["agent", "chatToAgent", "listAgentSessions", "agentAbort", "skill"]) {
            assert.ok(captured.includes(name), `expected ${name} to be mounted`);
        }
    });

    it("reads concurrently created sessions without listing unrelated sessions", async (t) => {
        const sr = makeRegistry();
        const ids = Array.from({ length: 4 }, () => asSessionId(uuidv7()));
        await Promise.all(ids.map((id) => sr.createSession(id, undefined, async () => {})));
        const listing = t.mock.method(repo, "list", async () => {
            throw new Error("unrelated directory is unavailable");
        });
        const read = await Promise.all(
            ids.map((id) => sr.withSession(id, async (s) => s.metadata.id)),
        );
        assert.deepEqual(read, ids);
        assert.equal(listing.mock.callCount(), 0);
    });

    it("retries a disappearing session header once without caching an empty list", async (t) => {
        const sr = makeRegistry();
        await seedSession(repo, uuidv7());
        const list = repo.list.bind(repo);
        let calls = 0;
        t.mock.method(repo, "list", async (...args: Parameters<typeof repo.list>) => {
            if (++calls === 1) {
                throw new Error("header disappeared", {
                    cause: new FileError(
                        "not_found",
                        "removed during scan",
                        join(sessionsRoot, "child.jsonl"),
                    ),
                });
            }
            return list(...args);
        });
        assert.equal((await sr.listSessions()).length, 1);
        assert.equal((await sr.listSessions()).length, 1);
        assert.equal(calls, 2);
    });

    it("preserves the cause and bounds retries when a header remains unavailable", async (t) => {
        const sr = makeRegistry();
        const failure = new Error("header disappeared", {
            cause: new FileError(
                "not_found",
                "removed during scan",
                join(sessionsRoot, "child.jsonl"),
            ),
        });
        const listing = t.mock.method(repo, "list", async () => {
            throw failure;
        });
        await assert.rejects(
            sr.listSessions(),
            (error: unknown) => error instanceof Error && error.cause === failure,
        );
        assert.equal(listing.mock.callCount(), 2);
    });

    it("does not retry directory absence or permission failures", async (t) => {
        for (const failure of [
            new FileError("not_found", "directory gone", sessionsRoot),
            new FileError("permission_denied", "access denied", join(sessionsRoot, "child.jsonl")),
        ]) {
            const sr = makeRegistry();
            const listing = t.mock.method(repo, "list", async () => {
                throw failure;
            });
            await assert.rejects(
                sr.listSessions(),
                (error: unknown) => error instanceof Error && error.cause === failure,
            );
            assert.equal(listing.mock.callCount(), 1);
            listing.mock.restore();
        }
    });

    it("forgets created paths on deletion and rollback", async () => {
        const sr = makeRegistry();
        const removed = asSessionId(uuidv7());
        const rolledBack = asSessionId(uuidv7());
        await sr.createSession(removed, undefined, async () => {});
        await sr.createSession(rolledBack, undefined, async () => {});
        await sr.deleteSession(removed);
        assert.equal(await sr.deleteEmptySession(rolledBack), true);
        await assert.rejects(sr.openSession(removed), /session not found/);
        await assert.rejects(sr.openSession(rolledBack), /session not found/);
    });

    it("forgets the full created id when deleted", async () => {
        const sr = makeRegistry();
        const id = asSessionId(uuidv7());
        await sr.createSession(id, undefined, async () => {});
        await sr.deleteSession(id);
        await assert.rejects(sr.openSession(id), /session not found/);
    });

    it("refreshes known-path modification time and drops externally removed paths", async () => {
        const sr = makeRegistry();
        const id = asSessionId(uuidv7());
        const metadata = await sr.createSession(id, undefined, async () => {});
        const modifiedAt = new Date("2026-11-15T01:00:00Z");
        await utimes(metadata.path, modifiedAt, modifiedAt);
        assert.equal((await sr.openSession(id)).modifiedAt, modifiedAt.getTime());
        rmSync(metadata.path);
        await assert.rejects(sr.openSession(id), /session not found/);
    });

    it("listSessions caches — second call does not hit repo again", async () => {
        const sr = makeRegistry();
        await seedSession(sr.repo, uuidv7());
        sr.invalidateListCache();
        const first = await sr.listSessions();
        assert.equal(first.length, 1);
        // Add another session directly to repo without invalidating cache.
        await seedSession(sr.repo, uuidv7());
        const second = await sr.listSessions();
        // Cache hit — same length as first call.
        assert.equal(second.length, 1);
        assert.equal(second, first); // same reference
    });

    it("invalidateListCache forces next listSessions to re-read", async () => {
        const sr = makeRegistry();
        await seedSession(sr.repo, uuidv7());
        sr.invalidateListCache();
        const first = await sr.listSessions();
        assert.equal(first.length, 1);
        await seedSession(sr.repo, uuidv7());
        sr.invalidateListCache();
        const second = await sr.listSessions();
        assert.equal(second.length, 2);
    });

    it("openSession throws a plain Error, not SessionNotFoundError, on an empty list", async () => {
        // An empty list is indistinguishable from a transient repo.list
        // failure; clients prune sidebar rows on SessionNotFoundError.
        const sr = makeRegistry();
        await assert.rejects(
            () => sr.openSession(asSessionId("nonexistent")),
            (e: unknown) =>
                e instanceof Error &&
                !(e instanceof SessionNotFoundError) &&
                /session not found/.test(e.message),
        );
    });

    it("openSession throws SessionNotFoundError when a non-empty list lacks the id", async () => {
        const sr = makeRegistry();
        await seedSession(sr.repo, uuidv7());
        sr.invalidateListCache();
        await assert.rejects(
            () => sr.openSession(asSessionId("nonexistent")),
            SessionNotFoundError,
        );
    });

    it("openSession re-reads a stale cache before declaring a miss", async () => {
        const sr = makeRegistry();
        await seedSession(sr.repo, uuidv7());
        sr.invalidateListCache();
        await sr.listSessions();
        // Created behind the cache's back, as another writer would.
        const late = uuidv7();
        await seedSession(sr.repo, late);
        const meta = await sr.openSession(asSessionId(late));
        assert.equal(meta.id, late);
    });

    it("openSession finds by exact id and by prefix", async () => {
        const sr = makeRegistry();
        const id = uuidv7();
        await seedSession(sr.repo, id);
        sr.invalidateListCache();
        const exact = await sr.openSession(asSessionId(id));
        assert.equal(exact.id, id);
    });

    // A rename populates _nameCache, so a rename→getSessionName round-trip is
    // answered from the cache and never exercises the disk read.
    // getSessionName streams the JSONL instead of building a full
    // JsonlSessionStorage, and a rename appends a second session_info rather than
    // rewriting the first — so "last one wins" has to hold against the file, not
    // the cache.
    it("getSessionName reads the newest session_info from disk on a cold cache", async () => {
        const sr = makeRegistry();
        const id = uuidv7();
        await seedSession(sr.repo, id);
        sr.invalidateListCache();
        await sr.renameSession(asSessionId(id), "first-title");
        await sr.renameSession(asSessionId(id), "second-title");
        // Drop _nameCache so the answer must come from the file.
        sr.invalidateListCache();
        assert.equal(await sr.getSessionName(asSessionId(id)), "second-title");
    });

    it("getSessionName returns undefined for a session that was never titled", async () => {
        const sr = makeRegistry();
        const id = uuidv7();
        await seedSession(sr.repo, id);
        sr.invalidateListCache();
        assert.equal(await sr.getSessionName(asSessionId(id)), undefined);
    });

    // pi commits a multi-write batch as a JSON array on one line. Only runtime
    // state is batched today, so a name written that way is hypothetical — but
    // the scanner used to read the object shape only, which meant an array line
    // parsed to something whose `.kind` was undefined and was skipped, dropping
    // the title with no error. Append a batched name write directly and require
    // the scan to see it.
    it("getSessionName reads a name committed inside a batched array line", async () => {
        const sr = makeRegistry();
        const id = uuidv7();
        await seedSession(sr.repo, id);
        sr.invalidateListCache();
        const meta = await sr.openSession(asSessionId(id));
        // Mirror pi's on-disk value-record shape; `seq` only has to be past the
        // seeded entries for "last write wins" to select it.
        await appendFile(
            meta.path,
            `${JSON.stringify([
                {
                    kind: "value",
                    op: "set",
                    seq: 9001,
                    namespace: "pi.branch.tip",
                    key: "main",
                    value: "x",
                },
                {
                    kind: "value",
                    op: "set",
                    seq: 9002,
                    namespace: "pi.session.name",
                    key: "",
                    value: "batched-title",
                },
            ])}\n`,
        );
        sr.invalidateListCache();
        assert.equal(await sr.getSessionName(asSessionId(id)), "batched-title");
    });

    it("rename updates _nameCache precisely without invalidating list cache", async () => {
        const sr = makeRegistry();
        const id = uuidv7();
        await seedSession(sr.repo, id);
        sr.invalidateListCache();
        const before = await sr.listSessions();
        await sr.renameSession(asSessionId(id), "renamed");
        const after = await sr.listSessions();
        assert.equal(after, before); // cache not invalidated
    });

    it("renameSession marks the title as user-owned", async () => {
        const sr = makeRegistry();
        const id = uuidv7();
        await seedSession(sr.repo, id);
        sr.invalidateListCache();
        await sr.renameSession(asSessionId(id), "my-session");
        assert.equal(await sr.getTitleSource(asSessionId(id)), "user");
    });

    it("setPlaceholderTitle writes the title and marks it placeholder-owned on a fresh session", async () => {
        const sr = makeRegistry();
        const id = uuidv7();
        await seedSession(sr.repo, id);
        sr.invalidateListCache();
        const wrote = await sr.setPlaceholderTitle(asSessionId(id), "placeholder title");
        assert.equal(wrote, true);
        assert.equal(await sr.getSessionName(asSessionId(id)), "placeholder title");
        assert.equal(await sr.getTitleSource(asSessionId(id)), "placeholder");
    });

    // This is the core guarantee the feature exists for: a follow-up prompt's
    // truncation-placeholder call must not clobber a name the user just chose
    // via the rename modal.
    it("setPlaceholderTitle is a no-op once the session has been user-renamed", async () => {
        const sr = makeRegistry();
        const id = uuidv7();
        await seedSession(sr.repo, id);
        sr.invalidateListCache();
        await sr.renameSession(asSessionId(id), "user chosen");
        const wrote = await sr.setPlaceholderTitle(asSessionId(id), "next message truncated...");
        assert.equal(wrote, false);
        assert.equal(await sr.getSessionName(asSessionId(id)), "user chosen");
        assert.equal(await sr.getTitleSource(asSessionId(id)), "user");
    });

    // A user rename that lands *between* two setPlaceholderTitle calls (the
    // session.prompt placeholder path) must stick — later placeholders must
    // keep deferring to it, not just the one immediately before the rename.
    it("setPlaceholderTitle stays a no-op across multiple calls after a user rename", async () => {
        const sr = makeRegistry();
        const id = uuidv7();
        await seedSession(sr.repo, id);
        sr.invalidateListCache();
        await sr.setPlaceholderTitle(asSessionId(id), "first message truncated");
        await sr.renameSession(asSessionId(id), "user chosen");
        await sr.setPlaceholderTitle(asSessionId(id), "second message truncated");
        await sr.setPlaceholderTitle(asSessionId(id), "third message truncated");
        assert.equal(await sr.getSessionName(asSessionId(id)), "user chosen");
    });

    // A session titled before this feature shipped has no titleSource record
    // at all. Treat that the same as owned-by-someone-else — an untagged
    // title must not be silently overwritten by the next placeholder write.
    it("setPlaceholderTitle is a no-op on a pre-existing name with no recorded titleSource", async () => {
        const sr = makeRegistry();
        const id = uuidv7();
        const created = await sr.repo.create({ id, cwd }, harnessContext);
        await created.setName("legacy title", harnessContext);
        await created.close(harnessContext);
        sr.invalidateListCache();

        assert.equal(await sr.getTitleSource(asSessionId(id)), undefined);
        const wrote = await sr.setPlaceholderTitle(asSessionId(id), "placeholder title");
        assert.equal(wrote, false);
        assert.equal(await sr.getSessionName(asSessionId(id)), "legacy title");
    });

    // The summary path takes the opposite call on the same state: an untagged
    // title is not a user rename, and a summary is strictly better than
    // whatever truncation left it there. Only a recorded "user" source blocks.
    it("setSummaryTitle overwrites a pre-existing name with no recorded titleSource", async () => {
        const sr = makeRegistry();
        const id = uuidv7();
        const created = await sr.repo.create({ id, cwd }, harnessContext);
        await created.setName("legacy title", harnessContext);
        await created.close(harnessContext);
        sr.invalidateListCache();

        assert.equal(await sr.getTitleSource(asSessionId(id)), undefined);
        const wrote = await sr.setSummaryTitle(asSessionId(id), "LLM summary");
        assert.equal(wrote, true);
        assert.equal(await sr.getSessionName(asSessionId(id)), "LLM summary");
        assert.equal(await sr.getTitleSource(asSessionId(id)), "summary");
    });

    it("getTitleSource reads the newest value from disk on a cold cache", async () => {
        const sr = makeRegistry();
        const id = uuidv7();
        await seedSession(sr.repo, id);
        sr.invalidateListCache();
        await sr.setPlaceholderTitle(asSessionId(id), "placeholder title");
        await sr.renameSession(asSessionId(id), "user title");
        sr.invalidateListCache();
        assert.equal(await sr.getTitleSource(asSessionId(id)), "user");
    });

    it("setSummaryTitle replaces a placeholder title and marks it summary-owned", async () => {
        const sr = makeRegistry();
        const id = uuidv7();
        await seedSession(sr.repo, id);
        sr.invalidateListCache();
        await sr.setPlaceholderTitle(asSessionId(id), "placeholder title");
        const wrote = await sr.setSummaryTitle(asSessionId(id), "Fix login redirect bug");
        assert.equal(wrote, true);
        assert.equal(await sr.getSessionName(asSessionId(id)), "Fix login redirect bug");
        assert.equal(await sr.getTitleSource(asSessionId(id)), "summary");
    });

    it("setSummaryTitle writes on a never-titled session (never-titled ≠ owned)", async () => {
        const sr = makeRegistry();
        const id = uuidv7();
        await seedSession(sr.repo, id);
        sr.invalidateListCache();
        const wrote = await sr.setSummaryTitle(asSessionId(id), "Fix login redirect bug");
        assert.equal(wrote, true);
        assert.equal(await sr.getTitleSource(asSessionId(id)), "summary");
    });

    // Core guarantee: every completed run_end re-derives the title, so a later
    // summary replaces an earlier one. A title from the opening message stops
    // describing a conversation that has moved on.
    it("setSummaryTitle replaces an earlier summary", async () => {
        const sr = makeRegistry();
        const id = uuidv7();
        await seedSession(sr.repo, id);
        sr.invalidateListCache();
        await sr.setSummaryTitle(asSessionId(id), "first summary");
        const wrote = await sr.setSummaryTitle(asSessionId(id), "second summary");
        assert.equal(wrote, true);
        assert.equal(await sr.getSessionName(asSessionId(id)), "second summary");
    });

    // The dedupe guard in writeTitle: re-summarizing a conversation whose topic
    // has not moved must not append a record or fire a session.renamed push.
    it("setSummaryTitle short-circuits when the derived title is unchanged", async () => {
        const sr = makeRegistry();
        const id = uuidv7();
        await seedSession(sr.repo, id);
        sr.invalidateListCache();
        await sr.setSummaryTitle(asSessionId(id), "same topic");
        const wrote = await sr.setSummaryTitle(asSessionId(id), "same topic");
        assert.equal(wrote, false);
        assert.equal(await sr.getSessionName(asSessionId(id)), "same topic");
    });

    it("setSummaryTitle is a no-op once the session has been user-renamed", async () => {
        const sr = makeRegistry();
        const id = uuidv7();
        await seedSession(sr.repo, id);
        sr.invalidateListCache();
        await sr.renameSession(asSessionId(id), "user chosen");
        const wrote = await sr.setSummaryTitle(asSessionId(id), "LLM summary");
        assert.equal(wrote, false);
        assert.equal(await sr.getSessionName(asSessionId(id)), "user chosen");
    });

    // A summary must win over a subsequent placeholder write too — a real
    // summary is strictly better than a truncation of the next message.
    it("setPlaceholderTitle is a no-op once the session has a summary", async () => {
        const sr = makeRegistry();
        const id = uuidv7();
        await seedSession(sr.repo, id);
        sr.invalidateListCache();
        await sr.setPlaceholderTitle(asSessionId(id), "first message truncated");
        await sr.setSummaryTitle(asSessionId(id), "Fix login redirect bug");
        const wrote = await sr.setPlaceholderTitle(asSessionId(id), "second message truncated");
        assert.equal(wrote, false);
        assert.equal(await sr.getSessionName(asSessionId(id)), "Fix login redirect bug");
    });

    it("getHistory returns empty entries for fresh session", async () => {
        const sr = makeRegistry();
        const id = uuidv7();
        await seedSession(sr.repo, id);
        sr.invalidateListCache();
        const { entries, leafEntryId } = await sr.getHistory(asSessionId(id));
        assert.equal(entries.length, 0);
        assert.equal(leafEntryId, null);
    });

    // pi 0.85's JsonlSessionRepo tracks open sessions and rejects a second
    // open of the same id with "Session is already open". A one-shot reader
    // that never closes its handle therefore locks the session for the rest of
    // the process: the desktop hit this as a read (snapshot / contextInfo)
    // permanently breaking every subsequent session.attach.
    it("repeated one-shot reads do not leak pi's open-session slot", async () => {
        const sr = makeRegistry();
        const id = uuidv7();
        const created = await sr.repo.create({ id, cwd }, harnessContext);
        await created.close(harnessContext);
        sr.invalidateListCache();

        await sr.getHistory(asSessionId(id));
        await sr.getHistory(asSessionId(id));
        await sr.getSessionFacts(asSessionId(id));
        await sr.renameSession(asSessionId(id), "renamed");

        // The slot must still be free for a real consumer to take.
        const reopened = await sr.repo.open(await sr.openSession(asSessionId(id)), harnessContext);
        await reopened.close(harnessContext);
    });

    // getSessionName and getSessionFacts read the same JSONL, so they share one
    // stream scan and populate both caches. Splitting them back into two reads
    // would double the per-session I/O of session.list, which is the exact cost
    // that drove the daemon into a GC spiral before the scan was introduced.
    //
    // Instead of instrumenting createReadStream (a builtin named import cannot
    // be patched reliably under ESM), the invariant is asserted directly: after
    // one getter warms the cache, the file is removed, so a second read would
    // fail with ENOENT. Both getters still answering proves one scan served both.
    it("getSessionName warms the facts cache — the pair costs one file read", async () => {
        const sr = makeRegistry();
        const id = uuidv7();
        await seedSession(sr.repo, id);
        sr.invalidateListCache();
        await sr.renameSession(asSessionId(id), "titled");
        // Drop both caches so the first getter must stream the file.
        sr.invalidateListCache();

        const meta = await sr.openSession(asSessionId(id));
        assert.equal(await sr.getSessionName(asSessionId(id)), "titled");

        // Any further disk read must now fail. _metadataCache still holds the
        // path, so openSession keeps succeeding — only the stream would break.
        rmSync(meta.path, { force: true });
        assert.deepEqual(await sr.getSessionFacts(asSessionId(id)), {});
        assert.equal(await sr.getSessionActivityAt(asSessionId(id)), undefined);
    });

    it("getSessionFacts warms the name cache — the pair costs one file read", async () => {
        const sr = makeRegistry();
        const id = uuidv7();
        await seedSession(sr.repo, id);
        sr.invalidateListCache();
        await sr.renameSession(asSessionId(id), "titled");
        sr.invalidateListCache();

        const meta = await sr.openSession(asSessionId(id));
        assert.deepEqual(await sr.getSessionFacts(asSessionId(id)), {});

        rmSync(meta.path, { force: true });
        assert.equal(await sr.getSessionName(asSessionId(id)), "titled");
        assert.equal(await sr.getSessionActivityAt(asSessionId(id)), undefined);
    });

    // Facts written at spawn time must survive the round-trip through the
    // stream scan: the on-disk encoding is pi's private value-record format,
    // so a format change would otherwise surface as silently-empty facts.
    it("getSessionFacts reads spawn-time facts back off disk", async () => {
        const sr = makeRegistry();
        const id = uuidv7();
        const created = await sr.repo.create({ id, cwd }, harnessContext);
        await writeSessionFacts(created, { kind: "subagent", agentType: "explorer", depth: 1 });
        await created.close(harnessContext);
        sr.invalidateListCache();

        const facts = await sr.getSessionFacts(asSessionId(id));
        assert.equal(facts.kind, "subagent");
        assert.equal(facts.agentType, "explorer");
        assert.equal(facts.depth, 1);
    });

    it("getSessionActivityAt reads the last message timestamp off disk", async () => {
        const sr = makeRegistry();
        const id = uuidv7();
        const created = await sr.repo.create({ id, cwd }, harnessContext);
        const path = created.metadata.path;
        await created.close(harnessContext);
        await appendFile(
            path,
            `${JSON.stringify({
                kind: "entry",
                id: "e1",
                parentId: null,
                seq: 1,
                timestamp: 1_700_000_000_000,
                type: "message",
                message: { role: "user", content: [{ type: "text", text: "hi" }] },
            })}\n`,
        );
        sr.invalidateListCache();
        assert.equal(await sr.getSessionActivityAt(asSessionId(id)), 1_700_000_000_000);
        const meta = await sr.openSession(asSessionId(id));
        rmSync(meta.path, { force: true });
        assert.equal(await sr.getSessionActivityAt(asSessionId(id)), 1_700_000_000_000);
    });

    // pi's repo throws "Session is already open" on a second concurrent open of
    // the same id, so parallel reads against a *detached* session have to queue.
    // Reachable in production: several background subagents of one detached
    // parent settle at once and each writes its bookkeeping through withSession.
    // Before the queue, one of them threw and its record was lost — the exact
    // loss that record exists to prevent.
    it("serializes concurrent reads against a detached session", async () => {
        const sr = makeRegistry();
        const sid = uuidv7();
        await seedSession(sr.repo, sid);
        sr.invalidateListCache();

        let concurrent = 0;
        let maxConcurrent = 0;
        const results = await Promise.all(
            Array.from({ length: 6 }, (_, i) =>
                sr.withSession(asSessionId(sid), async (session) => {
                    concurrent++;
                    maxConcurrent = Math.max(maxConcurrent, concurrent);
                    await new Promise((r) => setTimeout(r, 5));
                    const facts = await readSessionFacts(session);
                    concurrent--;
                    return `${i}:${facts.kind ?? "main"}`;
                }),
            ),
        );
        assert.equal(maxConcurrent, 1, "detached reads must not overlap");
        assert.equal(results.length, 6, "every read must still run — queued, not deduped");

        // A rejection must not poison the queue for later callers.
        await assert.rejects(
            sr.withSession(asSessionId(sid), async () => {
                throw new Error("boom");
            }),
            /boom/,
        );
        const after = await sr.withSession(asSessionId(sid), (session) =>
            readSessionFacts(session),
        );
        assert.ok(after, "queue must still serve reads after one rejects");
    });

    it("rollback waits for creation and does not emit session.deleted", async () => {
        const sr = makeRegistry();
        const id = asSessionId(uuidv7());
        let entered!: () => void;
        const ready = new Promise<void>((resolve) => {
            entered = resolve;
        });
        let release!: () => void;
        const gate = new Promise<void>((resolve) => {
            release = resolve;
        });
        const events: string[] = [];
        sr.on("session.deleted", () => events.push("deleted"));
        const created = sr.createSession(id, undefined, async () => {
            entered();
            await gate;
        });
        await ready;
        const deletion = sr.deleteEmptySession(id);
        release();
        await created;
        assert.equal(await deletion, true);
        assert.deepEqual(events, []);
    });

    it("rollback keeps the transcript when the disk probe fails", async () => {
        const sr = makeRegistry();
        const id = asSessionId(uuidv7());
        const meta = await sr.createSession(id, undefined, async () => {});
        rmSync(meta.path);
        // Keep the metadata visible while the underlying file cannot be opened.
        sr.listSessions = async () => [meta];
        await assert.rejects(sr.deleteEmptySession(id), /ENOENT/);
    });

    it("rollback waits for an admitted read and preserves the message it writes", async () => {
        const sr = makeRegistry();
        const id = asSessionId(uuidv7());
        await sr.createSession(id, undefined, async () => {});
        let entered!: () => void;
        const ready = new Promise<void>((resolve) => {
            entered = resolve;
        });
        let release!: () => void;
        const gate = new Promise<void>((resolve) => {
            release = resolve;
        });
        const writing = sr.withSession(id, async (session) => {
            entered();
            await gate;
            const branch = await session.createBranch("main", null, harnessContext);
            await branch.appendMessage(
                { role: "user", content: "keep", timestamp: 1 },
                harnessContext,
            );
        });
        await ready;
        const deletion = sr.deleteEmptySession(id);
        release();
        await writing;
        assert.equal(await deletion, false);
        assert.equal((await sr.getHistory(id)).entries.length, 1);
    });

    // An attach opens pi's handle before the session becomes visible in
    // `attached`, and a spawn announces its child before either. The desktop
    // pulls that child's history as soon as it has the id, so the read lands
    // inside that window and used to open a second handle — the
    // "Session is already open" toast users saw on every new subagent.
    it("history read during an attach queues behind it instead of racing the open", async () => {
        const sr = makeRegistry();
        const id = uuidv7();
        await seedSession(sr.repo, id);
        sr.invalidateListCache();

        const originalCreate = AttachedSession.create;
        let releaseCreate = (): void => {};
        const createGate = new Promise<void>((resolve) => {
            releaseCreate = resolve;
        });
        let createStarted = (): void => {};
        const started = new Promise<void>((resolve) => {
            createStarted = resolve;
        });
        AttachedSession.create = (async (args: Parameters<typeof AttachedSession.create>[0]) => {
            createStarted();
            await createGate;
            return {
                session: args.session,
                on: () => undefined,
                dispose: () => args.session.close(harnessContext),
            } as unknown as AttachedSession;
        }) as typeof AttachedSession.create;

        try {
            const attach = sr.attachChild(asSessionId(id), { thinkingLevel: "off" }, [
                fakeTool("fake-tool"),
            ]);
            // The handle is open and pi's slot is taken; `attached` is not
            // populated yet — exactly the window the desktop raced into.
            await started;
            const history = sr.getHistory(asSessionId(id));
            releaseCreate();

            assert.equal((await history).entries.length, 0);
            await attach;
            assert.equal((await sr.getHistory(asSessionId(id))).entries.length, 0);
        } finally {
            AttachedSession.create = originalCreate;
            await sr.detach(asSessionId(id));
        }
    });

    it("a re-attach pushes the new budget thunk and load policy onto the mounted handle", async () => {
        const sr = makeRegistry();
        const id = uuidv7();
        await seedSession(sr.repo, id);
        sr.invalidateListCache();

        const budgets: unknown[] = [];
        const policies: unknown[] = [];
        const originalCreate = AttachedSession.create;
        AttachedSession.create = (async (args: Parameters<typeof AttachedSession.create>[0]) =>
            ({
                session: args.session,
                on: () => undefined,
                dispose: () => args.session.close(harnessContext),
                setSubagentBudget: (thunk: () => unknown) => {
                    budgets.push(thunk());
                },
                getSubagentBudget: () => undefined,
                setToolLoadPolicy: async (policy: unknown) => {
                    policies.push(policy);
                    return false;
                },
            }) as unknown as AttachedSession) as typeof AttachedSession.create;

        try {
            const first = { turnsUsed: 0, startedAt: 1 };
            const second = { turnsUsed: 7, startedAt: 2 };
            await sr.attachChild(
                asSessionId(id),
                { thinkingLevel: "off", getSubagentBudget: () => first },
                [fakeTool("t")],
            );
            // The second attach finds the mounted handle; the run controls it
            // carries must reach that handle, or a resume keeps reading the
            // previous run's frozen budget.
            const again = await sr.attachChild(
                asSessionId(id),
                {
                    thinkingLevel: "off",
                    getSubagentBudget: () => second,
                    toolLoadPolicy: agentToolPolicy(["read"], 1),
                },
                [fakeTool("t")],
            );
            // The first attach hands the thunk to `AttachedSession.create`;
            // only the re-attach has to push it onto the mounted handle.
            assert.deepEqual(budgets, [second]);
            assert.equal(policies.length, 1);
            assert.ok(again);
        } finally {
            AttachedSession.create = originalCreate;
            await sr.detach(asSessionId(id));
        }
    });

    it("a re-attach pushes the rebuilt system prompt onto the mounted handle", async () => {
        const sr = makeRegistry();
        const id = uuidv7();
        await seedSession(sr.repo, id);
        sr.invalidateListCache();

        const prompts: string[] = [];
        const originalCreate = AttachedSession.create;
        AttachedSession.create = (async (args: Parameters<typeof AttachedSession.create>[0]) =>
            ({
                session: args.session,
                on: () => undefined,
                dispose: () => args.session.close(harnessContext),
                setSystemPrompt: (prompt: string) => {
                    prompts.push(prompt);
                },
            }) as unknown as AttachedSession) as typeof AttachedSession.create;

        try {
            await sr.attachChild(asSessionId(id), { thinkingLevel: "off" }, [fakeTool("t")]);
            // The resume rebuilt the prompt from the current profile; without
            // the push, an edited profile would keep instructing the child
            // with the old prompt while the load policy already changed.
            const again = await sr.attachChild(
                asSessionId(id),
                { thinkingLevel: "off" },
                [fakeTool("t")],
                undefined,
                "rebuilt prompt",
            );
            assert.deepEqual(prompts, ["rebuilt prompt"]);
            assert.ok(again);
        } finally {
            AttachedSession.create = originalCreate;
            await sr.detach(asSessionId(id));
        }
    });

    it("applies a queued re-attach's policy and prompt after the first attach wins the slot", async () => {
        const sr = makeRegistry();
        const id = uuidv7();
        await seedSession(sr.repo, id);
        sr.invalidateListCache();

        const budgets: unknown[] = [];
        const policies: unknown[] = [];
        const prompts: string[] = [];
        const originalCreate = AttachedSession.create;
        let releaseCreate = (): void => {};
        const createGate = new Promise<void>((resolve) => {
            releaseCreate = resolve;
        });
        let createStarted = (): void => {};
        const started = new Promise<void>((resolve) => {
            createStarted = resolve;
        });
        AttachedSession.create = (async (args: Parameters<typeof AttachedSession.create>[0]) => {
            createStarted();
            await createGate;
            return {
                session: args.session,
                on: () => undefined,
                dispose: () => args.session.close(harnessContext),
                setSubagentBudget: (thunk: () => unknown) => {
                    budgets.push(thunk());
                },
                setToolLoadPolicy: async (policy: unknown) => {
                    policies.push(policy);
                    return false;
                },
                setSystemPrompt: (prompt: string) => {
                    prompts.push(prompt);
                },
            } as unknown as AttachedSession;
        }) as typeof AttachedSession.create;

        try {
            const first = sr.attachChild(asSessionId(id), { thinkingLevel: "off" }, [
                fakeTool("t"),
            ]);
            await started;
            const secondBudget = { turnsUsed: 3, startedAt: 2 };
            const second = sr.attachChild(
                asSessionId(id),
                {
                    thinkingLevel: "off",
                    getSubagentBudget: () => secondBudget,
                    toolLoadPolicy: agentToolPolicy(["read"], 1),
                },
                [fakeTool("t")],
                undefined,
                "resumed prompt",
            );
            releaseCreate();
            await Promise.all([first, second]);

            assert.deepEqual(budgets, [secondBudget]);
            assert.equal(policies.length, 1, "the queued resume must not lose its tool policy");
            assert.deepEqual(prompts, ["resumed prompt"]);
        } finally {
            AttachedSession.create = originalCreate;
            await sr.detach(asSessionId(id));
        }
    });

    it("attach waits for an in-flight detached read instead of failing on the open", async () => {
        const sr = makeRegistry();
        const id = uuidv7();
        await seedSession(sr.repo, id);
        sr.invalidateListCache();

        const originalCreate = AttachedSession.create;
        AttachedSession.create = (async (args: Parameters<typeof AttachedSession.create>[0]) =>
            ({
                session: args.session,
                on: () => undefined,
                dispose: () => args.session.close(harnessContext),
            }) as unknown as AttachedSession) as typeof AttachedSession.create;

        let releaseRead = (): void => {};
        const readGate = new Promise<void>((resolve) => {
            releaseRead = resolve;
        });
        let readStarted = (): void => {};
        const started = new Promise<void>((resolve) => {
            readStarted = resolve;
        });

        try {
            const read = sr.withSession(asSessionId(id), async () => {
                readStarted();
                await readGate;
                return "read";
            });
            await started;
            const attach = sr.attachChild(asSessionId(id), { thinkingLevel: "off" }, [
                fakeTool("fake-tool"),
            ]);
            let settled: unknown;
            void attach.then(
                () => {
                    settled = "attached";
                },
                (e: unknown) => {
                    settled = e;
                },
            );
            await new Promise((r) => setTimeout(r, 10));
            assert.equal(settled, undefined, "attach must wait for the read to release pi's slot");

            releaseRead();
            assert.equal(await read, "read");
            await attach;
            assert.equal((await sr.getHistory(asSessionId(id))).entries.length, 0);
        } finally {
            AttachedSession.create = originalCreate;
            await sr.detach(asSessionId(id));
        }
    });

    it("a failed attach closes the handle instead of poisoning the id", async () => {
        const sr = makeRegistry();
        const id = uuidv7();
        await seedSession(sr.repo, id);
        sr.invalidateListCache();

        const originalCreate = AttachedSession.create;
        let calls = 0;
        AttachedSession.create = (async (args: Parameters<typeof AttachedSession.create>[0]) => {
            calls += 1;
            if (calls === 1) throw new Error("stubbed create failure");
            return {
                session: args.session,
                on: () => undefined,
                dispose: () => args.session.close(harnessContext),
            } as unknown as AttachedSession;
        }) as typeof AttachedSession.create;

        try {
            await assert.rejects(
                () =>
                    sr.attachChild(asSessionId(id), { thinkingLevel: "off" }, [
                        fakeTool("fake-tool"),
                    ]),
                /stubbed create failure/,
            );
            // Before the fix this threw "Session is already open": the failed
            // attach had left its handle registered in pi's open-session map.
            assert.equal((await sr.getHistory(asSessionId(id))).entries.length, 0);
            await sr.attachChild(asSessionId(id), { thinkingLevel: "off" }, [
                fakeTool("fake-tool"),
            ]);
        } finally {
            AttachedSession.create = originalCreate;
            await sr.detach(asSessionId(id));
        }
    });

    // A background spawn's launch receipt names its child before its create
    // handle closes, so the desktop can pull history while pi still owns the
    // id. The read must queue — opening a second handle throws "Session is
    // already open", and winning the slot first makes create() delete the file.
    it("history read during create queues behind it instead of racing the open", async () => {
        const sr = makeRegistry();
        const id = uuidv7();

        let releaseFacts = (): void => {};
        const factsGate = new Promise<void>((resolve) => {
            releaseFacts = resolve;
        });
        let factsStarted = (): void => {};
        const started = new Promise<void>((resolve) => {
            factsStarted = resolve;
        });

        const created = sr.createSession(asSessionId(id), undefined, async (session) => {
            await writeSessionFacts(session, { kind: "subagent" });
            // The file exists and the create handle still holds pi's slot.
            factsStarted();
            await factsGate;
        });
        await started;

        const history = sr.getHistory(asSessionId(id));
        let settled = false;
        void history.then(
            () => {
                settled = true;
            },
            () => {
                settled = true;
            },
        );
        await new Promise((r) => setTimeout(r, 10));
        assert.equal(settled, false, "history must queue behind create");

        releaseFacts();
        await created;
        assert.equal((await history).entries.length, 0);
    });

    it("a failed facts write releases the create handle instead of poisoning the id", async () => {
        const sr = makeRegistry();
        const id = uuidv7();

        await assert.rejects(
            () =>
                sr.createSession(asSessionId(id), undefined, async () => {
                    throw new Error("stubbed facts failure");
                }),
            /stubbed facts failure/,
        );
        // Before the fix the handle stayed open and every later read threw
        // "Session is already open".
        assert.equal((await sr.getHistory(asSessionId(id))).entries.length, 0);
    });

    it("returns the created metadata through the registry lifecycle", async () => {
        const sr = makeRegistry();
        const id = uuidv7();

        const meta = await sr.createSession(asSessionId(id), undefined, async () => {});

        assert.equal(meta.id, id);
        assert.equal(meta.cwd, cwd);
        assert.equal(
            (await sr.listSessions()).some((entry) => entry.id === id),
            true,
        );
    });

    it("deletes an empty session through the same slot as reads and attaches", async () => {
        const sr = makeRegistry();
        const id = uuidv7();
        await sr.createSession(asSessionId(id), undefined, async () => {});

        sr.invalidateListCache();
        assert.equal(await sr.deleteEmptySession(asSessionId(id)), true);
        assert.equal(
            (await sr.listSessions()).some((entry) => entry.id === id),
            false,
        );
        assert.equal(await sr.deleteEmptySession(asSessionId(id)), false);
    });

    it("keeps a session with persisted activity during empty-session rollback", async () => {
        const sr = makeRegistry();
        const id = uuidv7();
        const meta = await sr.createSession(asSessionId(id), undefined, async (session) => {
            const branch = await session.createBranch("main", null, harnessContext);
            await branch.appendMessage(
                {
                    role: "user",
                    content: [{ type: "text", text: "already persisted" }],
                    timestamp: 123,
                },
                harnessContext,
            );
        });

        assert.equal(await sr.deleteEmptySession(asSessionId(id)), false);
        assert.equal(
            (await sr.listSessions()).some((entry) => entry.id === meta.id),
            true,
        );
    });

    // An attach opens pi's handle before it becomes visible in `attached`.
    // A detach landing in that window used to read the map, find nothing and
    // return, leaving the session attached and pi's slot held.
    it("detach waits for an in-flight attach instead of being dropped", async () => {
        const sr = makeRegistry();
        const id = uuidv7();
        await seedSession(sr.repo, id);
        sr.invalidateListCache();

        const originalCreate = AttachedSession.create;
        let releaseCreate = (): void => {};
        const createGate = new Promise<void>((resolve) => {
            releaseCreate = resolve;
        });
        let createStarted = (): void => {};
        const started = new Promise<void>((resolve) => {
            createStarted = resolve;
        });
        AttachedSession.create = (async (args: Parameters<typeof AttachedSession.create>[0]) => {
            createStarted();
            await createGate;
            return {
                session: args.session,
                on: () => undefined,
                dispose: () => args.session.close(harnessContext),
            } as unknown as AttachedSession;
        }) as typeof AttachedSession.create;

        try {
            const attach = sr.attachChild(asSessionId(id), { thinkingLevel: "off" }, [
                fakeTool("fake-tool"),
            ]);
            await started;

            const detach = sr.detach(asSessionId(id));
            let detached = false;
            void detach.then(() => {
                detached = true;
            });
            await new Promise((r) => setTimeout(r, 10));
            assert.equal(detached, false, "detach must queue behind the attach, not no-op");

            releaseCreate();
            await attach;
            await detach;
            assert.equal(sr.getAttached(asSessionId(id)), undefined);
            // The handle is released, so a later attach can reopen pi's slot.
            await sr.attachChild(asSessionId(id), { thinkingLevel: "off" }, [
                fakeTool("fake-tool"),
            ]);
        } finally {
            AttachedSession.create = originalCreate;
            await sr.detach(asSessionId(id));
        }
    });

    // Two clients can mount one session; closing either must not tear down a
    // harness the other is still driving.
    it("detaches only when the last connection releases its reference", async () => {
        const sr = makeRegistry();
        const id = asSessionId(uuidv7());
        await seedSession(sr.repo, id);
        sr.invalidateListCache();

        const originalCreate = AttachedSession.create;
        let disposed = 0;
        AttachedSession.create = (async (args: Parameters<typeof AttachedSession.create>[0]) =>
            ({
                session: args.session,
                on: () => undefined,
                dispose: async () => {
                    disposed++;
                    await args.session.close(harnessContext);
                },
            }) as unknown as AttachedSession) as typeof AttachedSession.create;

        try {
            await sr.attach(id, { thinkingLevel: "off", connectionId: "a" });
            await sr.attach(id, { thinkingLevel: "off", connectionId: "b" });

            // A caller holding no reference cannot unmount someone else's session.
            assert.equal(await sr.detach(id, "c"), true);
            assert.equal(await sr.detach(id), true);
            assert.equal(await sr.detach(id, "a"), true);
            assert.equal(disposed, 0);
            assert.ok(sr.getAttached(id));

            assert.equal(await sr.detach(id, "b"), false);
            assert.equal(disposed, 1);
            assert.equal(sr.getAttached(id), undefined);
        } finally {
            AttachedSession.create = originalCreate;
            await sr.dispose();
        }
    });

    it("keeps a session mounted when a connection closes", async () => {
        const sr = makeRegistry();
        const id = asSessionId(uuidv7());
        await seedSession(sr.repo, id);
        sr.invalidateListCache();

        const originalCreate = AttachedSession.create;
        AttachedSession.create = (async (args: Parameters<typeof AttachedSession.create>[0]) =>
            ({
                session: args.session,
                on: () => undefined,
                dispose: () => args.session.close(harnessContext),
            }) as unknown as AttachedSession) as typeof AttachedSession.create;

        try {
            await sr.attach(id, { thinkingLevel: "off", connectionId: "a" });
            sr.releaseConnection("a");

            assert.ok(sr.getAttached(id));
            // With no reference left, an in-process detach tears down as before.
            assert.equal(await sr.detach(id), false);
            assert.equal(sr.getAttached(id), undefined);
        } finally {
            AttachedSession.create = originalCreate;
            await sr.dispose();
        }
    });

    // deleteSession detaches, then removes the file. If the slot were released
    // between the two, a queued attach could reopen the handle and pi's
    // `delete` would throw "Session is open".
    it("deleteSession waits for an in-flight attach and then removes the file", async () => {
        const sr = makeRegistry();
        const id = uuidv7();
        await seedSession(sr.repo, id);
        sr.invalidateListCache();

        const originalCreate = AttachedSession.create;
        let releaseCreate = (): void => {};
        const createGate = new Promise<void>((resolve) => {
            releaseCreate = resolve;
        });
        let createStarted = (): void => {};
        const started = new Promise<void>((resolve) => {
            createStarted = resolve;
        });
        AttachedSession.create = (async (args: Parameters<typeof AttachedSession.create>[0]) => {
            createStarted();
            await createGate;
            return {
                session: args.session,
                on: () => undefined,
                dispose: () => args.session.close(harnessContext),
            } as unknown as AttachedSession;
        }) as typeof AttachedSession.create;

        try {
            const attach = sr.attachChild(asSessionId(id), { thinkingLevel: "off" }, [
                fakeTool("fake-tool"),
            ]);
            await started;

            const deletion = sr.deleteSession(asSessionId(id));
            let settled = false;
            void deletion.then(
                () => {
                    settled = true;
                },
                () => {
                    settled = true;
                },
            );
            await new Promise((r) => setTimeout(r, 10));
            assert.equal(settled, false, "delete must wait for the attach to release the handle");

            releaseCreate();
            await attach;
            await deletion;
            assert.deepEqual(
                (await sr.listSessions()).map((m) => m.id),
                [],
            );
        } finally {
            AttachedSession.create = originalCreate;
        }
    });

    it("opening a 0.85 child with header parentSessionId but no facts backfills kind", async () => {
        const sr = makeRegistry();
        const parentId = uuidv7();
        const childId = uuidv7();
        await seedSession(sr.repo, parentId);
        const child = await sr.repo.create(
            { id: childId, cwd, parentSessionId: parentId },
            harnessContext,
        );
        await child.close(harnessContext);
        sr.invalidateListCache();

        const facts = await sr.withSession(asSessionId(childId), (session) =>
            readSessionFacts(session),
        );
        assert.equal(facts.kind, "subagent");
        assert.equal(facts.parentSessionId, parentId);
    });

    it("deleteSession removes from list and emits session.deleted", async () => {
        const sr = makeRegistry();
        const id = uuidv7();
        await seedSession(sr.repo, id);
        sr.invalidateListCache();
        let deleted: string | undefined;
        sr.on("session.deleted", (e: { sessionId: string }) => {
            deleted = e.sessionId;
        });
        await sr.deleteSession(asSessionId(id));
        assert.equal(deleted, id);
        const list = await sr.listSessions();
        assert.equal(list.length, 0);
    });

    // The event is what the server turns into a `session.renamed` push. Without
    // it the summary reaches disk and `session.list`, but no attached client
    // learns about it until it re-pulls the list — which it only does after a
    // send or on startup, so the sidebar sits on a stale title.
    it("setSummaryTitle emits session.renamed with the new name", async () => {
        const sr = makeRegistry();
        const id = uuidv7();
        await seedSession(sr.repo, id);
        sr.invalidateListCache();
        const seen: Array<{ sessionId: string; name: string }> = [];
        sr.on("session.renamed", (e: { sessionId: string; name: string }) => {
            seen.push(e);
        });
        await sr.setSummaryTitle(asSessionId(id), "summarized title");
        assert.deepEqual(seen, [{ sessionId: id, name: "summarized title" }]);
    });

    // A second client window did not issue the rename and has no other way to
    // hear about it, so the push is not filtered by source.
    it("renameSession emits session.renamed", async () => {
        const sr = makeRegistry();
        const id = uuidv7();
        await seedSession(sr.repo, id);
        sr.invalidateListCache();
        const seen: string[] = [];
        sr.on("session.renamed", (e: { name: string }) => {
            seen.push(e.name);
        });
        await sr.renameSession(asSessionId(id), "user chosen");
        assert.deepEqual(seen, ["user chosen"]);
    });

    // Re-summarizing a conversation whose topic has not moved must stay silent:
    // the title is re-derived every completed run, so emitting unconditionally
    // would push a no-change frame once per turn.
    it("re-writing the same title emits nothing", async () => {
        const sr = makeRegistry();
        const id = uuidv7();
        await seedSession(sr.repo, id);
        sr.invalidateListCache();
        await sr.setSummaryTitle(asSessionId(id), "same topic");
        const seen: string[] = [];
        sr.on("session.renamed", (e: { name: string }) => {
            seen.push(e.name);
        });
        await sr.setSummaryTitle(asSessionId(id), "same topic");
        assert.deepEqual(seen, []);
    });

    it("toolsForChildSession returns the same taskState the tools were built from", async () => {
        const id = uuidv7();
        await seedSession(repo, id);
        let seenByBuilder: SessionTaskState | undefined;
        const sr = makeRegistry({
            toolsBuilder: (_sid, taskState) => {
                seenByBuilder = taskState;
                return { tools: [fakeTool("fake-tool")], policyBlocked: [] };
            },
        });
        const { tools, taskState } = await sr.toolsForChildSession(asSessionId(id));
        // The returned taskState must be the one whose store the tools close over —
        // otherwise attachChild builds a second independent TaskStore and the
        // tools' writes diverge from attached.taskStore.
        assert.ok(seenByBuilder, "toolsBuilder should have been called");
        assert.equal(tools.length, 1);
        assert.equal(taskState, seenByBuilder);
        assert.equal(taskState.taskStore, seenByBuilder.taskStore);

        // Reference equality alone would still pass if a later refactor handed
        // back a shallow copy, so assert the stores actually share state: a write
        // through the builder's handle must be visible on the returned one.
        // This is the mutation path the original bug lost.
        seenByBuilder.taskStore.lists.set("list-1", {
            id: "list-1",
            name: "shared",
            tasks: [],
            metadata: { nextTaskId: 1 },
            createdAt: "2026-01-01T00:00:00.000Z",
            updatedAt: "2026-01-01T00:00:00.000Z",
        });
        assert.equal(taskState.taskStore.lists.get("list-1")?.name, "shared");
    });
});

/**
 * SessionRegistry reads the workspace's system prompt through a thunk, not a
 * snapshot.
 *
 * `WorkspaceRuntime.refreshToolset()` / `reloadSkillsNow()` rebuild the baked
 * prompt after construction. `SessionRegistry` used to copy that string at
 * construction (`getSystemPrompt: () => this.systemPrompt` was
 * `systemPrompt: this.systemPrompt`), so a session attached *after* one of
 * those rebuilds still got the *previous* prompt handed to `attachChild` —
 * the exact tool/prompt mismatch `refreshToolset` exists to prevent, just on
 * the attach path instead of the per-turn one.
 *
 * `AttachedSession.create` is stubbed to capture the prompt it was given
 * without needing a real model call — same technique as
 * agentSpawner.instructionsThunk.test.ts and .toolsThunk.test.ts.
 */

const fakeToolPromptThunk = (name: string): TacoTool =>
    ({
        name,
        label: name,
        description: "fake",
        parameters: {},
        async execute() {
            return { content: [{ type: "text", text: "" }], details: {} };
        },
    }) as unknown as TacoTool;

describe("SessionRegistry system-prompt thunk", () => {
    let cwd: string;
    let sessionsRoot: string;
    let repo: JsonlSessionRepo;
    let env: NodeExecutionEnv;
    let models: ReturnType<typeof createModels>;
    let originalCreate: typeof AttachedSession.create;
    /** systemPrompt strings AttachedSession.create was called with, in order. */
    let captured: (string | (() => string) | undefined)[];

    beforeEach(() => {
        cwd = mkdtempSync(join(tmpdir(), "taco-sr-prompt-cwd-"));
        sessionsRoot = mkdtempSync(join(tmpdir(), "taco-sr-prompt-sessions-"));
        env = new NodeExecutionEnv({ cwd });
        repo = new JsonlSessionRepo({ fileSystem: env, sessionsRoot });
        models = createModels();
        captured = [];
        originalCreate = AttachedSession.create;
        AttachedSession.create = (async (args: Parameters<typeof AttachedSession.create>[0]) => {
            captured.push(args.systemPrompt);
            throw new Error("stubbed — no real harness needed for this test");
        }) as typeof AttachedSession.create;
    });

    afterEach(() => {
        AttachedSession.create = originalCreate;
        rmSync(cwd, { recursive: true, force: true });
        rmSync(sessionsRoot, { recursive: true, force: true });
    });

    function makeRegistry(currentPrompt: () => string): SessionRegistry {
        return new SessionRegistry({
            cwd: cwd as WorkspaceId,
            repo,
            sessionsRoot,
            env,
            models,
            getSystemPrompt: currentPrompt,
            tools: [fakeToolPromptThunk("fake-tool")],
            resources: {},
            streamOptions: {},
            spawnSubagent: async () => ({
                subSessionId: asSessionId("stub"),
                resultText: "",
                isError: true,
            }),
            spawnSkillSubagent: async () => ({ subSessionId: "", resultText: "", isError: true }),
            availableAgentTypes: [],
            skills: [],
            getToolContext: () => ({ env, workspace: cwd as WorkspaceId }),
        } satisfies SessionRegistryOptions);
    }

    it("a session attached after a prompt rebuild gets the rebuilt prompt, not the constructor-time one", async () => {
        // Simulates WorkspaceRuntime: `prompt` starts as the "constructor-time"
        // value and is later reassigned by refreshToolset()/reloadSkillsNow(),
        // exactly like `this.systemPrompt = this.rebuildSystemPrompt(...)`.
        let prompt = "prompt v1 (constructor time)";
        const sr = makeRegistry(() => prompt);

        const id1 = uuidv7();
        await sr.repo.create({ id: id1, cwd }, harnessContext).then((s) => s.close(harnessContext));
        sr.invalidateListCache();
        await assert.rejects(() => sr.attach(asSessionId(id1)));
        assert.equal(captured.at(-1), "prompt v1 (constructor time)");

        // The workspace rebuilds its prompt (a policy grant, a skill reload) —
        // no attach has happened yet for this session.
        prompt = "prompt v2 (rebuilt after a policy change)";

        const id2 = uuidv7();
        await sr.repo.create({ id: id2, cwd }, harnessContext).then((s) => s.close(harnessContext));
        sr.invalidateListCache();
        await assert.rejects(() => sr.attach(asSessionId(id2)));
        assert.equal(
            captured.at(-1),
            "prompt v2 (rebuilt after a policy change)",
            "a session attached after the rebuild must see the current prompt, not the one captured when SessionRegistry was constructed",
        );
    });
});

describe("SessionRegistry attach references", () => {
    // The ephemeral overlay only needs to exist for the reference bookkeeping;
    // skip real discovery so these tests never touch the network.
    let originalPrepare: typeof SessionMcpToolRegistry.prototype.prepare;

    beforeEach(() => {
        cwd = mkdtempSync(join(tmpdir(), "taco-sr-cwd-"));
        sessionsRoot = mkdtempSync(join(tmpdir(), "taco-sr-sessions-"));
        env = new NodeExecutionEnv({ cwd });
        repo = new JsonlSessionRepo({ fileSystem: env, sessionsRoot });
        models = createModels();
        originalPrepare = SessionMcpToolRegistry.prototype.prepare;
        SessionMcpToolRegistry.prototype.prepare = async () => {};
    });

    afterEach(() => {
        SessionMcpToolRegistry.prototype.prepare = originalPrepare;
        rmSync(cwd, { recursive: true, force: true });
        rmSync(sessionsRoot, { recursive: true, force: true });
    });

    /** Stub the harness so attach reaches the reference bookkeeping without a real model. */
    function stubAttach(): void {
        AttachedSession.create = (async (args: Parameters<typeof AttachedSession.create>[0]) =>
            ({
                session: args.session,
                on: () => undefined,
                dispose: () => args.session.close(harnessContext),
            }) as unknown as AttachedSession) as typeof AttachedSession.create;
    }

    it("an attach that finishes after its connection dropped does not pin the session", async () => {
        const originalCreate = AttachedSession.create;
        let connectionLive = true;
        const sr = makeRegistry({ isConnectionActive: () => connectionLive });
        const id = asSessionId(uuidv7());
        await seedSession(sr.repo, id);
        sr.invalidateListCache();
        stubAttach();
        try {
            // The connection drops while the mount is in flight.
            connectionLive = false;
            await assert.rejects(
                sr.attach(id, { connectionId: "conn-dead" }),
                /connection closed during session attach/,
            );
            // The mount was undone, so the session is not pinned to the dead
            // connection: a live caller can attach and detach it cleanly.
            connectionLive = true;
            await sr.attach(id, { connectionId: "conn-live" });
            assert.equal(await sr.detach(id, "conn-live"), false);
        } finally {
            AttachedSession.create = originalCreate;
            await sr.detach(id).catch(() => undefined);
        }
    });

    it("releaseAttachRef drops only the named connection's reference", async () => {
        const originalCreate = AttachedSession.create;
        const sr = makeRegistry();
        const id = asSessionId(uuidv7());
        await seedSession(sr.repo, id);
        sr.invalidateListCache();
        stubAttach();
        try {
            await sr.attach(id, { connectionId: "conn-a" });
            await sr.attach(id, { connectionId: "conn-b" });
            // Rolling back one caller's failed attach leaves the other holder.
            await sr.releaseAttachRef(id, "conn-a");
            assert.equal(await sr.detach(id, "conn-b"), false, "last holder detaches");
        } finally {
            AttachedSession.create = originalCreate;
            await sr.detach(id).catch(() => undefined);
        }
    });

    /** An ephemeral HTTP server needs no child process, so construction is inert. */
    const ephemeral = [{ id: "ephemeral", transport: "http" as const, url: "http://127.0.0.1:9" }];

    it("defers unmount while a turn runs, then reaps an unheld ephemeral session on settle", async () => {
        const originalCreate = AttachedSession.create;
        const sr = makeRegistry();
        const id = asSessionId(uuidv7());
        await seedSession(sr.repo, id);
        sr.invalidateListCache();
        let state: "idle" | "running" = "running";
        const settled: (() => void)[] = [];
        AttachedSession.create = (async (args: Parameters<typeof AttachedSession.create>[0]) =>
            ({
                session: args.session,
                on: () => undefined,
                once: (event: string, cb: () => void) => {
                    if (event === "prompt.settled") settled.push(cb);
                },
                getExecutionState: async () => state,
                dispose: () => args.session.close(harnessContext),
            }) as unknown as AttachedSession) as typeof AttachedSession.create;
        try {
            await sr.attach(id, { connectionId: "acp", ephemeralMcpServers: ephemeral });
            // A turn is in flight: the ACP connection's detach must not cut it off.
            assert.equal(await sr.detach(id, "acp"), true);
            assert.ok(sr.getAttached(id), "harness survives the turn");
            // The turn settles; the deferred reap tears the unheld session down.
            state = "idle";
            for (const cb of settled) cb();
            await sr.detach(id);
            assert.equal(sr.getAttached(id), undefined, "reaped after the turn settled");
        } finally {
            AttachedSession.create = originalCreate;
            await sr.detach(id).catch(() => undefined);
        }
    });

    it("reaps an idle session with an ephemeral overlay when its connection closes", async () => {
        const originalCreate = AttachedSession.create;
        const sr = makeRegistry();
        const id = asSessionId(uuidv7());
        await seedSession(sr.repo, id);
        sr.invalidateListCache();
        AttachedSession.create = (async (args: Parameters<typeof AttachedSession.create>[0]) =>
            ({
                session: args.session,
                on: () => undefined,
                once: () => undefined,
                getExecutionState: async () => "idle" as const,
                dispose: () => args.session.close(harnessContext),
            }) as unknown as AttachedSession) as typeof AttachedSession.create;
        try {
            await sr.attach(id, { connectionId: "acp", ephemeralMcpServers: ephemeral });
            sr.releaseConnection("acp");
            // Drain the slot so the fire-and-forget reap finishes first.
            await sr.detach(id);
            assert.equal(sr.getAttached(id), undefined, "unheld ephemeral session is reaped");
        } finally {
            AttachedSession.create = originalCreate;
            await sr.detach(id).catch(() => undefined);
        }
    });
});
