/**
 * Public surface of the prompts module.
 *
 * Callers assemble the system prompt via `buildSystemPrompt`; the template
 * constants and low-level helpers stay internal.
 */

export type { SystemPromptContributor } from "./buildSystemPrompt.ts";
export { buildSystemPrompt } from "./buildSystemPrompt.ts";

export { formatSkillsForSystemPrompt } from "./formatSkillsForSystemPrompt.ts";
export { projectContextForPrompt } from "./projectContext.ts";
export type { EnvironmentContext } from "./templates/environment.ts";
