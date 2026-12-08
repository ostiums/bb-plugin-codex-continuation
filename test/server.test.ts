import assert from "node:assert/strict";
import { test } from "node:test";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import plugin from "../server.js";
import { hostContract, rpc } from "../contract.js";
import { pendingForkKey, savePendingFork } from "../pending-forks.js";
import { importedThreadId } from "../timeline-import.js";
import { decodeThreadFile } from "./thread-file.js";

const selected = {
  id: "00000000-0000-4000-8000-000000000001", title: "Synthetic session", cwd: "/synthetic/project",
  model: "gpt-6.2-sol", status: "idle", reason: null, updatedAt: 3000,
};
const projectId = "project-test";
const hostId = "host-test";
const project = {
  id: projectId, name: "Synthetic project", kind: "standard", gitRemoteUrl: null, createdAt: 0, updatedAt: 0,
  sources: [{ id: "source-test", projectId, hostId, type: "local_path", path: selected.cwd, isDefault: true, createdAt: 0, updatedAt: 0 }],
};
type Environment = Awaited<ReturnType<BbPluginApi["sdk"]["environments"]["get"]>>;
function environment(overrides: Partial<Environment> = {}): Environment {
  return {
    id: "env-test", projectId, hostId, path: selected.cwd, status: "ready", statusMessage: null,
    heldBy: null, additionalPaths: [], baseBranch: null, branchName: null, createdAt: 0, defaultBranch: null,
    environmentProviderId: "project-checkout", environmentProviderInstanceKey: null, environmentProviderSelection: null,
    hostLifecycle: "active", isGitRepo: false, isWorktree: false,
    lifecycle: { phase: "active", retireAt: null, teardown: null }, managed: false, mergeBaseBranch: null,
    name: null, updatedAt: 0, workspaceProvisionType: "unmanaged", ...overrides,
  };
}

function setup({ failHistoryOnce = false, forkRecovery = "available", unlinked = false, failForkOnce = false }: {
  unlinked?: boolean; failForkOnce?: boolean; failHistoryOnce?: boolean; forkRecovery?: "available" | "missing" | "error";
} = {}) {
  const fork = { ...selected, id: "00000000-0000-4000-8000-000000000002", title: "Synthetic session (fork)" };
  const nativeCalls: string[] = [];
  const nativeHostIds: string[] = [];
  const projects = unlinked ? [] : [project];
  const nativeSelections: Array<{ mode: string; sessionId: string }> = [];
  const host = createFakePluginHost({
    pluginId: "codex-continuation", experimental_hostEntry: true,
    experimental_callHostRpc: async ({ method, input, hostId: nativeHostId }) => {
      nativeHostIds.push(nativeHostId);
      nativeCalls.push(method);
      if (method === "selectRecent" || method === "resolve") {
        const selection = hostContract.resolve.input.parse(input);
        return { projectId: selection.projects.find((entry) => entry.roots.includes(selected.cwd))?.projectId ?? null,
          selected: { ...selected, id: selection.sessionId } };
      }
      if (method === "recent") return { sessions: [{ ...selected, projectId: projects[0]?.id ?? null, projectName: projects[0]?.name ?? "project" }] };
      if (method === "list") return [{ ...selected, projectId: projects[0]?.id ?? null }];
      if (method === "select") {
        const selection = hostContract.select.input.parse(input);
        nativeSelections.push(selection);
        if (selection.mode === "fork" && failForkOnce) { failForkOnce = false; throw new Error("Native fork response lost"); }
        if (selection.mode === "resume" && selection.sessionId === fork.id && forkRecovery !== "available") {
          throw new Error(forkRecovery === "missing" ? "This local Codex session is unavailable." : "Synthetic connection error");
        }
        return selection.mode === "fork" || selection.sessionId === fork.id ? fork : { ...selected, id: selection.sessionId };
      }
      if (method === "recoverFork") {
        const recovery = hostContract.recoverFork.input.parse(input);
        nativeSelections.push({ ...recovery, mode: "resume" });
        if (forkRecovery === "missing") return { status: "missing" };
        if (forkRecovery === "error") throw new Error("Synthetic connection error");
        return { status: "available", selected: fork };
      }
      if (method === "history") {
        if (failHistoryOnce) { failHistoryOnce = false; throw new Error("Synthetic history read failed"); }
        return { messages: [
        { id: "turn:user", turnId: "turn", role: "user", text: "Synthetic prompt", time: 1000 },
        { id: "turn:assistant", turnId: "turn", role: "assistant", text: "Synthetic response", time: 2000 },
      ], nextCursor: null };
      }
      throw new Error(`Unexpected host method ${method}`);
    },
  });
  const connected = new Map<string, { threadId: string; sessionId: string }>();
  const files: ReturnType<typeof decodeThreadFile>[] = [];
  const configure = (harness: typeof host.harness) => {
  harness.sdk.stub("projects.get", async () => project);
  harness.sdk.stub("projects.list", async () => projects);
  harness.sdk.stub("projects.create", async () => { if (!projects.length) projects.push(project); return project; });
  harness.sdk.stub("threads.events.list", async () => []);
  harness.sdk.stub("threads.queuedMessages.list", async () => []);
  harness.sdk.stub("threads.send", async () => ({ ok: true, delivery: "sent", messageSequence: 4 }));
  harness.sdk.stub("system.config", async () => ({ primaryHostId: hostId }));
  harness.sdk.stub("threads.list", async () => [...connected.values()].map(({ threadId }) => makeThreadResponse({ id: threadId, projectId })));
  harness.sdk.stub("threads.experimental_listPluginMetadata", async () => ({ threads: [...connected.values()].map(({ threadId, sessionId }) => ({
    threadId, metadata: { sessionId, hostId, cwd: selected.cwd },
  })) }));
  harness.sdk.stub("environments.list", async () => [environment()]);
  harness.sdk.stub("threads.experimental_import", async (input: unknown) => {
    assert.ok(typeof input === "object" && input !== null && "file" in input && input.file instanceof Uint8Array);
    const file = decodeThreadFile(input.file);
    files.push(file);
    const sessionId = file.events[0].providerThreadId;
    connected.set(sessionId, { threadId: file.header.threadId, sessionId });
    return { threadId: file.header.threadId, rows: file.events.length };
  });
  };
  configure(host.harness);
  plugin(host.bb);
  return { ...host, connected, files, nativeCalls, nativeSelections, fork, configure, projects, nativeHostIds };
}

