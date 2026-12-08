import { z } from "zod";

export const draftAction = z.object({
  id: z.uuid(), text: z.string(), mode: z.enum(["resume", "fork"]), projectId: z.string().optional(),
});
type StorageReader = Pick<Storage, "getItem" | "key" | "length">;

export function draftKey(sessionId: string) {
  return `codex-continuation/draft/${sessionId}`;
}

export function actionKey(sessionId: string, projectId?: string) {
  return `${draftKey(sessionId)}/${projectId ? `fork/${encodeURIComponent(projectId)}` : "action"}`;
}

export function pendingAction(storage: StorageReader, sessionId: string, projectId?: string) {
  try {
    const keys = [actionKey(sessionId, projectId), actionKey(sessionId)];
    const prefix = `${draftKey(sessionId)}/fork/`;
    for (let index = 0; index < storage.length; index++) {
      const key = storage.key(index);
      if (key?.startsWith(prefix)) keys.push(key);
    }
    for (const key of new Set(keys)) {
      try {
        const parsed = draftAction.safeParse(JSON.parse(storage.getItem(key) ?? "null"));
        if (parsed.success) return { key, action: parsed.data };
      } catch { /* Skip malformed rows while keeping other recovery actions reachable. */ }
    }
  } catch { /* Unavailable storage leaves the mounted draft intact. */ }
  return null;
}

export function hasPendingDraft(storage: StorageReader, sessionId: string) {
  try { return Boolean(storage.getItem(draftKey(sessionId))?.trim() || pendingAction(storage, sessionId)); }
  catch { return false; }
}


export function sessionEntry(input: { hasDraft: boolean; threadId: string | null; projectId: string | null; status: "idle" | "busy" | "unavailable" }) {
  if (input.hasDraft) return "preview";
  if (input.threadId) return "thread";
  if (!input.projectId) return "preview";
  return input.status === "idle" ? "continue" : "disabled";
}
