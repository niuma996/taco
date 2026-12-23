import { ok, strictEqual } from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { bundleHasDaemonMode, probePkgDir } from "../lib/installHelpers.ts";
import {
    escapeXml,
    LAUNCHD_LABEL,
    renderLaunchdPlist,
    renderPosixWrapper,
} from "../lib/installLaunchd.ts";
import {
    escapeVbs,
    renderWindowsWrapper,
    SCHTASKS_NAME,
    schtasksCreateArgs,
    windowsWrapperPath,
} from "../lib/installSchtasks.ts";

describe("installHelpers", () => {
    async function withTmp<T>(fn: (dir: string) => Promise<T>): Promise<T> {
        const dir = await mkdtemp(join(tmpdir(), "taco-install-helpers-test-"));
        try {
            return await fn(dir);
        } finally {
            await rm(dir, { recursive: true, force: true });
        }
    }

    test("bundleHasDaemonMode greps the env-var gate from any position", async () => {
        await withTmp(async (dir) => {
            const bundle = join(dir, "index.mjs");
            const write = (body: string) => writeFile(bundle, body);

            // Direct gate.
            await write("// bundle\nif (process.env.TACO_DAEMON_MODE === '1') { /* daemon */ }\n");
            strictEqual(bundleHasDaemonMode(bundle), true);

            // Mimics the stale bundle that triggered the regression — no
            // TACO_DAEMON_MODE string anywhere, so the runtime gates never
            // see it and the process always boots into stdio mode.
            await write("// stdio-only sidecar\nrunStdio();\n");
            strictEqual(bundleHasDaemonMode(bundle), false);

            // install-time error handling: findPlatformPkg already filters out
            // missing files, but if we ever call this directly the helper must
            // not throw — "can't read" is indistinguishable from "no daemon
            // support" for our purposes, and the caller fails with the same
            // rebuild-either-way message.
            strictEqual(bundleHasDaemonMode(join(dir, "missing.mjs")), false);

            // The string can show up anywhere — env-var read, string literal,
            // even a comment. We grep rather than AST-parse because the
            // bundle is minified; substring presence is the strongest signal
            // we can cheaply extract.
            await write(
                "// preamble\nconst x = 1;\n// mode detection: TACO_DAEMON_MODE gates the daemon entry\n",
            );
            ok(bundleHasDaemonMode(bundle));
        });
    });

    /**
     * probePkgDir holds the validation shared by all three resolution strategies in
     * `findPlatformPkg`. It is what makes the dev-checkout fallback safe: the
     * `dist/runtime/<triple>/` tree is accepted only when it carries the same
     * artifacts a released platform package would, so a half-built dist cannot
     * produce a launchd wrapper pointing at a missing binary.
     */

    /** Build a directory shaped like a sidecar runtime. Omit pieces via `skip` to
     *  exercise each rejection path. */
    async function stageRuntime(
        dir: string,
        opts: {
            target?: string;
            daemonMode?: boolean;
            manifest?: string;
            skip?: ("manifest" | "nodeBin" | "bundle")[];
            bundleBody?: string;
        } = {},
    ): Promise<void> {
        const skip = opts.skip ?? [];
        if (!skip.includes("manifest")) {
            const body =
                opts.manifest ??
                JSON.stringify({
                    target: opts.target ?? "aarch64-apple-darwin",
                    ...(opts.daemonMode === undefined ? {} : { daemonMode: opts.daemonMode }),
                });
            await writeFile(join(dir, "manifest.json"), body);
        }
        if (!skip.includes("nodeBin")) {
            await mkdir(join(dir, "bin"), { recursive: true });
            const name = opts.target?.endsWith("-pc-windows-msvc")
                ? "taco-sidecar-node.exe"
                : "taco-sidecar-node";
            await writeFile(join(dir, "bin", name), "#!/bin/sh\n");
        }
        if (!skip.includes("bundle")) {
            await mkdir(join(dir, "lib"), { recursive: true });
            await writeFile(
                join(dir, "lib", "index.mjs"),
                opts.bundleBody ?? "if (process.env.TACO_DAEMON_MODE) {}\n",
            );
        }
    }

    test("probePkgDir accepts a complete runtime tree", async () => {
        await withTmp(async (dir) => {
            await stageRuntime(dir, { daemonMode: true });
            const found = probePkgDir(dir);
            ok(found);
            strictEqual(found.pkgDir, dir);
            strictEqual(found.nodeBin, join(dir, "bin", "taco-sidecar-node"));
            strictEqual(found.bundle, join(dir, "lib", "index.mjs"));
            // resources doubles as TACO_SIDECAR_RESOURCES (agents/ + skills/ root).
            strictEqual(found.resources, dir);
            strictEqual(found.daemonMode, true);
        });
    });

    test("probePkgDir picks the .exe node binary for a windows target", async () => {
        await withTmp(async (dir) => {
            await stageRuntime(dir, { target: "x86_64-pc-windows-msvc", daemonMode: true });
            const found = probePkgDir(dir);
            ok(found);
            strictEqual(found.nodeBin, join(dir, "bin", "taco-sidecar-node.exe"));
        });
    });

    test("probePkgDir falls back to a bundle grep when the manifest omits daemonMode", async () => {
        await withTmp(async (dir) => {
            // Pre-daemonMode manifests exist in the wild; the flag's absence must
            // not be read as "no daemon support" when the bundle in fact has it.
            await stageRuntime(dir);
            strictEqual(probePkgDir(dir)?.daemonMode, true);
        });
    });

    test("probePkgDir reports daemonMode false for a stale bundle", async () => {
        await withTmp(async (dir) => {
            await stageRuntime(dir, { bundleBody: "runStdio();\n" });
            // Resolution still succeeds — `taco install` wants to fail with a
            // rebuild instruction, which needs the paths, not a null.
            strictEqual(probePkgDir(dir)?.daemonMode, false);
        });
    });

    test("probePkgDir rejects a tree missing any required artifact", async () => {
        for (const missing of ["manifest", "nodeBin", "bundle"] as const) {
            await withTmp(async (dir) => {
                await stageRuntime(dir, { skip: [missing], daemonMode: true });
                strictEqual(probePkgDir(dir), null, `expected null when ${missing} is absent`);
            });
        }
    });

    test("probePkgDir rejects a malformed manifest instead of throwing", async () => {
        await withTmp(async (dir) => {
            // A truncated write (interrupted build) must fall through to the next
            // strategy rather than crash `taco install`.
            await stageRuntime(dir, { manifest: '{"target": "aarch64-appl' });
            strictEqual(probePkgDir(dir), null);
        });
    });

    test("probePkgDir returns null for a directory that does not exist", async () => {
        await withTmp(async (dir) => {
            strictEqual(probePkgDir(join(dir, "nope")), null);
        });
    });

    test("probePkgDir returns null when manifest.json holds valid non-object JSON", async () => {
        for (const manifest of ["null", "[]", '"str"']) {
            await withTmp(async (dir) => {
                await stageRuntime(dir, { manifest });
                strictEqual(probePkgDir(dir), null, `expected null for manifest ${manifest}`);
            });
        }
    });

    test("probePkgDir with scanBundle: false omits daemonMode without reading the bundle", async () => {
        await withTmp(async (dir) => {
            await stageRuntime(dir, {
                manifest: JSON.stringify({
                    target: "aarch64-apple-darwin",
                    sidecarVersion: "0.4.9",
                }),
                bundleBody: "// no daemon token here\n",
            });
            const found = probePkgDir(dir, { scanBundle: false });
            ok(found);
            strictEqual(found.sidecarVersion, "0.4.9");
            strictEqual("daemonMode" in found, false);
        });
    });
});

