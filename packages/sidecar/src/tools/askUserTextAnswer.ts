/**
 * IM text fallback for askUser: formats a pending question card as chat text and
 * maps a free-text reply back to askUser answers (option labels where clear,
 * the user's own words otherwise).
 */

import type { AskUserQuestion } from "@taco-ai/protocol";

export function formatAskUserImMessage(questions: readonly AskUserQuestion[]): string {
    const lines = [
        questions.length === 1
            ? "A question needs your input — reply with an option number, option text, or your own answer:"
            : `We need your input on ${questions.length} questions — reply line by line, or with your own answers:`,
    ];
    questions.forEach((q, i) => {
        lines.push("", `${i + 1}. ${q.question}${q.multiSelect ? " (multi-select)" : ""}`);
        q.options.forEach((opt) => {
            lines.push(`   - ${opt.label}${opt.description ? `: ${opt.description}` : ""}`);
        });
    });
    lines.push("", "Reply directly in this chat when you're ready.");
    return lines.join("\n");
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
