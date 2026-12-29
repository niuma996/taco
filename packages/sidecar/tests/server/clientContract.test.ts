import assert from "node:assert/strict";
import { test } from "node:test";
import {
    asSessionId,
    asToolCallId,
    asWorkspaceId,
    ErrorCodes,
    RPC,
    type RpcRequest,
    readValidationIssues,
    SIDECAR_PROTOCOL_VERSION,
} from "@taco-ai/protocol";
import { createTypedRpc, describeRpcError, type RpcDispatch } from "@taco-ai/shared";
import { ProviderKeyStore } from "../../src/runtime/models/providerKeyStore.ts";
import type { WorkspaceRuntime } from "../../src/runtime/workspace.ts";
import { SidecarServer } from "../../src/server/server.ts";

test("session facade round-trips through JSON, server schemas, and the rename handler", async () => {
    const server = new SidecarServer({ providerKeyStore: new ProviderKeyStore({}) });
    const renames: Array<[string, string]> = [];
    let resolutions = 0;
    server.ensureWorkspace = async () => {
        resolutions++;
        return {
            renameSession: async (id: string, name: string) => {
                renames.push([id, name]);
            },
        } as unknown as WorkspaceRuntime;
    };
    const dispatch: RpcDispatch = {
        call: async <P, R>(method: string, _workspace: unknown, params: P): Promise<R> => {
            const request = JSON.parse(
                JSON.stringify({ id: "rename", method, params }),
            ) as RpcRequest;
            const response = await server.dispatchRpc(request);
            if (!response.ok) throw new Error(response.error.code);
            return JSON.parse(JSON.stringify(response.result)) as R;
        },
        callProcess: async () => {
            throw new Error("session must use workspace routing");
        },
    };
    const client = createTypedRpc(dispatch);
    const workspace = asWorkspaceId("/w");
    const sessionId = asSessionId("s");
    assert.deepEqual(await client.sessionRename({ workspace, sessionId, name: "" }), {
        renamed: true,
    });
    assert.deepEqual(renames, [["s", ""]]);
    // Exercise malformed JavaScript input, which bypasses TypeScript.
    await assert.rejects(
        client.sessionRename({ workspace, sessionId, name: 42 as never }),
        /invalid_params/,
    );
    assert.equal(resolutions, 1, "schema rejection must precede workspace/handler access");
});

test("session optional fields reach server validation without being lost or coerced", async () => {
    const server = new SidecarServer({ providerKeyStore: new ProviderKeyStore({}) });
    const received: RpcRequest[] = [];
    // Stop at runtime resolution: no model or transcript is needed to verify the gate.
    server.ensureWorkspace = async () => {
        throw new Error("contract gate passed");
    };
    const dispatch: RpcDispatch = {
        call: async <P, R>(method: string, _workspace: unknown, params: P): Promise<R> => {
            const request = JSON.parse(
                JSON.stringify({ id: String(received.length), method, params }),
            );
            received.push(request);
            const response = await server.dispatchRpc(request);
            assert.equal(response.ok, false);
            if (!response.ok) {
                assert.equal(response.error.code, ErrorCodes.Internal);
                assert.match(response.error.message, /contract gate passed/);
            }
            return undefined as R;
        },
        callProcess: async () => {
            throw new Error("wrong route");
        },
    };
    const client = createTypedRpc(dispatch);
    const workspace = asWorkspaceId("/w");
    const id = asSessionId("s");
    await client.sessionCreate({ workspace });
    await client.sessionAttach({ workspace, sessionId: id, thinkingLevel: "max" });
    await client.sessionPrompt({
        workspace,
        sessionId: id,
        text: "",
        images: [{ type: "image", data: "AAA", mimeType: "image/png" }],
        uiLocale: "zh",
        model: { provider: "p", id: "m" },
    });
    assert.equal(received[0].method, RPC.sessionCreate);
    assert.deepEqual(received[0].params, { workspace: "/w" });
    assert.deepEqual(received[1].params, { workspace: "/w", sessionId: "s", thinkingLevel: "max" });
    assert.deepEqual(received[2].params, {
        workspace: "/w",
        sessionId: "s",
        text: "",
        images: [{ type: "image", data: "AAA", mimeType: "image/png" }],
        uiLocale: "zh",
        model: { provider: "p", id: "m" },
    });
});

