import { useEffect, useId, useRef, useState } from "react";
import {
  definePluginApp,
  experimental_Icon as Icon,
  experimental_useAppPanel,
  experimental_useRpcQuery,
  experimental_useTabVisible,
  experimental_useThread,
  useBbNavigate,
  useRpc,
  type ExperimentalThreadRowMetadataProps,
  type PluginRpcResult,
} from "@get-bb/plugin-sdk/app";
import { providerId, rpc } from "./contract.js";
import { actionKey as storedActionKey, draftKey, hasPendingDraft, pendingAction, sessionEntry } from "./drafts.js";
import { WriterRecoveryBanner } from "./writer-recovery.js";
import "./app.css";

const chooserId = "continue-codex-session";
type Session = PluginRpcResult<typeof rpc.list>["sessions"][number];
type HistoryPage = PluginRpcResult<typeof rpc.history>;
type ConnectMode = "resume" | "fork";
type PreviewSelection = { sessionId: string; threadId: string | null; projectId: string | null; forkNotice?: string };
type PendingConnection = { sessionId: string; mode: ConnectMode } | null;

function uniqueHistoryMessages(messages: HistoryPage["messages"]): HistoryPage["messages"] {
  const ids = new Set<string>();
  return messages.filter((message) => {
    if (ids.has(message.id)) return false;
    ids.add(message.id);
    return true;
  });
}

function ConversationMessages({ messages }: { messages: HistoryPage["messages"] }) {
  return <ol className="cc-messages">{messages.map((message) => (
    <li className="cc-message" key={message.id}>
      <h3>{message.role === "user" ? "You" : "Codex"}</h3>
      <div className="cc-message-text">{message.text}</div>
    </li>
  ))}</ol>;
}

function sessionHasDraft(sessionId: string) {
  try { return hasPendingDraft(sessionStorage, sessionId); } catch { return false; }
}

function errorMessage(error: unknown): string {
  return error instanceof Error
    ? error.message
    : "Could not connect to Codex. Try again.";
}

function sessionTitle(session: Pick<Session, "title">): string {
  return session.title.trim() || "Untitled Codex session";
}

function dateLabel(timestamp: number): string {
  const date = new Date(timestamp);
  return Number.isNaN(date.getTime())
    ? "Unknown date"
    : date.toLocaleString(undefined, {
        dateStyle: "medium",
        timeStyle: "short",
      });
}

function useSessionConnection() {
  const navigate = useBbNavigate();
  const [pending, setPending] = useState<PendingConnection>(null);
  const [error, setError] = useState<{ sessionId: string; message: string } | null>(null);
  const connecting = useRef(false);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  async function connect(
    sessionId: string,
    mode: ConnectMode,
    request: () => Promise<{ threadId: string }>,
  ) {
    if (connecting.current) return;
    connecting.current = true;
    setPending({ sessionId, mode });
    setError(null);
    try {
      const { threadId } = await request();
      if (mounted.current) navigate.toThread(threadId);
    } catch (connectionError: unknown) {
      if (mounted.current) setError({ sessionId, message: errorMessage(connectionError) });
    } finally {
      connecting.current = false;
      if (mounted.current) setPending(null);
    }
  }

  return { connect, error, pending };
}

function ContinueEntry({ projectId }: { projectId: string | null }) {
  const panel = experimental_useAppPanel();
  return (
    <div className="cc-entry">
      <div className="cc-entry-intro">
        <p className="cc-muted">
          {projectId
            ? "Pick up a Codex conversation from this project."
            : "Browse local Codex conversations."}
        </p>
        <button
          type="button"
          className="cc-button"
          onClick={() => {
            panel.openTab({
              tab: {
                id: chooserId,
                context: { kind: "thread" },
                availability: "action",
              },
            });
          }}
        >
          <Icon name="ListView" className="cc-icon" />
          Choose session
        </button>
      </div>
      <RecentSessions />
    </div>
  );
}

