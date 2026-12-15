import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import type { AgentEntry, SkillEntry } from "@taco-ai/protocol";
import {
    catalogLayerCounts,
    entryLayer,
    filterAgentScope,
    filterSkillScope,
    prioritizeAssociatedDir,
} from "../../src/lib/configurationScope";

const agents: AgentEntry[] = [
    {
        agentType: "shared",
        description: "global",
        layer: { layer: "global" },
        editable: true,
    },
    {
        agentType: "shared",
        description: "workspace",
        layer: { layer: "workspace" },
        editable: true,
    },
    {
        agentType: "shared",
        description: "associated-a",
        layer: { layer: "associated", associatedDir: "/a" },
        editable: true,
    },
    {
        agentType: "shared",
        description: "associated-b",
        layer: { layer: "associated", associatedDir: "/b" },
        editable: true,
    },
    {
        agentType: "builtin",
        description: "built in",
        layer: { layer: "builtin" },
        editable: false,
    },
];

const skills: SkillEntry[] = [
    {
        name: "shared",
        description: "global",
        layer: { layer: "global" },
        filePath: "/g",
    },
    {
        name: "local",
        description: "workspace",
        layer: { layer: "workspace" },
        filePath: "/w",
    },
    {
        name: "shared",
        description: "associated-a",
        layer: { layer: "associated", associatedDir: "/a" },
        filePath: "/a/SKILL.md",
    },
    {
        name: "shared",
        description: "associated-b",
        layer: { layer: "associated", associatedDir: "/b" },
        filePath: "/b/SKILL.md",
    },
    {
        name: "builtin",
        description: "built in",
        layer: { layer: "builtin" },
        filePath: "/b",
    },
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

describe("catalog layer counts", () => {
    it("counts every entry in the layer that owns it", () => {
        const counts = catalogLayerCounts(skills);
        assert.equal(counts.global, 1);
        assert.equal(counts.workspace, 1);
        assert.equal(counts.associated, 2);
        assert.equal(counts.builtin, 1);
        assert.equal(counts.compat, 0);
        assert.equal(counts.effective, 5);
    });

    it("keeps a compatibility import out of the global layer", () => {
        // A compatibility directory is not a configuration layer: the server
        // sends no layer for it.
        const compat: SkillEntry[] = [
            {
                name: "compat",
                description: "imported from a compatibility directory",
                filePath: "/home/user/.claude/skills/compat/SKILL.md",
            },
        ];
        assert.equal(entryLayer(compat[0]), undefined);
        const counts = catalogLayerCounts(compat);
        assert.equal(counts.global, 0);
        assert.equal(counts.compat, 1);
        assert.equal(counts.effective, 1);
    });

    it("counts a compatibility import beside the layered entries", () => {
        const compat: SkillEntry[] = [
            {
                name: "compat",
                description: "imported from a compatibility directory",
                filePath: "/home/user/.claude/skills/compat/SKILL.md",
            },
        ];
        const counts = catalogLayerCounts([...skills, ...compat]);
        assert.equal(counts.compat, 1);
        assert.equal(counts.effective, 6);
    });

    it("shows only the compatibility imports in the compatibility view", () => {
        const compat: SkillEntry[] = [
            {
                name: "compat",
                description: "imported from a compatibility directory",
                filePath: "/home/user/.claude/skills/compat/SKILL.md",
            },
        ];
        const all = [...skills, ...compat];
        assert.deepEqual(
            filterSkillScope(all, "compat").map((skill) => skill.name),
            ["compat"],
        );
        assert.deepEqual(
            filterAgentScope(
                all.map((skill) => ({ ...skill, agentType: skill.name })),
                "compat",
            ).map((agent) => agent.agentType),
            ["compat"],
        );
    });
});
