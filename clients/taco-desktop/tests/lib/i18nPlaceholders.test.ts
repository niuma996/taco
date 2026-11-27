/**
 * Locale placeholders must use i18next's `{{name}}` syntax.
 *
 * i18next interpolates `{{name}}`, not `{name}`: a single-brace placeholder
 * survives into the rendered string, so the file preview shows the literal
 * "{ext}" instead of the file's extension.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import i18next from "i18next";

const LOCALES = ["en", "zh"] as const;

function loadLocale(name: string): Record<string, unknown> {
    const url = new URL(`../../src/i18n/locales/${name}.json`, import.meta.url);
    return JSON.parse(readFileSync(url, "utf8"));
}

function collectStrings(value: unknown, path: string, out: Array<[string, string]>): void {
    if (typeof value === "string") {
        out.push([path, value]);
        return;
    }
    if (value && typeof value === "object") {
        for (const [key, child] of Object.entries(value)) {
            collectStrings(child, path ? `${path}.${key}` : key, out);
        }
    }
}

test("no locale string uses single-brace placeholders", () => {
    for (const locale of LOCALES) {
        const found: Array<[string, string]> = [];
        collectStrings(loadLocale(locale), "", found);
        for (const [path, value] of found) {
            const stripped = value.replace(/\{\{[^{}]*\}\}/g, "");
            assert.doesNotMatch(
                stripped,
                /\{[A-Za-z_][A-Za-z0-9_]*\}/,
                `${locale}.${path} uses a single-brace placeholder: ${value}`,
            );
        }
    }
});

test("the binary-file message substitutes the extension", async () => {
    for (const locale of LOCALES) {
        const instance = i18next.createInstance();
        await instance.init({
            resources: { [locale]: { translation: loadLocale(locale) } },
            lng: locale,
            fallbackLng: "en",
            interpolation: { escapeValue: false },
        });
        const message = instance.t("files.binaryFile", { ext: "pdf" });
        assert.match(message, /pdf/, `${locale} binaryFile did not substitute the extension`);
        assert.doesNotMatch(message, /\{ext\}/, `${locale} binaryFile kept the raw placeholder`);
    }
});
