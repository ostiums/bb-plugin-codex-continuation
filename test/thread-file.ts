import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { zstdDecompressSync } from "node:zlib";
import { z } from "zod";

const record = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("row"), table: z.string(), values: z.record(z.string(), z.union([z.string(), z.number(), z.null()])) }),
  z.object({
    kind: z.literal("event"), type: z.string(), sequence: z.number(), createdAt: z.number(),
    turnId: z.string().nullable(), providerThreadId: z.string(), environmentId: z.string(),
    data: z.record(z.string(), z.unknown()),
  }),
]);

export function decodeThreadFile(file: Uint8Array) {
  const bytes = Buffer.from(file);
  assert.equal(bytes.subarray(-8).toString(), "BBHSEEK1");
  const tableLength = bytes.readUInt32LE(bytes.length - 12);
  const table = z.object({
    headerBytes: z.number(), rows: z.number(), threadId: z.string(),
    frames: z.array(z.object({
      offset: z.number(), compressedBytes: z.number(), rawBytes: z.number(), rows: z.number(), sha256: z.string(),
    })),
  }).parse(JSON.parse(bytes.subarray(bytes.length - 12 - tableLength, bytes.length - 12).toString()));
  const header = z.object({
    format: z.literal("bb.thread"), formatVersion: z.literal(1),
    threadId: z.string(), projectId: z.string(), providerId: z.string(),
  }).parse(JSON.parse(zstdDecompressSync(bytes.subarray(0, table.headerBytes)).toString()));
  assert.equal(table.threadId, header.threadId);
  const records = table.frames.flatMap((entry) => {
    const frame = bytes.subarray(entry.offset, entry.offset + entry.compressedBytes);
    assert.equal(createHash("sha256").update(frame).digest("hex"), entry.sha256);
    const raw = zstdDecompressSync(frame);
    assert.equal(raw.length, entry.rawBytes);
    const parsed = raw.toString().trimEnd().split("\n").map((line) => record.parse(JSON.parse(line)));
    assert.equal(parsed.filter((line) => line.kind === "event").length, entry.rows);
    return parsed;
  });
  const events = records.filter((row) => row.kind === "event");
  const rows = records.filter((row) => row.kind === "row");
  assert.equal(events.length, table.rows);
  assert.deepEqual(events.map((event) => event.sequence), events.map((_, index) => index + 1));
  return { header, table, events, rows };
}
