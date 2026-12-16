import { existsSync, lstatSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type {
    CommandEvaluation,
    CommandPermissionConfig,
    CommandPermissionRule,
} from "@taco-ai/protocol";
import type { ImCommandPolicy } from "../channels/imWorkspacePolicy.ts";
import { parseCmdCommand } from "./cmdParser.ts";
import { cmdExecution, executableName, nestedExecution } from "./commandExecution.ts";
import {
    canonical,
    isCommandRunner,
    isStrictReadOnly,
    MANUAL_SAFE,
    nodeRisk,
    normalize,
    PRIVILEGE_ESCAPE,
    RISK_FLOOR,
    RISK_ORDER,
    stripSafeGitGlobals,
    withoutGitGlobals,
} from "./commandRisk.ts";
import { isReadOnlyLsPathGlob } from "./lsPathGlobs.ts";
import type { ParsedShellCommand, ParsedShellNode, ShellLanguage } from "./shellParser.ts";
import { parseShellCommand } from "./shellParser.ts";
import {
    isShellWrapperCommand,
    matchWildcardPattern,
    parsePermissionRule,
    stripWindowsExecutableExtension,
} from "./shellRuleMatching.ts";
import { isReadOnlyWcPathGlob } from "./wcPathGlobs.ts";

export { isStrictReadOnly };

/**
 * Persistent approvals store the verbatim command, so only an exact rule may
 * allow a compound command as a whole. Compared without whitespace collapsing:
 * `ls\nrm foo` must not equal the single command `ls rm foo`.
 */
function exactCommandRule(
    command: string,
    rules: readonly CommandPermissionRule[],
): CommandPermissionRule | undefined {
    const trimmed = command.trim();
    return rules.find((rule) => rule.trim() === trimmed);
}

function withWindowsAlias(value: string, enabled: boolean): string[] {
    if (!enabled) return [value];
    const alias = stripWindowsExecutableExtension(value);
    return alias ? [value, alias] : [value];
}

function matchingRule(
    command: string,
    rules: readonly CommandPermissionRule[],
    allowWrapper = false,
    windowsAliases = false,
): CommandPermissionRule | undefined {
    const normalized = normalize(command);
    if (!allowWrapper && isShellWrapperCommand(normalized.split(" ")[0] ?? "")) return undefined;
    const commandVariants = withWindowsAlias(normalized, windowsAliases);
    return rules.find((rule) => {
        const ruleVariants = withWindowsAlias(rule, windowsAliases);
        for (const ruleVariant of ruleVariants) {
            const parsed = parsePermissionRule(ruleVariant);
            for (const candidate of commandVariants) {
                const matched =
                    parsed.type === "exact"
                        ? candidate === normalize(parsed.command)
                        : matchWildcardPattern(parsed.pattern, candidate);
                if (matched) return true;
            }
        }
        return false;
    });
}

export interface CommandEvaluationContext {
    cwd?: string;
    allowedRoots?: readonly string[];
    language?: ShellLanguage;
    /** IM callers retain the existing dynamic-syntax approval boundary. */
    allowPathGlobs?: boolean;
}

function canonicalizeTargetPath(target: string, cwd: string): string | undefined {
    let expanded = target;
    if (expanded === "~") {
        expanded = homedir();
    } else if (expanded.startsWith("~/") || expanded.startsWith("~\\")) {
        expanded = resolve(homedir(), expanded.slice(2));
    } else if (expanded.startsWith("file://")) {
        try {
            expanded = fileURLToPath(expanded);
        } catch {
            return undefined;
        }
    }
    const absolute = resolve(cwd, expanded);
    try {
        return realpathSync(absolute);
    } catch {
        // Target may not exist yet; resolve the nearest existing ancestor so symlinks
        // in parent directories cannot disguise an out-of-root destination.
        let probe = absolute;
        const tail: string[] = [];
        while (true) {
            const parent = dirname(probe);
            if (parent === probe) return absolute;
            tail.unshift(probe.slice(parent.length + (parent.endsWith(sep) ? 0 : 1)));
            probe = parent;
            if (existsSync(probe)) {
                try {
                    return resolve(realpathSync(probe), ...tail);
                } catch {
                    return absolute;
                }
            }
        }
    }
}

function isWithinCanonicalRoots(candidate: string, canonicalRoots: readonly string[]): boolean {
    return canonicalRoots.some((root) => {
        const rel = relative(root, candidate);
        return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
    });
}

function extractPathCandidate(token: string): string | undefined {
    if (!token) return undefined;
    if (token.startsWith("--")) {
        const eq = token.indexOf("=");
        if (eq < 0) return undefined;
        return token.slice(eq + 1);
    }
    if (token.startsWith("-")) {
        // Short option with attached path value, e.g. `-f/etc/passwd` or `-C~/repo`
        const match = /^-[A-Za-z](.+)$/.exec(token);
        if (!match) return undefined;
        const val = match[1] ?? "";
        if (
            isAbsolute(val) ||
            val === "~" ||
            val.startsWith("~/") ||
            val.startsWith("~\\") ||
            val.startsWith("file://") ||
            /(?:^|[/\\])\.\.(?:[/\\]|$)/.test(val)
        ) {
            return val;
        }
        return undefined;
    }
    return token;
}

function tokenMayEscapeRoots(token: string, cwd: string): boolean {
    if (
        isAbsolute(token) ||
        token === "~" ||
        token.startsWith("~/") ||
        token.startsWith("~\\") ||
        token.startsWith("file://") ||
        token === ".." ||
        /(?:^|[/\\])\.\.(?:[/\\]|$)/.test(token)
    ) {
        return true;
    }
    // Also check existing relative paths so a symlink inside the workspace pointing
    // outside allowedRoots cannot be read in read-only mode.
    try {
        lstatSync(resolve(cwd, token));
        return true;
    } catch {
        return false;
    }
}

function areReadOnlyArgsWithinRoots(
    node: ParsedShellNode,
    cwds: readonly string[],
    roots: readonly string[],
): boolean {
    if (roots.length === 0) return true;
    const canonicalRoots = roots.map((r) => {
        try {
            return realpathSync(r);
        } catch {
            return resolve(r);
        }
    });
    for (const rawArg of node.argv.slice(1)) {
        const candidate = extractPathCandidate(rawArg);
        if (!candidate) continue;
        for (const cwd of cwds) {
            if (!tokenMayEscapeRoots(candidate, cwd)) continue;
            const resolved = canonicalizeTargetPath(candidate, cwd);
            if (!resolved || !isWithinCanonicalRoots(resolved, canonicalRoots)) {
                return false;
            }
        }
    }
    return true;
}

function authorizedDirectory(
    target: string,
    cwd: string,
    roots: readonly string[],
): string | undefined {
    try {
        // Canonicalize the target before later relative changes: symlinks must
        // not turn a lexically contained path into an external working directory.
        const absolute = realpathSync(resolve(cwd, target));
        if (!statSync(absolute).isDirectory()) return undefined;
        return roots.some((root) => {
            const rel = relative(realpathSync(root), absolute);
            return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
        })
            ? absolute
            : undefined;
    } catch {
        return undefined;
    }
}

const SENSITIVE_CMD_ENV_VARS: ReadonlySet<string> = new Set([
    "PATH",
    "PATHEXT",
    "COMSPEC",
    "NODE_OPTIONS",
    "NODE_PATH",
    "RUBYOPT",
    "PERL5OPT",
    "JAVA_TOOL_OPTIONS",
    "CLASSPATH",
    "EDITOR",
    "VISUAL",
    "PAGER",
    "BASH_ENV",
    "ENV",
    "PSMODULEPATH",
    "PROMPT",
    "SHELL",
    "HOME",
    "USERPROFILE",
    "APPDATA",
    "LOCALAPPDATA",
    "TEMP",
    "TMP",
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "ALL_PROXY",
    "NO_PROXY",
    "SSL_CERT_FILE",
    "SSL_CERT_DIR",
    "NODE_EXTRA_CA_CERTS",
]);

function isSensitiveCmdEnvVar(name: string): boolean {
    const upper = name.toUpperCase();
    return (
        SENSITIVE_CMD_ENV_VARS.has(upper) ||
        upper.startsWith("GIT_") ||
        upper.startsWith("PYTHON") ||
        upper.startsWith("LD_") ||
        upper.startsWith("DYLD_") ||
        upper.endsWith("_PROXY")
    );
}

/** A literal cmd `set NAME=VALUE` segment parsed inside a cmd wrapper. */
function isCmdEnvAssignment(node: ParsedShellNode): boolean {
    if ((node.argv[0]?.toLowerCase() ?? "") !== "set" || node.argv.length < 2) return false;
    const match = /^([A-Za-z_][A-Za-z0-9_]*)=/.exec(node.argv.slice(1).join(" "));
    return match !== null && !isSensitiveCmdEnvVar(match[1] ?? "");
}

const behaviorRank = { allow: 0, ask: 1, deny: 2 };
function aggregate(values: CommandEvaluation[]): CommandEvaluation {
    const highest = values.reduce((a, b) =>
        behaviorRank[b.behavior] > behaviorRank[a.behavior] ||
        (behaviorRank[b.behavior] === behaviorRank[a.behavior] && b.matchedList === "deny")
            ? b
            : a,
    );
    const risk = values.reduce(
        (a, b) => (RISK_ORDER[b.risk] > RISK_ORDER[a] ? b.risk : a),
        highest.risk,
    );
    return {
        ...highest,
        risk,
        ...(values.some((v) => v.persistentAllowed === false) ? { persistentAllowed: false } : {}),
    };
}

function evaluateCmdWrapper(
    node: ParsedShellNode,
    cmdWrapper: { command?: string; complete: boolean },
    language: ShellLanguage,
    config: CommandPermissionConfig,
    context: CommandEvaluationContext,
    readOnly: boolean,
    depth: number,
    denied: CommandPermissionRule | undefined,
    risk: Pick<CommandEvaluation, "risk" | "reason">,
): CommandEvaluation | undefined {
    const fullAccess = !readOnly && config.mode === "full";
    const fail = (behavior: CommandEvaluation["behavior"], reason: string): CommandEvaluation => ({
        behavior,
        ...risk,
        reason,
        triggeringCommand: node.text,
        persistentAllowed: false,
    });
    const fullAllow = (): CommandEvaluation => ({
        behavior: "allow",
        ...risk,
        reason: "allowed by full access mode",
        triggeringCommand: node.text,
        source: "mode",
    });
    const denyOutcome = (): CommandEvaluation | undefined =>
        readOnly
            ? {
                  behavior: "deny",
                  ...risk,
                  reason: "command matched deny list",
                  triggeringCommand: node.text,
                  source: "rule",
                  matchedList: "deny",
                  matchedRule: denied,
              }
            : undefined;
    if (!cmdWrapper.complete || !cmdWrapper.command) {
        if (denied) return denyOutcome();
        return fullAccess
            ? fullAllow()
            : fail(readOnly ? "deny" : "ask", "cmd wrapper options cannot be analyzed");
    }
    if (depth >= 8) {
        if (denied) return denyOutcome();
        return fullAccess
            ? fullAllow()
            : fail(readOnly ? "deny" : "ask", "nested execution exceeds analysis limit");
    }
    const innerParsed = parseCmdCommand(cmdWrapper.command, language);
    if (!innerParsed.complete || !innerParsed.nodes.length) {
        if (denied) return denyOutcome();
        return fullAccess
            ? fullAllow()
            : fail(
                  readOnly ? "deny" : "ask",
                  innerParsed.reason ?? "cmd command could not be parsed",
              );
    }
    const innerResult = evaluateParsed(cmdWrapper.command, config, context, readOnly, depth + 1, {
        cmdShell: true,
        parsed: innerParsed,
    });
    if (denied) {
        // Never let an outer deny `ask` mask an inner hard refusal (`privilegeEscape`).
        if (innerResult.behavior === "deny") {
            return { ...innerResult, triggeringCommand: node.text, persistentAllowed: false };
        }
        return denyOutcome();
    }
    if (innerResult.behavior === "allow") {
        return {
            behavior: "allow",
            risk: innerResult.risk,
            reason: innerResult.reason,
            triggeringCommand: node.text,
            ...(innerResult.source ? { source: innerResult.source } : {}),
            ...(innerResult.matchedList ? { matchedList: innerResult.matchedList } : {}),
            ...(innerResult.matchedRule ? { matchedRule: innerResult.matchedRule } : {}),
        };
    }
    if (
        fullAccess &&
        innerResult.behavior !== "deny" &&
        !(innerResult.matchedList === "deny" && innerResult.source === "rule")
    ) {
        return fullAllow();
    }
    return {
        ...innerResult,
        triggeringCommand: node.text,
        persistentAllowed: false,
    };
}

/** All callers share AST traversal; readonly callers never consult mode or rules. */
function evaluateParsed(
    command: string,
    config: CommandPermissionConfig,
    context: CommandEvaluationContext = {},
    readOnly = false,
    depth = 0,
    options: { cmdShell?: boolean; parsed?: ParsedShellCommand } = {},
): CommandEvaluation {
    const fullAccess = !readOnly && config.mode === "full";
    const allowPathGlobs =
        depth === 0 && !readOnly && config.mode === "auto" && context.allowPathGlobs !== false;
    const parsed =
        options.parsed ?? parseShellCommand(command, context.language, { allowPathGlobs });
    const values: CommandEvaluation[] = [];
    const roots = [
        ...(context.cwd ? [context.cwd] : []),
        ...(context.allowedRoots ?? []),
        ...(readOnly ? [] : (config.allowedDirectories ?? [])),
    ];
    let cwds = [context.cwd ?? process.cwd()];
    let successfulCd: string[] | undefined;
    const allowRules = config.allow ?? [];
    // PowerShell and cmd wrapper evaluations follow Windows resolution: a bare
    // rule name also matches the tool invoked with .exe/.cmd/.bat/.ps1.
    const windowsAliases = parsed.language === "powershell" || options.cmdShell === true;
    const wholeDeny = matchingRule(command, config.deny ?? [], true, windowsAliases);
    // Wildcard allow rules match per command only: `*` would otherwise span
    // `&&`, `;` and newlines and approve unrelated trailing commands.
    const wholeAllow = exactCommandRule(command, allowRules);
    for (const [index, node] of parsed.nodes.entries()) {
        const text = canonical(node);
        const executableText = [executableName(node.argv[0] ?? ""), ...node.argv.slice(1)].join(
            " ",
        );
        const gitStripped = withoutGitGlobals([
            executableName(node.argv[0] ?? ""),
            ...node.argv.slice(1),
        ]).join(" ");
        const risk = nodeRisk(node, parsed.language);
        const result = (
            behavior: CommandEvaluation["behavior"],
            reason: string,
            extra: Partial<CommandEvaluation> = {},
        ): CommandEvaluation => ({
            behavior,
            ...risk,
            reason,
            triggeringCommand: node.text,
            ...extra,
        });
        const pushFullAllow = (): void => {
            if (!denied) {
                values.push(result("allow", "allowed by full access mode", { source: "mode" }));
            }
        };
        // Evaluate every node before reducing, including commands nested in
        // unsupported syntax, so an earlier ask never masks a hard refusal.
        if (risk.risk === "privilegeEscape") {
            values.push(result("deny", risk.reason));
            continue;
        }
        const denied =
            wholeDeny ??
            matchingRule(text, config.deny ?? [], true, windowsAliases) ??
            matchingRule(executableText, config.deny ?? [], true, windowsAliases) ??
            matchingRule(gitStripped, config.deny ?? [], true, windowsAliases);
        if (!readOnly && denied)
            values.push(
                result("ask", "command matched deny list", {
                    source: "rule",
                    matchedList: "deny",
                    matchedRule: denied,
                }),
            );
        // A runner's inner command is opaque, so only an exact persisted
        // approval of that very command lets it through (unless fullAccess).
        if (
            node.kind === "command" &&
            !node.dynamic &&
            !isShellWrapperCommand(executableName(node.argv[0] ?? "")) &&
            (isCommandRunner(node.argv) ||
                nestedExecution(node.argv).opaque ||
                /[\\/]/.test(node.argv[0] ?? "")) &&
            (!RISK_FLOOR.has(risk.risk) || fullAccess)
        ) {
            const execution = nestedExecution(node.argv);
            if (execution.complete === false) {
                if (fullAccess) {
                    pushFullAllow();
                    continue;
                }
                values.push(
                    result(readOnly ? "deny" : "ask", "execution options cannot be analyzed", {
                        persistentAllowed: false,
                    }),
                );
                continue;
            }
            const inner = execution.command;
            if (depth >= 8) {
                if (fullAccess) {
                    pushFullAllow();
                    continue;
                }
                values.push(
                    result(readOnly ? "deny" : "ask", "nested execution exceeds analysis limit", {
                        persistentAllowed: false,
                    }),
                );
                continue;
            }
            if (inner && depth < 8) {
                const innerResult = evaluateParsed(inner, config, context, readOnly, depth + 1);
                const innerRuleDeny =
                    innerResult.matchedList === "deny" && innerResult.source === "rule";
                if (
                    innerResult.behavior === "deny" ||
                    innerRuleDeny ||
                    (!fullAccess &&
                        (innerResult.matchedList === "deny" ||
                            innerResult.persistentAllowed === false))
                ) {
                    values.push({ ...innerResult, triggeringCommand: node.text });
                    continue;
                }
            }
            if (fullAccess) {
                pushFullAllow();
                continue;
            }
            const exact = exactCommandRule(node.text, allowRules) ?? wholeAllow;
            values.push(
                exact
                    ? result("allow", "command matched allow list", {
                          source: "rule",
                          matchedList: "allow",
                          matchedRule: exact,
                      })
                    : result(readOnly ? "deny" : "ask", "command runs another command"),
            );
            continue;
        }
        const cmdWrapper =
            node.kind === "command" && !node.dynamic && !node.redirects
                ? cmdExecution(node.argv)
                : undefined;
        if (cmdWrapper) {
            const evaluated = evaluateCmdWrapper(
                node,
                cmdWrapper,
                parsed.language,
                config,
                context,
                readOnly,
                depth,
                denied,
                risk,
            );
            if (evaluated) values.push(evaluated);
            continue;
        }
        if (
            node.kind === "unknown" ||
            node.dynamic ||
            isShellWrapperCommand(executableName(node.argv[0] ?? ""))
        ) {
            if (fullAccess) {
                pushFullAllow();
                continue;
            }
            if (
                allowPathGlobs &&
                parsed.language === "bash" &&
                !config.deny?.length &&
                (isReadOnlyLsPathGlob(node) ||
                    (parsed.nodes.length === 1 && isReadOnlyWcPathGlob(node)))
            ) {
                values.push(
                    result("allow", "recognized read-only path glob", {
                        source: "mode",
                        risk: "readOnly",
                    }),
                );
                continue;
            }
            const reason = node.argumentKinds.includes("substitution")
                ? "command substitution requires approval"
                : node.argumentKinds.includes("variable")
                  ? "variable expansion cannot be determined statically"
                  : node.argumentKinds.includes("glob")
                    ? "path glob is outside the supported read-only ls or wc forms"
                    : "unsupported or dynamic shell command";
            values.push(
                result(readOnly ? "deny" : "ask", reason, {
                    persistentAllowed: false,
                }),
            );
            continue;
        }
        if (successfulCd && node.operator === "&&") cwds = successfulCd;
        successfulCd = undefined;
        if (node.kind === "cd") {
            const piped = node.operator === "|" || parsed.nodes[index + 1]?.operator === "|";
            const target = node.cwd;
            const destinations = target
                ? cwds.map((cwd) => authorizedDirectory(target, cwd, roots))
                : [];
            const safe =
                !piped &&
                destinations.length > 0 &&
                destinations.every((path) => path !== undefined);
            if (!safe) {
                if (fullAccess) {
                    pushFullAllow();
                    continue;
                }
                values.push(
                    result(
                        readOnly ? "deny" : "ask",
                        "directory change cannot be proven inside authorized directories",
                        { persistentAllowed: false },
                    ),
                );
                continue;
            }
            successfulCd = destinations as string[];
            // A successful `cd` changes the process cwd for the following
            // sequential command; retaining the old alternatives would let a
            // later relative `cd` resolve from the wrong branch.
            cwds = [...new Set(successfulCd)];
            values.push(
                result("allow", "authorized directory change", {
                    risk: "readOnly",
                    source: "mode",
                }),
            );
            continue;
        }
        if (!readOnly && !denied && options.cmdShell && isCmdEnvAssignment(node)) {
            values.push(
                result("allow", "cmd environment assignment", {
                    risk: "readOnly",
                    source: "mode",
                }),
            );
            continue;
        }
        const strict = !node.redirects && isStrictReadOnly(text);
        if (readOnly) {
            if (!strict) {
                values.push(
                    result("deny", "read-only execution refuses mutating commands", {
                        risk: risk.risk,
                    }),
                );
                continue;
            }
            if (!areReadOnlyArgsWithinRoots(node, cwds, roots)) {
                values.push(
                    result("deny", "read-only command accesses a path outside authorized roots", {
                        risk: "readOnly",
                        persistentAllowed: false,
                    }),
                );
                continue;
            }
            values.push(
                result("allow", "recognized read-only command", {
                    risk: "readOnly",
                }),
            );
            continue;
        }
        if (denied) continue;
        // Built-in denylist: the pre-allowlist safety floor. No rule or mode
        // except full access overrides it, and its approvals stay once-only via matchedList.
        if (!fullAccess && RISK_FLOOR.has(risk.risk)) {
            values.push(result("ask", risk.reason, { source: "mode", matchedList: "deny" }));
            continue;
        }
        const allowed = matchingRule(text, allowRules, false, windowsAliases) ?? wholeAllow;
        if (allowed) {
            values.push(
                result("allow", "command matched allow list", {
                    source: "rule",
                    matchedList: "allow",
                    matchedRule: allowed,
                }),
            );
            continue;
        }
        if (
            strict &&
            (config.mode === "auto" ||
                config.mode === "full" ||
                MANUAL_SAFE.test(stripSafeGitGlobals(text)))
        ) {
            values.push(
                result("allow", "recognized read-only command", {
                    source: "mode",
                    risk: "readOnly",
                }),
            );
            continue;
        }
        if (config.mode === "ask" && (node.redirects || (risk.risk === "readOnly" && !strict))) {
            values.push(
                result("ask", "read-only command has unsafe arguments", { source: "mode" }),
            );
            continue;
        }
        values.push(
            result(
                config.mode === "auto" || config.mode === "full" ? "allow" : "ask",
                fullAccess ? "allowed by full access mode" : risk.reason,
                { source: "mode" },
            ),
        );
    }
    if (!parsed.complete || !parsed.nodes.length) {
        if (fullAccess) {
            values.push(
                wholeDeny
                    ? {
                          behavior: "ask",
                          risk: "workspaceWrite",
                          reason: "command matched deny list",
                          source: "rule",
                          matchedList: "deny",
                          matchedRule: wholeDeny,
                          triggeringCommand: command,
                      }
                    : {
                          behavior: "allow",
                          risk: "workspaceWrite",
                          reason: "allowed by full access mode",
                          source: "mode",
                          triggeringCommand: command,
                      },
            );
        } else {
            values.push({
                behavior: readOnly ? "deny" : "ask",
                risk: "workspaceWrite",
                reason: parsed.reason ?? "command could not be parsed",
                persistentAllowed: false,
            });
        }
    }
    return aggregate(values);
}

export function evaluateCommand(
    command: string,
    config: CommandPermissionConfig,
    context?: CommandEvaluationContext,
): CommandEvaluation {
    // Preserve the hard privilege boundary even when the parser marks an
    // enclosing substitution or unsupported construct as incomplete.
    const privilege = PRIVILEGE_ESCAPE.find(([pattern]) => pattern.test(command));
    if (privilege)
        return {
            behavior: "deny",
            risk: "privilegeEscape",
            reason: privilege[1],
            triggeringCommand: command,
        };
    return evaluateParsed(command, config, context);
}
export function evaluateReadOnlyCommand(
    command: string,
    context?: CommandEvaluationContext,
): CommandEvaluation {
    return evaluateParsed(command, { mode: "ask", allow: [], deny: [] }, context, true);
}

/**
 * IM channels use the same manual/automatic semantics as the global policy.
 * The channel mode replaces the global mode; channel allow/deny rules are
 * appended to the global lists, so a channel can only add rules.
 */
export function evaluateCommandForImWorkspace(
    command: string,
    config: CommandPermissionConfig,
    policy: ImCommandPolicy,
    context?: CommandEvaluationContext,
): CommandEvaluation {
    return evaluateCommand(
        command,
        {
            ...config,
            mode: policy.mode,
            allow: [...(config.allow ?? []), ...(policy.allow ?? [])],
            deny: [...(config.deny ?? []), ...(policy.deny ?? [])],
        },
        { ...context, allowPathGlobs: false },
    );
}
