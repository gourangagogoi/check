import { useEffect, useMemo, useRef, useState } from "react";
import { io, type Socket } from "socket.io-client";
import {
  Activity, ArrowUpRight, Check, Copy, Globe2, Layers3, ListFilter,
  Search, X,
} from "lucide-react";

type Page = "home" | "requests" | "jobs";
type ConnectionState = "idle" | "connecting" | "connected" | "error";
type HeaderMap = Record<string, string | string[] | undefined>;
type RequestRow = {
  id: string;
  token: string;
  method: string;
  path: string;
  query: Record<string, string | string[] | undefined> | null;
  headers: HeaderMap;
  body: string | null;
  contentType: string | null;
  capturedAt: string;
  sizeBytes: number | null;
};
type PersistedRequest = {
  id: string;
  token: string;
  method: string;
  headers: unknown;
  payload: unknown;
  createdAt: string;
};
type CapturedRequest = RequestRow;
type QueueStats = { waiting: number; active: number; completed: number; failed: number };
type JobRow = { id: string; name: string; status: string; attemptsMade: number; timestamp: number };
type JobEvent = { jobId: string; event: string; timestamp: number; data?: Record<string, unknown> };
type JobDetail = JobRow & {
  data?: unknown;
  state?: string;
  attemptsMade?: number;
  failedReason?: string | null;
  returnvalue?: unknown;
  processedOn?: number | null;
  finishedOn?: number | null;
  events?: JobEvent[];
};
type SessionMember = string;
type SessionState = {
  sessionId: string;
  userId: string;
  members: SessionMember[];
  version: number;
};
type VersionedSessionValue = { value: string; version: number; updatedAt: string; updatedBy: string };
type SessionDelta =
  | { type: "member_joined"; userId: string; members: SessionMember[] }
  | { type: "member_left"; userId: string; members: SessionMember[] }
  | { type: "job_status"; jobId: string; status: string; updatedAt: string }
  | { type: "state_updated"; key: string; current: VersionedSessionValue }
  | { type: "state_conflict"; key: string; current: VersionedSessionValue };

const API_BASE_URL = (import.meta.env.VITE_API_BASE_URL || "https://reqtrap-production.up.railway.app").replace(/\/$/, "");

function asHeaders(value: unknown): HeaderMap {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return value as HeaderMap;
}

function getHeader(headers: HeaderMap, name: string): string | null {
  const entry = Object.entries(headers).find(([key]) => key.toLowerCase() === name.toLowerCase());
  if (!entry || entry[1] === undefined) return null;
  return Array.isArray(entry[1]) ? entry[1].join(", ") : entry[1];
}

function normalizeHistory(row: PersistedRequest): RequestRow {
  const headers = asHeaders(row.headers);
  return {
    id: row.id,
    token: row.token,
    method: row.method,
    path: `/in/${encodeURIComponent(row.token)}`,
    query: null,
    headers,
    body: row.payload === undefined || row.payload === null ? null : typeof row.payload === "string" ? row.payload : JSON.stringify(row.payload, null, 2),
    contentType: getHeader(headers, "content-type"),
    capturedAt: row.createdAt,
    sizeBytes: null,
  };
}

function formatDate(value: string | number | null | undefined): string {
  if (value === null || value === undefined || value === "") return "—";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "—" : date.toLocaleString();
}