test("concurrent resume and recent requests import one full thread and keep existing connections unchanged", async (t) => {
  const { harness, files, nativeCalls, connected } = setup();
  t.after(() => harness.lifecycle.dispose());
  const [resume, recent] = await Promise.all([
    harness.behavior.callRpc("connect", { projectId, sessionId: selected.id, mode: "resume" }),
    harness.behavior.callRpc("resumeRecent", { sessionId: selected.id }),
  ]);
  assert.deepEqual(resume, recent);
  assert.equal(files.length, 1);
  assert.equal(connected.size, 1);
  assert.equal(nativeCalls.filter((method) => method === "history").length, 1);
  const calls = harness.sdk.calls.length;
  assert.deepEqual(await harness.behavior.callRpc("connect", { projectId, sessionId: selected.id, mode: "resume" }), resume);
  assert.equal(files.length, 1);
  assert.equal(nativeCalls.filter((method) => method === "select").length, 1);
  assert.ok(harness.sdk.calls.length > calls);
  assert.equal(harness.sdk.callsTo("threads.spawn").length, 0);
  assert.equal(harness.sdk.callsTo("environments.experimental_create").length, 0);
});

test("recent creates a timeline in its matched project; fork binds a new native session and model", async (t) => {
  const { harness, files, fork } = setup();
  t.after(() => harness.lifecycle.dispose());
  await harness.behavior.callRpc("resumeRecent", { sessionId: selected.id });
  await harness.behavior.callRpc("connect", { projectId, sessionId: selected.id, mode: "fork" });
  assert.deepEqual(files.map((file) => file.header.threadId), [importedThreadId(hostId, selected.id), importedThreadId(hostId, fork.id)]);
  assert.ok(files.every((file) => file.header.projectId === projectId));
  assert.equal(files[1].events[0].providerThreadId, fork.id);
  assert.equal(files[1].rows.find((row) => row.table === "threads")?.values.model_override, selected.model);
});

