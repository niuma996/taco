/**
 * IM text fallback for askUser: formats a pending question card as chat text and
 * maps a free-text reply back to askUser answers (option labels where clear,
 * the user's own words otherwise).
 */

import type { AskUserQuestion, SupportedLocale } from "@taco-ai/protocol";
import { textBlocks } from "../lib/textBlocks.ts";

export interface FormatAskUserImOptions {
    /** Explicit locale override. When omitted, CJK text selects "zh", else fallbackLocale / "en". */
    readonly locale?: SupportedLocale;
    /** Fallback locale used when the question content itself has no CJK characters. */
    readonly fallbackLocale?: SupportedLocale;
    /** Assistant prose emitted in the same turn before the askUser tool call. */
    readonly preamble?: string;
}

const CJK_RE = /[\u3400-\u9fff]/;

function hasCjk(questions: readonly AskUserQuestion[], preamble?: string): boolean {
    if (preamble && CJK_RE.test(preamble)) return true;
    return questions.some(
        (q) =>
            CJK_RE.test(q.question) ||
            CJK_RE.test(q.header) ||
            q.options.some((opt) => CJK_RE.test(opt.label) || CJK_RE.test(opt.description)),
    );
}

function resolveImAskUserLocale(
    questions: readonly AskUserQuestion[],
    options?: FormatAskUserImOptions,
): SupportedLocale {
    if (options?.locale) return options.locale;
    if (hasCjk(questions, options?.preamble)) return "zh";
    return options?.fallbackLocale ?? "en";
}

export function formatAskUserImMessage(
    questions: readonly AskUserQuestion[],
    options?: FormatAskUserImOptions,
): string {
    const locale = resolveImAskUserLocale(questions, options);
    const isZh = locale === "zh";
    const lines: string[] = [];
    const preamble = options?.preamble?.trim();
    if (preamble) {
        lines.push(preamble, "");
    }
    lines.push(
        isZh
            ? questions.length === 1
                ? "需要你确认一个问题，可直接回复序号、选项名或你的想法："
                : `需要你确认以下 ${questions.length} 个问题，可逐行回复序号、选项名或你的想法：`
            : questions.length === 1
              ? "A question needs your input — reply with an option number, option text, or your own answer:"
              : `We need your input on ${questions.length} questions — reply line by line, or with your own answers:`,
    );
    questions.forEach((q, i) => {
        const header = q.header?.trim();
        const question = q.question.trim();
        const prefix =
            header && header !== question ? (isZh ? `【${header}】` : `[${header}] `) : "";
        const multiTag = q.multiSelect ? (isZh ? "（可多选）" : " (multi-select)") : "";
        lines.push("", `${i + 1}. ${prefix}${question}${multiTag}`);
        q.options.forEach((opt) => {
            const desc = opt.description
                ? isZh
                    ? `：${opt.description}`
                    : `: ${opt.description}`
                : "";
            lines.push(`   - ${opt.label}${desc}`);
        });
    });
    lines.push(
        "",
        isZh ? "直接在此对话回复即可。" : "Reply directly in this chat when you're ready.",
    );
    return lines.join("\n");
}

interface EntryLike {
    readonly type?: string;
    readonly message?: {
        readonly role?: unknown;
        readonly content?: unknown;
    };
}

/**
 * Extract assistant text emitted alongside the `askUser` tool call identified by
 * `toolCallId`, so IM chats receive the assistant's preamble before the options.
 */
export function extractAskUserPreamble(
    entries: readonly EntryLike[],
    toolCallId: string,
): string | undefined {
    for (let i = entries.length - 1; i >= 0; i--) {
        const msg = entries[i]?.type === "message" ? entries[i]?.message : undefined;
        if (msg?.role !== "assistant" || !Array.isArray(msg.content)) continue;
        const matchesToolCall = msg.content.some(
            (block) =>
                typeof block === "object" &&
                block !== null &&
                (block as { type?: unknown }).type === "toolCall" &&
                (block as { id?: unknown }).id === toolCallId,
        );
        if (!matchesToolCall) continue;
        const text = textBlocks(msg.content).join("\n").trim();
        return text || undefined;
    }
    return undefined;
}

function optionByLabel(options: AskUserQuestion["options"], text: string): string | undefined {
    const exact = options.find((o) => o.label === text);
    if (exact) return exact.label;
    const lower = text.toLowerCase();
    return options.find((o) => o.label.toLowerCase() === lower)?.label;
}

function matchSingleValue(q: AskUserQuestion, part: string): string | undefined {
    const trimmed = part.trim();
    if (!trimmed) return undefined;
    const direct = optionByLabel(q.options, trimmed);
    if (direct) return direct;
    const indexMatch = /^#?(\d+)$/.exec(trimmed);
    if (indexMatch) return q.options[Number(indexMatch[1]) - 1]?.label;
    const stripped = trimmed.replace(/^\d+\s*[.、):：-]\s*/, "").trim();
    if (stripped && stripped !== trimmed) return optionByLabel(q.options, stripped);
    return undefined;
}

function matchQuestionPart(
    q: AskUserQuestion,
    part: string,
): { value: string | string[]; exact: boolean } {
    const trimmed = part.trim();
    const single = matchSingleValue(q, trimmed);
    if (single !== undefined) {
        return { value: q.multiSelect ? [single] : single, exact: true };
    }
    if (q.multiSelect) {
        const tokens = trimmed
            .split(/[,，、;；\n]+/)
            .map((t) => t.trim())
            .filter(Boolean);
        if (tokens.length > 0) {
            const labels = tokens.map((t) => matchSingleValue(q, t));
            if (
                labels.every((l): l is string => l !== undefined) &&
                new Set(labels).size === labels.length
            ) {
                return { value: labels, exact: true };
            }
        }
    }
    return { value: trimmed, exact: false };
}

export function mapImTextToAnswers(
    questions: readonly AskUserQuestion[],
    rawText: string,
): { answers: Record<string, string | string[]>; freeText: boolean } {
    const text = rawText.trim();
    const first = questions[0];
    if (!first) return { answers: {}, freeText: true };

    if (questions.length === 1) {
        const matched = matchQuestionPart(first, text);
        return {
            answers: { [first.question]: matched.value },
            freeText: !matched.exact,
        };
    }

    const lines = text
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);
    const assignments = new Map<number, string>();
    let nextIndex = 0;
    for (const line of lines) {
        const explicit = /^(?:#?(\d+))\s*[.、):：]\s*(.+)$/.exec(line);
        const targetIdx = explicit
            ? Number(explicit[1]) - 1
            : (() => {
                  while (nextIndex < questions.length && assignments.has(nextIndex)) nextIndex++;
                  return nextIndex;
              })();
        if (targetIdx < 0 || targetIdx >= questions.length || assignments.has(targetIdx)) continue;
        assignments.set(targetIdx, explicit ? (explicit[2]?.trim() ?? line) : line);
        if (targetIdx === nextIndex) nextIndex++;
    }

    if (assignments.size === questions.length) {
        const answers: Record<string, string | string[]> = {};
        let allExact = true;
        questions.forEach((q, i) => {
            const m = matchQuestionPart(q, assignments.get(i) ?? "");
            answers[q.question] = m.value;
            if (!m.exact) allExact = false;
        });
        return { answers, freeText: !allExact };
    }

    return { answers: { [first.question]: text }, freeText: true };
}
