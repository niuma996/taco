import type { ExtensionToolCandidate } from "@taco-ai/extension-api";

// The factories return schemas without loading pdf-lib, including for tools.list.
export function pdfToolCandidates(): ExtensionToolCandidate[] {
    return [
        {
            name: "pdfMerge",
            summary:
                "Merge PDF files into one. Inputs are taken in order; pass `pages` to pick " +
                "specific pages.",
            loading: "deferred",
            load: async () => (await import("./pdfTools.ts")).createPdfMergeTool(),
        },
        {
            name: "pdfSplit",
            summary: "Split a PDF into one file per page range. Ranges are 1-based and inclusive.",
            loading: "deferred",
            load: async () => (await import("./pdfTools.ts")).createPdfSplitTool(),
        },
        {
            name: "pdfFill",
            summary:
                "Fill a PDF form's fields and write the result. List the fields with " +
                "pdfFields first.",
            loading: "deferred",
            load: async () => (await import("./pdfTools.ts")).createPdfFillTool(),
        },
        {
            name: "pdfFields",
            summary:
                "List a PDF form's fields — names, kinds, and current values. Read-only; " +
                "use before pdfFill.",
            loading: "deferred",
            load: async () => (await import("./pdfTools.ts")).createPdfFieldsTool(),
        },
    ];
}
