/**
 * Client-side mirror of `shellRuleMatching.validatePermissionRule` — runs in the
 * renderer before we call settingsWrite so the user sees an immediate error
 * instead of a silently dropped rule. Keep in sync with the sidecar version;
 * any new shell wrapper added there must be added here too.
 */

const SHELL_WRAPPERS = new Set([
    "bash",
    "sh",
    "zsh",
    "fish",
    "env",
    "sudo",
    "doas",
    "powershell",
    "cmd",
]);

const WINDOWS_EXECUTABLE_EXTENSIONS = [".exe", ".cmd", ".bat", ".ps1"] as const;

function stripWindowsExecutableExtension(token: string): string {
    const ext = WINDOWS_EXECUTABLE_EXTENSIONS.find((candidate) => token.endsWith(candidate));
    if (!ext) return token;
    const stem = token.slice(0, -ext.length);
    return stem && !stem.endsWith("/") && !stem.endsWith("\\") ? stem : token;
}

export type ClientRuleValidation =
    | { valid: true; canonical: string }
    | { valid: false; reason: ClientRuleValidationError };

export type ClientRuleValidationError = { kind: "empty" } | { kind: "shellWrapper"; shell: string };

export function validatePermissionRuleClient(
    rule: string,
    options: { allowShellWrapper?: boolean } = {},
): ClientRuleValidation {
    const trimmed = rule.trim();
    if (trimmed.length === 0) {
        return { valid: false, reason: { kind: "empty" } };
    }
    const first = trimmed.split(/\s+/)[0]?.toLowerCase() ?? "";
    const baseFirst = stripWindowsExecutableExtension(first);
    if (!options.allowShellWrapper && SHELL_WRAPPERS.has(baseFirst)) {
        return { valid: false, reason: { kind: "shellWrapper", shell: first } };
    }
    return { valid: true, canonical: trimmed };
}
