/**
 * ChannelsPane — IM channel binding, status, and conversations.
 *
 * Presentational only: all state and RPC live in useChannelsPane /
 * useConversationsPane. The two tabs (bindings / conversations) are mutually
 * exclusive views of the same pane — adding a third "ActivityRail" icon
 * would have stranded conversations next to unrelated icons (the wrong
 * abstraction: an IM conversation is a peer to a binding, not a peer to a
 * plugin).
 */

import type {
    ArtifactDeliveryPrerequisite,
    BotChannelBinding,
    BotGroupProfile,
    BotProfile,
    ChannelState,
    ChannelStatusEntry,
    ChannelsListResult,
    ChannelTypeEntry,
    ImConversationEntry,
} from "@taco-ai/protocol";
import { makeImCwd, PushMethods, RPC } from "@taco-ai/protocol";
import {
    type ReactElement,
    type ReactNode,
    useCallback,
    useEffect,
    useId,
    useRef,
    useState,
} from "react";
import { ChannelBotRoutingRow } from "../components/bots/ChannelBotRoutingRow.tsx";
import { ContentHeader } from "../components/ContentHeader";
import { ImPolicyDialog } from "../components/ImPolicyDialog.tsx";
import { Badge } from "../components/ui/Badge.tsx";
import { Button } from "../components/ui/Button.tsx";
import { Callout } from "../components/ui/Callout.tsx";
import { EmptyState } from "../components/ui/EmptyState.tsx";
import { RestartNotice } from "../components/ui/RestartNotice.tsx";
import { SettingsRow, SettingsSection } from "../components/ui/SettingsSection.tsx";
import { StatusDot } from "../components/ui/StatusDot.tsx";
import { Switch } from "../components/ui/Switch.tsx";
import { TabList } from "../components/ui/TabList";
import { useNow } from "../hooks/useNow.ts";
import { useT, useUiLanguage } from "../i18n/useI18n";
import type { TacoClient } from "../lib/clients/tacoClient.ts";
import { formatRelativeTime } from "../lib/relativeTime.js";

/** Status → i18n key. A Record so adding a ChannelState breaks the build. */
const STATE_LABEL_KEY: Record<ChannelState, string> = {
    unbound: "channels.stateUnbound",
    awaiting_scan: "channels.stateAwaitingScan",
    scanned: "channels.stateScanned",
    awaiting_verify_code: "channels.stateAwaitingVerifyCode",
    connecting: "channels.stateConnecting",
    connected: "channels.stateConnected",
    expired: "channels.stateExpired",
    error: "channels.stateError",
};

/** Status → dot modifier. Groups the eight states into three visual buckets. */
const STATE_TONE: Record<ChannelState, "ok" | "pending" | "bad"> = {
    unbound: "pending",
    awaiting_scan: "pending",
    scanned: "pending",
    awaiting_verify_code: "pending",
    connecting: "pending",
    connected: "ok",
    expired: "bad",
    error: "bad",
};

type Tab = "bindings" | "conversations";

export interface ChannelsPaneProps {
    client: TacoClient;
    // ── bindings tab ──
    status: ChannelsListResult | null;
    loading: boolean;
    error: string | null;
    savingId: string | null;
    installingId: string | null;
    pendingRestart: boolean;
    restarting: boolean;
    onCreate: (name: string) => void;
    onRestart: () => void;
    onBind: (channelId: string) => void;
    onRebind: (channelId: string) => void;
    /** Reconnect using the channel's already-stored credentials. Surfaced in
     *  the error state for platforms where the SDK refuses to retry past its
     *  reconnect budget — typing the secret again would work, but offering
     *  one click is the obvious affordance. */
    onRetry: (channelId: string) => void;
    onInstallSdk: (channelId: string) => void;
    onUnbind: (channelId: string) => void;
    onSetArtifactsEnabled: (channelId: string, enabled: boolean) => void;
    onEnableArtifactPrerequisites?: (
        channelId: string,
        missing: readonly ArtifactDeliveryPrerequisite[],
    ) => void;

    // ── conversations tab ──
    conversations: ImConversationEntry[] | null;
    conversationsLoading: boolean;
    conversationsError: string | null;
    conversationsUnread: number;
    onOpenConversation: (cwd: string, sessionId: string) => void;
    /** Active workspace cwd — used to dedupe the badge (don't count the
     *  conversation the user is already viewing as unread). */
    activeCwd: string | undefined;
    /** Called by the pane on tab switch so the unread counter resets. */
    markConversationsSeen: () => void;
}

