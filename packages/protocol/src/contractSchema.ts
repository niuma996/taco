/**
 * Deterministic JSON Schema exporter for the sidecar wire contract.
 *
 * Strips TypeBox runtime symbols via JSON round-trip and sorts every object
 * key lexicographically so golden snapshots and `taco protocol schema` output
 * stay byte-identical across runs and Node versions.
 */

import { SIDECAR_PROTOCOL_VERSION } from "./frames.js";
import { PushMethods } from "./push.js";
import {
    RPC,
    type RpcContractKey,
    type RpcScope,
    rpcContract,
    rpcSchemas,
} from "./rpcContract/index.js";
import { pushSchemas } from "./schemas/push.js";

export interface RpcMethodSchemaEntry {
    readonly key: RpcContractKey;
    readonly scope: RpcScope;
    readonly routeParam: string | null;
    readonly params: Record<string, unknown>;
}

export interface PushMethodSchemaEntry {
    readonly alias: string;
    /** Distinguishes omitted schemas from declared empty/no-param schemas. */
    readonly schemaStatus: "declared" | "undeclared";
    readonly params: Record<string, unknown> | null;
}

export interface ProtocolContractSchema {
    readonly protocolVersion: typeof SIDECAR_PROTOCOL_VERSION;
    readonly rpc: Record<string, RpcMethodSchemaEntry>;
    readonly push: Record<string, PushMethodSchemaEntry>;
}

/** Deterministic UTF-16 code-unit order (immune to host locale / ICU). */
function compareCodeUnits(a: string, b: string): number {
    return a < b ? -1 : a > b ? 1 : 0;
}

function canonicalize(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(canonicalize);
    if (value !== null && typeof value === "object") {
        const out: Record<string, unknown> = {};
        for (const key of Object.keys(value as Record<string, unknown>).sort(compareCodeUnits)) {
            const entry = (value as Record<string, unknown>)[key];
            if (entry !== undefined) out[key] = canonicalize(entry);
        }
        return out;
    }
    return value;
}

function normalizeSchema(schema: unknown): Record<string, unknown> {
    const plain: unknown = JSON.parse(JSON.stringify(schema));
    return canonicalize(plain) as Record<string, unknown>;
}

export function exportProtocolSchema(): ProtocolContractSchema {
    const rpc: Record<string, RpcMethodSchemaEntry> = {};
    const rpcEntries = (Object.entries(RPC) as Array<[RpcContractKey, string]>).sort((a, b) =>
        compareCodeUnits(a[1], b[1]),
    );
    for (const [key, method] of rpcEntries) {
        const row = rpcContract[key];
        rpc[method] = {
            key,
            scope: row.scope,
            routeParam: row.routeParam ?? null,
            params: normalizeSchema(rpcSchemas[key]),
        };
    }

    const push: Record<string, PushMethodSchemaEntry> = {};
    const pushMap = pushSchemas as Record<string, unknown>;
    const pushEntries = Object.entries(PushMethods).sort((a, b) => compareCodeUnits(a[1], b[1]));
    for (const [alias, method] of pushEntries) {
        const schema = Object.hasOwn(pushMap, method) ? pushMap[method] : undefined;
        push[method] = {
            alias,
            schemaStatus: schema !== undefined ? "declared" : "undeclared",
            params: schema !== undefined ? normalizeSchema(schema) : null,
        };
    }

    return {
        protocolVersion: SIDECAR_PROTOCOL_VERSION,
        rpc,
        push,
    };
}
