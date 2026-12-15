/**
 * Compatibility imports — definitions scanned from directories that no
 * configuration layer owns (`~/.claude/skills`, `~/.pi/skills`).
 *
 * They take effect, so the effective view lists them, but no layer claims
 * them: the global layer is the Taco home, not another tool's directory.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, it } from "node:test";
import type { SkillsListResult } from "@taco-ai/protocol";
import { asWorkspaceId } from "@taco-ai/protocol";
import { ProviderKeyStore } from "../../../src/runtime/models/providerKeyStore.ts";
import { registerBuiltinMethods } from "../../../src/server/methods.ts";
import { SidecarServer } from "../../../src/server/server.ts";
import { callMethod } from "../../_helpers/handlerCall.ts";
import { useTempTacoHome } from "../../_helpers/tempTacoHome.ts";

const tacoHome = useTempTacoHome("compat-import");

// The compatibility roots live under the home directory, so the home has to
// point at a temp dir for the test to see a skill there.
const home = mkdtempSync(join(tmpdir(), "taco-compat-home-"));
let previousHome: string | undefined;
let previousUserProfile: string | undefined;
before(() => {
    previousHome = process.env.HOME;
    previousUserProfile = process.env.USERPROFILE;
    process.env.HOME = home;
    process.env.USERPROFILE = home;
});
after(() => {
    if (previousHome === undefined) Reflect.deleteProperty(process.env, "HOME");
    else process.env.HOME = previousHome;
    if (previousUserProfile === undefined) Reflect.deleteProperty(process.env, "USERPROFILE");
    else process.env.USERPROFILE = previousUserProfile;
    rmSync(home, { recursive: true, force: true });
});

before(registerBuiltinMethods);

function writeSkill(root: string, name: string, description: string): string {
    const dir = join(root, name);
    mkdirSync(dir, { recursive: true });
    const file = join(dir, "SKILL.md");
    writeFileSync(file, `---\nname: ${name}\ndescription: ${description}\n---\nbody\n`);
    return file;
}

it("lists a compatibility import without claiming a configuration layer for it", async () => {
    const project = mkdtempSync(join(tmpdir(), "taco-compat-project-"));
    const server = new SidecarServer({ providerKeyStore: new ProviderKeyStore({}) });
    const workspaceId = asWorkspaceId(project);
    try {
        const workspace = await server.ensureWorkspace(workspaceId);
        writeSkill(join(home, ".claude", "skills"), "compat-only", "from a compatibility root");
        writeSkill(join(tacoHome, "skills"), "global-only", "from the global layer");
        await workspace.reloadSkillsNow();

        const listed = await callMethod<SkillsListResult>("skills.list", {
            server,
            workspace,
            params: { workspace: workspaceId },
        });

        const compat = listed.skills.find((skill) => skill.name === "compat-only");
        assert.ok(compat, "the compatibility import takes effect");
        assert.equal(compat.layer, undefined, "no configuration layer owns it");

        const global = listed.skills.find((skill) => skill.name === "global-only");
        assert.ok(global, "the global definition takes effect");
        assert.deepEqual(global.layer, { layer: "global" });

        // The global layer is the Taco home alone: the compatibility import
        // never shows up when that layer is selected.
        const globalView = await callMethod<SkillsListResult>("skills.list", {
            server,
            workspace,
            params: { workspace: workspaceId, layer: { layer: "global" } },
        });
        assert.equal(
            globalView.skills.find((skill) => skill.name === "compat-only"),
            undefined,
        );
        assert.ok(globalView.skills.find((skill) => skill.name === "global-only"));
    } finally {
        await server.stop();
        rmSync(project, { recursive: true, force: true });
    }
});
