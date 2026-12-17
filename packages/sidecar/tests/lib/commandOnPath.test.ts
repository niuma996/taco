import { equal } from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { commandOnPath } from "../../src/lib/commandOnPath.ts";

describe("commandOnPath", () => {
    const tempDirs: string[] = [];

    function makeTempDir(): string {
        const dir = mkdtempSync(join(tmpdir(), "taco-cmd-on-path-"));
        tempDirs.push(dir);
        return dir;
    }

    afterEach(() => {
        while (tempDirs.length > 0) {
            const dir = tempDirs.pop();
            if (dir) rmSync(dir, { recursive: true, force: true });
        }
    });

    it("rejects empty names and names containing path separators", () => {
        const dir = makeTempDir();
        const exe = join(dir, "tool");
        writeFileSync(exe, "#!/bin/sh\n");
        chmodSync(exe, 0o755);

        equal(commandOnPath("", { PATH: dir }, "linux"), false);
        equal(commandOnPath("sub/tool", { PATH: dir }, "linux"), false);
        equal(commandOnPath("sub\\tool", { PATH: dir }, "linux"), false);
    });

    it("skips directories that match the command name", () => {
        const dir = makeTempDir();
        mkdirSync(join(dir, "officecli"), { mode: 0o755 });

        equal(commandOnPath("officecli", { PATH: dir }, "linux"), false);
    });

    it("requires executable bit on POSIX", () => {
        const dir = makeTempDir();
        const plain = join(dir, "nonexec");
        writeFileSync(plain, "#!/bin/sh\n");
        chmodSync(plain, 0o644);
        equal(commandOnPath("nonexec", { PATH: dir }, "linux"), false);

        const execFile = join(dir, "exec");
        writeFileSync(execFile, "#!/bin/sh\n");
        chmodSync(execFile, 0o755);
        equal(commandOnPath("exec", { PATH: dir }, "linux"), true);
    });

    it("honors PATHEXT and quoted Path entries on win32", () => {
        const dir = makeTempDir();
        writeFileSync(join(dir, "foo.com"), "binary");

        equal(commandOnPath("foo", { Path: `"${dir}"`, PATHEXT: ".COM;.EXE" }, "win32"), true);
        equal(commandOnPath("foo", { PATH: dir, PATHEXT: ".EXE" }, "win32"), false);
    });
});