export function ChannelsPane(props: ChannelsPaneProps): ReactElement {
    const {
        client,
        status,
        loading,
        error,
        savingId,
        installingId,
        pendingRestart,
        restarting,
        onCreate,
        onRestart,
        onBind,
        onRebind,
        onRetry,
        onInstallSdk,
        onUnbind,
        onSetArtifactsEnabled,
        onEnableArtifactPrerequisites,
        conversations,
        conversationsLoading,
        conversationsError,
        conversationsUnread,
        onOpenConversation,
        activeCwd,
        markConversationsSeen,
    } = props;
    const { t } = useT();
    const [tab, setTab] = useState<Tab>("bindings");
    /** Scope for the policy dialog. `peerId`+`chatId` selects chat-override
     *  mode; channelId-only selects channel-default mode. */
    const [policyScope, setPolicyScope] = useState<{
        channelId: string;
        peerId?: string;
        chatId?: string;
    } | null>(null);
    // markConversationsSeen closes over the conversations array — depending
    // on its identity directly would re-fire on every push and clobber the
    // snapshot. A ref keeps the latest callable without putting it in deps.
    const markSeenRef = useRef<() => void>(() => {});
    markSeenRef.current = markConversationsSeen;

    // Resetting the unread counter when the user lands on the tab is the
    // hook's responsibility (markConversationsSeen) — but the pane must
    // call it on tab change so we don't double-count events that arrive
    // while the tab is already open.
    useEffect(() => {
        if (tab === "conversations") {
            markSeenRef.current();
        }
    }, [tab]);

    // An instance already declared cannot be added twice.
    const configuredNames = new Set(status?.configured.map((c) => c.name) ?? []);

    const supportsBotRouting =
        client.getServerCapabilities?.()?.methods.includes(RPC.botChannelsListBindings) === true;
    const [botBindings, setBotBindings] = useState<readonly BotChannelBinding[]>([]);
    const [bots, setBots] = useState<readonly BotProfile[]>([]);
    const [botGroups, setBotGroups] = useState<readonly BotGroupProfile[]>([]);
    const refreshBotRouting = useCallback(() => {
        if (!supportsBotRouting) return;
        void Promise.all([
            client.botChannelsListBindings({}).catch(() => ({ bindings: [] })),
            client.botsList({}).catch(() => ({ bots: [] })),
            client.botGroupsList().catch(() => ({ groups: [] })),
        ]).then(([bRes, botsRes, groupsRes]) => {
            setBotBindings(bRes.bindings);
            setBots(botsRes.bots);
            setBotGroups(groupsRes.groups);
        });
    }, [client, supportsBotRouting]);
    useEffect(() => {
        refreshBotRouting();
    }, [refreshBotRouting]);
    useEffect(() => {
        if (!supportsBotRouting || !client.onPush) return;
        return client.onPush((push) => {
            if (
                push.method === PushMethods.BotChannelBindingsUpdated ||
                push.method === PushMethods.BotsUpdated ||
                push.method === PushMethods.BotGroupUpdated
            ) {
                refreshBotRouting();
            }
        });
    }, [client, supportsBotRouting, refreshBotRouting]);

    return (
        <div className="channels-pane">
            <ContentHeader title={t("channels.title")} description={t("channels.subtitle")} />

            <TabList
                label={t("channels.title")}
                value={tab}
                onValueChange={setTab}
                variant="segmented"
                items={[
                    {
                        value: "bindings",
                        label: t("channels.tabBindings"),
                        id: "channels-tab-bindings",
                        panelId: "channels-panel-bindings",
                    },
                    {
                        value: "conversations",
                        label: t("channels.tabConversations"),
                        id: "channels-tab-conversations",
                        panelId: "channels-panel-conversations",
                        trailing:
                            conversationsUnread > 0 ? (
                                <Badge
                                    size="xs"
                                    tone="warn"
                                    tabular
                                    aria-label={t("channels.unreadAria", {
                                        count: conversationsUnread,
                                    })}
                                >
                                    {conversationsUnread}
                                </Badge>
                            ) : undefined,
                    },
                ]}
            />

            {tab === "bindings" ? (
                <div
                    role="tabpanel"
                    id="channels-panel-bindings"
                    aria-labelledby="channels-tab-bindings"
                >
                    <BindingsTab
                        status={status}
                        loading={loading}
                        error={error}
                        savingId={savingId}
                        installingId={installingId}
                        pendingRestart={pendingRestart}
                        restarting={restarting}
                        onCreate={onCreate}
                        onRestart={onRestart}
                        onBind={onBind}
                        onRebind={onRebind}
                        onRetry={onRetry}
                        onInstallSdk={onInstallSdk}
                        onUnbind={onUnbind}
                        onSetArtifactsEnabled={onSetArtifactsEnabled}
                        onEnableArtifactPrerequisites={onEnableArtifactPrerequisites}
                        configuredNames={configuredNames}
                        onOpenPolicy={(channelId) => setPolicyScope({ channelId })}
                        botRouting={
                            supportsBotRouting
                                ? {
                                      client,
                                      bots,
                                      groups: botGroups,
                                      bindings: botBindings,
                                      onChanged: refreshBotRouting,
                                  }
                                : undefined
                        }
                        t={t}
                    />
                </div>
            ) : (
                <div
                    role="tabpanel"
                    id="channels-panel-conversations"
                    aria-labelledby="channels-tab-conversations"
                >
                    <ConversationsTab
                        conversations={conversations}
                        loading={conversationsLoading}
                        error={conversationsError}
                        onOpenConversation={onOpenConversation}
                        activeCwd={activeCwd}
                        onOpenPolicy={(entry) =>
                            setPolicyScope({
                                channelId: entry.channelId,
                                peerId: entry.peerId,
                                chatId: entry.chatId,
                            })
                        }
                        t={t}
                    />
                </div>
            )}

            <ImPolicyDialog
                open={policyScope !== null}
                scope={policyScope}
                client={client}
                onClose={() => setPolicyScope(null)}
            />
        </div>
    );
}

