import type { SandboxBackend, SandboxStatus } from "@taco-ai/protocol";

export interface SandboxPolicy {
    readonly enabled: boolean;
    readonly cwd: string;
    readonly writableRoots: readonly string[];
    readonly readOnlyDirs?: readonly string[];
    readonly denyReadFiles: readonly string[];
    readonly denyReadDirs: readonly string[];
    readonly readOnly: boolean;
    readonly network: "allow" | "deny";
}

export interface SpawnSpec {
    readonly command: string;
    /** Null means run `command` through Unix `/bin/sh -c`; non-null is explicit argv. */
    readonly args: readonly string[] | null;
    readonly cwd: string;
    readonly env: NodeJS.ProcessEnv;
}

export interface SandboxWrapResult {
    readonly applied: boolean;
    readonly backend: SandboxBackend;
    readonly spec: SpawnSpec;
}

export interface SandboxStrategy {
    readonly id: SandboxBackend;
    probe(): Promise<SandboxStatus>;
    wrap(spec: SpawnSpec, policy: SandboxPolicy): Promise<SandboxWrapResult>;
}
