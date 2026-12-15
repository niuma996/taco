/**
 * DaemonClient — the bridge's socket to the daemon. These cover the one
 * behaviour restart handling depends on: a socket that drops on its own
 * notifies `onClose`, while a deliberate `close()` stays silent.
 */

import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { DaemonClient } from "../src/daemonClient.js";

describe("DaemonClient close notification", () => {
    let dir: string;
    let server: Server;
    let socketPath: string;

    beforeEach(async () => {
        dir = mkdtempSync(join(tmpdir(), "taco-acp-daemon-"));
        socketPath = join(dir, "daemon.sock");
        server = createServer();
        await new Promise<void>((resolve) => server.listen(socketPath, resolve));
    });

    afterEach(async () => {
        await new Promise<void>((resolve) => server.close(() => resolve()));
        rmSync(dir, { recursive: true, force: true });
    });

    it("notifies onClose when the daemon drops the socket", async () => {
        server.on("connection", (sock) => void setTimeout(() => sock.destroy(), 5));
        const client = new DaemonClient(socketPath);
        let reason: Error | undefined;
        client.onClose((r) => {
            reason = r;
        });
        await client.connect();
        await waitFor(() => reason !== undefined);
        assert.match(reason?.message ?? "", /daemon connection closed/);
    });

    it("stays silent when close() is called deliberately", async () => {
        server.on("connection", () => undefined);
        const client = new DaemonClient(socketPath);
        let notified = false;
        client.onClose(() => {
            notified = true;
        });
        await client.connect();
        await client.close();
        await new Promise((resolve) => setTimeout(resolve, 20));
        assert.equal(notified, false);
    });
});

async function waitFor(pred: () => boolean, timeoutMs = 1000): Promise<void> {
    const start = Date.now();
    while (!pred()) {
        if (Date.now() - start > timeoutMs) throw new Error("waitFor timed out");
        await new Promise((resolve) => setTimeout(resolve, 5));
    }
}
