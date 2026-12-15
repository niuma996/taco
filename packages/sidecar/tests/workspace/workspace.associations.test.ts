import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { makeImPeerAssociationId } from "@taco-ai/protocol";
import { evaluateCommand } from "../../src/permissions/commandPolicy.ts";
import {
    AssociationValidationError,
    WorkspaceAssociationStore,
} from "../../src/workspace/associationStore.ts";
import { useTempTacoHome } from "../_helpers/tempTacoHome.ts";

describe("associationCommandScope", () => {
    const manual = { mode: "ask" as const, allow: [], deny: [] };

    /** The context the workspace builds: its own root plus the associations. */
    function context(root: string, associated: readonly string[] = []) {
        return { cwd: root, allowedRoots: [root, ...associated] };
    }

    describe("workspace associations widen the command scope", () => {
        it("authorizes a cd into an associated directory", () => {
            const root = mkdtempSync(join(tmpdir(), "taco-assoc-root-"));
            const associated = mkdtempSync(join(tmpdir(), "taco-assoc-dir-"));
            try {
                // The cd resolves inside an authorized root → the directory
                // change is allowed, not asked.
                const result = evaluateCommand(
                    `cd "${associated}" && git diff`,
                    manual,
                    context(root, [associated]),
                );
                assert.equal(result.behavior, "allow");
            } finally {
                rmSync(root, { recursive: true, force: true });
                rmSync(associated, { recursive: true, force: true });
            }
        });

        it("still asks for a cd outside the workspace and its associations", () => {
            const root = mkdtempSync(join(tmpdir(), "taco-assoc-root-"));
            const associated = mkdtempSync(join(tmpdir(), "taco-assoc-dir-"));
            const outside = mkdtempSync(join(tmpdir(), "taco-assoc-out-"));
            try {
                const result = evaluateCommand(
                    `cd "${outside}" && git diff`,
                    manual,
                    context(root, [associated]),
                );
                assert.equal(result.behavior, "ask");
            } finally {
                rmSync(root, { recursive: true, force: true });
                rmSync(associated, { recursive: true, force: true });
                rmSync(outside, { recursive: true, force: true });
            }
        });

        it("still applies the command rules after an authorized cd", () => {
            const root = mkdtempSync(join(tmpdir(), "taco-assoc-root-"));
            const associated = mkdtempSync(join(tmpdir(), "taco-assoc-dir-"));
            try {
                // The cd is authorized, but `rm -rf` is not on the allow list —
                // the association must not turn it into an auto-allow.
                const result = evaluateCommand(
                    `cd "${associated}" && rm -rf build`,
                    manual,
                    context(root, [associated]),
                );
                assert.equal(result.behavior, "ask");
            } finally {
                rmSync(root, { recursive: true, force: true });
                rmSync(associated, { recursive: true, force: true });
            }
        });

        it("does not let an association widen a command the rules allow elsewhere", () => {
            const root = mkdtempSync(join(tmpdir(), "taco-assoc-root-"));
            const associated = mkdtempSync(join(tmpdir(), "taco-assoc-dir-"));
            try {
                // A deny rule applies regardless of where the command runs.
                const result = evaluateCommand(
                    `cd "${associated}" && rm -rf build`,
                    { ...manual, allow: ["*"], deny: ["rm -rf build"] },
                    context(root, [associated]),
                );
                assert.equal(result.behavior, "ask");
            } finally {
                rmSync(root, { recursive: true, force: true });
                rmSync(associated, { recursive: true, force: true });
            }
        });

        it("keeps the workspace root authorized when there are no associations", () => {
            const root = mkdtempSync(join(tmpdir(), "taco-assoc-root-"));
            const sub = join(root, "sub");
            mkdirSync(sub, { recursive: true });
            try {
                const result = evaluateCommand(`cd "${sub}" && git diff`, manual, context(root));
                assert.equal(result.behavior, "allow");
            } finally {
                rmSync(root, { recursive: true, force: true });
            }
        });

        it("refuses a cd that escapes an associated directory", () => {
            const root = mkdtempSync(join(tmpdir(), "taco-assoc-root-"));
            const associated = mkdtempSync(join(tmpdir(), "taco-assoc-dir-"));
            const outside = mkdtempSync(join(tmpdir(), "taco-assoc-out-"));
            try {
                // The associated root is authorized, but a cd out of it is not.
                const result = evaluateCommand(
                    `cd "${associated}" && cd "${outside}" && git diff`,
                    manual,
                    context(root, [associated]),
                );
                assert.equal(result.behavior, "ask");
            } finally {
                rmSync(root, { recursive: true, force: true });
                rmSync(associated, { recursive: true, force: true });
                rmSync(outside, { recursive: true, force: true });
            }
        });
    });
});

