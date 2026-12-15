/** Identify commands whose arguments execute in another shell or environment. */
export function executableName(value: string): string {
    return (
        value
            .split(/[\\/]/)
            .at(-1)
            ?.toLowerCase()
            .replace(/\.exe$/, "") ?? ""
    );
}

const CMD_SWITCHES = /^\/(?:d|s|q|a|u|e:(?:on|off)|f:(?:on|off)|v:(?:on|off))$/i;
const TRUSTED_CMD_EXECUTABLES =
    /^(?:cmd(?:\.exe)?|[A-Za-z]:[\\/]Windows[\\/](?:System32|SysWOW64)[\\/]cmd\.exe)$/i;

/**
 * Extract the inner command string of a Windows `cmd /c` wrapper. Returns
 * `undefined` when `argv` is not a bare or standard system `cmd` executable;
 * `complete: false` when its switches or argument shape cannot be mapped to
 * one analyzable command line.
 */
export function cmdExecution(
    argv: readonly string[],
): { command?: string; complete: boolean } | undefined {
    if (!TRUSTED_CMD_EXECUTABLES.test(argv[0] ?? "")) return undefined;
    let index = 1;
    for (; index < argv.length; index++) {
        const arg = argv[index] ?? "";
        if (arg.toLowerCase() === "/c") break;
        if (!CMD_SWITCHES.test(arg)) return { complete: false };
    }
    if (index >= argv.length) return { complete: false };
    const rest = argv.slice(index + 1);
    if (rest.length === 0) return { complete: false };
    if (rest.length === 1) {
        const command = rest[0] ?? "";
        return command.trim() ? { command, complete: true } : { complete: false };
    }
    // Unquoted argv after /c: cmd joins the tokens into one command line.
    // Reconstruct only when the join cannot change token boundaries.
    if (rest.some((arg) => /[\s"']/.test(arg))) return { complete: false };
    return { command: rest.join(" "), complete: true };
}

function quoteArg(arg: string): string {
    return /^[A-Za-z0-9_./=:@%+,{}-]+$/.test(arg) ? arg : `'${arg.replaceAll("'", `'\\''`)}'`;
}

export function nestedExecution(argv: readonly string[]): {
    opaque: boolean;
    command?: string;
    complete?: boolean;
} {
    const first = executableName(argv[0] ?? "");
    if (first === "git") {
        let opaque = false;
        const commands: string[] = [];
        for (let i = 1; i < argv.length; i++) {
            const arg = argv[i] ?? "";
            if (!arg.startsWith("-")) break;
            if (["-C", "--git-dir", "--work-tree", "--namespace", "--super-prefix"].includes(arg)) {
                i++;
                continue;
            }
            let config: string | undefined;
            if (arg === "-c") config = argv[++i];
            else if (arg.startsWith("-c")) config = arg.slice(2);
            else if (arg === "--config-env" || arg === "--exec-path") {
                opaque = true;
                i++;
            } else if (arg.startsWith("--config-env=") || arg.startsWith("--exec-path="))
                opaque = true;
            // Allowlist, not denylist: too many keys (pager, fsmonitor, filters,
            // credential helpers, include.path, ...) can run programs.
            if (
                config !== undefined &&
                !/^(?:color\.[^=]+|advice\.[^=]+|user\.(?:name|email)|protocol\.version|init\.defaultbranch|core\.quotepath)=/i.test(
                    config,
                )
            ) {
                opaque = true;
                const value = config.slice(config.indexOf("=") + 1);
                if (/^alias\./i.test(config) && value.startsWith("!"))
                    commands.push(value.slice(1));
            }
        }
        return { opaque, command: commands.length ? commands.join("\n") : undefined };
    }
    if (first === "find") {
        // `-exec`/`-execdir`/`-ok`/`-okdir` run their arguments up to `;`/`+`.
        const commands: string[] = [];
        for (let i = 1; i < argv.length; i++) {
            if (!["-exec", "-execdir", "-ok", "-okdir"].includes(argv[i] ?? "")) continue;
            const start = i + 1;
            while (i + 1 < argv.length && argv[i + 1] !== ";" && argv[i + 1] !== "+") i++;
            const inner = argv.slice(start, i + 1);
            if (inner.length) commands.push(inner.map(quoteArg).join(" "));
            i++;
        }
        return commands.length ? { opaque: true, command: commands.join("\n") } : { opaque: false };
    }
    if (first === "ssh") {
        const withValue = new Set([
            "-B",
            "-b",
            "-c",
            "-D",
            "-E",
            "-e",
            "-F",
            "-I",
            "-i",
            "-J",
            "-L",
            "-l",
            "-m",
            "-O",
            "-o",
            "-P",
            "-p",
            "-Q",
            "-R",
            "-S",
            "-W",
            "-w",
        ]);
        const flags = new Set("1246AaCfGgKkMNnqsTtVvXxYy");
        let i = 1;
        while (argv[i]?.startsWith("-")) {
            const arg = argv[i++] ?? "";
            if (arg === "--") break;
            if (arg === "-" || arg.startsWith("--")) return { opaque: true, complete: false };
            for (let index = 1; index < arg.length; index++) {
                const flag = arg[index] ?? "";
                if (withValue.has(`-${flag}`)) {
                    const value = arg.slice(index + 1) || argv[i] || "";
                    if (
                        flag === "o" &&
                        /^(?:ProxyCommand|LocalCommand|RemoteCommand|KnownHostsCommand|Include)(?:\s|=|$)/i.test(
                            value.trim(),
                        )
                    )
                        return { opaque: true, complete: false };
                    if (index === arg.length - 1) i++;
                    break;
                }
                if (!flags.has(flag)) return { opaque: true, complete: false };
            }
        }
        return { opaque: true, command: argv.slice(i + 1).join(" ") || undefined };
    }
    if (["docker", "podman", "kubectl"].includes(first)) {
        const sub = argv.findIndex(
            (arg) => arg === "exec" || (first !== "kubectl" && arg === "run"),
        );
        if (sub === -1) return { opaque: false };
        const delimiter = argv.indexOf("--", sub + 1);
        if (first === "kubectl")
            return {
                opaque: true,
                command: delimiter === -1 ? undefined : argv.slice(delimiter + 1).join(" "),
            };
        const withValue = new Set([
            "-u",
            "--user",
            "-w",
            "--workdir",
            "-e",
            "--env",
            "--env-file",
            "--detach-keys",
            "--name",
            "--entrypoint",
            "-v",
            "--volume",
            "--mount",
            "--network",
            "-p",
            "--publish",
        ]);
        const flags = new Set([
            "-d",
            "--detach",
            "-i",
            "--interactive",
            "-t",
            "--tty",
            "--rm",
            "--privileged",
            "--init",
            "--read-only",
        ]);
        const shortFlags = new Set("dit");
        const shortWithValue = new Set("uwevp");
        let entrypoint: string | undefined;
        let i = sub + 1;
        while (argv[i]?.startsWith("-")) {
            const arg = argv[i++];
            if (arg === "--") break;
            if (arg?.startsWith("--entrypoint=")) entrypoint = arg.slice("--entrypoint=".length);
            else if (arg && withValue.has(arg)) {
                if (arg === "--entrypoint") entrypoint = argv[i];
                i++;
            } else if (arg && /^-[^-]/.test(arg) && !flags.has(arg)) {
                // Combined short options (`-it`, `-itu root`) must not hide the
                // command boundary from the inner-command analysis.
                for (let index = 1; index < arg.length; index++) {
                    const flag = arg[index] ?? "";
                    if (shortWithValue.has(flag)) {
                        if (index === arg.length - 1) i++;
                        break;
                    }
                    if (!shortFlags.has(flag)) return { opaque: true, complete: false };
                }
            } else if (arg && !flags.has(arg) && !arg.includes("=")) {
                return { opaque: true, complete: false };
            }
        }
        return {
            opaque: true,
            command:
                [...(entrypoint ? [entrypoint] : []), ...argv.slice(i + 1)].join(" ") || undefined,
        };
    }
    return { opaque: false };
}
