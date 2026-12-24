// Core config tests: round-trip persistence, corrupt-file handling, tacoHome paths, compaction.

import { strict as assert } from "node:assert";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { after, before, describe, it } from "node:test";
import type { GlobalConfigPatch, TacoGlobalConfigShape } from "@taco-ai/protocol";
import {
    COMPACTION_THRESHOLD_MAX,
    COMPACTION_THRESHOLD_MIN,
    DEFAULT_COMPACTION_ENABLED,
    DEFAULT_COMPACTION_THRESHOLD,
} from "@taco-ai/protocol";
import {
    defaultSessionsRoot,
    mergeCompactionPatch,
    readGlobalConfig,
    resolveConfig,
    saveGlobalConfig,
    tacoHome,
    validateCompactionConfig,
} from "../../src/config/config.ts";
import { useTempTacoHome } from "../_helpers/tempTacoHome.ts";

describe("saveGlobalConfig round-trip", () => {
    useTempTacoHome("config-roundtrip");

    // Covers every scalar field. A fresh file must round-trip the written value.
    // Note: theme / debugMode have been removed from TacoGlobalConfigShape; they are not
    // part of the sidecar protocol.
    const scalars: ReadonlyArray<{
        readonly name: keyof TacoGlobalConfigShape;
        readonly value: unknown;
    }> = [
        { name: "defaultModel", value: "anthropic/claude-sonnet" },
        { name: "defaultProvider", value: "anthropic" },
        { name: "liteModel", value: "anthropic/claude-haiku" },
        { name: "liteThinkingLevel", value: "low" },
        { name: "sessionsRoot", value: "/tmp/sessions" },
        { name: "systemPrompt", value: "be terse" },
        { name: "thinkingLevel", value: "medium" },
        {
            name: "commandPermissions",
            value: { mode: "auto", allow: ["pnpm test"], deny: [] },
        },
        { name: "extensions", value: ["@taco/ext-a", "@taco/ext-b"] },
        { name: "disabledExtensions", value: ["@taco/ext-b"] },
        { name: "artifactRetentionDays", value: 90 },
        { name: "userAgent", value: "my-gateway/1.0" },
        { name: "productName", value: "Acme" },
    ];

    const clearable: ReadonlySet<keyof TacoGlobalConfigShape> = new Set([
        "defaultModel",
        "defaultProvider",
        "liteModel",
        "liteThinkingLevel",
        "sessionsRoot",
        "systemPrompt",
        "thinkingLevel",
        "artifactRetentionDays",
        "userAgent",
        "productName",
    ]);

    for (const { name, value } of scalars) {
        it(`persists scalar field ${String(name)}`, () => {
            saveGlobalConfig({ [name]: value } as Partial<TacoGlobalConfigShape>);
            const after = readGlobalConfig();
            assert.deepEqual(
                after[name],
                value,
                `saveGlobalConfig dropped the field "${String(name)}" — add it to the patch handler`,
            );
        });
    }

    // A clear arrives as `null` (undefined keys vanish in JSON.stringify) and
    // must be stored as an absent key, not a persisted `null`.
    for (const { name, value } of scalars.filter((s) => clearable.has(s.name))) {
        it(`clears scalar field ${String(name)} on null`, () => {
            saveGlobalConfig({ [name]: value } as GlobalConfigPatch);
            saveGlobalConfig({ [name]: null } as GlobalConfigPatch);
            const after = readGlobalConfig();
            assert.equal(after[name], undefined);
            assert.ok(!(name in after), `"${String(name)}" persisted as a key after a null clear`);
        });
    }

    it("rejects invalid retention settings without overwriting the previous value", () => {
        saveGlobalConfig({ artifactRetentionDays: 90 });
        for (const days of [0, -1, 1.5]) {
            assert.throws(
                () => saveGlobalConfig({ artifactRetentionDays: days }),
                /artifactRetentionDays/,
            );
        }
        assert.equal(readGlobalConfig().artifactRetentionDays, 90);
    });

    it("apiKeys is shallow-merged, not replaced", () => {
        saveGlobalConfig({ apiKeys: { a: "1", b: "2" } });
        saveGlobalConfig({ apiKeys: { b: "3", c: "4" } });
        assert.deepEqual(readGlobalConfig().apiKeys, { a: "1", b: "3", c: "4" });
    });

    it("apiKeys empty string removes the key from persisted config", () => {
        saveGlobalConfig({ apiKeys: { "del-keep": "1", "del-target": "2" } });
        saveGlobalConfig({ apiKeys: { "del-target": "" } });
        const keys = readGlobalConfig().apiKeys;
        assert.equal(keys?.["del-keep"], "1");
        assert.equal("del-target" in (keys ?? {}), false);
    });

    it("compaction is shallow-merged, not replaced", () => {
        // Write enabled=true / threshold=0.5, then patch threshold=0.6 alone — enabled must be preserved.
        saveGlobalConfig({ compaction: { enabled: true, threshold: 0.5 } });
        saveGlobalConfig({ compaction: { threshold: 0.6 } });
        const after = readGlobalConfig();
        assert.deepEqual(after.compaction, { enabled: true, threshold: 0.6 });
    });
});

