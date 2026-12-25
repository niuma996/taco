import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
    dreamArgsToDraft,
    dreamDraftToArgs,
    validateDreamDraft,
} from "../../src/lib/dreamDraft.ts";

describe("dreamDraft", () => {
    it("fills protocol defaults for omitted args and preserves supplied overrides", () => {
        assert.deepEqual(dreamArgsToDraft({}), {
            minHours: "24",
            staleDays: "90",
            staleDaysDurable: "180",
            archiveCleanupEnabled: false,
            archiveRetentionDays: "7",
        });
        const draft = dreamArgsToDraft({ minHours: 12, archiveRetentionDays: 30 });
        assert.equal(draft.minHours, "12");
        assert.equal(draft.archiveRetentionDays, "30");
        assert.equal(draft.staleDays, "90");
    });

    it("converts drafts to numeric DreamOptions args", () => {
        const draft = dreamDraftToArgs({
            minHours: "48",
            staleDays: "60",
            staleDaysDurable: "120",
            archiveCleanupEnabled: true,
            archiveRetentionDays: "30",
        });
        assert.deepEqual(draft, {
            minHours: 48,
            staleDays: 60,
            staleDaysDurable: 120,
            archiveCleanupEnabled: true,
            archiveRetentionDays: 30,
        });
    });

    it("validates against the shared protocol limits per field", () => {
        const base = dreamArgsToDraft({});
        assert.deepEqual(validateDreamDraft(base), {});
        assert.deepEqual(validateDreamDraft({ ...base, minHours: "0" }), { minHours: true });
        assert.deepEqual(validateDreamDraft({ ...base, staleDays: "1.5" }), { staleDays: true });
        assert.deepEqual(validateDreamDraft({ ...base, staleDaysDurable: "" }), {
            staleDaysDurable: true,
        });
        assert.deepEqual(validateDreamDraft({ ...base, minHours: "721", staleDays: "3" }), {
            minHours: true,
            staleDays: true,
        });
    });
});
