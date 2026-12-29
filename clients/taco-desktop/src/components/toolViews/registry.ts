/**
 * Tool views registry — maps tool names to per-region and presentation overrides.
 * Default ("card") keeps status icon and tool name fixed in the head; "frameless" and "inline" move shared chrome (hover toolbar, status icon, inspect disclosure, error line) to ToolCardShell.
 * Registration is a side effect of importing toolViews/* modules. Omitted fields fall back to the default card.
 */

import type { ReactNode } from "react";
import type { UiToolCall } from "../../lib/chat/chatUtils";

export interface ToolViewProps {
    tool: UiToolCall;
}

/** Body region. In "inline" presentation it renders the row text; in others the card body. */
type ToolView = (props: ToolViewProps) => React.ReactElement | null;

/**
 * Summary region — one-line input digest beside tool name in "card" presentation.
 * Typed as a plain function type (not a component) so calling hooks inside a summary is a type error; renders inside head's existing span.
 */
type ToolSummary = (tool: UiToolCall) => ReactNode;

/** Outer chrome preset shared by tool views; default "card" keeps the tonal card. */
type ToolPresentation = "card" | "frameless" | "inline";

/** Status tone override for non-card presentations when tool.status is "ok" (e.g. partial batch failure). */
export type ToolViewTone = "default" | "warning" | "danger";

export interface ToolViewSpec {
    presentation?: ToolPresentation;
    summary?: ToolSummary;
    body?: ToolView;
    tone?: (tool: UiToolCall) => ToolViewTone;
}

/** tool name → region overrides. Unregistered tools use every default. */
export const toolViews: Record<string, ToolViewSpec> = {};

/** Lookup — miss returns undefined and every region falls back to its default. */
export function resolveToolView(name: string): ToolViewSpec | undefined {
    return toolViews[name];
}
