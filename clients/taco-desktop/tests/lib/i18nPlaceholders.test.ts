/**
 * Locale strings must actually interpolate through i18next.
 *
 * The static placeholder rules ({{name}} syntax, en/zh parity) live in
 * `scripts/check-i18n.mjs`; this file keeps the end-to-end check that a
 * rendered message really substitutes its values.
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
