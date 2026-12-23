import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { CheckpointEntry } from "@taco-ai/protocol";
import {
    checkpointTurnNumber,
    partitionSessionCheckpoints,
    relativeCheckpointPath,
} from "../../../src/lib/chat/checkpointPresentation";

function entry(id: string, label: string): CheckpointEntry {
    return {
        id,
        sessionId: "s1",
        createdAt: "2026-12-01T00:00:00.000Z",
        label,
        files: [],
    };
}

describe("checkpointPresentation", () => {
    it("parses turn numbers only for plain turn labels", () => {
        assert.equal(checkpointTurnNumber("turn 12"), 12);
        assert.equal(checkpointTurnNumber("pre-restore of abc"), null);
        assert.equal(checkpointTurnNumber("Before refactor"), null);
    });

    it("splits protection snapshots out of turn checkpoints", () => {
        const { turns, backups } = partitionSessionCheckpoints([
            entry("b", "pre-restore of a"),
            entry("t2", "turn 2"),
            entry("t1", "turn 1"),
        ]);
        assert.deepEqual(
            turns.map((t) => t.id),
            ["t2", "t1"],
        );
        assert.deepEqual(
            backups.map((b) => b.id),
            ["b"],
        );
    });

    it("strips the workspace prefix for relative display", () => {
        assert.equal(relativeCheckpointPath("/repo/src/a.ts", "/repo/"), "src/a.ts");
        assert.equal(relativeCheckpointPath("C:\\repo\\src\\a.ts", "C:\\repo"), "src\\a.ts");
        assert.equal(relativeCheckpointPath("/outside/a.ts", "/repo"), "/outside/a.ts");
        assert.equal(relativeCheckpointPath("/repo2/a.ts", "/repo"), "/repo2/a.ts");
    });
});
