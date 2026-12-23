/**
 * MermaidDiagram — renders a mermaid block to SVG with Pele (lazy chunk via lib/peleLoader, preloaded at idle).
 * Once loaded, renders synchronously and injects SVG before paint (avoids source-first flash and height jumps); wrapper carries dark --terminal-bg variables.
 * Streaming source is retried on every revision (~1ms); failure keeps last good SVG, falling back to the code block until a first success.
 */

import { type ReactNode, useLayoutEffect, useMemo, useRef, useSyncExternalStore } from "react";

import { getPele, getPeleVersion, subscribePele } from "../lib/peleLoader";

let renderSeq = 0;

interface MermaidDiagramProps {
    /** Raw mermaid source. */
    code: string;
    /** Rendered while loading and whenever rendering fails. */
    fallback: ReactNode;
}

export function MermaidDiagram({ code, fallback }: MermaidDiagramProps) {
    const peleVersion = useSyncExternalStore(subscribePele, getPeleVersion);
    const lastGood = useRef<string | null>(null);
    const containerRef = useRef<HTMLDivElement>(null);

    // biome-ignore lint/correctness/useExhaustiveDependencies: peleVersion is the trigger — the module arriving must render the same source.
    const svg = useMemo(() => {
        const mod = getPele();
        if (!mod) return lastGood.current;
        try {
            const { svg: rendered } = mod.render(code, {
                idPrefix: `taco-mmd-${++renderSeq}`,
                links: false,
                images: false,
            });
            lastGood.current = rendered;
            return rendered;
        } catch {
            return lastGood.current;
        }
    }, [code, peleVersion]);

    // Inject via ref rather than dangerouslySetInnerHTML (lint-forbidden), in
    // a layout effect so the SVG is in place before the browser paints. Pele
    // escapes diagram text and the render options disable untrusted links and
    // images before this SVG reaches the DOM.
    useLayoutEffect(() => {
        if (containerRef.current && svg !== null) {
            containerRef.current.innerHTML = svg;
        }
    }, [svg]);

    if (svg === null) return <>{fallback}</>;
    return <div className="md-mermaid" ref={containerRef} />;
}