test("creating a missing environment waits for the selected folder to become ready", async (t) => {
  const { harness, files } = setup();
  t.after(() => harness.lifecycle.dispose());
  harness.sdk.stub("environments.list", async () => []);
  harness.sdk.stub("environments.experimental_create", async () => environment({ status: "creating", path: null, heldBy: "user" }));
  harness.sdk.stub("environments.get", async () => environment({ heldBy: "user" }));
  await harness.behavior.callRpc("connect", { projectId, sessionId: selected.id, mode: "resume" });
  assert.equal(files.length, 1);
  assert.deepEqual(harness.sdk.callsTo("environments.experimental_create"), [[{
    projectId, hostId, provider: { id: "project-checkout", inputs: { path: selected.cwd } }, hold: "user",
  }]]);
  assert.equal(harness.sdk.callsTo("environments.get").length, 1);
});

test("another generation's creating environment is reused before it has a path", async (t) => {
  const { harness, files } = setup();
  t.after(() => harness.lifecycle.dispose());
  harness.sdk.stub("environments.list", async () => [environment({
    status: "creating", path: null, heldBy: "user",
    environmentProviderSelection: { machine: { type: "existing", hostId }, inputs: { path: selected.cwd } },
  })]);
  harness.sdk.stub("environments.get", async () => environment({ heldBy: "user" }));
  await harness.behavior.callRpc("connect", { projectId, sessionId: selected.id, mode: "resume" });
  assert.equal(files.length, 1);
  assert.equal(harness.sdk.callsTo("environments.experimental_create").length, 0);
});

test("environment reuse ignores stale teardown rows and prefers ready over pending", async (t) => {
  const { harness, files } = setup();
  t.after(() => harness.lifecycle.dispose());
  harness.sdk.stub("environments.list", async () => [
    environment({ id: "env-stale", lifecycle: { phase: "teardown", retireAt: null, teardown: { attempt: 1, needsRecovery: false, status: "running" } } }),
    environment({ id: "env-retiring", lifecycle: { phase: "retiring", retireAt: 1, teardown: null } }),
    environment({ id: "env-held", heldBy: "plugin:another-plugin" }),
    environment({ id: "env-error", status: "error" }),
    environment({ id: "env-pending", status: "provisioning" }),
    environment({ id: "env-healthy" }),
  ]);
  await harness.behavior.callRpc("connect", { projectId, sessionId: selected.id, mode: "resume" });
  assert.equal(files[0].rows.find((row) => row.table === "threads")?.values.environment_id, "env-healthy");
  assert.equal(harness.sdk.callsTo("environments.get").length, 0);
  assert.equal(harness.sdk.callsTo("environments.experimental_create").length, 0);
});

test("fork retry after failed history and a plugin reload reuses the saved native fork", async (t) => {
  const { harness, files, nativeSelections, fork, configure } = setup({ failHistoryOnce: true });
  t.after(() => harness.lifecycle.dispose());
  const input = { projectId, sessionId: selected.id, mode: "fork" };
  await assert.rejects(harness.behavior.callRpc("connect", input), /Synthetic history read failed/);
  const replacement = await harness.lifecycle.reload(plugin);
  t.after(() => replacement.harness.lifecycle.dispose());
  configure(replacement.harness);
  await replacement.harness.behavior.callRpc("connect", input);
  assert.deepEqual(nativeSelections.map(({ mode, sessionId }) => ({ mode, sessionId })), [
    { mode: "fork", sessionId: selected.id }, { mode: "resume", sessionId: fork.id },
  ]);
  assert.equal(files.length, 1);
  assert.equal(files[0].events[0].providerThreadId, fork.id);
  await replacement.harness.behavior.callRpc("connect", input);
  assert.equal(nativeSelections.filter(({ mode }) => mode === "fork").length, 2);
});

test("a disappeared pending native fork is replaced only after a confirmed missing result", async (t) => {
  const { harness, files, nativeSelections } = setup({ failHistoryOnce: true, forkRecovery: "missing" });
  t.after(() => harness.lifecycle.dispose());
  const input = { projectId, sessionId: selected.id, mode: "fork" };
  await assert.rejects(harness.behavior.callRpc("connect", input), /Synthetic history read failed/);
  await harness.behavior.callRpc("connect", input);
  assert.equal(nativeSelections.filter(({ mode }) => mode === "fork").length, 2);
  assert.equal(files.length, 1);
});