function BindingsTab(props: {
    status: ChannelsListResult | null;
    loading: boolean;
    error: string | null;
    savingId: string | null;
    installingId: string | null;
    pendingRestart: boolean;
    restarting: boolean;
    onCreate: (name: string) => void;
    onRestart: () => void;
    onBind: (channelId: string) => void;
    onRebind: (channelId: string) => void;
    onRetry: (channelId: string) => void;
    onInstallSdk: (channelId: string) => void;
    onUnbind: (channelId: string) => void;
    onSetArtifactsEnabled: (channelId: string, enabled: boolean) => void;
    onEnableArtifactPrerequisites?: (
        channelId: string,
        missing: readonly ArtifactDeliveryPrerequisite[],
    ) => void;
    onOpenPolicy: (channelId: string) => void;
    configuredNames: Set<string>;
    botRouting?: {
        client: TacoClient;
        bots: readonly BotProfile[];
        groups: readonly BotGroupProfile[];
        bindings: readonly BotChannelBinding[];
        onChanged: () => void;
    };
    t: (k: string) => string;
}): ReactElement {
    const {
        status,
        loading,
        error,
        savingId,
        installingId,
        pendingRestart,
        restarting,
        onCreate,
        onRestart,
        onBind,
        onRebind,
        onRetry,
        onInstallSdk,
        onUnbind,
        onSetArtifactsEnabled,
        onEnableArtifactPrerequisites,
        onOpenPolicy,
        configuredNames,
        botRouting,
        t,
    } = props;
    return (
        <>
            <Callout tone="neutral">{t("channels.configHint")}</Callout>

            {pendingRestart && (
                <RestartNotice
                    message={t("channels.pendingRestart")}
                    size="sm"
                    restartLabel={t("channels.restart")}
                    restartingLabel={t("channels.restarting")}
                    restarting={restarting}
                    disabled={installingId !== null}
                    onRestart={onRestart}
                />
            )}

            {error && (
                <Callout tone="warn" role="alert">
                    {error}
                </Callout>
            )}
            {loading && <EmptyState description={t("channels.loading")} />}

            {status && (
                <div className="channels-sections">
                    <ChannelSection
                        title={t("channels.sectionConfigured")}
                        empty={status.configured.length === 0}
                        emptyText={t("channels.emptyConfigured")}
                    >
                        {status.configured.map((entry) => (
                            <ConfiguredCard
                                key={entry.channelId}
                                entry={entry}
                                supportsRetry={Boolean(
                                    status.available.find((item) => item.name === entry.name)
                                        ?.supportsRetry,
                                )}
                                saving={
                                    savingId === entry.channelId ||
                                    installingId !== null ||
                                    restarting
                                }
                                onBind={() => onBind(entry.channelId)}
                                onRebind={() => onRebind(entry.channelId)}
                                onRetry={() => onRetry(entry.channelId)}
                                onUnbind={() => onUnbind(entry.channelId)}
                                onSetArtifactsEnabled={(enabled) =>
                                    onSetArtifactsEnabled(entry.channelId, enabled)
                                }
                                onEnableArtifactPrerequisites={
                                    onEnableArtifactPrerequisites
                                        ? (missing) =>
                                              onEnableArtifactPrerequisites(
                                                  entry.channelId,
                                                  missing,
                                              )
                                        : undefined
                                }
                                onOpenPolicy={() => onOpenPolicy(entry.channelId)}
                                botRouting={botRouting}
                                t={t}
                            />
                        ))}
                    </ChannelSection>

                    <ChannelSection
                        title={t("channels.sectionAvailable")}
                        empty={status.available.length === 0}
                        emptyText={t("channels.emptyAvailable")}
                    >
                        {status.available.map((type) => (
                            <AvailableCard
                                key={type.name}
                                type={type}
                                added={configuredNames.has(type.name)}
                                saving={
                                    savingId === type.name || installingId !== null || restarting
                                }
                                onCreate={() => onCreate(type.name)}
                                t={t}
                            />
                        ))}
                    </ChannelSection>

                    {status.failed.length > 0 && (
                        <ChannelSection
                            title={t("channels.sectionFailed")}
                            empty={false}
                            emptyText=""
                        >
                            {status.failed.map((f) => (
                                <div key={f.channelId} className="pane-card channels-card-bad">
                                    <span className="pane-card-name">{f.channelId}</span>
                                    <Callout tone="warn" role="status">
                                        {f.error}
                                    </Callout>
                                    <div className="channels-card-actions">
                                        {status.available.some(
                                            (type) =>
                                                type.optionalSdkPackage &&
                                                f.error.includes(type.optionalSdkPackage),
                                        ) && (
                                            <Button
                                                size="sm"
                                                variant="primary"
                                                disabled={
                                                    savingId !== null ||
                                                    installingId !== null ||
                                                    restarting
                                                }
                                                onClick={() => onInstallSdk(f.channelId)}
                                            >
                                                {installingId === f.channelId
                                                    ? t("channels.installingSdk")
                                                    : t("channels.installSdk")}
                                            </Button>
                                        )}
                                        <Button
                                            size="sm"
                                            variant="ghost"
                                            disabled={
                                                savingId !== null ||
                                                installingId !== null ||
                                                restarting
                                            }
                                            onClick={onRestart}
                                        >
                                            {restarting
                                                ? t("channels.restarting")
                                                : t("channels.retryStartup")}
                                        </Button>
                                    </div>
                                </div>
                            ))}
                        </ChannelSection>
                    )}
                </div>
            )}
        </>
    );
}