describe("top-level API key fields", () => {
    useTempTacoHome("config-top-level-keys");

    // Pre-3.0 taco.json carried top-level anthropicApiKey / openaiApiKey. 3.0
    // reads only the `apiKeys` map — the top-level fields are ignored and the
    // file is left exactly as it was.
    const writeRaw = (shape: Record<string, unknown>) => {
        writeFileSync(join(tacoHome(), "taco.json"), JSON.stringify(shape));
    };

    it("does not fold a top-level anthropicApiKey into apiKeys", () => {
        writeRaw({ anthropicApiKey: "sk-ant-old", openaiApiKey: "sk-openai-old" });
        const after = readGlobalConfig();
        assert.equal(after.apiKeys?.anthropic, undefined);
        assert.equal(after.apiKeys?.openai, undefined);
        assert.equal(resolveConfig().apiKeys.anthropic, "");
    });

    it("leaves the file bytes unchanged after a read", () => {
        writeRaw({ anthropicApiKey: "sk-ant-old" });
        const path = join(tacoHome(), "taco.json");
        const before = readFileSync(path, "utf8");
        readGlobalConfig();
        assert.equal(readFileSync(path, "utf8"), before);
    });

    it("keeps an explicit apiKeys entry", () => {
        writeRaw({ anthropicApiKey: "sk-ant-old", apiKeys: { anthropic: "sk-ant-new" } });
        assert.equal(readGlobalConfig().apiKeys?.anthropic, "sk-ant-new");
    });

    it("does not fold the top-level key into apiKeys on save", () => {
        writeRaw({ anthropicApiKey: "sk-ant-old", openaiApiKey: "sk-openai-old" });
        saveGlobalConfig({ defaultModel: "anthropic/claude-sonnet" });
        assert.equal(readGlobalConfig().apiKeys?.anthropic, undefined);
        assert.equal(resolveConfig().apiKeys.anthropic, "");
    });
});

describe("userAgent validation", () => {
    useTempTacoHome("config-useragent");

    // The value goes straight into an HTTP header, so it must not be able to
    // inject one.
    it("rejects a UA containing CRLF", () => {
        assert.throws(
            () => saveGlobalConfig({ userAgent: "evil/1.0\r\nX-Injected: yes" }),
            /userAgent/,
        );
    });

    it("rejects a UA with control characters", () => {
        assert.throws(() => saveGlobalConfig({ userAgent: "evil/\t1.0" }), /userAgent/);
    });

    it("rejects a UA longer than 256 characters", () => {
        assert.throws(() => saveGlobalConfig({ userAgent: "a".repeat(257) }), /userAgent/);
    });

    it("trims surrounding whitespace", () => {
        saveGlobalConfig({ userAgent: "  my-gateway/1.0  " });
        assert.equal(readGlobalConfig().userAgent, "my-gateway/1.0");
    });

    it("treats a blank UA as unset", () => {
        saveGlobalConfig({ userAgent: "   " });
        assert.equal(readGlobalConfig().userAgent, undefined);
        assert.ok(!("userAgent" in readGlobalConfig()));
    });
});

