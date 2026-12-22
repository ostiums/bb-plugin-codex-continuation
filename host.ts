import { experimental_defineHostEntry } from "@get-bb/plugin-sdk/host";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { realpath, stat } from "node:fs/promises";
import { basename, isAbsolute } from "node:path";
import { z } from "zod";
import { withCodex } from "./codex.js";
import { forwardSelectedSession } from "./native-bridge.js";
import { hostContract, recentLimit, recentPageSize, sessionId } from "./contract.js";
import { canonicalProjectRoots, isUnder, projectForDirectory } from "./project-paths.js";

export { experimental_providerBridge } from "./bridge.js";

forwardSelectedSession(process.argv.slice(2));

const nativeThread = z.object({
  id: sessionId,
  name: z.string().nullish(),
  preview: z.string().optional(),
  cwd: z.string().refine(isAbsolute),
  updatedAt: z.number(),
  model: z.string().nullish(),
  status: z.object({ type: z.string(), activeFlags: z.array(z.string()).optional() }),
  ephemeral: z.boolean().optional(),
  originator: z.string().nullish(),
  parentThreadId: z.string().nullish(),
  agentRole: z.string().nullish(),
});
const nativePage = z.object({ data: z.array(z.unknown()), nextCursor: z.string().nullable() });
const nativeRead = z.object({ thread: nativeThread });
const nativeItem = z.object({
  turnId: z.string(),
  startedAtMs: z.number().int().nullish(),
  completedAtMs: z.number().int().nullish(),
  item: z.discriminatedUnion("type", [
    z.object({ id: z.string(), type: z.literal("agentMessage"), text: z.string() }),
    z.object({ id: z.string(), type: z.literal("userMessage"), content: z.array(z.object({ type: z.string(), text: z.string().optional() })) }),
  ]),
});

const git = promisify(execFile);
const maxResults = 60;

async function gitWorktrees(path: string, signal: AbortSignal) {
  const result = await git("git", ["-C", path, "worktree", "list", "--porcelain", "-z"], { signal }).catch(() => undefined);
  return result?.stdout.split("\0").filter((line) => line.startsWith("worktree "))
    .map((line) => line.slice("worktree ".length)) ?? [];
}

async function matchingProject(
  projects: Parameters<typeof projectForDirectory>[0],
  cwd: string,
  signal: AbortSignal,
) {
  if (!projects.length) return undefined;
  return projectForDirectory(projects, cwd)
    ?? projectForDirectory(projects, cwd, await gitWorktrees(cwd, signal));
}

async function projectDirectories(roots: string[], signal: AbortSignal) {
  const directories = await Promise.all(roots.map(async (root) => {
    const path = await realpath(root).catch(() => null);
    if (!path) return [];
    const worktrees = await gitWorktrees(path, signal);
    return worktrees.includes(path) ? worktrees : [path];
  }));
  return [...new Set(directories.flat())];
}

function isSelectable(thread: z.infer<typeof nativeThread>) {
  return !thread.ephemeral && !thread.parentThreadId && !thread.agentRole
    && thread.originator !== "bb" && thread.originator !== "bb-codex-remote";
}

function summary(thread: z.infer<typeof nativeThread>) {
  const state = thread.status.type;
  const status = state === "active" ? "busy" as const
    : state === "idle" || state === "notLoaded" ? "idle" as const : "unavailable" as const;
  const reason = status === "busy"
    ? thread.status.activeFlags?.includes("waitingOnApproval")
      ? "Codex is waiting for approval in this session."
      : "Finish the active turn in Codex before continuing in BB."
    : status === "unavailable" ? `Codex reported the session status ${state}.` : null;
  return {
    id: thread.id,
    title: (thread.name?.trim() || thread.preview?.trim() || basename(thread.cwd)).slice(0, 170),
    cwd: thread.cwd,
    updatedAt: thread.updatedAt * 1000,
    model: thread.model?.trim() || null,
    status,
    reason,
  };
}

function* selectableThreads(data: readonly unknown[]) {
  for (const entry of data) {
    const parsed = nativeThread.safeParse(entry);
    if (parsed.success && isSelectable(parsed.data)) yield parsed.data;
  }
}

