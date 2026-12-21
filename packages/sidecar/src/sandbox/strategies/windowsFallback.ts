import type { SandboxStrategy } from "../types.ts";
import { createNoopStrategy } from "./noop.ts";

export function createWindowsFallbackStrategy(): SandboxStrategy {
    return createNoopStrategy("windows_unsupported");
}
