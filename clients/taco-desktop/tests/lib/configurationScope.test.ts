import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import type { AgentEntry, SkillEntry } from "@taco-ai/protocol";
import {
    filterAgentScope,
    filterSkillScope,
    prioritizeAssociatedDir,
} from "../../src/lib/configurationScope";

const agents: AgentEntry[] = [
    { agentType: "shared", description: "global", source: "user", scope: "global", editable: true },
    {
        agentType: "shared",
        description: "workspace",
        source: "user",
        scope: "workspace",
        editable: true,
    },
    {
        agentType: "shared",
        description: "associated-a",
        source: "user",
        scope: "associated",
        associatedDir: "/a",
        editable: true,
    },
    {
        agentType: "shared",
        description: "associated-b",
        source: "user",
        scope: "associated",
        associatedDir: "/b",
        editable: true,
    },
    { agentType: "builtin", description: "built in", source: "builtin", editable: false },
];

const skills: SkillEntry[] = [
    { name: "shared", description: "global", source: "user", scope: "global", filePath: "/g" },
    { name: "local", description: "workspace", source: "user", scope: "workspace", filePath: "/w" },
    {
        name: "shared",
        description: "associated-a",
        source: "user",
        scope: "associated",
        associatedDir: "/a",
        filePath: "/a/SKILL.md",
    },
    {
        name: "shared",
        description: "associated-b",
        source: "user",
        scope: "associated",
        associatedDir: "/b",
        filePath: "/b/SKILL.md",
    },
    { name: "builtin", description: "built in", source: "builtin", filePath: "/b" },
];

describe("configuration scope filtering", () => {
    it("shows only directly owned entries in global and workspace views", () => {
        assert.deepEqual(
            filterAgentScope(agents, "global").map((a) => a.description),
            ["global"],
        );
        assert.deepEqual(
            filterAgentScope(agents, "workspace").map((a) => a.description),
            ["workspace"],
        );
        assert.deepEqual(
            filterSkillScope(skills, "global").map((s) => s.name),
            ["shared"],
        );
        assert.deepEqual(
            filterSkillScope(skills, "workspace").map((s) => s.name),
            ["local"],
        );
        assert.deepEqual(
            filterAgentScope(agents, "associated", "/a").map((a) => a.description),
            ["associated-a"],
        );
        assert.deepEqual(
            filterSkillScope(skills, "associated", "/b").map((s) => s.description),
            ["associated-b"],
        );
    });

    it("keeps the effective catalog and filters the builtin source", () => {
        assert.equal(filterAgentScope(agents, "builtin").length, 1);
        assert.equal(filterAgentScope(agents, "effective").length, 5);
        assert.equal(filterSkillScope(skills, "builtin").length, 1);
        assert.equal(filterSkillScope(skills, "effective").length, 5);
    });

    it("puts the directory opened from the associations dialog first", () => {
        assert.deepEqual(prioritizeAssociatedDir(["/a", "/b"], "/b"), ["/b", "/a"]);
        assert.deepEqual(prioritizeAssociatedDir(["/a", "/b"], undefined), ["/a", "/b"]);
    });
});
