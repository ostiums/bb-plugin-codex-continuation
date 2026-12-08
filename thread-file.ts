import { createHash } from "node:crypto";
import { promisify } from "node:util";
import { zstdCompress } from "node:zlib";

export type ThreadFileRecord =
  | { kind: "row"; table: "threads" | "thread_plugin_metadata"; values: Record<string, string | number | null> }
  | {
    kind: "event"; id: string; threadId: string; environmentId: string; providerThreadId: string;
    scopeKind: "thread" | "turn"; turnId: string | null; itemId: string | null;
    itemKind: "agentMessage" | null; parentToolCallId: null; sequence: number;
    type: string; createdAt: number; data: object;
  };

interface Header {
  threadId: string; projectId: string; providerId: string; title: string; createdAt: number; exportedAt: number;
}
const compress = promisify(zstdCompress);

// BB 0.51 requires zstd JSONL frames and a checksummed seek table.
export async function encodeThreadFile(header: Header, records: Iterable<ThreadFileRecord>): Promise<Uint8Array> {
  const headerFrame = await compress(Buffer.from(`${JSON.stringify({
    kind: "header", format: "bb.thread", formatVersion: 1, projectName: null, archivedAt: null, ...header,
  })}\n`));
  const frames: Buffer[] = [headerFrame];
  const entries: Array<{
    offset: number; compressedBytes: number; rawBytes: number; rows: number;
    firstSequence: number; lastSequence: number; sha256: string;
  }> = [];
  let offset = headerFrame.length;
  let sequence = 0;
  let pending: string[] = [];
  let pendingBytes = 0;
  let firstSequence = 0;
  let frameRows = 0;
  let totalRows = 0;
  async function flush() {
    if (!pending.length) return;
    const raw = Buffer.from(`${pending.join("\n")}\n`);
    const frame = await compress(raw);
    entries.push({
      offset, compressedBytes: frame.length, rawBytes: raw.length, rows: frameRows,
      firstSequence, lastSequence: sequence, sha256: createHash("sha256").update(frame).digest("hex"),
    });
    frames.push(frame);
    offset += frame.length;
    totalRows += frameRows;
    pending = [];
    pendingBytes = 0;
    firstSequence = 0;
    frameRows = 0;
  }
  for (const record of records) {
    const line = JSON.stringify(record);
    pending.push(line);
    pendingBytes += Buffer.byteLength(line) + 1;
    if (record.kind === "event") {
      sequence = record.sequence;
      firstSequence ||= sequence;
      frameRows++;
    }
    if (pendingBytes >= 1024 * 1024) await flush();
  }
  await flush();
  const table = Buffer.from(JSON.stringify({
    formatVersion: 1, frames: entries, headerBytes: headerFrame.length,
    lastSequence: totalRows ? sequence : null,
    rawBytes: entries.reduce((sum, entry) => sum + entry.rawBytes, 0), rows: totalRows, threadId: header.threadId,
  }));
  const trailer = Buffer.alloc(12);
  trailer.writeUInt32LE(table.length);
  trailer.write("BBHSEEK1", 4, "ascii");
  const skippable = Buffer.alloc(8);
  skippable.writeUInt32LE(0x184d2a5e);
  skippable.writeUInt32LE(table.length + trailer.length, 4);
  return Buffer.concat([...frames, skippable, table, trailer]);
}
