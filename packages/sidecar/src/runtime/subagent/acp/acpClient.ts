/**
 * SDK client side of one ACP connection: registers the handlers the agent may
 * call back (permission gate, fenced fs, elicitation) and exposes the typed
 * agent context for session lifecycle and prompts. One instance lives for the
 * duration of a single subagent run; the process underneath is owned by
 * acpProcess.
 */

import { isAbsolute, resolve } from "node:path";
import { Readable, Writable } from "node:stream";
import {
    type AgentCapabilities,
    type ClientApp,
    type ClientConnection,
    client as createClientApp,
    methods,
    ndJsonStream,
    PROTOCOL_VERSION,
    type SessionUpdate,
} from "@agentclientprotocol/sdk";
import type { AcpPermissionProfile } from "../../../agents/types.ts";
import { resolveWithinRootSet } from "../../../permissions/workspaceBoundary.ts";
import { sidecarVersion } from "../../runtimeResources.ts";
import { readFencedTextFile, writeFencedTextFile } from "./acpFs.ts";
import type { SpawnedAcpProcess } from "./acpProcess.ts";
import { permissionAllows, resolvePermissionOutcome } from "./acpProfile.ts";

export interface AcpClientOptions {
    /** Fence for the agent's fs/* requests: workspace root plus granted associations. */
    readonly allowedRoots: readonly string[];
    /** Working directory of the subagent; anchors relative fs/* paths if sent. */
    readonly cwd?: string;
    /** Permission profile answering session/request_permission. */
    readonly permissions: AcpPermissionProfile;
    /** Live sink for the session's session/update stream. */
    readonly onUpdate: (update: SessionUpdate) => void;
}

export interface AcpClientHandle {
    readonly connection: ClientConnection;
    /** Negotiated ACP protocol version returned by initialize. */
    readonly protocolVersion: number;
    /** Capabilities advertised by the agent's initialize response. */
    readonly agentCapabilities: AgentCapabilities;
    /** Agent-reported name, kept for resume diagnostics. */
    readonly agentName?: string;
}

async function locationsInsideAllowedRoots(
    locations: ReadonlyArray<{ path?: string }> | null | undefined,
    allowedRoots: readonly string[],
    cwd?: string,
): Promise<boolean> {
    if (!locations || locations.length === 0) return true;
    if (allowedRoots.length === 0) return false;
    const [primary, ...associated] = allowedRoots;
    for (const loc of locations) {
        if (!loc.path) continue;
        const abs = isAbsolute(loc.path) ? loc.path : cwd ? resolve(cwd, loc.path) : undefined;
        if (abs === undefined) return false;
        const checked = await resolveWithinRootSet(primary, associated, abs);
        if (!checked.ok) return false;
    }
    return true;
}

/**
 * The client app with every handler the agent may call back. Kept separate
 * from the transport: production connects over the spawned process stdio,
 * tests connect in-process to a fake agent.
 */
export function buildAcpClientApp(options: AcpClientOptions): ClientApp {
    const app = createClientApp({ name: "taco" });
    app.onRequest(methods.client.session.requestPermission, async ({ params }) => {
        let allow = permissionAllows(options.permissions, params.toolCall.kind);
        if (allow && options.permissions === "workspace-write") {
            allow = await locationsInsideAllowedRoots(
                params.toolCall.locations,
                options.allowedRoots,
                options.cwd,
            );
        }
        return {
            outcome: resolvePermissionOutcome(params.options, allow),
        };
    });
    app.onRequest(methods.client.fs.readTextFile, ({ params }) =>
        readFencedTextFile(params, options.allowedRoots, options.cwd),
    );
    app.onRequest(methods.client.fs.writeTextFile, async ({ params }) => {
        if (options.permissions === "read-only") {
            throw new Error(
                "fs/write_text_file is disabled under the read-only permission profile",
            );
        }
        await writeFencedTextFile(params, options.allowedRoots, options.cwd);
        return {};
    });
    // A subagent has no user to ask; cancel every elicitation outright.
    app.onRequest(methods.client.elicitation.create, () => ({ action: "cancel" }));
    app.onNotification(methods.client.session.update, ({ params }) => {
        options.onUpdate(params.update);
    });
    return app;
}

/**
 * Connect to a freshly spawned agent process, run the initialize handshake,
 * and return the typed connection. Client capabilities declare fenced fs and
 * no terminal: an agent that wants shell access must do it in its own
 * process, gated through session/request_permission like every other tool.
 */
export async function connectAcpClient(
    spawned: SpawnedAcpProcess,
    options: AcpClientOptions,
): Promise<AcpClientHandle> {
    const existingError = spawned.spawnError?.();
    if (existingError !== undefined) throw existingError;
    if (spawned.child.stdin === null || spawned.child.stdout === null) {
        throw new Error("ACP process stdio is not piped");
    }
    const stream = ndJsonStream(
        Writable.toWeb(spawned.child.stdin) as WritableStream<Uint8Array>,
        Readable.toWeb(spawned.child.stdout) as ReadableStream<Uint8Array>,
    );
    const connection = buildAcpClientApp(options).connect(stream);
    const offSpawnError = spawned.onSpawnError?.((error) => {
        try {
            connection.close(error);
        } catch {
            // Stream may already be torn down.
        }
    });
    void connection.closed.finally(() => offSpawnError?.());
    try {
        return await initializeAcpClient(connection, options.permissions);
    } catch (error) {
        throw spawned.spawnError?.() ?? error;
    }
}

/** Handshake shared by the stdio and in-process transports. */
export async function initializeAcpClient(
    connection: ClientConnection,
    permissions: AcpPermissionProfile = "read-only",
): Promise<AcpClientHandle> {
    const initialized = await connection.agent.request(methods.agent.initialize, {
        protocolVersion: PROTOCOL_VERSION,
        clientCapabilities: {
            fs: { readTextFile: true, writeTextFile: permissions !== "read-only" },
            terminal: false,
        },
        clientInfo: { name: "taco", version: sidecarVersion() },
    });
    return {
        connection,
        protocolVersion: initialized.protocolVersion,
        agentCapabilities: initialized.agentCapabilities ?? {},
        ...(initialized.agentInfo?.name !== undefined
            ? { agentName: initialized.agentInfo.name }
            : {}),
    };
}
