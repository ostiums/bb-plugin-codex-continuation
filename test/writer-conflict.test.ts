import assert from "node:assert/strict";
import { test } from "node:test";
import { isWriterConflict, retryReachedOutcome } from "../writer-conflict.js";

const sessionId = "018e23fc-2b0d-7da1-9846-c123f4319380";

test("recognizes Codex's concurrent writer error in the persisted failure detail", () => {
  assert.equal(isWriterConflict(`thread ${sessionId} already has an active writer`), true);
  assert.equal(isWriterConflict(`Codex failed: thread ${sessionId} already has an active writer`), true);
});

test("ordinary thread failures do not lock the composer", () => {
  assert.equal(isWriterConflict("Command thread.start failed"), false);
  assert.equal(isWriterConflict(`thread ${sessionId} was not found`), false);
});


test("a retried turn unlocks its controls once Codex starts it", () => {
  assert.equal(retryReachedOutcome({ previousSeq: 4, outcome: { seq: 5, type: "turn/started" }, status: "active", writerConflict: false }), true);
  assert.equal(retryReachedOutcome({ previousSeq: 4, outcome: { seq: 4, type: "system/error" }, status: "active", writerConflict: true }), false);
});

test("a repeated writer failure keeps input locked until BB reports the failure", () => {
  const args = { previousSeq: 4, outcome: { seq: 5, type: "system/error" }, writerConflict: true };
  assert.equal(retryReachedOutcome({ ...args, status: "active" }), false);
  assert.equal(retryReachedOutcome({ ...args, status: "error" }), true);
});
