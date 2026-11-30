import type { ChannelRuntimeHost } from "@taco-ai/builtin-channels/contract";
import { safeFileName } from "../attachments/attachmentStore.ts";
import { mimeTypeFromName } from "../attachments/mimeType.ts";
import { sidecarVersion } from "../runtime/runtimeResources.ts";
import { buildImQuotesTag } from "../tags/imQuotes.ts";
import { loadChannelSdk } from "./channelSdk.ts";

/** Narrow sidecar host services handed to built-in channel implementations. */
export const builtinChannelHost: ChannelRuntimeHost = {
    safeFileName,
    mimeTypeFromName,
    buildImQuotesTag,
    sidecarVersion,
    loadSdk: (name) => loadChannelSdk(name),
};