describe("config corrupt-file handling", () => {
    const dirs: string[] = [];
    let prevTacoHome: string | undefined;

    after(() => {
        if (prevTacoHome === undefined) {
            Reflect.deleteProperty(process.env, "TACO_HOME");
        } else {
            process.env.TACO_HOME = prevTacoHome;
        }
        for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
    });

    /** Point TACO_HOME at a fresh empty temp dir — cold cache for this test. */
    function useFreshHome(): string {
        if (prevTacoHome === undefined) prevTacoHome = process.env.TACO_HOME;
        const dir = mkdtempSync(join(tmpdir(), "taco-config-corrupt-"));
        dirs.push(dir);
        process.env.TACO_HOME = dir;
        return dir;
    }

    it("reports the config path and JSON location for a missing comma", () => {
        const path = join(useFreshHome(), "taco.json");
        writeFileSync(path, '{\n  "productName": "Acme"\n  "defaultModel": "example"\n}');
        assert.throws(() => readGlobalConfig(), {
            name: "SyntaxError",
            message:
                `Invalid JSON in Taco configuration file "${path}" (line 3, column 3). ` +
                "Check this line and the previous line for syntax errors, such as a missing comma. " +
                "Fix the file, then restart Taco.",
        });
    });

    it("does not expose config snippets when the parser cannot give a location", () => {
        const path = join(useFreshHome(), "taco.json");
        writeFileSync(path, '{"apiKeys":{"example": unquoted-placeholder}}');
        assert.throws(() => readGlobalConfig(), {
            name: "SyntaxError",
            message:
                `Invalid JSON in Taco configuration file "${path}". ` +
                "Check the file for JSON syntax errors. Fix the file, then restart Taco.",
        });
    });

    it("saveGlobalConfig also refuses to run on a corrupt file (no silent wipe)", () => {
        const dir = useFreshHome();
        const path = join(dir, "taco.json");
        writeFileSync(path, "{this is not valid json", "utf8");
        assert.throws(() => readGlobalConfig(), /Unexpected token|Expected|JSON/);

        // A save on a corrupt file reads it first (readJsonOrEmpty) to merge the
        // patch — that read throws, so the save aborts instead of replacing the
        // user's config with a patch-only file. This is the safe failure mode.
        assert.throws(() => saveGlobalConfig({ defaultProvider: "anthropic" }));
        // The corrupt original is left untouched on disk.
        assert.equal(readFileSync(path, "utf8"), "{this is not valid json");
    });
});

describe("tacoHome", () => {
    let prevTacoHome: string | undefined;
    let prevPiAgentDir: string | undefined;

    before(() => {
        prevTacoHome = process.env.TACO_HOME;
        prevPiAgentDir = process.env.PI_AGENT_DIR;
    });

    after(() => {
        if (prevTacoHome === undefined) Reflect.deleteProperty(process.env, "TACO_HOME");
        else process.env.TACO_HOME = prevTacoHome;
        if (prevPiAgentDir === undefined) Reflect.deleteProperty(process.env, "PI_AGENT_DIR");
        else process.env.PI_AGENT_DIR = prevPiAgentDir;
    });

    it("default to ~/.taco when TACO_HOME is unset", () => {
        Reflect.deleteProperty(process.env, "TACO_HOME");
        assert.equal(tacoHome(), resolve(homedir(), ".taco"));
    });

    it("respect TACO_HOME env override", () => {
        const tmp = mkdtempSync(join(tmpdir(), "taco-home-"));
        process.env.TACO_HOME = tmp;
        try {
            assert.equal(tacoHome(), tmp);
        } finally {
            rmSync(tmp, { recursive: true, force: true });
        }
    });

    // Boundary cases must match src-tauri/src/lib.rs resolve_taco_home exactly;
    // a divergence puts desktop.json and sessions/ in different directories
    // while both appear to "use TACO_HOME".
    it("treats an empty TACO_HOME as unset", () => {
        process.env.TACO_HOME = "";
        assert.equal(tacoHome(), resolve(homedir(), ".taco"));
    });

    it("treats a whitespace-only TACO_HOME as unset", () => {
        process.env.TACO_HOME = "   ";
        assert.equal(tacoHome(), resolve(homedir(), ".taco"));
    });

    it("absolutizes a relative TACO_HOME against cwd", () => {
        process.env.TACO_HOME = "state";
        const got = tacoHome();
        assert.equal(got, resolve(process.cwd(), "state"));
        // Platform-correct absolute check: Windows absolutes are drive-lettered
        // (`D:\...`), not `/`-prefixed, so `startsWith("/")` would misfire there.
        assert.ok(isAbsolute(got), "must be absolute");
    });

    it("trims surrounding whitespace from an absolute TACO_HOME", () => {
        const tmp = mkdtempSync(join(tmpdir(), "taco-pad-"));
        process.env.TACO_HOME = `  ${tmp}  `;
        try {
            assert.equal(tacoHome(), tmp);
        } finally {
            rmSync(tmp, { recursive: true, force: true });
        }
    });
});

