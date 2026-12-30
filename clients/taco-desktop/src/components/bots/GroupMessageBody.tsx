/**
 * Renders a group message body with highlighted `@all` / `@bot` mentions.
 * `@bot` chips are clickable and open that bot's profile; bot replies keep
 * full Markdown, user messages stay plain text.
 */

import type { ComponentPropsWithoutRef } from "react";
import { memo, useMemo, useRef } from "react";
import { defaultUrlTransform } from "react-markdown";
import {
    linkifyMentionsMarkdown,
    MENTION_HREF_PREFIX,
    type MentionFilterOptions,
    type MentionMember,
    parseMentionHref,
    splitMentions,
} from "../../lib/botMentions";
import { splitStreamingMarkdownBlocks } from "../../lib/streamingMarkdownBlocks";
import { AssistantMarkdown } from "../AssistantMarkdown";

export interface GroupMessageBodyProps {
    readonly content: string;
    readonly members: readonly MentionMember[];
    readonly markdown: boolean;
    /**
     * When true (live streaming draft), splits completed top-level markdown
     * blocks into memoized chunks so appending tokens only re-parses the tail.
     */
    readonly streaming?: boolean;
    /** When provided, only `@bot` mentions whose id is listed are rendered as wake-up pills. */
    readonly allowedMentionBotIds?: readonly string[];
    /** When false, `@all` / `@全体成员` stay plain text. */
    readonly allowAllMention?: boolean;
    readonly onOpenBot?: (botId: string) => void;
}

interface MarkdownBlockProps {
    readonly text: string;
    readonly members: readonly MentionMember[];
    readonly mentionOptions?: MentionFilterOptions;
    readonly components: NonNullable<Parameters<typeof AssistantMarkdown>[0]["components"]>;
}

const MemoizedMarkdownBlock = memo(function MemoizedMarkdownBlock({
    text,
    members,
    mentionOptions,
    components,
}: MarkdownBlockProps) {
    const linkified = useMemo(
        () => linkifyMentionsMarkdown(text, members, mentionOptions),
        [text, members, mentionOptions],
    );
    return (
        <AssistantMarkdown
            className="md-assistant"
            text={linkified}
            components={components}
            urlTransform={urlTransform}
        />
    );
});

interface MentionChipProps {
    readonly text: string;
    readonly botId?: string;
    readonly onOpenBot?: (botId: string) => void;
}

function MentionChip({ text, botId, onOpenBot }: MentionChipProps) {
    if (!botId) {
        return <span className="bot-mention bot-mention--all">{text}</span>;
    }
    return (
        <button
            type="button"
            className="bot-mention bot-mention--bot"
            onClick={() => onOpenBot?.(botId)}
            disabled={!onOpenBot}
        >
            {text}
        </button>
    );
}

const urlTransform = (url: string): string =>
    url.startsWith(MENTION_HREF_PREFIX) ? url : defaultUrlTransform(url);

export function GroupMessageBody({
    content,
    members,
    markdown,
    streaming = false,
    allowedMentionBotIds,
    allowAllMention,
    onOpenBot,
}: GroupMessageBodyProps) {
    const openRef = useRef(onOpenBot);
    openRef.current = onOpenBot;

    const mentionOptions = useMemo<MentionFilterOptions | undefined>(() => {
        if (allowedMentionBotIds === undefined && allowAllMention === undefined) {
            return undefined;
        }
        return {
            ...(allowedMentionBotIds !== undefined
                ? { allowedBotIds: new Set(allowedMentionBotIds) }
                : {}),
            ...(allowAllMention !== undefined ? { allowAll: allowAllMention } : {}),
        };
    }, [allowedMentionBotIds, allowAllMention]);

    const mentionOptionsRef = useRef(mentionOptions);
    mentionOptionsRef.current = mentionOptions;

    const components = useMemo(
        () => ({
            a: ({ href, children, ...rest }: ComponentPropsWithoutRef<"a">) => {
                const target = parseMentionHref(href);
                if (!target) {
                    return (
                        <a href={href} {...rest}>
                            {children}
                        </a>
                    );
                }
                const text = typeof children === "string" ? children : String(children ?? "");
                const opts = mentionOptionsRef.current;
                if (target.kind === "all") {
                    return opts?.allowAll === false ? (
                        <span>{text}</span>
                    ) : (
                        <MentionChip text={text} />
                    );
                }
                if (opts?.allowedBotIds && !opts.allowedBotIds.has(target.botId)) {
                    return <span>{text}</span>;
                }
                return (
                    <MentionChip
                        text={text}
                        botId={target.botId}
                        onOpenBot={openRef.current ? (id) => openRef.current?.(id) : undefined}
                    />
                );
            },
        }),
        [],
    );

    const streamingBlocks = useMemo(
        () => (markdown && streaming ? splitStreamingMarkdownBlocks(content) : null),
        [content, markdown, streaming],
    );

    const linkified = useMemo(
        () =>
            markdown && !streaming
                ? linkifyMentionsMarkdown(content, members, mentionOptions)
                : content,
        [content, markdown, streaming, members, mentionOptions],
    );

    if (markdown) {
        if (streamingBlocks) {
            return (
                <div className="md-assistant-stream">
                    {streamingBlocks.completed.map((block, idx) => (
                        <MemoizedMarkdownBlock
                            key={idx}
                            text={block}
                            members={members}
                            mentionOptions={mentionOptions}
                            components={components}
                        />
                    ))}
                    {streamingBlocks.tail.length > 0 && (
                        <MemoizedMarkdownBlock
                            text={streamingBlocks.tail}
                            members={members}
                            mentionOptions={mentionOptions}
                            components={components}
                        />
                    )}
                </div>
            );
        }
        return (
            <AssistantMarkdown
                className="md-assistant"
                text={linkified}
                components={components}
                urlTransform={urlTransform}
            />
        );
    }

    return (
        <>
            {splitMentions(content, members, mentionOptions).map((seg, idx) =>
                seg.kind === "text" ? (
                    <span key={`${seg.kind}-${idx}`}>{seg.text}</span>
                ) : (
                    <MentionChip
                        key={`${seg.kind}-${idx}`}
                        text={seg.text}
                        botId={seg.kind === "bot" ? seg.botId : undefined}
                        onOpenBot={onOpenBot}
                    />
                ),
            )}
        </>
    );
}
