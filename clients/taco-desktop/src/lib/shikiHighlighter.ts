/**
 * Shared shiki highlighter for chat markdown, file previews, and tool cards.
 *
 * Uses `shiki/core` with a curated set of common development/config grammars
 * and the two app themes (`github-light`, `github-dark`) instead of importing
 * the full `shiki` bundle (~346 grammars + 60+ themes). Preloads the most
 * common languages and lazy-loads the rest on demand.
 */

import {
    createHighlighterCore,
    type HighlighterCore,
    type LanguageRegistration,
    type ThemeRegistration,
} from "shiki/core";
import { createOnigurumaEngine } from "shiki/engine/oniguruma";

export type ShikiHighlighter = HighlighterCore;

export const SHIKI_THEMES = { light: "github-light", dark: "github-dark" } as const;

type ThemeModule = { default: ThemeRegistration };
type LangModule = { default: LanguageRegistration | LanguageRegistration[] };
type LangLoader = () => Promise<LangModule>;

const THEME_LOADERS: readonly (() => Promise<ThemeModule>)[] = [
    () => import("shiki/themes/github-light.mjs"),
    () => import("shiki/themes/github-dark.mjs"),
];

/** Curated grammar set loaded on demand (covers all PREVIEW_LANGUAGES + common dev/infra fences). */
const CURATED_LANG_LOADERS = {
    typescript: () => import("shiki/langs/typescript.mjs"),
    tsx: () => import("shiki/langs/tsx.mjs"),
    javascript: () => import("shiki/langs/javascript.mjs"),
    jsx: () => import("shiki/langs/jsx.mjs"),
    json: () => import("shiki/langs/json.mjs"),
    jsonc: () => import("shiki/langs/jsonc.mjs"),
    json5: () => import("shiki/langs/json5.mjs"),
    shellscript: () => import("shiki/langs/shellscript.mjs"),
    shellsession: () => import("shiki/langs/shellsession.mjs"),
    python: () => import("shiki/langs/python.mjs"),
    diff: () => import("shiki/langs/diff.mjs"),
    markdown: () => import("shiki/langs/markdown.mjs"),
    mdx: () => import("shiki/langs/mdx.mjs"),
    yaml: () => import("shiki/langs/yaml.mjs"),
    toml: () => import("shiki/langs/toml.mjs"),
    rust: () => import("shiki/langs/rust.mjs"),
    go: () => import("shiki/langs/go.mjs"),
    html: () => import("shiki/langs/html.mjs"),
    css: () => import("shiki/langs/css.mjs"),
    scss: () => import("shiki/langs/scss.mjs"),
    less: () => import("shiki/langs/less.mjs"),
    sql: () => import("shiki/langs/sql.mjs"),
    c: () => import("shiki/langs/c.mjs"),
    cpp: () => import("shiki/langs/cpp.mjs"),
    csharp: () => import("shiki/langs/csharp.mjs"),
    java: () => import("shiki/langs/java.mjs"),
    kotlin: () => import("shiki/langs/kotlin.mjs"),
    ruby: () => import("shiki/langs/ruby.mjs"),
    php: () => import("shiki/langs/php.mjs"),
    swift: () => import("shiki/langs/swift.mjs"),
    lua: () => import("shiki/langs/lua.mjs"),
    vue: () => import("shiki/langs/vue.mjs"),
    svelte: () => import("shiki/langs/svelte.mjs"),
    astro: () => import("shiki/langs/astro.mjs"),
    xml: () => import("shiki/langs/xml.mjs"),
    ini: () => import("shiki/langs/ini.mjs"),
    graphql: () => import("shiki/langs/graphql.mjs"),
    docker: () => import("shiki/langs/docker.mjs"),
    mermaid: () => import("shiki/langs/mermaid.mjs"),
    makefile: () => import("shiki/langs/makefile.mjs"),
    cmake: () => import("shiki/langs/cmake.mjs"),
    proto: () => import("shiki/langs/proto.mjs"),
    powershell: () => import("shiki/langs/powershell.mjs"),
    bat: () => import("shiki/langs/bat.mjs"),
    nginx: () => import("shiki/langs/nginx.mjs"),
    hcl: () => import("shiki/langs/hcl.mjs"),
    terraform: () => import("shiki/langs/terraform.mjs"),
    nix: () => import("shiki/langs/nix.mjs"),
    zig: () => import("shiki/langs/zig.mjs"),
    elixir: () => import("shiki/langs/elixir.mjs"),
    dart: () => import("shiki/langs/dart.mjs"),
    scala: () => import("shiki/langs/scala.mjs"),
    r: () => import("shiki/langs/r.mjs"),
    perl: () => import("shiki/langs/perl.mjs"),
    groovy: () => import("shiki/langs/groovy.mjs"),
    "objective-c": () => import("shiki/langs/objective-c.mjs"),
    prisma: () => import("shiki/langs/prisma.mjs"),
    dotenv: () => import("shiki/langs/dotenv.mjs"),
    http: () => import("shiki/langs/http.mjs"),
    csv: () => import("shiki/langs/csv.mjs"),
    regex: () => import("shiki/langs/regex.mjs"),
    log: () => import("shiki/langs/log.mjs"),
    "git-commit": () => import("shiki/langs/git-commit.mjs"),
    "git-rebase": () => import("shiki/langs/git-rebase.mjs"),
} as const satisfies Record<string, LangLoader>;

