import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { createHash } from "node:crypto";
import { basename } from "node:path";
import { z } from "zod";
import { setTimeout as delay } from "node:timers/promises";
import { binding, clearedNotice, hostContract, providerId, rpc, sessionEnv } from "./contract.js";
import { collectTimeline, createTimelineImport, importedThreadId } from "./timeline-import.js";
import { pendingForkKey, readPendingFork, savePendingFork } from "./pending-forks.js";

export default function plugin(bb: BbPluginApi) {
  const host = bb.hosts.experimental_client({ contract: hostContract });
  const selecting = new Map<string, { projectId: string | null; result: Promise<{ threadId: string }> }>();
  const actions = new Map<string, { digest: string; result: Promise<{ threadId: string | null; notice: string | null }> }>();
  const db = bb.storage.database();
  db.exec(`CREATE TABLE IF NOT EXISTS continuation_actions (id TEXT PRIMARY KEY, input TEXT NOT NULL, thread_id TEXT, state TEXT NOT NULL)`);
  const preparing = new Map<string, { signal?: AbortSignal; result: Promise<string> }>();

  bb.providers.register({
    id: providerId,
    displayName: "Codex (continued)",
    icon: "Clock",
    models: { scope: "host" },
    composerActions: [],
    capabilities: {
      supportsServiceTier: true,
      supportsNativeUserQuestion: false,
      fork: "none",
      supportsManualCompaction: true,
      supportsThreadArchive: false,
      supportsThreadRename: false,
      permissionModes: ["accept-edits", "auto", "full"],
      reasoningLevels: ["low", "medium", "high", "xhigh"],
    },
    reasoningLevels: [
      { id: "low", label: "Low" },
      { id: "medium", label: "Medium" },
      { id: "high", label: "High" },
      { id: "xhigh", label: "Extra high" },
    ],
    maintenance: { health: false, usage: false, installation: false },
    deriveProviderOptions() { return { memoryEnabled: true, providerSubagentsEnabled: true }; },
  });

  async function getBinding(threadId: string) {
    const response = await bb.sdk.threads.getPluginMetadata({ threadId, pluginId: bb.pluginId });
    return binding.safeParse(response);
  }

  async function contextWasCleared(threadId: string) {
    let beforeSeq: string | undefined;
    for (;;) {
      const events = await bb.sdk.threads.events.list({
        threadId, types: ["system/operation"], order: "desc", limit: "100", beforeSeq,
      });
      if (events.some((event) => event.type === "system/operation" && event.data.operation === "context_clear" && event.data.status === "completed")) return true;
      if (events.length < 100) return false;
      beforeSeq = String(events[events.length - 1]?.seq);
    }
  }

  bb.experimental_hooks.on("message.dispatch", async (context) => {
    if (context.thread.providerId !== providerId) return { action: "proceed" };
    if (context.input.text.trim() === "/clear" || await contextWasCleared(context.thread.id)) {
      return { action: "reject", message: clearedNotice };
    }
    return { action: "proceed" };
  });

  bb.providers.experimental_contributeEnv(providerId, async ({ threadId, hostId }) => {
    if (!threadId) return [];
    const saved = await getBinding(threadId);
    if (!saved.success || saved.data.hostId !== hostId) return [];
    const cleared = await contextWasCleared(threadId);
    return [{ name: sessionEnv, value: JSON.stringify({ ...saved.data, cleared }), reason: "Continue the selected local Codex session" }];
  });

  async function projectFolders(projectId: string, signal?: AbortSignal) {
    const project = await bb.sdk.projects.get({ projectId, signal });
    const sources = project.sources.filter((source) => source.type === "local_path");
    const first = sources[0];
    if (!first) return null;
    return { hostId: first.hostId, roots: sources.filter((source) => source.hostId === first.hostId).map((source) => source.path) };
  }

  async function bindingsForHost(hostId: string, signal?: AbortSignal) {
    const connected = new Map<string, { threadId: string; projectId: string; archived: boolean; cwd: string }>();
    for (let offset = 0; ; offset += 100) {
      const threads = await bb.sdk.threads.list({ originPluginId: bb.pluginId, limit: 100, offset, signal });
      if (!threads.length) break;
      const metadata = await bb.sdk.threads.experimental_listPluginMetadata({
        pluginId: bb.pluginId, threadIds: threads.map((thread) => thread.id), signal,
      });
      const byId = new Map(threads.map((thread) => [thread.id, thread]));
      for (const entry of metadata.threads) {
        const saved = binding.safeParse(entry.metadata);
        const thread = byId.get(entry.threadId);
        if (thread && saved.success && saved.data.hostId === hostId && !connected.has(saved.data.sessionId)) {
          connected.set(saved.data.sessionId, { threadId: thread.id, projectId: thread.projectId, archived: thread.archivedAt !== null, cwd: saved.data.cwd });
        }
      }
      if (threads.length < 100) break;
    }
    return connected;
  }

  async function list({ projectId, search }: z.infer<typeof rpc.list.input>, signal?: AbortSignal) {
    const folders = projectId ? await projectFolders(projectId, signal) : { hostId: await primaryHost(signal), roots: [] };
    if (!folders) return { sessions: [] };
    const { hostId, roots } = folders;
    const [sessions, connected] = await Promise.all([
      host.call("list", { roots, all: projectId === null, projects: projectId ? [{ projectId, roots }] : await projectsOnHost(hostId, signal), ...(search === undefined ? {} : { search }) }, { hostId, signal }),
      bindingsForHost(hostId, signal),
    ]);
    return { sessions: sessions.map((session) => {
      const match = connected.get(session.id);
      return { ...session, threadId: match?.threadId ?? null, archived: match?.archived ?? false };
    }) };
  }

  async function primaryHost(signal?: AbortSignal) {
    const { primaryHostId } = await bb.sdk.system.config({ signal });
    if (!primaryHostId) throw new Error("BB has no primary machine for local Codex sessions.");
    return primaryHostId;
  }

  async function projectsOnHost(hostId: string, signal?: AbortSignal) {
    const projects = await bb.sdk.projects.list({ signal });
    return projects.flatMap((project) => {
      const roots = project.sources.filter((source) => source.hostId === hostId).map((source) => source.path);
      return roots.length ? [{ projectId: project.id, name: project.name, roots }] : [];
    });
  }

  async function ensureProject(hostId: string, sessionId: string, cwd: string, signal?: AbortSignal): Promise<string> {
    try {
      // BB atomically finds or creates a standard project by host + local path.
      return (await bb.sdk.projects.create({ name: basename(cwd) || cwd, source: { type: "local_path", hostId, path: cwd } })).id;
    } catch (error) {
      const recovered = await host.call("resolve", { sessionId, projects: await projectsOnHost(hostId, signal) }, { hostId, signal });
      if (recovered.projectId) return recovered.projectId;
      throw error;
    }
  }

  async function continuationEnvironment(projectId: string, hostId: string, cwd: string, signal?: AbortSignal) {
    const key = JSON.stringify([projectId, hostId, cwd]);
    for (let pending = preparing.get(key); pending; pending = preparing.get(key)) {
      try { return await pending.result; }
      catch (error) {
        signal?.throwIfAborted();
        if (!pending.signal?.aborted) throw error;
      }
    }
    const operation = (async () => {
      const find = async () => {
        let pending: Awaited<ReturnType<typeof bb.sdk.environments.get>> | undefined;
        for (let offset = 0; ; offset += 100) {
          const matches = await bb.sdk.environments.list({ projectId, hostId, limit: 100, offset, signal });
          for (const environment of matches) {
            if (environment.lifecycle.phase !== "active" || environment.lifecycle.teardown !== null
              || environment.hostLifecycle !== "active" || environment.status === "error" || environment.status === "destroyed"
              || (environment.heldBy !== null && environment.heldBy !== "user")) continue;
            if (environment.path === cwd && environment.status === "ready") return environment;
            const inputs = environment.environmentProviderSelection?.inputs;
            if (environment.path === cwd || (environment.path === null && environment.environmentProviderId === "project-checkout"
              && typeof inputs === "object" && inputs !== null && !Array.isArray(inputs) && inputs.path === cwd)) {
              pending ??= environment;
            }
          }
          if (matches.length < 100) return pending;
        }
      };
      let environment = await find();
      if (!environment) {
        try {
          environment = await bb.sdk.environments.experimental_create({
            projectId, hostId, provider: { id: "project-checkout", inputs: { path: cwd } }, hold: "user",
          });
        } catch (error) {
          // A connection in another plugin generation may have claimed this path.
          environment = await find();
          if (!environment) throw error;
        }
      }
      const deadline = Date.now() + 60_000;
      for (;;) {
        signal?.throwIfAborted();
        if (environment.lifecycle.phase !== "active" || environment.lifecycle.teardown !== null
          || environment.hostLifecycle !== "active" || (environment.heldBy !== null && environment.heldBy !== "user")
          || environment.projectId !== projectId || environment.hostId !== hostId) {
          throw new Error("BB cannot attach this environment to the Codex session.");
        }
        if (environment.status === "ready") {
          if (environment.path !== cwd) throw new Error("BB prepared a different folder for the Codex session.");
          return environment.id;
        }
        if (environment.status === "error" || environment.status === "destroyed") {
          throw new Error(environment.statusMessage || "BB could not prepare the Codex working folder.");
        }
        if (Date.now() >= deadline) throw new Error("BB is still preparing the Codex working folder. Reopen the session to retry.");
        await delay(200, undefined, { signal });
        environment = await bb.sdk.environments.get({ environmentId: environment.id, signal });
      }
    })();
    preparing.set(key, { signal, result: operation });
    try { return await operation; }
    finally { preparing.delete(key); }
  }

  async function connect(
    input: z.infer<typeof rpc.connect.input> | (z.infer<typeof rpc.resumeRecent.input> & { mode?: "resume" | "fork" }),
    signal?: AbortSignal,
    activation?: { actionId: string },
  ) {
    const { sessionId } = input;
    const projectId = "projectId" in input ? input.projectId : null;
    const mode = input.mode ?? "resume";
    const folders = projectId
      ? await projectFolders(projectId, signal)
      : { hostId: await primaryHost(signal), roots: [] };
    if (!folders) throw new Error("This BB project has no local folder.");
    const { hostId, roots } = folders;
    const key = `${hostId}/${sessionId}/${mode}`;
    for (let pending = selecting.get(key); pending; pending = selecting.get(key)) {
      if (pending.projectId === projectId) return pending.result;
      await pending.result.catch(() => undefined);
      signal?.throwIfAborted();
    }
    const operation = (async () => {
      const existing = mode === "resume" ? (await bindingsForHost(hostId, signal)).get(sessionId) : undefined;
      if (existing && (projectId === null || existing.projectId === projectId)) {
        if (activation) await host.call("selectRecent", { sessionId, projects: [], expectedCwd: existing.cwd }, { hostId, signal });
        return { threadId: existing.threadId };
      }
      const resolved = projectId === null ? await host.call("selectRecent", {
        sessionId, projects: await projectsOnHost(hostId, signal),
      }, { hostId, signal }) : null;
      let targetProjectId = projectId ?? resolved?.projectId;
      if (!targetProjectId) {
        if (!activation || !resolved) throw new Error("Preview this session and choose Send or Fork to connect its folder to BB.");
        targetProjectId = await ensureProject(hostId, sessionId, resolved.selected.cwd, signal);
      }
      const targetRoots = resolved ? [resolved.selected.cwd] : roots;
      const forkKey = mode === "fork" ? pendingForkKey(hostId, targetProjectId, sessionId) : null;
      let savedFork = forkKey ? await readPendingFork(bb.storage.kv, forkKey) : undefined;
      async function finish(threadId: string) {
        if (activation && mode === "fork") db.prepare("UPDATE continuation_actions SET thread_id = ?, state = 'done' WHERE id = ?").run(threadId, activation.actionId);
        if (forkKey) await bb.storage.kv.delete(forkKey);
        return { threadId };
      }
      if (savedFork) {
        const connected = (await bindingsForHost(hostId, signal)).get(savedFork.sessionId);
        if (connected) return finish(connected.threadId);
      }
      let recoveredFork: z.infer<typeof hostContract.select.output> | undefined;
      if (savedFork && forkKey) {
        const recovery = await host.call("recoverFork", { roots: targetRoots, sessionId: savedFork.sessionId }, { hostId, signal });
        if (recovery.status === "missing") {
          await bb.storage.kv.delete(forkKey);
          savedFork = undefined;
        } else {
          recoveredFork = { ...recovery.selected, title: savedFork.title };
        }
      }
      let selected = recoveredFork ?? (mode === "resume" && resolved ? resolved.selected : undefined);
      if (!selected) {
        if (activation && mode === "fork") {
          const claimed = db.prepare("UPDATE continuation_actions SET state = 'forking' WHERE id = ? AND state = 'connecting'").run(activation.actionId).changes;
          if (!claimed) throw new Error("BB cannot confirm the previous native fork. Check Codex before creating another fork.");
        }
        selected = await host.call("select", { roots: targetRoots, sessionId, mode }, { hostId, signal });
      }
      if (existing) return { threadId: existing.threadId };
      if (forkKey && !savedFork) await savePendingFork(bb.storage.kv, forkKey, selected);
      if (activation && mode === "fork") db.prepare("UPDATE continuation_actions SET state = 'connecting' WHERE id = ? AND state != 'done'").run(activation.actionId);
      const messages = await collectTimeline((cursor) => host.call("history", {
        sessionId: selected.id, cwd: selected.cwd, ...(cursor === undefined ? {} : { cursor }),
      }, { hostId, signal }));
      const environmentId = await continuationEnvironment(targetProjectId, hostId, selected.cwd, signal);
      const file = await createTimelineImport({
        projectId: targetProjectId, hostId, environmentId, pluginId: bb.pluginId, selected, messages,
      });
      signal?.throwIfAborted();
      try {
        return await finish((await bb.sdk.threads.experimental_import({ file, signal })).threadId);
      } catch (error) {
        const connected = (await bindingsForHost(hostId, signal)).get(selected.id);
        if (connected) return finish(connected.threadId);
        throw error;
      }
    })();
    selecting.set(key, { projectId, result: operation });
    try {
      return await operation;
    } finally {
      selecting.delete(key);
    }
  }

  async function activate(input: z.infer<typeof rpc.activate.input>, signal?: AbortSignal) {
    const digest = createHash("sha256").update(JSON.stringify(input)).digest("hex");
    const pending = actions.get(input.actionId);
    if (pending) {
      if (pending.digest !== digest) throw new Error("This action ID belongs to another request.");
      return pending.result;
    }
    const operation = (async () => {
      const saved = z.object({ input: z.string(), thread_id: z.string().nullable(), state: z.enum(["connecting", "forking", "sending", "done"]) }).optional()
        .parse(db.prepare("SELECT input, thread_id, state FROM continuation_actions WHERE id = ?").get(input.actionId));
      if (saved && saved.input !== digest) throw new Error("This action ID belongs to another request.");
      if (saved?.thread_id) {
        if (saved.state === "done") return { threadId: saved.thread_id, notice: null };
        if (saved.state === "sending" && input.mode === "resume") return { threadId: saved.thread_id,
          notice: "The first send may already have reached BB. Open the BB thread to check before sending again. Your draft is preserved here." };
      }
      db.prepare("INSERT OR IGNORE INTO continuation_actions (id, input, state) VALUES (?, ?, 'connecting')").run(input.actionId, digest);
      let threadId: string;
      try {
        ({ threadId } = await connect({ sessionId: input.sessionId, mode: input.mode,
          ...(input.projectId === undefined ? {} : { projectId: input.projectId }),
        }, signal, { actionId: input.actionId }));
      } catch (error) {
        const state = z.object({ state: z.string() }).parse(db.prepare("SELECT state FROM continuation_actions WHERE id = ?").get(input.actionId));
        if (input.mode === "fork" && state.state === "forking") return { threadId: null,
          notice: "BB could not confirm the native fork's identity. Check recent sessions in Codex before choosing Create another fork. Your draft is preserved." };
        throw error;
      }
      db.prepare("UPDATE continuation_actions SET thread_id = ? WHERE id = ?").run(threadId, input.actionId);
      if (input.mode === "resume") {
        const claimed = db.prepare("UPDATE continuation_actions SET state = 'sending' WHERE id = ? AND state = 'connecting'").run(input.actionId).changes;
        if (!claimed) return { threadId, notice: "The first send is already being delivered. Open the BB thread to check its status." };
        try {
          await bb.sdk.threads.send({ threadId, input: [{ type: "text", text: input.text, mentions: [] }], mode: "queue-if-active",
            originPluginId: bb.pluginId, pluginSubmission: { pluginId: bb.pluginId, data: { actionId: input.actionId } } });
        } catch (error) {
          // SDK rejects validation/dispatch errors with an HTTP status; transport failures are ambiguous.
          if (typeof error === "object" && error !== null && "status" in error
            && typeof error.status === "number" && error.status >= 400 && error.status < 500) {
            db.prepare("UPDATE continuation_actions SET state = 'connecting' WHERE id = ?").run(input.actionId);
            throw error;
          }
          return { threadId, notice: "BB could not confirm the first send. Open the BB thread to check before sending again. Your draft is preserved here." };
        }
      }
      db.prepare("UPDATE continuation_actions SET state = 'done' WHERE id = ?").run(input.actionId);
      return { threadId, notice: null };
    })();
    actions.set(input.actionId, { digest, result: operation });
    try { return await operation; }
    finally { actions.delete(input.actionId); }
  }

  bb.rpc.register(rpc, {
    async recent(input, { experimental_signal: signal }) {
      const hostId = await primaryHost(signal);
      const [recent, connected] = await Promise.all([
        host.call("recent", {
          projects: await projectsOnHost(hostId, signal),
          ...(input ? { cursor: input.cursor } : {}),
        }, { hostId, signal }),
        bindingsForHost(hostId, signal),
      ]);
      return { ...recent, sessions: recent.sessions.map((session) => ({ ...session, threadId: connected.get(session.id)?.threadId ?? null })) };
    },
    async preview({ sessionId, projectId, cursor }, { experimental_signal: signal }) {
      const folders = projectId ? await projectFolders(projectId, signal) : null;
      if (projectId && !folders) throw new Error("This BB project has no local folder.");
      const hostId = folders?.hostId ?? await primaryHost(signal);
      const { selected } = await host.call("resolve", { sessionId, projects: [] }, { hostId, signal });
      const [history, existingThreadId] = await Promise.all([
        host.call("history", { sessionId, cwd: selected.cwd, ...(cursor === undefined ? {} : { cursor }) }, { hostId, signal }),
        cursor === undefined ? Promise.resolve().then(() => bb.sdk.threads.get({ threadId: importedThreadId(hostId, sessionId), signal }))
          .then((thread) => thread.providerId === providerId ? thread.id : null).catch(() => null) : Promise.resolve(null),
      ]);
      return { ...history, selected, threadId: existingThreadId };
    },
    activate: (input, context) => activate(input, context.experimental_signal),
    resumeRecent: (input, context) => connect(input, context.experimental_signal),
    list: (input, context) => list(input, context.experimental_signal),
    connect: (input, context) => connect(input, context.experimental_signal),
    async history({ threadId, cursor }, { experimental_signal: signal }) {
      const thread = await bb.sdk.threads.get({ threadId, signal });
      if (thread.providerId !== providerId) throw new Error("This is not a continued Codex session.");
      const saved = await getBinding(threadId);
      if (!saved.success) throw new Error("The Codex session binding is missing.");
      const { hostId, ...input } = saved.data;
      return host.call("history", { ...input, ...(cursor === undefined ? {} : { cursor }) }, { hostId, signal });
    },
  });

  bb.cli.register({
    name: providerId,
    summary: "Continue a local Codex session in BB.",
    commands: [
      { name: "list", summary: "List sessions for a BB project", usage: "bb codex-continuation list <project-id>" },
      { name: "resume", summary: "Continue a session", usage: "bb codex-continuation resume <project-id> <session-id>" },
      { name: "fork", summary: "Fork and continue a session", usage: "bb codex-continuation fork <project-id> <session-id>" },
    ],
    async run([command, projectId, sessionId], { signal }) {
      try {
        if (command === "list" && projectId) return { exitCode: 0, stdout: JSON.stringify(await list({ projectId }, signal), null, 2) };
        if ((command === "resume" || command === "fork") && projectId && sessionId) {
          return { exitCode: 0, stdout: JSON.stringify(await connect({ projectId, sessionId, mode: command }, signal)) };
        }
        return { exitCode: 2, stderr: "Use list <project-id> or resume|fork <project-id> <session-id>." };
      } catch (error) {
        return { exitCode: 1, stderr: error instanceof Error ? error.message : String(error) };
      }
    },
  });
}