function RecentSessions() {
  const client = useRpc<typeof rpc>();
  const { connect, error, pending } = useSessionConnection();
  const navigate = useBbNavigate();
  const [selected, setSelected] = useState<PreviewSelection | null>(null);
  const query = experimental_useRpcQuery({
    contract: rpc,
    method: "recent",
    input: null,
  });
  const sessions = query.data?.sessions ?? [];
  const reasonPrefix = useId();

  if (selected) return <SessionPreview key={selected.sessionId} {...selected} back={() => setSelected(null)} />;
  return (
    <section className="cc-recent" aria-label="Recent Codex sessions">
      <h3 className="cc-recent-heading">Recent sessions</h3>
      {query.error ? (
        <p className="cc-error" role="alert">
          {query.error.message}
        </p>
      ) : null}
      {!query.data && query.isLoading ? (
        <p className="cc-muted" role="status">
          Loading recent sessions…
        </p>
      ) : null}
      {!query.data && query.error ? (
        <button
          type="button"
          className="cc-button"
          disabled={query.isFetching}
          onClick={() => {
            void query.refetch();
          }}
        >
          <Icon name="RotateCcw" className="cc-icon" />
          {query.isFetching ? "Retrying…" : "Retry"}
        </button>
      ) : null}
      {query.data && sessions.length === 0 ? (
        <p className="cc-muted" role="status">
          No recent Codex sessions found.
        </p>
      ) : null}
      <ul
        className="cc-recent-list"
        aria-label="Recent sessions"
        aria-busy={query.isFetching || pending !== null}
      >
        {sessions.map((session) => {
          const failure = error?.sessionId === session.id ? error.message : null;
          const reason = failure ?? session.reason;
          const isPending = pending?.sessionId === session.id;
          const reasonId = `${reasonPrefix}-${session.id}`;
          const entry = sessionEntry({ ...session, hasDraft: sessionHasDraft(session.id) });
          return (
            <li key={session.id}>
              <button
                type="button"
                className="cc-recent-row"
                disabled={pending !== null || entry === "disabled"}
                onClick={() => {
                  if (entry === "preview") setSelected({ sessionId: session.id, threadId: session.threadId, projectId: session.projectId });
                  else if (entry === "thread" && session.threadId) navigate.toThread(session.threadId);
                  else if (entry === "continue") void connect(session.id, "resume", () => client.call("resumeRecent", { sessionId: session.id }));
                }}
                aria-describedby={reason ? reasonId : undefined}
              >
                <span className="cc-sr-only">Open in BB: </span>
                <span className="cc-recent-title" title={sessionTitle(session)}>
                  {sessionTitle(session)}
                </span>
                {isPending || session.status !== "idle" ? (
                  <span className="cc-badge">
                    {isPending ? "Connecting…" : session.status === "busy" ? "Busy" : "Unavailable"}
                  </span>
                ) : null}
                <span className="cc-recent-project">{session.projectName}</span>
                <span className="cc-recent-date">
                  Updated {dateLabel(session.updatedAt)}
                </span>
              </button>
              {reason ? (
                <p
                  className={failure ? "cc-recent-reason cc-error" : "cc-recent-reason"}
                  role={failure ? "alert" : undefined}
                  id={reasonId}
                >
                  {reason}
                </p>
              ) : null}
            </li>
          );
        })}
      </ul>
    </section>
  );
}

function SessionChooser({ projectId }: { projectId: string | null }) {
  return <ProjectSessions key={projectId ?? "all"} projectId={projectId} />;
}