async function findLocalThread(id: string, signal: AbortSignal) {
  return withCodex(signal, async (request) => {
    const page = nativePage.parse(await request("thread/list", {
      includedThreadIds: [id], currentAccountOnly: true, useStateDbOnly: true,
    }));
    return [...selectableThreads(page.data)].find((entry) => entry.id === id);
  });
}

async function validatedSession(thread: z.infer<typeof nativeThread>) {
  const session = summary(thread);
  if (session.reason) throw new Error(session.reason);
  const cwd = await realpath(session.cwd).catch(() => null);
  if (!cwd || !(await stat(cwd)).isDirectory()) throw new Error("The Codex working folder is missing.");
  return { session: { ...session, cwd }, cwd };
}

async function localSession(id: string, signal: AbortSignal) {
  const thread = await findLocalThread(id, signal);
  if (!thread) throw new Error("This local Codex session is unavailable.");
  return validatedSession(thread);
}

async function historyPage(
  { sessionId, cwd, cursor }: z.infer<typeof hostContract.history.input>,
  signal: AbortSignal,
) {
  return withCodex(signal, async (request) => {
    const { thread } = nativeRead.parse(await request("thread/read", { threadId: sessionId }));
    const [nativeCwd, expectedCwd] = await Promise.all([realpath(thread.cwd).catch(() => null), realpath(cwd).catch(() => null)]);
    if (!nativeCwd || nativeCwd !== expectedCwd) throw new Error("The Codex session no longer points to the connected folder.");
    const page = nativePage.parse(await request("thread/items/list", {
      threadId: sessionId, cursor, sortDirection: "desc", limit: 50,
    }));
    if (page.nextCursor !== null && page.nextCursor === cursor) {
      throw new Error("Codex returned a repeated history cursor. Reopen the session to retry.");
    }
    const messages = page.data.reverse().flatMap((entry) => {
      const parsed = nativeItem.safeParse(entry);
      if (!parsed.success) return [];
      const { item, turnId } = parsed.data;
      const text = item.type === "agentMessage" ? item.text
        : item.content.filter((part) => part.type === "text").map((part) => part.text ?? "").join("\n");
      return text ? [{
        id: `${turnId}:${item.id}`, turnId,
        role: item.type === "userMessage" ? "user" as const : "assistant" as const,
        time: (item.type === "userMessage" ? parsed.data.startedAtMs : parsed.data.completedAtMs)
          ?? parsed.data.startedAtMs ?? parsed.data.completedAtMs ?? null,
        text,
      }] : [];
    });
    return { messages, nextCursor: page.nextCursor };
  });
}

