import {
    type BotProfile,
    buildWorkspaceNameMap,
    type ImConversationEntry,
    makeBotCwd,
    makeImCwd,
    parseBotCwd,
    parseImCwd,
} from "@taco-ai/protocol";
import { useMemo, useRef, useState } from "react";
import type { ConfigurationScope } from "../lib/configurationScope";
import type { WorkspaceMode } from "../lib/conversationMode";
import { lastSegment } from "../lib/workspaceStorage";

export interface ConfigurationTargetOption {
    value: string;
    label: string;
    detail: string;
    kind: "workspace" | "channel" | "bot";
    channelId?: string;
    badge?: string;
}

export interface UseConfigurationScopeInput {
    active: boolean;
    mode: WorkspaceMode;
    activeCwd: string | undefined;
    workspaces: Record<string, unknown>;
    hiddenWorkspaceCwds?: ReadonlySet<string>;
    conversations: readonly ImConversationEntry[] | null;
    bots?: readonly BotProfile[];
    /**
     * A scope the caller wants this pane to show.
     *
     * The associations dialog hands the pane a scope when the user opens a
     * granted directory from there; the pane adopts it instead of keeping
     * whatever layer it was on.
     */
    requestedScope?: ConfigurationScope;
    /** Identity of the request; a new value re-applies `requestedScope`. */
    requestedScopeKey?: number;
    /** The associated root the request selected, when opening that layer. */
    requestedDir?: string;
}

/** Pure target-option builder shared by useConfigurationScope and useConfigModalState. */
export function buildConfigurationTargetOptions({
    mode,
    activeCwd,
    workspaces,
    hiddenWorkspaceCwds,
    conversations,
    bots,
}: {
    mode: WorkspaceMode;
    activeCwd: string | undefined;
    workspaces: Record<string, unknown>;
    hiddenWorkspaceCwds?: ReadonlySet<string>;
    conversations: readonly ImConversationEntry[] | null;
    bots?: readonly BotProfile[];
}): ConfigurationTargetOption[] {
    const options = new Map<string, ConfigurationTargetOption>();
    for (const cwd of [...Object.keys(workspaces), ...(activeCwd ? [activeCwd] : [])]) {
        const route = parseImCwd(cwd);
        const botRoute = parseBotCwd(cwd);
        if (botRoute) {
            options.set(cwd, {
                value: cwd,
                label: botRoute.botId,
                detail: cwd,
                kind: "bot",
                badge: `@${botRoute.botId}`,
            });
            continue;
        }
        options.set(cwd, {
            value: cwd,
            label: route ? route.chatId : lastSegment(cwd),
            detail: cwd,
            kind: route ? "channel" : "workspace",
            ...(route ? { channelId: route.channelId } : {}),
        });
    }
    for (const conversation of conversations ?? []) {
        const cwd = makeImCwd(conversation.channelId, conversation.peerId, conversation.chatId);
        options.set(cwd, {
            value: cwd,
            label: conversation.name || conversation.chatId,
            detail: cwd,
            kind: "channel",
            channelId: conversation.channelId,
        });
    }
    for (const bot of bots ?? []) {
        const cwd = makeBotCwd(bot.id);
        options.set(cwd, {
            value: cwd,
            label: bot.name,
            detail: `@${bot.handle}`,
            kind: "bot",
            badge: `@${bot.handle}`,
        });
    }
    const expectedKind = mode === "im" ? "channel" : mode === "bot" ? "bot" : "workspace";
    const filtered = [...options.values()].filter((option) => option.kind === expectedKind);
    if (expectedKind !== "workspace") return filtered;
    const nameMap = buildWorkspaceNameMap(
        filtered
            .filter(
                (option) => !hiddenWorkspaceCwds?.has(option.value) || option.value === activeCwd,
            )
            .map((option) => option.value),
    );
    return filtered.map((option) => ({
        ...option,
        label: nameMap.get(option.value) ?? lastSegment(option.value),
    }));
}

/** Starts on the main chat target; manual configuration choices never switch chats. */
export function useConfigurationScope({
    active,
    mode,
    activeCwd,
    workspaces,
    hiddenWorkspaceCwds,
    conversations,
    bots,
    requestedScope,
    requestedScopeKey,
    requestedDir,
}: UseConfigurationScopeInput) {
    const targetOptions = useMemo<ConfigurationTargetOption[]>(
        () =>
            buildConfigurationTargetOptions({
                mode,
                activeCwd,
                workspaces,
                hiddenWorkspaceCwds,
                conversations,
                bots,
            }),
        [activeCwd, workspaces, hiddenWorkspaceCwds, conversations, bots, mode],
    );
    const chatTarget = targetOptions.find((option) => option.value === activeCwd)?.value;
    const initialTarget = chatTarget ?? targetOptions[0]?.value;
    const [selection, setSelection] = useState({
        active,
        activeCwd,
        mode,
        targets: { [mode]: initialTarget } as Partial<Record<WorkspaceMode, string>>,
        scope: "effective" as ConfigurationScope,
        associatedDir: undefined as string | undefined,
    });
    // The last request this pane applied. A ref, not state: the request is
    // applied once, and a manual pick afterwards must not be undone by the
    // next render. The key, not the scope, identifies a request — re-opening
    // the same layer after a manual pick must apply it again.
    const appliedRequest = useRef<number | undefined>(undefined);
    if (
        requestedScopeKey !== undefined &&
        requestedScope !== undefined &&
        appliedRequest.current !== requestedScopeKey
    ) {
        appliedRequest.current = requestedScopeKey;
        setSelection((current) => ({
            ...current,
            scope: requestedScope,
            associatedDir: requestedScope === "associated" ? requestedDir : undefined,
        }));
    }
    const remembered = targetOptions.find(
        (option) => option.value === selection.targets[mode],
    )?.value;
    const targetCwd = remembered ?? initialTarget;
    // A category change keeps its last configuration target; pane entry follows the open chat.
    if (
        selection.active !== active ||
        selection.activeCwd !== activeCwd ||
        selection.mode !== mode
    ) {
        const followsChat = (!selection.active && active) || selection.activeCwd !== activeCwd;
        const target = (followsChat ? chatTarget : undefined) ?? remembered ?? initialTarget;
        setSelection({
            active,
            activeCwd,
            mode,
            scope: "effective",
            associatedDir: undefined,
            targets: { ...selection.targets, [mode]: target },
        });
    } else if (selection.targets[mode] !== targetCwd) {
        // Pin an asynchronously discovered default before later activity reorders the list.
        setSelection({ ...selection, targets: { ...selection.targets, [mode]: targetCwd } });
    }
    return {
        mode,
        scope: selection.scope,
        setScope: (scope: ConfigurationScope) =>
            setSelection((current) => ({ ...current, scope, associatedDir: undefined })),
        targetCwd,
        associatedDir: selection.scope === "associated" ? selection.associatedDir : undefined,
        targetOptions,
        setTargetCwd: (targetCwd: string) =>
            setSelection((current) => ({
                ...current,
                targets: { ...current.targets, [mode]: targetCwd },
                associatedDir: undefined,
            })),
        hasTarget: targetCwd !== undefined,
    };
}
