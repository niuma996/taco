/**
 * NamedTool — minimal structural tool type for prompt builders in own module so toolSummary and buildSystemPrompt share type without import cycle.
 * taco metadata typed inline (not imported from ../tools/index.ts) to keep prompts/ dependency graph a tree; canonical metadata source stays by tool factories.
 */

export interface NamedTool {
    readonly name: string;
    readonly taco?: {
        readonly promptSummary?: string;
        readonly mutates?: boolean;
        readonly destructive?: boolean;
        readonly awaitsUser?: boolean;
    };
}