function ConversationsTab(props: {
    conversations: ImConversationEntry[] | null;
    loading: boolean;
    error: string | null;
    onOpenConversation: (cwd: string, sessionId: string) => void;
    activeCwd: string | undefined;
    onOpenPolicy: (entry: ImConversationEntry) => void;
    t: (k: string) => string;
}): ReactElement {
    const { conversations, loading, error, onOpenConversation, activeCwd, onOpenPolicy, t } = props;

    if (error) {
        return (
            <Callout tone="warn" role="alert">
                {error}
            </Callout>
        );
    }
    if (loading && !conversations) {
        return <EmptyState description={t("channels.loading")} />;
    }
    if (!conversations || conversations.length === 0) {
        return (
            <SettingsSection title={t("channels.sectionConversations")}>
                <EmptyState title={t("channels.emptyConversations")} />
            </SettingsSection>
        );
    }

    return (
        <div className="channels-sections">
            <ChannelSection title={t("channels.sectionConversations")} empty={false} emptyText="">
                {conversations.map((c) => (
                    <ConversationRow
                        key={c.sessionId}
                        entry={c}
                        // A conversation is "currently being read" only when
                        // it is the active workspace — a session attached in
                        // another workspace should still count as unread so
                        // the user notices it on return.
                        isActive={activeCwd === makeImCwd(c.channelId, c.peerId, c.chatId)}
                        onOpen={() =>
                            onOpenConversation(
                                makeImCwd(c.channelId, c.peerId, c.chatId),
                                c.sessionId,
                            )
                        }
                        onOpenPolicy={() => onOpenPolicy(c)}
                    />
                ))}
            </ChannelSection>
        </div>
    );
}

