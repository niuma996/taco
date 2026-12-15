#!/usr/bin/env node
/**
 * check-i18n.mjs — validates desktop locale files (en.json / zh.json).
 *
 * Enforces: 1:1 key parity, non-empty values, matching {{placeholder}} sets,
 * and zero dead keys (unused across desktop src/tests and packages).
 * Exits 1 on any finding.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = process.cwd();
const LOCALES_DIR = join(ROOT, "clients/taco-desktop/src/i18n/locales");
const SCAN_ROOTS = [
    join(ROOT, "clients/taco-desktop/src"),
    join(ROOT, "clients/taco-desktop/tests"),
    join(ROOT, "packages"),
];
const EXCLUDE_DIRS = new Set([
    "node_modules",
    "dist",
    "build",
    "target",
    ".claude",
    ".git",
    "binaries",
    "gen",
    "locales",
]);
const SOURCE_EXT = /\.(ts|tsx|js|jsx|mjs|cjs)$/;
const PLURAL_SUFFIX = /_(zero|one|two|few|many|other)$/;

function walk(dir, out = []) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (EXCLUDE_DIRS.has(entry.name)) continue;
        const full = join(dir, entry.name);
        if (entry.isDirectory()) walk(full, out);
        else if (SOURCE_EXT.test(entry.name)) out.push(full);
    }
    return out;
}

function flatten(obj, prefix = "", out = {}) {
    for (const [k, v] of Object.entries(obj)) {
        const key = prefix ? `${prefix}.${k}` : k;
        if (v && typeof v === "object" && !Array.isArray(v)) {
            flatten(v, key, out);
        } else {
            out[key] = v;
        }
    }
    return out;
}

function extractPlaceholders(value) {
    if (typeof value !== "string") return [];
    return [
        ...new Set([...value.matchAll(/\{\{\s*([^}\s,]+)\s*(?:,[^}]*)?\}\}/g)].map((m) => m[1])),
    ].sort();
}

const en = flatten(JSON.parse(readFileSync(join(LOCALES_DIR, "en.json"), "utf8")));
const zh = flatten(JSON.parse(readFileSync(join(LOCALES_DIR, "zh.json"), "utf8")));

const enKeys = Object.keys(en);
const zhKeys = Object.keys(zh);
const findings = [];

for (const k of enKeys) {
    if (!(k in zh)) findings.push(`parity: missing in zh.json: ${k}`);
}
for (const k of zhKeys) {
    if (!(k in en)) findings.push(`parity: missing in en.json: ${k}`);
}

for (const [lang, map] of [
    ["en.json", en],
    ["zh.json", zh],
]) {
    for (const [k, v] of Object.entries(map)) {
        if (v === "" || (Array.isArray(v) && v.length === 0)) {
            findings.push(`empty: ${lang} has empty value for ${k}`);
        }
    }
}

for (const k of enKeys) {
    if (!(k in zh)) continue;
    const ev = extractPlaceholders(en[k]);
    const zv = extractPlaceholders(zh[k]);
    if (ev.length !== zv.length || ev.some((v, i) => v !== zv[i])) {
        findings.push(
            `placeholders: ${k} mismatch (en=[${ev.join(", ")}] vs zh=[${zv.join(", ")}])`,
        );
    }
}

// i18next interpolates `{{name}}`, not `{name}`: a single-brace placeholder
// survives into the rendered string, so the UI shows the literal "{ext}".
for (const [lang, map] of [
    ["en.json", en],
    ["zh.json", zh],
]) {
    for (const [k, v] of Object.entries(map)) {
        if (typeof v !== "string") continue;
        const stripped = v.replace(/\{\{[^{}]*\}\}/g, "");
        if (/\{[A-Za-z_][A-Za-z0-9_]*\}/.test(stripped)) {
            findings.push(`single-brace: ${lang} ${k} uses a single-brace placeholder: ${v}`);
        }
    }
}

const sourceFiles = SCAN_ROOTS.flatMap((root) => walk(root));
const code = sourceFiles.map((f) => readFileSync(f, "utf8")).join("\n");

const literals = new Set([...code.matchAll(/["'`]([A-Za-z][\w.-]*)["'`]/g)].map((m) => m[1]));
const templatePatterns = [...code.matchAll(/`([^`\n]*\$\{[^`\n]*)`/g)]
    .map((m) => m[1])
    .filter((s) => /^[A-Za-z][\w-]*\.[\w.-]*/.test(s) && !/\s/.test(s.replace(/\$\{[^}]*\}/g, "")))
    .map((s) => {
        const parts = s.split(/\$\{(?:[^{}]|\{[^{}]*\})*\}/);
        return new RegExp(
            `^${parts.map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(".+")}$`,
        );
    });

const allKeys = new Set([...enKeys, ...zhKeys]);
for (const k of allKeys) {
    const base = k.replace(PLURAL_SUFFIX, "");
    const used =
        literals.has(k) ||
        literals.has(base) ||
        templatePatterns.some((re) => re.test(k) || re.test(base));
    if (!used) {
        findings.push(`unused: ${k}`);
    }
}

if (findings.length > 0) {
    console.error(`check-i18n: found ${findings.length} issue(s):`);
    for (const f of findings) console.error(`  - ${f}`);
    process.exit(1);
}

console.log(`check-i18n: checked ${enKeys.length} keys across en/zh, 0 findings.`);