function ProjectSessions({ projectId }: { projectId: string | null }) {
  const client = useRpc<typeof rpc>();
  const navigate = useBbNavigate();
  const visible = experimental_useTabVisible();
  const [all, setAll] = useState(projectId === null);
  const [selected, setSelected] = useState<PreviewSelection | null>(null);
  const [search, setSearch] = useState("");
  const [submittedSearch, setSubmittedSearch] = useState("");
  const forkActions = useRef(new Map<string, string>());
  useEffect(() => {
    const timer = setTimeout(() => setSubmittedSearch(search.trim()), 180);
    return () => clearTimeout(timer);
  }, [search]);
  const query = experimental_useRpcQuery({
    contract: rpc,
    method: "list",
    input: { projectId: all ? null : projectId, search: submittedSearch },
    enabled: visible,
  });
  const { connect, error, pending } = useSessionConnection();

  function openSession(session: Session, mode: ConnectMode) {
    if (session.status !== "idle" && (mode === "fork" || session.projectId !== null)) return;
    const linkedProjectId = !all && projectId ? projectId : session.projectId;
    if (mode === "resume" && linkedProjectId) void connect(session.id, mode, () => client.call("connect", { projectId: linkedProjectId, sessionId: session.id, mode }));
    else if (mode === "resume") setSelected({ sessionId: session.id, threadId: session.threadId, projectId: linkedProjectId });
    else {
      const key = storedActionKey(session.id, linkedProjectId ?? undefined);
      let saved: ReturnType<typeof pendingAction> = null;
      try { saved = pendingAction(sessionStorage, session.id, linkedProjectId ?? undefined); } catch { /* Keep in-memory retry identity. */ }
      const actionId = forkActions.current.get(key) ?? (saved?.key === key ? saved.action.id : undefined) ?? crypto.randomUUID();
      forkActions.current.set(key, actionId);
      try { sessionStorage.setItem(key, JSON.stringify({ id: actionId, mode, text: "", ...(linkedProjectId ? { projectId: linkedProjectId } : {}) })); } catch { /* Keep in-memory retry identity. */ }
      void connect(session.id, mode, async () => {
        const result = await client.call("activate", { sessionId: session.id, mode, actionId,
          ...(linkedProjectId === null ? {} : { projectId: linkedProjectId }),
        });
        if (!result.threadId) {
          setSelected({ sessionId: session.id, threadId: null, projectId: linkedProjectId, forkNotice: result.notice ?? "BB could not confirm the fork." });
          throw new Error(result.notice ?? "BB could not confirm the fork. Resume the draft to recover it.");
        }
        forkActions.current.delete(key);
        try { sessionStorage.removeItem(key); } catch { /* Confirmed action remains safely deduplicated. */ }
        return { threadId: result.threadId };
      });
    }
  }

  const sessions = query.data?.sessions ?? [];

  if (selected) return <SessionPreview key={selected.sessionId} {...selected} back={() => setSelected(null)} />;
  return (
    <section className="cc-panel" aria-label="Codex sessions">
      <p className="cc-muted">
        {all ? "Local Codex sessions across folders, newest first." : "Sessions matching the selected BB project, newest first."}
      </p>
      {projectId ? <label className="cc-note"><input type="checkbox" checked={all} onChange={(event) => setAll(event.target.checked)} /> All folders</label> : null}
      <div className="cc-toolbar">
        <label className="cc-search">
          <span className="cc-sr-only">
            Search Codex sessions by title or folder
          </span>
          <Icon name="Search" className="cc-icon" />
          <input
            type="search"
            placeholder="Search title or folder…"
            maxLength={512}
            value={search}
            onChange={(event) => setSearch(event.target.value)}
          />
        </label>
        <button
          type="button"
          className="cc-button"
          disabled={query.isFetching || pending !== null}
          onClick={() => {
            void query.refetch();
          }}
        >
          <Icon name="RotateCcw" className="cc-icon" />
          {query.isFetching ? "Refreshing…" : "Refresh"}
        </button>
      </div>
      {error || query.error ? (
        <p className="cc-error" role="alert">
          {error?.message ?? query.error?.message}
        </p>
      ) : null}
      {!query.data && query.isLoading ? (
        <p className="cc-empty" role="status">
          Loading Codex sessions…
        </p>
      ) : null}
      {!query.data && query.error ? (
        <button
          type="button"
          className="cc-button"
          onClick={() => {
            void query.refetch();
          }}
        >
          Retry
        </button>
      ) : null}
      {query.data && sessions.length === 0 ? (
        <p className="cc-empty" role="status">
          {submittedSearch
            ? "No sessions match your search."
            : all ? "No local Codex sessions found." : "No Codex sessions found for this project."}
        </p>
      ) : null}
      <ul
        className="cc-sessions"
        aria-label="Available Codex sessions"
        aria-busy={pending !== null}
      >
        {sessions.map((session) => {
          const current = pending?.sessionId === session.id ? pending : null;
          const disabled = pending !== null || session.status !== "idle";
          return (
            <li className="cc-session" key={session.id}>
              <div className="cc-session-heading">
                <h3 title={sessionTitle(session)}>{sessionTitle(session)}</h3>
                {session.status !== "idle" ? (
                  <span className="cc-badge">
                    {session.status === "busy" ? "Busy" : "Unavailable"}
                  </span>
                ) : null}
                {session.archived ? (
                  <span className="cc-badge">Archived in BB</span>
                ) : null}
              </div>
              <p className="cc-folder" title={session.cwd}>
                {session.cwd}
              </p>
              <p className="cc-date">Updated {dateLabel(session.updatedAt)}</p>
              {session.reason ? (
                <p className="cc-note">{session.reason}</p>
              ) : null}
              <div className="cc-session-actions">
                {sessionHasDraft(session.id) ? <button type="button" className="cc-button" disabled={pending !== null}
                  onClick={() => setSelected({ sessionId: session.id, threadId: session.threadId, projectId: !all && projectId ? projectId : session.projectId })}>Resume draft</button> : null}
                {session.threadId ? (
                  <button
                    type="button"
                    className="cc-button cc-primary"
                    disabled={pending !== null}
                    onClick={() => {
                      if (session.threadId) navigate.toThread(session.threadId);
                    }}
                    aria-label={`Open ${sessionTitle(session)} in BB`}
                  >
                    Open in BB
                  </button>
                ) : (
                  <button
                    type="button"
                    className="cc-button cc-primary"
                    disabled={pending !== null || (session.projectId !== null && session.status !== "idle")}
                    onClick={() => {
                      openSession(session, "resume");
                    }}
                    aria-label={`${session.projectId ? "Continue" : "Preview"} ${sessionTitle(session)}`}
                  >
                    {current?.mode === "resume"
                      ? "Connecting…"
                      : session.projectId ? "Continue in BB" : "Preview conversation"}
                  </button>
                )}
                <button
                  type="button"
                  className="cc-button"
                  disabled={disabled}
                  onClick={() => {
                    openSession(session, "fork");
                  }}
                  aria-label={`Fork ${sessionTitle(session)} into a new Codex session`}
                  title="Create a new Codex session in the same folder. Files remain shared."
                >
                  <Icon name="Fork" className="cc-icon" />
                  {current?.mode === "fork" ? "Forking…" : "Fork"}
                </button>
              </div>
            </li>
          );
        })}
      </ul>
      <p className="cc-note">
        Send keeps the Codex session. Fork creates a new Codex session in
        the same folder; files are shared.
      </p>
    </section>
  );
}

