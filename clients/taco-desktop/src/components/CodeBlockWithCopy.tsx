/**
 * react-markdown components.pre override wrapping fenced code blocks with a copy header above shiki's tokenized <pre>.
 * Overrides pre (not code): react-markdown v10 dropped the inline prop and shiki replaces <pre> with a .shiki fragment (no language-* class), leaving inline code indistinguishable on code. Fenced blocks emit pre; inline code never does.
 * Language tag comes from AssistantMarkdown's shiki captureLanguage transformer on shiki's own <pre> (a pre-shiki rehype plugin would miss it) and arrives as data-language.
 * Before grammar load, the block is plain <pre><code> and language falls back to the code element's language-* class.
 */

import { Code, Workflow } from "lucide-react";
import { Children, type ComponentProps, isValidElement, type ReactNode, useState } from "react";
import { MermaidDiagram } from "./MermaidDiagram";
import { CopyButton } from "./ui/CopyButton.tsx";

type PreProps = ComponentProps<"pre"> & {
    /** Destructured so it is not spread onto the DOM (React 19 warns otherwise). */
    node?: unknown;
    /** Set by the shiki `captureLanguage` transformer (e.g. "python"). */
    "data-language"?: string;
};

/**
 * Recursively collect text from React children that arrive as a tree of
 * token spans produced by shiki. Returns the concatenated plain string.
 */
function collectText(children: ReactNode): string {
    let out = "";
    Children.forEach(children, (child) => {
        if (typeof child === "string" || typeof child === "number") {
            out += String(child);
        } else if (isValidElement(child)) {
            out += collectText((child.props as { children?: ReactNode }).children);
        }
    });
    return out;
}

/**
 * Language from the un-highlighted `<pre><code class="language-x">` remark
 * emits. Used until shiki has the grammar, so the header label and the mermaid
 * toggle don't change when highlighting lands.
 */
function fenceLanguage(children: ReactNode): string | undefined {
    let lang: string | undefined;
    Children.forEach(children, (child) => {
        if (lang !== undefined || !isValidElement(child)) return;
        const cls = (child.props as { className?: unknown }).className;
        if (typeof cls !== "string") return;
        const match = /(?:^|\s)language-(\S+)/.exec(cls);
        if (match) lang = match[1];
    });
    return lang;
}

export function CodeBlockWithCopy(props: PreProps) {
    const {
        className,
        children,
        ref: _ref,
        node: _node,
        "data-language": shikiLanguage,
        ...rest
    } = props;
    const language = shikiLanguage ?? fenceLanguage(children);
    const codeText = collectText(children);
    const label = language && language.length > 0 ? language : "code";
    const isMermaid = label.toLowerCase() === "mermaid";
    // Mermaid blocks default to the rendered diagram; the header toggle flips to source.
    const [showCode, setShowCode] = useState(false);

    const preElement = (
        <pre className={className} {...rest}>
            {children}
        </pre>
    );

    return (
        <div className="md-code-block">
            <div className="md-code-header">
                <span className="md-code-lang">{label}</span>
                <div className="md-code-actions">
                    {isMermaid && (
                        <button
                            type="button"
                            className="md-copy-btn"
                            onClick={() => setShowCode((v) => !v)}
                            aria-label={showCode ? "View diagram" : "View code"}
                            title={showCode ? "View diagram" : "View code"}
                        >
                            {showCode ? (
                                <Workflow size={13} aria-hidden="true" />
                            ) : (
                                <Code size={13} aria-hidden="true" />
                            )}
                        </button>
                    )}
                    <CopyButton
                        value={codeText}
                        className="md-copy-btn"
                        labels={{ idle: "Copy code", copied: "Copied", failed: "Copy failed" }}
                    />
                </div>
            </div>
            {isMermaid && !showCode ? (
                <MermaidDiagram code={codeText} fallback={preElement} />
            ) : (
                preElement
            )}
        </div>
    );
}
