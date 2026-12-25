import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import { Check } from "typebox/value";
import {
    DEFAULT_MEMORY_DREAM_ARGS,
    jobScheduleSchema,
    MAX_JOB_INTERVAL_MS,
    parseMemoryDreamArgs,
} from "../src/index.ts";

describe("memory dream args shared contract", () => {
    it("exports defaults matching the daemon's nightly consolidation options", () => {
        assert.deepEqual(DEFAULT_MEMORY_DREAM_ARGS, {
            minHours: 24,
            staleDays: 90,
            staleDaysDurable: 180,
            archiveCleanupEnabled: false,
            archiveRetentionDays: 7,
        });
    });

    it("validates and strips unknown keys identically for every consumer", () => {
        const okResult = parseMemoryDreamArgs({ minHours: 12, unknownKey: true });
        assert.equal(okResult.ok, true);
        if (okResult.ok) assert.deepEqual(okResult.args, { minHours: 12 });

        assert.equal(parseMemoryDreamArgs({ minHours: 0 }).ok, false);
        assert.equal(parseMemoryDreamArgs({ minHours: 1.5 }).ok, false);
        assert.equal(parseMemoryDreamArgs({ archiveRetentionDays: 14 }).ok, false);
        assert.equal(parseMemoryDreamArgs({ archiveCleanupEnabled: "true" }).ok, false);
    });

    it("bounds fixed-interval schedules to the signed 32-bit timer max", () => {
        assert.equal(MAX_JOB_INTERVAL_MS, 2_147_483_647);
        assert.equal(Check(jobScheduleSchema, { kind: "interval", ms: MAX_JOB_INTERVAL_MS }), true);
        assert.equal(
            Check(jobScheduleSchema, { kind: "interval", ms: MAX_JOB_INTERVAL_MS + 1 }),
            false,
        );
    });
});
