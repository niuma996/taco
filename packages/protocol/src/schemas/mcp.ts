/**
 * ephemeralMcpServers wire shape (session.create/attach single-session MCP servers, e.g. ACP IDE mcpServers).
 * Pinned via Type.Unsafe to McpServerConfig so type/runtime can't drift; semantic checks (id charset, duplicates, transport command/url) stay in sidecar validateMcpServers.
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
