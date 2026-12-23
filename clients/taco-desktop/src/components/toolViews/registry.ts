/**
 * Tool views registry — maps tool names to per-region overrides of the standard card.
 * Card regions: status icon and tool name fixed on ToolCardShell (scan anchors — keep fixed unless a second consumer needs them); summary from spec.summary or default field digest; body from spec.body or ToolCardBody raw result text.
 * Registration is a side effect of importing toolViews/* modules. Missing entry or omitted region falls back to default, so partial overrides are normal.
 */

import type { ReactNode } from "react";
import type { UiToolCall } from "../../lib/chat/chatUtils";

export interface ToolViewProps {
    tool: UiToolCall;
}

/** Body region. null renders no body — the head still carries name / status / summary. */
type ToolView = (props: ToolViewProps) => React.ReactElement | null;

/**
 * Summary region — one-line input digest beside tool name; return null to suppress when body already shows the same inputs.
 * Typed as a plain function type (not a component) so calling hooks inside a summary is a type error; renders inside head's existing span.
 */
type ToolSummary = (tool: UiToolCall) => ReactNode;

/**
 * Per-region overrides for one tool. Every field is optional — declare only the
 * regions that differ from the default card.
 */
export interface ToolViewSpec {
    summary?: ToolSummary;
    body?: ToolView;
}

/** tool name → region overrides. Unregistered tools use every default. */
export const toolViews: Record<string, ToolViewSpec> = {};

/** Lookup — miss returns undefined and every region falls back to its default. */
export function resolveToolView(name: string): ToolViewSpec | undefined {
    return toolViews[name];
}
