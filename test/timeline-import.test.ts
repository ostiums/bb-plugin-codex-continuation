import assert from "node:assert/strict";
import { test } from "node:test";
import { z } from "zod";
import { collectTimeline, createTimelineImport, importedThreadId, type TimelineMessage } from "../timeline-import.js";
import { decodeThreadFile } from "./thread-file.js";

export const selected = {
  id: "00000000-0000-4000-8000-000000000001", title: "Synthetic history", cwd: "/synthetic/project",
  model: "gpt-6.2-sol", status: "idle" as const, reason: null, updatedAt: 3000,
};
const context = { projectId: "project-test", hostId: "host-test", environmentId: "env-test", pluginId: "codex-continuation", selected, now: 10000 };
const message = (turnId: string, id: string, role: TimelineMessage["role"], time: number | null): TimelineMessage =>
  ({ turnId, id: `${turnId}:${id}`, role, text: `${role} ${id}`, time });

test("timeline pagination keeps the full chronological text and distinct turn/item identities", async () => {
  const old = message("old", "same-id", "user", 1000);
  const newer = message("new", "same-id", "assistant", 2000);
  const cursors: Array<string | undefined> = [];
  const result = await collectTimeline(async (cursor) => {
    cursors.push(cursor);
    return cursor ? { messages: [old], nextCursor: null }
      : { messages: [old, newer], nextCursor: "older" };
  });
  assert.deepEqual(cursors, [undefined, "older"]);
  assert.deepEqual(result, [old, newer]);
});

test("timeline collection fails on cursor cycles and read failures instead of importing partial history", async () => {
  await assert.rejects(collectTimeline(async () => ({ messages: [], nextCursor: "loop" })), /repeated history cursor/);
  await assert.rejects(collectTimeline(async (cursor) => {
    if (cursor) throw new Error("read failed");
    return { messages: [message("turn", "one", "user", null)], nextCursor: "older" };
  }), /read failed/);
});

test("thread files preserve all text, historical times, native model/session and plugin attribution", async () => {
  const messages = [
    message("turn-one", "first", "user", 1000), message("turn-one", "reply", "assistant", 1500),
    message("turn-one", "steer", "user", 1800), message("turn-one", "reply-two", "assistant", 2000),
    message("turn-two", "next", "user", null), message("turn-two", "reply", "assistant", 4000),
  ];
  const file = decodeThreadFile(await createTimelineImport({ ...context, messages }));
  const requests = file.events.filter((event) => event.type === "client/turn/requested");
  assert.deepEqual(requests.map((event) => event.createdAt), [1000, 1800, 3000]);
  assert.deepEqual(requests.map((event) => z.object({ input: z.array(z.object({ text: z.string() })) }).parse(event.data).input[0].text),
    [messages[0].text, messages[2].text, messages[4].text]);
  for (const request of requests) {
    const data = z.object({ requestId: z.string(), execution: z.object({ model: z.string() }) }).parse(request.data);
    assert.match(data.requestId, /^creq_[23456789abcdefghijkmnpqrstuvwxyz]{10}$/);
    assert.equal(data.execution.model, selected.model);
  }
  const replies = file.events.filter((event) => event.type === "item/completed");
  assert.deepEqual(replies.map((event) => event.createdAt), [1500, 2000, 4000]);
  assert.deepEqual(replies.map((event) => z.object({ item: z.object({ text: z.string() }) }).parse(event.data).item.text),
    [messages[1].text, messages[3].text, messages[5].text]);
  assert.ok(file.events.every((event) => event.providerThreadId === selected.id && event.environmentId === context.environmentId));
  const thread = file.rows.find((row) => row.table === "threads");
  assert.equal(thread?.values.origin_plugin_id, context.pluginId);
  assert.equal(thread?.values.environment_id, context.environmentId);
  assert.equal(thread?.values.model_override, selected.model);
  const metadata = file.rows.find((row) => row.table === "thread_plugin_metadata");
  assert.equal(metadata?.values.metadata_json, JSON.stringify({ sessionId: selected.id, hostId: context.hostId, cwd: selected.cwd }));
});

test("empty sessions still carry native identity and large text spans valid frames", async () => {
  const empty = decodeThreadFile(await createTimelineImport({ ...context, messages: [] }));
  assert.deepEqual(empty.events.map((event) => event.type), ["thread/identity"]);
  const text = "Long synthetic answer. ".repeat(60000);
  const large = decodeThreadFile(await createTimelineImport({ ...context,
    messages: [{ ...message("turn", "reply", "assistant", 1000), text }],
  }));
  assert.ok(large.table.frames.length > 1);
  const completed = large.events.find((event) => event.type === "item/completed");
  assert.equal(z.object({ item: z.object({ text: z.string() }) }).parse(completed?.data).item.text, text);
});

test("import identity is stable for retries and isolated by native session and host", () => {
  assert.match(importedThreadId("host-a", selected.id), /^thr_[23456789abcdefghijkmnpqrstuvwxyz]{10}$/);
  assert.equal(importedThreadId("host-a", selected.id), importedThreadId("host-a", selected.id));
  assert.notEqual(importedThreadId("host-a", selected.id), importedThreadId("host-b", selected.id));
  assert.notEqual(importedThreadId("host-a", selected.id), importedThreadId("host-a", "other-session"));
});