export type CuratedLangId = keyof typeof CURATED_LANG_LOADERS;

export const CURATED_LANG_ALIASES: Readonly<Record<string, CuratedLangId>> = {
    ts: "typescript",
    mts: "typescript",
    cts: "typescript",
    js: "javascript",
    mjs: "javascript",
    cjs: "javascript",
    sh: "shellscript",
    bash: "shellscript",
    zsh: "shellscript",
    shell: "shellscript",
    console: "shellsession",
    py: "python",
    py3: "python",
    yml: "yaml",
    md: "markdown",
    rs: "rust",
    golang: "go",
    htm: "html",
    rb: "ruby",
    cs: "csharp",
    "c#": "csharp",
    "c++": "cpp",
    cc: "cpp",
    cxx: "cpp",
    hpp: "cpp",
    hh: "cpp",
    h: "c",
    kt: "kotlin",
    kts: "kotlin",
    dockerfile: "docker",
    mmd: "mermaid",
    make: "makefile",
    mk: "makefile",
    protobuf: "proto",
    ps: "powershell",
    ps1: "powershell",
    pwsh: "powershell",
    batch: "bat",
    cmd: "bat",
    tf: "terraform",
    tfvars: "terraform",
    objc: "objective-c",
    "obj-c": "objective-c",
    env: "dotenv",
    patch: "diff",
    gql: "graphql",
    pl: "perl",
    ex: "elixir",
    exs: "elixir",
    conf: "ini",
    cfg: "ini",
    properties: "ini",
    svg: "xml",
    xsl: "xml",
    plist: "xml",
    regexp: "regex",
};

// These two keys are the grammars' own primary names inside Shiki
// (`makefile.mjs` registers `name: "make"` with alias `"makefile"`, and
// `regex.mjs` registers `name: "regexp"` with alias `"regex"`). Passing them
// back into `createHighlighterCore({ langAlias })` triggers a circular alias error.
const NATIVE_GRAMMAR_NAME_ALIASES: ReadonlySet<string> = new Set(["make", "regexp"]);
const SHIKI_LANG_ALIAS: Record<string, string> = Object.fromEntries(
    Object.entries(CURATED_LANG_ALIASES).filter(
        ([alias]) => !NATIVE_GRAMMAR_NAME_ALIASES.has(alias),
    ),
);

/** Loaded up front; everything else in `CURATED_LANG_LOADERS` loads on first use. */
const PRELOADED_LANGS: readonly CuratedLangId[] = [
    "typescript",
    "tsx",
    "javascript",
    "jsx",
    "json",
    "jsonc",
    "shellscript",
    "python",
    "diff",
    "markdown",
    "yaml",
    "toml",
    "rust",
    "go",
    "html",
    "css",
    "sql",
];

/** Map a fence info string or file preview language id to a curated grammar id, or null. */
export function resolveCuratedLang(lang: string): CuratedLangId | null {
    const normalized = lang.trim().toLowerCase();
    if (!normalized) return null;
    if (Object.hasOwn(CURATED_LANG_LOADERS, normalized)) {
        return normalized as CuratedLangId;
    }
    if (Object.hasOwn(CURATED_LANG_ALIASES, normalized)) {
        return CURATED_LANG_ALIASES[normalized] ?? null;
    }
    return null;
}

let highlighter: HighlighterCore | null = null;
let highlighterPromise: Promise<HighlighterCore | null> | null = null;
const listeners = new Set<() => void>();
/**
 * Tracks canonical grammar ids that are actually loaded. `createHighlighterCore`
 * with `langAlias` reports every alias key inside `getLoadedLanguages()` even
 * before its target grammar chunk has been downloaded.
 */
const loadedCanonicalLangs = new Set<CuratedLangId>();
/** In-flight grammar loads, deduped per canonical language id. */
const inFlightLangs = new Map<CuratedLangId, Promise<void>>();

