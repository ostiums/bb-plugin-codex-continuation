import { useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  experimental_Icon as Icon,
  experimental_useThread,
  useBbNavigate,
  useComposer,
  useRpc,
  useSdk,
} from "@get-bb/plugin-sdk/app";
import { binding, providerId, rpc } from "./contract.js";
import { isWriterConflict, retryReachedOutcome } from "./writer-conflict.js";

type PendingRecovery = "retry" | "fork" | null;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "Could not recover the Codex connection. Try again.";
}

export function WriterRecoveryBanner() {
  const composer = useComposer();
  return composer.scope.kind === "thread" ? (
    <ThreadWriterRecovery
      key={`${composer.key}:${composer.scope.threadId}`}
      threadId={composer.scope.threadId}
      projectId={composer.scope.projectId}
    />
  ) : null;
}

function ThreadWriterRecovery({ threadId, projectId }: { threadId: string; projectId: string }) {
  const composer = useComposer();
  const sdk = useSdk();
  const client = useRpc<typeof rpc>();
  const navigate = useBbNavigate();
  const { thread } = experimental_useThread(threadId);
  const continued = thread?.providerId === providerId;
  const failed = continued && thread.status === "error";
  const [conflict, setConflict] = useState(false);
  const [pending, setPending] = useState<PendingRecovery>(null);
  const [error, setError] = useState<string | null>(null);
  const banner = useRef<HTMLDivElement>(null);
  const mounted = useRef(true);
  const busy = useRef(false);
  const latestSeq = useRef(0);
  const retryBoundary = useRef(0);
  const [retryDelivery, setRetryDelivery] = useState<{ queuedMessageId: string | null } | null>(null);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  useEffect(() => {
    if (!continued) return;
    if (!failed && pending !== "retry") {
      setConflict(false);
      return;
    }
    const controller = new AbortController();
    let read = 0;

    async function inspect() {
      const currentRead = ++read;
      try {
        const events = await sdk.threads.events.list({
          threadId,
          types: ["system/error", "provider/error", "turn/started", "turn/completed"],
          order: "desc",
          limit: "1",
          signal: controller.signal,
        });
        if (controller.signal.aborted || currentRead !== read) return;
        const outcome = events[0];
        latestSeq.current = outcome?.seq ?? 0;
        const detail = outcome?.type === "system/error" || outcome?.type === "provider/error"
          ? `${outcome.data.message}\n${outcome.data.detail ?? ""}`
          : outcome?.type === "turn/completed" && outcome.data.status === "failed"
            ? outcome.data.error?.message ?? ""
            : "";
        const writerConflict = isWriterConflict(detail);
        if (pending === "retry") {
          if (!retryDelivery) return;
          const reachedOutcome = retryReachedOutcome({
            previousSeq: retryBoundary.current,
            outcome,
            status: thread?.status,
            writerConflict,
          });
          if (!reachedOutcome) {
            if (!retryDelivery.queuedMessageId || !failed) return;
            const queue = await sdk.threads.queuedMessages.list({ threadId, signal: controller.signal });
            if (controller.signal.aborted || currentRead !== read) return;
            if (queue.some((entry) => entry.id === retryDelivery.queuedMessageId)) return;
            const latestThread = await sdk.threads.get({ threadId, signal: controller.signal });
            if (controller.signal.aborted || currentRead !== read || latestThread.status !== "error") return;
          }
          setPending(null);
          busy.current = false;
        }
        setConflict(writerConflict);
      } catch (inspectionError: unknown) {
        if (controller.signal.aborted || currentRead !== read) return;
        if (pending === "retry" && retryDelivery) {
          busy.current = false;
          setPending(null);
        }
        setError(errorMessage(inspectionError));
      }
    }
    const unsubscribe = sdk.subscribe({
      event: "thread:changed",
      threadId,
      callback: () => { void inspect(); },
    });
    void inspect();
    return () => {
      controller.abort();
      unsubscribe();
    };
  }, [sdk, threadId, continued, failed, thread?.status, thread?.updatedAt, pending, retryDelivery]);

  const blocked = continued && ((failed && conflict) || pending !== null);
  useLayoutEffect(() => {
    if (!blocked) return;
    composer.setInputLock(true);
    const anchor = banner.current?.closest("[data-app-composer]")
      ?.querySelector(":scope > [data-follow-up-composer-anchor]");
    const controls = anchor instanceof HTMLElement ? anchor : null;
    const wasInert = controls?.inert ?? false;
    if (controls) controls.inert = true;
    return () => {
      composer.setInputLock(false);
      if (controls) controls.inert = wasInert;
    };
  }, [composer, blocked]);

  async function retry() {
    if (busy.current) return;
    busy.current = true;
    retryBoundary.current = latestSeq.current;
    setRetryDelivery(null);
    setPending("retry");
    setError(null);
    try {
      const delivery = await sdk.threads.retry({ threadId });
      if (mounted.current) setRetryDelivery({
        queuedMessageId: delivery.delivery === "queued" ? delivery.queuedMessageId : null,
      });
    } catch (retryError: unknown) {
      if (!mounted.current) return;
      setError(errorMessage(retryError));
      setPending(null);
      busy.current = false;
    }
  }

  async function fork() {
    if (busy.current) return;
    busy.current = true;
    setPending("fork");
    setError(null);
    try {
      const source = binding.safeParse(await sdk.threads.getPluginMetadata({ threadId }));
      if (!source.success) throw new Error("This thread has no saved Codex session to fork.");
      if (!mounted.current) return;
      const result = await client.call("connect", { projectId, sessionId: source.data.sessionId, mode: "fork" });
      if (mounted.current) navigate.toThread(result.threadId);
    } catch (forkError: unknown) {
      if (mounted.current) setError(errorMessage(forkError));
    } finally {
      busy.current = false;
      if (mounted.current) setPending(null);
    }
  }

  if (!blocked) return null;
  return (
    <div ref={banner} className="cc-recovery" role="status" aria-busy={pending !== null}>
      <p>
        Codex is using this session. Close the other connection and retry, or fork the session to continue in BB.
      </p>
      <div className="cc-session-actions">
        <button type="button" className="cc-button cc-primary" disabled={pending !== null} onClick={() => { void retry(); }}>
          <Icon name="RefreshCw" className="cc-icon" />
          {pending === "retry" ? "Retrying connection…" : "Retry connection"}
        </button>
        <button type="button" className="cc-button" disabled={pending !== null} onClick={() => { void fork(); }}>
          <Icon name="GitFork" className="cc-icon" />
          {pending === "fork" ? "Forking session…" : "Fork session"}
        </button>
      </div>
      <p className="cc-note">Fork shares the working folder. Your draft stays in this thread.</p>
      {error ? <p className="cc-error" role="alert">{error}</p> : null}
    </div>
  );
}