test("other saved fork errors preserve recovery metadata and never create another native fork", async (t) => {
  const { bb, harness, files, nativeSelections } = setup({ failHistoryOnce: true, forkRecovery: "error" });
  t.after(() => harness.lifecycle.dispose());
  const input = { projectId, sessionId: selected.id, mode: "fork" };
  await assert.rejects(harness.behavior.callRpc("connect", input), /Synthetic history read failed/);
  await assert.rejects(harness.behavior.callRpc("connect", input), /Synthetic connection error/);
  assert.equal(nativeSelections.filter(({ mode }) => mode === "fork").length, 1);
  assert.equal(files.length, 0);
  assert.equal((await bb.storage.kv.list("pending-fork/")).length, 1);
});

test("a noncancelled environment waiter retries after the shared operation owner's cancellation", async (t) => {
  const { harness, files } = setup();
  t.after(() => harness.lifecycle.dispose());
  const owner = new AbortController();
  let notifyEntered = () => {};
  const entered = new Promise<void>((resolve) => { notifyEntered = resolve; });
  let listCalls = 0;
  harness.sdk.stub("environments.list", async (input: unknown) => {
    if (++listCalls > 1) return [environment()];
    assert.ok(typeof input === "object" && input !== null && "signal" in input && input.signal instanceof AbortSignal);
    const signal = input.signal;
    notifyEntered();
    return new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
  });
  const first = harness.behavior.callRpc("connect", { projectId, sessionId: selected.id, mode: "resume" }, { signal: owner.signal });
  await entered;
  const secondId = "00000000-0000-4000-8000-000000000003";
  const second = harness.behavior.callRpc("connect", { projectId, sessionId: secondId, mode: "resume" });
  const results = Promise.allSettled([first, second]);
  await new Promise(setImmediate);
  owner.abort(new Error("Synthetic owner cancellation"));
  const [cancelled, completed] = await results;
  assert.equal(cancelled.status, "rejected");
  assert.equal(completed.status, "fulfilled");
  assert.equal(files.length, 1);
  assert.equal(files[0].events[0].providerThreadId, secondId);
  assert.equal(listCalls, 2);
});

test("the wrong working folder cannot publish a partial connection", async (t) => {
  const { harness, files } = setup();
  t.after(() => harness.lifecycle.dispose());
  harness.sdk.stub("environments.list", async () => [environment({
    status: "creating", path: null,
    environmentProviderSelection: { machine: { type: "existing", hostId }, inputs: { path: selected.cwd } },
  })]);
  harness.sdk.stub("environments.get", async () => environment({ path: "/wrong/project" }));
  await assert.rejects(harness.behavior.callRpc("connect", { projectId, sessionId: selected.id, mode: "resume" }), /different folder/);
  assert.equal(files.length, 0);
  assert.equal(harness.sdk.callsTo("threads.experimental_import").length, 0);
});

test("the public history RPC keeps its text-only response with the shared enriched host reader", async (t) => {
  const { harness } = setup();
  t.after(() => harness.lifecycle.dispose());
  harness.sdk.stub("threads.get", async () => makeThreadResponse({ id: "thr-test", providerId: "codex-continuation" }));
  harness.sdk.stub("threads.getPluginMetadata", async () => ({ sessionId: selected.id, hostId, cwd: selected.cwd }));
  assert.deepEqual(await harness.behavior.callRpc("history", { threadId: "thr-test" }), {
    messages: [
      { id: "turn:user", role: "user", text: "Synthetic prompt" },
      { id: "turn:assistant", role: "assistant", text: "Synthetic response" },
    ], nextCursor: null,
  });
});

test("pending fork metadata stays bounded without deleting native sessions", async (t) => {
  const { bb, harness, nativeCalls } = setup();
  t.after(() => harness.lifecycle.dispose());
  for (let index = 0; index < 34; index++) {
    await savePendingFork(bb.storage.kv, pendingForkKey(hostId, projectId, String(index)), { ...selected, status: "idle" });
  }
  assert.equal((await bb.storage.kv.list("pending-fork/")).length, 32);
  assert.deepEqual(nativeCalls, []);
});

test("an import that succeeded before its response failed can be reopened without duplicate history", async (t) => {
  const { harness, connected } = setup();
  t.after(() => harness.lifecycle.dispose());
  const threadId = importedThreadId(hostId, selected.id);
  harness.sdk.stub("threads.experimental_import", async () => {
    connected.set(selected.id, { threadId, sessionId: selected.id });
    throw new Error("response lost");
  });
  assert.deepEqual(await harness.behavior.callRpc("connect", { projectId, sessionId: selected.id, mode: "resume" }), { threadId });
  assert.equal(harness.sdk.callsTo("threads.experimental_import").length, 1);
});

