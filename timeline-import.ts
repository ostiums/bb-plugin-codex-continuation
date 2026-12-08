import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { z } from "zod";
import { hostContract, providerId } from "./contract.js";
import { encodeThreadFile, type ThreadFileRecord } from "./thread-file.js";

export type TimelineMessage = z.infer<typeof hostContract.history.output>["messages"][number];
type Session = z.infer<typeof hostContract.select.output>;
type TimelinePage = z.infer<typeof hostContract.history.output>;

export async function collectTimeline(read: (cursor?: string) => Promise<TimelinePage>) {
  const pages: TimelineMessage[][] = [];
  const cursors = new Set<string>();
  let cursor: string | undefined;
  for (;;) {
    const page = await read(cursor);
    pages.push(page.messages);
    if (page.nextCursor === null) break;
    if (cursors.has(page.nextCursor)) throw new Error("Codex returned a repeated history cursor.");
    cursors.add(page.nextCursor);
    cursor = page.nextCursor;
  }
  const seen = new Set<string>();
  return pages.reverse().flat().filter((message) => {
    if (seen.has(message.id)) return false;
    seen.add(message.id);
    return true;
  });
}

export function importedThreadId(hostId: string, sessionId: string) {
  const digest = createHash("sha256").update(JSON.stringify([providerId, hostId, sessionId])).digest();
  let bits = BigInt(`0x${digest.subarray(0, 7).toString("hex")}`) >> 6n;
  let suffix = "";
  for (let index = 0; index < 10; index++) {
    suffix = requestAlphabet.charAt(Number(bits & 31n)) + suffix;
    bits >>= 5n;
  }
  return `thr_${suffix}`;
}

interface ImportContext {
  projectId: string;
  hostId: string;
  environmentId: string;
  pluginId: string;
  selected: Session;
  messages: TimelineMessage[];
  now?: number;
}

const requestAlphabet = "23456789abcdefghijkmnpqrstuvwxyz";

function* timelineRecords(context: ImportContext & { now: number; threadId: string }): Generator<ThreadFileRecord> {
  const { projectId, hostId, environmentId, pluginId, selected, messages, now, threadId } = context;
  let sequence = 0;
  function event(type: string, data: object, turnId: string | null = null, time = now, itemId: string | null = null) {
    sequence++;
    return {
      kind: "event", id: `evt_${randomUUID()}`, threadId, environmentId,
      providerThreadId: selected.id, scopeKind: turnId ? "turn" : "thread", turnId,
      itemId, itemKind: itemId ? "agentMessage" : null, parentToolCallId: null,
      sequence, type, createdAt: time, data: { ...data, providerThreadId: selected.id },
    } satisfies ThreadFileRecord;
  }

  yield { kind: "row", table: "threads", values: {
    id: threadId, project_id: projectId, environment_id: environmentId, provider_id: providerId,
    model_override: selected.model, title: selected.title, title_fallback: selected.title,
    status: "idle", status_changed_at: now, latest_attention_at: now,
    origin_kind: "plugin", origin_plugin_id: pluginId,
    created_at: now, updated_at: now,
  } };
  yield { kind: "row", table: "thread_plugin_metadata", values: {
    thread_id: threadId, plugin_id: pluginId,
    metadata_json: JSON.stringify({ sessionId: selected.id, hostId, cwd: selected.cwd }),
  } };
  yield event("thread/identity", {});
  let currentTurn: string | null = null;
  let lastTime = now;
  for (const message of messages) {
    const time = message.time ?? selected.updatedAt;
    const first = currentTurn !== message.turnId;
    if (first && currentTurn !== null) yield event("turn/completed", { status: "completed" }, currentTurn, lastTime);
    currentTurn = message.turnId;
    lastTime = time;
    if (message.role === "user") {
      const requestId = `creq_${Array.from(randomBytes(10), (byte) => requestAlphabet.charAt(byte % requestAlphabet.length)).join("")}`;
      yield event("client/turn/requested", {
        direction: "outbound", source: "tell", initiator: "user", requestId, senderThreadId: null,
        input: [{ type: "text", text: message.text, mentions: [] }],
        target: first ? { kind: "new-turn" } : { kind: "steer", expectedTurnId: currentTurn },
        execution: {
          model: selected.model ?? "default", serviceTier: "default", permissionMode: "auto",
          reasoningLevel: "medium", source: "client/turn/requested",
        },
        request: { method: "turn/start", params: {} },
      }, null, time);
      if (first) yield event("turn/started", {}, currentTurn, time);
      yield event("turn/input/accepted", { clientRequestId: requestId }, currentTurn, time);
    } else {
      if (first) yield event("turn/started", {}, currentTurn, time);
      yield event("item/completed", {
        item: { type: "agentMessage", id: message.id, text: message.text },
      }, currentTurn, time, message.id);
    }
  }
  if (currentTurn !== null) yield event("turn/completed", { status: "completed" }, currentTurn, lastTime);
}

export function createTimelineImport(context: ImportContext): Promise<Uint8Array> {
  const now = context.now ?? Date.now();
  const threadId = importedThreadId(context.hostId, context.selected.id);
  return encodeThreadFile({
    threadId, projectId: context.projectId, providerId, title: context.selected.title, createdAt: now, exportedAt: now,
  }, timelineRecords({ ...context, now, threadId }));
}
