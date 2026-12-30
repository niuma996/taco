/**
 * BotConfigDrawer — inline right-side configuration drawer for Bot DM and Bot
 * Group views, sharing `RightPanel` chrome and drag-resize width.
 */

import {
    type BotChannelBinding,
    type BotGroupProfile,
    type BotLiveState,
    type BotProfile,
    type Job,
    makeBotCwd,
    PushMethods,
    RPC,
} from "@taco-ai/protocol";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
    ArrowUpRight,
    Brain,
    CalendarClock,
    FileText,
    FolderGit2,
    MessageSquare,
    Play,
    Radio,
    Settings2,
    Sparkles,
    Square,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import type { DragHandleProps } from "../../hooks/primitives/useDragResize";
import type { BotGroupMemberLiveState } from "../../hooks/useBotCluster";
import { useJobMutations } from "../../hooks/useJobMutations";
import { useWorkspaceAssociations } from "../../hooks/useWorkspaceAssociations";
import { useT } from "../../i18n/useI18n";
import type { TacoClient } from "../../lib/clients/tacoClient";
import { formatJobSchedule } from "../../lib/formatJobSchedule";
import { jobsListQuery, refreshJobs } from "../../lib/queries/jobsQueries";
import { isAgentJobForTarget } from "../../lib/scheduleModel";
import { RightPanel } from "../panels/RightPanel";
import { Button } from "../ui/Button";
import { IconButton } from "../ui/IconButton";
import { Switch } from "../ui/Switch";
import { BotAvatar } from "./BotAvatar";
import { BotGroupAvatar } from "./BotGroupAvatar";

/**
 * Inline list of the local directories associated with one bot — the "which
 * workspaces can it reach" answer used to live only behind an external
 * dialog, so users could not see it while reviewing a bot's configuration.
 */
function BotAssociatedDirs(props: { readonly client: TacoClient; readonly botCwd: string }) {
    const { t } = useT();
    const { entries, loading } = useWorkspaceAssociations(props.client, {
        scope: "workspace",
        id: props.botCwd,
    });
    const dirs = entries ?? [];
    return (
        <section className="bot-config-drawer__section">
            <h4 className="bot-config-drawer__section-title">{t("bots.drawerDirsTitle")}</h4>
            {loading ? (
                <p className="bot-config-drawer__empty">{t("bots.drawerDirsLoading")}</p>
            ) : dirs.length === 0 ? (
                <p className="bot-config-drawer__empty">{t("bots.drawerNoDirs")}</p>
            ) : (
                <ul className="bot-config-drawer__list">
                    {dirs.map((entry) => (
                        <li key={entry.path} className="bot-config-drawer__binding-row">
                            <span className="bot-config-drawer__dir-name" title={entry.path}>
                                {entry.path.split("/").filter(Boolean).pop()}
                            </span>
                            <code>{entry.path}</code>
                        </li>
                    ))}
                </ul>
            )}
        </section>
    );
}

export interface BotConfigDrawerProps {
    readonly open: boolean;
    readonly client: TacoClient;
    readonly bot?: BotProfile;
    readonly group?: BotGroupProfile;
    readonly bots: readonly BotProfile[];
    readonly groupMemberStatuses?: Readonly<Record<string, BotGroupMemberLiveState>>;
    readonly botStatusById?: Readonly<Record<string, BotLiveState>>;
    readonly onClose: () => void;
    readonly resizeHandleProps?: DragHandleProps;
    readonly resizeLabel?: string;
    readonly onEditBot: (botId: string) => void;
    readonly onEditGroup: (group: BotGroupProfile) => void;
    readonly onOpenBot: (botId: string) => void;
    readonly onInspectMemberSession?: (botId: string, groupId: string) => void;
    readonly onAbortGroup?: () => void;
    readonly onManageAssociations: (cwd: string) => void;
    readonly onOpenConfigView: (
        view: "agents" | "skills" | "memory" | "schedules" | "channels",
    ) => void;
}

