/**
 * ESM dispatcher entry. The bin/taco.cjs shim spawns Node on this module
 * (the esbuild bundle dist/taco.mjs in the published package, or this
 * TypeScript source via tsx in a repo checkout) and lets it parse +
 * dispatch argv.
 *
 * Subcommands:
 *   start                — spawn sidecar daemon, print NDJSON socket path.
 *   status               — control.ping over the control socket.
 *   stop                 — control.shutdown over the control socket.
 *   install              — register the daemon with launchd / schtasks.
 *   uninstall            — reverse of install.
 *   upgrade              — fetch latest sidecar, stage it, write marker.
 *   upgrade --apply      — atomic swap of staged bundle into live install.
 *   acp                  — serve an ACP client (editor) over stdio.
 *   connect              — debug stdio bridge (not implemented here).
 */

import { parseArgs } from "node:util";
import { installCommand } from "./install.ts";
import { protocolSchemaCommand } from "./protocol.ts";
import { ForeignDaemonError, startCommand } from "./start.ts";
import { statusCommand } from "./status.ts";
import { stopCommand } from "./stop.ts";
import { uninstallCommand } from "./uninstall.ts";
import { upgradeCommand } from "./upgrade.ts";
import { upgradeApplyCommand } from "./upgradeApply.ts";

const usage = `taco — launcher + supervisor for the sidecar daemon

Usage:
  taco start                Spawn the daemon; prints its NDJSON socket path.
  taco status               Ping the daemon over the control socket.
  taco stop                 Ask the daemon to shut down gracefully.
  taco install              Register the daemon with launchd / schtasks.
  taco uninstall            Reverse of taco install; leaves wrapper in place.
  taco upgrade              Fetch latest sidecar, stage it, write upgrade marker.
  taco upgrade --apply      Atomic swap of staged bundle into the live install.
  taco acp                  Serve an ACP client (Zed, JetBrains, ...) over stdio.
  taco protocol schema      Print the sidecar wire contract JSON Schema (--output <file>).
  taco help                 Show this message.

Environment:
  TACO_HOME                 Root directory for daemon state (default ~/.taco).
  TACO_SIDECAR_DEV=1        Force dev launcher (tsx + repo source) even when a
                            @taco-ai/sidecar-<platform> bundle is installed.
`;

interface CliArgs {
    positionals: string[];
    values: { apply?: boolean; help?: boolean; output?: string };
}

function parseCliArgs(args: string[]): CliArgs {
    const { positionals, values } = parseArgs({
        args,
        strict: true,
        allowPositionals: true,
        options: {
            apply: { type: "boolean" },
            help: { type: "boolean", short: "h" },
            output: { type: "string", short: "o" },
        },
    });
    return { positionals, values };
}

export async function run(argv: readonly string[]): Promise<number> {
    let parsed: CliArgs;
    try {
        parsed = parseCliArgs(argv.slice(2));
    } catch (err) {
        // Unknown option (`--aply`), bad value, ... — a typo must not reach
        // the entry's stack-trace handler.
        const message = err instanceof Error ? err.message : String(err);
        process.stderr.write(`${message}\n\n${usage}`);
        return 1;
    }

    const { positionals, values } = parsed;
    const sub = positionals[0];

    if (values.help || sub === "help") {
        process.stdout.write(usage);
        return 0;
    }

    if (values.apply && sub !== "upgrade") {
        process.stderr.write(`--apply is only valid for "taco upgrade"\n\n${usage}`);
        return 1;
    }

    if (values.output !== undefined) {
        if (sub !== "protocol") {
            process.stderr.write(`--output is only valid for "taco protocol schema"\n\n${usage}`);
            return 1;
        }
        if (values.output.trim() === "") {
            process.stderr.write(`--output requires a non-empty file path\n\n${usage}`);
            return 1;
        }
    }

    switch (sub) {
        case "start":
            await startCommand();
            return 0;
        case "status":
            await statusCommand();
            return 0;
        case "stop":
            await stopCommand();
            return 0;
        case "install":
            await installCommand();
            return 0;
        case "uninstall":
            await uninstallCommand();
            return 0;
        case "upgrade":
            if (values.apply) {
                await upgradeApplyCommand();
            } else {
                await upgradeCommand();
            }
            return 0;
        case "acp": {
            // stdout belongs to ACP; startCommand prints nothing in quiet mode.
            const socket = await startCommand({ quiet: true });
            // Dynamic import keeps the ACP SDK (and its zod) out of the CLI
            // bundle — the launcher must stay small and dependency-free.
            const { runAcpAgent } = await import("@taco-ai/acp");
            await runAcpAgent({ socketPath: socket });
            return 0;
        }
        case "protocol": {
            const action = positionals[1];
            if (action !== "schema") {
                process.stderr.write(
                    `unknown protocol subcommand: ${action ?? "(missing)"}\n\n${usage}`,
                );
                return 1;
            }
            if (positionals.length > 2) {
                process.stderr.write(
                    `unexpected argument for "taco protocol schema": ${positionals[2]}\n\n${usage}`,
                );
                return 1;
            }
            await protocolSchemaCommand({ output: values.output });
            return 0;
        }
        case undefined:
            process.stdout.write(usage);
            return 0;
        default:
            process.stderr.write(`unknown subcommand: ${sub}\n\n${usage}`);
            return 1;
    }
}

// Auto-run when invoked as the entry (node dist/taco.mjs, or tsx on the source).
const isEntry = (() => {
    try {
        const entry = process.argv[1];
        if (!entry) return false;
        const url = new URL(`file://${entry}`).href;
        return import.meta.url === url;
    } catch {
        return false;
    }
})();

if (isEntry) {
    run(process.argv).then(
        (code) => process.exit(code ?? 0),
        (err) => {
            // An expected refusal carries its own instructions; a stack trace
            // would bury them (the desktop surfaces this stderr verbatim).
            const text = err instanceof ForeignDaemonError ? err.message : (err?.stack ?? err);
            process.stderr.write(`[taco] error: ${text}\n`);
            process.exit(1);
        },
    );
}
