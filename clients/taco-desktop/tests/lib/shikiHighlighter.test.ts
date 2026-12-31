import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { PREVIEW_LANGUAGES } from "../../src/lib/fileTypes.ts";
import {
    CURATED_LANG_ALIASES,
    getHighlighter,
    getLanguagesReadyKey,
    highlightCodeToHtml,
    resolveCuratedLang,
    SHIKI_THEMES,
} from "../../src/lib/shikiHighlighter.ts";

const DESKTOP_SRC_DIR = join(dirname(fileURLToPath(import.meta.url)), "../../src");

function collectSourceFiles(dir: string): string[] {
    const out: string[] = [];
    for (const entry of readdirSync(dir)) {
        const full = join(dir, entry);
        if (statSync(full).isDirectory()) {
            out.push(...collectSourceFiles(full));
        } else if (full.endsWith(".ts") || full.endsWith(".tsx")) {
            out.push(full);
        }
    }
    return out;
}

describe("shikiHighlighter curated bundle", () => {
    it("keeps src/ free of bare 'shiki' imports so all ~346 grammars are never bundled", () => {
        const offenders: string[] = [];
        const bareShikiImport = /\bfrom\s+["']shiki["']|\bimport\(\s*["']shiki["']\s*\)/;
        for (const file of collectSourceFiles(DESKTOP_SRC_DIR)) {
            if (bareShikiImport.test(readFileSync(file, "utf8"))) {
                offenders.push(file);
            }
        }
        assert.deepEqual(offenders, []);
    });

    it("covers every non-text language in PREVIEW_LANGUAGES", () => {
        const missing = Object.entries(PREVIEW_LANGUAGES)
            .filter(([, lang]) => lang !== "text" && resolveCuratedLang(lang) === null)
            .map(([ext, lang]) => `${ext}:${lang}`);
        assert.deepEqual(missing, []);
    });

    it("resolves common aliases and rejects prototype keys and dropped rare grammars", () => {
        assert.equal(resolveCuratedLang("ts"), "typescript");
        assert.equal(resolveCuratedLang("PY"), "python");
        assert.equal(resolveCuratedLang("sh"), "shellscript");
        assert.equal(resolveCuratedLang("bash"), "shellscript");
        assert.equal(resolveCuratedLang("yml"), "yaml");
        assert.equal(resolveCuratedLang("rs"), "rust");
        assert.equal(resolveCuratedLang("cs"), "csharp");
        assert.equal(resolveCuratedLang("dockerfile"), "docker");
        assert.equal(resolveCuratedLang("mmd"), "mermaid");
        assert.equal(resolveCuratedLang("console"), "shellsession");

        assert.equal(resolveCuratedLang("constructor"), null);
        assert.equal(resolveCuratedLang("__proto__"), null);
        assert.equal(resolveCuratedLang("abap"), null);
        assert.equal(resolveCuratedLang("unknown-lang"), null);
    });

    it("highlights every alias directly through codeToHtml (Markdown/rehype path) once its canonical grammar loads", async () => {
        // Warm up the singleton via a preloaded language first.
        const tsHtml = await highlightCodeToHtml("const x: number = 1;", "ts");
        assert.ok(tsHtml?.includes('class="shiki'));

        // A non-preloaded alias target must not be reported ready early just
        // because createHighlighterCore received `langAlias`.
        assert.equal(getLanguagesReadyKey(["console"]), "1:");

        // Load each unique canonical target once via highlightCodeToHtml.
        const targets = new Set(Object.values(CURATED_LANG_ALIASES));
        for (const target of targets) {
            const sample = await highlightCodeToHtml("x = 1", target);
            assert.ok(sample?.includes('class="shiki'), `failed to load canonical ${target}`);
        }
        assert.equal(getLanguagesReadyKey(["console"]), "1:console,");

        // Now verify the raw alias string (what @shikijs/rehype passes) works
        // for every alias — including `console` and the 20 extra aliases.
        const h = getHighlighter();
        assert.ok(h);
        for (const alias of Object.keys(CURATED_LANG_ALIASES)) {
            const html = h.codeToHtml("x = 1", {
                lang: alias,
                themes: SHIKI_THEMES,
                defaultColor: false,
            });
            assert.ok(html.includes('class="shiki'), `alias ${alias} failed codeToHtml`);
        }
    });

    it("returns null for plain text/unknown languages and highlights supported code", async () => {
        assert.equal(await highlightCodeToHtml("plain", "text"), null);
        assert.equal(await highlightCodeToHtml("code", "abap"), null);

        const tsHtml = await highlightCodeToHtml("const x: number = 1;", "ts");
        assert.ok(tsHtml?.includes('class="shiki'));
        assert.ok(tsHtml?.includes("const"));

        const pyHtml = await highlightCodeToHtml("print('hi')", "python");
        assert.ok(pyHtml?.includes('class="shiki'));
        assert.ok(pyHtml?.includes("print"));
    });
});