const activation = { sessionId: selected.id, actionId: "00000000-0000-4000-8000-000000000010", mode: "resume", text: "Continue with this request" };

test("preview, recent, chooser searches and pagination never register a project, environment or thread", async (t) => {
  const { harness, files, projects } = setup({ unlinked: true });
  t.after(() => harness.lifecycle.dispose());
  assert.equal(rpc.recent.output.parse(await harness.behavior.callRpc("recent", null)).sessions[0].projectId, null);
  assert.equal(rpc.list.output.parse(await harness.behavior.callRpc("list", { projectId: null, search: "older" })).sessions[0].threadId, null);
  const beforePreview = harness.sdk.callsTo("threads.list").length;
  const first = rpc.preview.output.parse(await harness.behavior.callRpc("preview", { sessionId: selected.id }));
  const earlier = rpc.preview.output.parse(await harness.behavior.callRpc("preview", { sessionId: selected.id, cursor: "earlier-page" }));
  assert.equal(first.selected.cwd, selected.cwd);
  assert.equal(first.threadId, null);
  assert.equal(harness.sdk.callsTo("threads.list").length, beforePreview);
  assert.equal(earlier.messages[0].text, "Synthetic prompt");
  await assert.rejects(harness.behavior.callRpc("resumeRecent", { sessionId: selected.id }), /choose Send or Fork/);
  await assert.rejects(harness.behavior.callRpc("activate", { ...activation, text: "  \n " }));
  assert.deepEqual(projects, []);
  assert.deepEqual(files, []);
  for (const method of ["projects.create", "environments.experimental_create", "threads.experimental_import", "threads.send"]) {
    assert.equal(harness.sdk.callsTo(method).length, 0, method);
  }
});

test("first send creates the native folder project once across concurrent sessions, then imports and sends once per action", async (t) => {
  const { harness, files, projects } = setup({ unlinked: true });
  t.after(() => harness.lifecycle.dispose());
  const other = { ...activation, actionId: "00000000-0000-4000-8000-000000000011", sessionId: "00000000-0000-4000-8000-000000000003" };
  const [first, repeated, second] = (await Promise.all([
    harness.behavior.callRpc("activate", activation), harness.behavior.callRpc("activate", activation), harness.behavior.callRpc("activate", other),
  ])).map((value) => rpc.activate.output.parse(value));
  assert.deepEqual(first, repeated);
  assert.notEqual(first.threadId, second.threadId);
  assert.equal(first.notice, null);
  assert.equal(projects.length, 1);
  assert.deepEqual(harness.sdk.callsTo("projects.create"), Array.from({ length: 2 }, () => [{ name: "project", source: { type: "local_path", hostId, path: selected.cwd } }]));
  assert.equal(files.length, 2);
  assert.ok(files.every((file) => file.header.projectId === projectId));
  assert.equal(harness.sdk.callsTo("threads.send").length, 2);
  await harness.behavior.callRpc("activate", activation);
  assert.equal(harness.sdk.callsTo("threads.send").length, 2);
});

test("a linked first send reuses its project and action journal survives reload without storing prompt text", async (t) => {
  const { bb, harness, configure } = setup();
  t.after(() => harness.lifecycle.dispose());
  const first = rpc.activate.output.parse(await harness.behavior.callRpc("activate", activation));
  const rows = bb.storage.database().prepare("SELECT input, state FROM continuation_actions").all();
  assert.equal(JSON.stringify(rows).includes(activation.text), false);
  assert.equal(harness.sdk.callsTo("projects.create").length, 0);
  const replacement = await harness.lifecycle.reload(plugin);
  t.after(() => replacement.harness.lifecycle.dispose());
  configure(replacement.harness);
  assert.deepEqual(await replacement.harness.behavior.callRpc("activate", activation), first);
  assert.equal(replacement.harness.sdk.callsTo("threads.send").length, 0);
});

