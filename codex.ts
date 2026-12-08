import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import WebSocket from "ws";
import { z } from "zod";

export const codexHome = process.env.CODEX_HOME ?? join(homedir(), ".codex");
const socketPath = join(codexHome, "app-server-control", "app-server-control.sock");
const requestTimeout = 12_000;

interface Transport {
  send(line: string): void;
  close(): void | Promise<void>;
}

type Request = (method: string, params: Record<string, unknown>) => Promise<unknown>;

const response = z.union([
  z.object({ id: z.number(), error: z.object({ message: z.string() }) }),
  z.object({ id: z.number(), result: z.unknown() }),
]);

export function readCodexResponse(value: unknown) {
  const parsed = response.safeParse(value);
  return parsed.success ? parsed.data : null;
}

export async function withCodex<T>(
  signal: AbortSignal,
  run: (request: Request) => Promise<T>,
  transportKind: "daemon" | "process" = "daemon",
): Promise<T> {
  let nextId = 0;
  let closed: Error | undefined;
  const pending = new Map<number, (error: Error | null, result?: unknown) => void>();

  function receive(line: string) {
    let value: unknown;
    try { value = JSON.parse(line); } catch {
      fail(new Error("Codex sent an invalid JSON message."));
      return;
    }
    const reply = readCodexResponse(value);
    if (!reply) return;
    const settle = pending.get(reply.id);
    if ("error" in reply) settle?.(new Error(reply.error.message));
    else settle?.(null, reply.result);
  }

  function fail(error: Error) {
    closed = error;
    for (const settle of pending.values()) settle(error);
  }

  const abort = () => fail(new Error("Codex request cancelled."));
  signal.throwIfAborted();
  signal.addEventListener("abort", abort, { once: true });
  let transport: Transport | undefined;
  try {
    transport = transportKind === "daemon"
      ? await openSocket(receive, fail, signal)
      : openProcess(receive, fail);

    const connection = transport;
    const request: Request = (method, params) => new Promise((resolve, reject) => {
      if (closed) return reject(closed);
      const id = ++nextId;
      const timeout = setTimeout(() => settle(new Error(`Codex timed out on ${method}.`)), requestTimeout);
      function settle(error: Error | null, result?: unknown) {
        pending.delete(id);
        clearTimeout(timeout);
        if (error) reject(error);
        else resolve(result);
      }
      pending.set(id, settle);
      try {
        connection.send(JSON.stringify({ id, method, params }));
      } catch (error) {
        settle(error instanceof Error ? error : new Error(String(error)));
      }
    });

    await request("initialize", {
      clientInfo: { name: "bb_codex_continuation", version: "0.1.0" },
      capabilities: { experimentalApi: true },
    });
    connection.send(JSON.stringify({ method: "initialized" }));
    return await run(request);
  } finally {
    signal.removeEventListener("abort", abort);
    await transport?.close();
  }
}

async function openSocket(
  receive: (line: string) => void,
  fail: (error: Error) => void,
  signal: AbortSignal,
): Promise<Transport> {
  const socket = new WebSocket(`ws+unix://${socketPath}:/`, { handshakeTimeout: 4_000 });
  socket.on("message", (data) => receive(data.toString()));
  socket.on("error", fail);
  socket.on("close", () => fail(new Error("Codex App Server disconnected.")));
  const abortOpen = () => socket.terminate();
  try {
    await new Promise<void>((resolve, reject) => {
      socket.once("open", resolve);
      socket.once("error", reject);
      socket.once("close", () => reject(new Error("Codex App Server disconnected.")));
      if (signal.aborted) socket.terminate();
      else signal.addEventListener("abort", abortOpen, { once: true });
    });
  } catch (error) {
    socket.terminate();
    throw new Error("Could not connect to the local Codex App Server. Open Codex or start its local daemon.", { cause: error });
  } finally {
    signal.removeEventListener("abort", abortOpen);
  }
  return { send: (line) => socket.send(line), close: () => socket.close() };
}

function openProcess(receive: (line: string) => void, fail: (error: Error) => void): Transport {
  const child = spawn("codex", ["app-server"], {
    stdio: ["pipe", "pipe", "ignore"],
    env: { ...process.env, CODEX_HOME: codexHome },
  });
  child.on("error", fail);
  child.stdin.on("error", fail);
  child.on("exit", () => fail(new Error("Codex App Server exited.")));
  createInterface({ input: child.stdout }).on("line", receive);
  return {
    send: (line) => child.stdin.write(`${line}\n`),
    close: () => new Promise<void>((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null || child.pid === undefined) {
        resolve();
        return;
      }
      const terminate = setTimeout(() => child.kill("SIGKILL"), 2_000);
      child.once("exit", () => {
        clearTimeout(terminate);
        resolve();
      });
      child.stdin.end();
    }),
  };
}
