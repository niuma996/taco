import { existsSync, mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { ChannelSdkSpec } from "@taco-ai/builtin-channels/contract";
import { wechatChannelManifest } from "@taco-ai/builtin-channels/wechat/manifest";
import { wecomChannelManifest } from "@taco-ai/builtin-channels/wecom/manifest";
import {
    resolveNpm,
    runVendorNpm,
    serializeVendorInstall,
    vendorPackageRoot,
    vendorPrefix,
} from "../lib/vendorPackage.ts";

const BUILTIN_SDKS: ReadonlyMap<string, ChannelSdkSpec> = new Map(
    [wechatChannelManifest, wecomChannelManifest].flatMap((manifest) =>
        manifest.optionalSdk ? [[manifest.name, manifest.optionalSdk] as const] : [],
    ),
);

function resolveSdkSpec(name: string, sdk?: ChannelSdkSpec): ChannelSdkSpec {
    const resolved = sdk ?? BUILTIN_SDKS.get(name);
    if (!resolved) throw new Error(`unsupported channel SDK: ${name}`);
    return resolved;
}

export function channelSdkInstallHint(name: string, sdk?: ChannelSdkSpec): string {
    const resolved = resolveSdkSpec(name, sdk);
    return (
        `${name} channel requires the ${resolved.name} optional dependency; install it with ` +
        `\`npm install --prefix "${vendorPrefix()}" ${resolved.name}@${resolved.version}\``
    );
}

/** Resolve the user install on each attempt; failed imports must not be cached. */
export async function loadChannelSdk(name: string, sdk?: ChannelSdkSpec): Promise<unknown> {
    const specifier = resolveSdkSpec(name, sdk).name;
    const prefix = vendorPrefix();
    const require = createRequire(join(prefix, "package.json"));
    let entry: string;
    try {
        if (!existsSync(join(vendorPackageRoot(specifier, prefix), "package.json"))) {
            throw new Error("SDK not installed in the user prefix");
        }
        entry = require.resolve(specifier);
    } catch {
        // Workspace/npm consumers may already provide the optional dependency.
        return import(specifier);
    }
    return import(pathToFileURL(entry).href);
}

/** Only registered channel SDKs can be installed; no shell or arbitrary package input. */
export function installChannelSdk(name: string, sdk?: ChannelSdkSpec): Promise<void> {
    const key = `${vendorPrefix()}:channel:${name}`;
    return serializeVendorInstall(key, () => installSdk(name, sdk));
}

async function installSdk(name: string, explicitSdk?: ChannelSdkSpec): Promise<void> {
    const sdk = resolveSdkSpec(name, explicitSdk);
    const prefix = vendorPrefix();
    mkdirSync(prefix, { recursive: true });
    const npm = resolveNpm();
    if (!npm) {
        throw new Error("npm is not available. Install Node.js with npm, then try again.");
    }
    await runVendorNpm(
        npm.command,
        [
            ...npm.argsPrefix,
            "install",
            "--prefix",
            prefix,
            "--no-audit",
            "--no-fund",
            "--ignore-scripts",
            `${sdk.name}@${sdk.version}`,
        ],
        {
            timeoutMs: 120_000,
            maxBuffer: 1024 * 1024,
            errorPrefix: "Channel dependency installation failed",
        },
    );
    await loadChannelSdk(name, sdk);
}
