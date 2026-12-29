/**
 * todoWrite / taskCreate / taskUpdate inline views — progress counts and task
 * status as one plain line instead of raw JSON. taskCreate flags an active-list
 * refusal (status ok, details.listId null) as warning.
 */

import { useT } from "../../i18n/useI18n";
import type { UiToolCall } from "../../lib/chat/chatUtils";
import { fallbackInlineText, truncate } from "./_util";
import { type ToolViewProps, type ToolViewTone, toolViews } from "./registry";

interface TodoItem {
    content?: unknown;
    status?: unknown;
}

/** Items with a usable content string; anything malformed is skipped. */
function extractItems(value: unknown): TodoItem[] {
    if (!Array.isArray(value)) return [];
    return value.filter((x): x is TodoItem => Boolean(x) && typeof x === "object");
}

/**
 * `2/5 · <in-progress item>` — done count over total, then what is being worked
 * on. The in-progress content is the model's own text, already in the user's
 * language.
 */
function summarizeTodos(items: TodoItem[]): string {
    if (items.length === 0) return "";
    const done = items.filter((x) => x.status === "completed" || x.status === "failed").length;
    const progress = `${done}/${items.length}`;
    const active = items.find((x) => x.status === "in_progress");
    const label = typeof active?.content === "string" ? active.content : "";
    return label === "" ? progress : `${progress} · ${truncate(label, 60)}`;
}

function summarizeTodoWrite(tool: UiToolCall): string {
    const args = (tool.args ?? {}) as { todos?: unknown };
    return summarizeTodos(extractItems(args.todos));
}

/** `listName · 0/3` — the list being created, then its initial progress. */
function summarizeTaskCreate(tool: UiToolCall): string {
    const args = (tool.args ?? {}) as { listName?: unknown; tasks?: unknown };
    const progress = summarizeTodos(extractItems(args.tasks));
    const name = typeof args.listName === "string" ? truncate(args.listName, 40) : "";
    if (name === "") return progress;
    return progress === "" ? name : `${name} · ${progress}`;
}

/**
 * `<taskId> · completed` — the status is a schema literal, shown verbatim
 * rather than translated: it is the same value the model wrote.
 */
function summarizeTaskUpdate(tool: UiToolCall): string {
    const args = (tool.args ?? {}) as { taskId?: unknown; updates?: unknown };
    const id = typeof args.taskId === "string" ? args.taskId : "";
    const updates = (args.updates ?? {}) as { status?: unknown };
    const status = typeof updates.status === "string" ? updates.status : "";
    if (id === "" && status === "") return "";
    if (status === "") return id;
    return id === "" ? status : `${id} · ${status}`;
}

function isTaskCreateBlocked(tool: UiToolCall): boolean {
    if (tool.status !== "ok") return false;
    const details = tool.details as { listId?: unknown } | undefined;
    return Boolean(details && typeof details === "object" && details.listId === null);
}

function taskCreateTone(tool: UiToolCall): ToolViewTone {
    return isTaskCreateBlocked(tool) ? "warning" : "default";
}

function TodoWriteInlineView({ tool }: ToolViewProps) {
    const { t } = useT();
    const summary = summarizeTodoWrite(tool);
    const text = summary ? t("activity.todoProgress", { summary }) : fallbackInlineText(tool);
    return <span title={text}>{text}</span>;
}

function TaskCreateInlineView({ tool }: ToolViewProps) {
    const { t } = useT();
    if (isTaskCreateBlocked(tool)) {
        const text = t("activity.taskCreateBlocked");
        return <span title={text}>{text}</span>;
    }
    const summary = summarizeTaskCreate(tool);
    if (summary === "") {
        const fallback = fallbackInlineText(tool);
        return <span title={fallback}>{fallback}</span>;
    }
    const text =
        tool.status === "running"
            ? t("activity.taskCreateRunning", { summary })
            : t("activity.taskCreateDone", { summary });
    return <span title={text}>{text}</span>;
}

function TaskUpdateInlineView({ tool }: ToolViewProps) {
    const { t } = useT();
    const summary = summarizeTaskUpdate(tool);
    if (summary === "") {
        const fallback = fallbackInlineText(tool);
        return <span title={fallback}>{fallback}</span>;
    }
    const text =
        tool.status === "running"
            ? t("activity.taskUpdateRunning", { summary })
            : t("activity.taskUpdateDone", { summary });
    return <span title={text}>{text}</span>;
}

toolViews.todoWrite = { presentation: "inline", body: TodoWriteInlineView };
toolViews.taskCreate = {
    presentation: "inline",
    body: TaskCreateInlineView,
    tone: taskCreateTone,
};
toolViews.taskUpdate = { presentation: "inline", body: TaskUpdateInlineView };