export default experimental_defineHostEntry({
  contract: hostContract,
  handlers: {
    recent: async ({ projects, cursor: firstCursor }, { signal }) => {
      const { sessions, nextCursor } = await withCodex(signal, async (request) => {
        let cursor = firstCursor ?? null;
        const seenCursors = new Set([cursor]);
        const matches = new Map<string, ReturnType<typeof summary>>();
        while (true) {
          signal.throwIfAborted();
          const page = nativePage.parse(await request("thread/list", {
            cursor, limit: recentLimit - matches.size, sortKey: "updated_at", currentAccountOnly: true, useStateDbOnly: true,
          }));
          for (const thread of selectableThreads(page.data)) {
            if (!matches.has(thread.id)) matches.set(thread.id, summary(thread));
          }
          cursor = seenCursors.has(page.nextCursor) ? null : page.nextCursor;
          if (matches.size >= recentPageSize || cursor === null) break;
          seenCursors.add(cursor);
        }
        return { sessions: [...matches.values()], nextCursor: cursor };
      });
      if (!sessions.length) return { sessions: [], nextCursor };
      const names = new Map(projects.map((project) => [project.projectId, project.name]));
      const roots = await canonicalProjectRoots(projects);
      return { nextCursor, sessions: await Promise.all(sessions.map(async (session) => {
        const cwd = await realpath(session.cwd).catch(() => null);
        const projectId = cwd ? await matchingProject(roots, cwd, signal) : undefined;
        return {
          ...session,
          projectId: projectId ?? null,
          projectName: (projectId ? names.get(projectId) : undefined) ?? (basename(session.cwd) || "Unlinked folder"),
          reason: session.reason ?? (!cwd ? "The Codex working folder is missing." : null),
        };
      })) };
    },
    resolve: async ({ sessionId, projects }, { signal }) => {
      const thread = await findLocalThread(sessionId, signal);
      if (!thread) throw new Error("This local Codex session is unavailable.");
      const cwd = await realpath(thread.cwd).catch(() => null);
      if (!cwd || !(await stat(cwd)).isDirectory()) throw new Error("The Codex working folder is missing.");
      return { projectId: await matchingProject(await canonicalProjectRoots(projects), cwd, signal) ?? null,
        selected: { ...summary(thread), cwd } };
    },
    selectRecent: async ({ sessionId, projects, expectedCwd }, { signal }) => {
      const { session, cwd } = await localSession(sessionId, signal);
      if (expectedCwd !== undefined && await realpath(expectedCwd).catch(() => null) !== cwd) {
        throw new Error("The Codex session no longer points to the connected folder.");
      }
      const projectId = await matchingProject(await canonicalProjectRoots(projects), cwd, signal);
      return { projectId: projectId ?? null, selected: session };
    },
    list: async ({ roots, all, projects = [], search }, { signal }) => {
      const folders = await projectDirectories(roots, signal);
      if (!all && folders.length === 0) return [];
      const projectRoots = all ? await canonicalProjectRoots(projects) : [];
      const matches = new Map<string, Promise<string | undefined>>();
      const projectFor = (cwd: string) => {
        let match = matches.get(cwd);
        if (!match) { match = matchingProject(projectRoots, cwd, signal); matches.set(cwd, match); }
        return match;
      };
      const needle = search?.toLocaleLowerCase() ?? "";
      return withCodex(signal, async (request) => {
        let cursor: string | null = null;
        const sessions: z.infer<typeof hostContract.list.output> = [];
        do {
          const page = nativePage.parse(await request("thread/list", {
            cursor, limit: 100, sortKey: "updated_at", currentAccountOnly: true, useStateDbOnly: true,
          }));
          for (const thread of selectableThreads(page.data)) {
            const session = summary(thread);
            const cwd = await realpath(session.cwd).catch(() => null);
            if (!all && (!cwd || !folders.some((root) => isUnder(root, cwd)))) continue;
            if (!`${session.title}\n${session.cwd}`.toLocaleLowerCase().includes(needle)) continue;
            sessions.push({ ...session, projectId: !all ? projects[0]?.projectId ?? null : cwd ? await projectFor(cwd) ?? null : null });
            if (sessions.length === maxResults) return sessions;
          }
          if (page.nextCursor === cursor) break;
          cursor = page.nextCursor;
        } while (cursor !== null);
        return sessions;
      });
    },
    select: async ({ roots, sessionId, mode }, { signal }) => {
      const [projectRoots, { session, cwd }] = await Promise.all([
        projectDirectories(roots, signal), localSession(sessionId, signal),
      ]);
      if (!projectRoots.some((root) => isUnder(root, cwd))) {
        throw new Error("The Codex working folder is outside this project.");
      }
      if (mode === "resume") return session;
      return withCodex(signal, async (request) => {
        const fork = nativeRead.parse(await request("thread/fork", {
          threadId: session.id, model: session.model, excludeTurns: true,
        }));
        const { session: result } = await validatedSession(fork.thread);
        if (result.cwd !== cwd) throw new Error("The fork points to a different Codex working folder.");
        return { ...result, model: result.model ?? session.model, title: `${session.title} (fork)` };
      }, "process");
    },
    recoverFork: async ({ roots, sessionId }, { signal }) => {
      const thread = await findLocalThread(sessionId, signal);
      if (!thread) {
        const page = await withCodex(signal, async (request) => nativePage.parse(await request("thread/list", {
          includedThreadIds: [sessionId], currentAccountOnly: false, useStateDbOnly: true,
        })));
        if (page.data.length) throw new Error("This local Codex session is unavailable to the current account.");
        return { status: "missing" } satisfies z.infer<typeof hostContract.recoverFork.output>;
      }
      const [projectRoots, { session, cwd }] = await Promise.all([
        projectDirectories(roots, signal), validatedSession(thread),
      ]);
      if (!projectRoots.some((root) => isUnder(root, cwd))) {
        throw new Error("The Codex working folder is outside this project.");
      }
      return { status: "available", selected: session } satisfies z.infer<typeof hostContract.recoverFork.output>;
    },
    history: (input, { signal }) => historyPage(input, signal),
  },
});
