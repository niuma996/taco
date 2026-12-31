/**
 * `taco protocol schema [--output <file>]` — prints or writes the frozen JSON
 * Schema snapshot of the sidecar RPC and push contract from `@taco-ai/protocol`.
 */

import { mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";

export async function protocolSchemaCommand(options: { output?: string } = {}): Promise<void> {
    const { exportProtocolSchema } = await import("@taco-ai/protocol");
    const json = `${JSON.stringify(exportProtocolSchema(), null, 2)}\n`;
    if (options.output) {
        const target = resolve(options.output);
        await mkdir(dirname(target), { recursive: true });
        await writeFile(target, json, "utf8");
        return;
    }
    // Await drain before the CLI entry calls process.exit(0); large schemas exceed
    // the 64 KiB pipe buffer and would otherwise truncate on stdout.
    await new Promise<void>((resolveWrite, rejectWrite) => {
        process.stdout.write(json, (err) => {
            if (err) rejectWrite(err);
            else resolveWrite();
        });
    });
}
