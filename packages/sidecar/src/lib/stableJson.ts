/**
 * Canonical JSON serialization independent of object key insertion order.
 * Object keys are sorted by UTF-16 code-unit order and properties whose values
 * are `undefined` are omitted (matching `JSON.stringify`).
 */
export function stableJson(value: unknown): string {
    if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
    if (value && typeof value === "object") {
        const entries = Object.entries(value as Record<string, unknown>)
            .filter(([, v]) => v !== undefined)
            .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
            .map(([k, v]) => `${JSON.stringify(k)}:${stableJson(v)}`);
        return `{${entries.join(",")}}`;
    }
    return JSON.stringify(value);
}
