import rehypeShikiFromHighlighter, { type RehypeShikiCoreOptions } from "@shikijs/rehype/core";
import { memo, type ReactNode, useMemo, useSyncExternalStore } from "react";
import Markdown, { type Options } from "react-markdown";
import remarkGfm from "remark-gfm";
import type { Highlighter } from "shiki";

import {
    ensureLanguages,
    fenceLanguages,
    getHighlighter,
    getLanguagesReadyKey,
    SHIKI_THEMES,
    subscribeHighlighter,
} from "../lib/shikiHighlighter";
import { hasUnclosedCodeFence, splitStreamingMarkdownBlocks } from "../lib/streamingMarkdownBlocks";
import { CodeBlockWithCopy } from "./CodeBlockWithCopy";
import { ScrollableTable } from "./ScrollableTable";

type ShikiTransformer = NonNullable<RehypeShikiCoreOptions["transformers"]>[number];
type PluginList = NonNullable<Options["rehypePlugins"]>;
type HighlightCache = NonNullable<RehypeShikiCoreOptions["cache"]>;

/**
 * Tag shiki's generated `<pre>` with the resolved language so the `pre`
 * override can render it in the block header. This must live in a shiki
 * transformer: `@shikijs/rehype` replaces the original `<pre>` node outright,
 * so a rehype plugin running earlier writes onto a node that never reaches
 * the output. hast's camelCase `dataLanguage` surfaces on the React side as
 * the `data-language` prop. Blocks without a `language-*` class are skipped
 * by rehype-shiki entirely, so this hook never fires for them.
 */
const captureLanguage: ShikiTransformer = {
    name: "taco:capture-language",
    pre(node) {
        node.properties ??= {};
        node.properties.dataLanguage = String(this.options.lang);
    },
};

interface HastParent {
    type: string;
    children?: HastParent[];
}

/**
 * Splice shiki's per-block `root` fragments into their parent. rehype-shiki
 * swaps a `<pre>` for a keyless root, so a block rendered plain first (grammar
 * still loading) and highlighted later changed element type in React's eyes —
 * the code block remounted, losing its toggle state and re-rendering any
 * mermaid diagram. Unwrapped, both renders are a `<pre>` at the same position.
 */
function unwrapShikiFragments() {
    const unwrap = (node: HastParent): void => {
        const kids = node.children;
        if (!kids) return;
        for (let i = 0; i < kids.length; i++) {
            const child = kids[i];
            if (child?.type === "root" && child.children) {
                kids.splice(i, 1, ...child.children);
                i += child.children.length - 1;
            } else if (child) {
                unwrap(child);
            }
        }
    };
    return (tree: HastParent) => unwrap(tree);
}

/**
 * Highlighted fragments by language + source, so a block is tokenized once
 * however often its message re-renders or remounts (switching back to a
 * session, expanding the render window). Oldest entries go first.
 */
class BoundedCache implements HighlightCache {
    private readonly map = new Map<string, ReturnType<HighlightCache["get"]>>();
    constructor(private readonly limit: number) {}
    get(key: string) {
        return this.map.get(key);
    }
    set(key: string, value: NonNullable<ReturnType<HighlightCache["get"]>>) {
        if (this.map.size >= this.limit) {
            const oldest = this.map.keys().next().value;
            if (oldest !== undefined) this.map.delete(oldest);
        }
        this.map.set(key, value);
        return this;
    }
}

// Module-level so every render passes the same references.
const REMARK_PLUGINS: NonNullable<Options["remarkPlugins"]> = [remarkGfm];
const NO_REHYPE_PLUGINS: PluginList = [];
const EMPTY_LANGS: readonly string[] = [];
const COMPONENTS = { pre: CodeBlockWithCopy, table: ScrollableTable };
const NOOP_SUBSCRIBE = (): (() => void) => () => undefined;

let shikiPlugins: { highlighter: Highlighter; plugins: PluginList } | null = null;

/** Built once per highlighter; plain markdown until it is ready. */
function rehypePluginsFor(highlighter: Highlighter | null): PluginList {
    if (!highlighter) return NO_REHYPE_PLUGINS;
    if (shikiPlugins?.highlighter !== highlighter) {
        const options: RehypeShikiCoreOptions = {
            themes: SHIKI_THEMES,
            defaultColor: false,
            transformers: [captureLanguage],
            cache: new BoundedCache(500),
            // Rendering is synchronous now, so a throw would take the whole
            // message down; a failed block just stays plain.
            onError: (err) => console.warn("[taco] shiki highlight failed", err),
        };
        shikiPlugins = {
            highlighter,
            plugins: [[rehypeShikiFromHighlighter, highlighter, options], unwrapShikiFragments],
        };
    }
    return shikiPlugins.plugins;
}