describe("installLaunchd", () => {
    test("escapeXml escapes ampersands, angle brackets, and quotes", () => {
        strictEqual(escapeXml("a&b"), "a&amp;b");
        strictEqual(escapeXml("<x>"), "&lt;x&gt;");
        strictEqual(escapeXml(`he said "hi"`), "he said &quot;hi&quot;");
        strictEqual(escapeXml("it's"), "it&apos;s");
    });

    test("renderLaunchdPlist produces well-formed XML with all required keys", () => {
        const xml = renderLaunchdPlist({
            wrapperPath: "/Users/u/.taco/bin/taco-sidecar-daemon",
            tacoHome: "/Users/u/.taco",
            logDir: "/Users/u/.taco/logs",
        });

        // Must include a DOCTYPE + plist version so launchd parses it as XML.
        ok(xml.includes('<?xml version="1.0" encoding="UTF-8"?>'));
        ok(xml.includes("<!DOCTYPE plist"));
        ok(xml.includes('<plist version="1.0">'));

        // Required keys for a KeepAlive service that restarts on crash.
        for (const key of [
            "<key>Label</key>",
            "<key>ProgramArguments</key>",
            "<key>RunAtLoad</key>",
            "<key>KeepAlive</key>",
            "<key>ThrottleInterval</key>",
            "<key>StandardOutPath</key>",
            "<key>StandardErrorPath</key>",
        ]) {
            ok(xml.includes(key), `missing key: ${key}`);
        }

        // Label must match the launchd agent filename.
        ok(xml.includes(`<string>${LAUNCHD_LABEL}</string>`));
        // Wrapper path is the only ProgramArguments entry (single-element array).
        ok(xml.includes("<string>/Users/u/.taco/bin/taco-sidecar-daemon</string>"));
        // TACO_HOME propagates so the wrapper doesn't have to walk to find itself.
        ok(xml.includes("<key>TACO_HOME</key>"));
        ok(xml.includes("<string>/Users/u/.taco</string>"));
    });

    test("renderLaunchdPlist escapes XML metacharacters in paths", () => {
        const xml = renderLaunchdPlist({
            wrapperPath: "/Users/u/R&D/bin/taco-sidecar-daemon",
            tacoHome: "/Users/u/R&D",
            logDir: "/Users/u/R&D/logs",
        });

        // `&` must escape to `&amp;`; without it the plist parser treats `R&D`
        // as an undefined entity reference and rejects the file.
        ok(xml.includes("R&amp;D"));
        ok(!xml.includes("R&D/bin"));
    });

    test("renderPosixWrapper produces a runnable shell script that sets env + exec's node", () => {
        const script = renderPosixWrapper({
            socketPath: "/Users/u/.taco/run/sidecar.sock",
            controlSocketPath: "/Users/u/.taco/run/sidecar-ctl.sock",
            nodeBin: "/Users/u/.taco/bin/taco-sidecar-node",
            bundle: "/Users/u/.taco/bin/sidecar.mjs",
            resourcesRoot: "/Users/u/.taco/share/sidecar",
        });

        // POSIX shebang + set -e so a failure bubbles up to launchd.
        ok(script.startsWith("#!/bin/sh\n"));
        ok(script.includes("set -e"));

        // The wrapper must export the daemon-mode env the sidecar reads on startup.
        for (const line of [
            "export TACO_DAEMON_MODE=1",
            "export TACO_HOME",
            "export TACO_SOCKET=",
            "export TACO_CONTROL_SOCKET=",
            "export TACO_SIDECAR_RESOURCES=",
        ]) {
            ok(script.includes(line), `missing line: ${line}`);
        }

        // Final exec: invoke the bundled node with the sidecar entry.
        ok(script.includes('exec "$NODE_BIN" "$BUNDLE"'));

        // TACO_HOME is computed relative to the wrapper's location so launchd's
        // plist doesn't need an absolute path baked in (the wrapper finds itself).
        ok(script.includes('cd -- "$(dirname -- "$0")"'));
    });

    test("renderPosixWrapper shell-quotes paths without XML escaping", () => {
        const script = renderPosixWrapper({
            socketPath: "/Users/u/R&D/taco's home/run/sidecar.sock",
            controlSocketPath: "/Users/u/R&D/taco's home/run/sidecar-ctl.sock",
            nodeBin: "/Users/u/R&D/taco's home/bin/node",
            bundle: "/Users/u/R&D/taco's home/lib/index.mjs",
            resourcesRoot: "/Users/u/R&D/taco's home/share",
        });

        ok(script.includes("R&D"));
        ok(!script.includes("&amp;"));
        ok(script.includes("taco'\\''s home"));
    });
});

