/**
 * Pure helpers for user-message fork draft reconstruction and guarded fork
 * navigation, kept out of `AppChatStage` so both paths are unit-testable.
 */

import type {
    AttachmentStageResult,
    ForkSessionResult,
    MessageQuoteInput,
    SupportedLocale,
} from "@taco-ai/protocol";
import { ATTACHMENT_MAX_COUNT, type StagedAttachment, type StageInput } from "../attachments";
import type { UiMessage } from "./chatUtils";
import type { ConversationTarget } from "./conversationDrafts";

type UserMessage = Extract<UiMessage, { kind: "user" }>;

export interface PreparedForkUserDraft {
    readonly input: string;
    readonly quotes: MessageQuoteInput[];
    readonly attachments: StagedAttachment[];
    readonly skippedAttachment: boolean;
}

export interface PrepareForkUserDraftDeps {
    readonly stageAttachment: (
        source: StageInput,
        target: ConversationTarget,
    ) => Promise<AttachmentStageResult>;
    readonly toPreviewUrl?: (path: string) => string;
    readonly maxAttachments?: number;
}

/**
 * Rebuild a forked user message's composer draft, capping staged attachments
 * at `ATTACHMENT_MAX_COUNT` and preserving fallback paths from quoted media.
 */
export async function prepareForkUserDraft(
    message: UserMessage,
    target: ConversationTarget,
    deps: PrepareForkUserDraftDeps,
): Promise<PreparedForkUserDraft> {
    const maxAttachments = deps.maxAttachments ?? ATTACHMENT_MAX_COUNT;
    const toPreviewUrl = deps.toPreviewUrl ?? ((path) => path);
    const input = message.userSegments?.length
        ? message.userSegments
              .filter((s) => s.type === "text")
              .map((s) => s.text)
              .join("\n")
        : message.text;

    const quotes: MessageQuoteInput[] = (message.userSegments ?? []).flatMap((s) =>
        s.type === "quote" && s.kind === "text" && s.text?.trim()
            ? [
                  {
                      ...(s.role ? { role: s.role } : {}),
                      ...(s.messageId ? { messageId: s.messageId } : {}),
                      text: s.text,
                  },
              ]
            : [],
    );

    const staged: StagedAttachment[] = [];
    let skippedAttachment = false;

    const tryStagePath = async (path: string, name?: string) => {
        if (!path || staged.length >= maxAttachments) {
            skippedAttachment = true;
            return;
        }
        try {
            const res = await deps.stageAttachment({ path, ...(name ? { name } : {}) }, target);
            staged.push({
                ...res,
                ...(res.kind === "image" ? { previewUrl: toPreviewUrl(path) } : {}),
            });
        } catch {
            skippedAttachment = true;
        }
    };

    for (const attachment of message.attachments ?? []) {
        await tryStagePath(attachment.path, attachment.name);
    }
    for (const segment of message.userSegments ?? []) {
        if (segment.type !== "quote" || segment.kind === "text") continue;
        if (segment.attachment?.path) {
            await tryStagePath(
                segment.attachment.path,
                segment.name || segment.attachment.name || undefined,
            );
        } else {
            skippedAttachment = true;
        }
    }
    for (let i = 0; i < (message.images ?? []).length; i++) {
        const img = message.images?.[i];
        if (!img) continue;
        if (staged.length >= maxAttachments) {
            skippedAttachment = true;
            continue;
        }
        const ext = img.mimeType.split("/")[1]?.split("+")[0] || "png";
        try {
            const res = await deps.stageAttachment(
                {
                    name: `image-${i + 1}.${ext}`,
                    mimeType: img.mimeType,
                    data: img.data,
                },
                target,
            );
            staged.push({
                ...res,
                previewUrl: `data:${img.mimeType};base64,${img.data}`,
            });
        } catch {
            skippedAttachment = true;
        }
    }

    return { input, quotes, attachments: staged, skippedAttachment };
}

export interface RunForkMessageFlowDeps {
    readonly cwd: string;
    readonly sourceSessionId: string;
    readonly message: Extract<UiMessage, { kind: "user" | "assistant" }>;
    readonly entryId: string;
    readonly uiLocale?: SupportedLocale;
    readonly captureNavigationGuard: () => () => boolean;
    readonly forkSession: (
        cwd: string,
        sourceSessionId: string,
        opts: {
            readonly entryId: string;
            readonly position: "at" | "before";
            readonly uiLocale?: SupportedLocale;
        },
    ) => Promise<ForkSessionResult>;
    readonly stageAttachment: PrepareForkUserDraftDeps["stageAttachment"];
    readonly toPreviewUrl?: PrepareForkUserDraftDeps["toPreviewUrl"];
    readonly seedDraft: (
        target: ConversationTarget,
        patch: {
            readonly input?: string;
            readonly quotes?: readonly MessageQuoteInput[];
            readonly attachments?: readonly StagedAttachment[];
        },
    ) => void;
    readonly attachSession: (
        cwd: string,
        sessionId: string,
        isCurrent?: () => boolean,
    ) => Promise<boolean>;
}

export interface RunForkMessageFlowResult {
    readonly forked: ForkSessionResult;
    readonly attached: boolean;
    readonly skippedAttachment: boolean;
}

/**
 * Execute the fork sequence with a navigation guard captured before any await
 * so switching sessions/workspaces mid-fork never pulls the user back.
 */
export async function runForkMessageFlow(
    deps: RunForkMessageFlowDeps,
): Promise<RunForkMessageFlowResult> {
    const isCurrent = deps.captureNavigationGuard();
    const position = deps.message.kind === "user" ? "before" : "at";
    const forked = await deps.forkSession(deps.cwd, deps.sourceSessionId, {
        entryId: deps.entryId,
        position,
        ...(deps.uiLocale ? { uiLocale: deps.uiLocale } : {}),
    });

    if (!isCurrent()) {
        return { forked, attached: false, skippedAttachment: false };
    }

    let skippedAttachment = false;
    if (deps.message.kind === "user") {
        const stageTarget: ConversationTarget = {
            kind: "session",
            workspace: deps.cwd,
            sessionId: forked.sessionId,
        };
        const draft = await prepareForkUserDraft(deps.message, stageTarget, {
            stageAttachment: deps.stageAttachment,
            toPreviewUrl: deps.toPreviewUrl,
        });
        skippedAttachment = draft.skippedAttachment;
        if (!isCurrent()) {
            return { forked, attached: false, skippedAttachment };
        }
        deps.seedDraft(stageTarget, {
            input: draft.input,
            quotes: draft.quotes,
            attachments: draft.attachments,
        });
    }

    const attached = await deps.attachSession(deps.cwd, forked.sessionId, isCurrent);
    return { forked, attached, skippedAttachment };
}
