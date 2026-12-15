import type { ParsedShellCommand, ParsedShellNode, ShellLanguage } from "./shellParser.ts";

const MAX_CMD_LENGTH = 131_072;

const CMD_UNSUPPORTED_BUILTINS = new Set([
    "cd",
    "chdir",
    "pushd",
    "popd",
    "call",
    "if",
    "for",
    "rem",
]);

function incomplete(reason: string, language: ShellLanguage): ParsedShellCommand {
    return { language, nodes: [], operators: [], complete: false, reason };
}

function tokenizeSegment(segment: string): string[] {
    const tokens: string[] = [];
    let current = "";
    let started = false;
    let quoted = false;
    for (let i = 0; i < segment.length; i++) {
        const ch = segment[i] ?? "";
        if (ch === '"') {
            quoted = !quoted;
            started = true;
            continue;
        }
        if (!quoted && /\s/.test(ch)) {
            if (started) {
                tokens.push(current);
                current = "";
                started = false;
            }
            continue;
        }
        current += ch;
        started = true;
    }
    if (started) tokens.push(current);
    return tokens;
}

/**
 * Parse the inner command string of a Windows `cmd /c` wrapper.
 *
 * cmd syntax diverges from bash and PowerShell: single quotes are ordinary
 * characters, `%VAR%`/`!VAR!` expand everywhere, and `^` escapes. Reusing the
 * tree-sitter parsers here could approve a command different from the one cmd
 * runs, so only a small static subset is accepted: simple commands separated
 * by `&&`, `&` or `||` with literal arguments. Anything else returns
 * `complete: false`, which the policy turns into an approval request.
 */
export function parseCmdCommand(inner: string, language: ShellLanguage): ParsedShellCommand {
    if (inner.length > MAX_CMD_LENGTH)
        return incomplete("cmd command exceeds parser length limit", language);
    if (inner.trimStart().startsWith('"'))
        return incomplete(
            "cmd command starts with a quote whose stripping depends on cmd flags",
            language,
        );

    const segments: Array<{ text: string; operator?: string }> = [];
    const operators: string[] = [];
    let quoted = false;
    let pendingOperator: string | undefined;
    let start = 0;

    const closeSegment = (end: number): boolean => {
        const text = inner.slice(start, end).trim();
        if (!text) return false;
        segments.push({ text, ...(pendingOperator ? { operator: pendingOperator } : {}) });
        return true;
    };

    for (let i = 0; i < inner.length; i++) {
        const ch = inner[i] ?? "";
        if (ch === "%" || ch === "!" || ch === "^" || ch === "\n" || ch === "\r")
            return incomplete("cmd command contains dynamic or unsupported syntax", language);
        if (ch === '"') {
            if (i > 0 && inner[i - 1] === "\\")
                return incomplete("cmd command contains an escaped quote", language);
            quoted = !quoted;
            continue;
        }
        if (quoted) continue;
        if (ch === "," || ch === ";")
            return incomplete("cmd token delimiter is not supported", language);
        let operator: string | undefined;
        let width = 1;
        if (ch === "&") {
            if (inner[i + 1] === "&") {
                operator = "&&";
                width = 2;
            } else {
                operator = "&";
            }
        } else if (ch === "|") {
            if (inner[i + 1] === "|") {
                operator = "||";
                width = 2;
            } else {
                return incomplete("cmd pipes are not supported", language);
            }
        } else if (ch === "<" || ch === ">" || ch === "(" || ch === ")") {
            return incomplete("cmd redirection or grouping is not supported", language);
        }
        if (!operator) continue;
        if (!closeSegment(i))
            return incomplete("cmd command has an empty command segment", language);
        operators.push(operator);
        pendingOperator = operator;
        i += width - 1;
        start = i + 1;
    }
    if (quoted) return incomplete("cmd command has an unterminated quote", language);
    if (!closeSegment(inner.length))
        return incomplete("cmd command has an empty command segment", language);

    const nodes: ParsedShellNode[] = [];
    for (const segment of segments) {
        if (segment.text.startsWith("@"))
            return incomplete("cmd command prefix is not supported", language);
        const argv = tokenizeSegment(segment.text);
        const firstToken = argv[0] ?? "";
        if (!firstToken) return incomplete("cmd command has an empty command segment", language);
        if (firstToken.startsWith("@"))
            return incomplete("cmd command prefix is not supported", language);
        if (/[=/]/.test(firstToken))
            return incomplete("cmd command delimiter is not supported", language);
        const first = firstToken.toLowerCase();
        if (
            CMD_UNSUPPORTED_BUILTINS.has(first) ||
            /^[a-z]:$/i.test(first) ||
            first.startsWith(":")
        ) {
            return incomplete("cmd builtin is not supported", language);
        }
        nodes.push({
            text: segment.text,
            kind: "command",
            argv,
            argumentKinds: argv.map(() => "literal"),
            args: argv.slice(1),
            start: 0,
            end: 0,
            ...(segment.operator ? { operator: segment.operator } : {}),
        });
    }
    return { language, nodes, operators, complete: true };
}