describe("resolveWorkspaceConfigSources / defaultSessionsRoot", () => {
    let prevTacoHome: string | undefined;
    let prevSessionsRootOverride: string | undefined;

    before(() => {
        prevTacoHome = process.env.TACO_HOME;
        prevSessionsRootOverride = process.env.TACO_SESSIONS_ROOT;
    });

    after(() => {
        if (prevTacoHome === undefined) Reflect.deleteProperty(process.env, "TACO_HOME");
        else process.env.TACO_HOME = prevTacoHome;
        if (prevSessionsRootOverride === undefined)
            Reflect.deleteProperty(process.env, "TACO_SESSIONS_ROOT");
        else process.env.TACO_SESSIONS_ROOT = prevSessionsRootOverride;
    });

    it("defaultSessionsRoot uses TACO_HOME", () => {
        const tmp = mkdtempSync(join(tmpdir(), "taco-sessions-"));
        process.env.TACO_HOME = tmp;
        try {
            assert.equal(defaultSessionsRoot(), join(tmp, "sessions"));
        } finally {
            rmSync(tmp, { recursive: true, force: true });
        }
    });

    it("defaultSessionsRoot respects TACO_SESSIONS_ROOT override", () => {
        const tmp = mkdtempSync(join(tmpdir(), "taco-sessions-override-"));
        process.env.TACO_SESSIONS_ROOT = tmp;
        try {
            assert.equal(defaultSessionsRoot(), tmp);
        } finally {
            rmSync(tmp, { recursive: true, force: true });
            Reflect.deleteProperty(process.env, "TACO_SESSIONS_ROOT");
        }
    });
});

describe("validateCompactionConfig", () => {
    it("returns undefined for nullish input", () => {
        assert.equal(validateCompactionConfig(undefined, "t"), undefined);
        assert.equal(validateCompactionConfig(null, "t"), undefined);
    });

    it("rejects non-object input", () => {
        assert.throws(() => validateCompactionConfig("not-an-object", "t"), /invalid compaction/);
        assert.throws(() => validateCompactionConfig([], "t"), /expected object/);
    });

    it("rejects invalid enabled type", () => {
        assert.throws(() => validateCompactionConfig({ enabled: "yes" }, "t"), /enabled.*boolean/);
    });

    it("rejects non-finite threshold", () => {
        assert.throws(
            () => validateCompactionConfig({ threshold: Number.NaN }, "t"),
            /finite number/,
        );
        assert.throws(
            () => validateCompactionConfig({ threshold: Number.POSITIVE_INFINITY }, "t"),
            /finite number/,
        );
    });

    it("rejects threshold outside the product clamp", () => {
        assert.throws(
            () => validateCompactionConfig({ threshold: 0.05 }, "t"),
            new RegExp(`${COMPACTION_THRESHOLD_MIN}.*${COMPACTION_THRESHOLD_MAX}`),
        );
        assert.throws(() => validateCompactionConfig({ threshold: 0.99 }, "t"), /must be in/);
    });

    it("applies default enabled when only threshold provided", () => {
        const r = validateCompactionConfig({ threshold: 0.5 }, "t");
        assert.deepEqual(r, { enabled: DEFAULT_COMPACTION_ENABLED, threshold: 0.5 });
    });

    it("applies default threshold when only enabled provided", () => {
        const r = validateCompactionConfig({ enabled: false }, "t");
        assert.deepEqual(r, { enabled: false, threshold: DEFAULT_COMPACTION_THRESHOLD });
    });

    it("accepts a full valid payload", () => {
        const r = validateCompactionConfig({ enabled: true, threshold: 0.8 }, "t");
        assert.deepEqual(r, { enabled: true, threshold: 0.8 });
    });
});

