import { createReadStream } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { type Readable, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { ZipFile } from "yazl";
import type { ArtifactStore, Snapshot } from "./artifactStore.ts";

export class ArtifactTooLarge extends Error {}

/** Limit compressed output before forming the Buffer required by the channel SDKs. */
export async function artifactBytes(
    store: ArtifactStore,
    snapshot: Snapshot,
    limit: number,
): Promise<Buffer> {
    const content = store.content(snapshot);
    if (snapshot.artifact.kind === "file") {
        if (snapshot.artifact.size > limit) throw new ArtifactTooLarge();
        return readFile(content);
    }
    const zip = new ZipFile();
    const output = zip.outputStream as Readable;
    let current: ReturnType<typeof createReadStream> | undefined;
    const buffers: Buffer[] = [];
    let bytes = 0;
    const result = pipeline(
        output,
        new Writable({
            write(chunk: Buffer, _, callback) {
                bytes += chunk.length;
                if (bytes > limit) callback(new ArtifactTooLarge());
                else {
                    buffers.push(chunk);
                    callback();
                }
            },
        }),
    );
    zip.on("error", (error: Error) => output.destroy(error));
    try {
        for (const entry of snapshot.entries) {
            if (entry.endsWith("/")) zip.addEmptyDirectory(entry);
            else
                zip.addReadStreamLazy(entry, (callback) => {
                    // yazl opens only the file it is currently writing.
                    current = createReadStream(join(content, entry));
                    current.once("error", (error) => output.destroy(error));
                    callback(null, current);
                });
        }
        zip.end();
    } catch (error) {
        output.destroy(error as Error);
    }
    try {
        await result;
    } finally {
        current?.destroy();
    }
    return Buffer.concat(buffers, bytes);
}