export function BotConfigDrawer({
    open,
    client,
    bot,
    group,
    bots,
    groupMemberStatuses = {},
    botStatusById = {},
    onClose,
    resizeHandleProps,
    resizeLabel,
    onEditBot,
    onEditGroup,
    onOpenBot,
    onInspectMemberSession,
    onAbortGroup,
    onManageAssociations,
    onOpenConfigView,
}: BotConfigDrawerProps) {
    const { t } = useT();
    const queryClient = useQueryClient();
    const [bindings, setBindings] = useState<readonly BotChannelBinding[]>([]);
    const [runningJobId, setRunningJobId] = useState<string | null>(null);
    const [togglingJobId, setTogglingJobId] = useState<string | null>(null);
    const [notice, setNotice] = useState<string | null>(null);
    const jobMutations = useJobMutations(client);

    const botId = !group ? bot?.id : undefined;
    const groupId = group?.id;

    const supportsBindings =
        client.getServerCapabilities?.()?.methods.includes(RPC.botChannelsListBindings) === true;

    const botJobsQuery = useQuery({
        ...jobsListQuery(client),
        enabled: open && botId !== undefined,
    });
    const botJobs = useMemo(() => {
        if (!botId) return [];
        const cwd = makeBotCwd(botId);
        return (botJobsQuery.data ?? []).filter((job) => isAgentJobForTarget(job, cwd));
    }, [botJobsQuery.data, botId]);

    const refreshBindings = useCallback(() => {
        if (!open || !supportsBindings || (!botId && !groupId)) {
            setBindings([]);
            return;
        }
        void client
            .botChannelsListBindings({})
            .then((res) => {
                setBindings(
                    res.bindings.filter((b) =>
                        botId
                            ? b.target.kind === "bot" && b.target.botId === botId
                            : b.target.kind === "group" && b.target.groupId === groupId,
                    ),
                );
            })
            .catch(() => setBindings([]));
    }, [open, botId, groupId, client, supportsBindings]);

    useEffect(() => {
        setNotice(null);
        refreshBindings();
    }, [refreshBindings]);

    useEffect(() => {
        if (!open || !client.onPush) return;
        return client.onPush((push) => {
            if (push.method === PushMethods.BotChannelBindingsUpdated) {
                refreshBindings();
                void refreshJobs(queryClient, client);
            }
        });
    }, [open, client, refreshBindings, queryClient]);

    if (!open || (!bot && !group)) return null;

    const handleToggleJob = async (job: Job, enabled: boolean) => {
        setTogglingJobId(job.id);
        setNotice(null);
        try {
            await jobMutations.update({ ...job, enabled });
        } catch (err) {
            setNotice(err instanceof Error ? err.message : String(err));
        } finally {
            setTogglingJobId(null);
        }
    };

    const handleRunNow = async (job: Job) => {
        setRunningJobId(job.id);
        setNotice(null);
        try {
            await jobMutations.runNow(job.id);
            setNotice(t("bots.drawerJobTriggered", { name: job.name }));
        } catch (err) {
            setNotice(err instanceof Error ? err.message : String(err));
        } finally {
            setRunningJobId((prev) => (prev === job.id ? null : prev));
        }
    };

    if (group) {
        const botById = new Map(bots.map((b) => [b.id, b]));
        const members = group.memberBotIds
            .map((id) => botById.get(id))
            .filter((b): b is BotProfile => Boolean(b));
        const anyBusy = Object.values(groupMemberStatuses).some(
            (s) => s.state === "thinking" || s.state === "speaking",
        );

        return (
            <RightPanel
                className="bot-config-drawer right-panel-shell"
                title={t("bots.drawerGroupTitle")}
                onClose={onClose}
                closeLabel={t("app.dismiss")}
                resizeHandleProps={resizeHandleProps}
                resizeLabel={resizeLabel}
            >
                <div className="bot-config-drawer__body">
                    <div className="bot-config-drawer__hero">
                        <BotGroupAvatar members={members} size="md" />
                        <div className="bot-config-drawer__hero-text">
                            <div className="bot-config-drawer__name">{group.name}</div>
                            {group.description && (
                                <p className="bot-config-drawer__desc">{group.description}</p>
                            )}
                        </div>
                    </div>

                    <div className="bot-config-drawer__actions-row">
                        <Button size="sm" variant="default" onClick={() => onEditGroup(group)}>
                            <Settings2 size={13} aria-hidden="true" />
                            {t("bots.editGroupTitle")}
                        </Button>
                        {anyBusy && onAbortGroup && (
                            <Button size="sm" variant="ghost" onClick={onAbortGroup}>
                                <Square size={13} aria-hidden="true" />
                                {t("bots.stopGroup")}
                            </Button>
                        )}
                    </div>

                    <section className="bot-config-drawer__section">
                        <h4 className="bot-config-drawer__section-title">
                            {t("bots.drawerMembersTitle", { count: members.length })}
                        </h4>
                        <div className="bot-config-drawer__kv">
                            <span>{t("bots.relayLimitLabel")}</span>
                            <code>{group.relayLimit}</code>
                        </div>
                        <ul className="bot-config-drawer__list">
                            {members.map((member) => {
                                const live = groupMemberStatuses[member.id];
                                const memberState = botStatusById[member.id] ?? live?.state;
                                const running =
                                    memberState === "thinking" || memberState === "speaking";
                                return (
                                    <li
                                        key={member.id}
                                        className={`bot-config-drawer__member-row${running ? " is-live" : ""}`}
                                    >
                                        <BotAvatar
                                            bot={member}
                                            size="sm"
                                            liveState={botStatusById[member.id] ?? live?.state}
                                        />
                                        <div className="bot-config-drawer__member-meta">
                                            <span className="bot-config-drawer__member-name">
                                                {member.name}
                                            </span>
                                            <span className="bot-config-drawer__member-sub">
                                                @{member.handle}
                                                {live && live.state !== "idle"
                                                    ? ` · ${
                                                          live.state === "speaking"
                                                              ? t("bots.stateSpeaking")
                                                              : live.state === "error"
                                                                ? t("bots.stateError")
                                                                : t("bots.stateThinking")
                                                      }`
                                                    : ""}
                                            </span>
                                        </div>
                                        <div className="bot-config-drawer__member-actions">
                                            {onInspectMemberSession &&
                                                group.memberSessionIds?.[member.id] && (
                                                    <IconButton
                                                        size="sm"
                                                        aria-label={t("bots.inspectGroupSession")}
                                                        title={t("bots.inspectGroupSession")}
                                                        onClick={() =>
                                                            onInspectMemberSession(
                                                                member.id,
                                                                group.id,
                                                            )
                                                        }
                                                    >
                                                        <ArrowUpRight
                                                            size={14}
                                                            strokeWidth={1.6}
                                                            aria-hidden="true"
                                                        />
                                                    </IconButton>
                                                )}
                                            <IconButton
                                                size="sm"
                                                aria-label={t("bots.drawerOpenDm")}
                                                title={t("bots.drawerOpenDm")}
                                                onClick={() => onOpenBot(member.id)}
                                            >
                                                <MessageSquare size={13} aria-hidden="true" />
                                            </IconButton>
                                            <IconButton
                                                size="sm"
                                                aria-label={t("bots.drawerEditProfile")}
                                                title={t("bots.drawerEditProfile")}
                                                onClick={() => onEditBot(member.id)}
                                            >
                                                <Settings2 size={13} aria-hidden="true" />
                                            </IconButton>
                                        </div>
                                    </li>
                                );
                            })}
                        </ul>
                    </section>

                    <section className="bot-config-drawer__section">
                        <div className="bot-config-drawer__section-head">
                            <h4 className="bot-config-drawer__section-title">
                                {t("bots.drawerInboundBindings")}
                            </h4>
                            <Button
                                size="sm"
                                variant="ghost"
                                onClick={() => onOpenConfigView("channels")}
                            >
                                <Radio size={12} aria-hidden="true" />
                                {t("bots.drawerManageChannels")}
                            </Button>
                        </div>
                        {bindings.length === 0 ? (
                            <p className="bot-config-drawer__empty">{t("bots.drawerNoBindings")}</p>
                        ) : (
                            <ul className="bot-config-drawer__list">
                                {bindings.map((b) => (
                                    <li key={b.id} className="bot-config-drawer__binding-row">
                                        <code>{b.channelId}</code>
                                        <span>{b.chatId ?? t("bots.drawerAllChats")}</span>
                                    </li>
                                ))}
                            </ul>
                        )}
                    </section>
                </div>
            </RightPanel>
        );
    }

    if (!bot) return null;
    const botCwd = makeBotCwd(bot.id);
    const channelMode = bot.toolsPolicy.channels?.mode ?? "deny";

    return (
        <RightPanel
            className="bot-config-drawer right-panel-shell"
            title={t("bots.drawerBotTitle")}
            onClose={onClose}
            closeLabel={t("app.dismiss")}
            resizeHandleProps={resizeHandleProps}
            resizeLabel={resizeLabel}
        >
            <div className="bot-config-drawer__body">
                <div className="bot-config-drawer__hero">
                    <BotAvatar bot={bot} size="md" liveState={botStatusById[bot.id]} />
                    <div className="bot-config-drawer__hero-text">
                        <div className="bot-config-drawer__name">
                            {bot.name}
                            {bot.isMaster && (
                                <span className="bot-master-badge">{t("bots.masterBadge")}</span>
                            )}
                        </div>
                        <div className="bot-config-drawer__handle">@{bot.handle}</div>
                        {bot.description && (
                            <p className="bot-config-drawer__desc">{bot.description}</p>
                        )}
                    </div>
                </div>

                <div className="bot-config-drawer__actions-row">
                    <Button size="sm" variant="default" onClick={() => onEditBot(bot.id)}>
                        <Settings2 size={13} aria-hidden="true" />
                        {t("bots.drawerEditProfile")}
                    </Button>
                    <Button size="sm" variant="ghost" onClick={() => onManageAssociations(botCwd)}>
                        <FolderGit2 size={13} aria-hidden="true" />
                        {t("bots.manageAssociations")}
                    </Button>
                </div>

                <BotAssociatedDirs client={client} botCwd={botCwd} />

                <section className="bot-config-drawer__section">
                    <h4 className="bot-config-drawer__section-title">
                        {t("bots.drawerCapabilitiesTitle")}
                    </h4>
                    <div className="bot-config-drawer__kv">
                        <span>{t("bots.modelLabel")}</span>
                        <code>
                            {bot.model
                                ? `${bot.model.provider}/${bot.model.modelId}`
                                : t("bots.inheritDefault")}
                        </code>
                    </div>
                    <div className="bot-config-drawer__kv">
                        <span>{t("bots.fsToolsLabel")}</span>
                        <span>
                            {bot.toolsPolicy.fsTools === "read-only"
                                ? t("bots.fsReadOnly")
                                : bot.toolsPolicy.fsTools === "deny"
                                  ? t("bots.fsDeny")
                                  : t("bots.fsAllow")}
                        </span>
                    </div>
                    <div className="bot-config-drawer__kv">
                        <span>{t("bots.unattendedPolicyLabel")}</span>
                        <span>
                            {(bot.toolsPolicy.unattendedPolicy ?? "read-only") === "queue-approval"
                                ? t("bots.unattendedQueueApproval")
                                : (bot.toolsPolicy.unattendedPolicy ?? "read-only") ===
                                    "allow-scoped"
                                  ? t("bots.unattendedAllowScoped")
                                  : t("bots.unattendedReadOnly")}
                        </span>
                    </div>
                    <div className="bot-config-drawer__kv">
                        <span>{t("bots.channelsPolicyLabel")}</span>
                        <span>
                            {channelMode === "allowlist"
                                ? bot.toolsPolicy.channels?.allowedChannels?.join(", ") ||
                                  t("bots.channelsPolicyAllowlist")
                                : t("bots.channelsPolicyDeny")}
                        </span>
                    </div>
                    <div className="bot-config-drawer__quick-links">
                        <Button
                            size="sm"
                            variant="ghost"
                            onClick={() => onOpenConfigView("agents")}
                        >
                            <FileText size={13} aria-hidden="true" />
                            {t("bots.openAgents")}
                        </Button>
                        <Button
                            size="sm"
                            variant="ghost"
                            onClick={() => onOpenConfigView("skills")}
                        >
                            <Sparkles size={13} aria-hidden="true" />
                            {t("bots.openSkills")}
                        </Button>
                        <Button
                            size="sm"
                            variant="ghost"
                            onClick={() => onOpenConfigView("memory")}
                        >
                            <Brain size={13} aria-hidden="true" />
                            {t("bots.openMemory")}
                        </Button>
                    </div>
                </section>

                <section className="bot-config-drawer__section">
                    <div className="bot-config-drawer__section-head">
                        <h4 className="bot-config-drawer__section-title">
                            {t("bots.drawerJobsTitle", { count: botJobs.length })}
                        </h4>
                        <Button
                            size="sm"
                            variant="ghost"
                            onClick={() => onOpenConfigView("schedules")}
                        >
                            <CalendarClock size={12} aria-hidden="true" />
                            {t("bots.drawerManageJobs")}
                        </Button>
                    </div>
                    {notice && (
                        <p className="bot-config-drawer__notice" role="status">
                            {notice}
                        </p>
                    )}
                    {botJobs.length === 0 ? (
                        <p className="bot-config-drawer__empty">{t("bots.drawerNoJobs")}</p>
                    ) : (
                        <ul className="bot-config-drawer__list">
                            {botJobs.map((job) => (
                                <li key={job.id} className="bot-config-drawer__job-row">
                                    <div className="bot-config-drawer__job-meta">
                                        <span className="bot-config-drawer__job-name">
                                            {job.name}
                                        </span>
                                        <code className="bot-config-drawer__job-sched">
                                            {formatJobSchedule(job.schedule, (mins) =>
                                                t("bots.scheduleEveryMinutes", { count: mins }),
                                            )}
                                        </code>
                                    </div>
                                    <div className="bot-config-drawer__job-controls">
                                        <IconButton
                                            size="sm"
                                            aria-label={t("bots.drawerRunJobNow")}
                                            title={t("bots.drawerRunJobNow")}
                                            disabled={runningJobId === job.id}
                                            onClick={() => void handleRunNow(job)}
                                        >
                                            <Play size={12} aria-hidden="true" />
                                        </IconButton>
                                        <Switch
                                            checked={job.enabled}
                                            disabled={togglingJobId === job.id}
                                            onChange={(checked) =>
                                                void handleToggleJob(job, checked)
                                            }
                                            label={job.name}
                                        />
                                    </div>
                                </li>
                            ))}
                        </ul>
                    )}
                </section>

                <section className="bot-config-drawer__section">
                    <div className="bot-config-drawer__section-head">
                        <h4 className="bot-config-drawer__section-title">
                            {t("bots.drawerInboundBindings")}
                        </h4>
                        <Button
                            size="sm"
                            variant="ghost"
                            onClick={() => onOpenConfigView("channels")}
                        >
                            <Radio size={12} aria-hidden="true" />
                            {t("bots.drawerManageChannels")}
                        </Button>
                    </div>
                    {bindings.length === 0 ? (
                        <p className="bot-config-drawer__empty">{t("bots.drawerNoBindings")}</p>
                    ) : (
                        <ul className="bot-config-drawer__list">
                            {bindings.map((b) => (
                                <li key={b.id} className="bot-config-drawer__binding-row">
                                    <code>{b.channelId}</code>
                                    <span>{b.chatId ?? t("bots.drawerAllChats")}</span>
                                </li>
                            ))}
                        </ul>
                    )}
                </section>
            </div>
        </RightPanel>
    );
}
