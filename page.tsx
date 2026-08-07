"use client";

import {
  Activity,
  AlertCircle,
  Archive,
  ArrowDown,
  ArrowDownToLine,
  ArrowUp,
  BookOpen,
  Check,
  CheckCircle2,
  ChevronDown,
  CirclePause,
  CirclePlay,
  Cloud,
  Database,
  Download,
  ExternalLink,
  FileAudio,
  Filter,
  Gauge,
  GripVertical,
  HardDrive,
  Info,
  Library,
  ListMusic,
  LoaderCircle,
  Menu,
  MessageCircle,
  Network,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  Server,
  Settings,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import type { AppSettings, JobRecord, LogRecord, ProviderKind, ProviderRecord, SearchResult } from "../lib/types";

type Tab = "home" | "search" | "queue" | "library" | "sources" | "activity" | "settings";
type Bootstrap = {
  providers: ProviderRecord[];
  settings: AppSettings;
  jobs: JobRecord[];
  logs: LogRecord[];
  summary: { active: number; completed: number; failed: number; connected: number; enabledSources: number };
  storage: { available: number; total: number; path: string };
};
type ApiError = { message: string; detail?: string; remediation?: string; code?: string };
type MetadataBook = { key: string; title: string; author: string; year: string; coverUrl: string };

const emptyBootstrap: Bootstrap = {
  providers: [],
  settings: {
    stagingPath: "/downloads", libraryPath: "/audiobooks", qbitStagingPath: "/downloads", qbitLibraryPath: "/audiobooks",
    folderTemplate: "{author}/{series}/{title} ({year})", qbitCategory: "bookshelf-arr", conflictStrategy: "rename",
    completedHandling: "relocate", autoOrganize: true, autoFetchCovers: true, torrentClient: "auto",
    downloadClientOrder: ["realdebrid", "torbox", "qbittorrent"],
    quality: { minBitrate: 64, preferredFormat: "m4b", minSizeMb: 40, maxSizeMb: 5000, minSeeders: 1, allowUnknownBitrate: true, requireCover: false },
  },
  jobs: [], logs: [], summary: { active: 0, completed: 0, failed: 0, connected: 0, enabledSources: 0 },
  storage: { available: 0, total: 0, path: "/audiobooks" },
};

async function api<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, {
    ...init,
    headers: { "Content-Type": "application/json", ...(init?.headers || {}) },
  });
  const contentType = response.headers.get("content-type") || "";
  const responseBody = await response.text();
  let payload: Record<string, unknown>;
  try {
    payload = responseBody ? JSON.parse(responseBody) as Record<string, unknown> : {};
  } catch {
    const summary = responseBody.trim().replace(/\s+/g, " ").slice(0, 500);
    throw {
      message: response.ok
        ? "Bookshelf-arr returned an unreadable response"
        : `Bookshelf-arr returned ${response.status} ${response.statusText || "Server Error"}`,
      detail: summary || `Expected JSON but received ${contentType || "an empty response"}.`,
      code: `HTTP_${response.status || "INVALID_RESPONSE"}`,
      remediation: response.status >= 500
        ? "Open Activity or run “docker compose logs --tail=100 shelfsignal” to see the server-side cause."
        : "Refresh the page and try again. If the problem continues, verify the Bookshelf-arr address and sign-in.",
    } satisfies ApiError;
  }
  if (!response.ok || !payload.ok) throw (payload.error || { message: "The request failed" }) as ApiError;
  return payload as T;
}

