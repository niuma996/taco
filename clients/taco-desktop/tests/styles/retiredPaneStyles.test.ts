/**
 * The pane components were replaced by the shared `ui/` primitives, and the
 * stylesheets kept the rules the old components used. A rule nothing renders
 * is dead weight — and a second, silently drifting source of truth about
 * which classes exist.
 *
 * Run:
 *   tsx --test tests/styles/retiredPaneStyles.test.ts
 */

import { strict as assert } from "node:assert";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const SRC = resolve(dirname(fileURLToPath(import.meta.url)), "../../src");

const read = (path: string) => readFileSync(resolve(SRC, path), "utf8");

const styleSheets = readdirSync(resolve(SRC, "styles"))
    .filter((name) => name.endsWith(".css"))
    .map((name) => read(`styles/${name}`));

/** Classes the replaced components rendered and nothing renders now. */
const RETIRED = [
    ".memory-dream-subtitle",
    ".memory-dream-toolbar",
    ".memory-dream-toolbar-actions",
    ".memory-dream-schedule",
    ".memory-dream-note",
    ".memory-dream-note-warning",
    ".skills-detail-action",
    ".agents-empty",
    ".skills-detail-placeholder",
    ".tools-detail-placeholder",
];

/** Match the class as a whole token, so `.a` does not match `.a-b`. */
function mentions(css: string, className: string): boolean {
    const escaped = className.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`${escaped}(?![\\w-])`).test(css);
}

describe("retired pane styles", () => {
    it("keeps no rule for a class no component renders", () => {
        for (const retired of RETIRED) {
            for (const css of styleSheets) {
                assert.ok(
                    !mentions(css, retired),
                    `a stylesheet still keys on ${retired}, which no component renders`,
                );
            }
        }
    });

    it("keeps the live neighbours of the retired rules", () => {
        const memory = read("styles/memoryPane.css");
        for (const live of [
            ".memory-dream-settings",
            ".memory-dream-trigger",
            ".memory-dream-view",
            ".memory-dream-idle",
            ".memory-dream-counts",
            ".memory-dream-undo",
        ]) {
            assert.ok(mentions(memory, live), `expected ${live} to keep its rule`);
        }
        const skills = read("styles/skillsPane.css");
        assert.ok(
            mentions(skills, ".skills-detail-actions"),
            "the plural container SkillsPane renders must keep its rule",
        );
    });
});
