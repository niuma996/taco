import type { SandboxBackend, SandboxIsolationLevel, SandboxStatus } from "@taco-ai/protocol";

export interface SandboxPolicy {
    readonly enabled: boolean;
    readonly cwd: string;
    readonly writableRoots: readonly string[];
    /** Directories that Linux bwrap should create (0o700) before bind-mounting when missing. */
    readonly ensureWritableDirs?: readonly string[];
    readonly readOnlyDirs?: readonly string[];
    /** Directories blocked from writes even when an ancestor (e.g. `$HOME`) is writable. */
    readonly denyWriteDirs?: readonly string[];
    /** Files blocked from writes (without masking reads) even when an ancestor is writable. */
    readonly denyWriteFiles?: readonly string[];
    readonly denyReadFiles: readonly string[];
    readonly denyReadDirs: readonly string[];
    readonly readOnly: boolean;
    readonly network: "allow" | "deny";
    /** Fail closed: refuse shell execution if sandboxing is disabled or unavailable. */
    readonly requireSandbox?: boolean;
}

export interface SpawnSpec {
    readonly command: string;
    /** Null means run `command` through Unix `/bin/sh -c`; Windows strategies require explicit argv. */
    readonly args: readonly string[] | null;
    readonly cwd: string;
    readonly env: NodeJS.ProcessEnv;
}

export interface SandboxWrapResult {
    readonly applied: boolean;
    readonly backend: SandboxBackend;
    readonly isolationLevel?: SandboxIsolationLevel;
    readonly spec: SpawnSpec;
    readonly blocked?: boolean;
    readonly blockReason?: string;
    /** Optional teardown hook releasing ephemeral mountpoints after the command exits. */
    readonly cleanup?: () => void;
}

export interface SandboxStrategy {
    readonly id: SandboxBackend;
    probe(): Promise<SandboxStatus>;
    wrap(spec: SpawnSpec, policy: SandboxPolicy): Promise<SandboxWrapResult>;
}
