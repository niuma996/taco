/**
 * workspaceStorage — pure helpers around the workspace list.
 *
 * Only the Tauri-free parts are covered here: `applyExistenceFlags` is the
 * decision core of `pruneMissingCwds`, split out so the filtering rules can be
 * tested without stubbing the IPC layer.
 *
 * Run: cd clients/taco-desktop && pnpm exec tsx --test tests/lib/workspaceStorage.test.ts
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
    applyExistenceFlags,
    isValidWorkspaceCwd,
    lastSegment,
    orderWorkspacesForActive,
    reseedDefaultIfEmpty,
} from "../../src/lib/workspaceStorage.ts";

const DEFAULT = "/Users/me/.taco/workspace";

describe("applyExistenceFlags", () => {
    it("drops entries whose flag is false", () => {
        const cwds = ["/repo/a", "/tmp/gone", "/repo/b"];
        const kept = applyExistenceFlags(cwds, [true, false, true], DEFAULT);
        assert.deepEqual(kept, ["/repo/a", "/repo/b"]);
    });

    it("keeps the default cwd even when reported missing", () => {
        // initDefaultCwd creates it, and it is the fallback once the list is
        // empty — dropping it would leave the fallback outside the list.
        const kept = applyExistenceFlags([DEFAULT, "/tmp/gone"], [false, false], DEFAULT);
        assert.deepEqual(kept, [DEFAULT]);
    });

    it("keeps everything when flags are missing or short", () => {
        // A short array must not silently truncate the list: only an explicit
        // `false` removes an entry.
        assert.deepEqual(applyExistenceFlags(["/repo/a", "/repo/b"], [true], DEFAULT), [
            "/repo/a",
            "/repo/b",
        ]);
        assert.deepEqual(applyExistenceFlags(["/repo/a"], undefined, DEFAULT), ["/repo/a"]);
    });

    it("can empty the list when nothing exists and none is the default", () => {
        // resolveActiveCwd then falls back to the default cwd.
        assert.deepEqual(applyExistenceFlags(["/tmp/x", "/tmp/y"], [false, false], DEFAULT), []);
    });

    it("preserves order of surviving entries", () => {
        const cwds = ["/a", "/b", "/c", "/d"];
        const kept = applyExistenceFlags(cwds, [false, true, false, true], DEFAULT);
        assert.deepEqual(kept, ["/b", "/d"]);
    });
});

describe("isValidWorkspaceCwd", () => {
    it("rejects empty, glob, and shell-metacharacter paths", () => {
        assert.equal(isValidWorkspaceCwd(""), false);
        assert.equal(isValidWorkspaceCwd("/repo/src-tauri/*"), false);
        assert.equal(isValidWorkspaceCwd("/repo/a?b"), false);
        assert.equal(isValidWorkspaceCwd("/repo/[abc]"), false);
        assert.equal(isValidWorkspaceCwd("/repo/$HOME"), false);
        assert.equal(isValidWorkspaceCwd("/repo/`pwd`"), false);
    });

    it("accepts ordinary absolute and relative paths", () => {
        assert.equal(isValidWorkspaceCwd("/Users/me/.taco/workspace"), true);
        assert.equal(isValidWorkspaceCwd("./relative/dir"), true);
    });

    it("rejects an IM conversation — it is a workspace identity, not a directory", () => {
        // The opened list can never hold an `im://` URL, so persisting one as
        // the active cwd only leaves a value the next launch has to reject.
        assert.equal(isValidWorkspaceCwd("im://wechat/peer-1/chat-1"), false);
    });
});

describe("lastSegment", () => {
    it("returns the trailing directory name", () => {
        assert.equal(lastSegment("/Users/me/.taco/workspace"), "workspace");
        assert.equal(lastSegment("plain"), "plain");
        assert.equal(lastSegment(""), "");
    });
});

describe("orderWorkspacesForActive", () => {
    it("moves only the persisted active workspace to the recent-use front", () => {
        assert.deepEqual(orderWorkspacesForActive(["/repo/a", "/repo/b", "/repo/c"], "/repo/b"), [
            "/repo/b",
            "/repo/a",
            "/repo/c",
        ]);
        assert.deepEqual(orderWorkspacesForActive(["/repo/a"], "/repo/missing"), ["/repo/a"]);
    });
});

describe("reseedDefaultIfEmpty", () => {
    it("seeds the default cwd when pruning emptied the list", () => {
        // Reproduces the production regression: dev-mode cwds persisted a
        // relative path that resolves to nothing in the NSIS install directory,
        // so the list comes out empty after pruning and the dropdown renders
        // blank until the user opens one. initDefaultCwd has run by this point,
        // so we can fall back to it.
        assert.deepEqual(reseedDefaultIfEmpty([], DEFAULT), [DEFAULT]);
    });

    it("passes through non-empty lists untouched", () => {
        // The default cwd is only a fallback — if any user workspace survives,
        // we keep their ordering. Auto-injecting the default alongside would
        // create a phantom workspace the user never opened.
        const kept = ["/repo/a", "/repo/b"];
        assert.deepEqual(reseedDefaultIfEmpty(kept, DEFAULT), kept);
    });

    it("returns the empty list when no default cwd is available yet", () => {
        // initDefaultCwd failed (e.g. Tauri IPC error). Seeding with "" would
        // create an invalid cwd the resolver would strip anyway; better to
        // surface the failure than mask it.
        assert.deepEqual(reseedDefaultIfEmpty([], ""), []);
    });
});
