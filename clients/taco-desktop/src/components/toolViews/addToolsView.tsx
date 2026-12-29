import { useT } from "../../i18n/useI18n";
import type { UiToolCall } from "../../lib/chat/chatUtils";
import { type ToolViewProps, type ToolViewTone, toolViews } from "./registry";

interface AddToolsDetailsView {
    added: string[];
    skipped: string[];
    issueNames: string[];
}

function stringArray(value: unknown): string[] {
    return Array.isArray(value) ? value.filter((x): x is string => typeof x === "string") : [];
}

function namedEntries(value: unknown): string[] {
    if (!Array.isArray(value)) return [];
    const out: string[] = [];
    for (const item of value) {
        const name = (item as { name?: unknown } | null)?.name;
        if (typeof name === "string" && name.length > 0) out.push(name);
    }
    return out;
}

function readAddToolsDetails(details: unknown): AddToolsDetailsView | undefined {
    if (!details || typeof details !== "object") return undefined;
    const d = details as Record<string, unknown>;
    const added = stringArray(d.added);
    const skipped = stringArray(d.skipped);
    const issues = [
        ...stringArray(d.unknown),
        ...namedEntries(d.failed),
        ...namedEntries(d.blocked),
    ];
    return { added, skipped, issueNames: [...new Set(issues)] };
}

// addTools reports unknown/failed/blocked names inside details while the harness call itself succeeds (status "ok").
function addToolsTone(tool: UiToolCall): ToolViewTone {
    if (tool.status !== "ok") return "default";
    const d = readAddToolsDetails(tool.details);
    if (!d || d.issueNames.length === 0) return "default";
    return d.added.length + d.skipped.length === 0 ? "danger" : "warning";
}

function requestedNames(tool: UiToolCall): string[] {
    const raw = (tool.args as { toolNames?: unknown } | undefined)?.toolNames;
    if (typeof raw !== "string") return [];
    return raw
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
}

function AddToolsInlineView({ tool }: ToolViewProps) {
    const { t } = useT();
    const requested = requestedNames(tool);
    if (tool.status === "running") {
        return (
            <span className="tool-inline-addtools">
                {requested.length > 0
                    ? t("activity.addToolsRunning", { names: requested.join(", ") })
                    : tool.name}
            </span>
        );
    }

    const d = readAddToolsDetails(tool.details);
    if (!d || d.issueNames.length === 0) {
        const names =
            requested.join(", ") || [...(d?.added ?? []), ...(d?.skipped ?? [])].join(", ");
        const text = names
            ? t("activity.addToolsLoaded", { names })
            : (tool.resultText ?? tool.name);
        return (
            <span className="tool-inline-addtools" title={text}>
                {text}
            </span>
        );
    }

    const failedNames = d.issueNames.join(", ");
    const okCount = d.added.length + d.skipped.length;
    const text =
        okCount === 0
            ? t("activity.addToolsAllFailed", { names: failedNames })
            : t("activity.addToolsPartial", { names: failedNames });
    return (
        <span className="tool-inline-addtools" title={text}>
            {text}
        </span>
    );
}

toolViews.addTools = { presentation: "inline", body: AddToolsInlineView, tone: addToolsTone };
