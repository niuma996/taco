/**
 * streamingMarkdownBlocks pure-function tests — Node 22 built-in `node:test` runner via tsx.
 */

import { strict as assert } from "node:assert";
import { describe, it } from "node:test";

import {
    hasUnclosedCodeFence,
    splitStreamingMarkdownBlocks,
} from "../../src/lib/streamingMarkdownBlocks";

describe("splitStreamingMarkdownBlocks", () => {
    it("splits completed paragraphs, headings, and closed code blocks from the tail", () => {
        const text =
            "# Title\n\nFirst paragraph.\n\n```ts\nconst x = 1;\n```\n\nTrailing paragraph still streaming";
        assert.deepEqual(splitStreamingMarkdownBlocks(text), {
            completed: ["# Title", "First paragraph.", "```ts\nconst x = 1;\n```"],
            tail: "Trailing paragraph still streaming",
        });
    });

    it("keeps nested fences intact when the outer fence is longer", () => {
        const nested =
            "Intro\n\n````markdown\nExample:\n\n```ts\nconst a = 1;\n```\n\nStill inside outer fence";
        assert.deepEqual(splitStreamingMarkdownBlocks(nested), {
            completed: ["Intro"],
            tail: "````markdown\nExample:\n\n```ts\nconst a = 1;\n```\n\nStill inside outer fence",
        });
    });

    it("does not close a fence when a marker line carries an info string", () => {
        const text = "Before\n\n```markdown\n```ts\nconst a = 1;\n\nNext paragraph";
        assert.deepEqual(splitStreamingMarkdownBlocks(text), {
            completed: ["Before"],
            tail: "```markdown\n```ts\nconst a = 1;\n\nNext paragraph",
        });
    });

    it("does not treat inline triple-backtick code spans as opening fences", () => {
        const text = "Use ```foo``` inline.\n\nSecond paragraph";
        assert.deepEqual(splitStreamingMarkdownBlocks(text), {
            completed: ["Use ```foo``` inline."],
            tail: "Second paragraph",
        });
    });

    it("ignores 4-space indented fence markers per CommonMark", () => {
        const text = "```ts\nline1\n    ```\n\nleaked line";
        assert.deepEqual(splitStreamingMarkdownBlocks(text), {
            completed: [],
            tail: text,
        });
    });

    it("handles tilde fences with nesting and CRLF line endings", () => {
        const text = "Intro\r\n\r\n~~~~md\r\n~~~\r\ninner\r\n~~~\r\n\r\n~~~~\r\n\r\nAfter";
        const result = splitStreamingMarkdownBlocks(text);
        assert.equal(result.completed.length, 2);
        assert.equal(result.tail, "After");
        assert.equal(hasUnclosedCodeFence(text), false);
    });

    it("keeps loose lists, blockquotes, tables, and indented continuations joined", () => {
        const looseList = "Header\n\n1. One\n\n2. Two";
        assert.deepEqual(splitStreamingMarkdownBlocks(looseList), {
            completed: ["Header"],
            tail: "1. One\n\n2. Two",
        });

        const quote = "Intro\n\nLine 1\n\n> quoted";
        assert.deepEqual(splitStreamingMarkdownBlocks(quote), {
            completed: ["Intro"],
            tail: "Line 1\n\n> quoted",
        });

        const table = "Intro\n\nSummary\n\n| a | b |\n| - | - |";
        assert.deepEqual(splitStreamingMarkdownBlocks(table), {
            completed: ["Intro"],
            tail: "Summary\n\n| a | b |\n| - | - |",
        });

        const indented = "Intro\n\n- item\n\n  continuation";
        assert.deepEqual(splitStreamingMarkdownBlocks(indented), {
            completed: ["Intro"],
            tail: "- item\n\n  continuation",
        });
    });
});

describe("hasUnclosedCodeFence", () => {
    it("detects unclosed backtick, tilde, and nested fences", () => {
        assert.equal(hasUnclosedCodeFence("```ts\nconst x = 1;"), true);
        assert.equal(hasUnclosedCodeFence("~~~\nplain text"), true);
        assert.equal(hasUnclosedCodeFence("````md\n```ts\nconst x = 1;\n```"), true);
        assert.equal(hasUnclosedCodeFence("```md\n```ts\nstill open"), true);
        assert.equal(hasUnclosedCodeFence("```ts\nline1\n    ```"), true);
    });

    it("returns false for closed fences, inline spans, and plain prose", () => {
        assert.equal(hasUnclosedCodeFence("```ts\nconst x = 1;\n```"), false);
        assert.equal(hasUnclosedCodeFence("````md\n```ts\nconst x = 1;\n```\n````"), false);
        assert.equal(hasUnclosedCodeFence("Inline ```code``` span"), false);
        assert.equal(hasUnclosedCodeFence("    ```ts\n    const x = 1;"), false);
        assert.equal(hasUnclosedCodeFence("Just plain prose\n\nwith paragraphs"), false);
    });
});
