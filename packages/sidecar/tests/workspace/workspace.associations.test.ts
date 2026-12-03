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

        beforeEach(() => {
            workspaceDir = mkdtempSync(join(tmpdir(), "taco-assoc-ws-"));
            otherDir = mkdtempSync(join(tmpdir(), "taco-assoc-other-"));
            store = new WorkspaceAssociationStore({ home });
        });

        afterEach(() => {
            rmSync(workspaceDir, { recursive: true, force: true });
            rmSync(otherDir, { recursive: true, force: true });
        });

        it("stores and reads a workspace-scoped set", async () => {
            await store.set({ scope: "workspace", id: workspaceDir }, [otherDir]);
            assert.deepEqual(store.get({ scope: "workspace", id: workspaceDir }).roots, [otherDir]);
        });

        it("normalizes the key so the same directory is one entry", async () => {
            await store.set({ scope: "workspace", id: workspaceDir }, [otherDir]);
            // A trailing separator is the same directory.
            const withSlash = workspaceDir.endsWith("/") ? workspaceDir : `${workspaceDir}/`;
            assert.deepEqual(store.get({ scope: "workspace", id: withSlash }).roots, [otherDir]);
        });

        it("removes the entry when the set becomes empty", async () => {
            await store.set({ scope: "workspace", id: workspaceDir }, [otherDir]);
            await store.set({ scope: "workspace", id: workspaceDir }, []);
            assert.deepEqual(store.get({ scope: "workspace", id: workspaceDir }).roots, []);
        });

        it("reads a version-1 association file and upgrades it additively", async () => {
            const file = join(home, "workspace-associations.json");
            writeFileSync(
                file,
                JSON.stringify({
                    version: 1,
                    workspaces: { [workspaceDir]: [otherDir] },
                    channels: { legacy: [otherDir] },
                }),
            );

            assert.deepEqual(store.get({ scope: "workspace", id: workspaceDir }).roots, [otherDir]);
            await store.set(
                {
                    scope: "peer",
                    id: makeImPeerAssociationId("legacy", "peer"),
                },
                [workspaceDir],
            );

            const upgraded = JSON.parse(readFileSync(file, "utf8")) as {
                version?: number;
                workspaces?: Record<string, string[]>;
                channels?: Record<string, string[]>;
                peers?: Record<string, string[]>;
            };
            assert.equal(upgraded.version, 3);
            assert.deepEqual(upgraded.workspaces?.[workspaceDir], [otherDir]);
            assert.deepEqual(upgraded.channels?.legacy, [otherDir]);
            assert.deepEqual(upgraded.peers?.[makeImPeerAssociationId("legacy", "peer")], [
                workspaceDir,
            ]);
        });

        it("gives a version-2 file's roots no grants", async () => {
            const file = join(home, "workspace-associations.json");
            writeFileSync(
                file,
                JSON.stringify({
                    version: 2,
                    workspaces: { [workspaceDir]: [otherDir] },
                }),
            );

            const stored = store.get({ scope: "workspace", id: workspaceDir });
            assert.deepEqual(stored.roots, [otherDir]);
            assert.deepEqual(stored.entries, [{ path: otherDir }]);
        });

        it("stores the grants of each root beside the roots", async () => {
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
                workspaces?: Record<string, string[]>;
                grants?: { workspaces?: Record<string, Record<string, unknown>> };
            };
            // The roots stay a plain string array: a sidecar that predates the
            // grants must still be able to read them.
            assert.deepEqual(persisted.workspaces?.[workspaceDir], [otherDir]);
            assert.deepEqual(persisted.grants?.workspaces?.[workspaceDir], {
                [otherDir]: { agents: true, skills: true },
            });
        });

        it("keeps the grants of the paths a legacy roots-only write keeps", async () => {
            await store.set(
                { scope: "workspace", id: workspaceDir },
                { entries: [{ path: otherDir, grants: { skills: true } }] },
            );

            // A client that does not know about grants replaces the path set.
            // It must not be able to strip the grants of the paths it keeps.
            await store.set({ scope: "workspace", id: workspaceDir }, { roots: [otherDir] });

            const stored = store.get({ scope: "workspace", id: workspaceDir });
            assert.deepEqual(stored.entries, [{ path: otherDir, grants: { skills: true } }]);
        });

        it("reads legacy grants after earlier writes in the serial queue", async () => {
            const key = { scope: "workspace" as const, id: workspaceDir };
            let release!: () => void;
            const pending = new Promise<void>((resolve) => {
                release = resolve;
            });
            void (
                store as unknown as { writes: { run(fn: () => Promise<void>): Promise<void> } }
            ).writes.run(() => pending);
            let legacySettled = false;
            const legacyWrite = store.set(key, { roots: [otherDir] }).then((res) => {
                legacySettled = true;
                return res;
            });

            const writer = new WorkspaceAssociationStore({ home });
            await writer.set(key, {
                entries: [{ path: otherDir, grants: { agents: true, skills: true } }],
            });
            assert.equal(legacySettled, false, "queued write must wait behind earlier slot");
            release();
            await legacyWrite;

            assert.deepEqual(store.get(key).entries, [
                { path: otherDir, grants: { agents: true, skills: true } },
            ]);
        });

        it("removes the grants of a path a legacy roots-only write drops", async () => {
            await store.set(
                { scope: "workspace", id: workspaceDir },
                { entries: [{ path: otherDir, grants: { skills: true } }] },
            );

            await store.set({ scope: "workspace", id: workspaceDir }, { roots: [] });

            const stored = store.get({ scope: "workspace", id: workspaceDir });
            assert.deepEqual(stored.roots, []);
            assert.deepEqual(stored.entries, []);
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
            await store.set({ scope: "channel", id: channel }, [otherDir]);
            const resolved = store.resolve(conversation as never);
            assert.deepEqual(resolved.roots, [otherDir]);
            assert.deepEqual(resolved.source, { scope: "channel", id: channel });
        });

        it("falls back from a conversation to its peer directory", async () => {
            const channel = "peer-test-channel";
            const peer = "peer";
            const conversation = `im://${channel}/${peer}/chat`;
            await store.set({ scope: "channel", id: channel }, [otherDir]);
            await store.set({ scope: "peer", id: makeImPeerAssociationId(channel, peer) }, [
                workspaceDir,
            ]);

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
                await store.set({ scope: "peer", id: makeImPeerAssociationId(channel, peer) }, [
                    workspaceDir,
                ]);
                await store.set({ scope: "workspace", id: conversation }, [own]);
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
                await store.set({ scope: "channel", id: channel }, [otherDir]);
                await store.set({ scope: "workspace", id: conversation }, [own]);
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
                await store.set({ scope: "channel", id: channel }, [otherDir]);
                await store.set({ scope: "workspace", id: conversation }, [own]);
                // Emptying the conversation's own set removes the entry, so the
                // conversation inherits the channel's again.
                await store.set({ scope: "workspace", id: conversation }, []);
                const resolved = store.resolve(conversation as never);
                assert.deepEqual(resolved.roots, [otherDir]);
                assert.deepEqual(resolved.source, { scope: "channel", id: channel });
            } finally {
                rmSync(own, { recursive: true, force: true });
            }
        });

        it("gives a filesystem workspace no channel fallback", async () => {
            await store.set({ scope: "channel", id: "test-channel" }, [otherDir]);
            const resolved = store.resolve(workspaceDir as never);
            assert.deepEqual(resolved.roots, []);
            assert.equal(resolved.source, undefined);
        });

        it("rejects a root that is not absolute", async () => {
            await assert.rejects(
                () => store.set({ scope: "workspace", id: workspaceDir }, ["relative/path"]),
                AssociationValidationError,
            );
        });

        it("rejects a root that does not exist", async () => {
            await assert.rejects(
                () => store.set({ scope: "workspace", id: workspaceDir }, [join(home, "nope")]),
                AssociationValidationError,
            );
        });

        it("rejects a root that is not a directory", async () => {
            const file = join(home, "a-file");
            writeFileSync(file, "x");
            await assert.rejects(
                () => store.set({ scope: "workspace", id: workspaceDir }, [file]),
                AssociationValidationError,
            );
        });

        it("rejects an IM workspace as a root", async () => {
            await assert.rejects(
                () => store.set({ scope: "workspace", id: workspaceDir }, ["im://chan/peer/chat"]),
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
                    () => store.set({ scope: "workspace", id: child }, [parent]),
                    AssociationValidationError,
                );
            } finally {
                rmSync(parent, { recursive: true, force: true });
            }
        });

        it("rejects a root inside the Taco home", async () => {
            // taco.json holds API keys and the shell permission rules.
            await assert.rejects(
                () => store.set({ scope: "workspace", id: workspaceDir }, [home]),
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
                    () => store.set({ scope: "workspace", id: workspaceDir }, [parent]),
                    AssociationValidationError,
                );
            } finally {
                process.env.TACO_HOME = prev;
                rmSync(parent, { recursive: true, force: true });
            }
        });

        it("deduplicates a root listed twice", async () => {
            const stored = await store.set({ scope: "workspace", id: workspaceDir }, [
                otherDir,
                otherDir,
            ]);
            assert.deepEqual(stored.roots, [otherDir]);
        });

        it("serializes read-modify-write across store instances", async () => {
            const first = new WorkspaceAssociationStore({ home });
            const second = new WorkspaceAssociationStore({ home });

            await Promise.all([
                first.set({ scope: "workspace", id: workspaceDir }, [otherDir]),
                second.set({ scope: "channel", id: "shared-channel" }, [workspaceDir]),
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