function ChannelSection(props: {
    title: string;
    empty: boolean;
    emptyText: string;
    children: ReactNode;
}): ReactElement {
    const { title, empty, emptyText, children } = props;
    return (
        <SettingsSection title={title}>
            {empty ? <EmptyState title={emptyText} /> : children}
        </SettingsSection>
    );
}

function ConfiguredCard(props: {
    entry: ChannelStatusEntry;
    supportsRetry: boolean;
    saving: boolean;
    onBind: () => void;
    onRebind: () => void;
    onRetry: () => void;
    onUnbind: () => void;
    onSetArtifactsEnabled: (enabled: boolean) => void;
    onEnableArtifactPrerequisites?: (missing: readonly ArtifactDeliveryPrerequisite[]) => void;
    onOpenPolicy: () => void;
    botRouting?: {
        client: TacoClient;
        bots: readonly BotProfile[];
        groups: readonly BotGroupProfile[];
        bindings: readonly BotChannelBinding[];
        onChanged: () => void;
    };
    t: (k: string) => string;
}): ReactElement {
    const {
        entry,
        supportsRetry,
        saving,
        onBind,
        onRebind,
        onRetry,
        onUnbind,
        onSetArtifactsEnabled,
        onEnableArtifactPrerequisites,
        onOpenPolicy,
        botRouting,
        t,
    } = props;
    const tone = STATE_TONE[entry.state];
    const isConnected = entry.state === "connected";
    const showRetry = entry.state === "error" && supportsRetry;
    /** The artifact switch is labelled by the row title, so it needs an id. */
    const artifactSwitchId = useId();
    const missingPrereqs = entry.artifactDelivery?.missingPrerequisites ?? [];
    const showPrereqWarning = Boolean(entry.artifactDelivery?.enabled && missingPrereqs.length > 0);
    const hasChatOverride = Boolean(entry.artifactDelivery?.hasReadyChatOverride);
    const prereqMessageKey = hasChatOverride
        ? missingPrereqs.includes("fsTools") && missingPrereqs.includes("perChat")
            ? "channels.artifactsMissingBothChatOverride"
            : missingPrereqs.includes("fsTools")
              ? "channels.artifactsMissingFsToolsChatOverride"
              : "channels.artifactsMissingPerChatChatOverride"
        : missingPrereqs.includes("fsTools") && missingPrereqs.includes("perChat")
          ? "channels.artifactsMissingBoth"
          : missingPrereqs.includes("fsTools")
            ? "channels.artifactsMissingFsTools"
            : "channels.artifactsMissingPerChat";

    return (
        <div className="pane-card">
            <div className="pane-card-header">
                <span className="pane-card-name">{entry.name}</span>
                <StatusDot tone={tone} live="polite" className="channels-status">
                    {t(STATE_LABEL_KEY[entry.state])}
                </StatusDot>
                <div className="channels-card-actions">
                    <Button
                        size="sm"
                        variant="ghost"
                        onClick={onOpenPolicy}
                        // Editing policy on an unconfigured channel is empty
                        // work — the dialog would just show the built-in default.
                        // Allow access on every configured state (connected /
                        // error / verifying) so admins can fix a broken binding.
                        disabled={!entry.configured}
                    >
                        {t("imPolicy.openChannel")}
                    </Button>
                    {isConnected ? (
                        <>
                            <Button size="sm" disabled={saving} onClick={onRebind}>
                                {t("channels.rebind")}
                            </Button>
                            <Button size="sm" variant="danger" disabled={saving} onClick={onUnbind}>
                                {t("channels.unbind")}
                            </Button>
                        </>
                    ) : (
                        <>
                            {showRetry && (
                                <Button
                                    size="sm"
                                    variant="primary"
                                    disabled={saving}
                                    onClick={onRetry}
                                >
                                    {t("channels.retry")}
                                </Button>
                            )}
                            <Button
                                size="sm"
                                variant={showRetry ? "ghost" : "primary"}
                                disabled={saving}
                                onClick={onBind}
                            >
                                {t("channels.bind")}
                            </Button>
                        </>
                    )}
                </div>
            </div>
            {entry.artifactDelivery && (
                <>
                    <SettingsRow
                        className="channel-card-row"
                        title={t("channels.artifactsEnabled")}
                        labelFor={artifactSwitchId}
                        description={t("channels.artifactsHint")}
                        control={
                            <Switch
                                id={artifactSwitchId}
                                checked={entry.artifactDelivery.enabled}
                                disabled={saving}
                                onChange={onSetArtifactsEnabled}
                                label={t("channels.artifactsEnabled")}
                            />
                        }
                    />
                    {showPrereqWarning && (
                        <Callout
                            tone="warn"
                            role="status"
                            action={
                                <>
                                    {onEnableArtifactPrerequisites && (
                                        <Button
                                            size="sm"
                                            variant="primary"
                                            disabled={saving}
                                            onClick={() =>
                                                onEnableArtifactPrerequisites(missingPrereqs)
                                            }
                                        >
                                            {t(
                                                missingPrereqs.length === 2
                                                    ? "channels.artifactsEnableBoth"
                                                    : missingPrereqs.includes("fsTools")
                                                      ? "channels.artifactsEnableFsTools"
                                                      : "channels.artifactsEnablePerChat",
                                            )}
                                        </Button>
                                    )}
                                    <Button
                                        size="sm"
                                        variant="ghost"
                                        disabled={saving || !entry.configured}
                                        onClick={onOpenPolicy}
                                    >
                                        {t("imPolicy.openChannel")}
                                    </Button>
                                </>
                            }
                        >
                            <span>
                                {t(prereqMessageKey)} {t("channels.artifactsChannelScope")}
                            </span>
                        </Callout>
                    )}
                </>
            )}
            {entry.configured && botRouting && (
                <ChannelBotRoutingRow
                    channelId={entry.channelId}
                    disabled={saving}
                    client={botRouting.client}
                    bots={botRouting.bots}
                    groups={botRouting.groups}
                    binding={botRouting.bindings.find(
                        (b) => b.channelId === entry.channelId && b.chatId === undefined,
                    )}
                    onChanged={botRouting.onChanged}
                />
            )}
            {entry.message && <p className="pane-card-message">{entry.message}</p>}
        </div>
    );
}