test("no-param facade calls survive JSON omission at the real server gate", async () => {
    const server = new SidecarServer({ providerKeyStore: new ProviderKeyStore({}) });
    const dispatch: RpcDispatch = {
        call: async () => {
            throw new Error("wrong route");
        },
        callProcess: async <P, R>(method: string, params: P): Promise<R> => {
            const request = JSON.parse(JSON.stringify({ id: "list", method, params }));
            assert.equal("params" in request, false);
            const response = await server.dispatchRpc(request);
            assert.equal(response.ok, true);
            return (response.ok ? response.result : undefined) as R;
        },
    };
    assert.deepEqual(await createTypedRpc(dispatch).workspaceList(), []);
});

test("every facade method serializes a payload accepted by its registered schema", async () => {
    const { rpcSchemas, rpcContract } = await import("@taco-ai/protocol");
    const { Value } = await import("typebox/value");
    const keys = Object.keys(rpcContract) as Array<keyof typeof rpcContract>;
    const checked = new Set<string>();
    function validate(method: string, params: unknown, process: boolean) {
        const key = keys.find((key) => RPC[key] === method);
        assert.ok(key, method);
        assert.equal(rpcContract[key].scope, process ? "process" : "workspace", method);
        const wire = JSON.parse(JSON.stringify({ method, params }));
        assert.deepEqual(Value.Errors(rpcSchemas[key], wire.params), [], method);
        checked.add(method);
    }
    const client = createTypedRpc({
        call: async (method, _workspace, params) => {
            validate(method, params, false);
            return undefined as never;
        },
        callProcess: async (method, params) => {
            validate(method, params, true);
            return undefined as never;
        },
    });
    const workspace = asWorkspaceId("/w");
    const id = asSessionId("s");
    await client.initialize({ protocolVersion: SIDECAR_PROTOCOL_VERSION, clientCapabilities: {} });
    await client.workspaceList();
    await client.botsList({});
    await client.botsGet({ botId: "alpha" });
    await client.botsCreate({ name: "Alpha", templateId: "engineer" });
    await client.botsUpdate({ botId: "alpha", name: "Alpha 2" });
    await client.botsDelete({ botId: "alpha", purge: false });
    await client.botsOnboard({ botId: "alpha", uiLocale: "en" });
    await client.botChannelsListBindings({ channelId: "wecom" });
    await client.botChannelsSetBinding({
        channelId: "wecom",
        target: { kind: "bot", botId: "alpha" },
        enabled: true,
    });
    await client.botChannelsDeleteBinding({ bindingId: "bcb-1" });
    await client.botGroupsList();
    await client.botGroupsGet({ groupId: "squad" });
    await client.botGroupsCreate({ name: "Squad", memberBotIds: ["alpha"] });
    await client.botGroupsUpdate({ groupId: "squad", relayLimit: 4 });
    await client.botGroupsDelete({ groupId: "squad" });
    await client.botGroupsHistory({ groupId: "squad", limit: 20 });
    await client.botGroupsSend({ groupId: "squad", text: "hi @alpha" });
    await client.botGroupsAbort({ groupId: "squad" });
    await client.botTemplatesList();
    await client.botTemplatesSaveFromBot({ botId: "alpha" });
    await client.botTemplatesImportDir({ dirPath: "/tmp/tpl" });
    await client.botTemplatesDelete({ templateId: "custom-tpl" });
    await client.gitInspect({ workspace });
    await client.gitInit({ workspace });
    await client.worktreeList({ workspace });
    await client.worktreeCreate({ workspace, name: "feature" });
    await client.worktreeCreate({ workspace, name: "feature", base: "head" });
    await client.worktreeCreate({ workspace, name: "feature", base: "default" });
    await client.worktreeRemove({ workspace, path: "/worktrees/feature" });
    await client.worktreeCleanup({ workspace });
    await client.worktreeCleanup({ workspace, maxAgeDays: 14, maxCount: 15 });
    await client.sessionList({ workspace });
    await client.sessionCreate({ workspace });
    await client.sessionFork({ workspace, sessionId: id, entryId: "entry" });
    await client.sessionFork({
        workspace,
        sessionId: id,
        entryId: "entry",
        position: "before",
        title: "Forked",
        uiLocale: "en",
    });
    await client.sessionAttach({ workspace, sessionId: id });
    await client.sessionDetach({ workspace, sessionId: id });
    await client.sessionDelete({ workspace, sessionId: id });
    await client.sessionRename({ workspace, sessionId: id, name: "renamed" });
    await client.sessionHistory({ workspace, sessionId: id });
    await client.artifactInspect({ workspace, sessionId: id, artifactId: "a".repeat(64) });
    await client.artifactRead({ workspace, sessionId: id, artifactId: "a".repeat(64), offset: 0 });
    await client.sessionEventsGet({ workspace, sessionId: id, afterSeq: 0 });
    await client.sessionSnapshotGet({ workspace, sessionId: id });
    await client.sessionTasksGet({ workspace, sessionId: id });
    await client.sessionTaskHistoryGet({ workspace, sessionId: id, listId: "list" });
    await client.sessionPlanStateGet({ workspace, sessionId: id });
    await client.sessionPrompt({ workspace, sessionId: id, text: "hello" });
    await client.sessionSteer({ workspace, sessionId: id, text: "redirect" });
    await client.sessionFollowUp({ workspace, sessionId: id, text: "later" });
    await client.sessionCancelQueued({ workspace, sessionId: id, entryId: "entry" });
    await client.sessionInterruptAndSendQueued({
        workspace,
        sessionId: id,
        entryIds: ["entry"],
    });
    await client.sessionSubmitAnswers({
        workspace,
        sessionId: id,
        toolCallId: asToolCallId("tool"),
        answers: { q: "answer" },
    });
    await client.sessionExitPlan({ workspace, sessionId: id });
    await client.sessionAbort({ workspace, sessionId: id });
    await client.subagentAbort({ workspace, subSessionId: id });
    await client.sessionSetModel({
        workspace,
        sessionId: id,
        provider: "provider",
        modelId: "model",
    });
    await client.sessionListModels({ workspace });
    await client.providersList({ workspace });
    await client.providersRevealKey({ workspace, providerId: "provider" });
    await client.sessionSetThinkingLevel({ workspace, sessionId: id, level: "max" });
    await client.sessionCompact({ workspace, sessionId: id, customInstructions: "brief" });
    await client.sessionContextInfo({ workspace, sessionId: id });
    await client.attachmentStage({ workspace, path: "/tmp/a.pdf" });
    await client.attachmentStage({ workspace, name: "a.txt", data: "AA", mimeType: "text/plain" });
    await client.sessionPrompt({
        workspace,
        sessionId: id,
        text: "with files",
        uiLocale: "zh",
        attachments: ["a"],
    });
    await client.sessionSteer({ workspace, sessionId: id, text: "with files", attachments: ["a"] });
    await client.sessionFollowUp({
        workspace,
        sessionId: id,
        text: "with files",
        attachments: ["a"],
    });
    await client.commandPermissionResolve({
        workspace,
        requestId: "request",
        approved: true,
        scope: "once",
    });
    await client.workspaceEnsure({ cwd: workspace });
    await client.workspaceDispose({ cwd: workspace });
    await client.workspaceCleanupPreview({ cwd: workspace });
    await client.workspaceCleanup({ cwd: workspace });
    await client.workspaceAssociationsGet({ key: { scope: "workspace", id: workspace } });
    await client.workspaceAssociationsSet({
        key: { scope: "workspace", id: workspace },
        entries: [{ path: "/other" }],
    });
    await client.workspaceAssociationsResolve({ workspace });
    await client.workspaceReportOpened({ roots: [workspace] });
    await client.settingsGet();
    await client.settingsWrite({ global: { defaultModel: "m" } });
    await client.extensionsStatus();
    await client.extensionsConfigGet({ name: "example" });
    await client.extensionsConfigUpdate({ name: "example", values: { enabled: true }, unset: [] });
    await client.channelsList();
    await client.channelsSetArtifactDelivery({ channelId: "c", enabled: true });
    await client.channelsListConversations({});
    await client.channelsCreate({ name: "wechat" });
    await client.channelsBind({ channelId: "c", creds: { botId: "b", secret: "s" } });
    await client.channelsSubmitVerifyCode({ requestId: "r", code: "123" });
    await client.channelsUnbind({ channelId: "c" });
    await client.channelsRetry({ channelId: "c" });
    await client.channelsInstallSdk({ channelId: "c" });
    await client.imPolicyGet({ channelId: "c" });
    await client.imPolicySetChannelDefault({ channelId: "c", patch: { tools: { shell: null } } });
    await client.imPolicySetChatOverride({ channelId: "c", peerId: "p", chatId: "t", patch: {} });
    await client.imPolicyClearChatOverride({ channelId: "c", peerId: "p", chatId: "t" });
    await client.providersListModels({ providerId: "p" });
    await client.providersTestConnection({
        baseUrl: "https://example.com",
        api: "anthropic",
        apiKey: "",
        modelId: "m",
    });
    await client.toolsList({ workspace });
    await client.workList({});
    await client.workGet({ workId: "w-1" });
    await client.workRetryDelivery({ workId: "w-1" });
    await client.workCancel({ workId: "w-1", attemptId: "a-1" });
    await client.workQueueCancel({ queueId: `q-${"a".repeat(32)}`, revision: 0 });
    await client.workDelete({ workId: "w-1" });
    await client.agentsList({ workspace });
    await client.agentsContent({ workspace, agentType: "reviewer" });
    await client.agentsWrite({
        workspace,
        agentType: "reviewer",
        description: "Review",
        maxTurns: 10,
        systemPrompt: "",
    });
    await client.agentsDelete({ workspace, agentType: "reviewer" });
    await client.agentsRuntimeStatus({ runtime: "codex" });
    await client.agentsInstallRuntime({ runtime: "codex" });
    await client.skillsList({ workspace });
    await client.skillContent({ workspace, filePath: "/w/SKILL.md" });
    await client.skillsWrite({
        workspace,
        name: "review",
        description: "Review",
        body: "Body",
    });
    await client.skillsDelete({ workspace, name: "review" });
    await client.checkpointsList({ workspace });
    await client.checkpointsRestore({ workspace, checkpointId: "cp", sessionId: id });
    await client.memoryList({ workspace });
    await client.memoryRead({
        workspace,
        memoryLayer: "workspace",
        sourceId: "0123456789abcdef",
        id: "topic",
    });
    await client.memoryWrite({ workspace, content: "", baseHash: "hash" });
    await client.memoryDeleteTopic({ workspace, id: "topic", expectedContent: "" });
    await client.memoryRestoreTopic({ workspace, id: "topic" });
    await client.memoryDreamRun({ workspace });
    await client.memoryDreamApply({ workspace, previewId: "preview" });
    await client.memoryDreamDiscard({ workspace });
    await client.memoryDreamUndo({ workspace, reportId: "report" });
    await client.memoryUpsert({
        workspace,
        action: "add",
        id: "topic",
        name: "Topic",
        type: "project",
        content: "x",
    });
    await client.mcpListServers({});
    await client.mcpGetConfig({ id: "srv" });
    await client.mcpCreateConfig({ config: { id: "srv", transport: "stdio", command: "run" } });
    await client.mcpUpdateConfig({ id: "srv", patch: { enabled: false } });
    await client.mcpDeleteConfig({ id: "srv" });
    const expected = keys
        .filter((key) => !key.startsWith("jobs") && key !== "configPatch")
        .map((key) => RPC[key])
        .sort();
    assert.deepEqual([...checked].sort(), expected);
});

test("a schema rejection names the offending field on the wire", async () => {
    const server = new SidecarServer({ providerKeyStore: new ProviderKeyStore({}) });
    const response = await server.dispatchRpc({
        id: "bad-rename",
        method: RPC.sessionRename,
        params: { workspace: "/w", sessionId: "s", name: 42 },
    });
    assert.equal(response.ok, false);
    if (response.ok) return;
    assert.equal(response.error.code, ErrorCodes.InvalidParams);
    const issues = readValidationIssues(response.error.data);
    assert.ok(issues, "a schema failure must carry the field paths");
    assert.ok(
        issues.some((issue) => issue.path.includes("name")),
        `expected the offending field in ${JSON.stringify(issues)}`,
    );
    // The client renders exactly these issues into the message it shows.
    assert.match(
        describeRpcError(response.error.code, response.error.message, response.error.data),
        /\/name/,
    );
});
