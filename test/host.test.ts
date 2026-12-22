import assert from "node:assert/strict";
import { test } from "node:test";
import { createServer } from "node:http";
import { mkdir, mkdtemp, realpath, rm, symlink } from "node:fs/promises";
import { join } from "node:path";
import { once } from "node:events";
import { WebSocketServer } from "ws";
import { z } from "zod";
import { experimental_createHostEntryHarness } from "@get-bb/plugin-sdk/testing/host";

// A real local socket exercises account-scoped discovery and path validation without user sessions.
test("host discovery and preview canonicalize symlinks, include unlinked folders, and retain account scope", async (t) => {
  const directory = await mkdtemp("/tmp/bb-cc-host-");
  const previousHome = process.env.CODEX_HOME;
  process.env.CODEX_HOME = directory;
  t.after(async () => { if (previousHome === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = previousHome; await rm(directory, { recursive: true, force: true }); });
  const folder = join(directory, "folder");
  const alias = join(directory, "alias");
  await mkdir(folder);
  await symlink(folder, alias);
  const cwd = await realpath(folder);
  await mkdir(join(directory, "app-server-control"));
  const server = createServer();
  const socket = new WebSocketServer({ server });
  const id = "00000000-0000-4000-8000-000000000001";
  const native = { id, name: "Unlinked synthetic session", cwd: alias, updatedAt: 1, model: "gpt-6.2-sol", status: { type: "idle" } };
  const bbSession = { ...native, id: "00000000-0000-4000-8000-000000000031", originator: "bb" };
  const remoteSession = { ...native, id: "00000000-0000-4000-8000-000000000032", originator: "bb-codex-remote" };
  const recentSessions = Array.from({ length: 30 }, (_, index) => ({
    ...native,
    id: `00000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`,
    updatedAt: 30 - index,
  }));
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const request = z.object({ id: z.number(), method: z.string(), params: z.record(z.string(), z.unknown()) });
  socket.on("connection", (connection) => connection.on("message", (bytes) => {
    const parsed = request.safeParse(JSON.parse(bytes.toString()));
    if (!parsed.success) return;
    const { id: requestId, method, params } = parsed.data;
    calls.push({ method, params });
    let result: unknown;
    if (method === "initialize") result = {};
    else if (method === "thread/list" && typeof params.cursor === "string" && params.cursor.startsWith("sparse-")) {
      const index = Number(params.cursor.slice("sparse-".length));
      result = index < 4
        ? { data: [], nextCursor: `sparse-${index + 1}` }
        : { data: recentSessions.slice(0, 5), nextCursor: null };
    }
    else if (method === "thread/list" && params.limit === 24) {
      result = params.cursor === null
        ? { data: recentSessions.slice(0, 24), nextCursor: "recent-next" }
        : { data: [...recentSessions.slice(23), bbSession, remoteSession], nextCursor: null };
    }
    else if (method === "thread/list" && params.limit === 100) result = { data: [bbSession, remoteSession, native], nextCursor: null };
    else if (method === "thread/list") result = { data: [native], nextCursor: null };
    else if (method === "thread/read") result = { thread: params.threadId === remoteSession.id ? remoteSession : native };
    else if (method === "thread/items/list") result = { data: [{ turnId: "turn", item: { id: "item", type: "agentMessage", text: "Saved response" } }], nextCursor: null };
    else throw new Error(`Unexpected native request ${method}`);
    connection.send(JSON.stringify({ id: requestId, result }));
  }));
  server.listen(join(directory, "app-server-control", "app-server-control.sock"));
  await once(server, "listening");
  t.after(async () => { for (const connection of socket.clients) connection.terminate(); await new Promise<void>((resolve) => socket.close(() => resolve())); await new Promise<void>((resolve) => server.close(() => resolve())); });
  const { default: host } = await import("../host.js");
  const harness = experimental_createHostEntryHarness(host);
  t.after(() => harness.experimental_dispose());
  const resolved = await harness.experimental_call("resolve", { sessionId: id, projects: [] });
  assert.equal(resolved.projectId, null);
  assert.equal(resolved.selected.cwd, cwd);
  const recent = await harness.experimental_call("recent", { projects: [] });
  assert.deepEqual(recent.sessions.map((session) => session.id), recentSessions.slice(0, 24).map((session) => session.id));
  assert.equal(recent.nextCursor, "recent-next");
  const older = await harness.experimental_call("recent", { projects: [], cursor: "recent-next" });
  await t.test("recent excludes both BB origins and keeps equally named sessions", () => {
    assert.deepEqual(older.sessions.map((session) => session.id), recentSessions.slice(23).map((session) => session.id));
  });
  assert.equal(older.nextCursor, null);
  const afterSparsePages = await harness.experimental_call("recent", { projects: [], cursor: "sparse-1" });
  assert.equal(afterSparsePages.sessions.length, 5);
  assert.equal(recent.sessions[0].projectId, null);
  assert.equal(recent.sessions[0].reason, null);
  const history = await harness.experimental_call("history", { sessionId: id, cwd });
  assert.equal(history.messages[0].text, "Saved response");
  const remoteHistory = await harness.experimental_call("history", { sessionId: remoteSession.id, cwd });
  assert.equal(remoteHistory.messages[0].text, "Saved response");
  const all = await harness.experimental_call("list", { roots: [], all: true, search: "unlinked" });
  await t.test("chooser excludes both BB origins and keeps an equally named session", () => {
    assert.deepEqual(all.map((session) => session.id), [id]);
  });
  assert.equal((await harness.experimental_call("list", { roots: [], search: "unlinked" })).length, 0);
  const linked = await harness.experimental_call("selectRecent", { sessionId: id, projects: [{ projectId: "linked", roots: [alias] }] });
  assert.equal(linked.projectId, "linked");
  assert.equal(linked.selected.cwd, cwd);
  await assert.rejects(harness.experimental_call("selectRecent", { sessionId: id, projects: [], expectedCwd: directory }), /connected folder/);
  for (const call of calls.filter((call) => call.method === "thread/list")) {
    assert.equal(call.params.currentAccountOnly, true);
    assert.equal(call.params.useStateDbOnly, true);
  }
  assert.equal(calls.some((call) => call.method === "thread/fork" || call.method === "turn/start"), false);
  await rm(folder, { recursive: true });
  await assert.rejects(harness.experimental_call("history", { sessionId: id, cwd: alias }), /connected folder/);
});
