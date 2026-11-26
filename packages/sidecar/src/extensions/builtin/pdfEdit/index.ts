/**
 * Official PDF editing plugin.
 *
 * Reading stays in the built-in `read` tool. This plugin only contributes the
 * deferred editing and form tools, plus the skill that teaches their workflow.
 * It is enabled unless the user disables it; disabling removes both together.
 */

import type { BuiltinManifest } from "../../builtinContract.ts";
import { pdfToolCandidates } from "./pdfCandidates.ts";

const BUILTIN_NAME = "@taco/builtin-pdf-edit";
const SKILL_DIR = "extensions/builtin/pdfEdit/skills";

export const manifest: BuiltinManifest = {
    name: BUILTIN_NAME,
    version: "0.1.0",
    description:
        "Provides deferred tools for merging, splitting, and filling PDFs. Reading a PDF stays built in.",
    whenToUse:
        "Use when a task needs to create or modify a PDF. Disabling this plugin does not disable reading PDFs.",
    configSchema: { type: "object", additionalProperties: false },
    activator: () => () => ({
        toolCandidates: pdfToolCandidates().map((candidate) => ({ name: BUILTIN_NAME, candidate })),
    }),
    skillDirs: [SKILL_DIR],
};