test("failed project registration can retry, and a lost project response recovers by matching the folder", async (t) => {
  const { harness, projects } = setup({ unlinked: true });
  t.after(() => harness.lifecycle.dispose());
  harness.sdk.stub("projects.create", async () => { throw new Error("Synthetic project error"); });
  await assert.rejects(harness.behavior.callRpc("activate", activation), /Synthetic project error/);
  harness.sdk.stub("projects.create", async () => { projects.push(project); throw new Error("Project response lost"); });
  assert.equal(rpc.activate.output.parse(await harness.behavior.callRpc("activate", activation)).notice, null);
  assert.equal(projects.length, 1);
  assert.equal(harness.sdk.callsTo("threads.send").length, 1);
});

test("definitely rejected first send preserves a retryable action, without importing twice", async (t) => {
  const { harness, files } = setup();
  t.after(() => harness.lifecycle.dispose());
  harness.sdk.stub("threads.send", async () => { throw Object.assign(new Error("Synthetic rejected send"), { status: 409 }); });
  await assert.rejects(harness.behavior.callRpc("activate", activation), /Synthetic rejected send/);
  harness.sdk.stub("threads.send", async () => ({ ok: true, delivery: "sent", messageSequence: 4 }));
  assert.equal(rpc.activate.output.parse(await harness.behavior.callRpc("activate", activation)).notice, null);
  assert.equal(files.length, 1);
  assert.equal(harness.sdk.callsTo("threads.send").length, 2);
});

test("ambiguous first send never automatically duplicates delivery, including after reload", async (t) => {
  const { harness, configure } = setup();
  t.after(() => harness.lifecycle.dispose());
  harness.sdk.stub("threads.send", async () => { throw new Error("Response lost"); });
  const first = rpc.activate.output.parse(await harness.behavior.callRpc("activate", activation));
  assert.ok(first.notice);
  assert.match(first.notice, /could not confirm/);
  const replacement = await harness.lifecycle.reload(plugin);
  t.after(() => replacement.harness.lifecycle.dispose());
  configure(replacement.harness);
  const retried = rpc.activate.output.parse(await replacement.harness.behavior.callRpc("activate", activation));
  assert.equal(retried.threadId, first.threadId);
  assert.ok(retried.notice);
  assert.match(retried.notice, /may already/);
  assert.equal(replacement.harness.sdk.callsTo("threads.send").length, 0);
});

test("a native fork activation in an unlinked folder creates one project and retries reuse its fork", async (t) => {
  const { bb, harness, files, nativeSelections, configure, fork } = setup({ unlinked: true, failHistoryOnce: true });
  t.after(() => harness.lifecycle.dispose());
  const input = { sessionId: selected.id, actionId: activation.actionId, mode: "fork" };
  await assert.rejects(harness.behavior.callRpc("activate", input), /Synthetic history read failed/);
  // Simulate reload after the fork ID was saved but before the action state advanced.
  bb.storage.database().prepare("UPDATE continuation_actions SET state = 'forking' WHERE id = ?").run(input.actionId);
  const replacement = await harness.lifecycle.reload(plugin);
  t.after(() => replacement.harness.lifecycle.dispose());
  configure(replacement.harness);
  const result = rpc.activate.output.parse(await replacement.harness.behavior.callRpc("activate", input));
  assert.equal(result.notice, null);
  assert.deepEqual(await replacement.harness.behavior.callRpc("activate", input), result);
  assert.equal(nativeSelections.filter(({ mode }) => mode === "fork").length, 1);
  assert.equal(files.length, 1);
  assert.equal(files[0].events[0].providerThreadId, fork.id);
  assert.equal(replacement.harness.sdk.callsTo("threads.send").length, 0);
});

test("an in-flight action ID cannot be reused with different text", async (t) => {
  const { harness } = setup();
  t.after(() => harness.lifecycle.dispose());
  let release = () => {};
  let entered = () => {};
  const started = new Promise<void>((resolve) => { entered = resolve; });
  harness.sdk.stub("threads.send", async () => { entered(); await new Promise<void>((resolve) => { release = resolve; }); return { ok: true, delivery: "sent", messageSequence: 4 }; });
  const first = harness.behavior.callRpc("activate", activation);
  await started;
  await assert.rejects(harness.behavior.callRpc("activate", { ...activation, text: "Different message" }), /another request/);
  release();
  await first;
});


