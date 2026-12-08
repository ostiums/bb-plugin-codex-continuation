export function isWriterConflict(detail: string): boolean {
  return /\bthread\s+\S+\s+already has an active writer\b/i.test(detail);
}

export function retryReachedOutcome({ previousSeq, outcome, status, writerConflict }: {
  previousSeq: number;
  outcome?: { seq: number; type: string };
  status?: string;
  writerConflict: boolean;
}): boolean {
  if (status === "idle") return true;
  if (!outcome || outcome.seq <= previousSeq) return false;
  if (writerConflict) return status === "error";
  return status === "error" || outcome.type === "turn/started" || outcome.type === "turn/completed";
}
