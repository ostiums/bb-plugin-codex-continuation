import assert from "node:assert/strict";
import { test } from "node:test";
import { readCodexResponse } from "../codex.js";

test("Codex errors preserve their message when there is no result", () => {
  const reply = readCodexResponse({ id: 7, error: { code: -32600, message: "Session locked" } });
  assert.deepEqual(reply, { id: 7, error: { message: "Session locked" } });
});
