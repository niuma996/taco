/**
 * Memory plugin exports. Layout: ~/.taco/memory/MEMORY.md (user append-only H2 sections) and projects/<workspaceKey>/*.md topic files with frontmatter (workspaceKey = sha256(cwd) 16-hex prefix).
 */

export {
    MemoryExtractorImpl,
    sliceForExtraction,
} from "./local/extractor.ts";
export {
    hashOf,
    LocalMemoryStore,
    parseTopicFrontmatter,
    readProjectTopics,
    workspaceKey,
} from "./local/store.ts";

export { NoOpMemoryStore } from "./noopStore.ts";
export type {
    MemoryExtractor,
    MemoryStore,
} from "./types.ts";
export { MemoryConflictError } from "./types.ts";
