import assert from "node:assert/strict";
import { test } from "node:test";
import { route } from "../bridge.js";
import { connectMarker, sessionEnv } from "../contract.js";
import { continuationFlag, rejectSessionChange } from "../native-bridge.js";

const sessionId = "018e23fc-2b0d-7da1-9846-c123f4319380";
const cwd = "/project";
const options = { envVars: { [sessionEnv]: JSON.stringify({ sessionId, hostId: "host_mac", cwd }) } };
const home = "/home/me/.codex";

function send(method: string, params: Record<string, unknown> = {}) {
  return route(JSON.stringify({ id: 1, method, params }), home);
}

test("connect resumes the chosen ID using the original folder and a dedicated app-server", () => {
  const routed = send("thread/start", { cwd, options });
  assert.equal(routed.kind, "forward");
  const payload = JSON.parse(routed.line);
  assert.equal(payload.method, "thread/resume");
  assert.equal(payload.params.providerThreadId, sessionId);
  assert.equal(payload.params.cwd, cwd);
  assert.equal(payload.params.options.envVars.CODEX_HOME, home);
  const args = JSON.parse(payload.params.options.envVars.BB_CODEX_BRIDGE_APP_SERVER_ARGS);
  assert.deepEqual(args.slice(1), [continuationFlag, sessionId]);
  assert.equal(payload.params.options.envVars[sessionEnv], undefined);
});

test("a missing binding, changed folder or wrong provider ID cannot start a Codex session", () => {
  assert.equal(send("thread/start", { cwd }).kind, "reject");
  assert.equal(send("thread/start", { cwd: "/other", options }).kind, "reject");
  assert.equal(send("thread/resume", { cwd, options, providerThreadId: "another" }).kind, "reject");
  assert.equal(send("turn/start", { options, providerThreadId: "another" }).kind, "reject");
});

test("the initial BB-only marker never enters Codex history", () => {
  const input = [{ type: "text", text: connectMarker, visibility: "agent-only" }];
  const params = { threadId: "thr_demo", clientRequestId: "req_demo", providerThreadId: sessionId, options };
  assert.deepEqual(send("turn/start", { ...params, input }), {
    kind: "connected", id: 1, threadId: "thr_demo", clientRequestId: "req_demo",
  });
  assert.equal(send("turn/start", { ...params, input: [...input, { type: "text", text: "More" }] }).kind, "reject");
  assert.equal(send("turn/start", { ...params, input: [{ type: "text", text: connectMarker }] }).kind, "forward");
});

test("archive and discard release the BB runner without archiving Codex's session", () => {
  for (const method of ["thread/archive", "thread/discard"]) {
    const routed = send(method, { threadId: "thr_demo", providerThreadId: sessionId });
    assert.equal(routed.kind, "forward");
    const payload = JSON.parse(routed.line);
    assert.equal(payload.method, "thread/stop");
    assert.equal(payload.params.intent, "release");
  }
  assert.equal(send("thread/unarchive").kind, "ack");
  assert.equal(send("thread/name/set").kind, "ack");
});


test("dedicated App Server cannot fork or silently start a replacement session", () => {
  for (const method of ["thread/start", "thread/fork"]) {
    const rejection = rejectSessionChange(JSON.stringify({ id: 2, method, params: { threadId: sessionId } }), sessionId);
    assert.match(rejection ?? "", /Use Fork/);
  }
  assert.notEqual(rejectSessionChange(JSON.stringify({ id: 2, method: "thread/resume", params: { threadId: "another" } }), sessionId), null);
  assert.equal(rejectSessionChange(JSON.stringify({ id: 2, method: "thread/resume", params: { threadId: sessionId } }), sessionId), null);
});


test("clearing BB context cannot restore an old native context on the next send", () => {
  const cleared = { envVars: { [sessionEnv]: JSON.stringify({ sessionId, hostId: "host_mac", cwd, cleared: true }) } };
  const routed = send("thread/start", { cwd, options: cleared });
  assert.equal(routed.kind, "reject");
  assert.match(routed.message, /fresh context/);
});