function SessionPreview({ sessionId, threadId: existingThreadId, projectId, forkNotice, back }: PreviewSelection & { back: () => void }) {
  const client = useRpc<typeof rpc>();
  const navigate = useBbNavigate();
  const storageKey = draftKey(sessionId);
  const [draft, setDraft] = useState(() => {
    try { return sessionStorage.getItem(storageKey) ?? ""; } catch { return ""; }
  });
  const [initialAction] = useState(() => {
    try { return pendingAction(sessionStorage, sessionId, projectId ?? undefined); } catch { return null; }
  });
  const action = useRef(initialAction?.action ?? null);
  const savedActionKey = useRef(initialAction?.key ?? storedActionKey(sessionId));
  const sourceProjectId = initialAction?.action.projectId ?? projectId;
  const [page, setPage] = useState<PluginRpcResult<typeof rpc.preview> | null>(null);
  const [pending, setPending] = useState<"earlier" | ConnectMode | null>(null);
  const [error, setError] = useState<string | null>(forkNotice ?? null);
  const [uncertainThread, setUncertainThread] = useState<string | null>(null);
  const [uncertainFork, setUncertainFork] = useState(Boolean(forkNotice));
  const inFlight = useRef(false);
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  useEffect(() => { try { sessionStorage.setItem(storageKey, draft); } catch { /* Draft remains in the mounted composer. */ } }, [draft, storageKey]);
  const query = experimental_useRpcQuery({ contract: rpc, method: "preview", input: { sessionId, ...(sourceProjectId ? { projectId: sourceProjectId } : {}) }, enabled: page === null });
  const current = page ?? query.data;
  async function earlier(cursor: string) {
    if (inFlight.current) return;
    inFlight.current = true; setPending("earlier"); setError(null);
    try {
      const result = await client.call("preview", { sessionId, cursor, ...(sourceProjectId ? { projectId: sourceProjectId } : {}) });
      if (mounted.current) setPage({ ...result, threadId: current?.threadId ?? result.threadId, messages: uniqueHistoryMessages([...result.messages, ...(current?.messages ?? [])]) });
    } catch (error) { if (mounted.current) setError(errorMessage(error)); }
    finally { inFlight.current = false; if (mounted.current) setPending(null); }
  }
  async function activate(mode: ConnectMode) {
    if (inFlight.current || (mode === "resume" && !draft.trim())) return;
    inFlight.current = true; setPending(mode); setError(null);
    if (!action.current || (mode === "resume" && action.current.text !== draft) || action.current.mode !== mode) {
      action.current = { id: crypto.randomUUID(), text: draft, mode, ...(sourceProjectId ? { projectId: sourceProjectId } : {}) };
      savedActionKey.current = storedActionKey(sessionId);
    }
    const request = action.current;
    try {
      sessionStorage.setItem(savedActionKey.current, JSON.stringify(request));
    } catch { /* The in-memory action still guards repeated clicks. */ }
    try {
      const result = await client.call("activate", mode === "resume"
        ? { sessionId, mode, actionId: request.id, text: draft, ...(request.projectId ? { projectId: request.projectId } : {}) }
        : { sessionId, mode, actionId: request.id, ...(request.projectId ? { projectId: request.projectId } : {}) });
      if (!mounted.current) return;
      if (result.notice) { setUncertainThread(result.threadId); setUncertainFork(mode === "fork" && result.threadId === null); setError(result.notice); return; }
      if (!result.threadId) throw new Error("BB did not return a connected thread.");
      if (mode === "resume") setDraft("");
      try { sessionStorage.removeItem(savedActionKey.current); if (mode === "resume") sessionStorage.removeItem(storageKey); } catch { /* Already delivered. */ }
      navigate.toThread(result.threadId);
    } catch (error) { if (mounted.current) { setError(errorMessage(error)); void query.refetch(); } }
    finally { inFlight.current = false; if (mounted.current) setPending(null); }
  }
  const busy = pending !== null;
  const connectedThreadId = existingThreadId ?? current?.threadId;
  return <section className="cc-panel" aria-label="Codex conversation preview">
    <button className="cc-button" type="button" onClick={back} disabled={busy}>Back to sessions</button>
    {connectedThreadId ? <button className="cc-button" type="button" onClick={() => navigate.toThread(connectedThreadId)}>Open existing BB thread</button> : null}
    <h3>{current ? sessionTitle(current.selected) : "Codex conversation"}</h3>
    {current ? <p className="cc-folder">{current.selected.cwd}</p> : null}
    <p className="cc-note">Reading and drafting do not create a BB project or thread. Send or Fork connects this conversation in its working folder.</p>
    {error || query.error ? <p className="cc-error" role="alert">{error ?? query.error?.message}</p> : null}
    {uncertainThread ? <button className="cc-button" type="button" onClick={() => navigate.toThread(uncertainThread)}>Open BB thread to check</button> : null}
    {!current && query.isLoading ? <p role="status">Loading conversation…</p> : null}
    {!current && query.error ? <button className="cc-button" type="button" onClick={() => void query.refetch()}>Retry</button> : null}
    {current?.nextCursor ? <button className="cc-button" type="button" disabled={busy} onClick={() => { const cursor = current.nextCursor; if (cursor) void earlier(cursor); }}>{pending === "earlier" ? "Loading earlier messages…" : "Load earlier messages"}</button> : null}
    <ConversationMessages messages={current?.messages ?? []} />
    {current && current.messages.length === 0 && current.nextCursor === null ? <p className="cc-muted">No saved user or assistant messages yet.</p> : null}
    <form className="cc-preview-composer" onSubmit={(event) => { event.preventDefault(); void activate("resume"); }}>
      <label htmlFor={`draft-${sessionId}`}>Message Codex</label>
      <textarea id={`draft-${sessionId}`} rows={4} value={draft} disabled={busy} onChange={(event) => setDraft(event.target.value)} placeholder="Continue this conversation…" />
      {current?.selected.reason ? <p className="cc-note">{current.selected.reason}</p> : null}
      <div className="cc-session-actions">
        <button type="submit" className="cc-button cc-primary" disabled={busy || !current || current.selected.status !== "idle" || !draft.trim() || uncertainThread !== null || uncertainFork}>{pending === "resume" ? "Sending…" : "Send"}</button>
        <button type="button" className="cc-button" disabled={busy || !current || current.selected.status !== "idle" || uncertainThread !== null} onClick={() => { if (uncertainFork) {
          try { sessionStorage.removeItem(savedActionKey.current); } catch { /* Explicitly replaced action stays guarded on the server. */ }
          action.current = null;
        } void activate("fork"); }}>{pending === "fork" ? "Forking…" : uncertainFork ? "Create another fork" : "Fork"}</button>
      </div>
    </form>
  </section>;
}

