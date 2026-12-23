/**
 * Node-only pi-harness re-export point (separate from ./types.ts keeping barrel browser-pure). Value export of NodeExecutionEnv re-exports both runtime class and type without upstream subpath import.
 */

export type { FileInfo, Result } from "@taco-ai/pi-harness/node";
export { FileError, NodeExecutionEnv } from "@taco-ai/pi-harness/node";
