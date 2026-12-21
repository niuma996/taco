/**
 * settings.* handler — process-level config read/write (not workspace-scoped).
 *
 * The returned `global` never carries raw key material —
 * `apiKeys.*` entries are converted via `toView` to `MaskedKey`,
 * so the client cache and inter-process RPC frames never expose plaintext
 * keys. (taco.json on disk still stores plaintext — that is what the
 * in-process toView masks.) Sync point for this contract:
 * `TacoGlobalConfigView` in `@taco-ai/protocol`.
 */

import type {
    ChannelInstanceConfigView,
    GlobalConfigPatch,
    SandboxStatus,
    TacoGlobalConfigShape,
    TacoGlobalConfigView,
} from "@taco-ai/protocol";
import { ErrorCodes } from "@taco-ai/protocol";
import { readGlobalConfig, saveGlobalConfigAsync } from "../../config/config.ts";
import { readStoredProductName } from "../../config/productIdentity.ts";
import type { ServerRpcSurface } from "../../runtime/serverRpcSurface.ts";
import { defaultSandboxManager } from "../../sandbox/sandboxManager.ts";
import { RpcHandlerError, registerMethod } from "../methodRegistry.ts";
import { mcpServerToView } from "./mcpView.ts";

/**
 * Mask a single key string. Keeps the first 7 chars (covers known
 * provider prefixes like `sk-ant-` / `sk-cp-`) plus the last 4 chars,
 * joined with `…`. Length cutoff: at 13 chars the mask would reveal
 * 7 head + 4 tail = 11 of 13 (84%); below that head+tail overlap or
 * expose the full string, so short inputs degrade to
 * `configured: false` — the user can verify presence via the Settings
 * "Set / Replace" flow without the mask leaking the whole secret.
 */
export function maskKey(raw: string | undefined): {
    configured: boolean;
    mask?: string;
} {
    if (!raw || raw.length === 0) return { configured: false };
    const head = 7;
    const tail = 4;
    if (raw.length <= head + tail + 1) return { configured: false };
    return { configured: true, mask: `${raw.slice(0, head)}…${raw.slice(-tail)}` };
}

/**
 * Map a raw `ChannelInstanceConfig` to its safe view. The full `config` blob is
 * intentionally dropped because channel SDKs may store their own secrets in it
 * (a future extension channel could choose to keep API keys in `channels[i].config`).
 */
function channelInstanceToView(
    c: NonNullable<TacoGlobalConfigShape["channels"]>[number],
): ChannelInstanceConfigView {
    return {
        channelId: c.channelId,
        manifest: { ...c.manifest },
    };
}

/** Map a raw `TacoGlobalConfigShape` to its safe `TacoGlobalConfigView`. */
export function toView(
    raw: TacoGlobalConfigShape,
    sandboxStatus?: SandboxStatus,
): TacoGlobalConfigView {
    const rawSandbox =
        raw.sandbox && typeof raw.sandbox === "object" && !Array.isArray(raw.sandbox)
            ? raw.sandbox
            : undefined;
    const sandboxView = rawSandbox
        ? {
              ...(typeof rawSandbox.enabled === "boolean" ? { enabled: rawSandbox.enabled } : {}),
              ...(rawSandbox.network === "allow" || rawSandbox.network === "deny"
                  ? { network: rawSandbox.network }
                  : {}),
              ...(typeof rawSandbox.allowToolchainCaches === "boolean"
                  ? { allowToolchainCaches: rawSandbox.allowToolchainCaches }
                  : {}),
          }
        : undefined;
    const v: TacoGlobalConfigView = {
        commandPermissions: raw.commandPermissions,
        ...(sandboxView !== undefined ? { sandbox: sandboxView } : {}),
        ...(sandboxStatus ? { sandboxStatus } : {}),
        defaultModel: raw.defaultModel,
        defaultProvider: raw.defaultProvider,
        liteModel: raw.liteModel,
        liteThinkingLevel: raw.liteThinkingLevel,
        sessionsRoot: raw.sessionsRoot,
        systemPrompt: raw.systemPrompt,
        thinkingLevel: raw.thinkingLevel,
        extensions: raw.extensions,
        disabledExtensions: raw.disabledExtensions,
        compaction: raw.compaction,
        // These three are allowlisted, but each is then re-projected through
        // its own safe view (channelInstanceToView / mcpServerToView) so the
        // secret-bearing nested fields are stripped before the IPC frame
        // reaches the desktop cache. Omitting them entirely would leave the
        // settings panes (McpSection / ProviderSection / ChannelsPane) empty
        // even though taco.json on disk has entries.
        customProviders: raw.customProviders,
        providerExtraModels: raw.providerExtraModels,
        providerHiddenModels: raw.providerHiddenModels,
        channels: raw.channels?.map(channelInstanceToView),
        mcpServers: raw.mcpServers?.map(mcpServerToView),
        instructions: raw.instructions,
        artifactRetentionDays: raw.artifactRetentionDays,
        userAgent: raw.userAgent,
        // A hand-edited file can hold anything; the view only carries a name
        // the runtime would actually use.
        productName: readStoredProductName(raw.productName),
    };
    if (raw.apiKeys) {
        v.apiKeys = Object.fromEntries(
            Object.entries(raw.apiKeys).map(([k, val]) => [k, maskKey(val)]),
        );
    }
    return v;
}

/** Persist a patch, then apply the effective configuration through the runtime's refresh path. */
async function applyGlobalConfigPatch(
    server: ServerRpcSurface,
    globalPatch: GlobalConfigPatch,
): Promise<TacoGlobalConfigView> {
    const next = await saveGlobalConfigAsync(globalPatch);
    await server.refreshConfiguration();
    const sandboxStatus = await defaultSandboxManager.getStatus();
    return toView(next, sandboxStatus);
}

export function registerSettingsHandlers(): void {
    registerMethod("settingsGet", false, async ({ params }) => {
        // params is currently unused; structure is kept for future
        // workspace-scoped layering.
        void params;
        const sandboxStatus = await defaultSandboxManager.getStatus();
        return { global: toView(readGlobalConfig(), sandboxStatus) };
    });

    registerMethod("settingsWrite", false, async ({ params, server }) => {
        const { global: globalPatch } = params ?? {};
        if (!globalPatch || typeof globalPatch !== "object") {
            throw new RpcHandlerError(
                ErrorCodes.InvalidParams,
                "settings.write: global must be an object",
            );
        }
        try {
            return { global: await applyGlobalConfigPatch(server, globalPatch) };
        } catch (e) {
            throw new RpcHandlerError(
                ErrorCodes.InvalidValue,
                e instanceof Error ? e.message : "settings.write failed",
            );
        }
    });
}
