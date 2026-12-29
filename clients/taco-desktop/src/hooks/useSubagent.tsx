/**
 * SubagentContext — splits stable actions/metadata (SubagentActionsContext) from
 * frequently changing live transcript selectors (SubagentStreamsContext) so
 * inline agent cards do not re-render on every workspace event.
 */

import type { AgentRuntime } from "@taco-ai/protocol";
import { createContext, type ReactNode, useContext, useMemo } from "react";
import type { UiMessage } from "../lib/chat/chatUtils";
import type { SubagentEntry } from "../lib/chat/subagentList";

export interface SubagentActionsContextValue {
    cwd: string;
    loadSubagentHistory: (subSessionId: string) => Promise<void>;
    /**
     * Opens the given child session in the right-side panel. The inline card is
     * only an entry point now — the child stream renders in exactly one place.
     */
    openInPanel: (subSessionId: string) => void;
    agentTypeFor: (subSessionId: string) => string | undefined;
    /** Engine runtime of a subagent definition, resolved from the workspace catalog. */
    agentRuntimeFor: (agentType: string) => AgentRuntime | undefined;
    /** Keep the selected child's cache alive until the returned release runs. */
    holdSubagentSession?: (subSessionId: string) => () => void;
}

export interface SubagentStreamsContextValue {
    /**
     * Reads the canonical child transcript, updated by both live events and history pulls.
     */
    liveMessagesFor: (subSessionId: string) => UiMessage[];
    /**
     * Reads the canonical child transcript once history has loaded.
     * Returns a stable empty array until history has loaded.
     */
    historyMessagesFor: (subSessionId: string) => UiMessage[];
}

export interface SubagentContextValue
    extends SubagentActionsContextValue,
        SubagentStreamsContextValue {}

const SubagentActionsContext = createContext<SubagentActionsContextValue | null>(null);
const SubagentStreamsContext = createContext<SubagentStreamsContextValue | null>(null);

export interface SubagentProviderProps {
    cwd: string;
    loadSubagentHistory: (subSessionId: string) => Promise<void>;
    /**
     * Provider reads the canonical child session. Transcript changes update the context.
     */
    liveMessagesFor: (subSessionId: string) => UiMessage[];
    historyMessagesFor: (subSessionId: string) => UiMessage[];
    openInPanel: (subSessionId: string) => void;
    agentRuntimeFor?: (agentType: string) => AgentRuntime | undefined;
    holdSubagentSession?: (subSessionId: string) => () => void;
    children: ReactNode;
    entries?: readonly SubagentEntry[];
}

const noAgentRuntimeFor = (): AgentRuntime | undefined => undefined;

export function SubagentProvider({
    cwd,
    loadSubagentHistory,
    liveMessagesFor,
    historyMessagesFor,
    openInPanel,
    agentRuntimeFor = noAgentRuntimeFor,
    holdSubagentSession,
    children,
    entries,
}: SubagentProviderProps) {
    const actionsValue = useMemo<SubagentActionsContextValue>(
        () => ({
            cwd,
            loadSubagentHistory,
            openInPanel,
            holdSubagentSession,
            agentTypeFor: (id: string) =>
                entries?.find((entry) => entry.subSessionId === id)?.agentType,
            agentRuntimeFor,
        }),
        [cwd, loadSubagentHistory, openInPanel, agentRuntimeFor, holdSubagentSession, entries],
    );
    const streamsValue = useMemo<SubagentStreamsContextValue>(
        () => ({
            liveMessagesFor,
            historyMessagesFor,
        }),
        [liveMessagesFor, historyMessagesFor],
    );
    return (
        <SubagentActionsContext.Provider value={actionsValue}>
            <SubagentStreamsContext.Provider value={streamsValue}>
                {children}
            </SubagentStreamsContext.Provider>
        </SubagentActionsContext.Provider>
    );
}

export function useSubagentActions(): SubagentActionsContextValue {
    const ctx = useContext(SubagentActionsContext);
    if (!ctx) {
        throw new Error("useSubagentActions must be used inside <SubagentProvider>");
    }
    return ctx;
}

export function useSubagent(): SubagentContextValue {
    const actions = useContext(SubagentActionsContext);
    const streams = useContext(SubagentStreamsContext);
    const value = useMemo(
        () => (actions && streams ? { ...actions, ...streams } : null),
        [actions, streams],
    );
    if (!value) {
        throw new Error("useSubagent must be used inside <SubagentProvider>");
    }
    return value;
}
