/**
 * `initialize` handler — process-level handshake, the first client → server
 * request on every connection. Validates the client's protocol version
 * with `isCompatibleClientProtocol` and stores the capability declaration.
 * Registered with `command: false` and `turnStart: false`; idempotent and
 * outside `commandRecords` dedup.
 */

import {
    type ClientCapabilities,
    CURRENT_SESSION_FORMAT_VERSION,
    ErrorCodes,
    type InitializeParams,
    isCompatibleClientProtocol,
    SIDECAR_PROTOCOL_VERSION,
    type SidecarCapabilities,
} from "@taco-ai/protocol";
import { sidecarVersion } from "../../runtime/runtimeResources.ts";
import { RpcHandlerError, registerMethod } from "../methodRegistry.ts";
import { SIDECAR_INSTANCE_ID } from "../push.ts";

/**
 * The version object as it may arrive on the wire.
 *
 * The keys come from the contract so a rename in `InitializeParams` breaks
 * this type rather than silently detaching the handler from it. The values
 * stay `unknown` because the checks below are what decide what a version
 * is — this method's schema is deliberately permissive.
 */
type LooseProtocolVersion = { [K in keyof InitializeParams["protocolVersion"]]?: unknown };

/**
 * LooseInitializeParams — wire params treated as untrusted optional fields so handler answers invalid_params instead of crashing on undefined.major. Derived from InitializeParams keys so contract rename breaks type here.
 */
type LooseInitializeParams = {
    [K in keyof InitializeParams]?: K extends "protocolVersion" ? LooseProtocolVersion : unknown;
};

const SIDECAR_VERSION_STRING = sidecarVersion();

export function initializeClient(params: unknown, serverCapabilities: SidecarCapabilities) {
    const p = (params ?? {}) as LooseInitializeParams;
    const incoming = p.protocolVersion;
    if (!incoming || typeof incoming.major !== "number" || typeof incoming.minor !== "number") {
        throw new RpcHandlerError(
            ErrorCodes.InvalidParams,
            "initialize requires params.protocolVersion.{major,minor} as numbers",
        );
    }
    if (
        !isCompatibleClientProtocol({
            major: incoming.major,
            minor: incoming.minor,
        })
    ) {
        throw new RpcHandlerError(
            ErrorCodes.IncompatibleProtocol,
            `client protocol ${incoming.major}.${incoming.minor} is not supported; server is ${SIDECAR_PROTOCOL_VERSION.major}.${SIDECAR_PROTOCOL_VERSION.minor}`,
        );
    }
    // Capability payload is opaque; the index signature in ClientCapabilities
    // accepts arbitrary future fields. We persist as-is for diagnostic surfaces.
    const clientCapabilities =
        p.clientCapabilities && typeof p.clientCapabilities === "object"
            ? (p.clientCapabilities as Record<string, unknown>)
            : {};

    return {
        capabilities: clientCapabilities as ClientCapabilities,
        result: {
            serverVersion: SIDECAR_VERSION_STRING,
            serverCapabilities,
            protocolVersion: SIDECAR_PROTOCOL_VERSION,
            sessionFormatVersion: CURRENT_SESSION_FORMAT_VERSION,
            instanceId: SIDECAR_INSTANCE_ID,
            pid: process.pid,
        },
    };
}

export function registerInitializeHandler(): void {
    registerMethod("initialize", false, async ({ params, server }) => {
        return initializeClient(params, server.getServerCapabilities()).result;
    });
}
