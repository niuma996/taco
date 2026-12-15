import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, type TestContext } from "node:test";
import { findClaudeExecutable } from "../../src/runtime/subagent/claudeCode/claudeCodeSdk.ts";

/** A cmd-shim as npm writes one for a bin target with no shebang. */
function shim(target: string): string {
    return [
        "@ECHO off",
        "GOTO start",
        ":find_dp0",
        "SET dp0=%~dp0",
        "EXIT /b",
        ":start",
        "SETLOCAL",
        "CALL :find_dp0",
        `"%dp0%\\${target}" %*`,
        "",
    ].join("\r\n");
}

async function fixture(t: TestContext, dirs: string[]): Promise<string> {
    const root = await mkdtemp(join(tmpdir(), "taco-claude-exe-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    for (const dir of dirs) await mkdir(join(root, dir), { recursive: true });
    return root;
}

describe("findClaudeExecutable", () => {
    it("finds claude on a POSIX PATH", async (t) => {
        const root = await fixture(t, ["bin"]);
        await writeFile(join(root, "bin", "claude"), "#!/bin/sh\n");
        const lookup = findClaudeExecutable({ PATH: join(root, "bin") }, "linux");
        assert.deepEqual(lookup, { path: join(root, "bin", "claude") });
    });

    it("reports a readable problem when nothing is on PATH", () => {
        const lookup = findClaudeExecutable({ PATH: "" }, "linux");
        assert.match("problem" in lookup ? lookup.problem : "", /Claude Code CLI .* on PATH/);
    });

    it("prefers a claude.exe later on PATH over an earlier claude.cmd", async (t) => {
        const root = await fixture(t, ["npm", "native"]);
        await writeFile(join(root, "npm", "claude.cmd"), shim("missing.exe"));
        await writeFile(join(root, "native", "claude.exe"), "MZ");
        const lookup = findClaudeExecutable(
            { PATH: `${join(root, "npm")};${join(root, "native")}` },
            "win32",
        );
        assert.deepEqual(lookup, { path: join(root, "native", "claude.exe") });
    });

    it("handles quoted directories and Path casing on Windows", async (t) => {
        const root = await fixture(t, ["my tools"]);
        await writeFile(join(root, "my tools", "claude.exe"), "MZ");
        const lookup = findClaudeExecutable({ Path: `"${join(root, "my tools")}"` }, "win32");
        assert.deepEqual(lookup, { path: join(root, "my tools", "claude.exe") });
    });

    it("resolves a claude.cmd shim to the program it launches", async (t) => {
        const root = await fixture(t, ["npm", join("npm", "node_modules", "claude-code", "bin")]);
        const segments = ["node_modules", "claude-code", "bin", "claude.exe"];
        await writeFile(join(root, "npm", "claude.cmd"), shim(segments.join("\\")));
        await writeFile(join(root, "npm", ...segments), "MZ");
        const lookup = findClaudeExecutable({ PATH: join(root, "npm") }, "win32");
        assert.deepEqual(lookup, { path: join(root, "npm", ...segments) });
    });

    it("resolves a %~dp0 shim target", async (t) => {
        const root = await fixture(t, ["pnpm", join("pnpm", "global", "claude-code")]);
        const segments = ["global", "claude-code", "cli.cjs"];
        await writeFile(
            join(root, "pnpm", "claude.cmd"),
            `@ECHO off\r\nnode "%~dp0\\${segments.join("\\")}" %*\r\n`,
        );
        await writeFile(join(root, "pnpm", ...segments), "module.exports = {};");
        const lookup = findClaudeExecutable({ PATH: join(root, "pnpm") }, "win32");
        assert.deepEqual(lookup, { path: join(root, "pnpm", ...segments) });
    });

    it("takes the last %dp0% target when cmd-shim also probes for a node executable", async (t) => {
        const root = await fixture(t, ["npm", join("npm", "node_modules", "claude-code", "bin")]);
        const segments = ["node_modules", "claude-code", "bin", "cli.js"];
        await writeFile(
            join(root, "npm", "claude.cmd"),
            [
                "@ECHO off",
                'IF EXIST "%dp0%\\node.exe" (',
                '  SET "_prog=%dp0%\\node.exe"',
                ") ELSE (",
                '  SET "_prog=node"',
                ")",
                `endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%" "%dp0%\\${segments.join("\\")}" %*`,
                "",
            ].join("\r\n"),
        );
        await writeFile(join(root, "npm", ...segments), "console.log(1)");
        const lookup = findClaudeExecutable({ PATH: join(root, "npm") }, "win32");
        assert.deepEqual(lookup, { path: join(root, "npm", ...segments) });
    });

    it("reports a readable problem when only an unresolvable shim is on PATH", async (t) => {
        const root = await fixture(t, ["npm"]);
        const shimPath = join(root, "npm", "claude.cmd");
        await writeFile(shimPath, shim("node_modules\\gone\\claude.exe"));
        const lookup = findClaudeExecutable({ PATH: join(root, "npm") }, "win32");
        assert.match("problem" in lookup ? lookup.problem : "", /Windows shell shim/);
        assert.match("problem" in lookup ? lookup.problem : "", /claude\.exe/);
    });

    it("reports a readable problem when the shim points at something the SDK cannot launch", async (t) => {
        const root = await fixture(t, ["npm", join("npm", "node_modules", "claude-code", "bin")]);
        const segments = ["node_modules", "claude-code", "bin", "claude.ps1"];
        await writeFile(join(root, "npm", "claude.cmd"), shim(segments.join("\\")));
        await writeFile(join(root, "npm", ...segments), "Write-Host hi");
        const lookup = findClaudeExecutable({ PATH: join(root, "npm") }, "win32");
        assert.match("problem" in lookup ? lookup.problem : "", /Windows shell shim/);
    });
});
