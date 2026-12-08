import assert from "node:assert/strict";
import { test } from "node:test";
import { actionKey, draftKey, hasPendingDraft, pendingAction, sessionEntry } from "../drafts.js";

function storage(entries: Array<[string, string]>) {
  const values = new Map(entries);
  return { get length() { return values.size; }, key: (index: number) => [...values.keys()][index] ?? null, getItem: (key: string) => values.get(key) ?? null };
}
const sessionId = "00000000-0000-4000-8000-000000000001";
const action = { id: "00000000-0000-4000-8000-000000000010", text: "", mode: "fork", projectId: "project-test" };

test("saved drafts remain previewable after a BB thread and project have been registered", () => {
  const saved = storage([[draftKey(sessionId), "Keep this failed send"]]);
  assert.equal(hasPendingDraft(saved, sessionId), true);
  assert.equal(sessionEntry({ hasDraft: hasPendingDraft(saved, sessionId), threadId: "thr-existing", projectId: "registered", status: "busy" }), "preview");
  assert.equal(sessionEntry({ hasDraft: false, threadId: "thr-existing", projectId: "registered", status: "busy" }), "thread");
});

test("project-scoped unfinished chooser forks keep their original action ID over remount", () => {
  const key = actionKey(sessionId, action.projectId);
  const saved = storage([[key, JSON.stringify(action)]]);
  assert.equal(hasPendingDraft(saved, sessionId), true);
  assert.deepEqual(pendingAction(saved, sessionId), { key, action });
  assert.deepEqual(pendingAction(saved, sessionId, action.projectId), { key, action });
  assert.notEqual(actionKey(sessionId, "another-project"), key);
  assert.equal(sessionEntry({ hasDraft: hasPendingDraft(saved, sessionId), threadId: null, projectId: "registered", status: "idle" }), "preview");
});

test("unfinished first-send action preserves the payload scope when its folder gains a project", () => {
  const original = { id: action.id, text: "Pending message", mode: "resume" };
  const key = actionKey(sessionId);
  const saved = storage([[key, JSON.stringify(original)]]);
  assert.deepEqual(pendingAction(saved, sessionId, "new-project")?.action, original);
  assert.equal(hasPendingDraft(saved, sessionId), true);
});

test("busy linked sessions cannot import through Continue, while unlinked sessions remain readable", () => {
  assert.equal(sessionEntry({ hasDraft: false, threadId: null, projectId: "linked", status: "busy" }), "disabled");
  assert.equal(sessionEntry({ hasDraft: false, threadId: null, projectId: "linked", status: "idle" }), "continue");
  assert.equal(sessionEntry({ hasDraft: false, threadId: null, projectId: null, status: "busy" }), "preview");
});

test("empty or corrupt drafts do not hide valid scoped recovery actions", () => {
  const key = actionKey(sessionId, action.projectId);
  const saved = storage([[draftKey(sessionId), "  "], [actionKey(sessionId), "bad json"], [key, JSON.stringify(action)]]);
  assert.deepEqual(pendingAction(saved, sessionId)?.action, action);
  assert.equal(hasPendingDraft(storage([[draftKey(sessionId), "  "]]), sessionId), false);
});
