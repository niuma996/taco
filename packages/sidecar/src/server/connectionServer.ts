import { randomUUID } from "node:crypto";
import {
    type ClientCapabilities,
    ErrorCodes,
    type RpcCall,
    type RpcId,
    type RpcRequest,
} from "@taco-ai/protocol";
import type { ServerRpcSurface } from "../runtime/serverRpcSurface.ts";
import type { ClientSinkRegistry } from "./clientSinkRegistry.ts";
import { initializeClient } from "./handlers/initialize.ts";
import { type CommandResponse, err, normalizeError, ok, toWireResponse } from "./rpcResponse.ts";
import type { Transport } from "./transport.ts";

interface ConnectionHost
    extends Pick<ServerRpcSurface, "refreshConfiguration" | "getServerCapabilities"> {
    dispatchClientRpc(
        req: RpcCall,
        capabilities: ClientCapabilities,
        connectionId: string,
    ): Promise<CommandResponse>;
    releaseConnectionRefs(connectionId: string): void;
}

/** Connection state stays local; runtime, command deduplication and sessions belong to the host. */
export class ConnectionServer {
    private readonly connectionId = randomUUID();
    private capabilities?: ClientCapabilities;
    private closed = false;

    constructor(
        private readonly host: ConnectionHost,
        private readonly transport: Transport,
        private readonly sinks: ClientSinkRegistry,
    ) {}

    async start(): Promise<void> {
        this.transport.onRequest((line) => {
            void this.handleLine(line);
        });
        await this.host.refreshConfiguration();
        await this.transport.open();
    }

    async stop(): Promise<void> {
        if (this.closed) return;
        this.closed = true;
        this.sinks.remove(this.transport);
        // A disconnect drops this connection's attach references; sessions it
        // mounted stay mounted for whoever still holds them.
        this.host.releaseConnectionRefs(this.connectionId);
        await this.transport.close();
    }

    private async handleLine(line: string): Promise<void> {
        if (this.closed || line.trim().length === 0) return;
        let parsed: unknown;
        try {
            parsed = JSON.parse(line);
        } catch {
            await this.reply(err(null, ErrorCodes.ParseError, "invalid JSON"));
            return;
        }
        // Arrays are objects, and JSON-RPC batches are not supported. Both are
        // Invalid Request, not notifications — a missing id is only a notification
        // once the envelope itself is valid.
        if (!isRpcObject(parsed)) {
            await this.reply(err(null, ErrorCodes.InvalidRequest, "request must be an object"));
            return;
        }
        const id = rpcIdOf(parsed.id);
        if (parsed.jsonrpc !== "2.0" || typeof parsed.method !== "string") {
            await this.reply(
                err(
                    id,
                    ErrorCodes.InvalidRequest,
                    'missing or invalid "jsonrpc" or "method" member',
                ),
            );
            return;
        }
        if (!("id" in parsed)) return;
        if (id === null) {
            await this.reply(
                err(null, ErrorCodes.InvalidRequest, '"id" must be a string or number'),
            );
            return;
        }
        const request = { ...parsed, id, method: parsed.method } as RpcRequest;
        let response: CommandResponse;
        try {
            if (request.method === "initialize") {
                const { capabilities, result } = initializeClient(
                    request.params,
                    this.host.getServerCapabilities(),
                );
                this.capabilities = capabilities;
                this.sinks.add(this.transport);
                response = ok(id, result);
            } else if (!this.capabilities) {
                response = err(
                    id,
                    ErrorCodes.NotInitialized,
                    "sidecar must be initialized before calling other methods; call initialize first",
                );
            } else {
                response = await this.host.dispatchClientRpc(
                    request,
                    this.capabilities,
                    this.connectionId,
                );
            }
        } catch (error) {
            response = normalizeError(id, error);
        }
        await this.reply(response);
    }

    private async reply(response: CommandResponse): Promise<void> {
        if (this.closed) return;
        await this.transport.send(toWireResponse(response));
    }
}

function isRpcObject(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function rpcIdOf(id: unknown): RpcId | null {
    return typeof id === "string" || typeof id === "number" ? id : null;
}
