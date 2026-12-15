/**
 * Wire shape for an MCP server a client supplies with a single session
 * (`ephemeralMcpServers` on session.create / session.attach, used by the ACP
 * bridge for the IDE's `mcpServers`).
 *
 * The type is pinned to `McpServerConfig` so the runtime check and the static
 * type cannot drift; semantic validation (id charset, duplicate ids, the
 * per-transport command/url requirement) stays in the sidecar's
 * `validateMcpServers`, which this shape only gates up front.
 */
import { Type } from "typebox";
import {
    EPHEMERAL_MCP_SERVERS_MAX_COUNT,
    MCP_TRANSPORT_KINDS,
    type McpServerConfig,
} from "../config.js";

const transport = Type.Union(MCP_TRANSPORT_KINDS.map((kind) => Type.Literal(kind)));

export const ephemeralMcpServerSchema = Type.Unsafe<McpServerConfig>(
    Type.Object({
        id: Type.String({ minLength: 1, maxLength: 64 }),
        transport,
        enabled: Type.Optional(Type.Boolean()),
        command: Type.Optional(Type.String()),
        args: Type.Optional(Type.Array(Type.String(), { maxItems: 256 })),
        env: Type.Optional(Type.Record(Type.String(), Type.String())),
        cwd: Type.Optional(Type.String()),
        url: Type.Optional(Type.String()),
        headers: Type.Optional(Type.Record(Type.String(), Type.String())),
        timeoutMs: Type.Optional(Type.Number()),
        alwaysLoaded: Type.Optional(Type.Array(Type.String(), { maxItems: 256 })),
    }),
);

/** The `ephemeralMcpServers` list on session.create / session.attach. */
export const ephemeralMcpServersSchema = Type.Array(ephemeralMcpServerSchema, {
    maxItems: EPHEMERAL_MCP_SERVERS_MAX_COUNT,
});
