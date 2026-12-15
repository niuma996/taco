import assert from "node:assert/strict";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { asWorkspaceId } from "@taco-ai/protocol";
import { TacoClient } from "@taco-ai/shared/node";

const consumer = process.cwd();
const [, , name] = process.argv;
const shim = join(consumer, "node_modules", "@taco-ai", "sidecar", "bin", "taco-sidecar.cjs");
const home = mkdtempSync(join(tmpdir(), "taco-plugin-smoke-"));
const workspace = asWorkspaceId(join(home, "workspace"));
const scanRoot = join(home, "extensions");
mkdirSync(workspace);
mkdirSync(join(scanRoot, "node_modules"), { recursive: true });
cpSync(join(consumer, "node_modules", name), join(scanRoot, "node_modules", name), {
    recursive: true,
});

const office = "@taco/builtin-officecli";
const pdf = "@taco/builtin-pdf-edit";
const pdfTools = ["pdfMerge", "pdfSplit", "pdfFill", "pdfFields"];

async function check({
    noteEnabled,
    disabled = false,
    officeConfig = {},
    disableBuiltins = false,
}) {
    writeFileSync(
        join(home, "taco.json"),
        JSON.stringify({
            extensions: [name],
            disabledExtensions: [
                ...(disabled ? [name] : []),
                ...(disableBuiltins ? [office, pdf] : []),
            ],
            extensionConfig: { [name]: { noteEnabled }, [office]: officeConfig },
        }),
    );
    const client = new TacoClient({
        spawn: {
            command: process.execPath,
            args: [shim],
            cwd: workspace,
            env: {
                TACO_HOME: home,
                TACO_DAEMON_MODE: "0",
                TACO_SESSIONS_ROOT: join(home, "sessions"),
                TACO_EXTENSIONS_DIR: scanRoot,
                TACO_EXTENSION_ROOT: scanRoot,
            },
        },
    });
    const stderr = [];
    client.on("stderr", (line) => stderr.push(line));
    try {
        await client.start();
        await client.handshake();
        await client.workspaceEnsure({ cwd: workspace });
        const report = await client.extensionsStatus({ workspace });
        assert.deepEqual(
            report.failed.filter((entry) => entry.name === name || entry.name === "node_modules"),
            [],
        );
        assert.deepEqual(
            report.unauthorized.filter((entry) => entry.name === name),
            [],
        );
        assert.equal(
            report.loaded.some((entry) => entry.name === name),
            !disabled,
        );
        assert.equal(report.disabled.includes(name), disabled);
        const entry = report.workspace?.entries.find((item) => item.name === name);
        assert.equal(entry?.state, disabled ? undefined : noteEnabled ? "active" : "inactive");
        if (noteEnabled && !disabled) assert.equal(entry.contributions.systemPrompts, 1);
        const officeEntry = report.workspace?.entries.find((item) => item.name === office);
        assert.equal(
            report.loaded.find((item) => item.name === office)?.source,
            disableBuiltins ? undefined : "builtin",
        );
        assert.deepEqual(
            officeEntry?.contributions.commandPermissionRules ?? [],
            disableBuiltins || officeConfig.autoApprove === false ? [] : ["officecli *"],
        );
        const { skills } = await client.skillsList({
            workspace,
            layer: { layer: "builtin" },
        });
        assert.equal(
            skills.some((skill) => skill.name === "officecli" && skill.layer?.layer === "builtin"),
            !disableBuiltins && officeConfig.bundledSkill !== false,
        );
        assert.equal(
            skills.some((skill) => skill.name === "pdf-edit" && skill.layer?.layer === "builtin"),
            !disableBuiltins,
        );
        const { tools } = await client.toolsList({ workspace });
        assert.ok(tools.some((tool) => tool.name === "read" && tool.category === "builtin"));
        for (const pdfTool of pdfTools) {
            const tool = tools.find((entry) => entry.name === pdfTool);
            assert.equal(tool?.loading, disableBuiltins ? undefined : "deferred");
            if (!disableBuiltins) assert.ok(tool.inputSchema, `${pdfTool} schema missing`);
        }
    } catch (error) {
        throw new Error(`Extension smoke failed: ${error.message}\n${stderr.join("\n")}`, {
            cause: error,
        });
    } finally {
        await client.dispose();
    }
}

try {
    await check({ noteEnabled: true });
    await check({ noteEnabled: false, officeConfig: { bundledSkill: false } });
    await check({ noteEnabled: true, disabled: true, officeConfig: { autoApprove: false } });
    await check({ noteEnabled: true, disableBuiltins: true });
} finally {
    rmSync(home, { recursive: true, force: true });
}