describe("associationStore", () => {
    // The store's Taco-home exclusion is checked against the REAL $TACO_HOME,
    // so the test must point it at a temp dir rather than the developer's.
    const home = useTempTacoHome("assoc");

    describe("WorkspaceAssociationStore", () => {
        let workspaceDir: string;
        let otherDir: string;
        let store: WorkspaceAssociationStore;
        /** Homes of the pre-3.0 fixtures, removed after each test. */
        const legacyHomes: string[] = [];

        /**
         * A store over its own home, holding a document the test can inspect.
         *
         * The legacy fixtures need a home of their own: a pre-3.0 file makes
         * every write against it fail, and the shared home must stay writable
         * for the rest of the suite.
         */
        function legacyFile(contents: string): {
            store: WorkspaceAssociationStore;
            file: string;
        } {
            const dir = mkdtempSync(join(tmpdir(), "taco-assoc-legacy-"));
            legacyHomes.push(dir);
            const file = join(dir, "workspace-associations.json");
            writeFileSync(file, contents);
            return { store: new WorkspaceAssociationStore({ home: dir }), file };
        }

        beforeEach(() => {
            workspaceDir = mkdtempSync(join(tmpdir(), "taco-assoc-ws-"));
            otherDir = mkdtempSync(join(tmpdir(), "taco-assoc-other-"));
            store = new WorkspaceAssociationStore({ home });
        });

        afterEach(() => {
            rmSync(workspaceDir, { recursive: true, force: true });
            rmSync(otherDir, { recursive: true, force: true });
            for (const dir of legacyHomes.splice(0)) rmSync(dir, { recursive: true, force: true });
        });

        it("stores and reads a workspace-scoped set", async () => {
            await store.set(
                { scope: "workspace", id: workspaceDir },
                { entries: [{ path: otherDir }] },
            );
            assert.deepEqual(store.get({ scope: "workspace", id: workspaceDir }).roots, [otherDir]);
        });

        it("normalizes the key so the same directory is one entry", async () => {
            await store.set(
                { scope: "workspace", id: workspaceDir },
                { entries: [{ path: otherDir }] },
            );
            // A trailing separator is the same directory.
            const withSlash = workspaceDir.endsWith("/") ? workspaceDir : `${workspaceDir}/`;
            assert.deepEqual(store.get({ scope: "workspace", id: withSlash }).roots, [otherDir]);
        });

        it("removes the entry when the set becomes empty", async () => {
            await store.set(
                { scope: "workspace", id: workspaceDir },
                { entries: [{ path: otherDir }] },
            );
            await store.set({ scope: "workspace", id: workspaceDir }, { entries: [] });
            assert.deepEqual(store.get({ scope: "workspace", id: workspaceDir }).roots, []);
        });

        it("refuses a pre-3.0 association file and leaves it untouched", async () => {
            const legacy = JSON.stringify({
                version: 3,
                workspaces: { [workspaceDir]: [otherDir] },
                channels: { legacy: [otherDir] },
                grants: {
                    workspaces: { [workspaceDir]: { [otherDir]: { skills: true } } },
                },
            });
            const { store: legacyStore, file } = legacyFile(legacy);

            assert.deepEqual(legacyStore.get({ scope: "workspace", id: workspaceDir }).roots, []);
            assert.deepEqual(legacyStore.resolve(workspaceDir as never).roots, []);
            assert.deepEqual(legacyStore.listLocalWorkspaceKeys(), []);
            assert.equal(readFileSync(file, "utf8"), legacy);

            await assert.rejects(
                () =>
                    legacyStore.set(
                        { scope: "workspace", id: workspaceDir },
                        { entries: [{ path: otherDir }] },
                    ),
                AssociationValidationError,
            );
            assert.equal(readFileSync(file, "utf8"), legacy);
        });

        it("refuses a version-less association file", () => {
            const { store: legacyStore } = legacyFile(
                JSON.stringify({ workspaces: { [workspaceDir]: [otherDir] } }),
            );
            assert.deepEqual(legacyStore.get({ scope: "workspace", id: workspaceDir }).roots, []);
        });

        it("stores each root's grants on its entry", async () => {
            await store.set(
                { scope: "workspace", id: workspaceDir },
                { entries: [{ path: otherDir, grants: { agents: true, skills: true } }] },
            );

            const stored = store.get({ scope: "workspace", id: workspaceDir });
            assert.deepEqual(stored.entries, [
                { path: otherDir, grants: { agents: true, skills: true } },
            ]);
            const persisted = JSON.parse(
                readFileSync(join(home, "workspace-associations.json"), "utf8"),
            ) as {
                version?: number;
                workspaces?: Record<string, { path: string; grants?: unknown }[]>;
                grants?: unknown;
            };
            assert.equal(persisted.version, 4);
            assert.deepEqual(persisted.workspaces?.[workspaceDir], [
                { path: otherDir, grants: { agents: true, skills: true } },
            ]);
            // The grants live on the entry — there is no parallel bucket.
            assert.equal(persisted.grants, undefined);
        });

        it("reads a version-4 association file", async () => {
            writeFileSync(
                join(home, "workspace-associations.json"),
                JSON.stringify({
                    version: 4,
                    workspaces: {
                        [workspaceDir]: [{ path: otherDir, grants: { skills: true } }],
                    },
                }),
            );

            const resolved = store.resolve(workspaceDir as never);
            assert.deepEqual(resolved.roots, [otherDir]);
            assert.deepEqual(resolved.entries, [{ path: otherDir, grants: { skills: true } }]);
            assert.deepEqual(resolved.source, { scope: "workspace", id: workspaceDir });
        });

        it("does not read a string array as a set of roots", async () => {
            writeFileSync(
                join(home, "workspace-associations.json"),
                JSON.stringify({ version: 4, workspaces: { [workspaceDir]: [otherDir] } }),
            );

            assert.deepEqual(store.get({ scope: "workspace", id: workspaceDir }).roots, []);
        });

        it("creates the document when the file is missing", async () => {
            const file = join(home, "workspace-associations.json");
            rmSync(file, { force: true });
            await store.set(
                { scope: "workspace", id: workspaceDir },
                { entries: [{ path: otherDir }] },
            );

            const persisted = JSON.parse(readFileSync(file, "utf8")) as { version?: number };
            assert.equal(persisted.version, 4);
        });

        it("serializes writes behind the earlier slot", async () => {
            const key = { scope: "workspace" as const, id: workspaceDir };
            let release!: () => void;
            const pending = new Promise<void>((resolve) => {
                release = resolve;
            });
            void (
                store as unknown as { writes: { run(fn: () => Promise<void>): Promise<void> } }
            ).writes.run(() => pending);
            let queuedSettled = false;
            const queuedWrite = store.set(key, { entries: [{ path: otherDir }] }).then((res) => {
                queuedSettled = true;
                return res;
            });

            const writer = new WorkspaceAssociationStore({ home });
            await writer.set(key, {
                entries: [{ path: otherDir, grants: { agents: true, skills: true } }],
            });
            assert.equal(queuedSettled, false, "queued write must wait behind earlier slot");
            release();
            await queuedWrite;

            // Last writer wins: the queued write replaces the whole set.
            assert.deepEqual(store.get(key).entries, [{ path: otherDir }]);
        });

        it("carries the grants down the scope fallback", async () => {
            const channel = "grant-test-channel";
            const conversation = `im://${channel}/peer/chat`;
            await store.set(
                { scope: "channel", id: channel },
                { entries: [{ path: otherDir, grants: { agents: true } }] },
            );

            const resolved = store.resolve(conversation as never);
            assert.deepEqual(resolved.roots, [otherDir]);
            assert.deepEqual(resolved.entries, [{ path: otherDir, grants: { agents: true } }]);
            assert.deepEqual(resolved.source, { scope: "channel", id: channel });
        });

        it("does not inherit a lower scope's grants when a conversation has its own set", async () => {
            const channel = "grant-own-test-channel";
            const conversation = `im://${channel}/peer/chat`;
            const own = mkdtempSync(join(tmpdir(), "taco-assoc-own-"));
            try {
                await store.set(
                    { scope: "channel", id: channel },
                    { entries: [{ path: otherDir, grants: { agents: true } }] },
                );
                await store.set(
                    { scope: "workspace", id: conversation },
                    { entries: [{ path: own }] },
                );

                const resolved = store.resolve(conversation as never);
                assert.deepEqual(resolved.roots, [own]);
                assert.deepEqual(resolved.entries, [{ path: own }]);
            } finally {
                rmSync(own, { recursive: true, force: true });
            }
        });

        it("falls back from a conversation to its channel", async () => {
            const channel = "test-channel";
            const conversation = `im://${channel}/peer/chat`;
            await store.set({ scope: "channel", id: channel }, { entries: [{ path: otherDir }] });
            const resolved = store.resolve(conversation as never);
            assert.deepEqual(resolved.roots, [otherDir]);
            assert.deepEqual(resolved.source, { scope: "channel", id: channel });
        });

        it("falls back from a conversation to its peer directory", async () => {
            const channel = "peer-test-channel";
            const peer = "peer";
            const conversation = `im://${channel}/${peer}/chat`;
            await store.set({ scope: "channel", id: channel }, { entries: [{ path: otherDir }] });
            await store.set(
                { scope: "peer", id: makeImPeerAssociationId(channel, peer) },
                { entries: [{ path: workspaceDir }] },
            );

            const resolved = store.resolve(conversation as never);
            assert.deepEqual(resolved.roots, [workspaceDir]);
            assert.deepEqual(resolved.source, {
                scope: "peer",
                id: makeImPeerAssociationId(channel, peer),
            });
        });

        it("prefers a conversation's own set over its peer directory", async () => {
            const channel = "peer-own-test-channel";
            const peer = "peer";
            const conversation = `im://${channel}/${peer}/chat`;
            const own = mkdtempSync(join(tmpdir(), "taco-assoc-own-"));
            try {
                await store.set(
                    { scope: "peer", id: makeImPeerAssociationId(channel, peer) },
                    { entries: [{ path: workspaceDir }] },
                );
                await store.set(
                    { scope: "workspace", id: conversation },
                    { entries: [{ path: own }] },
                );
                const resolved = store.resolve(conversation as never);
                assert.deepEqual(resolved.roots, [own]);
                assert.deepEqual(resolved.source, { scope: "workspace", id: conversation });
            } finally {
                rmSync(own, { recursive: true, force: true });
            }
        });

        it("prefers a conversation's own set over the channel's", async () => {
            const channel = "test-channel";
            const conversation = `im://${channel}/peer/chat`;
            const own = mkdtempSync(join(tmpdir(), "taco-assoc-own-"));
            try {
                await store.set(
                    { scope: "channel", id: channel },
                    { entries: [{ path: otherDir }] },
                );
                await store.set(
                    { scope: "workspace", id: conversation },
                    { entries: [{ path: own }] },
                );
                const resolved = store.resolve(conversation as never);
                assert.deepEqual(resolved.roots, [own]);
                assert.deepEqual(resolved.source, { scope: "workspace", id: conversation });
            } finally {
                rmSync(own, { recursive: true, force: true });
            }
        });

        it("falls back to the channel when a conversation's own set is emptied", async () => {
            const channel = "test-channel";
            const conversation = `im://${channel}/peer/chat`;
            const own = mkdtempSync(join(tmpdir(), "taco-assoc-own-"));
            try {
                await store.set(
                    { scope: "channel", id: channel },
                    { entries: [{ path: otherDir }] },
                );
                await store.set(
                    { scope: "workspace", id: conversation },
                    { entries: [{ path: own }] },
                );
                // Emptying the conversation's own set removes the entry, so the
                // conversation inherits the channel's again.
                await store.set({ scope: "workspace", id: conversation }, { entries: [] });
                const resolved = store.resolve(conversation as never);
                assert.deepEqual(resolved.roots, [otherDir]);
                assert.deepEqual(resolved.source, { scope: "channel", id: channel });
            } finally {
                rmSync(own, { recursive: true, force: true });
            }
        });

        it("gives a filesystem workspace no channel fallback", async () => {
            await store.set(
                { scope: "channel", id: "test-channel" },
                { entries: [{ path: otherDir }] },
            );
            const resolved = store.resolve(workspaceDir as never);
            assert.deepEqual(resolved.roots, []);
            assert.equal(resolved.source, undefined);
        });

        it("rejects a root that is not absolute", async () => {
            await assert.rejects(
                () =>
                    store.set(
                        { scope: "workspace", id: workspaceDir },
                        { entries: [{ path: "relative/path" }] },
                    ),
                AssociationValidationError,
            );
        });

        it("rejects a root that does not exist", async () => {
            await assert.rejects(
                () =>
                    store.set(
                        { scope: "workspace", id: workspaceDir },
                        { entries: [{ path: join(home, "nope") }] },
                    ),
                AssociationValidationError,
            );
        });

        it("rejects a root that is not a directory", async () => {
            const file = join(home, "a-file");
            writeFileSync(file, "x");
            await assert.rejects(
                () =>
                    store.set(
                        { scope: "workspace", id: workspaceDir },
                        { entries: [{ path: file }] },
                    ),
                AssociationValidationError,
            );
        });

        it("rejects an IM workspace as a root", async () => {
            await assert.rejects(
                () =>
                    store.set(
                        { scope: "workspace", id: workspaceDir },
                        { entries: [{ path: "im://chan/peer/chat" }] },
                    ),
                AssociationValidationError,
            );
        });

        it("rejects a root that contains the workspace directory", async () => {
            // Granting an ancestor would widen the workspace's reach beyond the
            // directory the user picked.
            const parent = mkdtempSync(join(tmpdir(), "taco-assoc-parent-"));
            const child = join(parent, "project");
            mkdirSync(child, { recursive: true });
            try {
                await assert.rejects(
                    () =>
                        store.set(
                            { scope: "workspace", id: child },
                            { entries: [{ path: parent }] },
                        ),
                    AssociationValidationError,
                );
            } finally {
                rmSync(parent, { recursive: true, force: true });
            }
        });

        it("rejects a root inside the Taco home", async () => {
            // taco.json holds API keys and the shell permission rules.
            await assert.rejects(
                () =>
                    store.set(
                        { scope: "workspace", id: workspaceDir },
                        { entries: [{ path: home }] },
                    ),
                AssociationValidationError,
            );
        });

        it("rejects a root that contains the Taco home", async () => {
            // The other direction: a root above $TACO_HOME would let the grant
            // reach taco.json by a relative path.
            const parent = mkdtempSync(join(tmpdir(), "taco-assoc-above-"));
            const fakeHome = join(parent, "home");
            mkdirSync(fakeHome, { recursive: true });
            const prev = process.env.TACO_HOME;
            process.env.TACO_HOME = fakeHome;
            try {
                await assert.rejects(
                    () =>
                        store.set(
                            { scope: "workspace", id: workspaceDir },
                            { entries: [{ path: parent }] },
                        ),
                    AssociationValidationError,
                );
            } finally {
                process.env.TACO_HOME = prev;
                rmSync(parent, { recursive: true, force: true });
            }
        });

        it("deduplicates a root listed twice", async () => {
            const stored = await store.set(
                { scope: "workspace", id: workspaceDir },
                { entries: [{ path: otherDir }, { path: otherDir }] },
            );
            assert.deepEqual(stored.roots, [otherDir]);
        });

        it("serializes read-modify-write across store instances", async () => {
            const first = new WorkspaceAssociationStore({ home });
            const second = new WorkspaceAssociationStore({ home });

            await Promise.all([
                first.set(
                    { scope: "workspace", id: workspaceDir },
                    { entries: [{ path: otherDir }] },
                ),
                second.set(
                    { scope: "channel", id: "shared-channel" },
                    { entries: [{ path: workspaceDir }] },
                ),
            ]);

            assert.deepEqual(first.get({ scope: "workspace", id: workspaceDir }).roots, [otherDir]);
            assert.deepEqual(second.get({ scope: "channel", id: "shared-channel" }).roots, [
                workspaceDir,
            ]);
        });

        it("survives a corrupt document without throwing", () => {
            writeFileSync(join(home, "workspace-associations.json"), "{ not json");
            const fresh = new WorkspaceAssociationStore({ home });
            assert.deepEqual(fresh.get({ scope: "workspace", id: workspaceDir }).roots, []);
        });
    });
});