function formatTime(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "—" : date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

function formatBytes(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return "—";
  if (value < 1024) return `${value} B`;
  return `${(value / 1024).toFixed(1)} KB`;
}

function formatDuration(job: JobDetail): string {
  if (job.processedOn && job.finishedOn && job.finishedOn >= job.processedOn) {
    const ms = job.finishedOn - job.processedOn;
    return ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(2)} s`;
  }
  return "—";
}

function displayBody(body: string | null): string {
  if (!body) return "";
  try { return JSON.stringify(JSON.parse(body), null, 2); }
  catch { return body; }
}

function mergeRequests(current: RequestRow[], incoming: RequestRow[]): RequestRow[] {
  const rows = new Map(current.map((row) => [row.id, row]));
  incoming.forEach((row) => rows.set(row.id, row));
  return [...rows.values()].sort((a, b) => new Date(b.capturedAt).getTime() - new Date(a.capturedAt).getTime());
}

function statusLabel(status: string): string {
  return status ? status[0].toUpperCase() + status.slice(1) : "Unknown";
}

function App() {
  const [page, setPage] = useState<Page>("home");
  const [tokenInput, setTokenInput] = useState("");
  const [activeToken, setActiveToken] = useState("");
  const [connection, setConnection] = useState<ConnectionState>("idle");
  const [requestError, setRequestError] = useState("");
  const [requests, setRequests] = useState<RequestRow[]>([]);
  const [selectedRequestId, setSelectedRequestId] = useState<string | null>(null);
  const [requestTab, setRequestTab] = useState<"Overview" | "Headers" | "Body">("Overview");
  const [requestSearch, setRequestSearch] = useState("");
  const [copied, setCopied] = useState(false);
  const [sessionId, setSessionId] = useState("");
  const [userId, setUserId] = useState(() => `member-${Math.random().toString(36).slice(2, 7)}`);
  const [session, setSession] = useState<SessionState | null>(null);
  const [sessionError, setSessionError] = useState("");
  const [membersViewingRequest, setMembersViewingRequest] = useState<Record<string, string>>({});
  const socketRef = useRef<Socket | null>(null);
  const sessionVersion = useRef<number>(0);
  const sessionRef = useRef<SessionState | null>(null);
  const activeTokenRef = useRef("");
  const [queueStats, setQueueStats] = useState<QueueStats | null>(null);
  const [jobs, setJobs] = useState<JobRow[]>([]);
  const [jobsLoading, setJobsLoading] = useState(false);
  const [jobsError, setJobsError] = useState("");
  const [selectedJob, setSelectedJob] = useState<JobDetail | null>(null);
  const [jobDetailLoading, setJobDetailLoading] = useState(false);
  const [jobDetailError, setJobDetailError] = useState("");

  const selectedRequest = requests.find((request) => request.id === selectedRequestId) ?? null;
  const visibleRequests = useMemo(() => requests.filter((request) => `${request.method} ${request.path} ${request.token}`.toLowerCase().includes(requestSearch.toLowerCase())), [requests, requestSearch]);
  const captureUrl = activeToken ? `${API_BASE_URL}/in/${encodeURIComponent(activeToken)}` : "";
  const requestHeaders = selectedRequest ? Object.entries(selectedRequest.headers).filter(([, value]) => value !== undefined) : [];
  const formattedBody = displayBody(selectedRequest?.body ?? null);

  useEffect(() => () => { socketRef.current?.disconnect(); }, []);

  const ensureSocket = () => {
    if (socketRef.current) return socketRef.current;
    const socket = io(API_BASE_URL);
    socketRef.current = socket;
    socket.on("connect", () => {
      setConnection(activeTokenRef.current ? "connected" : "idle");
      if (activeTokenRef.current) socket.emit("watch:token", activeTokenRef.current);
      const joined = sessionRef.current;
      if (joined) socket.emit("session:join", { sessionId: joined.sessionId, userId: joined.userId });
    });
    socket.on("connect_error", (error: Error) => {
      if (activeTokenRef.current) {
        setConnection("error");
        setRequestError(error.message || "Could not connect to the request service.");
      }
      setSessionError(error.message || "Could not connect to the session service.");
    });
    socket.on("disconnect", () => setConnection("idle"));
    socket.on("request:history", (history: PersistedRequest[]) => {
      setRequests((current) => mergeRequests(current, history.map(normalizeHistory)));
    });
    socket.on("request:captured", (request: CapturedRequest) => {
      if (request.token !== activeTokenRef.current) return;
      setRequests((current) => mergeRequests(current, [request]));
    });
    socket.on("session:members", (payload: { members: SessionMember[] }) => {
      setSession((current) => current ? { ...current, members: payload.members } : current);
    });
    socket.on("session:delta", (delta: SessionDelta) => {
      if (delta.type === "member_joined" || delta.type === "member_left") {
        setSession((current) => current ? { ...current, members: delta.members } : current);
        if (delta.type === "member_left") setMembersViewingRequest((current) => {
          const next = { ...current };
          delete next[delta.userId];
          return next;
        });
        return;
      }
      if (delta.type === "state_updated" && delta.key === "selectedRequestId") {
        sessionVersion.current = delta.current.version;
        setSession((current) => current ? { ...current, version: delta.current.version } : current);
        setSelectedRequestId(delta.current.value || null);
        setMembersViewingRequest((current) => {
          const next = { ...current };
          if (delta.current.updatedBy && delta.current.value) next[delta.current.updatedBy] = delta.current.value;
          else delete next[delta.current.updatedBy];
          return next;
        });
      } else if (delta.type === "state_conflict" && delta.key === "selectedRequestId") {
        sessionVersion.current = delta.current.version;
        setSession((current) => current ? { ...current, version: delta.current.version } : current);
      }
    });
    return socket;
  };

  const watchToken = () => {
    const token = tokenInput.trim();
    if (!token) return;
    setRequests([]);
    setSelectedRequestId(null);
    activeTokenRef.current = token;
    setActiveToken(token);
    setRequestError("");
    setConnection("connecting");

    const socket = ensureSocket();
    if (socket.connected) socket.emit("watch:token", token);
  };

  const joinSession = async () => {
    const nextSessionId = sessionId.trim();
    const nextUserId = userId.trim();
    if (!nextSessionId || !nextUserId) return;
    const socket = ensureSocket();
    if (sessionRef.current) socket.emit("session:leave", { sessionId: sessionRef.current.sessionId, userId: sessionRef.current.userId });
    const next: SessionState = { sessionId: nextSessionId, userId: nextUserId, members: [], version: 0 };
    sessionRef.current = next;
    sessionVersion.current = 0;
    setSession(next);
    setSessionError("");
    setMembersViewingRequest({});
    socket.emit("session:join", { sessionId: nextSessionId, userId: nextUserId });
    try {
      const response = await fetch(`${API_BASE_URL}/s/sessions/${encodeURIComponent(nextSessionId)}/state`);
      if (!response.ok) throw new Error(`Backend returned ${response.status}`);
      const payload = await response.json() as { state?: Record<string, VersionedSessionValue> };
      if (sessionRef.current?.sessionId !== nextSessionId) return;
      const saved = payload.state?.selectedRequestId;
      if (saved) {
        sessionVersion.current = saved.version;
        setSession((current) => current?.sessionId === nextSessionId ? { ...current, version: saved.version } : current);
        setSelectedRequestId(saved.value || null);
        if (saved.updatedBy && saved.value) setMembersViewingRequest({ [saved.updatedBy]: saved.value });
      }
    } catch (error) {
      setSessionError(error instanceof Error ? error.message : "Could not load shared session state.");
    }
  };

  const leaveSession = () => {
    const current = sessionRef.current;
    if (current) socketRef.current?.emit("session:leave", { sessionId: current.sessionId, userId: current.userId });
    sessionRef.current = null;
    setSession(null);
    setMembersViewingRequest({});
    sessionVersion.current = 0;
  };

  const selectRequest = (requestId: string) => {
    setSelectedRequestId(requestId);
    setRequestTab("Overview");
    const current = sessionRef.current;
    if (current && socketRef.current?.connected) socketRef.current.emit("session:state:set", {
      sessionId: current.sessionId,
      key: "selectedRequestId",
      value: requestId,
      expectedVersion: sessionVersion.current,
    });
  };

  const clearRequests = () => {
    setRequests([]);
    setSelectedRequestId(null);
    setRequestSearch("");
  };

  const copyCaptureUrl = async () => {
    if (!captureUrl) return;
    try {
      await navigator.clipboard.writeText(captureUrl);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      setRequestError("Clipboard access is unavailable in this browser.");
    }
  };

  useEffect(() => {
    if (page !== "jobs") return;
    let active = true;
    setJobsLoading(true);
    const loadJobs = async () => {
      try {
        const [statsResponse, jobsResponse] = await Promise.all([
          fetch(`${API_BASE_URL}/dashboard`),
          fetch(`${API_BASE_URL}/jobs`),
        ]);
        if (!statsResponse.ok || !jobsResponse.ok) throw new Error(`Backend returned ${statsResponse.status}/${jobsResponse.status}`);
        const [stats, rows] = await Promise.all([statsResponse.json(), jobsResponse.json()]) as [QueueStats, JobRow[]];
        if (!active) return;
        setQueueStats(stats);
        setJobs(rows);
        setJobsError("");
        setJobsLoading(false);
      } catch (error) {
        if (!active) return;
        setJobsError(error instanceof Error ? error.message : "Could not load queue data.");
        setJobsLoading(false);
      }
    };
    void loadJobs();
    const timer = window.setInterval(() => void loadJobs(), 10000);
    return () => { active = false; window.clearInterval(timer); };
  }, [page]);

  const openJob = async (job: JobRow) => {
    setSelectedJob(job);
    setJobDetailLoading(true);
    setJobDetailError("");
    try {
      const response = await fetch(`${API_BASE_URL}/jobs/${encodeURIComponent(job.id)}`);
      if (!response.ok) throw new Error(response.status === 404 ? "This job is no longer available." : `Backend returned ${response.status}`);
      const detail = await response.json() as JobDetail;
      setSelectedJob({ ...job, ...detail });
    } catch (error) {
      setJobDetailError(error instanceof Error ? error.message : "Could not load job details.");
    } finally {
      setJobDetailLoading(false);
    }
  };

  return <div className="app-shell">
    <header className="topbar">
      <button className="brand" onClick={() => setPage("home")} aria-label="ReqTrap home">ReqTrap</button>
      <nav className="main-nav" aria-label="Main navigation">
        <button className={page === "home" ? "active" : ""} onClick={() => setPage("home")}>Product</button>
        <button className={page === "requests" ? "active" : ""} onClick={() => setPage("requests")}>Request inspector</button>
        <button className={page === "jobs" ? "active" : ""} onClick={() => setPage("jobs")}>BullMQ monitor</button>
      </nav>
      <button className="button button-dark nav-cta" onClick={() => setPage("requests")}>Get started <ArrowUpRight size={14} /></button>
      <button className="mobile-menu" aria-label="Open navigation" onClick={() => setPage(page === "home" ? "requests" : page === "requests" ? "jobs" : "home")}><ListFilter size={18} /></button>
    </header>

    {page === "home" && <main className="landing page-wrap">
      <section className="hero">
        <div className="hero-copy">
          <div className="eyebrow"><span className="eyebrow-line" />OBSERVE THE WORK</div>
          <h1>Every request.<br />Every job. In view.</h1>
          <p className="hero-text">ReqTrap gives your team a clear window into HTTP traffic and BullMQ workers — locally, securely, and in real time.</p>
          <button className="button button-dark hero-cta" onClick={() => setPage("requests")}>Start monitoring <ArrowUpRight size={15} /></button>
        </div>
        <div className="workspace-preview">
          <div className="preview-top"><span>Workspace</span><span className="preview-mode-label">{connection === "connected" ? "CONNECTED" : "PREVIEW"}</span></div>
          <div className="preview-content">
            <div className="preview-caption"><span>CAPTURED REQUESTS</span><span>{requests.length}</span></div>
            {requests.length ? requests.slice(0, 3).map((request) => <div className="preview-request" key={request.id}><span className={`method ${request.method === "POST" ? "method-post" : "method-get"}`}>{request.method}</span><code>{request.path}</code><span className="preview-result">{formatTime(request.capturedAt)}</span></div>) : <div className="preview-empty-state"><Activity size={18} /><strong>No requests captured yet</strong><span>Connect a token in Request inspector to see its traffic.</span></div>}
          </div>
        </div>
      </section>
      <section className="feature-grid">
        <article className="feature-card"><div className="feature-icon"><Globe2 size={17} /></div><span className="feature-number">01 / CAPTURE</span><h2>Catch every request</h2><p>Inspect payloads, timing, and headers without leaving your workflow.</p><div className="feature-link" onClick={() => setPage("requests")}>Explore inspector <ArrowUpRight size={14} /></div></article>
        <article className="feature-card"><div className="feature-icon feature-icon-blue"><Layers3 size={17} /></div><span className="feature-number">02 / OBSERVE</span><h2>See work in motion</h2><p>Know what’s waiting, active, delayed, and failed across your queues.</p><div className="feature-link" onClick={() => setPage("jobs")}>Explore BullMQ <ArrowUpRight size={14} /></div></article>
        <article className="feature-card"><div className="feature-icon feature-icon-amber"><Activity size={17} /></div><span className="feature-number">03 / ITERATE</span><h2>Move with clarity</h2><p>Turn runtime signals into fixes your team can ship with confidence.</p><div className="feature-link" onClick={() => setPage("requests")}>Open workspace <ArrowUpRight size={14} /></div></article>
      </section>
    </main>}

    {page === "requests" && <main className="page-wrap product-page">
      <div className="page-heading"><div><div className="eyebrow"><span className="eyebrow-line" />REQUEST INSPECTOR</div><h1>Request inspector</h1><p>Watch a token to inspect its captured traffic.</p></div><div className={`connection-status request-connection connection-${connection}`}><span className="status-dot" />{connection === "connected" ? "Connected" : connection === "connecting" ? "Connecting" : connection === "error" ? "Connection error" : "Not connected"}</div></div>
      <div className="session-bar"><div className="session-label"><span className="session-icon"><Globe2 size={15} /></span><span><small>CAPTURE URL</small><code>{captureUrl || "Enter a token to create its capture URL"}</code></span></div><form className="watch-token-form" onSubmit={(event) => { event.preventDefault(); watchToken(); }}><input aria-label="Request token" value={tokenInput} onChange={(event) => setTokenInput(event.target.value)} placeholder="Request token" /><button className="button button-dark" type="submit" disabled={!tokenInput.trim()}>Watch token</button><button className="button button-light copy-button" type="button" onClick={() => void copyCaptureUrl()} disabled={!captureUrl}>{copied ? <Check size={13} /> : <Copy size={13} />}{copied ? "Copied" : "Copy URL"}</button></form></div>
      <section className="session-panel panel" aria-label="Shared session"><div className="session-panel-copy"><strong>Shared session</strong><span>Join the same session from another tab to share presence and request selection.</span></div>{session ? <><div className="session-members"><span>{session.members.length} {session.members.length === 1 ? "member" : "members"}</span>{session.members.map((member) => <span className="session-member" key={member}>{member}{member === session.userId ? " (you)" : ""}</span>)}</div><button className="button button-light" onClick={leaveSession}>Leave session</button></> : <form className="session-join-form" onSubmit={(event) => { event.preventDefault(); void joinSession(); }}><input aria-label="Session ID" value={sessionId} onChange={(event) => setSessionId(event.target.value)} placeholder="Session ID" /><input aria-label="Your member ID" value={userId} onChange={(event) => setUserId(event.target.value)} placeholder="Your member ID (unique per tab)" /><button className="button button-dark" type="submit" disabled={!sessionId.trim() || !userId.trim()}>Join session</button></form>}{sessionError && <span className="session-error" role="alert">{sessionError}</span>}</section>
      {requestError && <div className="api-error" role="alert">{requestError}</div>}
      <div className="request-layout panel">
        <section className="request-list">
          <div className="list-toolbar"><div className="search-box"><Search size={15} /><input value={requestSearch} onChange={(event) => setRequestSearch(event.target.value)} placeholder="Search this token's requests" /></div>{requests.length > 0 && <button className="button button-light clear-requests" onClick={clearRequests}>Clear</button>}</div>
          <div className="list-meta"><span><b>{requests.length} captured</b><span className="muted"> · This token</span></span></div>
          <div className="table-head request-row"><span>METHOD</span><span>PATH</span><span>RECEIVED</span><span>SIZE</span></div>
          <div className="request-rows">{visibleRequests.length ? visibleRequests.map((request) => <button key={request.id} className={`request-row request-item ${selectedRequestId === request.id ? "selected" : ""}`} onClick={() => selectRequest(request.id)}><span><span className={`method ${request.method.toUpperCase() === "POST" ? "method-post" : "method-get"}`}>{request.method}</span></span><span className="request-path-cell"><code className="request-path">{request.path}</code>{Object.entries(membersViewingRequest).some(([member, id]) => member !== session?.userId && member !== socketRef.current?.id && id === request.id) && <i className="viewing-dot" title="A session member is viewing this request" />}</span><span className="request-time">{formatTime(request.capturedAt)}</span><span className="request-size">{formatBytes(request.sizeBytes)}</span></button>) : <div className="request-empty-row">{connection === "connected" ? "No captured requests for this token" : "Connect a token to load captured requests"}</div>}</div>
        </section>
        <section className={`request-detail ${selectedRequest ? "" : "empty-request-detail"}`}>
          {selectedRequest ? <>
            <div className="detail-title"><div><div className="detail-route"><span className={`method ${selectedRequest.method.toUpperCase() === "POST" ? "method-post" : "method-get"}`}>{selectedRequest.method}</span><code>{selectedRequest.path}</code></div><span className="detail-date">{formatDate(selectedRequest.capturedAt)}</span></div></div>
            <div className="tabs" role="tablist">{(["Overview", "Headers", "Body"] as const).map((name) => <button key={name} role="tab" aria-selected={requestTab === name} className={requestTab === name ? "tab-active" : ""} onClick={() => setRequestTab(name)}>{name}{name === "Headers" && <span className="tab-count">{requestHeaders.length}</span>}</button>)}</div>
            {requestTab === "Overview" && <>
              <div className="detail-section"><div className="section-label"><span>Captured request</span></div><dl className="detail-fields"><div><dt>Method</dt><dd>{selectedRequest.method}</dd></div><div><dt>Capture path</dt><dd className="mono">{selectedRequest.path}</dd></div>{selectedRequest.query && Object.keys(selectedRequest.query).length > 0 && <div><dt>Query params</dt><dd className="mono query-value">{Object.entries(selectedRequest.query).filter(([, value]) => value !== undefined).map(([key, value]) => `${key}=${Array.isArray(value) ? value.join(", ") : value}`).join(" · ")}</dd></div>}<div><dt>Token</dt><dd className="mono">{selectedRequest.token}</dd></div><div><dt>Received</dt><dd>{formatDate(selectedRequest.capturedAt)}</dd></div><div><dt>Content type</dt><dd>{selectedRequest.contentType || "Not provided"}</dd></div><div><dt>Body size</dt><dd>{formatBytes(selectedRequest.sizeBytes)}</dd></div></dl></div>
            </>}
            {requestTab === "Headers" && <div className="alternate-tab"><div className="section-label"><span>Request headers</span><span className="headers-count">{requestHeaders.length} fields</span></div>{requestHeaders.length ? <div className="header-list">{requestHeaders.map(([name, value]) => <div className="header-row" key={name}><code>{name}</code><span>{Array.isArray(value) ? value.join(", ") : value}</span></div>)}</div> : <div className="body-empty"><span>No headers available</span></div>}</div>}
            {requestTab === "Body" && <div className="alternate-tab"><div className="section-label"><span>Request body</span></div>{formattedBody ? <div className="body-viewer"><div className="body-meta"><span><i />Payload</span><span>{formattedBody.split("\n").length} lines</span></div><pre className="code-block code-block-large">{formattedBody}</pre></div> : <div className="body-empty"><span>No request body</span><small>This request did not include a payload.</small></div>}</div>}
          </> : <div className="request-empty-detail"><span className="request-empty-icon"><Globe2 size={19} /></span><strong>Select a captured request</strong><p>Its available details, headers, and payload will appear here.</p></div>}
        </section>
      </div>
    </main>}

    {page === "jobs" && <main className="page-wrap product-page jobs-page">
      <div className="page-heading"><div><div className="eyebrow"><span className="eyebrow-line" />QUEUES / OVERVIEW</div><h1>BullMQ monitor</h1><p>Queue counts and jobs from the deployed worker.</p></div><div className={`connection-status request-connection ${jobsError ? "connection-error" : jobsLoading && !queueStats ? "connection-connecting" : "connection-connected"}`}><span className="status-dot" />{jobsError ? "Unavailable" : jobsLoading && !queueStats ? "Loading" : "Live (10s poll)"}</div></div>
      <div className="stat-grid">{([["Active jobs", "active"], ["Waiting", "waiting"], ["Completed", "completed"], ["Failed", "failed"]] as const).map(([label, key]) => <article className="stat-card" key={key}><div className="stat-top"><span>{label}</span></div><strong className={key === "failed" && queueStats?.failed ? "stat-failed" : ""}>{queueStats ? queueStats[key] : "—"}</strong><div className="stat-foot">incoming-requests queue</div></article>)}</div>
      <section className="jobs-panel panel">
        <div className="jobs-toolbar"><div><div className="jobs-title">Jobs</div><p>{jobs.length} jobs returned by the backend · refreshes every 10 seconds</p></div></div>
        <div className="jobs-table-head"><span>JOB NAME</span><span>STATUS</span><span>ATTEMPTS</span><span>CREATED</span></div>
        {jobsError ? <div className="jobs-empty-state"><strong>Could not load jobs</strong><span>{jobsError}</span></div> : jobs.length ? jobs.map((job, index) => <button key={`${job.id}-${index}`} className="job-row" onClick={() => void openJob(job)}><span className="job-name-cell"><span className={`job-dot job-dot-${job.status}`} /><code>{job.name}</code></span><span><span className={`badge badge-${job.status}`}><span />{statusLabel(job.status)}</span></span><span className="job-attempts">{job.attemptsMade}</span><span className="job-created">{formatDate(job.timestamp)}</span></button>) : <div className="jobs-empty-state"><Layers3 size={19} /><strong>{jobsLoading ? "Loading jobs" : "No jobs in the queue"}</strong><span>{jobsLoading ? "Fetching the current BullMQ queue state." : "BullMQ returned no jobs for the current queue."}</span></div>}
      </section>
    </main>}

    {selectedJob && <><button className="drawer-backdrop" aria-label="Close job details" onClick={() => setSelectedJob(null)} /><aside className="job-drawer" aria-label="Job details"><div className="drawer-head"><div><div className="drawer-eyebrow">JOB DETAILS <span className={`badge badge-${selectedJob.status}`}><span />{statusLabel(selectedJob.status)}</span></div><h2>{selectedJob.name}</h2></div><button className="icon-button" aria-label="Close" onClick={() => setSelectedJob(null)}><X size={18} /></button></div><div className="drawer-body">{jobDetailLoading ? <div className="drawer-empty">Loading job details…</div> : jobDetailError ? <div className="drawer-empty" role="alert">{jobDetailError}</div> : <><div className="drawer-summary"><div><span>QUEUE</span><b>incoming-requests</b></div><div><span>DURATION</span><b>{formatDuration(selectedJob)}</b></div><div><span>CREATED</span><b>{formatDate(selectedJob.timestamp)}</b></div><div><span>ATTEMPTS MADE</span><b>{selectedJob.attemptsMade ?? 0}</b></div></div>{selectedJob.failedReason && <div className="job-failure-reason">{selectedJob.failedReason}</div>}<div className="drawer-section"><div className="section-label"><span>Job data</span></div><pre className="code-block drawer-code">{JSON.stringify(selectedJob.data ?? null, null, 2)}</pre></div><div className="drawer-section"><div className="section-label"><span>Processing events</span></div>{selectedJob.events?.length ? <div className="drawer-timeline">{selectedJob.events.map((event, index) => <div key={`${event.event}-${event.timestamp}-${index}`}><span className="timeline-marker"><Check size={10} /></span><span>{statusLabel(event.event)}</span><time>{formatDate(event.timestamp)}</time></div>)}</div> : <div className="drawer-empty">No processing events are available.</div>}</div></>}</div></aside></>}
  </div>;
}

export default App;
