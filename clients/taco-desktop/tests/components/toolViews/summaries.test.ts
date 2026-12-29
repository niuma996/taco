/**
 * Per-tool summary overrides — the head's input digest for tools whose useful
 * argument is not one of the default's guessed field names.
 *
 * Importing the entry point registers every view, so these assertions go
 * through the same resolveToolView path the card uses.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { defaultSummary } from "../../../src/components/toolViews/defaults.tsx";
import "../../../src/components/toolViews/index.ts";
import { resolveToolView } from "../../../src/components/toolViews/registry.ts";
import type { UiToolCall } from "../../../src/lib/chat/chatUtils.ts";

function call(name: string, args: unknown, rest: Partial<UiToolCall> = {}): UiToolCall {
    return { id: "c1", name, args, status: "ok", ...rest };
}

/**
 * Runs the registered summary for `name`, asserting one exists. `rest` carries
 * the fields a summary may read besides args — `details` for tools whose
 * resolved values only appear in the result, `status` for running cards.
 */
function summarize(name: string, args: unknown, rest: Partial<UiToolCall> = {}): unknown {
    const spec = resolveToolView(name);
    assert.ok(spec?.summary, `${name} should declare a summary`);
    return spec.summary(call(name, args, rest));
}

describe("grep / glob summary", () => {
    it("显示 pattern,而不是被 path 挤掉", () => {
        assert.equal(
            summarize("grep", { pattern: "createReadTool", path: "src" }),
            "createReadTool · src",
        );
    });

    it("省略 path 时只显示 pattern", () => {
        assert.equal(summarize("glob", { pattern: "src/**/*.ts" }), "src/**/*.ts");
    });

    it("长 path 走 shortPath 压缩", () => {
        const out = summarize("grep", {
            pattern: "x",
            path: "/a/very/long/absolute/path/to/some/dir",
        });
        assert.equal(typeof out, "string");
        assert.ok((out as string).includes("…"), `expected shortPath ellipsis, got ${out}`);
    });

    it("pattern 缺失 → 空(退回只显示工具名)", () => {
        assert.equal(summarize("grep", { path: "src" }), "");
        assert.equal(summarize("grep", {}), "");
    });
});

describe("default summary never dumps JSON", () => {
    /** Tools with no summary override, so they exercise the default. */
    const UNREGISTERED = [
        "memory",
        "jobsCreate",
        "jobsUpdate",
        "jobsGet",
        "jobsDelete",
        "jobsRunNow",
        "taskList",
        "jobsList",
    ];

    it("这些工具不注册 summary,走默认", () => {
        for (const name of UNREGISTERED) {
            assert.equal(resolveToolView(name)?.summary, undefined, name);
        }
    });

    it("结构化入参 → 头部为空,而不是 JSON 片段", () => {
        const cases: unknown[] = [
            { action: "add", id: "my-topic" },
            { job: { name: "nightly-sync", schedule: { kind: "cron", expr: "0 3 * * *" } } },
            { toolNames: "grep, glob" },
            { subSessionId: "s-1", prompt: "keep going" },
            { subSessionId: "s-1", prompt: "keep going", delivery: "followUp" },
            {},
        ];
        for (const args of cases) {
            const out = defaultSummary(call("anyTool", args));
            assert.equal(out, "", `expected no head digest, got: ${out}`);
        }
    });

    it("入参含常规字段名时仍给出摘要", () => {
        assert.equal(defaultSummary(call("x", { command: "ls -la" })), "ls -la");
        assert.ok(defaultSummary(call("x", { path: "/a/b/c.ts" })).length > 0);
        assert.ok(defaultSummary(call("x", { file_path: "/a/b/c.ts" })).length > 0);
    });

    it("args 不是对象 → 空", () => {
        assert.equal(defaultSummary(call("x", null)), "");
        assert.equal(defaultSummary(call("x", "raw")), "");
    });
});

describe("summary suppression", () => {
    it("body 已渲染输入的工具把 summary 显式置空", () => {
        for (const name of ["shell", "agent", "askUser", "planExit"]) {
            assert.equal(summarize(name, { command: "ls", subagent_type: "Explore" }), null, name);
        }
    });

    it("shell 注册在真实工具名下(旧的 bash/powershell 从未匹配)", () => {
        assert.ok(resolveToolView("shell")?.body, "shell should have a body");
    });
});