describe("installSchtasks", () => {
    test("escapeVbs doubles quotes inside VBScript string literals", () => {
        strictEqual(escapeVbs('a"b'), 'a""b');
        // `&` is concatenation only outside quotes — inside a VBS string it
        // is literal, unlike the old `.cmd` `set` lines that needed `^&`.
        strictEqual(escapeVbs("a&b"), "a&b");
        strictEqual(escapeVbs("C:\\Users\\foo\\.taco"), "C:\\Users\\foo\\.taco");
    });

    test("windowsWrapperPath is the .vbs under $TACO_HOME\\bin", () => {
        const home = "C:\\Users\\foo\\.taco";
        // `path.join` so the assertion holds on POSIX CI too (install itself
        // only runs on win32, where join uses backslash).
        strictEqual(windowsWrapperPath(home), join(home, "bin", "taco-sidecar-daemon.vbs"));
    });

    test("renderWindowsWrapper produces a .vbs that sets the daemon env and Run's node hidden", () => {
        const vbs = renderWindowsWrapper({
            tacoHome: "C:\\Users\\foo\\.taco",
            socketPath: "\\\\.\\pipe\\taco-sidecar",
            controlSocketPath: "\\\\.\\pipe\\taco-sidecar-ctl",
            nodeBin: "C:\\Users\\foo\\.taco\\bin\\taco-sidecar-node.exe",
            bundle: "C:\\Users\\foo\\.taco\\bin\\sidecar.mjs",
            resourcesRoot: "C:\\Users\\foo\\.taco\\share\\sidecar",
        });

        ok(vbs.includes("Option Explicit"));
        ok(vbs.includes('CreateObject("WScript.Shell")'));
        ok(vbs.includes('sh.Environment("Process")'));
        // Must not be a .cmd — that is what flashed a console at logon.
        ok(!vbs.includes("@echo off"));
        ok(!vbs.includes("setlocal"));

        // All daemon-mode env vars must be set; the sidecar reads them on startup.
        for (const v of [
            'env("TACO_SOCKET")',
            'env("TACO_CONTROL_SOCKET")',
            'env("TACO_DAEMON_MODE") = "1"',
            'env("TACO_SIDECAR_RESOURCES")',
            'env("TACO_STDERR_LOG")',
        ]) {
            ok(vbs.includes(v), `missing: ${v}`);
        }

        // Scheduled tasks get the install-time per-user TACO_HOME baked in.
        ok(vbs.includes('env("TACO_HOME") = "C:\\Users\\foo\\.taco"'));
        ok(vbs.includes("C:\\Users\\foo\\.taco\\logs\\daemon.err.log"));

        // Hidden + wait: style 0 is SW_HIDE; True keeps the task Running so
        // `schtasks /End` still has a process tree to terminate.
        ok(
            vbs.includes(
                'WScript.Quit sh.Run("""C:\\Users\\foo\\.taco\\bin\\taco-sidecar-node.exe"" ""C:\\Users\\foo\\.taco\\bin\\sidecar.mjs""", 0, True)',
            ),
        );
    });

    test("renderWindowsWrapper escapes VBS quotes in baked-in paths", () => {
        const vbs = renderWindowsWrapper({
            tacoHome: 'C:\\Users\\x"y\\.taco',
            socketPath: "\\\\.\\pipe\\taco-sidecar",
            controlSocketPath: "\\\\.\\pipe\\taco-sidecar-ctl",
            nodeBin: 'C:\\Users\\x"y\\bin\\taco-sidecar-node.exe',
            bundle: 'C:\\Users\\x"y\\bin\\sidecar.mjs',
            resourcesRoot: 'C:\\Users\\x"y\\share\\sidecar',
        });

        ok(vbs.includes('x""y'), `expected doubled quote, got: ${vbs}`);
        // A raw `x"y` inside a VBS `"..."` literal would terminate the string.
        ok(!vbs.includes('x"y'));
    });

    test("renderWindowsWrapper leaves cmd metacharacters intact inside VBS strings", () => {
        const vbs = renderWindowsWrapper({
            tacoHome: "C:\\R&D\\.taco",
            socketPath: "\\\\.\\pipe\\taco-sidecar",
            controlSocketPath: "\\\\.\\pipe\\taco-sidecar-ctl",
            nodeBin: "C:\\R&D\\bin\\taco-sidecar-node.exe",
            bundle: "C:\\R&D\\bin\\sidecar.mjs",
            resourcesRoot: "C:\\R&D\\share\\sidecar",
        });

        ok(vbs.includes("R&D"), `expected literal R&D, got: ${vbs}`);
        ok(!vbs.includes("R^&D"));
    });

    test("schtasksCreateArgs registers a per-user logon task the installer can kill", () => {
        const args = schtasksCreateArgs(
            "C:\\Users\\Alice Smith\\.taco\\bin\\taco-sidecar-daemon.vbs",
        );

        // ONLOGON without /RU: runs as the creating user at sign-in. ONSTART
        // would run as SYSTEM, whose processes the per-user installer cannot
        // terminate — upgrades then fail with "Error opening file for writing".
        ok(args.includes("ONLOGON"));
        ok(!args.includes("ONSTART"));
        // No elevation: /RL HIGHEST would put the daemon behind a token the
        // installer's KillProcessCurrentUser cannot reach.
        ok(!args.includes("/RL"));
        // Overwrite prior registration.
        ok(args.includes("/F"));
        const trIndex = args.indexOf("/TR");
        ok(trIndex >= 0);
        // wscript (GUI subsystem) + //nologo + quoted .vbs — never cmd.exe, never
        // a bare .cmd, so logon does not flash a console.
        strictEqual(
            args[trIndex + 1],
            'wscript.exe //nologo "C:\\Users\\Alice Smith\\.taco\\bin\\taco-sidecar-daemon.vbs"',
        );
        ok(!args[trIndex + 1].includes(".cmd"));
        const tnIndex = args.indexOf("/TN");
        ok(tnIndex >= 0);
        strictEqual(args[tnIndex + 1], SCHTASKS_NAME);
    });

    // SCHTASKS_NAME is a single shared constant imported by install and uninstall;
    // a typo there would break both sides together, so there is no separate
    // contract assert beyond the /TN usage asserted above.
});
