import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

export const providerId = "codex-continuation";
export const connectMarker = "[BB: connect existing Codex session]";
export const sessionEnv = "BB_CODEX_CONTINUATION_SESSION";
export const clearedNotice = "A continued Codex session keeps its native context. Start a regular Codex chat for a fresh context.";
export const sessionId = z.uuid();
const projectId = z.string().min(1);
const threadId = z.string().min(1);

export const binding = z.object({
  sessionId,
  hostId: z.string().min(1),
  cwd: z.string().min(1),
});
export const bridgeBinding = binding.extend({ cleared: z.boolean().optional() });

const session = z.object({
  id: sessionId,
  title: z.string(),
  cwd: z.string(),
  updatedAt: z.number(),
  model: z.string().min(1).nullable(),
  status: z.enum(["idle", "busy", "unavailable"]),
  reason: z.string().nullable(),
});

export const recentLimit = 24;
export const recentPageSize = 5;
const recentCursor = z.string().min(1);
const recentSession = session.extend({ projectName: z.string(), projectId: projectId.nullable() });
const recentResult = z.object({
  sessions: z.array(recentSession).max(recentLimit),
  nextCursor: recentCursor.nullable().optional(),
});
const projectDirectories = z.object({ projectId, roots: z.array(z.string()) });
const resumeRecent = z.object({ sessionId });

const historyCursor = z.string().min(1).optional();
const historyResult = z.object({
  messages: z.array(z.object({ id: z.string(), role: z.enum(["user", "assistant"]), text: z.string() })),
  nextCursor: z.string().nullable(),
});

export const rpc = defineRpcContract({
  recent: {
    input: z.object({ cursor: recentCursor }).nullable(),
    output: recentResult.extend({ sessions: z.array(recentSession.extend({ threadId: threadId.nullable() })).max(recentLimit) }),
  },
  preview: { input: z.object({ sessionId, projectId: projectId.optional(), cursor: historyCursor }), output: historyResult.extend({ selected: session, threadId: threadId.nullable() }) },
  activate: {
    input: z.discriminatedUnion("mode", [
      z.object({ sessionId, projectId: projectId.optional(), actionId: z.uuid(), mode: z.literal("resume"), text: z.string().refine((text) => text.trim().length > 0) }),
      z.object({ sessionId, projectId: projectId.optional(), actionId: z.uuid(), mode: z.literal("fork") }),
    ]),
    output: z.object({ threadId: threadId.nullable(), notice: z.string().nullable() }),
  },
  resumeRecent: { input: resumeRecent, output: z.object({ threadId }) },
  list: {
    input: z.object({ projectId: projectId.nullable(), search: z.string().trim().max(512).optional() }),
    output: z.object({ sessions: z.array(session.extend({ projectId: projectId.nullable(), threadId: threadId.nullable(), archived: z.boolean() })) }),
  },
  connect: {
    input: z.object({ projectId, sessionId, mode: z.enum(["resume", "fork"]) }),
    output: z.object({ threadId }),
  },
  history: {
    input: z.object({ threadId, cursor: historyCursor }),
    output: historyResult,
  },
});

export const hostContract = defineRpcContract({
  recent: {
    input: z.object({ projects: z.array(projectDirectories.extend({ name: z.string() })), cursor: recentCursor.optional() }),
    output: recentResult,
    experimental_retryable: true,
  },
  resolve: {
    input: resumeRecent.extend({ projects: z.array(projectDirectories) }),
    output: z.object({ projectId: projectId.nullable(), selected: session }),
    experimental_retryable: true,
  },
  selectRecent: {
    input: resumeRecent.extend({ projects: z.array(projectDirectories), expectedCwd: z.string().optional() }),
    output: z.object({ projectId: projectId.nullable(), selected: session }),
  },
  list: {
    input: z.object({ roots: z.array(z.string()), all: z.boolean().optional(), projects: z.array(projectDirectories).optional(), search: z.string().optional() }),
    output: z.array(session.extend({ projectId: projectId.nullable() })),
    experimental_retryable: true,
  },
  select: {
    input: z.object({ roots: z.array(z.string()), sessionId, mode: z.enum(["resume", "fork"]) }),
    output: session,
  },
  recoverFork: {
    input: z.object({ roots: z.array(z.string()), sessionId }),
    output: z.discriminatedUnion("status", [
      z.object({ status: z.literal("available"), selected: session }),
      z.object({ status: z.literal("missing") }),
    ]),
  },
  history: {
    input: z.object({ sessionId, cwd: z.string(), cursor: historyCursor }),
    output: historyResult.extend({
      messages: z.array(z.object({
        id: z.string(), turnId: z.string(), role: z.enum(["user", "assistant"]), text: z.string(),
        time: z.number().int().nullable(),
      })),
    }),
    experimental_retryable: true,
  },
});
