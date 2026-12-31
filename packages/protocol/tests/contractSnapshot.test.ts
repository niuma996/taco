import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, test } from "node:test";
import { exportProtocolSchema } from "../src/index.ts";

const FIXTURE_PATH = join(import.meta.dirname, "fixtures", "protocol-contract.schema.json");

const PERMISSIVE_GATE_METHODS = new Set(["initialize"]);
const SCHEMA_SHAPE_KEYS = ["type", "anyOf", "oneOf", "allOf", "const", "properties"] as const;

function compareCodeUnits(a: string, b: string): number {
    return a < b ? -1 : a > b ? 1 : 0;
}

function serializeContract(): string {
    return `${JSON.stringify(exportProtocolSchema(), null, 2)}\n`;
}

describe("protocol contract golden snapshot", () => {
    test("matches frozen protocol-contract.schema.json fixture", () => {
        const contract = exportProtocolSchema();
        const actual = `${JSON.stringify(contract, null, 2)}\n`;
        if (process.env.UPDATE_PROTOCOL_SNAPSHOT === "1") {
            mkdirSync(dirname(FIXTURE_PATH), { recursive: true });
            writeFileSync(FIXTURE_PATH, actual, "utf8");
            return;
        }
        const expected = JSON.parse(readFileSync(FIXTURE_PATH, "utf8")) as ReturnType<
            typeof exportProtocolSchema
        >;
        assert.deepEqual(
            contract,
            expected,
            "Protocol wire contract drifted from fixtures/protocol-contract.schema.json. " +
                "If this change is intentional, run UPDATE_PROTOCOL_SNAPSHOT=1 pnpm exec tsx --test packages/protocol/tests/contractSnapshot.test.ts && pnpm exec biome check --write packages/protocol/tests/fixtures/protocol-contract.schema.json and commit the updated fixture.",
        );
        assert.deepEqual(Object.keys(contract.rpc), Object.keys(expected.rpc));
        assert.deepEqual(Object.keys(contract.push), Object.keys(expected.push));
    });

    test("every RPC entry has a non-empty schema except explicit permissive gates", () => {
        const contract = exportProtocolSchema();
        for (const [method, entry] of Object.entries(contract.rpc)) {
            if (PERMISSIVE_GATE_METHODS.has(method)) continue;
            const hasShape = SCHEMA_SHAPE_KEYS.some((key) => key in entry.params);
            assert.equal(
                hasShape,
                true,
                `RPC method "${method}" params schema widened to an empty/untyped schema`,
            );
        }
    });

    test("push entries explicitly match schemaStatus with params presence", () => {
        const contract = exportProtocolSchema();
        for (const [method, entry] of Object.entries(contract.push)) {
            assert.equal(
                entry.schemaStatus === "declared",
                entry.params !== null,
                `Push method "${method}" has inconsistent schemaStatus (${entry.schemaStatus})`,
            );
        }
    });

    test("exportProtocolSchema is deterministic with sorted keys", () => {
        const first = serializeContract();
        const second = serializeContract();
        assert.equal(first, second);

        const contract = exportProtocolSchema();
        const rpcKeys = Object.keys(contract.rpc);
        const pushKeys = Object.keys(contract.push);
        assert.deepEqual(rpcKeys, [...rpcKeys].sort(compareCodeUnits));
        assert.deepEqual(pushKeys, [...pushKeys].sort(compareCodeUnits));
    });
});
