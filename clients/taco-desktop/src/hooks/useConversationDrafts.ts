import type { MessageQuoteInput } from "@taco-ai/protocol";
import {
    type Dispatch,
    type SetStateAction,
    useEffect,
    useLayoutEffect,
    useMemo,
    useRef,
    useSyncExternalStore,
} from "react";
import type { ModelSelection } from "../components/settings/ModelPicker";
import type { StagedAttachment } from "../lib/attachments";
import {
    type ConversationDraftState,
    ConversationDrafts,
    type ConversationTarget,
    type DraftSubmission,
} from "../lib/chat/conversationDrafts";

export type { ConversationTarget } from "../lib/chat/conversationDrafts";

export interface UseConversationDraftsResult extends ConversationDraftState {
    setInput: Dispatch<SetStateAction<string>>;
    setAttachments: Dispatch<SetStateAction<StagedAttachment[]>>;
    setQuotes: Dispatch<SetStateAction<MessageQuoteInput[]>>;
    setSelectedModel: Dispatch<SetStateAction<ModelSelection | null>>;
    beginSubmission(): DraftSubmission | null;
    completeSubmission(snapshot: DraftSubmission, success: boolean | "unknown"): void;
    restoreTexts(target: ConversationTarget, texts: readonly string[]): void;
    restoreQuotes(target: ConversationTarget, quotes: readonly MessageQuoteInput[]): void;
    seedDraft(
        target: ConversationTarget,
        patch: {
            readonly input?: string;
            readonly quotes?: readonly MessageQuoteInput[];
            readonly attachments?: readonly StagedAttachment[];
        },
    ): void;
    migrateDraft(workspace: string, draftId: string, sessionId: string): void;
    release(target: ConversationTarget): void;
    recoverSubmission(id: number): void;
    dismissRecovery(id: number): void;
}

const emptyState: ConversationDraftState = {
    input: "",
    attachments: [],
    quotes: [],
    revision: 0,
    selectedModel: null,
    recoveries: [],
};

/**
 * Owns a ConversationDrafts store without subscribing the caller to draft edits.
 * Pass the store into leaf composers (via useConversationDrafts) so typing only
 * re-renders the composer subtree.
 */
export function useConversationDraftStore(): ConversationDrafts {
    const managerRef = useRef<ConversationDrafts | null>(null);
    if (!managerRef.current) managerRef.current = new ConversationDrafts();
    const manager = managerRef.current;
    const lifetime = useRef(0);

    useEffect(() => {
        const generation = ++lifetime.current;
        return () => {
            // StrictMode replays effects synchronously. Defer final disposal so
            // that replay can keep the same manager and its live object URLs.
            queueMicrotask(() => {
                if (lifetime.current === generation) manager.dispose();
            });
        };
    }, [manager]);

    return manager;
}

/**
 * Mount once above the composer; selection changes never release draft ownership.
 * When `externalStore` is provided, the caller owns its lifetime and disposal.
 */
export function useConversationDrafts(
    target: ConversationTarget | null,
    initialModel: ModelSelection | null = null,
    externalStore?: ConversationDrafts,
): UseConversationDraftsResult {
    const managerRef = useRef<ConversationDrafts | null>(null);
    if (!externalStore && !managerRef.current) managerRef.current = new ConversationDrafts();
    const manager = externalStore ?? (managerRef.current as ConversationDrafts);
    const lifetime = useRef(0);
    useSyncExternalStore(manager.subscribe, manager.getVersion, manager.getVersion);
    const kind = target?.kind;
    const workspace = target?.workspace;
    const id = target?.kind === "session" ? target.sessionId : target?.draftId;
    const provider = initialModel?.provider;
    const modelId = initialModel?.id;
    const handle = useMemo(() => {
        if (!kind || workspace === undefined || id === undefined) return null;
        return manager.prepare(
            kind === "session"
                ? { kind, workspace, sessionId: id }
                : { kind, workspace, draftId: id },
            provider !== undefined && modelId !== undefined ? { provider, id: modelId } : null,
        );
    }, [manager, kind, workspace, id, provider, modelId]);

    useLayoutEffect(() => handle?.commit(), [handle]);

    useEffect(() => {
        if (externalStore) return;
        const generation = ++lifetime.current;
        return () => {
            // StrictMode replays effects synchronously. Defer final disposal so
            // that replay can keep the same manager and its live object URLs.
            queueMicrotask(() => {
                if (lifetime.current === generation) manager.dispose();
            });
        };
    }, [externalStore, manager]);

    return {
        ...(handle?.getSnapshot() ?? emptyState),
        setInput: handle?.setInput ?? (() => {}),
        setAttachments: handle?.setAttachments ?? (() => {}),
        setQuotes: handle?.setQuotes ?? (() => {}),
        setSelectedModel: handle?.setSelectedModel ?? (() => {}),
        beginSubmission: handle?.beginSubmission ?? (() => null),
        completeSubmission: manager.completeSubmission,
        restoreTexts: manager.restoreTexts,
        restoreQuotes: manager.restoreQuotes,
        seedDraft: manager.seedDraft,
        migrateDraft: manager.migrateDraft,
        release: manager.release,
        recoverSubmission: handle?.recoverSubmission ?? (() => {}),
        dismissRecovery: handle?.dismissRecovery ?? (() => {}),
    };
}
