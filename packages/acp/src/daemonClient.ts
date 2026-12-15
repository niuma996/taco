/**
 * DaemonClient — the ACP bridge's Taco protocol client.
 *
 * The bridge talks to the already-running single-instance daemon over its
 * NDJSON Unix socket (not the stdio spawn path TacoClient uses inside other
 * clients). Envelope/dispatch/typed-RPC plumbing is inherited from
 * TacoClientBase; only the transport differs.
 */

import { randomUUID } from "node:crypto";
import { connect, type Socket } from "node:net";
import * as readline from "node:readline";
import {
    type ClientCapabilities,
    type InitializeResult,
    SIDECAR_PROTOCOL_VERSION,
} from "@taco-ai/protocol";
import { type RpcDispatch, TacoClientBase } from "@taco-ai/shared";

export class DaemonClient extends TacoClientBase {
    private sock?: Socket;
    /** Set when `close()` ends the socket deliberately, to mute the drop notify. */
    private closing = false;
    private closedReason?: Error;
    private closeHandler?: (reason: Error) => void;

    constructor(private readonly socketPath: string) {
        super();
    }

    /** Notified once if the daemon socket drops on its own (crash, upgrade). */
    onClose(handler: (reason: Error) => void): void {
        this.closeHandler = handler;
        if (this.closedReason !== undefined && !this.closing) {
            handler(this.closedReason);
        }
    }

    protected makeDispatch(): RpcDispatch {
        return {
            call: <TParams, TResult>(method: string, _workspace: string, params: TParams) =>
                this.call<TParams, TResult>(method, params),
            callProcess: <TParams, TResult>(method: string, params: TParams) =>
                this.call<TParams, TResult>(method, params),
        };
    }

    async connect(): Promise<void> {
        if (this.sock) return;
        const sock = connect(this.socketPath);
        await new Promise<void>((resolve, reject) => {
            sock.once("connect", () => {
                sock.off("error", reject);
                resolve();
            });
            sock.once("error", reject);
        });
        this.sock = sock;
        const rl = readline.createInterface({ input: sock });
        rl.on("line", (line) => this.buffer.push(`${line}\n`));
        sock.on("error", (err) => this.rejectAllPending(err));
        sock.on("close", () => {
            const reason = new Error("daemon connection closed");
            this.closedReason = reason;
            this.rejectAllPending(reason);
            // A socket that closes on its own means the daemon restarted or
            // upgraded underneath us; the bridge can no longer serve the editor
            // and must let the ACP process exit so the editor reconnects.
            if (!this.closing) this.closeHandler?.(reason);
        });
    }

    /**
     * Send one JSON-RPC request. `commandId` mirrors the id so a command
     * retried on the wire is deduplicated by the daemon; the bridge mints a
     * fresh id per call and never retries, so it is effectively a one-shot key.
     */
    async call<TParams = unknown, TResult = unknown>(
        method: string,
        params: TParams,
    ): Promise<TResult> {
        const sock = this.sock;
        if (!sock || sock.destroyed) throw new Error("daemon connection is not open");
        const id = randomUUID();
        const req = this.requestFrame(id, method, params);
        const promise = this.dispatcher.registerPending(id) as Promise<TResult>;
        try {
            sock.write(`${JSON.stringify(req)}\n`);
        } catch (err) {
            const error = err instanceof Error ? err : new Error(String(err));
            this.dispatcher.rejectPending(id, error);
            throw error;
        }
        return promise;
    }

    /** Liveness + protocol-version handshake; required before any other RPC. */
    async handshake(clientCapabilities: ClientCapabilities = {}): Promise<InitializeResult> {
        const params = {
            protocolVersion: {
                major: SIDECAR_PROTOCOL_VERSION.major,
                minor: SIDECAR_PROTOCOL_VERSION.minor,
            },
            clientCapabilities,
        };
        const result = await this.call<typeof params, InitializeResult>("initialize", params);
        this.assertCompatibleProtocol(result, "bridge");
        return result;
    }

    async close(): Promise<void> {
        const sock = this.sock;
        if (!sock) return;
        this.closing = true;
        this.sock = undefined;
        this.rejectAllPending(new Error("bridge closing"));
        sock.end();
        sock.destroy();
    }
}
