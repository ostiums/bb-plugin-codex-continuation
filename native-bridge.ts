import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { z } from "zod";
import { sessionId } from "./contract.js";

export const continuationFlag = "--bb-continue-codex-session";
const envelope = z.object({
  id: z.union([z.number(), z.string()]),
  method: z.string(),
  params: z.object({ threadId: z.string().optional(), path: z.string().nullish() }).optional(),
});

export function rejectSessionChange(line: string, selectedId: string) {
  let value: unknown;
  try { value = JSON.parse(line); } catch { return null; }
  const parsed = envelope.safeParse(value);
  if (!parsed.success) return null;
  const { id, method, params } = parsed.data;
  const changesIdentity = method === "thread/start" || method === "thread/fork" ||
    (method === "thread/resume" && (params?.threadId !== selectedId || Boolean(params.path)));
  if (!changesIdentity) return null;
  return JSON.stringify({
    id,
    error: { code: -32600, message: "BB could not continue the original Codex session with these settings. Use Fork to open a separate session." },
  });
}

export function forwardSelectedSession(args: string[]) {
  const [flag, rawId, ...codexArgs] = args;
  if (flag !== continuationFlag) return;
  const selected = sessionId.safeParse(rawId);
  if (!selected.success) throw new Error("Missing Codex session ID for continuation.");
  const child = spawn("codex", ["app-server", ...codexArgs], { stdio: ["pipe", "pipe", "inherit"] });
  child.stdout.pipe(process.stdout);
  const input = createInterface({ input: process.stdin });
  input.on("line", (line) => {
    const error = rejectSessionChange(line, selected.data);
    if (error) process.stdout.write(`${error}\n`);
    else if (!child.stdin.destroyed) child.stdin.write(`${line}\n`);
  });
  input.once("close", () => child.stdin.end());
  child.stdin.on("error", () => input.close());
  child.once("error", (error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
  child.once("close", (code) => {
    input.close();
    process.stdin.pause();
    process.exitCode = code ?? 1;
  });
  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    process.once(signal, () => child.kill(signal));
  }
}