function notify(): void {
    for (const listener of listeners) listener();
}

function getOrCreateHighlighter(): Promise<HighlighterCore | null> {
    if (highlighterPromise) return highlighterPromise;
    highlighterPromise = Promise.all([
        Promise.all(THEME_LOADERS.map((load) => load().then((m) => m.default))),
        Promise.all(PRELOADED_LANGS.map((id) => CURATED_LANG_LOADERS[id]().then((m) => m.default))),
    ])
        .then(([themes, langs]) =>
            createHighlighterCore({
                themes,
                langs: langs.flat(),
                langAlias: SHIKI_LANG_ALIAS,
                engine: createOnigurumaEngine(import("shiki/wasm")),
            }),
        )
        .then((h) => {
            for (const id of PRELOADED_LANGS) loadedCanonicalLangs.add(id);
            highlighter = h;
            notify();
            return h;
        })
        .catch((err) => {
            console.warn("[taco] shiki failed to load; code blocks stay plain", err);
            return null;
        });
    return highlighterPromise;
}

export function subscribeHighlighter(listener: () => void): () => void {
    void getOrCreateHighlighter();
    listeners.add(listener);
    return () => listeners.delete(listener);
}

/** The highlighter, or null while it is still loading (or failed to). */
export function getHighlighter(): HighlighterCore | null {
    return highlighter;
}

/**
 * Snapshot key reflecting which of `langs` are loaded in the shared highlighter.
 * Returns `""` when `langs` is empty or the highlighter is not yet ready, so
 * prose-only messages never re-parse on grammar loads and code-bearing messages
 * only re-parse when one of their own languages finishes loading.
 */
export function getLanguagesReadyKey(langs: readonly string[]): string {
    if (!highlighter || langs.length === 0) return "";
    let key = "1:";
    for (const lang of langs) {
        const canonical = resolveCuratedLang(lang);
        if (canonical !== null && loadedCanonicalLangs.has(canonical)) {
            key += `${lang},`;
        }
    }
    return key;
}

const FENCE_RE = /^ {0,3}(?:`{3,}|~{3,})[ \t]*([^\s`{]+)/gm;

/** Languages named by fence info strings in `markdown` (remark's `lang`: the first word). */
export function fenceLanguages(markdown: string): string[] {
    const out = new Set<string>();
    for (const match of markdown.matchAll(FENCE_RE)) {
        if (match[1]) out.add(match[1]);
    }
    return [...out];
}

function loadCanonicalLanguage(h: HighlighterCore, id: CuratedLangId): Promise<void> {
    const existing = inFlightLangs.get(id);
    if (existing) return existing;
    const promise = CURATED_LANG_LOADERS[id]()
        .then((mod) => h.loadLanguage(mod.default))
        .then(
            () => {
                loadedCanonicalLangs.add(id);
                inFlightLangs.delete(id);
                notify();
            },
            (err) => {
                inFlightLangs.delete(id);
                console.warn("[taco] shiki grammar failed to load", id, err);
            },
        );
    inFlightLangs.set(id, promise);
    return promise;
}

/**
 * Start loading any curated grammar in `langs` that is not loaded yet. Unknown
 * names are ignored — those blocks stay plain. No-op until the highlighter is
 * ready; callers re-run when `getLanguagesReadyKey` changes.
 */
export function ensureLanguages(langs: readonly string[]): void {
    const h = highlighter;
    if (!h || langs.length === 0) return;
    const missing = new Set<CuratedLangId>();
    for (const lang of langs) {
        const canonical = resolveCuratedLang(lang);
        if (canonical && !loadedCanonicalLangs.has(canonical) && !inFlightLangs.has(canonical)) {
            missing.add(canonical);
        }
    }
    for (const id of missing) {
        void loadCanonicalLanguage(h, id);
    }
}

/**
 * Highlight a snippet through the shared singleton, returning `null` for plain
 * text, unsupported languages, or load failures so callers fall back to `<pre>`.
 */
export async function highlightCodeToHtml(code: string, lang: string): Promise<string | null> {
    if (lang === "text") return null;
    const canonical = resolveCuratedLang(lang);
    if (!canonical) return null;
    const h = await getOrCreateHighlighter();
    if (!h) return null;
    if (!loadedCanonicalLangs.has(canonical)) {
        await loadCanonicalLanguage(h, canonical);
    }
    if (!loadedCanonicalLangs.has(canonical)) return null;
    return h.codeToHtml(code, {
        lang: canonical,
        themes: SHIKI_THEMES,
        defaultColor: false,
    });
}