interface AssistantMarkdownProps {
    /** The raw markdown text to render. May be partial during streaming. */
    text: string;
    /** Optional className for the outer wrapper div. */
    className?: string;
    /**
     * Split completed prefix blocks into memoized chunks and defer Shiki on an
     * unclosed trailing code fence so streaming deltas avoid full-doc re-parses
     * and BoundedCache pollution.
     */
    streaming?: boolean;
    /** Extra element overrides merged over the defaults. Callers must memoize. */
    components?: Options["components"];
    /** Custom URL sanitizer (e.g. to allow an in-app scheme). Callers must memoize. */
    urlTransform?: Options["urlTransform"];
}

interface MarkdownChunkProps {
    text: string;
    skipHighlight: boolean;
    components?: Options["components"];
    urlTransform?: Options["urlTransform"];
}

/**
 * Renders one markdown root with no extra wrapper div so streaming chunks
 * remain direct children of `.md-assistant` and keep identical edge margins.
 */
const MarkdownChunk = memo(function MarkdownChunk({
    text,
    skipHighlight,
    components,
    urlTransform,
}: MarkdownChunkProps): ReactNode {
    const langs = useMemo(
        () => (skipHighlight ? EMPTY_LANGS : fenceLanguages(text)),
        [text, skipHighlight],
    );
    const hasFencedLangs = langs.length > 0;
    // Subscribe only when the chunk contains language-tagged code fences, and
    // only re-render when one of *this chunk's* languages loads.
    const langReadyKey = useSyncExternalStore(
        hasFencedLangs ? subscribeHighlighter : NOOP_SUBSCRIBE,
        () => getLanguagesReadyKey(langs),
    );
    const highlighter = hasFencedLangs ? getHighlighter() : null;
    // A no-op once loaded; the language-key change re-runs this render path.
    if (hasFencedLangs) {
        ensureLanguages(langs);
    }

    // Synchronous react-markdown re-parses on every render; parse only when
    // the text or this chunk's loaded grammars change.
    // biome-ignore lint/correctness/useExhaustiveDependencies: langReadyKey is the trigger — a newly loaded grammar for this chunk must re-highlight the same text.
    return useMemo(
        () => (
            <Markdown
                remarkPlugins={REMARK_PLUGINS}
                rehypePlugins={rehypePluginsFor(highlighter)}
                components={components ? { ...COMPONENTS, ...components } : COMPONENTS}
                urlTransform={urlTransform}
            >
                {text}
            </Markdown>
        ),
        [text, highlighter, langReadyKey, components, urlTransform],
    );
});

/**
 * Renders an assistant message body as GFM markdown with shiki-powered fenced
 * code highlighting and a per-block copy button.
 *
 * Rendered synchronously so a message mounts at its final height: the async
 * variant mounted every message empty and filled them in one by one, which
 * made a freshly opened conversation flash and jump while stick-to-bottom
 * chased it. Highlighting comes from a preloaded highlighter
 * (`lib/shikiHighlighter`); a block whose grammar is still loading renders
 * plain and recolours in place once it arrives — same lines, same height.
 *
 * Overrides `components.pre` rather than `components.code` — inline code
 * never wraps in `<pre>`, so `pre` cleanly separates the two rendering paths.
 */
export function AssistantMarkdown({
    text,
    className,
    streaming = false,
    components,
    urlTransform,
}: AssistantMarkdownProps) {
    const blocks = useMemo(
        () => (streaming ? splitStreamingMarkdownBlocks(text) : null),
        [text, streaming],
    );
    if (blocks) {
        const skipTailHighlight = blocks.tail.length > 0 && hasUnclosedCodeFence(blocks.tail);
        return (
            <div className={className ?? "md-assistant"}>
                {blocks.completed.map((block, index) => (
                    <MarkdownChunk
                        key={index}
                        text={block}
                        skipHighlight={false}
                        components={components}
                        urlTransform={urlTransform}
                    />
                ))}
                {blocks.tail.length > 0 && (
                    <MarkdownChunk
                        key={blocks.completed.length}
                        text={blocks.tail}
                        skipHighlight={skipTailHighlight}
                        components={components}
                        urlTransform={urlTransform}
                    />
                )}
            </div>
        );
    }

    return (
        <div className={className ?? "md-assistant"}>
            <MarkdownChunk
                text={text}
                skipHighlight={false}
                components={components}
                urlTransform={urlTransform}
            />
        </div>
    );
}
