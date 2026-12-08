import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { hostContract, sessionId } from "./contract.js";

const prefix = "pending-fork/";
const pendingFork = z.object({ createdAt: z.number(), sessionId, title: z.string() });
type Kv = BbPluginApi["storage"]["kv"];

export function pendingForkKey(hostId: string, projectId: string, sourceId: string) {
  return `${prefix}${JSON.stringify([hostId, projectId, sourceId])}`;
}

export async function readPendingFork(kv: Kv, key: string) {
  const saved = pendingFork.safeParse(await kv.get<unknown>(key));
  return saved.success ? saved.data : undefined;
}

export async function savePendingFork(kv: Kv, key: string, selected: z.infer<typeof hostContract.select.output>) {
  await kv.set(key, { createdAt: Date.now(), sessionId: selected.id, title: selected.title });
  const keys = await kv.list(prefix);
  if (keys.length <= 32) return;
  const entries = await Promise.all(keys.map(async (entryKey) => ({
    key: entryKey, value: pendingFork.safeParse(await kv.get<unknown>(entryKey)),
  })));
  const older = entries.filter((entry) => entry.key !== key).sort((a, b) =>
    (a.value.success ? a.value.data.createdAt : 0) - (b.value.success ? b.value.data.createdAt : 0));
  // Bound recovery metadata without deleting any native session or BB thread.
  for (const entry of older.slice(0, keys.length - 32)) await kv.delete(entry.key);
}