export default function Home() {
  const [tab, setTab] = useState<Tab>("home");
  const [data, setData] = useState<Bootstrap>(emptyBootstrap);
  const [loading, setLoading] = useState(true);
  const [menuOpen, setMenuOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [author, setAuthor] = useState("");
  const [searching, setSearching] = useState(false);
  const [results, setResults] = useState<SearchResult[]>([]);
  const [bookMatches, setBookMatches] = useState<MetadataBook[]>([]);
  const [searchSummary, setSearchSummary] = useState({ providersSearched: 0, errors: 0 });
  const [onlyMatches, setOnlyMatches] = useState(true);
  const [toast, setToast] = useState<{ type: "success" | "error"; title: string; detail?: string; remediation?: string } | null>(null);
  const [providerModal, setProviderModal] = useState<Partial<ProviderRecord> & { apiKey?: string; password?: string } | null>(null);
  const [testingId, setTestingId] = useState("");
  const [savingProvider, setSavingProvider] = useState(false);
  const [grabbingId, setGrabbingId] = useState("");
  const [filtersOpen, setFiltersOpen] = useState(false);

  const refresh = useCallback(async (quiet = false) => {
    if (!quiet) setLoading(true);
    try {
      const next = await api<Bootstrap & { ok: true }>("/api/bootstrap");
      setData(next);
    } catch (error) {
      showError(error);
    } finally {
      if (!quiet) setLoading(false);
    }
  }, []);

  useEffect(() => {
    const timer = window.setTimeout(() => void refresh(), 0);
    return () => window.clearTimeout(timer);
  }, [refresh]);
  useEffect(() => {
    if (tab !== "queue") return;
    const timer = window.setInterval(() => void refresh(true), 5000);
    return () => window.clearInterval(timer);
  }, [tab, refresh]);
  useEffect(() => {
    if (!toast) return;
    const timer = window.setTimeout(() => setToast(null), toast.type === "error" ? 9000 : 4500);
    return () => window.clearTimeout(timer);
  }, [toast]);

  function showError(error: unknown) {
    const value = error as ApiError;
    setToast({ type: "error", title: value?.message || "Something went wrong", detail: value?.detail, remediation: value?.remediation });
  }

  async function runSearch(event?: React.FormEvent) {
    event?.preventDefault();
    if (!query.trim() && !author.trim()) {
      setToast({ type: "error", title: "Enter a title or author to search" });
      return;
    }
    setSearching(true);
    setTab("search");
    setMenuOpen(false);
    try {
      const metadataRequest = api<{ books: MetadataBook[] }>(`/api/metadata?q=${encodeURIComponent([query, author].filter(Boolean).join(" "))}`).catch(() => ({ books: [] }));
      const payload = await api<{ releases: SearchResult[]; providersSearched: number; errors: number }>("/api/search", {
        method: "POST",
        body: JSON.stringify({ query, author, quality: data.settings.quality }),
      });
      setResults(payload.releases);
      setBookMatches((await metadataRequest).books);
      setSearchSummary({ providersSearched: payload.providersSearched, errors: payload.errors });
      if (!payload.releases.length) setToast({ type: "error", title: "No releases found", detail: "Try fewer words or confirm your indexers are enabled.", remediation: "Open Sources and test Prowlarr or your feed." });
    } catch (error) { showError(error); }
    finally { setSearching(false); }
  }

  async function grab(result: SearchResult) {
    setGrabbingId(result.id);
    try {
      const payload = await api<{ job: JobRecord }>("/api/grab", {
        method: "POST",
        body: JSON.stringify({ result, book: { title: cleanBookTitle(result.title), author: author || result.author } }),
      });
      setToast({ type: "success", title: `“${cleanBookTitle(result.title)}” was added`, detail: result.protocol === "direct" ? "The direct download has started." : `${clientLabel(payload.job.clientKind)} is preparing the transfer.` });
      await refresh(true);
    } catch (error) { showError(error); }
    finally { setGrabbingId(""); }
  }

  async function saveProvider() {
    if (!providerModal) return;
    setSavingProvider(true);
    try {
      const isEdit = Boolean(providerModal.id);
      const payload = await api<{ provider: ProviderRecord }>(isEdit ? `/api/providers/${providerModal.id}` : "/api/providers", {
        method: isEdit ? "PUT" : "POST",
        body: JSON.stringify(providerModal),
      });
      setProviderModal(null);
      setToast({ type: "success", title: `${payload.provider.name} saved`, detail: "Run a connection test to verify every setting." });
      await refresh(true);
    } catch (error) { showError(error); }
    finally { setSavingProvider(false); }
  }

  async function testConnection(id: string) {
    setTestingId(id);
    try {
      const payload = await api<{ detail: Record<string, unknown> }>(`/api/providers/${id}/test`, { method: "POST", body: "{}" });
      const latency = payload.detail.latencyMs ? ` in ${payload.detail.latencyMs} ms` : "";
      setToast({ type: "success", title: "Connection successful", detail: `The service responded${latency}.` });
      await refresh(true);
    } catch (error) { showError(error); await refresh(true); }
    finally { setTestingId(""); }
  }

  async function deleteSource(provider: ProviderRecord) {
    if (!window.confirm(`Remove ${provider.name}? Saved credentials and test history will be deleted.`)) return;
    try {
      await api(`/api/providers/${provider.id}`, { method: "DELETE" });
      setToast({ type: "success", title: `${provider.name} removed` });
      await refresh(true);
    } catch (error) { showError(error); }
  }

  async function toggleProvider(provider: ProviderRecord, enabled: boolean) {
    setData((current) => ({ ...current, providers: current.providers.map((item) => item.id === provider.id ? { ...item, enabled } : item) }));
    try {
      await api(`/api/providers/${provider.id}`, { method: "PUT", body: JSON.stringify({ enabled }) });
      setToast({ type: "success", title: `${provider.kind === "discord" ? "Discord Bot" : provider.name} ${enabled ? "enabled" : "disabled"}` });
      await refresh(true);
    } catch (error) {
      setData((current) => ({ ...current, providers: current.providers.map((item) => item.id === provider.id ? { ...item, enabled: !enabled } : item) }));
      showError(error);
    }
  }

  async function saveDeliveryOrder(order: AppSettings["downloadClientOrder"]) {
    const previous = data.settings.downloadClientOrder;
    setData((current) => ({ ...current, settings: { ...current.settings, torrentClient: "auto", downloadClientOrder: order } }));
    try {
      const payload = await api<{ settings: AppSettings }>("/api/settings", { method: "PUT", body: JSON.stringify({ torrentClient: "auto", downloadClientOrder: order }) });
      setData((current) => ({ ...current, settings: payload.settings }));
      setToast({ type: "success", title: "Delivery order updated", detail: order.map(clientLabel).join(" → ") });
    } catch (error) {
      setData((current) => ({ ...current, settings: { ...current.settings, downloadClientOrder: previous } }));
      showError(error);
    }
  }

  async function jobAction(job: JobRecord, action: string) {
    if (action === "forget" && !window.confirm(`Remove “${job.title}” from Bookshelf-arr history? Audiobook files and remote downloads will not be deleted.`)) return;
    try {
      await api(`/api/jobs/${job.id}`, { method: "POST", body: JSON.stringify({ action, deleteFiles: false }) });
      setToast({ type: "success", title: `${action === "forget" ? "Removed" : action === "pause" ? "Paused" : action === "retry" ? "Retrying" : "Resumed"} “${job.title}”` });
      await refresh(true);
    } catch (error) { showError(error); }
  }

  async function clearFailedJobs() {
    if (!window.confirm("Remove all failed attempts from Bookshelf-arr history? Downloaded audiobook files will not be changed.")) return;
    try {
      const result = await api<{ deleted: number }>("/api/jobs", { method: "DELETE" });
      setToast({ type: "success", title: `${result.deleted} failed attempt${result.deleted === 1 ? "" : "s"} removed` });
      await refresh(true);
    } catch (error) { showError(error); }
  }

  const visibleResults = onlyMatches ? results.filter((item) => item.accepted) : results;
  const connectedProwlarr = data.providers.find((provider) => provider.kind === "prowlarr" && provider.status === "connected");
  const completedBookKeys = new Set(data.jobs.filter((job) => job.completedAt || ["completed", "seeding"].includes(job.status)).map(jobBookKey));
  const queueJobs = data.jobs.filter((job) => !["completed", "seeding", "removed", "superseded"].includes(job.status) && !completedBookKeys.has(jobBookKey(job)));
  const libraryJobs = data.jobs.filter((job) => job.completedAt || ["completed", "seeding"].includes(job.status));

  return (
    <main className="app-shell">
      <aside className={`sidebar ${menuOpen ? "open" : ""}`}>
        <button className="mobile-close icon-button" onClick={() => setMenuOpen(false)} aria-label="Close menu"><X size={20} /></button>
        <div className="brand" onClick={() => navigate("home")} role="button" tabIndex={0}>
          <div className="brand-mark"><span /><span /><span /><span /><span /></div>
          <div><strong>Bookshelf-arr</strong><small>audiobook finder</small></div>
        </div>
        <nav className="main-nav" aria-label="Primary navigation">
          <NavItem icon={<Sparkles />} label="Discover" active={tab === "home"} onClick={() => navigate("home")} />
          <NavItem icon={<Search />} label="Search" active={tab === "search"} onClick={() => navigate("search")} />
          <NavItem icon={<ArrowDownToLine />} label="Downloads" count={data.summary.active || undefined} active={tab === "queue"} onClick={() => navigate("queue")} />
          <NavItem icon={<Library />} label="Library" active={tab === "library"} onClick={() => navigate("library")} />
        </nav>
        <div className="nav-label">Manage</div>
        <nav className="main-nav" aria-label="Management navigation">
          <NavItem icon={<Network />} label="Sources" active={tab === "sources"} onClick={() => navigate("sources")} />
          <NavItem icon={<Activity />} label="Activity" count={data.summary.failed || undefined} active={tab === "activity"} onClick={() => navigate("activity")} />
          <NavItem icon={<Settings />} label="Settings" active={tab === "settings"} onClick={() => navigate("settings")} />
        </nav>
        <div className="sidebar-status">
          <div className="status-orbit"><span className={data.summary.connected ? "online" : ""} /></div>
          <div><strong>{data.summary.connected ? "System ready" : "Setup needed"}</strong><small>{data.summary.connected} connection{data.summary.connected === 1 ? "" : "s"} verified</small></div>
        </div>
        <div className="sidebar-foot">Bookshelf-arr <span>v1.4.0</span></div>
      </aside>
      {menuOpen && <button className="menu-scrim" onClick={() => setMenuOpen(false)} aria-label="Close menu" />}

      <section className="workspace">
        <header className="topbar">
          <button className="mobile-menu icon-button" onClick={() => setMenuOpen(true)} aria-label="Open menu"><Menu size={21} /></button>
          <div className="crumb"><span>Bookshelf-arr</span><b>/</b>{tabLabel(tab)}</div>
          <div className="top-actions">
            <div className={`health-chip ${data.summary.failed ? "warning" : ""}`}><span />{data.summary.failed ? `${data.summary.failed} needs attention` : "All systems calm"}</div>
            <button className="icon-button" onClick={() => void refresh()} title="Refresh"><RefreshCw size={17} className={loading ? "spin" : ""} /></button>
          </div>
        </header>

        <div className="page-content">
          {loading ? <LoadingScreen /> : (
            <>
              {tab === "home" && <Dashboard data={data} query={query} author={author} setQuery={setQuery} setAuthor={setAuthor} searching={searching} runSearch={runSearch} setTab={setTab} setProviderModal={setProviderModal} />}
              {tab === "search" && (
                <SearchView
                  query={query} author={author} setQuery={setQuery} setAuthor={setAuthor} searching={searching} runSearch={runSearch}
                  results={visibleResults} total={results.length} onlyMatches={onlyMatches} setOnlyMatches={setOnlyMatches}
                  summary={searchSummary} grabbingId={grabbingId} grab={grab} settings={data.settings}
                  filtersOpen={filtersOpen} setFiltersOpen={setFiltersOpen} setData={setData} bookMatches={bookMatches}
                />
              )}
              {tab === "queue" && <DownloadsView jobs={queueJobs} jobAction={jobAction} clearFailed={clearFailedJobs} />}
              {tab === "library" && <LibraryView jobs={libraryJobs} jobAction={jobAction} />}
              {tab === "sources" && <SourcesView providers={data.providers} settings={data.settings} connectedProwlarr={connectedProwlarr} testingId={testingId} testConnection={testConnection} setProviderModal={setProviderModal} deleteSource={deleteSource} toggleProvider={toggleProvider} saveDeliveryOrder={saveDeliveryOrder} />}
              {tab === "activity" && <ActivityView logs={data.logs} refresh={refresh} showError={showError} />}
              {tab === "settings" && <SettingsView data={data} setData={setData} showError={showError} setToast={setToast} />}
            </>
          )}
        </div>
      </section>

      {providerModal && <ProviderModal provider={providerModal} setProvider={setProviderModal} onClose={() => setProviderModal(null)} onSave={saveProvider} saving={savingProvider} />}
      {toast && <Toast {...toast} close={() => setToast(null)} />}
    </main>
  );

  function navigate(next: Tab) { setTab(next); setMenuOpen(false); }
}

function Dashboard({ data, query, author, setQuery, setAuthor, searching, runSearch, setTab, setProviderModal }: {
  data: Bootstrap; query: string; author: string; setQuery: (v: string) => void; setAuthor: (v: string) => void;
  searching: boolean; runSearch: (e?: React.FormEvent) => void; setTab: (v: Tab) => void;
  setProviderModal: (v: Partial<ProviderRecord>) => void;
}) {
  const active = data.jobs.filter((job) => ["sending", "queued", "fetching metadata", "downloading", "downloading to cloud", "preparing files"].includes(job.status));
  const configured = data.providers.some((provider) => provider.kind === "prowlarr");
  return (
    <div className="dashboard">
      <section className="discovery-hero">
        <div className="hero-copy">
          <div className="eyebrow"><span className="live-dot" /> INDEXERS STANDING BY</div>
          <h1>Find your next<br /><em>great listen.</em></h1>
          <p>Search every connected catalog at once, compare release health and quality, then send the best match straight to your library.</p>
        </div>
        <form className="search-console" onSubmit={runSearch}>
          <div className="search-row">
            <Search size={22} />
            <label><span>Book title</span><input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="The Name of the Wind" autoFocus /></label>
            <div className="field-divider" />
            <label><span>Author <i>optional</i></span><input value={author} onChange={(e) => setAuthor(e.target.value)} placeholder="Patrick Rothfuss" /></label>
            <button className="primary-button search-button" disabled={searching}>{searching ? <LoaderCircle className="spin" /> : <Search />}<span>{searching ? "Searching…" : "Search all"}</span></button>
          </div>
          <div className="search-foot">
            <div><ShieldCheck size={15} /> Quality profile: <strong>{data.settings.quality.minBitrate}+ kbps · {formatPreferenceLabel(data.settings.quality.preferredFormat)}</strong></div>
            <button type="button" onClick={() => setTab("settings")}><SlidersHorizontal size={15} /> Tune quality</button>
          </div>
        </form>
        <div className="wave-lines" aria-hidden="true"><span /><span /><span /><span /><span /><span /><span /><span /><span /><span /><span /><span /></div>
      </section>

      {!configured && (
        <section className="setup-banner">
          <div className="setup-icon"><Network /></div>
          <div><strong>Unlock AudiobookBay, MAM, and your other indexers</strong><p>Connect Prowlarr once; Bookshelf-arr will search every enabled audiobook indexer through it.</p></div>
          <button className="secondary-button" onClick={() => setProviderModal(newProvider("prowlarr"))}><Plus size={16} /> Connect Prowlarr</button>
        </section>
      )}

      <section className="metrics-grid">
        <Metric icon={<ArrowDownToLine />} label="Active downloads" value={data.summary.active} note={data.summary.active ? "Moving now" : "Queue is clear"} tone="orange" onClick={() => setTab("queue")} />
        <Metric icon={<Library />} label="In your library" value={data.summary.completed} note="Organized titles" tone="green" onClick={() => setTab("library")} />
        <Metric icon={<Network />} label="Search sources" value={data.summary.enabledSources} note={`${data.summary.connected} verified`} tone="blue" onClick={() => setTab("sources")} />
        <Metric icon={<HardDrive />} label="Library space" value={data.storage.total ? formatBytes(data.storage.available) : "—"} note={data.storage.total ? `${Math.round((data.storage.available / data.storage.total) * 100)}% available` : "Mount not visible"} tone="violet" small onClick={() => setTab("settings")} />
      </section>

      <div className="dashboard-columns">
        <section className="panel active-panel">
          <PanelTitle title="Download pulse" subtitle="Live across local and cloud download clients" action={active.length ? <button onClick={() => setTab("queue")}>View all <ExternalLink size={14} /></button> : undefined} />
          {active.length ? active.slice(0, 3).map((job) => <DownloadRow key={job.id} job={job} compact />) : <EmptyState icon={<ArrowDownToLine />} title="Nothing downloading" text="A quiet queue is a good excuse to discover something new." button="Search audiobooks" onClick={() => setTab("search")} />}
        </section>
        <section className="panel source-glance">
          <PanelTitle title="Connection board" subtitle="Latest provider health" action={<button onClick={() => setTab("sources")}>Manage <ExternalLink size={14} /></button>} />
          <div className="connection-list">
            {data.providers.slice(0, 5).map((provider) => (
              <div className="connection-row" key={provider.id}>
                <ProviderGlyph kind={provider.kind} />
                <div><strong>{provider.kind === "discord" ? "Discord Bot" : provider.name}</strong><small>{providerSubtitle(provider)}</small></div>
                <StatusBadge status={provider.enabled ? provider.status : "warning"} label={provider.enabled ? undefined : "Off"} />
              </div>
            ))}
          </div>
        </section>
      </div>
    </div>
  );
}

function SearchView({ query, author, setQuery, setAuthor, searching, runSearch, results, total, onlyMatches, setOnlyMatches, summary, grabbingId, grab, settings, filtersOpen, setFiltersOpen, setData, bookMatches }: {
  query: string; author: string; setQuery: (v: string) => void; setAuthor: (v: string) => void; searching: boolean;
  runSearch: (e?: React.FormEvent) => void; results: SearchResult[]; total: number; onlyMatches: boolean; setOnlyMatches: (v: boolean) => void;
  summary: { providersSearched: number; errors: number }; grabbingId: string; grab: (r: SearchResult) => void; settings: AppSettings;
  filtersOpen: boolean; setFiltersOpen: (v: boolean) => void; setData: React.Dispatch<React.SetStateAction<Bootstrap>>;
  bookMatches: MetadataBook[];
}) {
  return (
    <div>
      <PageHeading eyebrow="UNIFIED SEARCH" title="Release finder" description="Results are scored against your format, bitrate, size, and availability rules." />
      <form className="search-bar-compact" onSubmit={runSearch}>
        <Search size={20} /><input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Book title" />
        <input value={author} onChange={(e) => setAuthor(e.target.value)} placeholder="Author (optional)" />
        <button className="primary-button" disabled={searching}>{searching ? <LoaderCircle className="spin" /> : <Search size={17} />}{searching ? "Searching" : "Search"}</button>
        <button className={`filter-button ${filtersOpen ? "active" : ""}`} type="button" onClick={() => setFiltersOpen(!filtersOpen)}><Filter size={16} /> Filters</button>
      </form>
      {filtersOpen && <QualityBar settings={settings} setData={setData} />}
      {bookMatches.length > 0 && <div className="metadata-strip"><div className="metadata-label"><BookOpen size={15} /><span><strong>Open Library matches</strong><small>Choose a canonical title and author for cleaner folders.</small></span></div><div className="metadata-books">{bookMatches.slice(0, 4).map((book) => <button key={book.key} onClick={() => { setQuery(book.title); setAuthor(book.author); }}><span>{book.title}</span><small>{book.author}{book.year ? ` · ${book.year}` : ""}</small></button>)}</div></div>}
      <div className="results-toolbar">
        <div><strong>{results.length}</strong> matching release{results.length === 1 ? "" : "s"}{total !== results.length && <span> · {total - results.length} below profile</span>}{summary.providersSearched > 0 && <span> · {summary.providersSearched} sources searched</span>}</div>
        <label className="toggle-label"><span>Only quality matches</span><button type="button" className={`switch ${onlyMatches ? "on" : ""}`} onClick={() => setOnlyMatches(!onlyMatches)}><span /></button></label>
      </div>
      {searching ? <SearchSkeleton /> : results.length ? (
        <div className="result-list">
          {results.map((result, index) => <ResultCard key={result.id} result={result} best={index === 0 && result.accepted} grabbing={grabbingId === result.id} onGrab={() => grab(result)} />)}
        </div>
      ) : <EmptyState icon={<Search />} title="Search across every shelf" text="Enter a title, author, or both. Public-domain sources work immediately; Prowlarr adds your private and public indexers." />}
    </div>
  );
}

function ResultCard({ result, best, grabbing, onGrab }: { result: SearchResult; best: boolean; grabbing: boolean; onGrab: () => void }) {
  return (
    <article className={`result-card ${!result.accepted ? "below-profile" : ""}`}>
      <div className={`cover-art cover-${result.format.toLowerCase().replace(/\W/g, "")}`}><FileAudio /><span>{result.format}</span></div>
      <div className="result-main">
        <div className="result-topline">
          <div>{best && <span className="best-badge"><Sparkles size={12} /> Best match</span>}{result.publicDomain && <span className="public-badge"><ShieldCheck size={12} /> Public domain</span>}</div>
          <a href={result.infoUrl || undefined} target="_blank" rel="noreferrer" className="source-link">{result.source}{result.infoUrl && <ExternalLink size={12} />}</a>
        </div>
        <h3>{result.title}</h3>
        {result.author && <p className="result-author">{result.author}</p>}
        <div className="release-facts">
          <span><FileAudio />{result.format}</span>
          <span><Gauge />{result.bitrate ? `${result.bitrate} kbps` : "Bitrate unknown"}</span>
          <span><HardDrive />{result.size ? formatBytes(result.size) : "Size unknown"}</span>
          {result.seeders != null && <span className={result.seeders > 2 ? "healthy" : "weak"}><Network />{result.seeders} seeders</span>}
          <span><Database />{result.protocol}</span>
        </div>
        <div className="quality-notes">{result.qualityNotes.slice(0, 4).map((note) => <span key={note}><Check size={11} />{note}</span>)}</div>
      </div>
      <div className="result-action">
        <div className={`score-ring ${result.score >= 75 ? "great" : result.score >= 55 ? "good" : "low"}`} style={{ "--score": `${result.score * 3.6}deg` } as React.CSSProperties}><strong>{result.score}</strong><span>score</span></div>
        <button className="primary-button" onClick={onGrab} disabled={grabbing || !result.accepted}>{grabbing ? <LoaderCircle className="spin" /> : <Download size={16} />}{grabbing ? "Sending" : result.accepted ? "Download" : "Below profile"}</button>
      </div>
    </article>
  );
}

function DownloadsView({ jobs, jobAction, clearFailed }: { jobs: JobRecord[]; jobAction: (job: JobRecord, action: string) => void; clearFailed: () => void }) {
  const failedCount = jobs.filter((job) => ["failed", "post-processing failed"].includes(job.status)).length;
  return (
    <div>
      <div className="heading-with-action"><PageHeading eyebrow="TRANSFER CONTROL" title="Downloads" description="Follow progress and see exactly where every audiobook will land." />{failedCount > 0 && <button className="ghost-button" onClick={clearFailed}><Trash2 size={15} /> Clear failed</button>}</div>
      <div className="queue-summary"><span><span className="pulse-dot" /> Live updates every 5 seconds</span><span>{jobs.length} active item{jobs.length === 1 ? "" : "s"}</span></div>
      {jobs.length ? <div className="download-list">{jobs.map((job) => <DownloadRow key={job.id} job={job} jobAction={jobAction} />)}</div> : <EmptyState icon={<ArrowDownToLine />} title="Your queue is clear" text="Search for a book and choose Download. It will appear here as soon as the client accepts it." />}
    </div>
  );
}

function DownloadRow({ job, compact = false, jobAction }: { job: JobRecord; compact?: boolean; jobAction?: (job: JobRecord, action: string) => void }) {
  const failed = ["failed", "post-processing failed"].includes(job.status);
  return (
    <article className={`download-row ${compact ? "compact" : ""} ${failed ? "failed" : ""}`}>
      <div className="download-glyph">{failed ? <AlertCircle /> : <ListMusic />}</div>
      <div className="download-info">
        <div className="download-heading"><div><strong>{job.title}</strong><small>{job.author || job.releaseTitle}</small></div><div className="download-badges"><span className={`client-badge client-${job.clientKind || "direct"}`}>{job.protocol === "direct" ? "Direct download" : clientLabel(job.clientKind)}</span>{job.protocol !== "direct" && <span className="attempt-badge">{attemptLabel(job, failed)}</span>}<StatusBadge status={failed ? "error" : job.status === "paused" ? "warning" : "connected"} label={humanStatus(job.status)} /></div></div>
        {failed ? <div className="inline-error"><strong>What happened:</strong> {job.error || "The transfer could not start."}</div> : (
          <><div className="progress-track"><span style={{ width: `${Math.max(2, job.progress * 100)}%` }} /></div>
          <div className="download-meta"><span>{Math.round(job.progress * 100)}%</span><span>{formatBytes(job.downloaded)} of {job.size ? formatBytes(job.size) : "unknown"}</span>{job.downloadSpeed > 0 && <span>{formatBytes(job.downloadSpeed)}/s</span>}<span className="path-text">→ {job.finalPath || "Awaiting organized path"}</span></div></>
        )}
      </div>
      {!compact && jobAction && <div className="row-actions">
        {failed && job.protocol === "direct" ? <button className="icon-button" onClick={() => jobAction(job, "retry")} title="Retry"><RotateCcw size={17} /></button> : !failed && job.clientKind === "qbittorrent" ? (job.status === "paused" ? <button className="icon-button" onClick={() => jobAction(job, "resume")} title="Resume"><CirclePlay size={18} /></button> : <button className="icon-button" onClick={() => jobAction(job, "pause")} title="Pause"><CirclePause size={18} /></button>) : job.clientKind === "torbox" && job.status === "paused" ? <button className="icon-button" onClick={() => jobAction(job, "resume")} title="Resume"><CirclePlay size={18} /></button> : null}
        <button className="icon-button danger" onClick={() => jobAction(job, "forget")} title="Remove from Bookshelf-arr history"><Trash2 size={17} /></button>
      </div>}
    </article>
  );
}

function LibraryView({ jobs, jobAction }: { jobs: JobRecord[]; jobAction: (job: JobRecord, action: string) => void }) {
  return (
    <div>
      <PageHeading eyebrow="ORGANIZED AUDIO" title="Library" description="Completed downloads, their source, and the final folder generated by your naming template." />
      {jobs.length ? <div className="library-grid">{jobs.map((job, index) => (
        <article className="library-card" key={job.id}>
          <div className={`library-cover palette-${index % 5}`}><BookOpen /><span>{job.title.slice(0, 1)}</span></div>
          <div className="library-copy"><span className={`library-state ${job.filesPresent === false ? "missing" : ""}`}>{job.filesPresent === false ? "Files missing" : job.status === "seeding" ? "Seeding" : "Ready to listen"}</span><h3>{job.title}</h3><p>{job.author || "Unknown author"}</p><small><HardDrive size={12} />{job.finalPath}</small></div>
          <button className="icon-button danger library-remove" onClick={() => jobAction(job, "forget")} title="Remove from Bookshelf-arr library"><Trash2 size={16} /></button>
        </article>
      ))}</div> : <EmptyState icon={<Library />} title="The shelves are waiting" text="Completed and organized audiobooks will be cataloged here with their final storage paths." />}
    </div>
  );
}

function SourcesView({ providers, settings, connectedProwlarr, testingId, testConnection, setProviderModal, deleteSource, toggleProvider, saveDeliveryOrder }: {
  providers: ProviderRecord[]; settings: AppSettings; connectedProwlarr?: ProviderRecord; testingId: string; testConnection: (id: string) => void;
  setProviderModal: (value: Partial<ProviderRecord> & { apiKey?: string; password?: string }) => void; deleteSource: (provider: ProviderRecord) => void;
  toggleProvider: (provider: ProviderRecord, enabled: boolean) => void; saveDeliveryOrder: (order: AppSettings["downloadClientOrder"]) => void;
}) {
  const detected = (connectedProwlarr?.lastTestDetail.indexers as string[] | undefined) || [];
  const [draggedClient, setDraggedClient] = useState<AppSettings["downloadClientOrder"][number] | null>(null);
  const order = settings.downloadClientOrder;
  function moveClient(kind: AppSettings["downloadClientOrder"][number], direction: -1 | 1) {
    const from = order.indexOf(kind);
    const to = from + direction;
    if (from < 0 || to < 0 || to >= order.length) return;
    const next = [...order];
    [next[from], next[to]] = [next[to], next[from]];
    void saveDeliveryOrder(next);
  }
  function dropClient(target: AppSettings["downloadClientOrder"][number]) {
    if (!draggedClient || draggedClient === target) return setDraggedClient(null);
    const next = order.filter((kind) => kind !== draggedClient);
    next.splice(next.indexOf(target), 0, draggedClient);
    setDraggedClient(null);
    void saveDeliveryOrder(next);
  }
  return (
    <div>
      <div className="heading-with-action"><PageHeading eyebrow="CONNECTIONS" title="Sources & clients" description="Configure search sources, test connections, and choose exactly how Bookshelf-arr tries download clients." /><button className="primary-button" onClick={() => setProviderModal(newProvider("prowlarr"))}><Plus size={17} /> Add connection</button></div>
      <section className="delivery-routing-card">
        <div className="delivery-routing-copy"><ArrowDownToLine /><span><strong>Automatic delivery order</strong><small>Drag clients into order. When one fails, Bookshelf-arr searches for a matching release and continues through every remaining enabled client before reporting failure.</small></span></div>
        <div className="delivery-order" role="list" aria-label="Automatic download client order">
          {order.map((kind, index) => {
            const provider = providers.find((item) => item.kind === kind);
            return <div key={kind} role="listitem" draggable onDragStart={() => setDraggedClient(kind)} onDragEnd={() => setDraggedClient(null)} onDragOver={(event) => event.preventDefault()} onDrop={() => dropClient(kind)} className={`delivery-item ${draggedClient === kind ? "dragging" : ""} ${provider?.enabled ? "enabled" : "disabled"}`}>
              <GripVertical className="drag-handle" /><b>{index + 1}</b><ProviderGlyph kind={kind} /><span><strong>{clientLabel(kind)}</strong><small>{!provider ? "Not configured" : provider.enabled ? "Enabled for automatic delivery" : "Disabled — skipped during delivery"}</small></span>
              <div className="delivery-move"><button className="icon-button" onClick={() => moveClient(kind, -1)} disabled={index === 0} title="Move up"><ArrowUp size={14} /></button><button className="icon-button" onClick={() => moveClient(kind, 1)} disabled={index === order.length - 1} title="Move down"><ArrowDown size={14} /></button></div>
              <button type="button" className={`switch ${provider?.enabled ? "on" : ""}`} disabled={!provider} onClick={() => provider && toggleProvider(provider, !provider.enabled)} aria-label={`${provider?.enabled ? "Disable" : "Enable"} ${clientLabel(kind)}`}><span /></button>
            </div>;
          })}
        </div>
      </section>
      <section className="source-routing-card">
        <div><Network /><span><strong>Search, choose, then deliver</strong><small>AudiobookBay, MyAnonamouse (MAM), and other trackers stay in Prowlarr. Bookshelf-arr uses only the search sources and download clients enabled below.</small></span></div>
        <div className="tracker-pills"><span className={detected.some((name) => /audio\s*book\s*bay/i.test(name)) ? "found" : ""}>AudiobookBay {detected.some((name) => /audio\s*book\s*bay/i.test(name)) && <Check size={12} />}</span><span className={detected.some((name) => /myanonamouse|mam/i.test(name)) ? "found" : ""}>MAM {detected.some((name) => /myanonamouse|mam/i.test(name)) && <Check size={12} />}</span><span>Real-Debrid</span><span>TorBox</span><span>Discord Bot</span></div>
      </section>
      <div className="source-grid">
        {providers.map((provider) => (
          <article className="source-card" key={provider.id}>
            <div className="source-card-top"><ProviderGlyph kind={provider.kind} /><div className="source-card-controls"><StatusBadge status={provider.enabled ? provider.status : "warning"} label={provider.enabled ? undefined : "Disabled"} /><button type="button" className={`switch ${provider.enabled ? "on" : ""}`} onClick={() => toggleProvider(provider, !provider.enabled)} aria-label={`${provider.enabled ? "Disable" : "Enable"} ${provider.kind === "discord" ? "Discord Bot" : provider.name}`}><span /></button></div></div>
            <div className="source-card-copy"><h3>{provider.kind === "discord" ? "Discord Bot" : provider.name}</h3><p>{providerDescription(provider.kind)}</p></div>
            <dl className="source-details"><div><dt>Address</dt><dd>{provider.baseUrl.replace(/^https?:\/\//, "") || "Built in"}</dd></div><div><dt>Last test</dt><dd>{provider.lastTestAt ? timeAgo(provider.lastTestAt) : "Never"}</dd></div></dl>
            {provider.lastError && <div className="source-error"><AlertCircle size={14} /><span><strong>{provider.lastError}</strong>{String(provider.lastTestDetail.remediation || "Run the test again after checking settings.")}</span></div>}
            {provider.kind === "prowlarr" && detected.length > 0 && <div className="detected-indexers"><strong>{detected.length} enabled indexers</strong><span>{detected.slice(0, 3).join(" · ")}{detected.length > 3 ? ` +${detected.length - 3}` : ""}</span></div>}
            <div className="source-actions"><button className="secondary-button" onClick={() => testConnection(provider.id)} disabled={testingId === provider.id}>{testingId === provider.id ? <LoaderCircle className="spin" /> : <RefreshCw size={14} />} Test</button><button className="ghost-button" onClick={() => setProviderModal(provider)}><Settings size={14} /> Edit</button>{!provider.id.startsWith("builtin-") && <button className="icon-button danger" onClick={() => deleteSource(provider)} title="Remove"><Trash2 size={15} /></button>}</div>
          </article>
        ))}
        <button className="add-source-card" onClick={() => setProviderModal(newProvider("torznab"))}><span><Plus /></span><strong>Add another connection</strong><small>Indexer, download client, debrid service, or Discord bot</small></button>
      </div>
    </div>
  );
}

function ActivityView({ logs, refresh, showError }: { logs: LogRecord[]; refresh: (quiet?: boolean) => Promise<void>; showError: (e: unknown) => void }) {
  const [level, setLevel] = useState("all");
  const visible = level === "all" ? logs : logs.filter((log) => log.level === level);
  async function clear() {
    if (!window.confirm("Clear the activity log? Connection settings and downloads are not affected.")) return;
    try { await api("/api/logs", { method: "DELETE" }); await refresh(true); } catch (error) { showError(error); }
  }
  return (
    <div>
      <div className="heading-with-action"><PageHeading eyebrow="DIAGNOSTICS" title="Activity log" description="Human-readable events with technical detail and a suggested next step when something fails." /><button className="ghost-button" onClick={clear}><Trash2 size={15} /> Clear log</button></div>
      <div className="log-toolbar"><div className="segmented">{["all", "info", "warning", "error"].map((item) => <button key={item} className={level === item ? "active" : ""} onClick={() => setLevel(item)}>{item}</button>)}</div><span>{visible.length} recent events</span></div>
      <div className="log-list">{visible.map((log) => (
        <article className={`log-row log-${log.level}`} key={log.id}><span className="log-indicator" /><time>{formatLogTime(log.createdAt)}</time><div className="log-component">{log.component}</div><div className="log-message"><strong>{log.message}</strong>{log.detail && <p>{log.detail}</p>}{log.remediation && <div className="remediation"><Info size={13} /><span><b>Try this:</b> {log.remediation}</span></div>}</div>{log.errorCode && <code>{log.errorCode}</code>}</article>
      ))}{!visible.length && <EmptyState icon={<Activity />} title="No matching events" text="Change the level filter or run a connection test to create a diagnostic event." />}</div>
    </div>
  );
}

function SettingsView({ data, setData, showError, setToast }: {
  data: Bootstrap; setData: React.Dispatch<React.SetStateAction<Bootstrap>>; showError: (e: unknown) => void;
  setToast: (v: { type: "success" | "error"; title: string; detail?: string } | null) => void;
}) {
  const [draft, setDraft] = useState(data.settings);
  const [saving, setSaving] = useState(false);
  const [scanningCovers, setScanningCovers] = useState(false);
  async function save() {
    setSaving(true);
    try {
      const payload = await api<{ settings: AppSettings }>("/api/settings", { method: "PUT", body: JSON.stringify(draft) });
      setData((current) => ({ ...current, settings: payload.settings }));
      setToast({ type: "success", title: "Settings saved", detail: "New downloads will use this quality profile and folder structure." });
    } catch (error) { showError(error); } finally { setSaving(false); }
  }
  const preview = previewPath(draft);
  async function scanCovers() {
    setScanningCovers(true);
    try {
      const result = await api<{ scanned: number; downloaded: number; existing: number; missing: number }>("/api/covers/scan", { method: "POST", body: "{}" });
      setToast({ type: "success", title: "Cover scan finished", detail: `${result.downloaded} added · ${result.existing} already present · ${result.missing} not found.` });
    } catch (error) { showError(error); } finally { setScanningCovers(false); }
  }
  return (
    <div>
      <div className="heading-with-action"><PageHeading eyebrow="LIBRARY RULES" title="Settings" description="Decide what counts as a good release and exactly how completed audiobooks are organized." /><button className="primary-button" onClick={save} disabled={saving}>{saving ? <LoaderCircle className="spin" /> : <Check size={17} />}{saving ? "Saving" : "Save changes"}</button></div>
      <div className="settings-layout">
        <section className="settings-card"><div className="settings-title"><div><HardDrive /></div><span><strong>Storage & paths</strong><small>Container paths must match the volume mappings in Docker.</small></span></div>
          <div className="form-grid two"><Field label="App staging path" value={draft.stagingPath} onChange={(v) => setDraft({ ...draft, stagingPath: v })} hint="Used for direct downloads" /><Field label="App library path" value={draft.libraryPath} onChange={(v) => setDraft({ ...draft, libraryPath: v })} hint="Mounted audiobook volume" /><Field label="qBittorrent staging path" value={draft.qbitStagingPath} onChange={(v) => setDraft({ ...draft, qbitStagingPath: v })} hint="Path as qBittorrent sees it" /><Field label="qBittorrent library path" value={draft.qbitLibraryPath} onChange={(v) => setDraft({ ...draft, qbitLibraryPath: v })} hint="Path as qBittorrent sees it" /></div>
          <Field label="Folder template" value={draft.folderTemplate} onChange={(v) => setDraft({ ...draft, folderTemplate: v })} hint="Tokens: {author}, {series}, {title}, {year}" />
          <div className="path-preview"><span>PREVIEW</span><code>{preview}</code></div>
          <div className="form-grid two"><SelectField label="On filename conflict" value={draft.conflictStrategy} onChange={(v) => setDraft({ ...draft, conflictStrategy: v as AppSettings["conflictStrategy"] })} options={[['rename','Add a unique suffix'],['skip','Keep existing file'],['replace','Replace existing file']]} /><Field label="qBittorrent category" value={draft.qbitCategory} onChange={(v) => setDraft({ ...draft, qbitCategory: v })} /></div>
          <div className="settings-route-note"><ArrowDownToLine size={15} /><span><strong>Download client order is managed in Sources.</strong><small>Drag clients into order and enable only the routes you want Bookshelf-arr to try.</small></span></div>
          <ToggleRow title="Organize completed downloads" text="Relocate qBittorrent content without breaking seeding; cloud downloads are saved directly into the library layout." value={draft.autoOrganize} onChange={(v) => setDraft({ ...draft, autoOrganize: v })} />
          <ToggleRow title="Automatically add missing cover artwork" text="After downloads finish, look for artwork from Open Library, Google Books, then iTunes. Existing images are never replaced." value={draft.autoFetchCovers} onChange={(v) => setDraft({ ...draft, autoFetchCovers: v })} />
          <button className="secondary-button" onClick={scanCovers} disabled={scanningCovers}>{scanningCovers ? <LoaderCircle className="spin" /> : <Sparkles size={16} />}{scanningCovers ? "Scanning library…" : "Find missing covers in library"}</button>
        </section>
        <section className="settings-card"><div className="settings-title"><div><Gauge /></div><span><strong>Quality profile</strong><small>Hard rules filter weak releases; scoring ranks the survivors.</small></span></div>
          <div className="form-grid two"><NumberField label="Minimum bitrate" value={draft.quality.minBitrate} suffix="kbps" onChange={(v) => setDraft({ ...draft, quality: { ...draft.quality, minBitrate: v } })} /><SelectField label="Preferred format" value={draft.quality.preferredFormat} onChange={(v) => setDraft({ ...draft, quality: { ...draft.quality, preferredFormat: v } })} options={[['any','No preference'],['m4b','M4B / AAC'],['mp3','MP3'],['flac','FLAC'],['opus','Opus']]} /><NumberField label="Minimum file size" value={draft.quality.minSizeMb} suffix="MB" onChange={(v) => setDraft({ ...draft, quality: { ...draft.quality, minSizeMb: v } })} /><NumberField label="Maximum file size" value={draft.quality.maxSizeMb} suffix="MB" onChange={(v) => setDraft({ ...draft, quality: { ...draft.quality, maxSizeMb: v } })} /><NumberField label="Minimum seeders" value={draft.quality.minSeeders} suffix="peers" onChange={(v) => setDraft({ ...draft, quality: { ...draft.quality, minSeeders: v } })} /></div>
          <ToggleRow title="Allow releases with unknown bitrate" text="Keep them in results with a score penalty instead of hiding them." value={draft.quality.allowUnknownBitrate} onChange={(v) => setDraft({ ...draft, quality: { ...draft.quality, allowUnknownBitrate: v } })} />
          <ToggleRow title="Require cover artwork" text="Only mark a download ready when it has artwork. Bookshelf-arr checks Open Library, Google Books, then iTunes while processing." value={draft.quality.requireCover} onChange={(v) => setDraft({ ...draft, quality: { ...draft.quality, requireCover: v } })} />
          <div className="quality-explainer"><Sparkles size={16} /><div><strong>How scoring works</strong><p>Format, declared bitrate, size, seeders, and source trust produce a 0–100 score. A hard-rule failure is clearly labeled and cannot be downloaded accidentally.</p></div></div>
        </section>
      </div>
    </div>
  );
}

function QualityBar({ settings, setData }: { settings: AppSettings; setData: React.Dispatch<React.SetStateAction<Bootstrap>> }) {
  const update = (quality: Partial<AppSettings["quality"]>) => setData((current) => ({ ...current, settings: { ...current.settings, quality: { ...current.settings.quality, ...quality } } }));
  return <div className="quality-bar"><NumberField label="Min bitrate" value={settings.quality.minBitrate} suffix="kbps" onChange={(v) => update({ minBitrate: v })} /><SelectField label="Preferred" value={settings.quality.preferredFormat} onChange={(v) => update({ preferredFormat: v })} options={[['any','No preference'],['m4b','M4B'],['mp3','MP3'],['flac','FLAC'],['opus','Opus']]} /><NumberField label="Min seeders" value={settings.quality.minSeeders} suffix="" onChange={(v) => update({ minSeeders: v })} /><span className="filter-note"><Info size={14} /> Applies to the next search</span></div>;
}

function ProviderModal({ provider, setProvider, onClose, onSave, saving }: {
  provider: Partial<ProviderRecord> & { apiKey?: string; password?: string }; setProvider: (value: typeof provider) => void;
  onClose: () => void; onSave: () => void; saving: boolean;
}) {
  const builtIn = provider.id?.startsWith("builtin-");
  const [showDiscordHelp, setShowDiscordHelp] = useState(false);
  return <div className="modal-backdrop" onMouseDown={onClose}><section className="modal" onMouseDown={(e) => e.stopPropagation()} role="dialog" aria-modal="true" aria-label="Connection settings">
    <div className="modal-head"><div><span>CONNECTION SETUP</span><h2>{provider.id ? `Edit ${provider.kind === "discord" ? "Discord Bot" : provider.name}` : "Add a connection"}</h2></div><button className="icon-button" onClick={onClose}><X size={19} /></button></div>
    <div className="modal-body">
      {!provider.id && <div className="provider-picker">{(["prowlarr", "qbittorrent", "realdebrid", "torbox", "discord", "torznab", "newznab"] as ProviderKind[]).map((kind) => <button key={kind} className={provider.kind === kind ? "active" : ""} onClick={() => setProvider(newProvider(kind))}><ProviderGlyph kind={kind} /><span><strong>{kindName(kind)}</strong><small>{kindShort(kind)}</small></span><CheckCircle2 size={16} /></button>)}</div>}
      {provider.kind === "prowlarr" && <div className="modal-note"><Info size={15} /><span>Add AudiobookBay, MAM, and other trackers in Prowlarr first. Bookshelf-arr reads only the indexers you enable there.</span></div>}
      {provider.kind === "qbittorrent" && <div className="modal-note"><Info size={15} /><span>Use the Web UI address reachable from this container, such as <code>http://qbittorrent:8080</code>, not localhost.</span></div>}
      {(provider.kind === "realdebrid" || provider.kind === "torbox") && <div className="modal-note"><Info size={15} /><span>Bookshelf-arr sends the selected torrent to your account, waits for it to finish in the cloud, then saves the resulting files into your audiobook library.</span></div>}
      {provider.kind === "discord" && <><div className="modal-note discord-note"><Info size={15} /><span>Create a bot in the Discord Developer Portal and invite it with <code>bot</code> and <code>applications.commands</code>. Bookshelf-arr connects outward, so no public webhook URL is required.</span><button type="button" className="secondary-button" onClick={() => setShowDiscordHelp(!showDiscordHelp)}>{showDiscordHelp ? "Hide information" : "More information"}</button></div>{showDiscordHelp && <div className="discord-help"><h3>Discord bot setup</h3><ol><li>Open the Discord Developer Portal and select <b>New Application</b>.</li><li>Open <b>Bot</b>, create the bot, and reset/copy its token. Never share or commit this token.</li><li>Open <b>OAuth2 → URL Generator</b>; select <code>bot</code> and <code>applications.commands</code>, then grant View Channels and Send Messages.</li><li>Use the generated URL to invite the bot to your server.</li><li>Enable Discord Developer Mode, then copy the Application, Server, Channel, and optional Role IDs into the fields below.</li><li>Save and press <b>Test</b>. Keep Bookshelf-arr running for commands to stay online.</li></ol><h3>Available commands</h3><dl><div><dt>/audiobook</dt><dd>Search by book title and optional author, show up to three ranked choices, and confirm a download.</dd></div><div><dt>/audiobook-status</dt><dd>Show the latest download, fallback, processing, completion, and failure states.</dd></div></dl></div>}</>}
      <div className="form-grid">
        <Field label={provider.kind === "discord" ? "Bot name" : "Display name"} value={String(provider.name || "")} onChange={(v) => setProvider({ ...provider, name: v })} />
        {!builtIn && <Field label="Service address" value={String(provider.baseUrl || "")} onChange={(v) => setProvider({ ...provider, baseUrl: v })} placeholder={provider.kind === "qbittorrent" ? "http://qbittorrent:8080" : provider.kind === "prowlarr" ? "http://prowlarr:9696" : "https://indexer.example/api"} />}
        {provider.kind === "prowlarr" || provider.kind === "torznab" || provider.kind === "newznab" ? <Field label="API key" type="password" value={provider.apiKey || ""} onChange={(v) => setProvider({ ...provider, apiKey: v })} placeholder={provider.hasApiKey ? "Saved — enter to replace" : "Paste API key"} /> : null}
        {(provider.kind === "realdebrid" || provider.kind === "torbox") && <Field label="API token" type="password" value={provider.apiKey || ""} onChange={(v) => setProvider({ ...provider, apiKey: v })} placeholder={provider.hasApiKey ? "Saved — enter to replace" : "Paste account API token"} />}
        {provider.kind === "discord" && <><Field label="Bot token" type="password" value={provider.apiKey || ""} onChange={(v) => setProvider({ ...provider, apiKey: v })} placeholder={provider.hasApiKey ? "Saved — enter to replace" : "Paste Discord bot token"} /><Field label="Application ID" value={String(provider.settings?.applicationId || "")} onChange={(v) => setProvider({ ...provider, settings: { ...(provider.settings || {}), applicationId: v } })} /><Field label="Server ID" value={String(provider.settings?.guildId || "")} onChange={(v) => setProvider({ ...provider, settings: { ...(provider.settings || {}), guildId: v } })} hint="Discord calls this a Guild ID" /><Field label="Allowed channel ID" value={String(provider.settings?.channelId || "")} onChange={(v) => setProvider({ ...provider, settings: { ...(provider.settings || {}), channelId: v } })} hint="Optional; leave blank to allow all channels" /><Field label="Allowed role ID" value={String(provider.settings?.allowedRoleId || "")} onChange={(v) => setProvider({ ...provider, settings: { ...(provider.settings || {}), allowedRoleId: v } })} hint="Optional; restrict who can request downloads" /></>}
        {provider.kind === "qbittorrent" && <><Field label="Web UI username" value={String(provider.username || "")} onChange={(v) => setProvider({ ...provider, username: v })} autoComplete="username" /><Field label="Web UI password" type="password" value={provider.password || ""} onChange={(v) => setProvider({ ...provider, password: v })} placeholder={provider.hasPassword ? "Saved — enter to replace" : "Password"} autoComplete="current-password" /></>}
        <ToggleRow title="Enabled" text="Include this connection in searching or downloads." value={provider.enabled !== false} onChange={(v) => setProvider({ ...provider, enabled: v })} />
      </div>
    </div>
    <div className="modal-foot"><button className="ghost-button" onClick={onClose}>Cancel</button><button className="primary-button" onClick={onSave} disabled={saving}>{saving ? <LoaderCircle className="spin" /> : <Check size={16} />}{saving ? "Saving" : "Save connection"}</button></div>
  </section></div>;
}

function NavItem({ icon, label, active, count, onClick }: { icon: React.ReactNode; label: string; active?: boolean; count?: number; onClick: () => void }) { return <button className={active ? "active" : ""} onClick={onClick}>{icon}<span>{label}</span>{count ? <b>{count}</b> : null}</button>; }
function PageHeading({ eyebrow, title, description }: { eyebrow: string; title: string; description: string }) { return <div className="page-heading"><span>{eyebrow}</span><h1>{title}</h1><p>{description}</p></div>; }
function PanelTitle({ title, subtitle, action }: { title: string; subtitle: string; action?: React.ReactNode }) { return <div className="panel-title"><div><h2>{title}</h2><p>{subtitle}</p></div>{action}</div>; }
function Metric({ icon, label, value, note, tone, small, onClick }: { icon: React.ReactNode; label: string; value: string | number; note: string; tone: string; small?: boolean; onClick: () => void }) { return <button type="button" className={`metric ${tone}`} onClick={onClick} aria-label={`Open ${label}`}><div className="metric-icon">{icon}</div><div><span>{label}</span><strong className={small ? "small" : ""}>{value}</strong><small>{note}</small></div></button>; }
function EmptyState({ icon, title, text, button, onClick }: { icon: React.ReactNode; title: string; text: string; button?: string; onClick?: () => void }) { return <div className="empty-state"><div>{icon}</div><strong>{title}</strong><p>{text}</p>{button && <button className="secondary-button" onClick={onClick}>{button}</button>}</div>; }
function LoadingScreen() { return <div className="loading-screen"><div className="loading-wave"><span /><span /><span /><span /><span /></div><strong>Tuning the shelves…</strong><p>Loading connections, transfers, and your quality profile.</p></div>; }
function SearchSkeleton() { return <div className="search-skeleton">{[1,2,3].map((item) => <div key={item}><span /><section><i /><i /><i /></section><b /></div>)}</div>; }

function ProviderGlyph({ kind }: { kind: ProviderKind }) {
  const icons: Record<ProviderKind, React.ReactNode> = { prowlarr: <Network />, qbittorrent: <ArrowDownToLine />, realdebrid: <Cloud />, torbox: <Cloud />, discord: <MessageCircle />, torznab: <Server />, newznab: <Database />, librivox: <BookOpen />, openlibrary: <Archive /> };
  return <div className={`provider-glyph kind-${kind}`}>{icons[kind]}</div>;
}

function StatusBadge({ status, label }: { status: string; label?: string }) { return <span className={`status-badge status-${status}`}><i />{label || (status === "connected" ? "Connected" : status === "error" ? "Needs attention" : status === "warning" ? "Check setup" : "Not tested")}</span>; }

function Field({ label, value, onChange, hint, type = "text", placeholder, autoComplete }: { label: string; value: string; onChange: (v: string) => void; hint?: string; type?: string; placeholder?: string; autoComplete?: string }) { return <label className="form-field"><span>{label}</span><input type={type} value={value} onChange={(e) => onChange(e.target.value)} placeholder={placeholder} autoComplete={autoComplete} />{hint && <small>{hint}</small>}</label>; }
function NumberField({ label, value, onChange, suffix }: { label: string; value: number; onChange: (v: number) => void; suffix: string }) { return <label className="form-field"><span>{label}</span><div className="number-input"><input type="number" min="0" value={value} onChange={(e) => onChange(Number(e.target.value))} /><b>{suffix}</b></div></label>; }
function SelectField({ label, value, onChange, options }: { label: string; value: string; onChange: (v: string) => void; options: string[][] }) { return <label className="form-field"><span>{label}</span><div className="select-wrap"><select value={value} onChange={(e) => onChange(e.target.value)}>{options.map(([v,l]) => <option value={v} key={v}>{l}</option>)}</select><ChevronDown size={14} /></div></label>; }
function ToggleRow({ title, text, value, onChange }: { title: string; text: string; value: boolean; onChange: (v: boolean) => void }) { return <div className="toggle-row"><div><strong>{title}</strong><small>{text}</small></div><button type="button" className={`switch ${value ? "on" : ""}`} onClick={() => onChange(!value)}><span /></button></div>; }

function Toast({ type, title, detail, remediation, close }: { type: "success" | "error"; title: string; detail?: string; remediation?: string; close: () => void }) { return <div className={`toast toast-${type}`}><div>{type === "success" ? <CheckCircle2 /> : <AlertCircle />}</div><section><strong>{title}</strong>{detail && <p>{detail}</p>}{remediation && <small><Info size={12} /><span><b>Try this:</b> {remediation}</span></small>}</section><button onClick={close}><X size={15} /></button></div>; }

function newProvider(kind: ProviderKind): Partial<ProviderRecord> & { apiKey?: string; password?: string } { const baseUrl = kind === "prowlarr" ? "http://prowlarr:9696" : kind === "qbittorrent" ? "http://qbittorrent:8080" : kind === "realdebrid" ? "https://api.real-debrid.com/rest/1.0" : kind === "torbox" ? "https://api.torbox.app/v1/api" : kind === "discord" ? "https://discord.com/api/v10" : ""; return { kind, name: kindName(kind), baseUrl, enabled: true, apiKey: "", password: "", settings: kind === "discord" ? { applicationId: "", guildId: "", channelId: "", allowedRoleId: "" } : {} }; }
function kindName(kind: ProviderKind) { return ({ prowlarr: "Prowlarr", qbittorrent: "qBittorrent", realdebrid: "Real-Debrid", torbox: "TorBox", discord: "Discord Bot", torznab: "Torznab feed", newznab: "Newznab feed", librivox: "LibriVox", openlibrary: "Open Library" })[kind]; }
function jobBookKey(job: JobRecord) { return `${job.title}:${job.author}`.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim(); }
function kindShort(kind: ProviderKind) { return ({ prowlarr: "Indexer manager", qbittorrent: "Local torrent client", realdebrid: "Cloud downloader", torbox: "Cloud downloader", discord: "Slash-command bot", torznab: "Torrent feed", newznab: "Usenet feed", librivox: "Public domain", openlibrary: "Book metadata" })[kind]; }
function providerDescription(kind: ProviderKind) { return ({ prowlarr: "Search every enabled audiobook torrent and Usenet indexer through one API, including sources you configure in Prowlarr.", qbittorrent: "Receives torrent files, reports live progress, and relocates completed audiobooks without breaking seeding.", realdebrid: "Caches selected torrents in Real-Debrid, renews temporary file links, and downloads the finished audiobook into your library.", torbox: "Handles torrents and Newznab/Usenet releases, follows cloud progress, and saves completed files into your organized library.", discord: "Adds /audiobook and /audiobook-status to your Discord server with match confirmation, completion notices, and failure alerts.", torznab: "Search a Torznab-compatible torrent indexer directly with protected credentials.", newznab: "Search a Newznab-compatible Usenet indexer and send selected NZBs to TorBox.", librivox: "Free public-domain audiobooks available as direct downloads.", openlibrary: "Title, author, publication year, and cover metadata for cleaner searches." })[kind]; }
function providerSubtitle(provider: ProviderRecord) { return provider.kind === "qbittorrent" || provider.kind === "realdebrid" || provider.kind === "torbox" ? "Download client" : provider.kind === "discord" ? "Request bot" : provider.kind === "openlibrary" ? "Metadata catalog" : provider.kind === "librivox" ? "Public-domain audio" : "Search indexer"; }
function clientLabel(kind: JobRecord["clientKind"]) { return kind === "qbittorrent" ? "qBittorrent" : kind === "realdebrid" ? "Real-Debrid" : kind === "torbox" ? "TorBox" : "The download client"; }
function attemptLabel(job: JobRecord, stopped: boolean) {
  if (stopped || job.completedAt || ["completed", "seeding", "superseded", "removed"].includes(job.status)) return `Attempt ${job.attemptNumber || 1}/3`;
  const remainingMs = Math.max(0, 20 * 60 * 1000 - (Date.now() - Date.parse(job.attemptStartedAt || job.createdAt)));
  return `Attempt ${job.attemptNumber || 1}/3 · ${Math.ceil(remainingMs / 60000)}m left`;
}
function tabLabel(tab: Tab) { return ({ home: "Discover", search: "Search", queue: "Downloads", library: "Library", sources: "Sources", activity: "Activity", settings: "Settings" })[tab]; }
function humanStatus(status: string) { return status.replace(/\b\w/g, (c) => c.toUpperCase()); }
function formatPreferenceLabel(format: string) { return format === "any" ? "Any supported format" : `${format.toUpperCase()} preferred`; }
function cleanBookTitle(title: string) { return title.split(/\s+-\s+|\s+\[|\s+\(/)[0].trim() || title; }
function formatBytes(value: number) { if (!value) return "0 B"; const units = ["B","KB","MB","GB","TB"]; const i = Math.min(Math.floor(Math.log(value) / Math.log(1024)), units.length - 1); return `${(value / 1024 ** i).toFixed(i > 1 ? 1 : 0)} ${units[i]}`; }
function timeAgo(value: string) { const seconds = Math.max(1, Math.floor((Date.now() - new Date(value).getTime()) / 1000)); if (seconds < 60) return `${seconds}s ago`; if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`; if (seconds < 86400) return `${Math.floor(seconds / 3600)}h ago`; return `${Math.floor(seconds / 86400)}d ago`; }
function formatLogTime(value: string) { return new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit" }).format(new Date(value)); }
function previewPath(settings: AppSettings) { return `${settings.libraryPath}/${settings.folderTemplate.replaceAll("{author}", "Ursula K. Le Guin").replaceAll("{series}", "Earthsea").replaceAll("{title}", "A Wizard of Earthsea").replaceAll("{year}", "1968")}`.replace(/\/{2,}/g, "/"); }
