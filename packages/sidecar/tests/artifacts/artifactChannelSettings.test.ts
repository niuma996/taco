import { strict as assert } from "node:assert";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { ArtifactChannelSettings } from "../../src/artifacts/artifactChannelSettings.ts";

it("persists per-channel attachment preferences and honors the environment default", async () => {
    const home = await mkdtemp(join(tmpdir(), "taco-artifact-settings-"));
    const settings = new ArtifactChannelSettings(home, "wecom");
    assert.equal(settings.enabled("wecom"), true);
    assert.equal(settings.enabled("wechat"), false);

    await settings.set("wechat", true);
    await settings.set("wecom", false);

    const reloaded = new ArtifactChannelSettings(home, "wecom,wechat");
    assert.equal(reloaded.enabled("wechat"), true);
    assert.equal(reloaded.enabled("wecom"), false);
});