test("matching newer outbound text cannot establish the identity of an ambiguous send", async (t) => {
  const { harness, configure } = setup();
  t.after(() => harness.lifecycle.dispose());
  let delivered = false;
  harness.sdk.stub("threads.events.list", async () => delivered ? [{
    seq: 100, type: "client/turn/requested", data: { originPluginId: "codex-continuation", input: [{ type: "text", text: activation.text, mentions: [] }] },
  }] : []);
  harness.sdk.stub("threads.send", async () => { delivered = true; throw new Error("Response lost"); });
  const first = rpc.activate.output.parse(await harness.behavior.callRpc("activate", activation));
  assert.ok(first.notice);
  assert.equal(harness.sdk.callsTo("threads.send").length, 1);
  const replacement = await harness.lifecycle.reload(plugin);
  t.after(() => replacement.harness.lifecycle.dispose());
  configure(replacement.harness);
  const repeated = rpc.activate.output.parse(await replacement.harness.behavior.callRpc("activate", activation));
  assert.equal(repeated.threadId, first.threadId);
  assert.ok(repeated.notice);
  assert.equal(replacement.harness.sdk.callsTo("threads.send").length, 0);
});


test("linked chooser activation keeps the selected project's host instead of the primary host", async (t) => {
  const { harness, nativeHostIds } = setup();
  t.after(() => harness.lifecycle.dispose());
  harness.sdk.stub("system.config", async () => ({ primaryHostId: "another-machine" }));
  const result = rpc.activate.output.parse(await harness.behavior.callRpc("activate", {
    projectId, sessionId: selected.id, actionId: activation.actionId, mode: "fork",
  }));
  assert.equal(result.notice, null);
  assert.ok(nativeHostIds.length > 0);
  assert.ok(nativeHostIds.every((value) => value === hostId));
  assert.equal(harness.sdk.callsTo("projects.create").length, 0);
});


test("unknown native fork identity is durable across reload and requires an explicit new fork action", async (t) => {
  const { harness, nativeSelections, configure, files } = setup({ unlinked: true, failForkOnce: true });
  t.after(() => harness.lifecycle.dispose());
  const input = { sessionId: selected.id, actionId: activation.actionId, mode: "fork" };
  const first = rpc.activate.output.parse(await harness.behavior.callRpc("activate", input));
  assert.equal(first.threadId, null);
  assert.match(first.notice ?? "", /fork's identity/);
  assert.deepEqual(await harness.behavior.callRpc("activate", input), first);
  const replacement = await harness.lifecycle.reload(plugin);
  t.after(() => replacement.harness.lifecycle.dispose());
  configure(replacement.harness);
  assert.deepEqual(await replacement.harness.behavior.callRpc("activate", input), first);
  assert.equal(nativeSelections.filter(({ mode }) => mode === "fork").length, 1);
  assert.equal(files.length, 0);
  const explicitNew = rpc.activate.output.parse(await replacement.harness.behavior.callRpc("activate", {
    ...input, actionId: "00000000-0000-4000-8000-000000000022",
  }));
  assert.ok(explicitNew.threadId);
  assert.equal(explicitNew.notice, null);
  assert.equal(nativeSelections.filter(({ mode }) => mode === "fork").length, 2);
});


test("draft preview finds a newly imported thread by stable identity without scanning bindings or looking it up on every page", async (t) => {
  const { harness, files } = setup({ unlinked: true });
  t.after(() => harness.lifecycle.dispose());
  harness.sdk.stub("threads.send", async () => { throw Object.assign(new Error("Rejected send"), { status: 409 }); });
  await assert.rejects(harness.behavior.callRpc("activate", activation), /Rejected send/);
  assert.equal(files.length, 1);
  const threadId = importedThreadId(hostId, selected.id);
  harness.sdk.stub("threads.get", async () => makeThreadResponse({ id: threadId, providerId: "codex-continuation" }));
  const priorBindings = harness.sdk.callsTo("threads.list").length;
  const first = rpc.preview.output.parse(await harness.behavior.callRpc("preview", { sessionId: selected.id, projectId }));
  assert.equal(first.threadId, threadId);
  const getCalls = harness.sdk.callsTo("threads.get").length;
  await harness.behavior.callRpc("preview", { sessionId: selected.id, projectId, cursor: "earlier" });
  assert.equal(harness.sdk.callsTo("threads.get").length, getCalls);
  assert.equal(harness.sdk.callsTo("threads.list").length, priorBindings);
});