function AvailableCard(props: {
    type: ChannelTypeEntry;
    added: boolean;
    saving: boolean;
    onCreate: () => void;
    t: (k: string) => string;
}): ReactElement {
    const { type, added, saving, onCreate, t } = props;
    return (
        <div className="pane-card">
            <div className="pane-card-header">
                <span className="pane-card-name">{type.name}</span>
                <span className="pane-card-version">v{type.version}</span>
                <div className="channels-card-actions">
                    {added ? (
                        <Badge tone="ok" size="xs">
                            {t("channels.added")}
                        </Badge>
                    ) : (
                        <Button size="sm" variant="primary" disabled={saving} onClick={onCreate}>
                            {t("channels.add")}
                        </Button>
                    )}
                </div>
            </div>
            <p className="pane-card-desc">{type.description ?? t("channels.noDescription")}</p>
        </div>
    );
}

function ConversationRow(props: {
    entry: ImConversationEntry;
    isActive: boolean;
    onOpen: () => void;
    onOpenPolicy: () => void;
}): ReactElement {
    const { entry, isActive, onOpen, onOpenPolicy } = props;
    const { t } = useT();
    const lng = useUiLanguage();
    const nowMs = useNow();
    return (
        <div className={`channels-conv-row ${isActive ? "channels-conv-row--active" : ""}`}>
            <button
                type="button"
                className="channels-conv-row-main"
                onClick={onOpen}
                aria-label={entry.peerId}
            >
                <span className="channels-conv-row-peer" title={entry.peerId}>
                    {entry.peerId}
                </span>
                <span className="channels-conv-row-channel">
                    {entry.chatType === "group"
                        ? `${entry.channelId} · ${t("conversationNav.groupBadge")}`
                        : entry.channelId}
                </span>
                <span className="channels-conv-row-time">
                    {formatRelativeTime(entry.lastUsedAt, lng, nowMs)}
                </span>
            </button>
            <Button size="sm" variant="ghost" onClick={onOpenPolicy}>
                {t("imPolicy.openChat")}
            </Button>
        </div>
    );
}