describe("mergeCompactionPatch", () => {
    const current = { enabled: true as boolean, threshold: 0.5 };

    it("returns current when patch is undefined or invalid", () => {
        assert.deepEqual(mergeCompactionPatch(current, undefined, "t"), current);
    });

    it("shallow-merges enabled overrides", () => {
        assert.deepEqual(mergeCompactionPatch(current, { enabled: false }, "t"), {
            enabled: false,
            threshold: 0.5,
        });
    });

    it("shallow-merges threshold without touching enabled", () => {
        assert.deepEqual(mergeCompactionPatch(current, { threshold: 0.8 }, "t"), {
            enabled: true,
            threshold: 0.8,
        });
    });

    it("rejects invalid enabled on patch", () => {
        assert.throws(
            () => mergeCompactionPatch(current, { enabled: "yes" as unknown as boolean }, "t"),
            /enabled.*boolean/,
        );
    });
});

describe("resolveConfig — compaction fallback chain", () => {
    useTempTacoHome("cfg-compaction");

    it("uses defaults when neither cli nor global is set", () => {
        const cfg = resolveConfig({});
        assert.equal(cfg.compaction.enabled, DEFAULT_COMPACTION_ENABLED);
        assert.equal(cfg.compaction.threshold, DEFAULT_COMPACTION_THRESHOLD);
    });

    it("global file overrides defaults", () => {
        saveGlobalConfig({ compaction: { enabled: false, threshold: 0.55 } });
        const cfg = resolveConfig({});
        assert.deepEqual(cfg.compaction, { enabled: false, threshold: 0.55 });
    });

    it("cli overrides global field-by-field", () => {
        saveGlobalConfig({ compaction: { enabled: true, threshold: 0.5 } });
        const cfg = resolveConfig({
            compaction: { threshold: 0.85 },
        });
        assert.deepEqual(cfg.compaction, { enabled: true, threshold: 0.85 });
    });

    it("rejects invalid threshold from cli", () => {
        assert.throws(() => resolveConfig({ compaction: { threshold: 2 } }), /must be in/);
    });

    it("readGlobalConfig round-trips a compaction patch", () => {
        saveGlobalConfig({ compaction: { enabled: true, threshold: 0.6 } });
        assert.deepEqual(readGlobalConfig().compaction, {
            enabled: true,
            threshold: 0.6,
        });
    });

    it("a later save is visible on the very next read (no cache)", () => {
        // Regression: readGlobalConfig itself is not cached — every call hits readFileSync,
        // which is required by RPC handlers (e.g. settings.get) that need the absolute-fresh value.
        // CompactionController.effectiveCompaction() adds an additional 1s TTL cache on top
        // to reduce steady-state IO; writes call invalidate() to force immediate re-read.
        saveGlobalConfig({ compaction: { threshold: 0.7 } });
        assert.equal(readGlobalConfig().compaction?.threshold, 0.7);
        saveGlobalConfig({ compaction: { threshold: 0.15 } });
        assert.equal(readGlobalConfig().compaction?.threshold, 0.15);
    });
});

describe("resolveConfig — memoryEnabled passthrough", () => {
    useTempTacoHome("cfg-mem");

    it("is undefined when not set (default = enabled)", () => {
        const cfg = resolveConfig({});
        assert.equal(cfg.memoryEnabled, undefined);
    });

    it("copies memoryEnabled: false from global config", () => {
        saveGlobalConfig({ memoryEnabled: false });
        assert.equal(resolveConfig({}).memoryEnabled, false);
    });

    it("cli override wins over global", () => {
        saveGlobalConfig({ memoryEnabled: false });
        assert.equal(resolveConfig({ memoryEnabled: true }).memoryEnabled, true);
    });
});