function useCodexHistoryVisible({ threadId }: { threadId: string }): boolean {
  const { thread } = experimental_useThread(threadId);
  return thread?.providerId === providerId;
}

function CodexHistory({ threadId }: { threadId: string }) {
  const state = experimental_useThread(threadId);
  if (state.status === "loading") {
    return (
      <p className="cc-panel cc-muted" role="status">
        Loading thread…
      </p>
    );
  }
  if (state.thread?.providerId !== providerId) {
    return (
      <p className="cc-panel cc-muted">
        Codex History is available for continued Codex sessions.
      </p>
    );
  }
  return <HistoryMessages key={threadId} threadId={threadId} />;
}

function HistoryMessages({ threadId }: { threadId: string }) {
  const client = useRpc<typeof rpc>();
  const visible = experimental_useTabVisible();
  const [page, setPage] = useState<HistoryPage | null>(null);
  const [pending, setPending] = useState<"refresh" | "earlier" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const firstPage = experimental_useRpcQuery({
    contract: rpc, method: "history", input: { threadId },
    enabled: visible && page === null && pending === null,
  });
  const current = page ?? firstPage.data;
  const earlierCursor = current?.nextCursor ?? null;
  const failure = error ?? (page === null ? firstPage.error?.message : undefined);
  const busy = pending !== null || firstPage.isFetching;
  const inFlight = useRef(false);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  async function load(cursor?: string) {
    if (inFlight.current) return;
    inFlight.current = true;
    setPending(cursor === undefined ? "refresh" : "earlier");
    setError(null);
    try {
      const result = await client.call("history", { threadId, ...(cursor === undefined ? {} : { cursor }) });
      if (mounted.current) {
        setPage({
          messages: uniqueHistoryMessages([
            ...result.messages,
            ...(cursor === undefined ? [] : current?.messages ?? []),
          ]),
          nextCursor: result.nextCursor,
        });
      }
    } catch (historyError: unknown) {
      if (mounted.current) setError(errorMessage(historyError));
    } finally {
      inFlight.current = false;
      if (mounted.current) setPending(null);
    }
  }

  return (
    <section className="cc-panel" aria-label="Codex History">
      <div className="cc-history-heading">
        <p className="cc-muted">Saved Codex conversation · Read only</p>
        <button
          type="button"
          className="cc-button"
          disabled={busy}
          onClick={() => {
            if (page === null) { setError(null); void firstPage.refetch(); }
            else void load();
          }}
        >
          <Icon name="RotateCcw" className="cc-icon" />
          {pending === "refresh" || firstPage.isFetching ? "Refreshing…" : "Refresh"}
        </button>
      </div>
      {failure ? <p className="cc-error" role="alert">{failure}</p> : null}
      {!current && busy ? (
        <p className="cc-empty" role="status">Loading history…</p>
      ) : null}
      {earlierCursor !== null ? (
        <div className="cc-history-pagination">
          <button type="button" className="cc-button" disabled={busy} onClick={() => { void load(earlierCursor); }}>
            {pending === "earlier" ? "Loading earlier messages…" : "Load earlier messages"}
          </button>
        </div>
      ) : null}
      {current && current.messages.length === 0 && earlierCursor === null ? (
        <p className="cc-empty" role="status">No saved user or assistant messages yet.</p>
      ) : null}
      <ConversationMessages messages={current?.messages ?? []} />
    </section>
  );
}

function FromCodex({ thread }: ExperimentalThreadRowMetadataProps) {
  return thread.providerId === providerId ? (
    <span className="cc-origin" title="Continued from a Codex session">
      From Codex
    </span>
  ) : null;
}

export default definePluginApp((app) => {
  app.composer.customize({
    id: "writer-conflict",
    scopes: ["thread"],
    banners: [{ id: "recovery", component: WriterRecoveryBanner }],
  });
  app.slots.homepageSection({
    id: chooserId,
    title: "Continue Codex session",
    component: ContinueEntry,
  });
  app.slots.experimental_newThreadPanelAction({
    id: chooserId,
    title: "Continue Codex session",
    icon: "ListView",
    component: SessionChooser,
    layout: "flush",
  });
  app.slots.experimental_threadRowMetadata({
    id: "from-codex",
    component: FromCodex,
  });
  app.slots.experimental_tab({
    id: "codex-history",
    context: { kind: "thread" },
    availability: "fixed",
    title: "Codex History",
    icon: "Clock",
    layout: "flush",
    useVisible: useCodexHistoryVisible,
    component: CodexHistory,
  });
});
