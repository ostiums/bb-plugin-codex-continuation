import { experimental_defineProviderBridge, THREAD_DELTA_NOTIFICATION_METHOD } from "@get-bb/plugin-sdk/provider-bridge";
import { fileURLToPath, pathToFileURL } from "node:url";
import { z } from "zod";
import { codexHome } from "./codex.js";
import { bridgeBinding, clearedNotice, connectMarker, sessionEnv } from "./contract.js";
import { continuationFlag } from "./native-bridge.js";

const bundledBridge = "/Applications/bb.app/Contents/Resources/app.asar.unpacked/node_modules/bb-app/server/dist/builtin-plugins/provider-codex/dist/host.js";
const delegateSchema = z.object({
  experimental_providerBridge: z.object({
    experimental_apiVersion: z.literal(1),
    handleLine: z.custom<(line: string) => void>((value) => typeof value === "function"),
    onClose: z.custom<() => void>((value) => typeof value === "function").optional(),
  }),
});
const request = z.looseObject({
  id: z.union([z.number(), z.string()]),
  method: z.string(),
  params: z.looseObject({
    threadId: z.string().optional(),
    cwd: z.string().optional(),
    providerThreadId: z.string().optional(),
    clientRequestId: z.string().optional(),
    input: z.array(z.looseObject({ type: z.string(), text: z.string().optional() })).optional(),
    options: z.looseObject({ envVars: z.record(z.string(), z.string()).optional() }).optional(),
  }).optional(),
});

type Delegate = z.infer<typeof delegateSchema>["experimental_providerBridge"];
let loading: Promise<Delegate> | undefined;
let delegate: Delegate | undefined;

function loadDelegate() {
  loading ??= import(pathToFileURL(bundledBridge).href).then((module: unknown) => {
    delegate = delegateSchema.parse(module).experimental_providerBridge;
    return delegate;
  });
  return loading;
}

function send(payload: Record<string, unknown>) {
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...payload })}\n`);
}

function parseJson(text: string): unknown {
  try { return JSON.parse(text); } catch { return undefined; }
}

export function route(line: string, home: string) {
  const parsed = request.safeParse(parseJson(line));
  if (!parsed.success) return { kind: "forward" as const, line };
  const { id, method, params } = parsed.data;
  if (method === "thread/archive" || method === "thread/discard") {
    return { kind: "forward" as const, line: JSON.stringify({
      ...parsed.data,
      method: "thread/stop",
      params: { ...params, intent: "release", activeTurnId: null },
    }) };
  }
  if (method === "thread/unarchive" || method === "thread/name/set") {
    return { kind: "ack" as const, id };
  }

  const startup = method === "thread/start" || method === "thread/resume";
  const turn = method === "turn/start" || method === "turn/steer";
  if (!startup && !turn) return { kind: "forward" as const, line };

  const options = params?.options;
  const target = bridgeBinding.safeParse(parseJson(options?.envVars?.[sessionEnv] ?? ""));
  if (!params || !options || !target.success || (startup && params.cwd !== target.data.cwd) ||
    (method !== "thread/start" && params.providerThreadId !== target.data.sessionId)) {
    return { kind: "reject" as const, id, message: "Open the session using Continue Codex session in its original project." };
  }

  if (target.data.cleared) return { kind: "reject" as const, id, message: clearedNotice };

  if (turn && params.input?.some((part) =>
    part.type === "text" && part.text === connectMarker && part.visibility === "agent-only"
  )) {
    if (method === "turn/start" && params.threadId && params.clientRequestId && params.input.length === 1) {
      return { kind: "connected" as const, id, threadId: params.threadId, clientRequestId: params.clientRequestId };
    }
    return { kind: "reject" as const, id, message: "Could not finish connecting the Codex session." };
  }

  const envVars: Record<string, string> = {
    ...options.envVars,
    CODEX_HOME: home,
    BB_CODEX_BRIDGE_APP_SERVER_COMMAND: "node",
    BB_CODEX_BRIDGE_APP_SERVER_ARGS: JSON.stringify([fileURLToPath(import.meta.url), continuationFlag, target.data.sessionId]),
  };
  delete envVars[sessionEnv];
  return { kind: "forward" as const, line: JSON.stringify({
    ...parsed.data,
    method: startup ? "thread/resume" : method,
    params: { ...params, providerThreadId: target.data.sessionId, options: { ...options, envVars } },
  }) };
}

function stopDelegate() { delegate?.onClose?.(); }

export const experimental_providerBridge = experimental_defineProviderBridge({
  handleLine(line) {
    const routed = route(line, codexHome);
    switch (routed.kind) {
      case "ack":
        send({ id: routed.id, result: { ok: true } });
        return;
      case "reject":
        send({ id: routed.id, error: { code: -32000, message: routed.message } });
        return;
      case "connected":
        send({ id: routed.id, result: { threadId: routed.threadId } });
        send({ method: THREAD_DELTA_NOTIFICATION_METHOD, params: { threadId: routed.threadId, deltas: [
          { kind: "input.accepted", clientRequestId: routed.clientRequestId },
          { kind: "turn.boundary", status: "completed", claimIfIdle: true },
        ] } });
        return;
      case "forward":
        void loadDelegate().then((bridge) => bridge.handleLine(routed.line)).catch((error: unknown) => {
          const parsed = request.safeParse(parseJson(line));
          if (parsed.success) send({ id: parsed.data.id, error: {
            code: -32000,
            message: error instanceof Error ? error.message : String(error),
          } });
        });
    }
  },
  onClose: stopDelegate,
  onSigterm: stopDelegate,
  onSigint: stopDelegate,
});
