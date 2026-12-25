import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
    describeCron,
    isValidCron,
    nextCronRun,
    pad2,
    parseCronInt,
    splitCronFields,
} from "../../src/lib/cronFormat.ts";

describe("cronFormat", () => {
    it("parses bounded numeric cron fields and rejects wildcards or out-of-range values", () => {
        assert.deepEqual(splitCronFields(" 0 9 * * * "), ["0", "9", "*", "*", "*"]);
        assert.equal(splitCronFields("0 9 * *"), null);
        assert.equal(pad2(7), "07");
        assert.equal(parseCronInt("05", 59), 5);
        assert.equal(parseCronInt("60", 59), null);
        assert.equal(parseCronInt("*/5", 59), null);
    });
    it("validates cron expressions and rejects unfireable or empty ones", () => {
        assert.equal(isValidCron("0 9 * * *"), true);
        assert.equal(isValidCron("17 4 * * *", "Asia/Shanghai"), true);
        assert.equal(isValidCron("  "), false);
        assert.equal(isValidCron("not a cron"), false);
        assert.equal(isValidCron("99 * * * *"), false);
    });

    it("computes the next fire after a given instant in UTC", () => {
        const from = new Date("2026-12-25T02:00:00.000Z");
        const next = nextCronRun("30 4 * * *", "UTC", from);
        assert.equal(next?.toISOString(), "2026-12-25T04:30:00.000Z");
        assert.equal(nextCronRun("invalid", undefined, from), null);
    });

    it("describes common schedules in Chinese and English and leaves complex ones for raw display", () => {
        assert.equal(describeCron("17 4 * * *", "zh"), "每天 04:17");
        assert.equal(describeCron("17 4 * * *", "en"), "Daily at 04:17");
        assert.match(describeCron("0 9 * * 1", "zh") ?? "", /^每周一 09:00/);
        assert.match(describeCron("0 9 * * 1", "en") ?? "", /Monday.*09:00/);
        assert.match(describeCron("15 * * * *", "zh") ?? "", /每小时/);
        assert.match(describeCron("*/20 * * * *", "zh") ?? "", /20 分钟/);
        assert.match(describeCron("0 9 1 * *", "zh") ?? "", /每月/);
        assert.equal(describeCron("0 9 1,15 * *", "zh"), null);
    });
});
