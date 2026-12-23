import { availableParallelism } from "node:os";
import { defineConfig } from "vitest/config";

export default defineConfig({
    test: {
        environment: "happy-dom",
        // Keep 4 workers on small CI runners (shiki loading starved real timers at
        // CPU-count concurrency); 8 on larger hosts stays well clear of that edge.
        maxWorkers: Math.min(8, Math.max(4, availableParallelism())),
        testTimeout: 15000,
        // Only runs .test.tsx — other .test.ts go through the `pnpm test`
        // tsx --test path. Pure function + reducer unit tests use node:test;
        // React component tests use vitest. A glob (rather than an explicit
        // file list) keeps a newly added component test from being silently
        // skipped.
        include: ["tests/**/*.test.tsx"],
    },
});
